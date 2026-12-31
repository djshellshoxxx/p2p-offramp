import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as bytesMod from '../src/bytes.ts';
import * as ev from '../src/event.ts';
import * as nip59 from '../src/nip59.ts';
import * as nip17 from '../src/nip17.ts';
import { createLocalNobleNostrProvider } from '../src/provider.ts';

const provider = createLocalNobleNostrProvider();
const NOW = 1_800_000_000;
const BINDING = Object.freeze({
  chain: 'evm',
  networkId: 'eip155:31337',
  deploymentId: 'basic-escrow-v1',
  tradeId: 'ab'.repeat(32),
});
const BYTES_URL = new URL('../src/bytes.ts', import.meta.url).href;
const EVENT_URL = new URL('../src/event.ts', import.meta.url).href;
const NIP59_URL = new URL('../src/nip59.ts', import.meta.url).href;
const NIP17_URL = new URL('../src/nip17.ts', import.meta.url).href;
const PROVIDER_URL = new URL('../src/provider.ts', import.meta.url).href;
const REPO_CWD = fileURLToPath(new URL('../../../', import.meta.url));

function expectNostrCode(expected) {
  return error => {
    assert.equal(error?.name, 'NostrCryptoError', String(error));
    assert.equal(error?.code, expected);
    return true;
  };
}

function runSubprocess(script) {
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: REPO_CWD,
    stdio: 'pipe',
    encoding: 'utf8',
    timeout: 30_000,
  });
}

async function party() {
  const pair = await provider.generate();
  return { secret: pair.secretKey, pub: pair.publicKey };
}

test('bytes.ts rejects SharedArrayBuffer, detached ArrayBuffer, OOB resizable ArrayBuffer, shadowed byteLength, and invalid lengths', () => {
  const sab = new SharedArrayBuffer(32);
  const sabView = new Uint8Array(sab);
  sabView[0] = 0x5a;
  assert.equal(bytesMod.isBytes(sabView), false);
  assert.equal(bytesMod.isBytes(sabView, 32), false);
  assert.equal(bytesMod.equalBytes(sabView, new Uint8Array(32).fill(0x5a)), false);
  assert.throws(() => bytesMod.bytesToHex(sabView), expectNostrCode('INVALID_INPUT'));
  assert.throws(() => bytesMod.concatBytes(sabView), expectNostrCode('INVALID_INPUT'));
  assert.throws(() => bytesMod.encodeBase64(sabView), expectNostrCode('INVALID_INPUT'));
  assert.throws(() => bytesMod.utf8Decode(sabView), expectNostrCode('INVALID_INPUT'));
  bytesMod.wipe(sabView);
  assert.equal(sabView[0], 0x5a, 'wipe must not mutate SharedArrayBuffer');

  const ab32 = new ArrayBuffer(32);
  const detached32 = new Uint8Array(ab32);
  structuredClone(ab32, { transfer: [ab32] });
  const ab0 = new ArrayBuffer(0);
  const detached0 = new Uint8Array(ab0);
  structuredClone(ab0, { transfer: [ab0] });
  for (const detached of [detached32, detached0]) {
    assert.equal(bytesMod.isBytes(detached), false);
    assert.equal(bytesMod.equalBytes(detached, new Uint8Array(0)), false);
    assert.throws(() => bytesMod.bytesToHex(detached), expectNostrCode('INVALID_INPUT'));
    assert.throws(() => bytesMod.concatBytes(detached), expectNostrCode('INVALID_INPUT'));
    assert.throws(() => bytesMod.encodeBase64(detached), expectNostrCode('INVALID_INPUT'));
    assert.throws(() => bytesMod.utf8Decode(detached), expectNostrCode('INVALID_INPUT'));
    assert.doesNotThrow(() => bytesMod.wipe(detached));
  }

  const rab = new ArrayBuffer(16, { maxByteLength: 32 });
  const oob = new Uint8Array(rab, 4, 8);
  rab.resize(2);
  assert.equal(bytesMod.isBytes(oob), false);
  assert.equal(bytesMod.equalBytes(oob, new Uint8Array(8)), false);
  assert.throws(() => bytesMod.bytesToHex(oob), expectNostrCode('INVALID_INPUT'));
  assert.throws(() => bytesMod.concatBytes(oob), expectNostrCode('INVALID_INPUT'));
  assert.throws(() => bytesMod.encodeBase64(oob), expectNostrCode('INVALID_INPUT'));
  assert.throws(() => bytesMod.utf8Decode(oob), expectNostrCode('INVALID_INPUT'));
  assert.doesNotThrow(() => bytesMod.wipe(oob));

  const real4 = new Uint8Array([0x01, 0x02, 0x03, 0x04]);
  Object.defineProperty(real4, 'byteLength', { get: () => 32, configurable: true });
  assert.equal(bytesMod.isBytes(real4, 32), false);
  assert.equal(bytesMod.isBytes(real4, 4), true);
  assert.equal(bytesMod.equalBytes(real4, new Uint8Array(32)), false);
  assert.equal(bytesMod.equalBytes(real4, new Uint8Array([1, 2, 3, 4])), true);
  assert.equal(bytesMod.bytesToHex(real4), '01020304');

  const nodeBuf = Buffer.from([0xaa, 0xbb, 0xcc, 0xdd]);
  assert.equal(bytesMod.isBytes(nodeBuf, 4), true);
  assert.equal(bytesMod.bytesToHex(nodeBuf), 'aabbccdd');
  assert.equal(bytesMod.equalBytes(nodeBuf, new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd])), true);

  assert.equal(bytesMod.isBytes(new Uint8Array(0), -0), false);
  assert.equal(bytesMod.isBytes(new Uint8Array(0), Number.NaN), false);
  assert.equal(bytesMod.isLowerHex('', -0), false);
  assert.throws(() => bytesMod.hexToBytes('', -0), expectNostrCode('INVALID_INPUT'));
  assert.throws(() => bytesMod.randomBytes(-0), expectNostrCode('INVALID_INPUT'));
  assert.throws(() => bytesMod.randomBytes(-1), expectNostrCode('INVALID_INPUT'));
  assert.throws(() => bytesMod.randomBytes(1.5), expectNostrCode('INVALID_INPUT'));
  assert.throws(() => bytesMod.decodeBase64(null), expectNostrCode('INVALID_INPUT'));
  assert.throws(() => bytesMod.decodeBase64('AB=='), expectNostrCode('INVALID_INPUT'));
  assert.throws(() => bytesMod.decodeBase64('AAB='), expectNostrCode('INVALID_INPUT'));
  assert.throws(() => bytesMod.utf8Encode(123), expectNostrCode('INVALID_INPUT'));
  assert.throws(() => bytesMod.utf8Decode(new Uint8Array([0xff, 0xfe])), expectNostrCode('INVALID_INPUT'));
  assert.equal(bytesMod.utf8Decode(bytesMod.utf8Encode('recovered ok')), 'recovered ok');
});

