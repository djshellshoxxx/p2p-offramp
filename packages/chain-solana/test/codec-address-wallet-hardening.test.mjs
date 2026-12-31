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
