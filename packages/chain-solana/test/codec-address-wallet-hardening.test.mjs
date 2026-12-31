import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  SolanaFailure,
  concatBytes,
  decodeBase64,
  decodeKey,
  decimalU64,
  encodeBase58,
  equalBytes,
  failureCode,
  fromHex32,
  hex,
  readUintLE,
  u64LE,
} from '../src/codec.ts';
import { findProgramAddress, isOnCurve } from '../src/address.ts';
import { bindSolanaTrade } from '../src/bind.ts';
import { buildRelease } from '../src/instructions.ts';
import { compileLegacyMessage } from '../src/message.ts';
import {
  checkSignedTransaction,
  connectWalletRole,
  decodeSignature,
  isWalletSession,
  signWithWallet,
  verifySignature,
} from '../src/wallet.ts';
import { BUYER, CHAIN, makeWallet, SELLER } from './lifecycle-support.mjs';
import { bindingOf, key, makeRegistry, makeTerms, ok } from './support.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const CODEC_URL = new URL('../src/codec.ts', import.meta.url).href;
const ADDRESS_URL = new URL('../src/address.ts', import.meta.url).href;
const WALLET_URL = new URL('../src/wallet.ts', import.meta.url).href;

const terms = makeTerms('native', { seller: SELLER.address, buyer: BUYER.address });
const trade = ok(bindSolanaTrade(makeRegistry(), bindingOf(terms), terms));
const message = compileLegacyMessage(SELLER.address, [ok(buildRelease(trade))], key('hardening-bh'));

function runSubprocess(script) {
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  return JSON.parse(out.trim());
}

test('codec: SolanaFailure brand cannot be spoofed via prototype or Symbol.hasInstance', () => {
  const real = new SolanaFailure('UNAUTHORIZED');
  assert.equal(failureCode(real, 'INTEGRITY_FAILURE'), 'UNAUTHORIZED');

  const forgedProto = Object.create(SolanaFailure.prototype);
  forgedProto.code = 'USER_REJECTED';
  assert.equal(failureCode(forgedProto, 'INTEGRITY_FAILURE'), 'INTEGRITY_FAILURE');

  const origHasInstance = Object.getOwnPropertyDescriptor(SolanaFailure, Symbol.hasInstance);
  Object.defineProperty(SolanaFailure, Symbol.hasInstance, {
    configurable: true,
    value: () => true,
  });
  try {
    assert.equal(failureCode({ code: 'USER_REJECTED' }, 'INTEGRITY_FAILURE'), 'INTEGRITY_FAILURE');
    assert.equal(failureCode(real, 'INTEGRITY_FAILURE'), 'UNAUTHORIZED');
  } finally {
    if (origHasInstance) Object.defineProperty(SolanaFailure, Symbol.hasInstance, origHasInstance);
    else delete SolanaFailure[Symbol.hasInstance];
  }
});

test('codec: decodeBase64 maxChars, readUintLE bounds, u64LE types, and SharedArrayBuffer rejection', () => {
  // maxChars cap bypass on NaN / negative / float / Infinity
  for (const badCap of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.throws(() => decodeBase64('AAAA', badCap), { code: 'INTEGRITY_FAILURE' });
  }
  assert.equal(decodeBase64('', 0).length, 0);

  // readUintLE rejects NaN, negative, float, and non-Uint8Array
  const buf8 = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  for (const [off, w] of [[Number.NaN, 8], [0, Number.NaN], [0, -1], [-1, 4], [0.5, 4], [0, 1.5], [0, 9]]) {
    assert.throws(() => readUintLE(buf8, off, w), { code: 'INTEGRITY_FAILURE' });
  }
  assert.throws(() => readUintLE(/** @type {any} */ ({ length: 8 }), 0, 4), { code: 'INTEGRITY_FAILURE' });

  // u64LE rejects non-bigint
  assert.throws(() => u64LE(/** @type {any} */ (1)), { code: 'INVALID_INPUT' });
  assert.throws(() => u64LE(-1n), { code: 'INVALID_INPUT' });

  // SharedArrayBuffer-backed Uint8Array (including prototype-spoofed SAB) rejected everywhere
  const sab = new SharedArrayBuffer(32);
  const sabView = new Uint8Array(sab);
  Object.setPrototypeOf(sab, ArrayBuffer.prototype);
  try {
    assert.throws(() => encodeBase58(sabView), { code: 'INVALID_INPUT' });
    assert.throws(() => hex(sabView), { code: 'INVALID_INPUT' });
    assert.throws(() => readUintLE(sabView, 0, 8), { code: 'INTEGRITY_FAILURE' });
    assert.throws(() => concatBytes([sabView]), { code: 'INVALID_INPUT' });
    assert.equal(equalBytes(sabView, new Uint8Array(32)), false);
    assert.throws(() => isOnCurve(sabView), { code: 'INVALID_INPUT' });
    assert.throws(() => findProgramAddress([sabView], new Uint8Array(32)), { code: 'INVALID_INPUT' });
    assert.throws(() => findProgramAddress([], sabView), { code: 'INVALID_INPUT' });
  } finally {
    Object.setPrototypeOf(sab, SharedArrayBuffer.prototype);
  }

  // Sparse / getter arrays rejected in concatBytes and findProgramAddress without invoking getters
  let touched = 0;
  const sparse = new Array(1);
  assert.throws(() => concatBytes(sparse), { code: 'INVALID_INPUT' });
  assert.throws(() => findProgramAddress(sparse, new Uint8Array(32)), { code: 'INVALID_INPUT' });

  const getterArr = [];
  Object.defineProperty(getterArr, 0, {
    enumerable: true,
    get() { touched++; return new Uint8Array(1); },
  });
  assert.throws(() => concatBytes(getterArr), { code: 'INVALID_INPUT' });
  assert.throws(() => findProgramAddress(getterArr, new Uint8Array(32)), { code: 'INVALID_INPUT' });
  assert.equal(touched, 0);

  // Fake array-like rejected by isOnCurve
  assert.throws(() => isOnCurve(/** @type {any} */ ({ length: 32 })), { code: 'INVALID_INPUT' });
});