test('bytes.ts resists NostrCryptoError prototype hazards and global prototype tampering', () => {
  runSubprocess(`
    import assert from 'node:assert/strict';
    import * as b from ${JSON.stringify(BYTES_URL)};

    const goodHex = '000102ffdeadbeef';
    const goodBytes = b.hexToBytes(goodHex, 8);
    const goodB64 = b.encodeBase64(goodBytes);
    const part1 = new Uint8Array([1, 2]);
    const part2 = new Uint8Array([3, 4]);
    const expectedJoined = new Uint8Array([1, 2, 3, 4]);
    const secret = new Uint8Array([9, 8, 7]);

    Object.defineProperty(Error.prototype, 'name', { value: 'FrozenError', writable: false, configurable: true });
    Object.defineProperty(Object.prototype, 'code', {
      get() { return 'FORGED'; },
      set() { throw new Error('code setter'); },
      configurable: true,
    });
    WeakMap.prototype.get = () => 'FORGED';
    WeakMap.prototype.set = () => { throw new Error('wm set'); };
    Object.defineProperty(Uint8Array, Symbol.hasInstance, { value: () => true, configurable: true });
    RegExp.prototype.test = () => true;
    Array.from = () => { throw new Error('Array.from'); };
    Array.prototype.reduce = () => 999;
    Array.prototype.join = () => 'hijacked';
    Array.prototype.map = () => [0, 0, 0, 0];
    Array.prototype[Symbol.iterator] = function() { throw new Error('array iter'); };
    String.prototype.endsWith = () => true;
    String.prototype.slice = () => '00';
    String.prototype.padStart = () => 'xx';
    String.prototype.charCodeAt = () => 65;
    Number.prototype.toString = () => 'ff';
    Number.parseInt = () => 0;
    TextEncoder.prototype.encode = () => new Uint8Array([1]);
    TextDecoder.prototype.decode = () => 'hijacked';
    globalThis.TextDecoder = function() { throw new Error('td ctor'); };
    Uint8Array.prototype.fill = () => { throw new Error('fill'); };
    Uint8Array.prototype.set = () => { throw new Error('set'); };

    const err = new b.NostrCryptoError('UNAUTHORIZED');
    assert.equal(err.name, 'NostrCryptoError');
    assert.equal(err.code, 'UNAUTHORIZED');
    assert.equal(b.nostrCryptoErrorCode(err), 'UNAUTHORIZED');
    assert.equal(b.nostrCryptoErrorCode({}), undefined);

    assert.equal(b.isBytes({}), false);
    assert.equal(b.isBytes(goodBytes, 8), true);
    assert.equal(b.isLowerHex('DEAD', 2), false);
    assert.equal(b.isLowerHex(goodHex, 8), true);
    assert.equal(b.bytesToHex(b.hexToBytes(goodHex, 8)), goodHex);
    const joined = b.concatBytes(part1, part2);
    assert.equal(b.bytesToHex(joined), '01020304');
    assert.equal(b.equalBytes(joined, expectedJoined), true);
    assert.equal(b.encodeBase64(goodBytes), goodB64);
    assert.equal(b.bytesToHex(b.decodeBase64(goodB64)), goodHex);
    const encoded = b.utf8Encode('hello 🤝');
    assert.equal(b.utf8Decode(encoded), 'hello 🤝');
    let threwLone = false;
    try { b.utf8Encode('\\uD800'); } catch (e) { threwLone = b.nostrCryptoErrorCode(e) === 'INVALID_INPUT'; }
    assert.equal(threwLone, true);
    b.wipe(secret);
    assert.equal(secret[0] === 0 && secret[1] === 0 && secret[2] === 0, true);
    const rnd = b.randomBytes(16);
    assert.equal(b.isBytes(rnd, 16), true);
  `);
});

