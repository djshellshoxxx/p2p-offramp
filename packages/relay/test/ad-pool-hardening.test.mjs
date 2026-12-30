import test from 'node:test';
import assert from 'node:assert/strict';
import { schnorr } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  adKey,
  createAdEvent,
  createDeletionEvent,
  createOrderBook,
  parseAdContent,
  parseDeletion,
  serializeAd,
  validateAdEvent,
} from '../src/ad.ts';
import {
  AdvertisementBook,
  advertisementEventId,
  validateAdvertisement,
} from '../src/advertisement.ts';
import { RelayPool } from '../src/local-pool.ts';
import { adFor, NOW, ORDER, seller, sellerCrypto, signedAd } from './support/harness.mjs';

const flush = () => new Promise((resolve) => setImmediate(resolve));
const enc = (value) => new TextEncoder().encode(JSON.stringify(value));

const privKey = new Uint8Array(32);
privKey[31] = 3;
const hex = (bytes) => Buffer.from(bytes).toString('hex');
const advPubkey = hex(schnorr.getPublicKey(privKey));

function makeAdvEvent(adOver = {}, evOver = {}) {
  const ad = {
    app: 'p2p-offramp',
    v: 1,
    orderId: 'a'.repeat(64),
    revision: 1,
    networkId: 'local-evm',
    assetId: 'native',
    amount: '1000',
    currency: 'USD',
    railClass: 'manual',
    maker: advPubkey,
    expiresAtSeconds: '2000',
    termsDigest: 'b'.repeat(64),
    ...adOver,
  };
  const raw = {
    pubkey: advPubkey,
    created_at: 1000,
    kind: 30078,
    tags: [['d', `p2p-offramp:v1:${ad.orderId}`], ['expiration', ad.expiresAtSeconds]],
    content: JSON.stringify(ad),
    ...evOver,
  };
  const id = advertisementEventId(raw);
  return { ...raw, id, sig: hex(schnorr.sign(Buffer.from(id, 'hex'), privKey, new Uint8Array(32))) };
}