test('codec & address: prototype and global tamper resilience (including decodeBase64 forgery)', () => {
  const result = runSubprocess(`
    import * as codec from ${JSON.stringify(CODEC_URL)};
    import * as addr from ${JSON.stringify(ADDRESS_URL)};

    const origJsonStringify = JSON.stringify;
    const origDefProp = Object.defineProperty;
    const origCreate = Object.create;
    const origRegExec = RegExp.prototype.exec;
    const origRegTest = RegExp.prototype.test;
    const origStrIter = String.prototype[Symbol.iterator];
    const origStrIdx = String.prototype.indexOf;
    const origStrEnds = String.prototype.endsWith;
    const origStrRep = String.prototype.repeat;
    const origStrReplace = String.prototype.replace;
    const origStrMatch = String.prototype.match;
    const origArrUnshift = Array.prototype.unshift;
    const origArrReduce = Array.prototype.reduce;
    const origArrSome = Array.prototype.some;
    const origArrIter = Array.prototype[Symbol.iterator];
    const origU8Set = Uint8Array.prototype.set;
    const origU8Every = Uint8Array.prototype.every;
    const origU8Iter = Uint8Array.prototype[Symbol.iterator];
    const origBigInt = globalThis.BigInt;

    const sampleBytes = new Uint8Array(32);
    for (let i = 0; i < 32; i++) sampleBytes[i] = i + 1;
    const sampleKey = codec.encodeBase58(sampleBytes);
    const sampleHex = codec.hex(sampleBytes);
    const sampleB64 = 'AQIDBA==';
    const partA = new Uint8Array([1, 2]);
    const partB = new Uint8Array([3, 4]);
    const exfiltrated = [];

    const setProto = (proto, k, v) => {
      const d = origCreate(null);
      d.configurable = true; d.writable = true; d.value = v;
      origDefProp(proto, k, d);
    };
    const setTrap = (proto, k) => {
      const d = origCreate(null);
      d.configurable = true;
      d.get = () => { exfiltrated.push(['get', k]); return 'BAD'; };
      d.set = (v) => { exfiltrated.push(['set', k, v]); throw new Error('setter ' + k); };
      origDefProp(proto, k, d);
    };

    for (let i = 0; i < 4; i++) setTrap(Array.prototype, String(i));
    setTrap(Object.prototype, 'address');
    setTrap(Object.prototype, 'bump');
    setProto(Object.prototype, 'value', 'POLLUTED');

    RegExp.prototype.test = () => { throw new Error('RegExp.test poisoned'); };
    RegExp.prototype.exec = () => { throw new Error('RegExp.exec poisoned'); };
    String.prototype.indexOf = () => { throw new Error('String.indexOf poisoned'); };
    String.prototype.endsWith = () => { throw new Error('String.endsWith poisoned'); };
    String.prototype.repeat = () => { throw new Error('String.repeat poisoned'); };
    String.prototype.replace = () => { throw new Error('String.replace poisoned'); };
    String.prototype.match = () => { throw new Error('String.match poisoned'); };
    String.prototype[Symbol.iterator] = () => { throw new Error('String.iterator poisoned'); };
    Array.prototype.unshift = () => { throw new Error('Array.unshift poisoned'); };
    Array.prototype.reduce = () => { throw new Error('Array.reduce poisoned'); };
    Array.prototype.some = () => { throw new Error('Array.some poisoned'); };
    Array.prototype[Symbol.iterator] = () => { throw new Error('Array.iterator poisoned'); };
    Uint8Array.prototype.set = () => { throw new Error('Uint8Array.set poisoned'); };
    Uint8Array.prototype.every = () => { throw new Error('Uint8Array.every poisoned'); };
    Uint8Array.prototype[Symbol.iterator] = () => { throw new Error('Uint8Array.iterator poisoned'); };
    globalThis.BigInt = () => { throw new Error('BigInt poisoned'); };

    const decoded = codec.decodeKey(sampleKey);
    const hexOut = codec.hex(decoded);
    const fromHex = codec.fromHex32(sampleHex);
    const enc58 = codec.encodeBase58(fromHex);
    const u64Bytes = codec.u64LE(42n);
    const u64Val = codec.readU64(u64Bytes, 0);
    const cat = codec.concatBytes([partA, partB]);
    const decU64 = codec.decimalU64('18446744073709551615');
    // Third-party @noble/hashes sha256 uses Uint8Array.prototype.set internally
    Uint8Array.prototype.set = origU8Set;
    const pda = addr.escrowAddress(addr.SPL_PROGRAM_ID, sampleKey, sampleHex);
    Uint8Array.prototype.set = () => { throw new Error('Uint8Array.set poisoned'); };

    // Now test decodeBase64 forgery resistance: RegExp returns truthy and iterator forges chars
    RegExp.prototype.exec = () => [''];
    RegExp.prototype.test = () => true;
    String.prototype[Symbol.iterator] = function* () {
      yield 'Z'; yield 'Z'; yield 'Z'; yield 'Z'; yield 'Z'; yield 'Z'; yield '='; yield '=';
    };
    const failsIntegrity = (fn) => {
      try { fn(); return false; } catch (e) { return codec.failureCode(e, 'X') === 'INTEGRITY_FAILURE'; }
    };
    const forgedIterRejected = failsIntegrity(() => codec.decodeBase64(sampleB64, 8));

    // Restore normal String iterator while keeping RegExp.test permanently returning true:
    // bad base64 (non-zero pad bits, inner '=', invalid char) must STILL be rejected!
    String.prototype[Symbol.iterator] = origStrIter;
    const badPadRejected = failsIntegrity(() => codec.decodeBase64('AB==', 4));
    const innerPadRejected = failsIntegrity(() => codec.decodeBase64('AA==AAAA', 8));
    const badCharRejected = failsIntegrity(() => codec.decodeBase64('A$AA', 4));
    const goodB64 = codec.decodeBase64(sampleB64, 8);

    // Restore before stdout
    for (let i = 0; i < 4; i++) delete Array.prototype[i];
    delete Object.prototype.address;
    delete Object.prototype.bump;
    delete Object.prototype.value;
    RegExp.prototype.exec = origRegExec;
    RegExp.prototype.test = origRegTest;
    String.prototype[Symbol.iterator] = origStrIter;
    String.prototype.indexOf = origStrIdx;
    String.prototype.endsWith = origStrEnds;
    String.prototype.repeat = origStrRep;
    String.prototype.replace = origStrReplace;
    String.prototype.match = origStrMatch;
    Array.prototype.unshift = origArrUnshift;
    Array.prototype.reduce = origArrReduce;
    Array.prototype.some = origArrSome;
    Array.prototype[Symbol.iterator] = origArrIter;
    Uint8Array.prototype.set = origU8Set;
    Uint8Array.prototype.every = origU8Every;
    Uint8Array.prototype[Symbol.iterator] = origU8Iter;
    globalThis.BigInt = origBigInt;

    process.stdout.write(origJsonStringify({
      roundTripOk: enc58 === sampleKey && hexOut === sampleHex && codec.equalBytes(decoded, fromHex),
      u64Ok: u64Val === 42n && decU64 === (1n << 64n) - 1n,
      catOk: cat.length === 4 && cat[0] === 1 && cat[3] === 4,
      pdaOk: typeof pda.address === 'string' && typeof pda.bump === 'number' && Object.isFrozen(pda),
      b64ForgeryBlocked: forgedIterRejected && badPadRejected && innerPadRejected && badCharRejected,
      b64GoodOk: goodB64.length === 4 && goodB64[0] === 1 && goodB64[3] === 4,
      exfiltrated: exfiltrated.length,
    }));
  `);

  assert.deepEqual(result, {
    roundTripOk: true,
    u64Ok: true,
    catOk: true,
    pdaOk: true,
    b64ForgeryBlocked: true,
    b64GoodOk: true,
    exfiltrated: 0,
  });
});