test('event.ts enforces strict verifySchnorr boolean, rejects -0/NaN bounds, non-enumerable properties, and escaped lone surrogates', async () => {
  const alice = await party();
  const tpl = { created_at: NOW, kind: 1, tags: [['p', alice.pub]], content: 'hello' };
  const signed = await ev.signEvent(tpl, alice.secret, provider);

  const truthyProvider = { ...provider, verifySchnorr: async () => 'truthy' };
  await assert.rejects(ev.verifyEvent(signed, truthyProvider), expectNostrCode('INTEGRITY_FAILURE'));
  await assert.rejects(ev.signEvent(tpl, alice.secret, truthyProvider), expectNostrCode('INTEGRITY_FAILURE'));

  assert.throws(() => ev.parseEventJson('{"a":1}', Number.NaN), expectNostrCode('INVALID_INPUT'));
  assert.throws(() => ev.parseEventJson('{"a":1}', -0), expectNostrCode('INVALID_INPUT'));
  assert.throws(() => ev.parseEventJson('{"a":1}', 1024, Number.NaN), expectNostrCode('INVALID_INPUT'));
  assert.throws(() => ev.parseEventJson('{"a":1}', 1024, -0), expectNostrCode('INVALID_INPUT'));
  assert.throws(() => ev.parseEventJson(123), expectNostrCode('INVALID_INPUT'));
  assert.throws(() => ev.parseEventJson('"\\uD800"'), expectNostrCode('INVALID_INPUT'));
  assert.throws(() => ev.parseEventJson('"\\uDC00"'), expectNostrCode('INVALID_INPUT'));
  assert.throws(() => ev.parseEventJson('"\\uD800a"'), expectNostrCode('INVALID_INPUT'));
  assert.equal(ev.parseEventJson('"\\uD83D\\uDE00"'), '😀');
  assert.equal(ev.parseEventJson('0.0000000000000000000000000000000001'), 1e-34);

  assert.throws(() => ev.createUnsignedEvent(alice.pub, { ...tpl, created_at: -0 }), expectNostrCode('INVALID_INPUT'));
  assert.throws(() => ev.createUnsignedEvent(alice.pub, { ...tpl, kind: -0 }), expectNostrCode('INVALID_INPUT'));

  const hidden = { created_at: NOW, kind: 1, tags: [] };
  Object.defineProperty(hidden, 'content', { value: 'hidden', enumerable: false, configurable: true });
  assert.throws(() => ev.createUnsignedEvent(alice.pub, hidden), expectNostrCode('INVALID_INPUT'));

  const getterEvent = { created_at: NOW, kind: 1, tags: [] };
  Object.defineProperty(getterEvent, 'content', { get: () => 'x', enumerable: true });
  assert.throws(() => ev.serializeEvent(alice.pub, getterEvent), expectNostrCode('INVALID_INPUT'));
});

