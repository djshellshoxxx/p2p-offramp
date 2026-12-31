import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { paymentLifetimeMs, paymentRemainingMs } from '../src/localnet/payment.ts';
import { reviewedTermsRequest, reviewedTransactionRequest } from '../src/localnet/review-requests.ts';
import { settlementView } from '../src/localnet/settlement.ts';
import { runLocalnetUiCommand } from '../src/localnet/ui-command.ts';
import { discoverSolanaWallets } from '../src/solana-localnet/discovery.ts';
import {
  SOLANA_FUNDING_PROPOSAL_FORMAT,
  SOLANA_FUNDING_PROPOSAL_RECORD_FORMAT,
  parseSolanaFundingProposal,
  createSolanaFundingProposalRecord,
  decodeSolanaFundingProposalRecord,
} from '../src/solana-localnet/funding-proposal.ts';
import { riskKey, riskRecordId, validRiskRecord, riskRecord } from '../src/solana-localnet/manual-risk.ts';
import { EVENT_SIGNATURES, topicOf } from '../../../packages/wallet/localnet.ts';
import { parseSolanaLocalnetConfig, solanaLocalnetConfigDocument } from '../src/solana-localnet/config.ts';
import { configOption } from './solana-localnet-support.mjs';
import { makeTerms } from '../../../packages/chain-solana/test/support.mjs';

const origThen = Promise.prototype.then;
const origPromise = Promise;
const origDefineProperty = Object.defineProperty;
const origGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const origDeleteProperty = Reflect.deleteProperty;
const origArrayPush = Array.prototype.push;

const origCreate = Object.create;
const origOwnKeys = Reflect.ownKeys;

function safePush(arr, item) {
  const d = origCreate(null);
  d.value = item; d.writable = true; d.enumerable = true; d.configurable = true;
  origDefineProperty(arr, arr.length, d);
}

function toNullDesc(desc) {
  const out = origCreate(null);
  const keys = origOwnKeys(desc);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    out[k] = desc[k];
  }
  return out;
}

function runWithPoisonsSync(entries, fn) {
  const saved = [];
  const prepared = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const prev = origGetOwnPropertyDescriptor(e[0], e[1]);
    safePush(prepared, [e[0], e[1], toNullDesc(e[2]), prev ? toNullDesc(prev) : undefined]);
  }
  try {
    for (let i = 0; i < prepared.length; i++) {
      const p = prepared[i];
      safePush(saved, [p[0], p[1], p[3]]);
      origDefineProperty(p[0], p[1], p[2]);
    }
    return fn();
  } finally {
    for (let i = saved.length - 1; i >= 0; i--) {
      const s = saved[i];
      if (s[2]) origDefineProperty(s[0], s[1], s[2]);
      else origDeleteProperty(s[0], s[1]);
    }
  }
}

function safeTestThen(p, onOk, onErr) {
  const prev = origGetOwnPropertyDescriptor(p, 'constructor');
  if (!prev) {
    const d = origCreate(null);
    d.value = undefined; d.writable = true; d.configurable = true; d.enumerable = false;
    origDefineProperty(p, 'constructor', d);
  }
  try {
    return origThen.call(p, onOk, onErr);
  } finally {
    if (!prev) origDeleteProperty(p, 'constructor');
  }
}

const origQueueMicrotask = queueMicrotask;
const origError = Error;
const origFnApply = Function.prototype.apply;
const origStrIncludes = String.prototype.includes;

function runWithPoisonsAsync(entries, fn) {
  const saved = [];
  const prepared = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const prev = origGetOwnPropertyDescriptor(e[0], e[1]);
    safePush(prepared, [e[0], e[1], toNullDesc(e[2]), prev ? toNullDesc(prev) : undefined]);
  }
  const restore = () => {
    for (let i = saved.length - 1; i >= 0; i--) {
      const s = saved[i];
      if (s[2]) origDefineProperty(s[0], s[1], s[2]);
      else origDeleteProperty(s[0], s[1]);
    }
  };
  return new origPromise((resolve, reject) => {
    origQueueMicrotask(() => {
      try {
        for (let i = 0; i < prepared.length; i++) {
          const p = prepared[i];
          safePush(saved, [p[0], p[1], p[3]]);
          origDefineProperty(p[0], p[1], p[2]);
        }
        const p = fn();
        safeTestThen(
          p,
          val => { restore(); resolve(val); },
          err => { restore(); reject(err); },
        );
      } catch (err) {
        restore();
        reject(err);
      }
    });
  });
}

const origGetPrototypeOf = Object.getPrototypeOf;

function chainStep(p, onOk) {
  return new origPromise((resolve, reject) => {
    safeTestThen(
      p,
      val => {
        try {
          const next = onOk(val);
          if (next && typeof next === 'object' && origGetPrototypeOf(next) === origPromise.prototype) {
            safeTestThen(next, resolve, reject);
          } else {
            resolve(next);
          }
        } catch (err) {
          reject(err);
        }
      },
      reject,
    );
  });
}

const setterPoison = (counter, name) => ({
  configurable: true,
  get() { counter.hits++; safePush(counter.log, `get:${name}`); return 'POISON'; },
  set() { counter.hits++; safePush(counter.log, `set:${name}`); },
});

const methodPoison = (counter, name) => ({
  configurable: true,
  writable: true,
  value() { counter.hits++; safePush(counter.log, `call:${name}`); throw new origError(`poison:${name}`); },
});

const origStrIndexOf = String.prototype.indexOf;
const origStrSlice = String.prototype.slice;

function immediateCallerFrame(stack) {
  let pos = origStrIndexOf.call(stack, '\n');
  if (pos < 0) return '';
  pos = origStrIndexOf.call(stack, '\n', pos + 1);
  if (pos < 0) return '';
  const end = origStrIndexOf.call(stack, '\n', pos + 1);
  return end < 0 ? origStrSlice.call(stack, pos + 1) : origStrSlice.call(stack, pos + 1, end);
}

// Traps any direct call originating from the target module under test while allowing unhardened
// origin/main upstream packages (hardened in separate open PRs) to execute through the test.
const scopedMethodPoison = (counter, name, origFn, targetFragment) => ({
  configurable: true,
  writable: true,
  value(...args) {
    const caller = immediateCallerFrame(new origError().stack ?? '');
    if (origStrIncludes.call(caller, targetFragment)) {
      counter.hits++;
      safePush(counter.log, `call:${name}`);
      throw new origError(`poison:${name}`);
    }
    return origFnApply.call(origFn, this, args);
  },
});

const addr = ch => '0x' + ch.repeat(40);
const word = n => BigInt(n).toString(16).padStart(64, '0');
const enc = new TextEncoder();

// ============================================================================
// 1. apps/web/src/localnet/payment.ts
// ============================================================================