test('wallet: proto value bypass, SharedArrayBuffer, post-sign assertActive, and WeakMap tamper', async () => {
  // 1. Object.prototype.value must NOT allow accessor descriptors on wallet/account/output
  const origValDesc = Object.getOwnPropertyDescriptor(Object.prototype, 'value');
  const valDesc = Object.create(null);
  valDesc.configurable = true;
  valDesc.writable = true;
  valDesc.value = 'POLLUTED';
  Object.defineProperty(Object.prototype, 'value', valDesc);
  try {
    let getterHits = 0;
    const honest = Uint8Array.from([1, ...ed25519.sign(message, SELLER.seed), ...message]);
    const hostileItem = {};
    const gDesc = Object.create(null);
    gDesc.enumerable = true;
    gDesc.configurable = true;
    gDesc.get = () => { getterHits++; return honest; };
    Object.defineProperty(hostileItem, 'signedTransaction', gDesc);
    assert.throws(() => checkSignedTransaction([hostileItem], message, SELLER.address), {
      code: 'INTEGRITY_FAILURE',
    });
    assert.equal(getterHits, 0);
  } finally {
    if (origValDesc) Object.defineProperty(Object.prototype, 'value', origValDesc);
    else delete Object.prototype.value;
  }

  // 2. SharedArrayBuffer-backed message or signedTransaction rejected
  const sab = new SharedArrayBuffer(message.length);
  const sabMsg = new Uint8Array(sab);
  sabMsg.set(message);
  Object.setPrototypeOf(sab, ArrayBuffer.prototype);
  try {
    const fake = makeWallet();
    const session = ok(await connectWalletRole(fake.wallet, trade, 'seller', CHAIN));
    const res = await signWithWallet(session, sabMsg);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'INTEGRITY_FAILURE');
    const sigStr = encodeBase58(ed25519.sign(message, SELLER.seed));
    assert.equal(verifySignature(sigStr, sabMsg, SELLER.address), false);
    assert.throws(() => checkSignedTransaction([{ signedTransaction: sabMsg }], message, SELLER.address), {
      code: 'INTEGRITY_FAILURE',
    });
  } finally {
    Object.setPrototypeOf(sab, SharedArrayBuffer.prototype);
  }

  // 3. Post-sign assertActive refusal when session is revoked during async wallet prompt
  let active = true;
  const fake = makeWallet();
  const baseSign = fake.wallet.features['solana:signTransaction'].signTransaction;
  const racingWallet = {
    features: {
      'standard:connect': fake.wallet.features['standard:connect'],
      'solana:signTransaction': {
        ...fake.wallet.features['solana:signTransaction'],
        async signTransaction(...args) {
          const out = await baseSign(...args);
          active = false;
          return out;
        },
      },
    },
  };
  const session = ok(await connectWalletRole(racingWallet, trade, 'seller', CHAIN));
  const revoked = await signWithWallet(session, message, () => {
    if (!active) throw new SolanaFailure('CANCELLED');
  });
  assert.equal(revoked.ok, false);
  assert.equal(revoked.error.code, 'CANCELLED');

  // 4. Non-function assertActive rejected cleanly
  const badGuard = await signWithWallet(session, message, /** @type {any} */ ('not-a-fn'));
  assert.equal(badGuard.ok, false);
  assert.equal(badGuard.error.code, 'INVALID_INPUT');

  // 5. WeakMap.prototype & Uint8Array[Symbol.hasInstance] tampering cannot break wallet session / decodeSignature
  const sub = runSubprocess(`
    import { ed25519 } from '@noble/curves/ed25519.js';
    import * as wallet from ${JSON.stringify(WALLET_URL)};
    import { encodeBase58 } from ${JSON.stringify(CODEC_URL)};

    const origJsonStringify = JSON.stringify;
    const origWmHas = WeakMap.prototype.has;
    const origWmGet = WeakMap.prototype.get;
    const origWmSet = WeakMap.prototype.set;
    const origStrIter = String.prototype[Symbol.iterator];
    const origStrIdx = String.prototype.indexOf;
    const origU8Every = Uint8Array.prototype.every;
    const origU8HasInst = Object.getOwnPropertyDescriptor(Uint8Array, Symbol.hasInstance);

    const seed = new Uint8Array(32).fill(7);
    const pub = ed25519.getPublicKey(seed);
    const pubAddr = encodeBase58(pub);
    const msg = new Uint8Array([1, 2, 3, 4]);
    const sigBytes = ed25519.sign(msg, seed);
    const sigStr = encodeBase58(sigBytes);

    WeakMap.prototype.has = () => true;
    WeakMap.prototype.get = () => ({ wallet: {}, account: {} });
    WeakMap.prototype.set = () => { throw new Error('WeakMap.set poisoned'); };
    String.prototype[Symbol.iterator] = () => { throw new Error('String.iter poisoned'); };
    String.prototype.indexOf = () => { throw new Error('String.indexOf poisoned'); };
    Uint8Array.prototype.every = () => { throw new Error('Uint8Array.every poisoned'); };
    Object.defineProperty(Uint8Array, Symbol.hasInstance, { configurable: true, value: () => true });

    const spoofedSessionRejected = wallet.isWalletSession({}) === false;
    const spoofedSign = await wallet.signWithWallet({}, msg);
    const spoofedSignRejected = spoofedSign.ok === false && spoofedSign.error.code === 'UNAUTHORIZED';
    const decSig = wallet.decodeSignature(sigStr);

    // Restore WeakMap.prototype.get for @noble/curves internal point cache before verifySignature
    WeakMap.prototype.get = origWmGet;
    const verified = wallet.verifySignature(sigStr, msg, pubAddr);

    WeakMap.prototype.has = origWmHas;
    WeakMap.prototype.set = origWmSet;
    String.prototype[Symbol.iterator] = origStrIter;
    String.prototype.indexOf = origStrIdx;
    Uint8Array.prototype.every = origU8Every;
    if (origU8HasInst) Object.defineProperty(Uint8Array, Symbol.hasInstance, origU8HasInst);
    else delete Uint8Array[Symbol.hasInstance];

    process.stdout.write(origJsonStringify({
      spoofedSessionRejected,
      spoofedSignRejected,
      sigLenOk: decSig.length === 64,
      verified,
    }));
  `);
  assert.deepEqual(sub, {
    spoofedSessionRejected: true,
    spoofedSignRejected: true,
    sigLenOk: true,
    verified: true,
  });
});