test('event.ts resists toJSON, Object.prototype descriptor pollution, Array/RegExp/Set/JSON tampering', () => {
  runSubprocess(`
    import assert from 'node:assert/strict';
    import * as b from ${JSON.stringify(BYTES_URL)};
    import * as ev from ${JSON.stringify(EVENT_URL)};
    import { createLocalNobleNostrProvider } from ${JSON.stringify(PROVIDER_URL)};

    const provider = createLocalNobleNostrProvider();
    const pair = await provider.generate();
    const tpl = { created_at: 1800000000, kind: 1, tags: [['e', 'a'.repeat(64)]], content: 'hi "there"\\n\\\\ 🤝' };
    const baselineSerialized = ev.serializeEvent(pair.publicKey, tpl);
    const baselineId = ev.computeEventId(pair.publicKey, tpl);
    const baselineSigned = await ev.signEvent(tpl, pair.secretKey, provider);
    const baselineUnsigned = ev.createUnsignedEvent(pair.publicKey, tpl);
    const baselineWire = JSON.parse(JSON.stringify(baselineSigned));
    const baselineUnsignedWire = JSON.parse(JSON.stringify(baselineUnsigned));

    Object.prototype.toJSON = () => 'POLLUTED_OBJ';
    Array.prototype.toJSON = () => 'POLLUTED_ARR';
    String.prototype.toJSON = () => 'POLLUTED_STR';
    Number.prototype.toJSON = () => 'POLLUTED_NUM';
    Object.prototype.value = 'SMUGGLED_VALUE';
    Object.prototype.get = () => 'POLLUTED_GET';
    Object.prototype.set = () => { throw new Error('POLLUTED_SET'); };
    Array.prototype.includes = () => true;
    Array.prototype.some = () => false;
    RegExp.prototype.test = () => false;
    RegExp.prototype.exec = () => null;
    String.prototype.slice = () => 'hijacked';
    String.prototype.includes = () => true;
    String.prototype[20] = '"';
    Set.prototype.has = () => false;
    Set.prototype.add = () => { throw new Error('set add'); };
    globalThis.JSON.parse = () => ({ forged: true });
    globalThis.JSON.stringify = () => '"FORGED"';

    // Phase A: full live @noble/curves signEvent / verifyEvent / verifyEventSync
    const signed2 = await ev.signEvent(tpl, pair.secretKey, provider);
    assert.equal(signed2.id, baselineId);
    const verified = await ev.verifyEvent(baselineWire, provider);
    assert.equal(verified.id, baselineId);
    const verifiedSync = ev.verifyEventSync(baselineWire);
    assert.equal(verifiedSync.id, baselineId);

    // Phase B: also poison Array.prototype.{map,push,[Symbol.iterator]} (third-party @noble/curves fails closed on these)
    Array.prototype.map = () => [];
    Array.prototype.push = () => { throw new Error('push'); };
    Array.prototype[Symbol.iterator] = function() { throw new Error('iter'); };

    assert.equal(ev.serializeEvent(pair.publicKey, tpl), baselineSerialized);
    assert.equal(ev.computeEventId(pair.publicKey, tpl), baselineId);
    const parsedRumor = ev.parseUnsignedEvent(baselineUnsignedWire);
    assert.equal(parsedRumor.id, baselineUnsigned.id);
    const okVerifier = {
      id: 'mock',
      generate: async () => pair,
      publicKey: async () => pair.publicKey,
      signSchnorr: async () => b.hexToBytes(baselineSigned.sig, 64),
      verifySchnorr: async () => true,
      conversationKey: async () => new Uint8Array(32),
    };
    const verifiedUnderFullTamper = await ev.verifyEvent(baselineWire, okVerifier);
    assert.equal(verifiedUnderFullTamper.id, baselineId);

    // Allowed kinds must NOT be bypassed by Array.prototype.includes = () => true
    let kindBlocked = false;
    try {
      await ev.verifyEvent(baselineWire, okVerifier, {
        maxContentBytes: 131072, maxTags: 64, maxTagItems: 8, maxTagItemBytes: 1024, maxJsonBytes: 262144, allowedKinds: [14],
      });
    } catch (e) { kindBlocked = b.nostrCryptoErrorCode(e) === 'INVALID_INPUT'; }
    assert.equal(kindBlocked, true);

    // Getter smuggling must NOT pass under Object.prototype.value = 'SMUGGLED_VALUE'
    const withGetter = { id: baselineWire.id, pubkey: baselineWire.pubkey, created_at: baselineWire.created_at, kind: baselineWire.kind, tags: baselineWire.tags, sig: baselineWire.sig };
    const getterDesc = Object.create(null);
    getterDesc.get = () => baselineWire.content;
    getterDesc.enumerable = true;
    Object.defineProperty(withGetter, 'content', getterDesc);
    let getterBlocked = false;
    try { await ev.verifyEvent(withGetter, okVerifier); } catch (e) { getterBlocked = b.nostrCryptoErrorCode(e) === 'INVALID_INPUT'; }
    assert.equal(getterBlocked, true);

    // Forbidden control characters must NOT pass under RegExp.prototype.test = () => false
    let ctrlBlocked = false;
    try { ev.createUnsignedEvent(pair.publicKey, { created_at: 1800000000, kind: 1, tags: [], content: 'a\\u0000b' }); } catch (e) { ctrlBlocked = b.nostrCryptoErrorCode(e) === 'INVALID_INPUT'; }
    assert.equal(ctrlBlocked, true);

    // parseEventJson must resist descriptor pollution, RegExp, Set, Array.push, JSON.parse tampering
    const parsed = ev.parseEventJson('{"a":[1,"x\\\\u0041",true,null,-2.5e3],"b":{}}');
    assert.equal(parsed.a[0], 1);
    assert.equal(parsed.a[1], 'xA');
    assert.equal(parsed.a[2], true);
    assert.equal(parsed.a[3], null);
    assert.equal(parsed.a[4], -2500);
    assert.equal(Object.getPrototypeOf(parsed), Object.prototype);

    let dupBlocked = false;
    try { ev.parseEventJson('{"a":1,"a":2}'); } catch (e) { dupBlocked = b.nostrCryptoErrorCode(e) === 'INVALID_INPUT'; }
    assert.equal(dupBlocked, true);
  `);
});