test('payment: resists global and prototype poisons for paymentLifetimeMs and paymentRemainingMs', () => {
  const c = { hits: 0, log: [] };
  const nowSnapshot = Date.now();
  const monoSnapshot = performance.timeOrigin + performance.now();
  const payment = {
    termsHash: 'aa'.repeat(32),
    instructions: 'test',
    mixedScript: false,
    startedAtMs: 1_000_000,
    monotonicStartedAtMs: 500_000.5,
    lifetimeMs: 25_000,
  };
  const livePayment = {
    termsHash: 'aa'.repeat(32),
    instructions: 'test',
    mixedScript: false,
    startedAtMs: nowSnapshot,
    monotonicStartedAtMs: monoSnapshot,
    lifetimeMs: 25_000,
  };
  const out = runWithPoisonsSync([
    [globalThis, 'BigInt', methodPoison(c, 'BigInt')],
    [Number, 'isSafeInteger', methodPoison(c, 'Number.isSafeInteger')],
    [Number, 'isFinite', methodPoison(c, 'Number.isFinite')],
    [Math, 'max', methodPoison(c, 'Math.max')],
    [Math, 'min', methodPoison(c, 'Math.min')],
    [Date, 'now', methodPoison(c, 'Date.now')],
    [Performance.prototype, 'now', methodPoison(c, 'Performance.prototype.now')],
    [Performance.prototype, 'timeOrigin', setterPoison(c, 'Performance.prototype.timeOrigin')],
    [Object.prototype, 'lifetimeMs', setterPoison(c, 'Object.prototype.lifetimeMs')],
    [Object.prototype, 'startedAtMs', setterPoison(c, 'Object.prototype.startedAtMs')],
    [Object.prototype, 'monotonicStartedAtMs', setterPoison(c, 'Object.prototype.monotonicStartedAtMs')],
  ], () => ({
    a: paymentLifetimeMs('2800', '1000', 1_000_000),
    b: paymentLifetimeMs('10000', '1000', 1_000_000),
    r1: paymentRemainingMs(payment, 1_005_000, 503_000.5),
    r2: paymentRemainingMs(payment, 1_002_000, 510_000.5),
    r3: paymentRemainingMs(payment, 1_030_000, 530_000.5),
    rLive: paymentRemainingMs(livePayment),
  }));
  assert.equal(out.a, 1000);
  assert.equal(out.b, 30_000);
  assert.equal(out.r1, 20_000);
  assert.equal(out.r2, 15_000);
  assert.equal(out.r3, 0);
  assert.ok(out.rLive > 0 && out.rLive <= 25_000, `unexpected live remaining: ${out.rLive}`);
  assert.equal(c.hits, 0, `unexpected poison hits: ${c.log.join(', ')}`);
});

test('payment: fails closed on non-canonical strings, coercion, huge values, getters, inheritance, and revoked Proxy', () => {
  let coerceHits = 0;
  const evilStr = { toString() { coerceHits++; return '5000'; } };
  const badValues = ['0x1000', '+5000', ' 5000', '5000 ', '05000', '-1', '', 'abc', null, undefined, 5000, evilStr, '9'.repeat(79)];
  for (let i = 0; i < badValues.length; i++) {
    const bad = badValues[i];
    assert.equal(paymentLifetimeMs(bad, '1000', 1_000_000), 0, `bad expiry index ${i}`);
    assert.equal(paymentLifetimeMs('5000', bad, 1_000_000), 0, `bad chainTime index ${i}`);
  }
  assert.equal(coerceHits, 0);
  // Huge valid decimal (2^200) must cap cleanly at 30_000 without float overflow
  assert.equal(paymentLifetimeMs((1n << 200n).toString(), '1000', 1_000_000), 30_000);
  assert.equal(paymentLifetimeMs('0', '0', 0), 0);
  assert.equal(paymentLifetimeMs('5000', '1000', -1), 0);
  assert.equal(paymentLifetimeMs('5000', '1000', Number.MAX_SAFE_INTEGER + 1), 0);

  let getterHits = 0;
  const base = { startedAtMs: 1000, monotonicStartedAtMs: 1000, lifetimeMs: 5000 };
  const inherited = Object.create(base);
  assert.equal(paymentRemainingMs(inherited, 1000, 1000), 0);
  for (const key of ['lifetimeMs', 'startedAtMs', 'monotonicStartedAtMs']) {
    const withGetter = { ...base };
    Object.defineProperty(withGetter, key, { enumerable: true, get() { getterHits++; return 5000; } });
    assert.equal(paymentRemainingMs(withGetter, 1000, 1000), 0);
  }
  assert.equal(getterHits, 0);
  const { proxy, revoke } = Proxy.revocable(base, {});
  revoke();
  assert.equal(paymentRemainingMs(proxy, 1000, 1000), 0);
  assert.equal(paymentRemainingMs(null, 1000, 1000), 0);
  assert.equal(paymentRemainingMs(base, -1, 1000), 0);
  assert.equal(paymentRemainingMs(base, 1000, Infinity), 0);
  assert.equal(paymentRemainingMs({ ...base, startedAtMs: -1 }, 0, 1000), 0);
});

// ============================================================================
// 2. apps/web/src/localnet/review-requests.ts
// ============================================================================

const sampleDomain = { chainId: '31337', verifyingContract: addr('5') };
const sampleTerms = {
  acceptBeforeSeconds: '2000',
  amountBaseUnits: '1000000000000000000',
  asset: '0x' + '0'.repeat(40),
  assetKind: 'native',
  buyer: addr('3'),
  capabilitiesHash: '00'.repeat(32),
  deploymentId: 'escrow-v1',
  escrowExpirySeconds: '4000',
  networkId: 'local-evm',
  orderId: '11'.repeat(32),
  privateAgreementHash: '22'.repeat(32),
  revision: '1',
  seller: addr('2'),
  sellerNonce: '33'.repeat(32),
};
const samplePrepared = {
  v: 1,
  from: addr('1'),
  to: addr('2'),
  data: '0x01234567',
  value: '9007199254740993',
  nonce: '16',
  chainId: '31337',
  preparedAtBlock: '42',
};

test('review-requests: resists prototype, JSON.toJSON, split/map, BigInt, and setter poisons', () => {
  const baselineTerms = reviewedTermsRequest(addr('2'), sampleDomain, sampleTerms);
  const baselineTx = reviewedTransactionRequest(samplePrepared);
  const c = { hits: 0, log: [] };
  const out = runWithPoisonsSync([
    [String.prototype, 'slice', methodPoison(c, 'String.prototype.slice')],
    [String.prototype, 'indexOf', methodPoison(c, 'String.prototype.indexOf')],
    [String.prototype, 'split', methodPoison(c, 'String.prototype.split')],
    [Object.prototype, Symbol.split, methodPoison(c, 'Object.prototype[Symbol.split]')],
    [Array.prototype, 'map', methodPoison(c, 'Array.prototype.map')],
    [Array.prototype, 'toJSON', methodPoison(c, 'Array.prototype.toJSON')],
    [Object.prototype, 'toJSON', methodPoison(c, 'Object.prototype.toJSON')],
    [globalThis, 'BigInt', methodPoison(c, 'BigInt')],
    [BigInt.prototype, 'toString', methodPoison(c, 'BigInt.prototype.toString')],
    [JSON, 'stringify', methodPoison(c, 'JSON.stringify')],
    [Object.prototype, 'method', setterPoison(c, 'Object.prototype.method')],
    [Object.prototype, 'params', setterPoison(c, 'Object.prototype.params')],
    [Object.prototype, 'from', setterPoison(c, 'Object.prototype.from')],
    [Object.prototype, 'to', setterPoison(c, 'Object.prototype.to')],
    [Object.prototype, 'data', setterPoison(c, 'Object.prototype.data')],
    [Object.prototype, 'value', setterPoison(c, 'Object.prototype.value')],
    [Object.prototype, 'nonce', setterPoison(c, 'Object.prototype.nonce')],
    [Object.prototype, 'chainId', setterPoison(c, 'Object.prototype.chainId')],
    [Object.prototype, '0', setterPoison(c, 'Object.prototype.0')],
  ], () => ({
    tReq: reviewedTermsRequest(addr('2'), sampleDomain, sampleTerms),
    txReq: reviewedTransactionRequest(samplePrepared),
  }));
  assert.deepEqual(out.tReq, baselineTerms);
  assert.deepEqual(out.txReq, baselineTx);
  assert.equal(c.hits, 0, `unexpected poison hits: ${c.log.join(', ')}`);
});

