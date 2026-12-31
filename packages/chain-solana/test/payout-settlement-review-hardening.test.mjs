import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { classifyTokenAccount, payoutPlanners, planNativePayout, planSplPayout } from '../src/payout.ts';
import { nextSettlementStep } from '../src/settlement.ts';
import { projectNativeFundingReview } from '../src/funding-review.ts';
import { SolanaFailure } from '../src/codec.ts';
import { connected, setupClient } from './lifecycle-support.mjs';
import {
  ata, CHAIN_TIME, error as expectErr, key, MINT, ok, request, setup, SPL_PROGRAM, SYSTEM, tokenBytes,
} from './support.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const BUYER = key('buyer');
const BUYER_ATA = ata(BUYER, MINT);
const WALLET_RENT = String(128 * 6960);
const ATA_RENT = String((128 + 165) * 6960);
const throwsCode = (work, code, label) =>
  assert.throws(work, err => err && err.code === code && err.message === 'Solana read failed.',
    `${label ?? 'expected'}: ${code}`);
const shallow = (bytes, owner = SPL_PROGRAM, o = {}) => ({
  owner, executable: false, lamports: 2_039_280, dataLength: bytes.length, data: bytes, ...o,
});

test('payout: classifyTokenAccount, planSplPayout & planNativePayout block proxies, exotics & DoS', () => {
  const tokBytes = tokenBytes({ owner: BUYER, amount: 7 });

  // classifyTokenAccount rejects Proxy data with 0 traps, detached/OOB RAB, Uint8Array.hasInstance spoof,
  // lying subclass, and getter-bearing account objects (even under Object.prototype.value).
  let traps = 0;
  const proxyHandler = {
    getPrototypeOf(t) { traps++; return Reflect.getPrototypeOf(t); },
    get(t, k, r) { traps++; return Reflect.get(t, k, r); },
    getOwnPropertyDescriptor(t, k) { traps++; return Reflect.getOwnPropertyDescriptor(t, k); },
    ownKeys(t) { traps++; return Reflect.ownKeys(t); },
  };
  throwsCode(() => classifyTokenAccount({
    owner: SPL_PROGRAM, executable: false, lamports: 1, dataLength: 165, data: new Proxy(tokBytes, proxyHandler),
  }), 'INTEGRITY_FAILURE', 'data-proxy');
  assert.equal(traps, 0, 'byte-view Proxy must fail with zero traps');

  const ab = new ArrayBuffer(165);
  new Uint8Array(ab).set(tokBytes);
  const detached = new Uint8Array(ab);
  structuredClone(ab, { transfer: [ab] });
  throwsCode(() => classifyTokenAccount({
    owner: SPL_PROGRAM, executable: false, lamports: 1, dataLength: 165, data: detached,
  }), 'INTEGRITY_FAILURE', 'detached-data');

  const rab = new ArrayBuffer(200, { maxByteLength: 256 });
  const rabView = new Uint8Array(rab, 16, 165);
  rabView.set(tokBytes);
  rab.resize(8);
  throwsCode(() => classifyTokenAccount({
    owner: SPL_PROGRAM, executable: false, lamports: 1, dataLength: 165, data: rabView,
  }), 'INTEGRITY_FAILURE', 'oob-rab-data');

  // Length-0 detached ArrayBuffer and length-0 OOB ResizableArrayBuffer views must also fail closed.
  const ab0 = new ArrayBuffer(0);
  const detached0 = new Uint8Array(ab0);
  structuredClone(ab0, { transfer: [ab0] });
  throwsCode(() => classifyTokenAccount({
    owner: SYSTEM, executable: false, lamports: 1, dataLength: 0, data: detached0,
  }), 'INTEGRITY_FAILURE', 'detached-len0');

  const rab0 = new ArrayBuffer(16, { maxByteLength: 32 });
  const oob0 = new Uint8Array(rab0, 8, 0);
  rab0.resize(4);
  throwsCode(() => classifyTokenAccount({
    owner: SYSTEM, executable: false, lamports: 1, dataLength: 0, data: oob0,
  }), 'INTEGRITY_FAILURE', 'oob-rab-len0');

  // Non-Uint8Array TypedArrays, DataView, and Uint8Array[Symbol.hasInstance] spoofs must fail closed.
  for (const badData of [
    new Int8Array(165), new Uint8ClampedArray(165), new Uint16Array(83), new DataView(new ArrayBuffer(165)),
  ]) {
    throwsCode(() => classifyTokenAccount({
      owner: SPL_PROGRAM, executable: false, lamports: 1, dataLength: 165, data: badData,
    }), 'INTEGRITY_FAILURE', `bad-view-${badData.constructor.name}`);
  }
  const origU8HasInst = Object.getOwnPropertyDescriptor(Uint8Array, Symbol.hasInstance);
  Object.defineProperty(Uint8Array, Symbol.hasInstance, { value: () => true, configurable: true });
  try {
    throwsCode(() => classifyTokenAccount({
      owner: SPL_PROGRAM, executable: false, lamports: 1, dataLength: 165, data: { byteLength: 165, length: 165 },
    }), 'INTEGRITY_FAILURE', 'hasInstance-spoof');
  } finally {
    if (origU8HasInst) Object.defineProperty(Uint8Array, Symbol.hasInstance, origU8HasInst);
    else delete Uint8Array[Symbol.hasInstance];
  }

  // Malformed lamports (fractional, negative, NaN, Infinity, unsafe integer) must fail closed.
  for (const badLamports of [1.5, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, 1e300]) {
    throwsCode(() => classifyTokenAccount({
      owner: SPL_PROGRAM, executable: false, lamports: badLamports, dataLength: 165, data: tokBytes,
    }), 'INTEGRITY_FAILURE', `bad-lamports-${String(badLamports)}`);
  }

  // Subclass overriding length/byteLength/iterator cannot spoof or invoke iterator.
  let iterHits = 0;
  class LyingToken extends Uint8Array {
    get length() { return 10; }
    get byteLength() { return 10; }
    [Symbol.iterator]() { iterHits++; return [1][Symbol.iterator](); }
  }
  const lying = new LyingToken(165);
  lying.set(tokBytes);
  assert.equal(classifyTokenAccount({
    owner: SPL_PROGRAM, executable: false, lamports: 1, dataLength: 165, data: lying,
  }).kind, 'token');
  assert.equal(iterHits, 0);

  // Uint8Array.prototype.length pollution cannot misclassify a valid 165-byte SPL token account as foreign.
  Object.defineProperty(Uint8Array.prototype, 'length', { configurable: true, get: () => 0 });
  try {
    assert.equal(classifyTokenAccount({
      owner: SPL_PROGRAM, executable: false, lamports: 1, dataLength: 165, data: tokBytes,
    }).kind, 'token');
  } finally {
    delete Uint8Array.prototype.length;
  }

  // Getter account & Object.prototype.value bypass refused without invoking getters.
  let accHits = 0;
  const getterAcc = shallow(tokBytes);
  Object.defineProperty(getterAcc, 'owner', { enumerable: true, get() { accHits++; return SPL_PROGRAM; } });
  Object.defineProperty(Object.prototype, 'value', { value: SPL_PROGRAM, configurable: true, writable: true });
  try {
    throwsCode(() => classifyTokenAccount(getterAcc), 'INTEGRITY_FAILURE', 'getter-acc');
    assert.equal(accHits, 0);
  } finally {
    delete Object.prototype.value;
  }

  // Reparented Uint8Array & boxed String (direct & Proxy-wrapped) and huge custodyBlockedBy reject in O(1).
  const repU8 = new Uint8Array(2_000_000);
  Object.setPrototypeOf(repU8, Object.prototype);
  const repStr = new String('a'.repeat(500_000));
  Object.setPrototypeOf(repStr, Object.prototype);
  const splGood = {
    recipient: BUYER, mint: MINT, destination: BUYER_ATA, view: { kind: 'absent' },
    custodyBlockedBy: [], rentLamports: ATA_RENT,
  };
  const natGood = {
    recipient: BUYER, principal: '500000',
    wallet: { lamports: '0', dataLength: 0, executable: false, rentExemptMinimum: WALLET_RENT },
    custodyBlockedBy: [],
  };
  const hugeBlockers = Array.from({ length: 200_000 }, () => 'vault-frozen');
  const t0 = performance.now();
  throwsCode(() => classifyTokenAccount(repU8), 'INTEGRITY_FAILURE', 'repU8-acc');
  throwsCode(() => classifyTokenAccount(new Proxy(repU8, {})), 'INTEGRITY_FAILURE', 'proxy-repU8-acc');
  expectErr(planSplPayout(repU8), 'INVALID_INPUT');
  expectErr(planSplPayout(new Proxy(repU8, {})), 'INVALID_INPUT');
  expectErr(planSplPayout(new Proxy(repStr, {})), 'INVALID_INPUT');
  expectErr(planSplPayout({ ...splGood, view: new Proxy(repU8, {}) }), 'INVALID_INPUT');
  expectErr(planSplPayout({ ...splGood, custodyBlockedBy: hugeBlockers }), 'INVALID_INPUT');
  expectErr(planNativePayout(new Proxy(repU8, {})), 'INVALID_INPUT');
  expectErr(planNativePayout({ ...natGood, wallet: new Proxy(repU8, {}) }), 'INVALID_INPUT');
  expectErr(planNativePayout({ ...natGood, custodyBlockedBy: hugeBlockers }), 'INVALID_INPUT');
  assert.ok(performance.now() - t0 < 100, 'reparented exotics and huge blocker lists must reject in O(1)');

  // Getters, unknown keys, sparse/getter custodyBlockedBy, and forged SolanaFailure Proxy throws -> INVALID_INPUT.
  let planGetterHits = 0;
  const getterSpl = { ...splGood };
  Object.defineProperty(getterSpl, 'view', {
    enumerable: true, get() { planGetterHits++; return { kind: 'absent' }; },
  });
  const getterBlockers = [];
  Object.defineProperty(getterBlockers, 0, {
    enumerable: true, get() { planGetterHits++; return 'vault-frozen'; },
  });
  const sparseBlockers = [];
  sparseBlockers[1] = 'vault-frozen';
  Object.defineProperty(Object.prototype, 'value', { value: 1, configurable: true, writable: true });
  try {
    expectErr(planSplPayout(getterSpl), 'INVALID_INPUT');
    expectErr(planSplPayout({ ...splGood, custodyBlockedBy: getterBlockers }), 'INVALID_INPUT');
    expectErr(planSplPayout({ ...splGood, custodyBlockedBy: sparseBlockers }), 'INVALID_INPUT');
    expectErr(planSplPayout({ ...splGood, extra: true }), 'INVALID_INPUT');
    expectErr(planSplPayout({ ...splGood, view: { kind: 'absent', extra: 1 } }), 'INVALID_INPUT');
    expectErr(planNativePayout({ ...natGood, extra: true }), 'INVALID_INPUT');
    expectErr(planNativePayout({ ...natGood, wallet: { ...natGood.wallet, extra: 1 } }), 'INVALID_INPUT');
    assert.equal(planGetterHits, 0);
  } finally {
    delete Object.prototype.value;
  }

  const forgedProxy = new Proxy(splGood, { ownKeys() { throw Object.freeze(new SolanaFailure('EXPIRED')); } });
  expectErr(planSplPayout(forgedProxy), 'INVALID_INPUT');
  expectErr(planNativePayout(new Proxy(natGood, {
    ownKeys() { throw Object.freeze(new SolanaFailure('UNAUTHORIZED')); },
  })), 'INVALID_INPUT');

  // tokenView must read `kind` strictly once (no TOCTOU double-read on stateful Proxy views).
  const tokViewGood = classifyTokenAccount(shallow(tokBytes));
  for (const baseView of [{ kind: 'absent' }, { kind: 'foreign', programOwner: SYSTEM }, tokViewGood]) {
    let kindReads = 0;
    const statefulView = new Proxy(baseView, {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === 'kind') {
          kindReads++;
          if (kindReads > 1) return { value: 'MUTATED', enumerable: true, writable: true, configurable: true };
        }
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
    ok(planSplPayout({ ...splGood, view: statefulView }));
    assert.equal(kindReads, 1, `tokenView must read kind once for ${baseView.kind}`);
  }

  // u64::MAX arithmetic and CoreError canonical fields.
  const u64Max = '18446744073709551615';
  assert.deepEqual(ok(planNativePayout({
    recipient: BUYER, principal: '1',
    wallet: { lamports: '0', dataLength: 0, executable: false, rentExemptMinimum: u64Max },
    custodyBlockedBy: [],
  })), {
    kind: 'rent-top-up', recipient: BUYER, lamports: '18446744073709551614', rentExemptMinimum: u64Max,
  });
  assert.deepEqual(ok(planNativePayout({
    recipient: BUYER, principal: u64Max,
    wallet: { lamports: '0', dataLength: 0, executable: false, rentExemptMinimum: u64Max },
    custodyBlockedBy: [],
  })), { kind: 'ready', recipient: BUYER });
  const errRes = planSplPayout({ ...splGood, recipient: 'bad' });
  assert.equal(errRes.ok, false);
  assert.ok(Object.isFrozen(errRes.error));
  assert.equal(errRes.error.code, 'INVALID_INPUT');
  assert.equal(errRes.error.action, 'edit-input');
  assert.equal(errRes.error.retryable, false);
  assert.match(errRes.error.correlationId, /^[0-9a-f]{32}$/);
  assert.equal(errRes.error.messageKey, 'core.error.invalid_input');
});

test('settlement: Object.prototype.sellerDecision cannot forge release & Object.prototype[0] cannot forge blocker',
  async () => {
  const sFunded = setup('native');
  const funded = ok(await sFunded.reader.read(sFunded.binding, request(), sFunded.terms));
  sFunded.reader.dispose();
  const sReleased = setup('native', { world: { escrow: { state: 1 } } });
  const released = ok(await sReleased.reader.read(sReleased.binding, request(), sReleased.terms));
  sReleased.reader.dispose();

  // CRITICAL: Object.prototype.sellerDecision = 'release' MUST NOT forge an irreversible seller release when
  // sellerDecision is omitted, and MUST NOT reject buyer/third-party contexts with omitted sellerDecision.
  Object.defineProperty(Object.prototype, 'sellerDecision', {
    value: 'release', configurable: true, writable: true,
  });
  Object.defineProperty(Object.prototype, 'role', { value: 'seller', configurable: true, writable: true });
  Object.defineProperty(Object.prototype, 'chainTime', {
    value: String(CHAIN_TIME), configurable: true, writable: true,
  });
  Object.defineProperty(Object.prototype, 'releaseMargin', { value: '0', configurable: true, writable: true });
  try {
    expectErr(nextSettlementStep(funded, {
      role: 'seller', chainTime: String(CHAIN_TIME), releaseMargin: '60',
    }), 'INVALID_INPUT');
    expectErr(nextSettlementStep(funded, {}), 'INVALID_INPUT');
    assert.deepEqual(ok(nextSettlementStep(funded, {
      role: 'buyer', chainTime: String(CHAIN_TIME), releaseMargin: '60',
    })), { action: 'wait', reason: 'awaiting-seller-release' });
    assert.deepEqual(ok(nextSettlementStep(funded, {
      role: 'third-party', chainTime: String(CHAIN_TIME), releaseMargin: '60',
    })), { action: 'wait', reason: 'awaiting-seller-release' });
  } finally {
    delete Object.prototype.sellerDecision;
    delete Object.prototype.role;
    delete Object.prototype.chainTime;
    delete Object.prototype.releaseMargin;
  }

  // CRITICAL: Object.prototype[0] / Array.prototype[0] MUST NOT inject a forged payout blocker onto an empty
  // custody.payoutBlockedBy array!
  Object.defineProperty(Object.prototype, 0, { value: 'vault-frozen', configurable: true, writable: true });
  try {
    assert.deepEqual(ok(nextSettlementStep(released, {
      role: 'buyer', chainTime: String(CHAIN_TIME), releaseMargin: '60',
    })), { action: 'payout', reason: 'payout-pending', outcome: 'released' });
  } finally {
    delete Object.prototype[0];
  }

  // Inherited/non-plain context objects (Date, Uint8Array, custom prototype with inherited fields) refused.
  const inheritedCtx = Object.create({
    role: 'seller', chainTime: String(CHAIN_TIME), releaseMargin: '60', sellerDecision: 'release',
  });
  expectErr(nextSettlementStep(funded, inheritedCtx), 'INVALID_INPUT');
  expectErr(nextSettlementStep(funded, new Date()), 'INVALID_INPUT');
  expectErr(nextSettlementStep(funded, new Uint8Array(4)), 'INVALID_INPUT');
});

test('funding-review: O(1) exotic/Proxy/string guards, Object.prototype.value, canonical pad bits & forged errors',
  async () => {
  const env = setupClient('native', { clusterOptions: { absent: true } });
  const session = await connected(env, 'seller');
  const handle = ok(await env.client.prepareFunding(env.trade, session));

  try {
    // Object.prototype.value cannot trick exactDataLocal into invoking accessors.
    let accHits = 0;
    const getterHandle = structuredClone(handle);
    Object.defineProperty(getterHandle, 'message', {
      enumerable: true, get() { accHits++; return handle.message; },
    });
    Object.defineProperty(Object.prototype, 'value', { value: handle.message, configurable: true, writable: true });
    try {
      throwsCode(() => projectNativeFundingReview(env.trade, getterHandle), 'INVALID_INPUT', 'getter-handle');
      assert.equal(accHits, 0);
    } finally {
      delete Object.prototype.value;
    }

    // Reparented Uint8Array / boxed String (direct & Proxy-wrapped) and 20 MB strings reject in O(1).
    const repU8 = new Uint8Array(2_000_000);
    Object.setPrototypeOf(repU8, Object.prototype);
    const repStr = new String('a'.repeat(500_000));
    Object.setPrototypeOf(repStr, Object.prototype);
    const t0 = performance.now();
    throwsCode(() => projectNativeFundingReview(env.trade, repU8), 'INVALID_INPUT', 'repU8');
    throwsCode(() => projectNativeFundingReview(env.trade, new Proxy(repU8, {})), 'INVALID_INPUT', 'proxy-repU8');
    throwsCode(() => projectNativeFundingReview(env.trade, new Proxy(repStr, {})), 'INVALID_INPUT', 'proxy-repStr');
    throwsCode(() => projectNativeFundingReview(env.trade, { ...handle, binding: new Proxy(repU8, {}) }),
      'INVALID_INPUT', 'proxy-binding');
    throwsCode(() => projectNativeFundingReview(env.trade, { ...handle, shape: new Proxy(repU8, {}) }),
      'INVALID_INPUT', 'proxy-shape');
    throwsCode(() => projectNativeFundingReview(env.trade, { ...handle, message: 'A'.repeat(20_000_000) }),
      'INVALID_INPUT', 'huge-msg');
    throwsCode(() => projectNativeFundingReview(env.trade, { ...handle, intentId: 'A'.repeat(20_000_000) }),
      'INVALID_INPUT', 'huge-intentId');
    assert.ok(performance.now() - t0 < 100, 'reparented exotics and huge strings must reject in O(1)');

    // Non-vacuous non-canonical intentId trailing bits (32 bytes = 43 base64url chars, low 2 bits must be 0).
    const b64url = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const lastIdx = b64url.indexOf(handle.intentId[handle.intentId.length - 1]);
    assert.equal(lastIdx & 3, 0, 'canonical 32B base64url must have zero low 2 bits');
    const badIntentId = handle.intentId.slice(0, -1) + b64url[lastIdx ^ 1];
    throwsCode(() => projectNativeFundingReview(env.trade, { ...handle, intentId: badIntentId }),
      'INVALID_INPUT', 'noncanonical-intentId');

    // Malformed / non-canonical standard base64 message forms rejected cleanly.
    for (const badMsg of ['====', 'AB==', 'AAB=', 'AA==AAAA', 'A'.repeat(1644)]) {
      throwsCode(() => projectNativeFundingReview(env.trade, { ...handle, message: badMsg }),
        'INVALID_INPUT', `bad-b64-${badMsg.length}`);
    }

    // Forged SolanaFailure('EXPIRED') from Proxy trap -> strictly INVALID_INPUT even with Symbol.hasInstance poisoned.
    const origHasInst = Object.getOwnPropertyDescriptor(SolanaFailure, Symbol.hasInstance);
    Object.defineProperty(SolanaFailure, Symbol.hasInstance, { value: () => false, configurable: true });
    try {
      const forged = new Proxy(handle, { ownKeys() { throw Object.freeze(new SolanaFailure('EXPIRED')); } });
      throwsCode(() => projectNativeFundingReview(env.trade, forged), 'INVALID_INPUT', 'forged-proxy');
    } finally {
      if (origHasInst) Object.defineProperty(SolanaFailure, Symbol.hasInstance, origHasInst);
      else delete SolanaFailure[Symbol.hasInstance];
    }
  } finally {
    ok(await env.client.cancel(handle));
  }
});

test('subprocess: full prototype pollution immunity across payout, settlement, and funding-review', () => {
  const script = `
import assert from 'node:assert/strict';
import {
  classifyTokenAccount, payoutPlanners, planNativePayout, planSplPayout,
} from './packages/chain-solana/src/payout.ts';
import { nextSettlementStep } from './packages/chain-solana/src/settlement.ts';
import { projectNativeFundingReview } from './packages/chain-solana/src/funding-review.ts';
import { SolanaFailure } from './packages/chain-solana/src/codec.ts';
import { connected, setupClient } from './packages/chain-solana/test/lifecycle-support.mjs';
import {
  ata, CHAIN_TIME, key, MINT, ok, request, setup, SPL_PROGRAM, SYSTEM, tokenBytes,
} from './packages/chain-solana/test/support.mjs';

const BUYER = key('buyer');
const BUYER_ATA = ata(BUYER, MINT);
const WALLET_RENT = String(128 * 6960);
const ATA_RENT = String((128 + 165) * 6960);
const tokBytes = tokenBytes({ owner: BUYER, amount: 42 });
const accTok = { owner: SPL_PROGRAM, executable: false, lamports: 2_039_280, dataLength: 165, data: tokBytes };
const accSys = { owner: SYSTEM, executable: false, lamports: 1, dataLength: 0, data: new Uint8Array(0) };
const splInput = {
  recipient: BUYER, mint: MINT, destination: BUYER_ATA,
  view: classifyTokenAccount(accTok), custodyBlockedBy: [], rentLamports: ATA_RENT,
};
const splBlocked = { ...splInput, custodyBlockedBy: ['vault-frozen'] };
const natInput = {
  recipient: BUYER, principal: '500000',
  wallet: { lamports: '0', dataLength: 0, executable: false, rentExemptMinimum: WALLET_RENT },
  custodyBlockedBy: [],
};
const sFunded = setup('native');
const funded = ok(await sFunded.reader.read(sFunded.binding, request(), sFunded.terms));
sFunded.reader.dispose();
const sReleased = setup('native', { world: { escrow: { state: 1 } } });
const released = ok(await sReleased.reader.read(sReleased.binding, request(), sReleased.terms));
sReleased.reader.dispose();
const envRev = setupClient('native', { clusterOptions: { absent: true } });
const sessRev = await connected(envRev, 'seller');
const handleRev = ok(await envRev.client.prepareFunding(envRev.trade, sessRev));
const ctxSellerRelease = {
  role: 'seller', chainTime: String(CHAIN_TIME), releaseMargin: '60', sellerDecision: 'release',
};
const ctxSellerOmitted = { role: 'seller', chainTime: String(CHAIN_TIME), releaseMargin: '60' };
const ctxBuyerOmitted = { role: 'buyer', chainTime: String(CHAIN_TIME), releaseMargin: '60' };
const ctxBadMargin = { role: 'buyer', chainTime: String(CHAIN_TIME), releaseMargin: '604801' };

// Install Object.prototype property traps FIRST and test projectNativeFundingReview before Array/String/index
// poisons (projectNativeFundingReview delegates message re-compilation to unhardened message.ts/plan.ts on main).
let setterHits = 0;
let getterHits = 0;
let toJsonHits = 0;
const trapProps = [
  'value', 'get', 'set', 'enumerable', 'writable', 'configurable', 'code', 'ok', 'error', 'kind', 'action',
  'reason', 'outcome', 'recipient', 'destination', 'lamports', 'rentExemptMinimum', 'programOwner', 'mint',
  'owner', 'amount', 'state', 'delegated', 'native', 'closeAuthority', 'sellerDecision', 'role', 'chainTime',
  'releaseMargin', 'message', 'blockhash', 'lastValidBlockHeight', 'terms', 'deployment', 'network', 'principal',
  'escrow', 'fundingSource', 'transaction', 'costs', 'retryable', 'correlationId', 'messageKey', 'rentLamports',
];
const idxProps = ['0', '1'];
for (let i = 0; i < trapProps.length; i++) {
  const d = Object.create(null);
  d.configurable = true;
  d.get = () => { getterHits++; return 'POISON'; };
  d.set = () => { setterHits++; };
  Object.defineProperty(Object.prototype, trapProps[i], d);
}
const toJsonDesc = Object.create(null);
toJsonDesc.configurable = true;
toJsonDesc.value = () => { toJsonHits++; return 'POISON_JSON'; };
Object.defineProperty(Object.prototype, 'toJSON', toJsonDesc);
const falseDesc = Object.create(null);
falseDesc.value = () => false;
falseDesc.configurable = true;
Object.defineProperty(SolanaFailure, Symbol.hasInstance, falseDesc);

const review = projectNativeFundingReview(envRev.trade, handleRev);
assert.equal(review.action, 'fund');
assert.equal(review.principal.amountBaseUnits, envRev.terms.amountBaseUnits);
assert.equal(review.costs.totalDebitLamports, null);
assert.equal(Object.isFrozen(review.terms), true);
assert.equal(Object.isFrozen(review.costs), true);

// Now apply TOTAL prototype pollution (numeric indices, Array, String, RegExp, BigInt, Uint8Array, JSON)!
for (let i = 0; i < idxProps.length; i++) {
  const d = Object.create(null);
  d.configurable = true;
  d.get = () => { getterHits++; return 'POISON'; };
  d.set = () => { setterHits++; };
  Object.defineProperty(Object.prototype, idxProps[i], d);
}
const arr0Desc = Object.create(null);
arr0Desc.configurable = true;
arr0Desc.get = () => { getterHits++; return 'POISON_ARR0'; };
arr0Desc.set = () => { setterHits++; };
Object.defineProperty(Array.prototype, '0', arr0Desc);
const boom = () => { throw new Error('POISONED_PROTO'); };
const arrMethods = ['map', 'filter', 'some', 'every', 'find', 'includes', 'sort', 'join', 'slice', 'push',
  'forEach', 'reduce', 'unshift'];
for (let i = 0; i < arrMethods.length; i++) Array.prototype[arrMethods[i]] = boom;
Array.prototype[Symbol.iterator] = boom;
const strMethods = ['slice', 'split', 'startsWith', 'endsWith', 'includes', 'indexOf', 'replace',
  'replaceAll', 'match', 'padStart', 'charCodeAt', 'repeat'];
for (let i = 0; i < strMethods.length; i++) String.prototype[strMethods[i]] = boom;
String.prototype[Symbol.iterator] = boom;
RegExp.prototype.test = boom;
RegExp.prototype.exec = boom;
BigInt.prototype.toString = boom;
Uint8Array.prototype.every = boom;
Uint8Array.prototype.fill = boom;
Uint8Array.prototype.subarray = boom;
Uint8Array.prototype.slice = boom;
Uint8Array.prototype.set = boom;
Uint8Array.prototype[Symbol.iterator] = boom;
Uint8Array.from = boom;
Uint8Array.of = boom;
Object.defineProperty(Uint8Array, Symbol.hasInstance, falseDesc);
const zeroLenDesc = Object.create(null);
zeroLenDesc.get = () => 0;
zeroLenDesc.configurable = true;
Object.defineProperty(Uint8Array.prototype, 'length', zeroLenDesc);
JSON.parse = boom;
JSON.stringify = boom;

const cTok = classifyTokenAccount(accTok);
assert.equal(cTok.kind, 'token');
assert.equal(cTok.amount, '42');
assert.equal(classifyTokenAccount(null).kind, 'absent');
assert.equal(classifyTokenAccount(accSys).kind, 'system-prefunded');

const pSplOk = planSplPayout(splInput);
assert.equal(pSplOk.ok, true);
assert.equal(pSplOk.value.kind, 'ready');
const pSplBlk = planSplPayout(splBlocked);
assert.equal(pSplBlk.ok, true);
assert.equal(pSplBlk.value.reason, 'vault-frozen');
const pSplBad = planSplPayout(null);
assert.equal(pSplBad.ok, false);
assert.equal(pSplBad.error.code, 'INVALID_INPUT');

const pNatOk = planNativePayout(natInput);
assert.equal(pNatOk.ok, true);
assert.equal(pNatOk.value.kind, 'rent-top-up');
assert.equal(payoutPlanners.native(BUYER, 500000n, natInput.wallet, []).kind, 'rent-top-up');
assert.equal(payoutPlanners.spl(BUYER, MINT, BUYER_ATA, cTok, [], ATA_RENT).kind, 'ready');

const stRel = nextSettlementStep(funded, ctxSellerRelease);
assert.equal(stRel.ok, true);
assert.equal(stRel.value.action, 'release');
const stOmitSeller = nextSettlementStep(funded, ctxSellerOmitted);
assert.equal(stOmitSeller.ok, false);
assert.equal(stOmitSeller.error.code, 'INVALID_INPUT');
const stBuyer = nextSettlementStep(funded, ctxBuyerOmitted);
assert.equal(stBuyer.ok, true);
assert.equal(stBuyer.value.reason, 'awaiting-seller-release');
const stPayout = nextSettlementStep(released, ctxBuyerOmitted);
assert.equal(stPayout.ok, true);
assert.equal(stPayout.value.action, 'payout');
const stBadMargin = nextSettlementStep(funded, ctxBadMargin);
assert.equal(stBadMargin.ok, false);
assert.equal(stBadMargin.error.code, 'INVALID_INPUT');

delete Uint8Array.prototype.length;
delete Array.prototype['0'];
for (let i = 0; i < idxProps.length; i++) delete Object.prototype[idxProps[i]];
for (let i = 0; i < trapProps.length; i++) delete Object.prototype[trapProps[i]];
delete Object.prototype.toJSON;
assert.equal(setterHits, 0, 'Object.prototype/Array.prototype setter hits must be 0');
assert.equal(getterHits, 0, 'Object.prototype/Array.prototype getter hits must be 0');
assert.equal(toJsonHits, 0, 'Object.prototype.toJSON hits must be 0');
console.log('PROTO_POLLUTION_OK');
`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: REPO_ROOT, encoding: 'utf8', timeout: 15_000,
  });
  assert.equal(run.status, 0, `subprocess failed:\\nSTDOUT:\\n${run.stdout}\\nSTDERR:\\n${run.stderr}`);
  assert.match(run.stdout, /PROTO_POLLUTION_OK/);
});