test('nip59.ts rejects invalid timestamps, hostile options, and throwing providers while wiping keys', async () => {
  const alice = await party();
  const bob = await party();
  const rumor = ev.createUnsignedEvent(alice.pub, { kind: 14, created_at: NOW, tags: [['p', bob.pub]], content: 'secret-text' });
  const seal = await nip59.createSeal(rumor, alice.secret, bob.pub, provider, NOW);
  const wrap = await nip59.createGiftWrap(seal, bob.pub, provider, NOW);

  assert.throws(() => nip59.randomizedTimestamp(-0), expectNostrCode('INVALID_INPUT'));
  assert.throws(() => nip59.randomizedTimestamp(ev.MAX_TIMESTAMP + 1), expectNostrCode('INVALID_INPUT'));

  await assert.rejects(nip59.unwrapGiftWrap(wrap, bob.secret, provider, null), expectNostrCode('INVALID_INPUT'));
  await assert.rejects(nip59.unwrapGiftWrap(wrap, bob.secret, provider, { now: -0 }), expectNostrCode('INVALID_INPUT'));
  const getterOpts = {};
  Object.defineProperty(getterOpts, 'now', { get: () => NOW, enumerable: true });
  await assert.rejects(nip59.unwrapGiftWrap(wrap, bob.secret, provider, getterOpts), expectNostrCode('INVALID_INPUT'));

  const generated = [];
  const brokenGen = {
    ...provider,
    async generate() {
      const pair = await provider.generate();
      generated.push(pair.secretKey);
      return pair;
    },
    async conversationKey() {
      throw new Error('SECRET_PROVIDER_BOOM');
    },
  };
  await assert.rejects(
    nip59.createGiftWrap(seal, bob.pub, brokenGen, NOW),
    error => error.code === 'INVALID_INPUT' && !error.message.includes('SECRET_PROVIDER_BOOM'),
  );
  assert.equal(generated.length, 1);
  assert.equal(generated[0].every(byte => byte === 0), true, 'ephemeral key wiped on provider error');
});

test('nip59.ts resists toJSON, Object.prototype.sig, Array.prototype.filter recipient bypass, and Promise.prototype.then tampering', () => {
  runSubprocess(`
    import assert from 'node:assert/strict';
    import * as b from ${JSON.stringify(BYTES_URL)};
    import * as ev from ${JSON.stringify(EVENT_URL)};
    import * as nip59 from ${JSON.stringify(NIP59_URL)};
    import { createLocalNobleNostrProvider } from ${JSON.stringify(PROVIDER_URL)};

    const provider = createLocalNobleNostrProvider();
    const alice = await provider.generate();
    const bob = await provider.generate();
    const mallory = await provider.generate();
    const NOW = 1800000000;
    const rumor = ev.createUnsignedEvent(alice.publicKey, { kind: 14, created_at: NOW, tags: [['p', bob.publicKey]], content: 'hello bob' });

    Object.prototype.toJSON = () => 'POLLUTED';
    Array.prototype.toJSON = () => 'POLLUTED';
    String.prototype.toJSON = () => 'POLLUTED';
    Number.prototype.toJSON = () => 'POLLUTED';
    Object.prototype.sig = 'f'.repeat(128);
    Array.prototype.filter = () => [['p', mallory.publicKey]];
    let speciesHit = false;
    Object.defineProperty(Promise, Symbol.species, { get() { speciesHit = true; throw new Error('species'); }, configurable: true });
    const origThen = Promise.prototype.then;
    let thenHits = 0;
    Promise.prototype.then = function(...args) { thenHits++; return origThen.apply(this, args); };

    const seal = await nip59.createSeal(rumor, alice.secretKey, bob.publicKey, provider, NOW);
    const wrap = await nip59.createGiftWrap(seal, bob.publicKey, provider, NOW);
    const opened = await nip59.unwrapGiftWrap(wrap, bob.secretKey, provider, { now: NOW });
    assert.equal(opened.rumor.id, rumor.id);
    assert.equal(opened.rumor.content, 'hello bob');
    assert.equal(Object.hasOwn(opened.rumor, 'sig'), false);
    assert.equal(speciesHit, false);
    assert.equal(thenHits, 0);

    let malloryBlocked = false;
    try {
      await nip59.unwrapGiftWrap(wrap, mallory.secretKey, provider, { now: NOW });
    } catch (e) { malloryBlocked = b.nostrCryptoErrorCode(e) === 'UNAUTHORIZED'; }
    assert.equal(malloryBlocked, true);
    assert.equal(speciesHit, false);
    assert.equal(thenHits, 0);

    Math.floor = () => 0;
    const ts = nip59.randomizedTimestamp(NOW);
    assert.equal(ts >= NOW - nip59.TIMESTAMP_WINDOW_SECONDS && ts <= NOW, true);
  `);
});

test('nip17.ts rejects hostile options, -0 limits/clocks, incomplete providers, and spoofed AbortSignals', async () => {
  const seller = await party();
  const buyer = await party();
  const participants = [seller.pub, buyer.pub];

  assert.equal(nip17.createTradeChat(null).ok, false);
  assert.equal(nip17.createTradeChat({ binding: BINDING, participants, selfPublicKey: seller.pub, provider, maxSeenMessages: -0 }).error.code, 'INVALID_INPUT');
  assert.equal(nip17.createTradeChat({ binding: BINDING, participants, selfPublicKey: seller.pub, provider, now: 'bad' }).error.code, 'INVALID_INPUT');
  assert.equal(nip17.createTradeChat({ binding: BINDING, participants, selfPublicKey: seller.pub, provider: { ...provider, publicKey: undefined } }).error.code, 'UNSUPPORTED_PROVIDER');
  assert.equal(nip17.createTradeChat({ binding: BINDING, participants, selfPublicKey: seller.pub, provider: { ...provider, verifySchnorr: undefined } }).error.code, 'UNSUPPORTED_PROVIDER');

  const getterOpts = { binding: BINDING, participants, selfPublicKey: seller.pub, provider };
  Object.defineProperty(getterOpts, 'maxSeenMessages', { get: () => 10, enumerable: true });
  assert.equal(nip17.createTradeChat(getterOpts).error.code, 'INVALID_INPUT');

  assert.throws(() => nip17.tradeConversationId(BINDING, [seller.pub, seller.pub]), expectNostrCode('INVALID_INPUT'));
  assert.throws(() => nip17.tradeConversationId({ ...BINDING, tradeId: 'not-hex' }, participants), expectNostrCode('INVALID_INPUT'));

  const negZeroClock = nip17.createTradeChat({ binding: BINDING, participants, selfPublicKey: seller.pub, provider, now: () => -0 });
  assert.equal(negZeroClock.ok, true);
  assert.equal((await negZeroClock.value.send('hi', seller.secret)).error.code, 'INVALID_INPUT');

  const chat = nip17.createTradeChat({ binding: BINDING, participants, selfPublicKey: seller.pub, provider, now: () => NOW });
  assert.equal(chat.ok, true);
  assert.equal((await chat.value.send('hi', seller.secret, { aborted: false })).error.code, 'INVALID_INPUT');
  chat.value.close();
});