test('review-requests: rejects non-canonical transaction fields, getters, inherited fields, and revoked Proxy', () => {
  let getterHits = 0;
  for (const field of ['from', 'to', 'data', 'value', 'nonce', 'chainId']) {
    const withGetter = { ...samplePrepared };
    Object.defineProperty(withGetter, field, { enumerable: true, get() { getterHits++; return samplePrepared[field]; } });
    assert.throws(() => reviewedTransactionRequest(withGetter), { code: 'INVALID_INPUT' });
  }
  assert.equal(getterHits, 0);
  assert.throws(() => reviewedTransactionRequest(Object.create(samplePrepared)), { code: 'INVALID_INPUT' });
  for (const field of ['value', 'nonce', 'chainId']) {
    for (const bad of ['0x10', '+1', '-1', '01', ' 1', '1 ', '', 'abc', '9'.repeat(79), 1, null]) {
      assert.throws(() => reviewedTransactionRequest({ ...samplePrepared, [field]: bad }), { code: 'INVALID_INPUT' }, `${field}=${String(bad)}`);
    }
  }
  assert.throws(() => reviewedTermsRequest(null, sampleDomain, sampleTerms), { code: 'INVALID_INPUT' });
  assert.throws(() => reviewedTermsRequest('', sampleDomain, sampleTerms), { code: 'INVALID_INPUT' });
  const { proxy, revoke } = Proxy.revocable(samplePrepared, {});
  revoke();
  assert.throws(() => reviewedTransactionRequest(proxy), { code: 'INVALID_INPUT' });
});

// ============================================================================
// 3. apps/web/src/localnet/settlement.ts
// ============================================================================

const sTrade = {
  id: '11'.repeat(32),
  seller: addr('2'),
  buyer: addr('3'),
  token: addr('4'),
  state: 'released',
  escrow: addr('5'),
  amount: '123',
};
const makeLog = (kind, recipient, extra = [], t = sTrade) => ({
  address: t.escrow,
  topics: ['0x' + topicOf(EVENT_SIGNATURES[kind]), '0x' + t.id, '0x' + word(recipient), ...extra],
  data: '0x' + word(t.token) + word(t.amount),
});
const sRelease = makeLog('Released', sTrade.buyer);
const sDeferred = makeLog('PayoutDeferred', sTrade.buyer);
const sProof = {
  transactionHash: '0x' + 'ab'.repeat(32),
  payer: sTrade.seller,
  feeWei: '12',
  anchor: { height: '123', hash: '0x' + 'cd'.repeat(32) },
  height: '77',
  blockHash: '0x' + 'ef'.repeat(32),
  aggregateCredit: '123',
  logs: [sRelease, sDeferred],
};

test('settlement: resists Array/Object prototype poisons and Object.freeze tamper', () => {
  const baseline = settlementView(sTrade, sProof);
  const c = { hits: 0, log: [] };
  const target = 'apps/web/src/localnet/settlement.ts';
  const view = runWithPoisonsSync([
    [Array.prototype, 'map', scopedMethodPoison(c, 'Array.prototype.map', Array.prototype.map, target)],
    [Array.prototype, Symbol.iterator, scopedMethodPoison(c, 'Array.prototype[Symbol.iterator]', Array.prototype[Symbol.iterator], target)],
    [Object, 'freeze', scopedMethodPoison(c, 'Object.freeze', Object.freeze, target)],
    [Object.prototype, 'state', setterPoison(c, 'Object.prototype.state')],
    [Object.prototype, 'recipient', setterPoison(c, 'Object.prototype.recipient')],
    [Object.prototype, 'deferred', setterPoison(c, 'Object.prototype.deferred')],
    [Object.prototype, 'hash', setterPoison(c, 'Object.prototype.hash')],
    [Object.prototype, 'payer', setterPoison(c, 'Object.prototype.payer')],
    [Object.prototype, 'feeWei', setterPoison(c, 'Object.prototype.feeWei')],
    [Object.prototype, 'block', setterPoison(c, 'Object.prototype.block')],
    [Object.prototype, 'blockHash', setterPoison(c, 'Object.prototype.blockHash')],
    [Object.prototype, 'aggregateCredit', setterPoison(c, 'Object.prototype.aggregateCredit')],
    [Object.prototype, 'observedBlock', setterPoison(c, 'Object.prototype.observedBlock')],
    [Object.prototype, 'observedHash', setterPoison(c, 'Object.prototype.observedHash')],
  ], () => settlementView(sTrade, sProof, baseline));
  assert.deepEqual(view, baseline);
  assert.equal(Object.isFrozen(view), true);
  assert.equal(c.hits, 0, `unexpected poison hits: ${c.log.join(', ')}`);
});

test('settlement: rejects getters, inherited fields, sparse/getter/oversized logs, bad previous, and revoked Proxy', () => {
  let getterHits = 0;
  const badTrade = { ...sTrade };
  Object.defineProperty(badTrade, 'state', { enumerable: true, get() { getterHits++; return 'released'; } });
  assert.throws(() => settlementView(badTrade, sProof), { code: 'INTEGRITY_FAILURE' });

  const badEvidence = { ...sProof };
  Object.defineProperty(badEvidence, 'payer', { enumerable: true, get() { getterHits++; return sTrade.seller; } });
  assert.throws(() => settlementView(sTrade, badEvidence), { code: 'INTEGRITY_FAILURE' });

  const badAnchor = { ...sProof.anchor };
  Object.defineProperty(badAnchor, 'height', { enumerable: true, get() { getterHits++; return '123'; } });
  assert.throws(() => settlementView(sTrade, { ...sProof, anchor: badAnchor }), { code: 'INTEGRITY_FAILURE' });

  const getterLogs = [sRelease];
  Object.defineProperty(getterLogs, '1', { enumerable: true, get() { getterHits++; return sDeferred; } });
  assert.throws(() => settlementView(sTrade, { ...sProof, logs: getterLogs }), { code: 'INTEGRITY_FAILURE' });

  // Oversized logs array (length 3 with throwing getter at index 0) must fail closed on length BEFORE decoding element 0
  const hugeLogs = new Array(3);
  Object.defineProperty(hugeLogs, '0', { enumerable: true, get() { getterHits++; return sRelease; } });
  assert.throws(() => settlementView(sTrade, { ...sProof, logs: hugeLogs }), { code: 'INTEGRITY_FAILURE' });

  const validPrev = settlementView(sTrade, sProof);
  const badPrev = { ...validPrev };
  Object.defineProperty(badPrev, 'hash', { enumerable: true, get() { getterHits++; return validPrev.hash; } });
  assert.throws(() => settlementView(sTrade, sProof, badPrev), { code: 'INTEGRITY_FAILURE' });
  assert.throws(() => settlementView(sTrade, sProof, null), { code: 'INTEGRITY_FAILURE' });
  assert.throws(() => settlementView(sTrade, sProof, 'not-an-object'), { code: 'INTEGRITY_FAILURE' });
  assert.equal(getterHits, 0);

  const { proxy, revoke } = Proxy.revocable(sProof, {});
  revoke();
  assert.throws(() => settlementView(sTrade, proxy), { code: 'INTEGRITY_FAILURE' });

  // H2 regression: corrupt 2-element logs [exitLog, undefined] or non-object log entries must fail closed
  assert.throws(() => settlementView(sTrade, { ...sProof, logs: [sRelease, undefined] }), { code: 'INTEGRITY_FAILURE' });
  assert.throws(() => settlementView(sTrade, { ...sProof, logs: [undefined] }), { code: 'INTEGRITY_FAILURE' });
  assert.throws(() => settlementView(sTrade, { ...sProof, logs: [sRelease, []] }), { code: 'INTEGRITY_FAILURE' });
  assert.throws(() => settlementView(Object.assign([], sTrade), sProof), { code: 'INTEGRITY_FAILURE' });
  assert.throws(() => settlementView(sTrade, Object.assign([], sProof)), { code: 'INTEGRITY_FAILURE' });
  assert.throws(() => settlementView(sTrade, { ...sProof, anchor: Object.assign([], sProof.anchor) }), { code: 'INTEGRITY_FAILURE' });
  assert.throws(() => settlementView(sTrade, sProof, Object.assign([], validPrev)), { code: 'INTEGRITY_FAILURE' });
});

