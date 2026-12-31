import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { evaluatePaymentPreflightFixture } from '../src/payment-preflight.ts';

function withPatches(patches, fn) {
  const saved = [];
  for (let i = 0; i < patches.length; i++) {
    const entry = patches[i];
    const t = entry[0], k = entry[1], d = entry[2];
    saved[i] = [t, k, Object.getOwnPropertyDescriptor(t, k)];
    Object.defineProperty(t, k, d);
  }
  try {
    return fn();
  } finally {
    for (let i = saved.length - 1; i >= 0; i--) {
      const entry = saved[i];
      const t = entry[0], k = entry[1], orig = entry[2];
      if (orig) Object.defineProperty(t, k, orig);
      else delete t[k];
    }
  }
}

const vectors = JSON.parse(await readFile(new URL('../../wallet/test/fixtures/g16-evm-independent.json', import.meta.url), 'utf8'));
const native = vectors.vectors.find(v => v.id === 'native');
const binding = { chain: 'evm', networkId: native.terms.networkId, deploymentId: native.terms.deploymentId, tradeId: 'fixture-trade-01' };
const hash = '0x' + 'ab'.repeat(32);

function makeFixture() {
  const expected = {
    binding: { ...binding },
    chainId: native.domain.chainId,
    verifyingContract: native.domain.verifyingContract,
    termsHash: native.termsHash,
    seller: native.terms.seller,
    buyer: native.terms.buyer,
    asset: native.terms.asset,
    amountBaseUnits: native.terms.amountBaseUnits,
    expiry: native.terms.escrowExpirySeconds,
  };
  return {
    expected,
    observation: {
      binding: { ...binding },
      chainId: expected.chainId,
      verifyingContract: expected.verifyingContract,
      anchor: { hash, height: '123' },
      chainTime: { anchorHash: hash, anchorHeight: '123', seconds: (BigInt(expected.expiry) - 901n).toString() },
      finality: 'finalized',
      chainHealth: 'fresh',
      state: 'funded',
      trade: {
        termsHash: expected.termsHash,
        seller: expected.seller,
        buyer: expected.buyer,
        asset: expected.asset,
        amountBaseUnits: expected.amountBaseUnits,
        expiry: expected.expiry,
      },
    },
    timing: { readStartedMonotonicMs: 1000, nowMonotonicMs: 1000, readGeneration: 0, currentGeneration: 0 },
  };
}

test('payment-preflight.ts defeats Array.some mismatch bypass, -0 timing clocks, and RegExp/Array/BigInt/String tampering', () => {
  // 1. -0 in timing fields MUST be refused as INVALID_INPUT
  for (const key of ['readStartedMonotonicMs', 'nowMonotonicMs', 'readGeneration', 'currentGeneration']) {
    const f = makeFixture();
    f.timing[key] = -0;
    const res = evaluatePaymentPreflightFixture(f);
    assert.equal(res.ok, false, `expected -0 ${key} failure`);
    assert.equal(res.error.code, 'INVALID_INPUT');
  }

  // 2. Array.prototype.some = () => false MUST NOT allow a mismatched trade to get allow-guidance
  const mismatchedSeller = makeFixture();
  mismatchedSeller.observation.trade.seller = native.terms.buyer;
  const badHexFixture = makeFixture();
  badHexFixture.expected.termsHash = 'G'.repeat(64);
  const badUnsignedFixture = makeFixture();
  badUnsignedFixture.expected.amountBaseUnits = '01';
  const badFinalityFixture = makeFixture();
  badFinalityFixture.observation.finality = 'forged';
  const validFixture = makeFixture();

  let mismatchRes = null;
  let badHexRes = null;
  let badUnsignedRes = null;
  let badFinalityRes = null;
  let validRes = null;
  withPatches([
    [Array.prototype, 'some', { value: () => false, configurable: true, writable: true }],
    [Array.prototype, 'includes', { value: () => true, configurable: true, writable: true }],
    [RegExp.prototype, 'test', { value: () => true, configurable: true, writable: true }],
    [BigInt.prototype, 'toString', { value: () => '999999', configurable: true, writable: true }],
    [String.prototype, 'toLowerCase', { value: () => '0x' + '11'.repeat(20), configurable: true, writable: true }],
    [Object, 'freeze', { value: v => v, configurable: true, writable: true }],
  ], () => {
    mismatchRes = evaluatePaymentPreflightFixture(mismatchedSeller);
    badHexRes = evaluatePaymentPreflightFixture(badHexFixture);
    badUnsignedRes = evaluatePaymentPreflightFixture(badUnsignedFixture);
    badFinalityRes = evaluatePaymentPreflightFixture(badFinalityFixture);
    validRes = evaluatePaymentPreflightFixture(validFixture);
  });

  assert.equal(mismatchRes.ok, true);
  assert.equal(mismatchRes.value.decision, 'block');
  assert.equal(mismatchRes.value.reason, 'mismatch');

  assert.equal(badHexRes.ok, false);
  assert.equal(badHexRes.error.code, 'INVALID_INPUT');

  assert.equal(badUnsignedRes.ok, false);
  assert.equal(badUnsignedRes.error.code, 'INVALID_INPUT');

  assert.equal(badFinalityRes.ok, false);
  assert.equal(badFinalityRes.error.code, 'INVALID_INPUT');

  assert.equal(validRes.ok, true);
  assert.equal(validRes.value.decision, 'allow-guidance');
  assert.equal(validRes.value.remainingSeconds, '901');
  assert.equal(Object.isFrozen(validRes.value), true);
});

test('payment-preflight.ts defeats Object.prototype.value accessor smuggling, non-enumerable fields, and Array iterator tampering', () => {
  // 1. Accessor smuggling via Object.prototype.value MUST be rejected without invoking getter
  let getterHits = 0;
  const smuggled = makeFixture();
  Object.defineProperty(smuggled.observation.trade, 'seller', {
    enumerable: true,
    configurable: true,
    get() { getterHits++; return '0x' + 'ff'.repeat(20); },
  });
  let smuggledRes = null;
  withPatches([
    [Object.prototype, 'value', { value: native.terms.seller, configurable: true, writable: true }],
  ], () => {
    smuggledRes = evaluatePaymentPreflightFixture(smuggled);
  });
  assert.equal(smuggledRes.ok, false);
  assert.equal(smuggledRes.error.code, 'INVALID_INPUT');
  assert.equal(getterHits, 0);

  // 2. Non-enumerable expected field MUST be rejected
  const nonEnum = makeFixture();
  Object.defineProperty(nonEnum.expected, 'seller', {
    value: native.terms.seller,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  const nonEnumRes = evaluatePaymentPreflightFixture(nonEnum);
  assert.equal(nonEnumRes.ok, false);
  assert.equal(nonEnumRes.error.code, 'INVALID_INPUT');

  // 3. Array.prototype[Symbol.iterator] tampering MUST NOT break valid preflight evaluation
  let iterRes = null;
  withPatches([
    [Array.prototype, Symbol.iterator, { value() { throw new Error('tampered iterator'); }, configurable: true, writable: true }],
  ], () => {
    iterRes = evaluatePaymentPreflightFixture(makeFixture());
  });
  assert.equal(iterRes.ok, true);
  assert.equal(iterRes.value.decision, 'allow-guidance');
});