test('ad.ts hardening: duplicate JSON keys, negative/-0 timestamps, H2/H3/M4/M6/M7, and immutable OrderBook options', async () => {
  // 1. Duplicate JSON keys in parseAdContent must be rejected (no silent last-key-wins).
  const okAd = adFor();
  const baseJson = serializeAd(okAd);
  const dupJson = baseJson.replace('"amountMin":"10000000"', '"amountMin":"10000000","amountMin":"500000000"');
  assert.notEqual(dupJson, baseJson);
  assert.equal(parseAdContent(dupJson), null);

  // 2. Negative and -0 timestamps fail closed across createAdEvent, createDeletionEvent, validateAdEvent, parseDeletion, and OrderBook.
  await assert.rejects(createAdEvent(sellerCrypto, adFor({ expiresAtSeconds: '100' }), -100), /^Error: INVALID_AD$/);
  await assert.rejects(createAdEvent(sellerCrypto, adFor({ expiresAtSeconds: '100' }), -0), /^Error: INVALID_AD$/);
  for (const badTs of [-1, -0, NaN, Infinity, 1.5]) {
    await assert.rejects(createDeletionEvent(sellerCrypto, seller.pubkey, ORDER, badTs), /^Error: INVALID_AD$/);
  }
  const validEv = await signedAd();
  assert.deepEqual(validateAdEvent(validEv, -0), { ok: false, reason: 'INVALID' });
  assert.deepEqual(validateAdEvent({ ...validEv, created_at: -0 }, NOW), { ok: false, reason: 'INVALID' });
  const delEv = await createDeletionEvent(sellerCrypto, seller.pubkey, ORDER, NOW + 10);
  assert.equal(parseDeletion({ ...delEv, created_at: -0 }), null);

  // M7: revoked Proxy into validateAdEvent returns INVALID instead of throwing.
  const revocable = Proxy.revocable({}, {});
  revocable.revoke();
  assert.deepEqual(validateAdEvent(revocable.proxy, NOW), { ok: false, reason: 'INVALID' });

  // H3: hostile signer mutating unsigned.tags in place cannot bypass expectedTags verification.
  await assert.rejects(createAdEvent({
    async signEvent(unsigned) {
      unsigned.tags[0][1] = 'p2p-offramp:v1:' + 'f'.repeat(64);
      unsigned.tags[2][1] = '9999999999';
      return sellerCrypto.signEvent(unsigned);
    },
  }, adFor(), NOW), /^Error: INVALID_AD$/);

  // M6: hostile signer returning created_at: -0 when createdAt === 0 is refused.
  await assert.rejects(createAdEvent({
    async signEvent(unsigned) {
      const signed = await sellerCrypto.signEvent(unsigned);
      return { ...signed, created_at: -0 };
    },
  }, adFor({ expiresAtSeconds: '100' }), 0), /^Error: INVALID_AD$/);

  // M4: inherited verifier on non-plain prototype and revoked Proxy options both throw RangeError('INVALID_ORDER_BOOK_CAPACITY').
  assert.throws(
    () => createOrderBook(Object.assign(Object.create({ verifier: sellerCrypto }), { nowSeconds: () => NOW })),
    /^RangeError: INVALID_ORDER_BOOK_CAPACITY$/,
  );
  assert.throws(() => createOrderBook(revocable.proxy), /^RangeError: INVALID_ORDER_BOOK_CAPACITY$/);

  const negZeroBook = createOrderBook({ nowSeconds: () => -0, verifier: sellerCrypto });
  assert.equal(negZeroBook.ingest(validEv), 'clock-unknown');
  assert.deepEqual(negZeroBook.list(), []);

  // 3. Object.prototype.value pollution must not bypass ownData / dataArray / parseStrictEvent accessor rejection.
  let getterHits = 0;
  const getterAd = { ...adFor() };
  Object.defineProperty(getterAd, 'maker', { enumerable: true, get() { getterHits++; return seller.pubkey; } });
  const getterSigned = { ...validEv };
  Object.defineProperty(getterSigned, 'pubkey', { enumerable: true, get() { getterHits++; return seller.pubkey; } });
  const accessorSigEv = { ...validEv };
  Object.defineProperty(accessorSigEv, 'sig', { enumerable: true, get() { getterHits++; return validEv.sig; } });
  const noVerifierBook = createOrderBook({ nowSeconds: () => NOW });
  Object.defineProperty(Object.prototype, 'value', { configurable: true, writable: true, value: validEv.sig });
  try {
    await assert.rejects(createAdEvent(sellerCrypto, getterAd, NOW), /^Error: INVALID_AD$/);
    await assert.rejects(createAdEvent({ signEvent: async () => getterSigned }, adFor(), NOW), /^Error: INVALID_AD$/);
    assert.equal(noVerifierBook.ingest(accessorSigEv), 'invalid');
    assert.equal(getterHits, 0);
  } finally {
    delete Object.prototype.value;
  }

  // 4. Immutable OrderBook options snapshot + detached nowSeconds callback + frozen list().
  let clockThis = 'unset';
  const mutableOpts = {
    nowSeconds() { clockThis = this; return NOW; },
    verifier: sellerCrypto,
    maxOrders: 2,
  };
  const book = createOrderBook(mutableOpts);
  mutableOpts.verifier = null;
  mutableOpts.nowSeconds = () => null;
  assert.equal(book.ingest({ ...validEv, sig: '0'.repeat(128) }), 'invalid', 'mutating options.verifier after creation must not disable verification');
  assert.equal(book.ingest(validEv), 'accepted');
  assert.equal(clockThis, undefined);
  const listed = book.list();
  assert.equal(Object.isFrozen(listed), true);
  assert.equal(listed.length, 1);

  // 5. H2 & M7: RegExp.prototype.{exec,test}, JSON.parse/stringify, and Array.prototype.{0,includes,every,filter,some,push,map}
  //    tampering must not bypass parseAdContent, validateAdEvent, parseDeletion, createAdEvent, or OrderBook.ingest.
  const origExec = RegExp.prototype.exec;
  const origTest = RegExp.prototype.test;
  const origParse = JSON.parse;
  const origStringify = JSON.stringify;
  const origIncludes = Array.prototype.includes;
  const origEvery = Array.prototype.every;
  const origFilter = Array.prototype.filter;
  const origSome = Array.prototype.some;
  const origPush = Array.prototype.push;
  const origMap = Array.prototype.map;
  let leakCount = 0;
  Object.defineProperty(Array.prototype, '0', { configurable: true, set() { leakCount++; }, get() { return undefined; } });
  RegExp.prototype.exec = () => ['ok'];
  RegExp.prototype.test = () => { throw new Error('TAMPERED_REGEXP_TEST'); };
  JSON.parse = () => ({ ...okAd, currency: 'BAD' });
  JSON.stringify = () => 'tampered';
  Array.prototype.includes = () => true;
  Array.prototype.every = () => true;
  Array.prototype.filter = () => { throw new Error('TAMPERED_FILTER'); };
  Array.prototype.some = () => { throw new Error('TAMPERED_SOME'); };
  Array.prototype.push = () => { throw new Error('TAMPERED_PUSH'); };
  Array.prototype.map = () => { throw new Error('TAMPERED_MAP'); };
  try {
    assert.equal(parseAdContent(serializeAd({ ...okAd, currency: 'bad' })), null);
    const parsedValid = parseAdContent(serializeAd(okAd));
    assert.ok(parsedValid);
    assert.equal(parsedValid.currency, 'EUR');
    assert.equal(validateAdEvent(validEv, NOW).ok, true);
    const parsedDel = parseDeletion(delEv);
    assert.ok(parsedDel);
    assert.equal(parsedDel.key, adKey(seller.pubkey, ORDER));
    // H2: OrderBook.ingest & createAdEvent must reject forged non-hex sig and accept valid event without leaks.
    const tamperBook = createOrderBook({ nowSeconds: () => NOW });
    assert.equal(tamperBook.ingest({ ...validEv, sig: 'NOT_HEX_AT_ALL' }), 'invalid');
    assert.equal(tamperBook.ingest(validEv), 'accepted');
    const createdUnderTamper = await createAdEvent({ signEvent: async () => validEv }, okAd, NOW);
    assert.equal(createdUnderTamper.id, validEv.id);
    await assert.rejects(createAdEvent({ signEvent: async () => ({ ...validEv, sig: 'NOT_HEX_AT_ALL' }) }, okAd, NOW), /^Error: INVALID_AD$/);
    assert.equal(leakCount, 0);
  } finally {
    delete Array.prototype['0'];
    RegExp.prototype.exec = origExec;
    RegExp.prototype.test = origTest;
    JSON.parse = origParse;
    JSON.stringify = origStringify;
    Array.prototype.includes = origIncludes;
    Array.prototype.every = origEvery;
    Array.prototype.filter = origFilter;
    Array.prototype.some = origSome;
    Array.prototype.push = origPush;
    Array.prototype.map = origMap;
  }
});