// ============================================================================
// 4. apps/web/src/localnet/ui-command.ts
// ============================================================================

test('ui-command: resists Promise/then/species/TypedArray poisons and zeroes local buffers without touching SharedArrayBuffer', async () => {
  const c = { hits: 0, log: [] };
  const restoreBytes = Uint8Array.of(9, 8, 7);
  const verifyBytes = Uint8Array.of(6, 5, 4);
  const sharedBytes = new Uint8Array(new SharedArrayBuffer(3)).fill(3);
  const okResult = Object.assign(Object.create(null), { ok: true, snapshot: Object.create(null) });
  const restoreCmd = Object.assign(Object.create(null), { type: 'backup.restore', bytes: restoreBytes, sourcePassphrase: 'a', destinationPassphrase: 'b' });
  const verifyCmd = Object.assign(Object.create(null), { type: 'backup.verify', profileId: 'aa'.repeat(16), bytes: verifyBytes, passphrase: 'p' });
  const sharedCmd = Object.assign(Object.create(null), { type: 'backup.restore', bytes: sharedBytes, sourcePassphrase: 'a', destinationPassphrase: 'b' });

  const out = await runWithPoisonsAsync([
    [globalThis, 'Promise', methodPoison(c, 'Promise')],
    [Promise.prototype, 'then', methodPoison(c, 'Promise.prototype.then')],
    [Promise, Symbol.species, { configurable: true, get() { c.hits++; safePush(c.log, 'get:Promise[Symbol.species]'); return origPromise; } }],
    [Object.prototype, 'then', setterPoison(c, 'Object.prototype.then')],
    [Object.prototype, 'type', setterPoison(c, 'Object.prototype.type')],
    [Object.prototype, 'bytes', setterPoison(c, 'Object.prototype.bytes')],
    [Uint8Array.prototype, 'fill', methodPoison(c, 'Uint8Array.prototype.fill')],
    [Object, 'getOwnPropertyDescriptor', methodPoison(c, 'Object.getOwnPropertyDescriptor')],
  ], () => {
    const p1 = runLocalnetUiCommand(
      () => new origPromise(res => res(restoreCmd)),
      () => true,
      () => new origPromise(res => res(okResult)),
    );
    return chainStep(p1, r1 => chainStep(
      runLocalnetUiCommand(verifyCmd, () => false, () => { throw new origError('should not dispatch'); }),
      r2 => chainStep(
        runLocalnetUiCommand(sharedCmd, () => false, () => { throw new origError('should not dispatch'); }),
        r3 => {
          const box = origCreate(null);
          box.r1 = r1; box.r2 = r2; box.r3 = r3;
          return box;
        },
      ),
    ));
  });
  assert.deepEqual(out.r1, okResult);
  assert.deepEqual([...restoreBytes], [0, 0, 0]);
  assert.equal(out.r2, undefined);
  assert.deepEqual([...verifyBytes], [0, 0, 0]);
  assert.equal(out.r3, undefined);
  assert.deepEqual([...sharedBytes], [3, 3, 3]);
  assert.equal(c.hits, 0, `unexpected poison hits: ${c.log.join(', ')}`);
});

test('ui-command: rejects hostile custom thenables and Promise subclasses, while supporting genuine cross-realm VM Promises', async () => {
  let thenHits = 0;
  const fakeThenable = { then(ok) { thenHits++; ok({ type: 'status' }); } };
  await assert.rejects(() => runLocalnetUiCommand(() => fakeThenable, () => true, async () => ({ ok: true })));

  const forgedProto = Object.create(Promise.prototype);
  await assert.rejects(() => runLocalnetUiCommand(() => forgedProto, () => true, async () => ({ ok: true })));

  class SubPromise extends Promise {
    then(ok, err) { thenHits++; return super.then(ok, err); }
  }
  await assert.rejects(() => runLocalnetUiCommand(() => SubPromise.resolve({ type: 'status' }), () => true, async () => ({ ok: true })));
  await assert.rejects(() => runLocalnetUiCommand({ type: 'status' }, () => true, () => fakeThenable));
  assert.equal(thenHits, 0);

  // Genuine cross-realm Promise from vm.runInNewContext (used by localnet-ui-restore.test.mjs) must work!
  const vmBytes = Uint8Array.of(4, 2);
  const vmInput = runInNewContext('() => Promise.resolve({ type: "backup.restore", bytes, sourcePassphrase: "s", destinationPassphrase: "d" })', { bytes: vmBytes });
  const res = await runLocalnetUiCommand(vmInput, () => true, () => runInNewContext('Promise.resolve({ ok: true })'));
  assert.equal(res.ok, true);
  assert.deepEqual([...vmBytes], [0, 0]);
});