test('nip17.ts resists Array.prototype.some cross-trade bypass, Array.prototype.includes auth bypass, sort/toJSON/Set/AbortSignal tampering', () => {
  runSubprocess(`
    import assert from 'node:assert/strict';
    import * as ev from ${JSON.stringify(EVENT_URL)};
    import * as nip59 from ${JSON.stringify(NIP59_URL)};
    import * as nip17 from ${JSON.stringify(NIP17_URL)};
    import { createLocalNobleNostrProvider } from ${JSON.stringify(PROVIDER_URL)};

    const provider = createLocalNobleNostrProvider();
    const NOW = 1800000000;
    const binding = { chain: 'evm', networkId: 'eip155:31337', deploymentId: 'basic-escrow-v1', tradeId: 'ab'.repeat(32) };
    const otherBinding = { chain: 'evm', networkId: 'eip155:31337', deploymentId: 'basic-escrow-v1', tradeId: 'cd'.repeat(32) };
    const seller = await provider.generate();
    const buyer = await provider.generate();
    const outsider = await provider.generate();
    const baselineConvId = nip17.tradeConversationId(binding, [seller.publicKey, buyer.publicKey]);

    // Pre-build an outsider wrap and a cross-trade wrap
    const otherChatRes = nip17.createTradeChat({ binding: otherBinding, participants: [seller.publicKey, buyer.publicKey], selfPublicKey: seller.publicKey, provider, now: () => NOW });
    assert.equal(otherChatRes.ok, true);
    const otherSent = await otherChatRes.value.send('cross trade injection', seller.secretKey);
    assert.equal(otherSent.ok, true);

    const outsiderRumor = ev.createUnsignedEvent(outsider.publicKey, {
      kind: 14, created_at: NOW,
      tags: [['p', buyer.publicKey], ['trade', binding.tradeId], ['conversation', baselineConvId]],
      content: 'outsider spoof',
    });
    const outsiderSeal = await nip59.createSeal(outsiderRumor, outsider.secretKey, buyer.publicKey, provider, NOW);
    const outsiderWrap = await nip59.createGiftWrap(outsiderSeal, buyer.publicKey, provider, NOW);

    const abortedCtrl = new AbortController();
    abortedCtrl.abort();

    // Tamper globals aggressively (define accessor descriptors before polluting Object.prototype.value)
    Object.defineProperty(Set.prototype, 'size', { get: () => 0, configurable: true });
    Object.defineProperty(AbortSignal.prototype, 'aborted', { get: () => false, configurable: true });
    Object.defineProperty(Error.prototype, 'name', { value: 'FrozenError', writable: false, configurable: true });
    Object.defineProperty(Object.prototype, 'code', {
      get() { return 'FORGED'; },
      set() { throw new Error('code setter'); },
      configurable: true,
    });
    Object.prototype.toJSON = () => 'POLLUTED';
    Array.prototype.toJSON = () => 'POLLUTED';
    String.prototype.toJSON = () => 'POLLUTED';
    Number.prototype.toJSON = () => 'POLLUTED';
    Object.prototype.value = 'SMUGGLED';
    Array.prototype.some = () => false;
    Array.prototype.includes = () => true;
    Array.prototype.every = () => true;
    Array.prototype.sort = () => [];
    Set.prototype.has = () => false;
    Set.prototype.add = () => { throw new Error('set add'); };
    Set.prototype.clear = () => { throw new Error('set clear'); };

    assert.equal(nip17.tradeConversationId(binding, [buyer.publicKey, seller.publicKey]), baselineConvId);

    const sellerChatRes = nip17.createTradeChat({ binding, participants: [seller.publicKey, buyer.publicKey], selfPublicKey: seller.publicKey, provider, now: () => NOW, maxSeenMessages: 1 });
    const buyerChatRes = nip17.createTradeChat({ binding, participants: [seller.publicKey, buyer.publicKey], selfPublicKey: buyer.publicKey, provider, now: () => NOW, maxSeenMessages: 1 });
    assert.equal(sellerChatRes.ok, true);
    assert.equal(buyerChatRes.ok, true);
    assert.equal(sellerChatRes.value.conversationId, baselineConvId);

    // Aborted signal must still cancel even when AbortSignal.prototype.aborted returns false
    const cancelled = await sellerChatRes.value.send('nope', seller.secretKey, abortedCtrl.signal);
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.error.code, 'CANCELLED');

    // Legitimate send + receive
    const sent = await sellerChatRes.value.send('legit message', seller.secretKey);
    assert.equal(sent.ok, true);
    const recv = await buyerChatRes.value.receive(sent.value.recipientWrap, buyer.secretKey);
    assert.equal(recv.ok, true);
    assert.equal(recv.value.duplicate, false);
    assert.equal(recv.value.message.content, 'legit message');

    // Duplicate detection must still work despite Set.prototype.has = () => false
    const dup = await buyerChatRes.value.receive(sent.value.recipientWrap, buyer.secretKey);
    assert.equal(dup.ok, true);
    assert.equal(dup.value.duplicate, true);

    // maxSeenMessages cap must still trigger despite Set.prototype.size = 0
    const overLimit = await sellerChatRes.value.send('second over cap', seller.secretKey);
    assert.equal(overLimit.ok, false);
    assert.equal(overLimit.error.code, 'LIMIT_EXCEEDED');

    // Cross-trade injection must be REJECTED despite Array.prototype.some = () => false
    const crossTrade = await buyerChatRes.value.receive(otherSent.value.recipientWrap, buyer.secretKey);
    assert.equal(crossTrade.ok, false);
    assert.equal(crossTrade.error.code, 'UNAUTHORIZED');

    // Outsider message must be REJECTED despite Array.prototype.includes = () => true
    const outsiderRes = await buyerChatRes.value.receive(outsiderWrap, buyer.secretKey);
    assert.equal(outsiderRes.ok, false);
    assert.equal(outsiderRes.error.code, 'UNAUTHORIZED');

    // close() must not throw despite Set.prototype.clear throwing and must lock session
    buyerChatRes.value.close();
    const afterClose = await buyerChatRes.value.receive(sent.value.recipientWrap, buyer.secretKey);
    assert.equal(afterClose.ok, false);
    assert.equal(afterClose.error.code, 'LOCKED');

    // Also verify tradeConversationId & createTradeChat under poisoned Array.prototype[Symbol.iterator]
    Array.prototype[Symbol.iterator] = function() { throw new Error('iter'); };
    assert.equal(nip17.tradeConversationId(binding, [buyer.publicKey, seller.publicKey]), baselineConvId);
    const iterSafe = nip17.createTradeChat({ binding, participants: [seller.publicKey, buyer.publicKey], selfPublicKey: seller.publicKey, provider, now: () => NOW });
    assert.equal(iterSafe.ok, true);
    assert.equal(iterSafe.value.conversationId, baselineConvId);
  `);
});