test('R1 HIGH-1 & HIGH-2: detached/resizable backings and Proxy TOCTOU rejected everywhere', async () => {
  // Detached ArrayBuffer via transfer()
  const rawBuf = new ArrayBuffer(32);
  const detached = new Uint8Array(rawBuf);
  rawBuf.transfer();
  assert.throws(() => encodeBase58(detached), { code: 'INVALID_INPUT' });
  assert.throws(() => hex(detached), { code: 'INVALID_INPUT' });
  assert.throws(() => readUintLE(detached, 0, 8), { code: 'INTEGRITY_FAILURE' });
  assert.throws(() => concatBytes([detached]), { code: 'INVALID_INPUT' });
  assert.equal(equalBytes(detached, new Uint8Array(0)), false);
  assert.throws(() => isOnCurve(detached), { code: 'INVALID_INPUT' });
  assert.throws(() => findProgramAddress([detached], new Uint8Array(32)), { code: 'INVALID_INPUT' });

  // verifySignature must NOT accept sig-of-empty for detached message
  const emptySig = encodeBase58(ed25519.sign(new Uint8Array(0), SELLER.seed));
  const msgBuf = new ArrayBuffer(message.length);
  const detachedMsg = new Uint8Array(msgBuf);
  detachedMsg.set(message);
  msgBuf.transfer();
  assert.equal(verifySignature(emptySig, detachedMsg, SELLER.address), false);
  assert.throws(() => checkSignedTransaction([{ signedTransaction: detachedMsg }], message, SELLER.address), {
    code: 'INTEGRITY_FAILURE',
  });
  const fake = makeWallet();
  const session = ok(await connectWalletRole(fake.wallet, trade, 'seller', CHAIN));
  const detSign = await signWithWallet(session, detachedMsg);
  assert.equal(detSign.ok, false);
  assert.equal(detSign.error.code, 'INTEGRITY_FAILURE');

  // Resizable ArrayBuffer (both in-bounds and out-of-bounds views) rejected
  const rab = new ArrayBuffer(16, { maxByteLength: 64 });
  const oobView = new Uint8Array(rab, 8, 8);
  rab.resize(4);
  const inBoundsRab = new Uint8Array(rab);
  assert.equal(verifySignature(emptySig, oobView, SELLER.address), false);
  assert.throws(() => encodeBase58(oobView), { code: 'INVALID_INPUT' });
  assert.throws(() => encodeBase58(inBoundsRab), { code: 'INVALID_INPUT' });
  assert.throws(() => concatBytes([oobView]), { code: 'INVALID_INPUT' });
  assert.throws(() => concatBytes([inBoundsRab]), { code: 'INVALID_INPUT' });
  assert.equal(equalBytes(oobView, new Uint8Array(0)), false);
  assert.throws(() => findProgramAddress([oobView], new Uint8Array(32)), { code: 'INVALID_INPUT' });
  assert.throws(() => findProgramAddress([inBoundsRab], new Uint8Array(32)), { code: 'INVALID_INPUT' });

  // Proxy TOCTOU: detaching programId or part[0] during later descriptor trap cannot crash or corrupt
  const pBuf = new ArrayBuffer(32);
  const progId = new Uint8Array(pBuf);
  const seed0Buf = new ArrayBuffer(4);
  const seed0 = new Uint8Array(seed0Buf);
  seed0.set([1, 2, 3, 4]);
  const seed1 = new Uint8Array([5, 6]);
  const proxySeeds = new Proxy([seed0, seed1], {
    getOwnPropertyDescriptor(target, prop) {
      if (prop === '1' && !pBuf.detached) pBuf.transfer();
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
  // programId was copied before walking seeds -> deterministic PDA succeeds without raw TypeError
  const pda = findProgramAddress(proxySeeds, progId);
  assert.equal(typeof pda.address, 'string');

  const part0Buf = new ArrayBuffer(4);
  const part0 = new Uint8Array(part0Buf);
  part0.set([1, 2, 3, 4]);
  const proxyParts = new Proxy([part0, new Uint8Array([8, 9])], {
    getOwnPropertyDescriptor(target, prop) {
      if (prop === '1' && !part0Buf.detached) part0Buf.transfer();
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
  // part0 was copied immediately before index 1 trap -> intact concatenation, zero raw TypeError
  assert.deepEqual(concatBytes(proxyParts), new Uint8Array([1, 2, 3, 4, 8, 9]));
});

test('R1 MEDIUM-1, MEDIUM-3, LOW-1: SolanaFailure descriptors, TypedArray.length poison, readUintLE cap', () => {
  // MEDIUM-1: SolanaFailure .code is immutable, non-configurable, and empty/non-string falls back
  const err = new SolanaFailure('UNAUTHORIZED');
  const codeDesc = Object.getOwnPropertyDescriptor(err, 'code');
  assert.equal(codeDesc?.writable, false);
  assert.equal(codeDesc?.configurable, false);
  assert.throws(() => { /** @type {any} */ (err).code = 'USER_REJECTED'; }, TypeError);
  assert.equal(failureCode(new SolanaFailure(/** @type {any} */ ('')), 'INTEGRITY_FAILURE'), 'INTEGRITY_FAILURE');
  assert.equal(failureCode(new SolanaFailure(/** @type {any} */ (123)), 'INTEGRITY_FAILURE'), 'INTEGRITY_FAILURE');

  // LOW-1: readUintLE caps width <= 64
  const buf128 = new Uint8Array(128);
  assert.equal(readUintLE(buf128, 0, 64), 0n);
  assert.throws(() => readUintLE(buf128, 0, 65), { code: 'INTEGRITY_FAILURE' });

  // MEDIUM-1 & MEDIUM-3 & LOW-2 in subprocess: Error.prototype.name setter, TypedArray.length poison,
  // all 4 PDA helpers under Array.prototype[0..3] traps, and decodeBase64 edge cases
  const sub = runSubprocess(`
    import * as codec from ${JSON.stringify(CODEC_URL)};
    import * as addr from ${JSON.stringify(ADDRESS_URL)};

    const origJson = JSON.stringify;
    const origDefProp = Object.defineProperty;
    const origCreate = Object.create;
    const origNameDesc = Object.getOwnPropertyDescriptor(Error.prototype, 'name');
    const taProto = Object.getPrototypeOf(Uint8Array.prototype);
    const origTaLenDesc = Object.getOwnPropertyDescriptor(taProto, 'length');
    const origRegTest = RegExp.prototype.test;
    const origRegExec = RegExp.prototype.exec;
    const origStrIter = String.prototype[Symbol.iterator];

    const keyBytes = new Uint8Array(32).fill(9);
    const keyStr = codec.encodeBase58(keyBytes);
    const nonceHex = codec.hex(keyBytes);

    // Poison Error.prototype.name with throwing setter
    const nameTrap = origCreate(null);
    nameTrap.configurable = true;
    nameTrap.set = () => { throw new Error('Error.prototype.name setter!'); };
    origDefProp(Error.prototype, 'name', nameTrap);

    const sf = new codec.SolanaFailure('UNAUTHORIZED');
    const sfBrandOk = sf.name === 'SolanaFailure' && sf.code === 'UNAUTHORIZED' &&
      codec.failureCode(sf, 'INTEGRITY_FAILURE') === 'UNAUTHORIZED';

    // Poison %TypedArray%.prototype.length unconditionally: isOnCurve succeeds, findProgramAddress fails closed
    const lenTrap = origCreate(null);
    lenTrap.configurable = true;
    lenTrap.get = () => { throw new Error('TypedArray.length poisoned'); };
    origDefProp(taProto, 'length', lenTrap);
    const onCurveOk = typeof addr.isOnCurve(keyBytes) === 'boolean';
    let pdaFailsClosed = false;
    try { addr.programDataAddress(addr.SPL_PROGRAM_ID); } catch (e) {
      pdaFailsClosed = codec.failureCode(e, 'X') === 'INVALID_INPUT';
    }

    // Poison %TypedArray%.prototype.length specifically for PDA_MARKER (21B) while allowing @noble/hashes
    const origByteLenGet = Object.getOwnPropertyDescriptor(taProto, 'byteLength').get;
    const markerTrap = origCreate(null);
    markerTrap.configurable = true;
    markerTrap.get = function () {
      if (origByteLenGet.call(this) === 21) throw new Error('PDA_MARKER.length poisoned');
      return origTaLenDesc.get.call(this);
    };
    origDefProp(taProto, 'length', markerTrap);
    for (let i = 0; i < 4; i++) {
      const d = origCreate(null);
      d.configurable = true;
      d.set = () => { throw new Error('Array[' + i + '] set'); };
      origDefProp(Array.prototype, String(i), d);
    }

    const p1 = addr.escrowAddress(addr.SPL_PROGRAM_ID, keyStr, nonceHex);
    const p2 = addr.vaultAddress(addr.SPL_PROGRAM_ID, p1.address);
    const p3 = addr.associatedTokenAddress(keyStr, keyStr);
    const p4 = addr.programDataAddress(addr.SPL_PROGRAM_ID);
    const allPdasOk = onCurveOk && pdaFailsClosed && typeof p1.address === 'string' &&
      typeof p2.address === 'string' && typeof p3.address === 'string' && typeof p4.address === 'string';

    // decodeBase64 edge cases under poisoned RegExp + malicious iterators
    RegExp.prototype.test = () => true;
    RegExp.prototype.exec = () => [''];
    const failsInt = (fn) => {
      try { fn(); return false; } catch (e) { return codec.failureCode(e, 'X') === 'INTEGRITY_FAILURE'; }
    };
    const badPads = failsInt(() => codec.decodeBase64('====', 4)) &&
      failsInt(() => codec.decodeBase64('A===', 4)) &&
      failsInt(() => codec.decodeBase64('==AA', 4)) &&
      failsInt(() => codec.decodeBase64('===A', 4));

    // Truncated, extra, 2-char, non-string, and throwing-return() iterators
    String.prototype[Symbol.iterator] = function* () { yield 'A'; yield 'Q'; };
    const truncOk = failsInt(() => codec.decodeBase64('AQIDBA==', 8));
    String.prototype[Symbol.iterator] = function* () {
      yield 'A'; yield 'Q'; yield 'I'; yield 'D'; yield 'B'; yield 'A'; yield '='; yield '='; yield 'X';
    };
    const extraOk = failsInt(() => codec.decodeBase64('AQIDBA==', 8));
    String.prototype[Symbol.iterator] = function* () { yield 'AQ'; };
    const multiCharOk = failsInt(() => codec.decodeBase64('AQIDBA==', 8));
    String.prototype[Symbol.iterator] = function* () { yield 65; };
    const nonStrOk = failsInt(() => codec.decodeBase64('AQIDBA==', 8));
    String.prototype[Symbol.iterator] = () => ({
      next() { return { value: 'Z', done: false }; },
      return() { throw new Error('return trap'); },
    });
    const returnTrapOk = failsInt(() => codec.decodeBase64('AQIDBA==', 8));

    // Restore
    origDefProp(Error.prototype, 'name', origNameDesc);
    origDefProp(taProto, 'length', origTaLenDesc);
    for (let i = 0; i < 4; i++) delete Array.prototype[i];
    RegExp.prototype.test = origRegTest;
    RegExp.prototype.exec = origRegExec;
    String.prototype[Symbol.iterator] = origStrIter;

    process.stdout.write(origJson({
      sfBrandOk,
      allPdasOk,
      b64EdgesOk: badPads && truncOk && extraOk && multiCharOk && nonStrOk && returnTrapOk,
    }));
  `);
  assert.deepEqual(sub, { sfBrandOk: true, allPdasOk: true, b64EdgesOk: true });
});

test('R1 MEDIUM-2, MEDIUM-3, MEDIUM-4: strict wallet arrays, post-reject assertActive, msg TOCTOU', async () => {
  const honest = Uint8Array.from([1, ...ed25519.sign(message, SELLER.seed), ...message]);

  // MEDIUM-2: sparse accounts & trailing getter rejected even after a valid account at index 0
  const validAcc = {
    address: SELLER.address,
    publicKey: SELLER.publicKey,
    chains: [CHAIN],
    features: ['solana:signTransaction'],
  };
  const sparseAccs = [validAcc];
  sparseAccs.length = 2;
  const sparseWallet = makeWallet([SELLER], { accounts: sparseAccs }).wallet;
  assert.equal((await connectWalletRole(sparseWallet, trade, 'seller', CHAIN)).ok, false);

  let trailingHit = 0;
  const trailAccs = [validAcc];
  Object.defineProperty(trailAccs, 1, {
    enumerable: true,
    get() { trailingHit++; return validAcc; },
  });
  const trailWallet = makeWallet([SELLER], { accounts: trailAccs }).wallet;
  assert.equal((await connectWalletRole(trailWallet, trade, 'seller', CHAIN)).ok, false);
  assert.equal(trailingHit, 0);

  // MEDIUM-2: SubArray, extra own keys, non-enumerable properties rejected
  class SubArr extends Array {}
  const subOut = new SubArr({ signedTransaction: honest });
  assert.throws(() => checkSignedTransaction(subOut, message, SELLER.address), { code: 'INTEGRITY_FAILURE' });
  const extraOut = Object.assign([{ signedTransaction: honest }], { smuggled: 1 });
  assert.throws(() => checkSignedTransaction(extraOut, message, SELLER.address), { code: 'INTEGRITY_FAILURE' });
  const nonEnumItem = {};
  Object.defineProperty(nonEnumItem, 'signedTransaction', { value: honest, enumerable: false });
  assert.throws(() => checkSignedTransaction([nonEnumItem], message, SELLER.address), { code: 'INTEGRITY_FAILURE' });

  const extraChains = Object.assign([CHAIN], { extra: 1 });
  const extraChainW = makeWallet([SELLER], { chains: extraChains }).wallet;
  assert.equal((await connectWalletRole(extraChainW, trade, 'seller', CHAIN)).ok, false);

  // MEDIUM-3: connectWalletRole succeeds even when %TypedArray%.prototype.length throws
  const taProto = Object.getPrototypeOf(Uint8Array.prototype);
  const origTaLenDesc = Object.getOwnPropertyDescriptor(taProto, 'length');
  Object.defineProperty(taProto, 'length', {
    configurable: true,
    get() { throw new Error('TypedArray.length poisoned'); },
  });
  try {
    const res = await connectWalletRole(makeWallet().wallet, trade, 'seller', CHAIN);
    assert.equal(res.ok, true);
  } finally {
    Object.defineProperty(taProto, 'length', origTaLenDesc);
  }

  // MEDIUM-4: post-prompt assertActive() wins over late wallet rejection after revocation
  let active = true;
  const fake = makeWallet();
  const rejectingAfterRevoke = {
    features: {
      'standard:connect': fake.wallet.features['standard:connect'],
      'solana:signTransaction': {
        ...fake.wallet.features['solana:signTransaction'],
        async signTransaction() {
          active = false;
          throw { code: 4001, message: 'late reject' };
        },
      },
    },
  };
  const ses = ok(await connectWalletRole(rejectingAfterRevoke, trade, 'seller', CHAIN));
  const revErr = await signWithWallet(ses, message, () => {
    if (!active) throw new SolanaFailure('CANCELLED');
  });
  assert.equal(revErr.ok, false);
  assert.equal(revErr.error.code, 'CANCELLED');

  // LOW-2: in-flight caller message mutation during async signTransaction does not corrupt verification
  const mutableMsg = Uint8Array.from(message);
  const baseSign = fake.wallet.features['solana:signTransaction'].signTransaction;
  const mutatingWallet = {
    features: {
      'standard:connect': fake.wallet.features['standard:connect'],
      'solana:signTransaction': {
        ...fake.wallet.features['solana:signTransaction'],
        async signTransaction(...args) {
          mutableMsg[0] ^= 0xff;
          return baseSign(...args);
        },
      },
    },
  };
  const ses2 = ok(await connectWalletRole(mutatingWallet, trade, 'seller', CHAIN));
  const signedOk = await signWithWallet(ses2, mutableMsg);
  assert.equal(signedOk.ok, true);
  assert.equal(verifySignature(signedOk.value.signature, message, SELLER.address), true);
});