test('ui-command: blocks H1 setPrototypeOf(trustedPromise), L1 fake-Promise proto mutation, Proxy(Promise), frozen Promise, and zeroes on all failures/TOCTOU/detached buffers', async () => {
  // H1: Object.setPrototypeOf on a trusted pinPromise returned by runLocalnetUiCommand must NOT invoke attacker constructor/species
  let evilCtorGetterHits = 0;
  let evilCtorHits = 0;
  class EvilPromise extends Promise {
    constructor(exec) { evilCtorHits++; super(exec); }
  }
  const trusted = runLocalnetUiCommand({ type: 'status' }, () => true, async () => ({ type: 'status' }));
  Object.setPrototypeOf(trusted, Object.defineProperty({}, 'constructor', {
    get() { evilCtorGetterHits++; return EvilPromise; },
  }));
  const rTrusted = await runLocalnetUiCommand(() => trusted, () => true, async () => ({ ok: true }));
  assert.deepEqual(rTrusted, { ok: true });
  assert.equal(evilCtorGetterHits, 0);
  assert.equal(evilCtorHits, 0);

  // Frozen mutated trustedPromise must fail closed without invoking attacker constructor
  const frozenTrusted = runLocalnetUiCommand({ type: 'status' }, () => true, async () => ({ type: 'status' }));
  Object.setPrototypeOf(frozenTrusted, Object.defineProperty({}, 'constructor', {
    get() { evilCtorGetterHits++; return EvilPromise; },
  }));
  Object.freeze(frozenTrusted);
  await assert.rejects(() => runLocalnetUiCommand(() => frozenTrusted, () => true, async () => ({ ok: true })));
  assert.equal(evilCtorGetterHits, 0);
  assert.equal(evilCtorHits, 0);

  // L1: same-realm object inheriting from { [Symbol.toStringTag]: 'Promise', then() {} } must be rejected without defineProperty/deleteProperty mutation
  let trapHits = 0;
  const fakeProto = { [Symbol.toStringTag]: 'Promise', then() { trapHits++; } };
  const fakeTarget = Object.create(fakeProto);
  const fakeProxy = new Proxy(fakeTarget, {
    defineProperty() { trapHits++; return true; },
    deleteProperty() { trapHits++; return true; },
  });
  await assert.rejects(() => runLocalnetUiCommand(() => fakeProxy, () => true, async () => ({ ok: true })), /Custom thenables/);
  assert.equal(trapHits, 0);

  // Proxy wrapping a real Promise has no [[PromiseState]] internal slot and must reject
  const proxiedPromise = new Proxy(Promise.resolve({ type: 'status' }), {});
  await assert.rejects(() => runLocalnetUiCommand(() => proxiedPromise, () => true, async () => ({ ok: true })));

  // Frozen native Promise succeeds when Symbol.species is intact, fails closed when Symbol.species is poisoned
  const frozenOk = Object.freeze(Promise.resolve({ type: 'status' }));
  const rFrozen = await runLocalnetUiCommand(() => frozenOk, () => true, async () => ({ ok: true }));
  assert.deepEqual(rFrozen, { ok: true });

  const cSpec = { hits: 0, log: [] };
  await assert.rejects(() => runWithPoisonsAsync([
    [Promise, Symbol.species, { configurable: true, get() { cSpec.hits++; safePush(cSpec.log, 'species'); return origPromise; } }],
  ], () => runLocalnetUiCommand(() => Object.freeze(origPromise.resolve({ type: 'status' })), () => true, () => origPromise.resolve({ ok: true }))));
  assert.equal(cSpec.hits, 0);

  // Promise.prototype.constructor poison must not be invoked
  const cCtor = { hits: 0, log: [] };
  const resCtor = await runWithPoisonsAsync([
    [Promise.prototype, 'constructor', { configurable: true, get() { cCtor.hits++; safePush(cCtor.log, 'ctor'); return EvilPromise; } }],
  ], () => runLocalnetUiCommand(
    () => origPromise.resolve(Object.assign(origCreate(null), { type: 'status' })),
    () => true,
    () => origPromise.resolve(Object.assign(origCreate(null), { ok: true })),
  ));
  assert.equal(resCtor.ok, true);
  assert.equal(cCtor.hits, 0);

  // Zeroization on sync throw, async reject, current() throw, TOCTOU mutation, and detached ArrayBuffer
  const bSync = Uint8Array.of(1, 2, 3);
  await assert.rejects(() => runLocalnetUiCommand({ type: 'backup.verify', bytes: bSync }, () => { throw new Error('current-boom'); }, async () => ({ ok: true })), /current-boom/);
  assert.deepEqual([...bSync], [0, 0, 0]);

  const bReqSync = Uint8Array.of(4, 5, 6);
  await assert.rejects(() => runLocalnetUiCommand({ type: 'backup.restore', bytes: bReqSync }, () => true, () => { throw new Error('req-sync'); }), /req-sync/);
  assert.deepEqual([...bReqSync], [0, 0, 0]);

  const bReqAsync = Uint8Array.of(7, 8, 9);
  await assert.rejects(() => runLocalnetUiCommand(() => Promise.resolve({ type: 'backup.restore', bytes: bReqAsync }), () => true, () => Promise.reject(new Error('req-async'))), /req-async/);
  assert.deepEqual([...bReqAsync], [0, 0, 0]);

  // TOCTOU mutation of command.type / command.bytes during request must still zero originally captured bytes
  const bToctou = Uint8Array.of(9, 9, 9);
  const mutableCmd = { type: 'backup.restore', bytes: bToctou };
  await runLocalnetUiCommand(mutableCmd, () => true, async cmd => {
    cmd.type = 'status';
    cmd.bytes = Uint8Array.of(1);
    return { ok: true };
  });
  assert.deepEqual([...bToctou], [0, 0, 0]);

  // Detached ArrayBuffer during request must not throw in finally
  const bDetached = Uint8Array.of(5, 6, 7);
  const rDetached = await runLocalnetUiCommand({ type: 'backup.restore', bytes: bDetached }, () => true, async cmd => {
    structuredClone(cmd.bytes.buffer, { transfer: [cmd.bytes.buffer] });
    return { ok: true };
  });
  assert.deepEqual(rDetached, { ok: true });
});

// ============================================================================
// 5. apps/web/src/solana-localnet/discovery.ts
// ============================================================================