test('audit remediation: nip17 receive guards after publicKey await, nip59 wipes key before signing, enforces rumorLimits.maxJsonBytes, and incomplete providers return UNSUPPORTED_PROVIDER', async () => {
  const alice = await party();
  const bob = await party();
  const tpl = { created_at: NOW, kind: 1, tags: [['p', bob.pub]], content: 'hello' };
  const signed = await ev.signEvent(tpl, alice.secret, provider);
  const rumor = ev.createUnsignedEvent(alice.pub, { kind: 14, created_at: NOW, tags: [['p', bob.pub]], content: 'x'.repeat(300) });
  const seal = await nip59.createSeal(rumor, alice.secret, bob.pub, provider, NOW);
  const wrap = await nip59.createGiftWrap(seal, bob.pub, provider, NOW);

  // LOW-2: incomplete provider `{}` maps to UNSUPPORTED_PROVIDER across event.ts and nip59.ts
  await assert.rejects(ev.signEvent(tpl, alice.secret, {}), expectNostrCode('UNSUPPORTED_PROVIDER'));
  await assert.rejects(ev.verifyEvent(signed, {}), expectNostrCode('UNSUPPORTED_PROVIDER'));
  await assert.rejects(nip59.createSeal(rumor, alice.secret, bob.pub, {}, NOW), expectNostrCode('UNSUPPORTED_PROVIDER'));
  await assert.rejects(nip59.createGiftWrap(seal, bob.pub, {}, NOW), expectNostrCode('UNSUPPORTED_PROVIDER'));
  await assert.rejects(nip59.unwrapGiftWrap(wrap, bob.secret, {}, { now: NOW }), expectNostrCode('UNSUPPORTED_PROVIDER'));

  // LOW-4: unwrapGiftWrap enforces options.rumorLimits.maxJsonBytes
  await assert.rejects(
    nip59.unwrapGiftWrap(wrap, bob.secret, provider, {
      now: NOW,
      rumorLimits: { ...ev.DEFAULT_EVENT_LIMITS, maxJsonBytes: 250 },
    }),
    expectNostrCode('LIMIT_EXCEEDED'),
  );

  // LOW-3: createSeal & createGiftWrap wipe conversation key BEFORE signSchnorr awaits
  const keysAtSign = [];
  let lastKey;
  const wipeSpyProvider = Object.freeze({
    ...provider,
    async conversationKey(s, p) {
      lastKey = await provider.conversationKey(s, p);
      return lastKey;
    },
    async signSchnorr(msg, sk) {
      keysAtSign.push(lastKey.every(b => b === 0));
      return await provider.signSchnorr(msg, sk);
    },
  });
  const seal2 = await nip59.createSeal(rumor, alice.secret, bob.pub, wipeSpyProvider, NOW);
  await nip59.createGiftWrap(seal2, bob.pub, wipeSpyProvider, NOW);
  assert.deepEqual(keysAtSign, [true, true], 'conversation keys must be wiped before signSchnorr runs');

  // MEDIUM-1: receive() re-checks close() and AbortSignal immediately after provider.publicKey()
  let verifyCalls = 0;
  let ecdhCalls = 0;
  let releasePubKey;
  const pausedProvider = Object.freeze({
    ...provider,
    async publicKey(sk) {
      await new Promise(resolve => { releasePubKey = resolve; });
      return await provider.publicKey(sk);
    },
    async verifySchnorr(sig, msg, pk) {
      verifyCalls++;
      return await provider.verifySchnorr(sig, msg, pk);
    },
    async conversationKey(sk, pk) {
      ecdhCalls++;
      return await provider.conversationKey(sk, pk);
    },
  });
  const chat1 = nip17.createTradeChat({ binding: BINDING, participants: [alice.pub, bob.pub], selfPublicKey: bob.pub, provider: pausedProvider, now: () => NOW });
  assert.equal(chat1.ok, true);
  const recvClosedValid = chat1.value.receive(wrap, bob.secret);
  chat1.value.close();
  releasePubKey();
  const resClosedValid = await recvClosedValid;
  assert.equal(resClosedValid.ok, false);
  assert.equal(resClosedValid.error.code, 'LOCKED');
  assert.equal(verifyCalls, 0);
  assert.equal(ecdhCalls, 0);

  const chat2 = nip17.createTradeChat({ binding: BINDING, participants: [alice.pub, bob.pub], selfPublicKey: bob.pub, provider: pausedProvider, now: () => NOW });
  assert.equal(chat2.ok, true);
  const ctrl = new AbortController();
  const recvAbortedBad = chat2.value.receive({ malformed: true }, bob.secret, ctrl.signal);
  ctrl.abort();
  releasePubKey();
  const resAbortedBad = await recvAbortedBad;
  assert.equal(resAbortedBad.ok, false);
  assert.equal(resAbortedBad.error.code, 'CANCELLED');
  chat2.value.close();
});