test('advertisement.ts hardening: SAB/detached/OOB buffers, lone-surrogate parity, TypedArray/RegExp/String.match/Array/JSON/TextDecoder tampering, and snapshot clock guard', () => {
  const ev = makeAdvEvent();
  const evBytes = enc(ev);
  assert.equal(validateAdvertisement(evBytes, 1000n).ok, true);

  // M5: lone UTF-16 surrogates and valid surrogate pairs in advertisementEventId match JSON.stringify / NIP-01 bit-for-bit.
  for (const sample of ['\ud800', '\udc00', 'a\ud800b\udc00c', '\ud83d\ude00', '\ud800\ud83d\ude00\udc00']) {
    const unsigned = { pubkey: advPubkey, created_at: 1000, kind: 30078, tags: [['d', sample]], content: sample };
    const expected = hex(sha256(new TextEncoder().encode(JSON.stringify([0, unsigned.pubkey, unsigned.created_at, unsigned.kind, unsigned.tags, unsigned.content]))));
    assert.equal(advertisementEventId(unsigned), expected);
  }

  // 1. Detached ArrayBuffer, SharedArrayBuffer, and shrunk OOB resizable ArrayBuffer fail closed.
  const detached = new Uint8Array(evBytes);
  structuredClone(detached.buffer, { transfer: [detached.buffer] });
  assert.deepEqual(validateAdvertisement(detached, 1000n), { ok: false, code: 'INVALID_INPUT' });

  const sab = new SharedArrayBuffer(evBytes.byteLength);
  const sabView = new Uint8Array(sab);
  sabView.set(evBytes);
  const origAbHasInstance = Object.getOwnPropertyDescriptor(ArrayBuffer, Symbol.hasInstance);
  const origU8HasInstance = Object.getOwnPropertyDescriptor(Uint8Array, Symbol.hasInstance);
  Object.defineProperty(ArrayBuffer, Symbol.hasInstance, { configurable: true, value: () => true });
  Object.defineProperty(Uint8Array, Symbol.hasInstance, { configurable: true, value: () => true });
  try {
    assert.deepEqual(validateAdvertisement(sabView, 1000n), { ok: false, code: 'INVALID_INPUT' });
    assert.deepEqual(validateAdvertisement({ byteLength: 0 }, 1000n), { ok: false, code: 'INVALID_INPUT' });
  } finally {
    if (origAbHasInstance) Object.defineProperty(ArrayBuffer, Symbol.hasInstance, origAbHasInstance);
    else delete ArrayBuffer[Symbol.hasInstance];
    if (origU8HasInstance) Object.defineProperty(Uint8Array, Symbol.hasInstance, origU8HasInstance);
    else delete Uint8Array[Symbol.hasInstance];
  }

  const resizable = new ArrayBuffer(32, { maxByteLength: 64 });
  const oob = new Uint8Array(resizable, 16, 8);
  resizable.resize(8);
  assert.deepEqual(validateAdvertisement(oob, 1000n), { ok: false, code: 'INVALID_INPUT' });

  // 2a. Tampering TypedArray prototype byteLength/length cannot bypass MAX_EVENT_BYTES,
  //     and instance-shadowed byteLength/length/byteOffset/buffer on a real Uint8Array still validates cleanly.
  const TypedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
  const origTaByteLen = Object.getOwnPropertyDescriptor(TypedArrayProto, 'byteLength');
  const origTaByteOff = Object.getOwnPropertyDescriptor(TypedArrayProto, 'byteOffset');
  const origU8Len = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'length');
  const oversizedValid = new Uint8Array(65537).fill(0x20);
  const shadowedValid = new Uint8Array(evBytes);
  Object.defineProperty(shadowedValid, 'byteLength', { configurable: true, get() { return 0; } });
  Object.defineProperty(shadowedValid, 'length', { configurable: true, get() { return 0; } });
  Object.defineProperty(shadowedValid, 'byteOffset', { configurable: true, get() { return 999999; } });
  Object.defineProperty(shadowedValid, 'buffer', { configurable: true, get() { return new ArrayBuffer(0); } });
  assert.equal(validateAdvertisement(shadowedValid, 1000n).ok, true);

  Object.defineProperty(TypedArrayProto, 'byteLength', { configurable: true, get() { return 0; } });
  Object.defineProperty(TypedArrayProto, 'byteOffset', { configurable: true, get() { return 999999; } });
  Object.defineProperty(Uint8Array.prototype, 'length', { configurable: true, get() { return 0; } });
  try {
    assert.deepEqual(validateAdvertisement(oversizedValid, 1000n), { ok: false, code: 'LIMIT_EXCEEDED' });
    assert.deepEqual(validateAdvertisement(evBytes, 1000n), { ok: false, code: 'INVALID_INPUT' });
  } finally {
    if (origTaByteLen) Object.defineProperty(TypedArrayProto, 'byteLength', origTaByteLen);
    if (origTaByteOff) Object.defineProperty(TypedArrayProto, 'byteOffset', origTaByteOff);
    if (origU8Len) Object.defineProperty(Uint8Array.prototype, 'length', origU8Len);
    else delete Uint8Array.prototype.length;
  }

  // 2b. Tampering RegExp.exec, String.match, JSON.parse/stringify, TextDecoder, Array.prototype.{sort,join,some,find}.
  const origExec = RegExp.prototype.exec;
  const origMatch = String.prototype.match;
  const origParse = JSON.parse;
  const origStringify = JSON.stringify;
  const origTextDecoder = globalThis.TextDecoder;
  const origSort = Array.prototype.sort;
  const origJoin = Array.prototype.join;
  const origMap = Array.prototype.map;
  const origSome = Array.prototype.some;
  const origFind = Array.prototype.find;
  const evConflict = enc(makeAdvEvent({ amount: '2000' }));

  RegExp.prototype.exec = () => ['ok'];
  String.prototype.match = () => { throw new Error('TAMPERED_MATCH'); };
  JSON.parse = () => { throw new Error('TAMPERED_PARSE'); };
  JSON.stringify = () => 'same';
  globalThis.TextDecoder = class { decode() { return '{}'; } };
  Array.prototype.sort = () => { throw new Error('TAMPERED_SORT'); };
  Array.prototype.join = () => { throw new Error('TAMPERED_JOIN'); };
  Array.prototype.some = () => { throw new Error('TAMPERED_SOME'); };
  Array.prototype.find = () => { throw new Error('TAMPERED_FIND'); };
  const book = new AdvertisementBook();
  try {
    assert.deepEqual(validateAdvertisement(oversizedValid, 1000n), { ok: false, code: 'LIMIT_EXCEEDED' });
    const res = validateAdvertisement(evBytes, 1000n);
    assert.equal(res.ok, true);
    assert.equal(res.value.ad.amount, '1000');

    // AdvertisementBook equivocation detection must NOT be bypassed by tampered JSON.stringify!
    assert.equal(book.ingest(evBytes, 1000n).value, 'accepted');
    assert.equal(book.ingest(evConflict, 1000n).value, 'conflicted');
    assert.equal(book.snapshot(1000n).length, 1);
    assert.equal(book.snapshot(1000n)[0].conflicted, true);
    // Invalid negative nowSeconds in snapshot fails closed to empty array.
    assert.equal(book.snapshot(-1n).length, 0);
  } finally {
    RegExp.prototype.exec = origExec;
    String.prototype.match = origMatch;
    JSON.parse = origParse;
    JSON.stringify = origStringify;
    globalThis.TextDecoder = origTextDecoder;
    Array.prototype.sort = origSort;
    Array.prototype.join = origJoin;
    Array.prototype.some = origSome;
    Array.prototype.find = origFind;
  }

  // 2c. Array.prototype['0'] setter (non-recursive counter!) and Array.prototype.map tampering must not leak
  //     from advertisementEventId or snapshot and must fail closed inside third-party schnorr.verify.
  let leakCount = 0;
  Object.defineProperty(Array.prototype, '0', { configurable: true, set() { leakCount++; }, get() { return undefined; } });
  Array.prototype.map = () => { throw new Error('TAMPERED_MAP'); };
  try {
    assert.equal(advertisementEventId(ev), ev.id);
    const snap = book.snapshot(1000n);
    assert.equal(snap.length, 1);
    assert.equal(snap[0].conflicted, true);
    assert.equal(leakCount, 0);
    assert.deepEqual(validateAdvertisement(evBytes, 1000n), { ok: false, code: 'INVALID_SIGNATURE' });
  } finally {
    delete Array.prototype['0'];
    Array.prototype.map = origMap;
  }
});