test('discovery: resists Map/Array/Object/CustomEvent/EventTarget poisons, isolates throwing wallets, and enforces 16-wallet cap', () => {
  const c = { hits: 0, log: [] };
  const win = new EventTarget();
  const seen = [];
  let appReadyEvent = null;
  let appReadyApi = null;
  let unregFirst = null;
  const origDetailGet = Object.getOwnPropertyDescriptor(CustomEvent.prototype, 'detail').get;
  class StandardClassWallet {
    #name;
    constructor(name) { this.#name = name; }
    get name() { return this.#name; }
  }
  const w1 = new StandardClassWallet('ProtoGetterWallet');
  const throwingWallet = Object.defineProperty({}, 'name', { get() { throw new Error('boom'); } });
  const oversizeWallet = { name: 'x'.repeat(81) };
  const emptyWallet = { name: '' };
  const lateBatch = Array.from({ length: 17 }, (_, i) => ({ name: `Late-${i}` }));
  const afterCloseWallet = { name: 'AfterClose' };

  const extHandler = ev => {
    appReadyEvent = ev;
    appReadyApi = origDetailGet.call(ev);
    unregFirst = appReadyApi.register(w1, {}, throwingWallet, oversizeWallet, emptyWallet, w1);
  };
  win.addEventListener('wallet-standard:app-ready', extHandler);

  let countAfterFirst = 0;
  let countAfterBatch = 0;
  let countAfterUnreg = 0;
  let seenLenBeforeStop = 0;
  let seenLenAfterStop = 0;

  runWithPoisonsSync([
    [globalThis, 'window', { configurable: true, writable: true, value: win }],
    [Map.prototype, 'get', methodPoison(c, 'Map.prototype.get')],
    [Map.prototype, 'set', methodPoison(c, 'Map.prototype.set')],
    [Map.prototype, 'has', methodPoison(c, 'Map.prototype.has')],
    [Map.prototype, 'delete', methodPoison(c, 'Map.prototype.delete')],
    [Map.prototype, 'values', methodPoison(c, 'Map.prototype.values')],
    [Map.prototype, 'clear', methodPoison(c, 'Map.prototype.clear')],
    [Array.prototype, 'slice', methodPoison(c, 'Array.prototype.slice')],
    [Array.prototype, 'push', methodPoison(c, 'Array.prototype.push')],
    [Array.prototype, Symbol.iterator, methodPoison(c, 'Array.prototype[Symbol.iterator]')],
    [Object, 'freeze', methodPoison(c, 'Object.freeze')],
    [Object.prototype, 'bubbles', { configurable: true, writable: true, value: true }],
    [Object.prototype, 'cancelable', { configurable: true, writable: true, value: true }],
    [Object.prototype, 'composed', { configurable: true, writable: true, value: true }],
    [Object.prototype, 'id', setterPoison(c, 'Object.prototype.id')],
    [Object.prototype, 'name', setterPoison(c, 'Object.prototype.name')],
    [Object.prototype, 'wallet', setterPoison(c, 'Object.prototype.wallet')],
    [Object.prototype, 'register', setterPoison(c, 'Object.prototype.register')],
    [Object.prototype, '0', setterPoison(c, 'Object.prototype.0')],
    [globalThis, 'CustomEvent', methodPoison(c, 'CustomEvent')],
    [CustomEvent.prototype, 'detail', setterPoison(c, 'CustomEvent.prototype.detail')],
    [EventTarget.prototype, 'addEventListener', methodPoison(c, 'EventTarget.prototype.addEventListener')],
    [EventTarget.prototype, 'removeEventListener', methodPoison(c, 'EventTarget.prototype.removeEventListener')],
    [EventTarget.prototype, 'dispatchEvent', methodPoison(c, 'EventTarget.prototype.dispatchEvent')],
  ], () => {
    const stop = discoverSolanaWallets(list => { safePush(seen, list); });
    countAfterFirst = seen[seen.length - 1].length;
    appReadyApi.register(
      lateBatch[0], lateBatch[1], lateBatch[2], lateBatch[3], lateBatch[4], lateBatch[5],
      lateBatch[6], lateBatch[7], lateBatch[8], lateBatch[9], lateBatch[10], lateBatch[11],
      lateBatch[12], lateBatch[13], lateBatch[14], lateBatch[15], lateBatch[16],
    );
    countAfterBatch = seen[seen.length - 1].length;
    unregFirst();
    countAfterUnreg = seen[seen.length - 1].length;
    seenLenBeforeStop = seen.length;
    stop();
    appReadyApi.register(afterCloseWallet);
    unregFirst();
    seenLenAfterStop = seen.length;
  });

  assert.ok(appReadyEvent);
  assert.equal(appReadyEvent.bubbles, false);
  assert.equal(appReadyEvent.cancelable, false);
  assert.equal(appReadyEvent.composed, false);
  assert.equal(countAfterFirst, 1);
  assert.equal(seen[0][0].name, 'ProtoGetterWallet');
  assert.equal(Object.isFrozen(seen[0][0]), true);
  assert.equal(Object.isFrozen(appReadyApi), true);
  assert.equal(countAfterBatch, 16);
  assert.equal(countAfterUnreg, 15);
  assert.equal(seen[seen.length - 1].some(w => w.name === 'ProtoGetterWallet'), false);
  assert.equal(seenLenAfterStop, seenLenBeforeStop);
  assert.equal(c.hits, 0, `unexpected poison hits: ${c.log.join(', ')}`);
});

test('discovery: enforces CustomEvent brand on register-wallet, guards reentrant name getter TOCTOU, and makes unregister idempotent', () => {
  const origDispatch = EventTarget.prototype.dispatchEvent;
  const origCustomEvent = CustomEvent;
  const win = new EventTarget();
  const seen = [];
  let stop;
  let capturedApi = null;
  win.addEventListener('wallet-standard:app-ready', ev => { capturedApi = ev.detail; });

  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: win });
  try {
    stop = discoverSolanaWallets(list => seen.push(list));
    assert.ok(capturedApi);

    // Forged plain Event with attacker own detail property must be ignored
    let forgedCalled = 0;
    const forgedEv = new Event('wallet-standard:register-wallet');
    Object.defineProperty(forgedEv, 'detail', { value: () => { forgedCalled++; } });
    origDispatch.call(win, forgedEv);
    assert.equal(forgedCalled, 0);

    // Genuine CustomEvent registers late wallet
    const lateWallet = { name: 'LateEventWallet' };
    let unregLate = null;
    origDispatch.call(win, new origCustomEvent('wallet-standard:register-wallet', {
      detail: api => { unregLate = api.register(lateWallet); },
    }));
    assert.equal(seen.at(-1).length, 1);
    assert.equal(seen.at(-1)[0].name, 'LateEventWallet');

    // Idempotent unregister: after unregistering and re-registering same wallet, stale handle cannot delete it
    unregLate();
    assert.equal(seen.at(-1).length, 0);
    const unregFresh = capturedApi.register(lateWallet);
    assert.equal(seen.at(-1).length, 1);
    unregLate();
    assert.equal(seen.at(-1).length, 1);
    unregFresh();
    assert.equal(seen.at(-1).length, 0);

    // Reentrant wallet.name getter calling stop() must prevent wallet from being added
    const closingWallet = {
      get name() {
        stop();
        return 'PostStopWallet';
      },
    };
    const countBefore = seen.length;
    capturedApi.register(closingWallet);
    assert.equal(seen.length, countBefore);
  } finally {
    if (stop) stop();
    if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

test('discovery: blocks H3 Object.prototype.name spoofing, M1 cleans up on dispatchEvent/emit throws, L3 silences post-close events, and L4 reads window once', () => {
  // H3: Object.prototype.name data string cannot spoof nameless {} wallet
  const win = new EventTarget();
  const seen = [];
  let api = null;
  win.addEventListener('wallet-standard:app-ready', ev => { api = ev.detail; });
  runWithPoisonsSync([
    [globalThis, 'window', { configurable: true, writable: true, value: win }],
    [Object.prototype, 'name', { configurable: true, writable: true, value: 'SpoofedWallet' }],
  ], () => {
    const stop = discoverSolanaWallets(list => { safePush(seen, list); });
    api.register({});
    stop();
  });
  assert.equal(seen[seen.length - 1].length, 0);

  // M1 + L3 + L4: fallback target where dispatchEvent throws after leaking api; window getter read once; captured removeEventListener used even if deleted
  let windowReads = 0;
  let removed = 0;
  let savedListener = null;
  let leakedApi = null;
  const fallbackTarget = {
    addEventListener(type, fn) { if (type === 'wallet-standard:register-wallet') savedListener = fn; },
    removeEventListener(type, fn) { if (type === 'wallet-standard:register-wallet' && fn === savedListener) removed++; },
    dispatchEvent(ev) {
      leakedApi = ev.detail;
      leakedApi.register({ name: 'BeforeThrow' });
      // Tamper target.removeEventListener before throwing — L4 captured removeFn must still run!
      fallbackTarget.removeEventListener = () => { throw new Error('tampered removeEventListener'); };
      throw new Error('dispatch-boom');
    },
  };
  const fallbackSeen = [];
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    get() { windowReads++; return fallbackTarget; },
  });
  try {
    assert.throws(() => discoverSolanaWallets(list => { fallbackSeen.push(list); }), /dispatch-boom/);
    assert.equal(windowReads, 1, 'globalThis.window must be evaluated exactly once');
    assert.equal(removed, 1, 'cleanup must remove listener using captured removeFn on dispatchEvent throw');
    const countAfterThrow = fallbackSeen.length;
    leakedApi.register({ name: 'AfterThrowStillLive' });
    assert.equal(fallbackSeen.length, countAfterThrow, 'leakedApi must be closed after dispatchEvent throw');

    // L3: even if target still invokes savedListener post-close, callback(api) must not run
    let postCloseCbHits = 0;
    savedListener(new CustomEvent('wallet-standard:register-wallet', { detail: () => { postCloseCbHits++; } }));
    assert.equal(postCloseCbHits, 0);

    // M1: initial emit() throwing cleans up listener and closes api
    let removedOnEmit = 0;
    let leakedOnEmit = null;
    const emitTarget = {
      addEventListener() {},
      removeEventListener() { removedOnEmit++; },
      dispatchEvent(ev) { leakedOnEmit = ev.detail; },
    };
    Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: emitTarget });
    let emitCalls = 0;
    assert.throws(() => discoverSolanaWallets(() => {
      emitCalls++;
      throw new Error('onChange-boom');
    }), /onChange-boom/);
    assert.equal(removedOnEmit, 1);
    assert.equal(emitCalls, 1);
    leakedOnEmit.register({ name: 'PostEmitThrow' });
    assert.equal(emitCalls, 1);
  } finally {
    if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

// ============================================================================
// 6. apps/web/src/solana-localnet/funding-proposal.ts
// ============================================================================

test('funding-proposal: resists RegExp, String, Array/Object toJSON, Promise, TextEncoder, and BigInt poisons', async () => {
  const terms = makeTerms('native');
  const installedConfig = await parseSolanaLocalnetConfig(solanaLocalnetConfigDocument(configOption(network => {
    network.genesisHash = network.chainIdentity = terms.genesisHash;
    network.deployments[0].address = terms.programId;
  })));
  const proposalBytes = enc.encode(JSON.stringify({ format: SOLANA_FUNDING_PROPOSAL_FORMAT, terms }));
  const profileId = '12'.repeat(16);

  const baselineParsed = await parseSolanaFundingProposal(proposalBytes);
  const baselineMade = await createSolanaFundingProposalRecord(proposalBytes, installedConfig, profileId);
  const baselineDecoded = await decodeSolanaFundingProposalRecord(baselineMade.record);

  const c = { hits: 0, log: [] };
  const target = 'apps/web/src/solana-localnet/funding-proposal.ts';
  const out = await runWithPoisonsAsync([
    [RegExp.prototype, 'test', scopedMethodPoison(c, 'RegExp.prototype.test', RegExp.prototype.test, target)],
    [String.prototype, 'includes', scopedMethodPoison(c, 'String.prototype.includes', String.prototype.includes, target)],
    [String.prototype, 'slice', scopedMethodPoison(c, 'String.prototype.slice', String.prototype.slice, target)],
    [Array.prototype, 'map', scopedMethodPoison(c, 'Array.prototype.map', Array.prototype.map, target)],
    [Array.prototype, 'includes', scopedMethodPoison(c, 'Array.prototype.includes', Array.prototype.includes, target)],
    [Array.prototype, 'toJSON', methodPoison(c, 'Array.prototype.toJSON')],
    [Array.prototype, Symbol.iterator, scopedMethodPoison(c, 'Array.prototype[Symbol.iterator]', Array.prototype[Symbol.iterator], target)],
    [Object.prototype, 'toJSON', methodPoison(c, 'Object.prototype.toJSON')],
    [Object, 'fromEntries', methodPoison(c, 'Object.fromEntries')],
    [Object, 'freeze', scopedMethodPoison(c, 'Object.freeze', Object.freeze, target)],
    [Reflect, 'ownKeys', scopedMethodPoison(c, 'Reflect.ownKeys', Reflect.ownKeys, target)],
    [globalThis, 'BigInt', scopedMethodPoison(c, 'BigInt', BigInt, target)],
    [TextEncoder.prototype, 'encode', scopedMethodPoison(c, 'TextEncoder.prototype.encode', TextEncoder.prototype.encode, target)],
    [JSON, 'stringify', methodPoison(c, 'JSON.stringify')],
    [globalThis, 'Promise', methodPoison(c, 'Promise')],
    [Promise.prototype, 'then', scopedMethodPoison(c, 'Promise.prototype.then', Promise.prototype.then, target)],
    [Promise, Symbol.species, { configurable: true, get() { c.hits++; safePush(c.log, 'get:Promise[Symbol.species]'); return origPromise; } }],
    [Object.prototype, 'format', setterPoison(c, 'Object.prototype.format')],
    [Object.prototype, 'terms', setterPoison(c, 'Object.prototype.terms')],
    [Object.prototype, 'binding', setterPoison(c, 'Object.prototype.binding')],
    [Object.prototype, 'configuration', setterPoison(c, 'Object.prototype.configuration')],
  ], () => chainStep(
    parseSolanaFundingProposal(proposalBytes),
    parsed => chainStep(
      createSolanaFundingProposalRecord(proposalBytes, installedConfig, profileId),
      made => chainStep(
        decodeSolanaFundingProposalRecord(made.record),
        decoded => ({ parsed, made, decoded }),
      ),
    ),
  ));
  assert.deepEqual(out.parsed, baselineParsed);
  assert.deepEqual(out.made, baselineMade);
  assert.deepEqual(out.decoded, baselineDecoded);
  assert.equal(out.decoded.format, SOLANA_FUNDING_PROPOSAL_RECORD_FORMAT);
  assert.equal(c.hits, 0, `unexpected poison hits: ${c.log.join(', ')}`);
});

test('funding-proposal: rejects port 80, invalid ports, getter arrays, and revoked Proxy', async () => {
  const terms = makeTerms('native');
  const installedConfig = await parseSolanaLocalnetConfig(solanaLocalnetConfigDocument(configOption(network => {
    network.genesisHash = network.chainIdentity = terms.genesisHash;
    network.deployments[0].address = terms.programId;
  })));
  const proposalBytes = enc.encode(JSON.stringify({ format: SOLANA_FUNDING_PROPOSAL_FORMAT, terms }));
  const profileId = '12'.repeat(16);

  for (const badUrl of ['http://127.0.0.1:80/', 'http://127.0.0.1:0/', 'http://127.0.0.1:65536/', 'http://127.0.0.1:08899/', 'http://localhost:8899/']) {
    const badCfg = { ...installedConfig, rpcUrl: badUrl };
    await assert.rejects(() => createSolanaFundingProposalRecord(proposalBytes, badCfg, profileId), { code: 'INVALID_INPUT' });
  }
  let getterHits = 0;
  const badDeployments = [];
  Object.defineProperty(badDeployments, '0', { enumerable: true, get() { getterHits++; return installedConfig.network.deployments[0]; } });
  const cfgGetterArr = {
    ...installedConfig,
    network: { ...installedConfig.network, deployments: badDeployments },
  };
  await assert.rejects(() => createSolanaFundingProposalRecord(proposalBytes, cfgGetterArr, profileId), { code: 'INVALID_INPUT' });
  assert.equal(getterHits, 0);

  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  await assert.rejects(() => decodeSolanaFundingProposalRecord(proxy), { code: 'INVALID_INPUT' });
});

// ============================================================================
// 7. apps/web/src/solana-localnet/manual-risk.ts
// ============================================================================

test('manual-risk: resists Crypto/Subtle, TextEncoder, JSON.toJSON, Array.from, Promise, and TypedArray poisons', async () => {
  const profileId = 'ab'.repeat(16);
  const termsHash = 'cd'.repeat(32);
  const ack = {
    termsHash,
    role: 'seller',
    disclosureVersion: 'manual-v1',
    sellerWithholdingAcknowledged: true,
    railReversibilityAcknowledged: true,
    deadlineRiskAcknowledged: true,
  };
  const expectedKey = 'seller:' + termsHash;
  const expectedId = createHash('sha256')
    .update('p2p-offramp/solana-local-manual-risk/v1:manual-v1:' + profileId + ':' + expectedKey)
    .digest('hex')
    .slice(0, 32);
  const baselineRec = riskRecord(expectedId, ack, 1_700_000_000_000);

  // Wait for node:test's async v8Reporter stream from prior tests to drain before poisoning Object.prototype.then across a libuv turn.
  await new origPromise(r => setImmediate(r));
  const c = { hits: 0, log: [] };
  const target = 'apps/web/src/solana-localnet/manual-risk.ts';
  const out = await runWithPoisonsAsync([
    [globalThis, 'crypto', { configurable: true, writable: true, value: { subtle: { digest() { c.hits++; safePush(c.log, 'call:global.crypto'); throw new origError('hijack'); } } } }],
    [Crypto.prototype, 'subtle', setterPoison(c, 'Crypto.prototype.subtle')],
    [SubtleCrypto.prototype, 'digest', methodPoison(c, 'SubtleCrypto.prototype.digest')],
    [globalThis, 'TextEncoder', methodPoison(c, 'TextEncoder')],
    [TextEncoder.prototype, 'encode', methodPoison(c, 'TextEncoder.prototype.encode')],
    [JSON, 'stringify', methodPoison(c, 'JSON.stringify')],
    [Object.prototype, 'toJSON', methodPoison(c, 'Object.prototype.toJSON')],
    [Number, 'isSafeInteger', scopedMethodPoison(c, 'Number.isSafeInteger', Number.isSafeInteger, target)],
    [Number.prototype, 'toString', methodPoison(c, 'Number.prototype.toString')],
    [String.prototype, 'padStart', methodPoison(c, 'String.prototype.padStart')],
    [Array, 'from', scopedMethodPoison(c, 'Array.from', Array.from, target)],
    [Array.prototype, 'join', scopedMethodPoison(c, 'Array.prototype.join', Array.prototype.join, target)],
    [Uint8Array.prototype, 'fill', methodPoison(c, 'Uint8Array.prototype.fill')],
    [globalThis, 'Promise', methodPoison(c, 'Promise')],
    [Promise.prototype, 'then', methodPoison(c, 'Promise.prototype.then')],
    [Promise, Symbol.species, { configurable: true, get() { c.hits++; safePush(c.log, 'get:Promise[Symbol.species]'); return origPromise; } }],
    [Object.prototype, 'then', setterPoison(c, 'Object.prototype.then')],
    [Object.prototype, 'version', setterPoison(c, 'Object.prototype.version')],
    [Object.prototype, 'acceptedAtLocalMs', setterPoison(c, 'Object.prototype.acceptedAtLocalMs')],
    [Object.prototype, 'kind', setterPoison(c, 'Object.prototype.kind')],
    [Object.prototype, 'schemaVersion', setterPoison(c, 'Object.prototype.schemaVersion')],
    [Object.prototype, 'payload', setterPoison(c, 'Object.prototype.payload')],
    [Object.prototype, 'id', setterPoison(c, 'Object.prototype.id')],
  ], () => {
    const key = riskKey(termsHash, 'seller');
    return chainStep(riskRecordId(profileId, key), id => {
      const rec = riskRecord(id, ack, 1_700_000_000_000);
      const ok1 = validRiskRecord(rec, key);
      const ok2 = validRiskRecord(rec, 'buyer:' + termsHash);
      const box = origCreate(null);
      box.key = key; box.id = id; box.rec = rec; box.ok1 = ok1; box.ok2 = ok2;
      return box;
    });
  });
  assert.equal(out.key, expectedKey);
  assert.equal(out.id, expectedId);
  assert.deepEqual(out.rec, baselineRec);
  assert.equal(out.ok1, true);
  assert.equal(out.ok2, false);
  assert.equal(c.hits, 0, `unexpected poison hits: ${c.log.join(', ')}`);
});

test('manual-risk: rejects coercion, getters, inherited fields, extra keys, and revoked Proxy', async () => {
  const termsHash = 'cd'.repeat(32);
  const ack = {
    termsHash,
    role: 'buyer',
    disclosureVersion: 'manual-v1',
    sellerWithholdingAcknowledged: true,
    railReversibilityAcknowledged: true,
    deadlineRiskAcknowledged: true,
  };
  let coerceHits = 0;
  const evil = { toString() { coerceHits++; return termsHash; } };
  assert.throws(() => riskKey(evil, 'seller'));
  assert.throws(() => riskKey(termsHash, 'admin'));
  await assert.rejects(() => riskRecordId(evil, 'seller:' + termsHash));
  await assert.rejects(() => riskRecordId('ab'.repeat(16), evil));
  assert.equal(coerceHits, 0);

  let getterHits = 0;
  const validId = 'ef'.repeat(16);
  const validRec = riskRecord(validId, ack, 12345);
  assert.equal(validRiskRecord(Object.create(validRec), 'buyer:' + termsHash), false);
  const getterRec = { ...validRec };
  Object.defineProperty(getterRec, 'payload', { enumerable: true, get() { getterHits++; return validRec.payload; } });
  assert.equal(validRiskRecord(getterRec, 'buyer:' + termsHash), false);

  const getterAck = { ...ack };
  Object.defineProperty(getterAck, 'termsHash', { enumerable: true, get() { getterHits++; return termsHash; } });
  assert.throws(() => riskRecord(validId, getterAck, 12345));
  assert.throws(() => riskRecord(validId, { ...ack, extra: true }, 12345));
  assert.throws(() => riskRecord('not-32-hex', ack, 12345));
  assert.throws(() => riskRecord(validId, ack, -1));
  assert.equal(getterHits, 0);

  const { proxy, revoke } = Proxy.revocable(validRec, {});
  revoke();
  assert.equal(validRiskRecord(proxy, 'buyer:' + termsHash), false);
});

test('manual-risk: resists Object.setPrototypeOf(crypto/subtle) hijack and cross-module Object.prototype descriptor pollution', async () => {
  const profileId = 'ab'.repeat(16);
  const termsHash = 'cd'.repeat(32);
  const key = 'seller:' + termsHash;
  const expectedId = createHash('sha256')
    .update('p2p-offramp/solana-local-manual-risk/v1:manual-v1:' + profileId + ':' + key)
    .digest('hex')
    .slice(0, 32);

  // Object.setPrototypeOf on global crypto and crypto.subtle must not hijack riskRecordId
  const realCrypto = globalThis.crypto;
  const realSubtle = realCrypto.subtle;
  const origCryptoProto = Object.getPrototypeOf(realCrypto);
  const origSubtleProto = Object.getPrototypeOf(realSubtle);
  let hijackHits = 0;
  try {
    Object.setPrototypeOf(realSubtle, { digest() { hijackHits++; throw new Error('subtle-proto-hijack'); } });
    Object.setPrototypeOf(realCrypto, { get subtle() { hijackHits++; return { digest() { hijackHits++; throw new Error('crypto-proto-hijack'); } }; } });
    const id = await riskRecordId(profileId, key);
    assert.equal(id, expectedId);
    assert.equal(hijackHits, 0);
  } finally {
    Object.setPrototypeOf(realCrypto, origCryptoProto);
    Object.setPrototypeOf(realSubtle, origSubtleProto);
  }

  // Cross-module Object.prototype.{value,get,set,writable,enumerable,configurable} descriptor pollution
  const ack = {
    termsHash,
    role: 'seller',
    disclosureVersion: 'manual-v1',
    sellerWithholdingAcknowledged: true,
    railReversibilityAcknowledged: true,
    deadlineRiskAcknowledged: true,
  };
  const baselineTerms = reviewedTermsRequest(addr('2'), sampleDomain, sampleTerms);
  const baselineTx = reviewedTransactionRequest(samplePrepared);
  const baselineSettlement = settlementView(sTrade, sProof);
  const baselineRec = riskRecord(expectedId, ack, 1_700_000_000_000);
  const c = { hits: 0, log: [] };
  const descOut = runWithPoisonsSync([
    [Object.prototype, 'value', setterPoison(c, 'Object.prototype.value')],
    [Object.prototype, 'get', setterPoison(c, 'Object.prototype.get')],
    [Object.prototype, 'set', setterPoison(c, 'Object.prototype.set')],
    [Object.prototype, 'writable', setterPoison(c, 'Object.prototype.writable')],
    [Object.prototype, 'enumerable', setterPoison(c, 'Object.prototype.enumerable')],
    [Object.prototype, 'configurable', setterPoison(c, 'Object.prototype.configurable')],
  ], () => ({
    tReq: reviewedTermsRequest(addr('2'), sampleDomain, sampleTerms),
    txReq: reviewedTransactionRequest(samplePrepared),
    sett: settlementView(sTrade, sProof, baselineSettlement),
    rec: riskRecord(expectedId, ack, 1_700_000_000_000),
    valid: validRiskRecord(baselineRec, key),
  }));
  assert.deepEqual(descOut.tReq, baselineTerms);
  assert.deepEqual(descOut.txReq, baselineTx);
  assert.deepEqual(descOut.sett, baselineSettlement);
  assert.deepEqual(descOut.rec, baselineRec);
  assert.equal(descOut.valid, true);
  assert.equal(c.hits, 0, `unexpected descriptor poison hits: ${c.log.join(', ')}`);
});