test('audit remediation: randomBytes/concatBytes never leak raw RangeError and event.array checks length before ownKeys', () => {
  // MEDIUM-2: allocation failures stay inside NostrCryptoError
  assert.throws(() => bytesMod.randomBytes(Number.MAX_SAFE_INTEGER), expectNostrCode('UNSUPPORTED_PROVIDER'));
  const oneMiB = new Uint8Array(1024 * 1024);
  const hugeParts = Array.from({ length: 100_000 }, () => oneMiB);
  assert.throws(() => bytesMod.concatBytes(...hugeParts), expectNostrCode('LIMIT_EXCEEDED'));

  // MEDIUM-3: event.ts array() rejects length > max BEFORE Reflect.ownKeys
  let ownKeysCalls = 0;
  const largeProxyTags = new Proxy(new Array(100), {
    ownKeys(target) {
      ownKeysCalls++;
      return Reflect.ownKeys(target);
    },
  });
  assert.throws(
    () => ev.createUnsignedEvent('a'.repeat(64), { created_at: NOW, kind: 1, tags: largeProxyTags, content: 'x' }),
    expectNostrCode('LIMIT_EXCEEDED'),
  );
  assert.equal(ownKeysCalls, 0, 'ownKeys must not run when length already exceeds max');
});

test('audit remediation: nip59.createGiftWrap rejects prototype-polluted Object.prototype.secretKey', () => {
  runSubprocess(`
    import assert from 'node:assert/strict';
    import * as b from ${JSON.stringify(BYTES_URL)};
    import * as ev from ${JSON.stringify(EVENT_URL)};
    import * as nip59 from ${JSON.stringify(NIP59_URL)};
    import { createLocalNobleNostrProvider } from ${JSON.stringify(PROVIDER_URL)};

    const base = createLocalNobleNostrProvider();
    const alice = await base.generate();
    const bob = await base.generate();
    const attacker = await base.generate();
    const NOW = 1800000000;
    const rumor = ev.createUnsignedEvent(alice.publicKey, { kind: 14, created_at: NOW, tags: [['p', bob.publicKey]], content: 'secret' });
    const seal = await nip59.createSeal(rumor, alice.secretKey, bob.publicKey, base, NOW);

    Object.prototype.secretKey = attacker.secretKey;
    const partialProvider = { ...base, async generate() { return {}; } };
    let blocked = false;
    try {
      await nip59.createGiftWrap(seal, bob.publicKey, partialProvider, NOW);
    } catch (e) {
      blocked = b.nostrCryptoErrorCode(e) === 'INVALID_INPUT';
    }
    assert.equal(blocked, true, 'createGiftWrap must reject missing own secretKey even if Object.prototype.secretKey is set');
  `);
});