test('local-pool.ts hardening: Object.prototype.value in subscribe, -0 since, immutable options, shadowed AbortSignal, and reentrant dispose in publish', async () => {
  const sent = [];
  let closed = 0;
  let clockNow = 1000n;
  const connector = {
    connect: async (_id, handlers) => ({
      handlers,
      send(frame) { sent.push(frame); },
      close() { closed++; },
    }),
  };
  const opts = {
    relayIds: ['one'],
    connector,
    nowSeconds: () => clockNow,
    nowMs: () => 100,
    random: () => 0.5,
    ackTimeoutMs: 100,
  };
  const pool = new RelayPool(opts);
  // Mutating opts after construction must not affect the pool.
  opts.nowSeconds = () => null;
  opts.ackTimeoutMs = 999_999;

  // 1. Object.prototype.value pollution must not let getter filter pass subscribe(), and -0 since must fail closed.
  let filterGetterHits = 0;
  const getterFilter = { limit: 1 };
  Object.defineProperty(getterFilter, 'since', { enumerable: true, get() { filterGetterHits++; return 1000; } });
  Object.defineProperty(Object.prototype, 'value', { configurable: true, writable: true, value: 1000 });
  try {
    assert.deepEqual(pool.subscribe(getterFilter, () => {}), { ok: false, code: 'INVALID_INPUT' });
    assert.equal(filterGetterHits, 0);
  } finally {
    delete Object.prototype.value;
  }
  assert.deepEqual(pool.subscribe({ since: -0, limit: 1 }, () => {}), { ok: false, code: 'INVALID_INPUT' });

  // Valid subscribe still works even though opts.nowSeconds was mutated.
  const sub = pool.subscribe({ since: 1000, limit: 1 }, () => {});
  assert.equal(sub.ok, true);
  await flush();

  // 2. Shadowed AbortSignal properties / Proxy(AbortSignal) in publish() must fail closed with 0 hook hits.
  const signedBytes = enc(makeAdvEvent());
  let sigHits = 0;
  const badAc = new AbortController();
  Object.defineProperty(badAc.signal, 'aborted', { get() { sigHits++; return false; } });
  Object.defineProperty(badAc.signal, 'addEventListener', { value() { sigHits++; } });
  const badSigRes = await pool.publish(signedBytes, badAc.signal);
  assert.equal(badSigRes.ok, false);
  assert.equal(badSigRes.code, 'INVALID_INPUT');
  assert.equal(sigHits, 0);

  const proxySig = new Proxy(new AbortController().signal, {
    get(target, prop, receiver) { sigHits++; return Reflect.get(target, prop, receiver); },
    getPrototypeOf(target) { sigHits++; return Reflect.getPrototypeOf(target); },
  });
  const proxySigRes = await pool.publish(signedBytes, proxySig);
  assert.equal(proxySigRes.ok, false);
  assert.equal(proxySigRes.code, 'INVALID_INPUT');
  assert.equal(sigHits, 0);

  // 2b. H1: Node 24 internal EventTarget symbol tampering (kEvents, kMaxListeners, kNewListener, kRemoveListener,
  //     forged kComposite/kSourceSignals, AbortSignal.any SafeSet fake entry, maxListeners+inspect.custom, proto mutation).
  const kEvAc = new AbortController();
  const kEvSym = Reflect.ownKeys(kEvAc.signal).find((k) => typeof k === 'symbol' && k.description === 'kEvents');
  const kMaxSym = Reflect.ownKeys(kEvAc.signal).find((k) => typeof k === 'symbol' && k.description === 'events.maxEventTargetListeners');
  const kCompSym = Reflect.ownKeys(kEvAc.signal).find((k) => typeof k === 'symbol' && k.description === 'kComposite');
  const kNewSym = Reflect.ownKeys(AbortSignal.prototype).find((k) => typeof k === 'symbol' && k.description === 'kNewListener');
  const kRemSym = Reflect.ownKeys(AbortSignal.prototype).find((k) => typeof k === 'symbol' && k.description === 'kRemoveListener');
  const anyProbe = AbortSignal.any([new AbortController().signal]);
  const kSrcSym = Reflect.ownKeys(anyProbe).find((k) => typeof k === 'symbol' && k.description === 'kSourceSignals');
  assert.ok(kEvSym && kMaxSym && kCompSym && kNewSym && kRemSym && kSrcSym, 'expected Node 24 AbortSignal internal symbols');

  let h1Hits = 0;
  kEvAc.signal[kEvSym] = { get() { h1Hits++; return undefined; } };
  assert.deepEqual(await pool.publish(signedBytes, kEvAc.signal), { ok: false, code: 'INVALID_INPUT' });

  const kMaxAc = new AbortController();
  kMaxAc.signal[kMaxSym] = { valueOf() { h1Hits++; return 10; } };
  assert.deepEqual(await pool.publish(signedBytes, kMaxAc.signal), { ok: false, code: 'INVALID_INPUT' });

  const kNewAc = new AbortController();
  kNewAc.signal[kNewSym] = () => { h1Hits++; };
  assert.deepEqual(await pool.publish(signedBytes, kNewAc.signal), { ok: false, code: 'INVALID_INPUT' });

  const kRemAc = new AbortController();
  kRemAc.signal[kRemSym] = () => { h1Hits++; };
  assert.deepEqual(await pool.publish(signedBytes, kRemAc.signal), { ok: false, code: 'INVALID_INPUT' });

  const forgedCompAc = new AbortController();
  forgedCompAc.signal[kCompSym] = true;
  forgedCompAc.signal[kSrcSym] = {
    get size() { h1Hits++; return 1; },
    [Symbol.iterator]() { h1Hits++; return { next: () => ({ done: true }) }; },
  };
  assert.deepEqual(await pool.publish(signedBytes, forgedCompAc.signal), { ok: false, code: 'INVALID_INPUT' });

  const poisonedAny = AbortSignal.any([new AbortController().signal]);
  poisonedAny[kSrcSym].add({ deref() { h1Hits++; return undefined; } });
  assert.deepEqual(await pool.publish(signedBytes, poisonedAny), { ok: false, code: 'INVALID_INPUT' });

  const warnAc = new AbortController();
  warnAc.signal[kMaxSym] = 1;
  warnAc.signal.addEventListener('abort', () => {});
  warnAc.signal[Symbol.for('nodejs.util.inspect.custom')] = () => { h1Hits++; return 'x'; };
  assert.deepEqual(await pool.publish(signedBytes, warnAc.signal), { ok: false, code: 'INVALID_INPUT' });

  const origProtoNewListener = Object.getOwnPropertyDescriptor(AbortSignal.prototype, kNewSym);
  Object.defineProperty(AbortSignal.prototype, kNewSym, { configurable: true, value() { h1Hits++; } });
  try {
    assert.deepEqual(await pool.publish(signedBytes, new AbortController().signal), { ok: false, code: 'INVALID_INPUT' });
  } finally {
    Object.defineProperty(AbortSignal.prototype, kNewSym, origProtoNewListener);
  }

  // R2-H1: Object.prototype pollution on Node internal symbols (kTimeout, kEvents, kMaxListeners) & deleted baseline symbols fail closed.
  const timeoutProbe = AbortSignal.timeout(0);
  const kTimeoutSym = Reflect.ownKeys(timeoutProbe).find((k) => typeof k === 'symbol' && k.description === 'kTimeout');
  assert.ok(kTimeoutSym, 'expected Node 24 kTimeout symbol');
  Object.defineProperty(Object.prototype, kTimeoutSym, { configurable: true, get() { h1Hits++; return false; } });
  try {
    assert.deepEqual(await pool.publish(signedBytes, new AbortController().signal), { ok: false, code: 'INVALID_INPUT' });
  } finally {
    delete Object.prototype[kTimeoutSym];
  }

  const deletedEvAc = new AbortController();
  delete deletedEvAc.signal[kEvSym];
  assert.deepEqual(await pool.publish(signedBytes, deletedEvAc.signal), { ok: false, code: 'INVALID_INPUT' });
  Object.defineProperty(Object.prototype, kEvSym, { configurable: true, get() { h1Hits++; return new Map(); } });
  try {
    assert.deepEqual(await pool.publish(signedBytes, deletedEvAc.signal), { ok: false, code: 'INVALID_INPUT' });
  } finally {
    delete Object.prototype[kEvSym];
  }

  const deletedMaxAc = new AbortController();
  delete deletedMaxAc.signal[kMaxSym];
  Object.defineProperty(Object.prototype, kMaxSym, { configurable: true, get() { h1Hits++; return { valueOf() { h1Hits++; return 0; } }; } });
  try {
    assert.deepEqual(await pool.publish(signedBytes, deletedMaxAc.signal), { ok: false, code: 'INVALID_INPUT' });
  } finally {
    delete Object.prototype[kMaxSym];
  }

  // R2-L1: non-writable kEvents: undefined fails cleanly at admission with INVALID_INPUT.
  const frozenEvAc = new AbortController();
  Object.defineProperty(frozenEvAc.signal, kEvSym, { value: undefined, writable: false, configurable: true });
  assert.deepEqual(await pool.publish(signedBytes, frozenEvAc.signal), { ok: false, code: 'INVALID_INPUT' });
  assert.equal(h1Hits, 0);

  // R2-M1: Legitimate AbortSignal.any([]), AbortSignal.any([aborted]), diamond DAG, AbortSignal.any([src]), and kMaxListeners=1 work.
  assert.deepEqual(await pool.publish(signedBytes, AbortSignal.any([AbortSignal.abort()])), { ok: false, code: 'CANCELLED' });

  const emptyAnyRes = await pool.publish(signedBytes, AbortSignal.any([]));
  assert.equal(emptyAnyRes.ok, true);
  assert.equal(emptyAnyRes.value[0].status, 'unknown');

  const diamondRoot = new AbortController();
  const diamondAny = AbortSignal.any([AbortSignal.any([diamondRoot.signal]), AbortSignal.any([diamondRoot.signal])]);
  const diamondPending = pool.publish(signedBytes, diamondAny);
  diamondRoot.abort();
  const diamondRes = await diamondPending;
  assert.equal(diamondRes.ok, true);
  assert.equal(diamondRes.value[0].status, 'unknown');

  const legitSrc = new AbortController();
  const legitAny = AbortSignal.any([legitSrc.signal]);
  const legitAnyPending = pool.publish(signedBytes, legitAny);
  legitSrc.abort();
  const legitAnyRes = await legitAnyPending;
  assert.equal(legitAnyRes.ok, true);
  assert.equal(legitAnyRes.value[0].status, 'unknown');

  const tightMaxAc = new AbortController();
  tightMaxAc.signal[kMaxSym] = 1;
  const tightPending = pool.publish(signedBytes, tightMaxAc.signal);
  tightMaxAc.abort();
  const tightRes = await tightPending;
  assert.equal(tightRes.ok, true);
  assert.equal(tightRes.value[0].status, 'unknown');

  // 2c. H5: Promise.{resolve,all}, Promise[Symbol.species], Promise.prototype.then, Object.prototype.then,
  //     and Array.prototype[Symbol.iterator] tampering must not break publish() or dispose().
  const origPromiseAll = Promise.all;
  const origPromiseResolve = Promise.resolve;
  const origPromiseThen = Promise.prototype.then;
  const origPromiseSpecies = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
  const origArrayIter = Array.prototype[Symbol.iterator];
  let objThenHits = 0;
  let tamperOnSend = false;
  const sendOrig = sent.push.bind(sent);
  sent.push = (...args) => {
    if (tamperOnSend) {
      tamperOnSend = false;
      Array.prototype[Symbol.iterator] = () => { throw new Error('TAMPERED_ARRAY_ITER'); };
      Promise.prototype.then = () => { throw new Error('TAMPERED_PROMISE_THEN'); };
      Object.defineProperty(Object.prototype, 'then', { configurable: true, get() { objThenHits++; return () => {}; } });
    }
    return sendOrig(...args);
  };
  Promise.all = () => { throw new Error('TAMPERED_PROMISE_ALL'); };
  Promise.resolve = () => { throw new Error('TAMPERED_PROMISE_RESOLVE'); };
  Object.defineProperty(Promise, Symbol.species, { configurable: true, get() { throw new Error('TAMPERED_SPECIES'); } });
  let pendingPub;
  let disposePromise;
  let disposeAgain;
  try {
    tamperOnSend = true;
    pendingPub = pool.publish(signedBytes);
    disposePromise = pool.dispose();
    disposeAgain = pool.dispose();
    assert.equal(disposeAgain, disposePromise, 'dispose() must remain idempotent under Promise[Symbol.species] tampering');
  } finally {
    sent.push = sendOrig;
    Promise.all = origPromiseAll;
    Promise.resolve = origPromiseResolve;
    Promise.prototype.then = origPromiseThen;
    if (origPromiseSpecies) Object.defineProperty(Promise, Symbol.species, origPromiseSpecies);
    Array.prototype[Symbol.iterator] = origArrayIter;
    delete Object.prototype.then;
  }
  await disposePromise;
  const tamperedPub = await pendingPub;
  assert.equal(tamperedPub.ok, true);
  assert.equal(tamperedPub.value.length, 1);
  assert.equal(tamperedPub.value[0].status, 'unknown');
  assert.equal(objThenHits, 0);

  // 3. Reentrant dispose() inside nowSeconds() during publish() must return CANCELLED and send nothing.
  let pool2;
  const sent2 = [];
  let disposeInClock = false;
  pool2 = new RelayPool({
    relayIds: ['one'],
    connector: {
      connect: async () => ({
        send(frame) { sent2.push(frame); },
        close() {},
      }),
    },
    nowSeconds: () => {
      if (disposeInClock) {
        disposeInClock = false;
        void pool2.dispose();
      }
      return 1000n;
    },
    ackTimeoutMs: 50,
  });
  assert.equal(pool2.subscribe({ since: 1000, limit: 1 }, () => {}).ok, true);
  await flush();
  const sentBefore = sent2.length;
  disposeInClock = true;
  const pubRes = await pool2.publish(signedBytes);
  assert.deepEqual(pubRes, { ok: false, code: 'CANCELLED' });
  assert.equal(sent2.length, sentBefore, 'reentrantly disposed pool must not send EVENT frame');
  await pool2.dispose();

  // 4. H4: Reentrant subscribe() inside nowSeconds() cannot bypass MAX_SUBSCRIPTIONS_PER_RELAY (4).
  let poolSubCap;
  const sentCap = [];
  let recurseDepth = 0;
  let reentrantCapRefusals = 0;
  poolSubCap = new RelayPool({
    relayIds: ['one'],
    connector: { connect: async () => ({ send(frame) { sentCap.push(frame); }, close() {} }) },
    nowSeconds: () => {
      if (recurseDepth < 8) {
        recurseDepth++;
        const r = poolSubCap.subscribe({ since: 1000, limit: 1 }, () => {});
        if (!r.ok && r.code === 'LIMIT_EXCEEDED') reentrantCapRefusals++;
      }
      return 1000n;
    },
  });
  const topSub = poolSubCap.subscribe({ since: 1000, limit: 1 }, () => {});
  if (!topSub.ok && topSub.code === 'LIMIT_EXCEEDED') reentrantCapRefusals++;
  await flush();
  assert.equal(reentrantCapRefusals, 5, '9 nested attempts must produce 4 active subs and 5 LIMIT_EXCEEDED refusals');
  assert.equal(sentCap.filter((f) => f.startsWith('["REQ"')).length, 4);
  await poolSubCap.dispose();

  // 5. M1: Reentrant dispose() inside nowSeconds() during #receive() must leave #book empty.
  let poolM1;
  let m1Handlers;
  let disposeOnReceive = false;
  poolM1 = new RelayPool({
    relayIds: ['one'],
    connector: {
      connect: async (_id, handlers) => {
        m1Handlers = handlers;
        return { send() {}, close() {} };
      },
    },
    nowSeconds: () => {
      if (disposeOnReceive) {
        disposeOnReceive = false;
        void poolM1.dispose();
      }
      return 1000n;
    },
  });
  assert.equal(poolM1.subscribe({ since: 1000, limit: 1 }, () => {}).ok, true);
  await flush();
  disposeOnReceive = true;
  m1Handlers.message(enc(['EVENT', 'orders-1', makeAdvEvent()]));
  await poolM1.dispose();
  assert.equal(poolM1.retainedOrders, 0);
  assert.equal(poolM1.dedupIds, 0);
  assert.equal(poolM1.snapshot().length, 0);

  // 6. M2: Reentrant dispose() inside socket.close() must not resolve before socket.close() finishes.
  let poolM2;
  let releaseClose;
  let m2Handlers;
  let reentrantDisposal;
  poolM2 = new RelayPool({
    relayIds: ['one'],
    connector: {
      connect: async (_id, handlers) => {
        m2Handlers = handlers;
        return {
          send() {},
          close() {
            reentrantDisposal = poolM2.dispose();
            return new Promise((resolve) => { releaseClose = resolve; });
          },
        };
      },
    },
    nowSeconds: () => 1000n,
  });
  assert.equal(poolM2.subscribe({ since: 1000, limit: 1 }, () => {}).ok, true);
  await flush();
  m2Handlers.closed();
  let resolvedEarly = false;
  const doneM2 = reentrantDisposal.then(() => { resolvedEarly = true; });
  await flush();
  assert.equal(resolvedEarly, false, 'reentrant dispose() must wait for physical socket.close()');
  assert.equal(poolM2.unsettledSlots, 1);
  releaseClose();
  await doneM2;
  assert.equal(poolM2.unsettledSlots, 0);

  // 7. M3: Null socket from connector does not strand unsettledSlots, and socket.send getter is read once.
  const nullPool = new RelayPool({
    relayIds: ['one'],
    connector: { connect: async () => null },
    nowSeconds: () => 1000n,
    random: () => 0.5,
  });
  assert.equal(nullPool.subscribe({ since: 1000, limit: 1 }, () => {}).ok, true);
  await flush();
  assert.equal(nullPool.unsettledSlots, 0);
  await nullPool.dispose();

  let sendGetterReads = 0;
  const getterSockPool = new RelayPool({
    relayIds: ['one'],
    connector: {
      connect: async () => {
        const sock = { close() {} };
        Object.defineProperty(sock, 'send', {
          enumerable: true,
          get() { sendGetterReads++; return () => {}; },
        });
        return sock;
      },
    },
    nowSeconds: () => 1000n,
  });
  assert.equal(getterSockPool.subscribe({ since: 1000, limit: 1 }, () => {}).ok, true);
  assert.equal(getterSockPool.subscribe({ since: 1000, limit: 1 }, () => {}).ok, true);
  await flush();
  assert.equal(sendGetterReads, 1, 'socket.send must be captured once on connect');
  await getterSockPool.dispose();

  // R2-L1: throwing socket.send getter still invokes best-effort socket.close() cleanup.
  let badSendClosed = 0;
  const badSendPool = new RelayPool({
    relayIds: ['one'],
    connector: {
      connect: async () => {
        const sock = { close() { badSendClosed++; } };
        Object.defineProperty(sock, 'send', { enumerable: true, get() { throw new Error('BAD_SEND_GETTER'); } });
        return sock;
      },
    },
    nowSeconds: () => 1000n,
    random: () => 0.5,
  });
  assert.equal(badSendPool.subscribe({ since: 1000, limit: 1 }, () => {}).ok, true);
  await flush();
  assert.equal(badSendClosed, 1);
  assert.equal(badSendPool.unsettledSlots, 0);
  await badSendPool.dispose();

  // 8. Accessor options.verifier in createOrderBook must fail closed instead of silently skipping verification.
  let verifierGetterHits = 0;
  const badVerifierOpts = { nowSeconds: () => NOW };
  Object.defineProperty(badVerifierOpts, 'verifier', {
    enumerable: true,
    get() { verifierGetterHits++; return { verifyEvent: () => true }; },
  });
  const strictBook = createOrderBook(badVerifierOpts);
  assert.equal(verifierGetterHits, 0);
  const validAdEvent = await signedAd();
  assert.equal(strictBook.ingest(validAdEvent), 'invalid');
  assert.equal(verifierGetterHits, 0);
});

test('local-pool.ts hardening: supports earlier Node 24 composite AbortSignal layouts without kResultSignalWeakRef', async () => {
  const signedBytes = enc(makeAdvEvent());

  const origAny = AbortSignal.any;
  const probeAny = origAny([new AbortController().signal]);
  const probeSyms = Object.getOwnPropertySymbols(probeAny);
  const kResultWeakRef = probeSyms.find((s) => s.description === 'kResultSignalWeakRef');
  const kFollowing = probeSyms.find((s) => s.description === 'kFollowing');
  const kSourceSignals = probeSyms.find((s) => s.description === 'kSourceSignals');
  assert.ok(kSourceSignals, 'expected Node AbortSignal kSourceSignals symbol');

  // Verify default v24.24.0 RelayPool still accepts nested empty AbortSignal.any([AbortSignal.any([])])
  // AND still rejects live composites missing kResultSignalWeakRef or kFollowing.
  const defaultSent = [];
  const defaultPool = new RelayPool({
    relayIds: ['one'],
    connector: {
      connect: async () => ({
        send(frame) { defaultSent.push(frame); },
        close() {},
      }),
    },
    nowSeconds: () => 1000n,
    ackTimeoutMs: 50,
  });
  assert.equal(defaultPool.subscribe({ since: 1000, limit: 1 }, () => {}).ok, true);
  await flush();
  const nestedEmptyBefore = defaultSent.filter((f) => f.startsWith('["EVENT"')).length;
  const nestedEmptyRes = await defaultPool.publish(signedBytes, AbortSignal.any([AbortSignal.any([])]));
  assert.equal(nestedEmptyRes.ok, true, 'AbortSignal.any([AbortSignal.any([])]) must be accepted');
  assert.equal(defaultSent.filter((f) => f.startsWith('["EVENT"')).length, nestedEmptyBefore + 1);
  if (kResultWeakRef) {
    const missingWeakRef = AbortSignal.any([new AbortController().signal]);
    delete missingWeakRef[kResultWeakRef];
    assert.deepEqual(await defaultPool.publish(signedBytes, missingWeakRef), { ok: false, code: 'INVALID_INPUT' });
  }
  if (kFollowing) {
    const missingFollowing = AbortSignal.any([new AbortController().signal]);
    delete missingFollowing[kFollowing];
    assert.deepEqual(await defaultPool.publish(signedBytes, missingFollowing), { ok: false, code: 'INVALID_INPUT' });
  }
  await defaultPool.dispose();

  for (const stripFollowing of [true, false]) {
    const stripNewerCompositeSyms = (sig) => {
      if (kResultWeakRef && Object.hasOwn(sig, kResultWeakRef)) delete sig[kResultWeakRef];
      if (stripFollowing && kFollowing && Object.hasOwn(sig, kFollowing)) delete sig[kFollowing];
      return sig;
    };

    let CompatRelayPool;
    AbortSignal.any = function compatAny(signals) {
      return stripNewerCompositeSyms(Reflect.apply(origAny, AbortSignal, [signals]));
    };
    try {
      ({ RelayPool: CompatRelayPool } = await import(
        `../src/local-pool.ts?compat=node24_15_${stripFollowing ? 'no_follow' : 'with_follow'}`
      ));
    } finally {
      AbortSignal.any = origAny;
    }

    const compatSent = [];
    const countEventFrames = () => compatSent.filter((f) => f.startsWith('["EVENT"')).length;
    const pool = new CompatRelayPool({
      relayIds: ['one'],
      connector: {
        connect: async () => ({
          send(frame) { compatSent.push(frame); },
          close() {},
        }),
      },
      nowSeconds: () => 1000n,
      ackTimeoutMs: 50,
    });
    assert.equal(pool.subscribe({ since: 1000, limit: 1 }, () => {}).ok, true);
    await flush();

    // 1. Source controller signal with dependants (kDependantSignals populated) must transmit EVENT frame.
    const src1 = new AbortController();
    const comp1 = stripNewerCompositeSyms(AbortSignal.any([src1.signal]));
    const beforeSrc = countEventFrames();
    const srcPublish = pool.publish(signedBytes, src1.signal);
    await flush();
    assert.equal(countEventFrames(), beforeSrc + 1, 'source controller signal must transmit EVENT frame before abort');
    src1.abort();
    const srcRes = await srcPublish;
    assert.equal(srcRes.ok, true, 'source controller signal with dependants must not fail INVALID_INPUT');
    assert.equal(srcRes.value[0].status, 'unknown');
    void comp1;

    // 2. Live composite signal without kResultSignalWeakRef (including lazy-follow when stripFollowing=true)
    //    must pass both pre-attach and post-attach inspectSignal and transmit EVENT frame before abort.
    const src2 = new AbortController();
    const comp2 = stripNewerCompositeSyms(AbortSignal.any([src2.signal]));
    const beforeComp = countEventFrames();
    const compPublish = pool.publish(signedBytes, comp2);
    await flush();
    assert.equal(countEventFrames(), beforeComp + 1, 'composite signal must transmit EVENT frame before abort');
    src2.abort();
    const compRes = await compPublish;
    assert.equal(compRes.ok, true, 'earlier Node 24 composite AbortSignal must not fail INVALID_INPUT');
    assert.equal(compRes.value[0].status, 'unknown');

    // 3. Empty, nested empty, and pre-aborted composite signals behave identically.
    assert.deepEqual(
      await pool.publish(signedBytes, stripNewerCompositeSyms(AbortSignal.any([AbortSignal.abort()]))),
      { ok: false, code: 'CANCELLED' },
    );
    const beforeEmpty = countEventFrames();
    const emptyRes = await pool.publish(signedBytes, stripNewerCompositeSyms(AbortSignal.any([])));
    assert.equal(emptyRes.ok, true);
    assert.equal(countEventFrames(), beforeEmpty + 1);
    const nestedCompatRes = await pool.publish(
      signedBytes,
      stripNewerCompositeSyms(AbortSignal.any([stripNewerCompositeSyms(AbortSignal.any([]))])),
    );
    assert.equal(nestedCompatRes.ok, true);
    assert.equal(countEventFrames(), beforeEmpty + 2);

    // 4. Forgery checks: plain Set, genuine SafeSet with fake WeakRef object, and genuine SafeSet with
    //    global WeakRef (not SafeWeakRef) all fail closed with INVALID_INPUT and zero deref() calls.
    const src3 = new AbortController();
    const forgedPlainSet = stripNewerCompositeSyms(AbortSignal.any([src3.signal]));
    forgedPlainSet[kSourceSignals] = new Set([{ deref: () => src3.signal }]);
    assert.deepEqual(await pool.publish(signedBytes, forgedPlainSet), { ok: false, code: 'INVALID_INPUT' });

    let fakeDerefHits = 0;
    const forgedFakeRef = stripNewerCompositeSyms(AbortSignal.any([src3.signal]));
    Set.prototype.add.call(forgedFakeRef[kSourceSignals], {
      deref() { fakeDerefHits++; return src3.signal; },
    });
    assert.deepEqual(await pool.publish(signedBytes, forgedFakeRef), { ok: false, code: 'INVALID_INPUT' });
    assert.equal(fakeDerefHits, 0);

    const forgedGlobalWeakRef = stripNewerCompositeSyms(AbortSignal.any([src3.signal]));
    Set.prototype.add.call(forgedGlobalWeakRef[kSourceSignals], new WeakRef(src3.signal));
    assert.deepEqual(await pool.publish(signedBytes, forgedGlobalWeakRef), { ok: false, code: 'INVALID_INPUT' });

    await pool.dispose();
  }
});

