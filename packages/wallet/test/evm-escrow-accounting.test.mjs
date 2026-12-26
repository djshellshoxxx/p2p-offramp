import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  EvmEscrowError,
  FUNCTION_SIGNATURES,
  MAX_UINT256_BASE_UNITS,
  buildErc20Allowance,
  buildErc20Approve,
  decodeUint256Return,
  planErc20Allowance,
  selectorOf,
  verifyEscrowAssetBacking,
  verifyExactDepositDelta,
} from '../src/evm-escrow.ts';

const scenario = JSON.parse(await readFile(new URL('../../domain/test/fixtures/local-evm-scenario/scenario.json', import.meta.url), 'utf8'));
const { domain, sets } = scenario;
const nativeTerms = sets.native.terms;
const erc20Terms = sets.erc20.terms;
const ESCROW = domain.verifyingContract;
const ZERO = `0x${'0'.repeat(40)}`;
const word = value => BigInt(value).toString(16).padStart(64, '0');
const addrWord = addr => `${'0'.repeat(24)}${addr.slice(2)}`;

const throwsEscrow = (fn, code, reason) =>
  assert.throws(fn, error => error instanceof EvmEscrowError && error.code === code && (reason === undefined || error.reason === reason));

test('buildErc20Allowance and decodeUint256Return encode and strictly decode 32-byte uint256 words', () => {
  assert.equal(FUNCTION_SIGNATURES.allowance, 'allowance(address,address)');
  assert.equal(selectorOf(FUNCTION_SIGNATURES.allowance), 'dd62ed3e');

  const call = buildErc20Allowance(erc20Terms.asset, erc20Terms.seller, ESCROW);
  assert.equal(call.to, erc20Terms.asset);
  assert.equal(call.value, '0');
  assert.equal(call.data, `0xdd62ed3e${addrWord(erc20Terms.seller)}${addrWord(ESCROW)}`);
  assert.equal(Object.isFrozen(call), true);

  throwsEscrow(() => buildErc20Allowance(ZERO, erc20Terms.seller, ESCROW), 'INVALID_INPUT');
  throwsEscrow(() => buildErc20Allowance(erc20Terms.asset, ZERO, ESCROW), 'INVALID_INPUT');
  throwsEscrow(() => buildErc20Allowance(erc20Terms.asset, erc20Terms.seller, ZERO), 'INVALID_INPUT');

  assert.equal(decodeUint256Return(`0x${word(0)}`), '0');
  assert.equal(decodeUint256Return(`0x${word(erc20Terms.amountBaseUnits)}`), erc20Terms.amountBaseUnits);
  assert.equal(decodeUint256Return(`0x${'ff'.repeat(32)}`), MAX_UINT256_BASE_UNITS);

  for (const bad of ['0x', '0x00', `0x${'00'.repeat(31)}`, `0x${'00'.repeat(33)}`, '0xzz', null, 123]) {
    throwsEscrow(() => decodeUint256Return(bad), 'INTEGRITY_FAILURE');
  }
});

test('planErc20Allowance covers zero, USDT-style non-zero reset, exact, and excess allowances without ever proposing MaxUint256', () => {
  const required = BigInt(erc20Terms.amountBaseUnits);

  // 1. Zero allowance -> single exact approval step
  const zeroPlan = planErc20Allowance({ terms: erc20Terms, spender: ESCROW, currentAllowanceBaseUnits: '0' });
  assert.equal(zeroPlan.status, 'zero');
  assert.equal(zeroPlan.needsApproval, true);
  assert.equal(zeroPlan.requiresResetToZero, false);
  assert.equal(zeroPlan.excessAllowanceWarning, false);
  assert.equal(zeroPlan.excessBaseUnits, '0');
  assert.equal(zeroPlan.isUnlimitedCurrentAllowance, false);
  assert.equal(zeroPlan.unlimitedApprovalProposed, false);
  assert.equal(zeroPlan.steps.length, 1);
  assert.equal(zeroPlan.steps[0].action, 'approve-exact');
  assert.equal(zeroPlan.steps[0].amountBaseUnits, erc20Terms.amountBaseUnits);
  assert.deepEqual(zeroPlan.steps[0].call, buildErc20Approve(erc20Terms.asset, ESCROW, erc20Terms.amountBaseUnits));
  assert.deepEqual(zeroPlan.revokeCall, buildErc20Approve(erc20Terms.asset, ESCROW, '0'));
  assert.equal(Object.isFrozen(zeroPlan), true);
  assert.equal(Object.isFrozen(zeroPlan.steps), true);

  // 2. Insufficient non-zero allowance -> USDT-safe reset-to-zero BEFORE exact approve by default
  const partial = (required - 1n).toString();
  const partialPlan = planErc20Allowance({ terms: erc20Terms, spender: ESCROW, currentAllowanceBaseUnits: partial });
  assert.equal(partialPlan.status, 'insufficient-nonzero');
  assert.equal(partialPlan.needsApproval, true);
  assert.equal(partialPlan.requiresResetToZero, true);
  assert.equal(partialPlan.excessAllowanceWarning, false);
  assert.equal(partialPlan.unlimitedApprovalProposed, false);
  assert.equal(partialPlan.steps.length, 2);
  assert.equal(partialPlan.steps[0].action, 'reset-to-zero');
  assert.equal(partialPlan.steps[0].amountBaseUnits, '0');
  assert.deepEqual(partialPlan.steps[0].call, buildErc20Approve(erc20Terms.asset, ESCROW, '0'));
  assert.equal(partialPlan.steps[1].action, 'approve-exact');
  assert.equal(partialPlan.steps[1].amountBaseUnits, erc20Terms.amountBaseUnits);
  assert.deepEqual(partialPlan.steps[1].call, buildErc20Approve(erc20Terms.asset, ESCROW, erc20Terms.amountBaseUnits));

  // Explicit opt-out of reset-to-zero (non-USDT standard ERC-20)
  const directPlan = planErc20Allowance({
    terms: erc20Terms, spender: ESCROW, currentAllowanceBaseUnits: partial, requireResetFromNonZero: false,
  });
  assert.equal(directPlan.status, 'insufficient-nonzero');
  assert.equal(directPlan.requiresResetToZero, false);
  assert.equal(directPlan.steps.length, 1);
  assert.equal(directPlan.steps[0].action, 'approve-exact');

  // 3. Exact allowance -> no approval step needed, no warning
  const exactPlan = planErc20Allowance({ terms: erc20Terms, spender: ESCROW, currentAllowanceBaseUnits: erc20Terms.amountBaseUnits });
  assert.equal(exactPlan.status, 'exact');
  assert.equal(exactPlan.needsApproval, false);
  assert.equal(exactPlan.requiresResetToZero, false);
  assert.equal(exactPlan.excessAllowanceWarning, false);
  assert.equal(exactPlan.excessBaseUnits, '0');
  assert.equal(exactPlan.steps.length, 0);
  assert.equal(exactPlan.optionalTightenSteps.length, 0);

  // 4. Excess allowance -> explicit warning + optional USDT-safe tighten steps
  const excessAmount = (required + 500n).toString();
  const excessPlan = planErc20Allowance({ terms: erc20Terms, spender: ESCROW, currentAllowanceBaseUnits: excessAmount });
  assert.equal(excessPlan.status, 'excess');
  assert.equal(excessPlan.needsApproval, false);
  assert.equal(excessPlan.requiresResetToZero, false);
  assert.equal(excessPlan.excessAllowanceWarning, true);
  assert.equal(excessPlan.excessBaseUnits, '500');
  assert.equal(excessPlan.isUnlimitedCurrentAllowance, false);
  assert.equal(excessPlan.steps.length, 0);
  assert.equal(excessPlan.optionalTightenSteps.length, 2);
  assert.equal(excessPlan.optionalTightenSteps[0].action, 'reset-to-zero');
  assert.equal(excessPlan.optionalTightenSteps[1].action, 'approve-exact');

  // Excess allowance with tightenExcess: true schedules reset + exact approve
  const tightened = planErc20Allowance({
    terms: erc20Terms, spender: ESCROW, currentAllowanceBaseUnits: MAX_UINT256_BASE_UNITS, tightenExcess: true,
  });
  assert.equal(tightened.status, 'excess');
  assert.equal(tightened.isUnlimitedCurrentAllowance, true);
  assert.equal(tightened.excessAllowanceWarning, true);
  assert.equal(tightened.unlimitedApprovalProposed, false);
  assert.equal(tightened.needsApproval, true);
  assert.equal(tightened.requiresResetToZero, true);
  assert.equal(tightened.steps.length, 2);
  assert.equal(tightened.steps[0].amountBaseUnits, '0');
  assert.equal(tightened.steps[1].amountBaseUnits, erc20Terms.amountBaseUnits);
  assert.notEqual(tightened.steps[1].amountBaseUnits, MAX_UINT256_BASE_UNITS);
});

test('planErc20Allowance refuses MaxUint256 principal, native terms, bad spenders, and hostile accessors', () => {
  const maxTerms = { ...erc20Terms, amountBaseUnits: MAX_UINT256_BASE_UNITS };
  throwsEscrow(
    () => planErc20Allowance({ terms: maxTerms, spender: ESCROW, currentAllowanceBaseUnits: '0' }),
    'INVALID_INPUT',
    'unlimited-approval-refused',
  );
  throwsEscrow(() => planErc20Allowance({ terms: nativeTerms, spender: ESCROW, currentAllowanceBaseUnits: '0' }), 'INVALID_INPUT');
  for (const spender of [ZERO, erc20Terms.asset, erc20Terms.seller, erc20Terms.buyer, ESCROW.toUpperCase()]) {
    throwsEscrow(() => planErc20Allowance({ terms: erc20Terms, spender, currentAllowanceBaseUnits: '0' }), 'INVALID_INPUT');
  }
  for (const allowance of ['', '01', '-1', `${(1n << 256n)}`, '1.0', 0, null]) {
    throwsEscrow(() => planErc20Allowance({ terms: erc20Terms, spender: ESCROW, currentAllowanceBaseUnits: allowance }), 'INVALID_INPUT');
  }
  throwsEscrow(() => planErc20Allowance({ terms: erc20Terms, spender: ESCROW, currentAllowanceBaseUnits: '0', extra: true }), 'INVALID_INPUT');

  let getterCalls = 0;
  const hostile = {
    terms: erc20Terms,
    spender: ESCROW,
    get currentAllowanceBaseUnits() { getterCalls++; return '0'; },
  };
  throwsEscrow(() => planErc20Allowance(hostile), 'INVALID_INPUT');
  assert.equal(getterCalls, 0);
});

test('verifyExactDepositDelta accepts exact native/ERC-20 deltas and fails closed on fee-on-transfer, rebasing, short, or event mismatches', () => {
  const okNative = verifyExactDepositDelta({
    assetKind: 'native',
    asset: ZERO,
    expectedPrincipalBaseUnits: '1000000000000000000',
    escrowBalanceBeforeBaseUnits: '2500000000000000000',
    escrowBalanceAfterBaseUnits: '3500000000000000000',
    observedFundedEventAmountBaseUnits: '1000000000000000000',
  });
  assert.equal(okNative.exact, true);
  assert.equal(okNative.actualDeltaBaseUnits, '1000000000000000000');
  assert.equal(Object.isFrozen(okNative), true);

  const okErc20 = verifyExactDepositDelta({
    assetKind: 'erc20',
    asset: erc20Terms.asset,
    expectedPrincipalBaseUnits: '100000000',
    escrowBalanceBeforeBaseUnits: '0',
    escrowBalanceAfterBaseUnits: '100000000',
  });
  assert.equal(okErc20.exact, true);
  assert.equal(okErc20.actualDeltaBaseUnits, '100000000');

  // Fee-on-transfer / short deposit (e.g. 1% fee or 1 base unit short)
  throwsEscrow(() => verifyExactDepositDelta({
    assetKind: 'erc20', asset: erc20Terms.asset, expectedPrincipalBaseUnits: '1000000',
    escrowBalanceBeforeBaseUnits: '500', escrowBalanceAfterBaseUnits: '990500',
  }), 'INTEGRITY_FAILURE', 'short-deposit-or-fee-on-transfer');

  throwsEscrow(() => verifyExactDepositDelta({
    assetKind: 'erc20', asset: erc20Terms.asset, expectedPrincipalBaseUnits: '1000000',
    escrowBalanceBeforeBaseUnits: '0', escrowBalanceAfterBaseUnits: '999999',
  }), 'INTEGRITY_FAILURE', 'short-deposit-or-fee-on-transfer');

  // Zero deposit (no balance increase)
  throwsEscrow(() => verifyExactDepositDelta({
    assetKind: 'erc20', asset: erc20Terms.asset, expectedPrincipalBaseUnits: '1000000',
    escrowBalanceBeforeBaseUnits: '500', escrowBalanceAfterBaseUnits: '500',
  }), 'INTEGRITY_FAILURE', 'zero-deposit');

  // Negative balance delta (rebasing contraction)
  throwsEscrow(() => verifyExactDepositDelta({
    assetKind: 'erc20', asset: erc20Terms.asset, expectedPrincipalBaseUnits: '1000000',
    escrowBalanceBeforeBaseUnits: '5000', escrowBalanceAfterBaseUnits: '4999',
  }), 'INTEGRITY_FAILURE', 'negative-balance-delta');

  // Positive rebase / excess deposit mismatch
  throwsEscrow(() => verifyExactDepositDelta({
    assetKind: 'erc20', asset: erc20Terms.asset, expectedPrincipalBaseUnits: '1000000',
    escrowBalanceBeforeBaseUnits: '0', escrowBalanceAfterBaseUnits: '1000001',
  }), 'INTEGRITY_FAILURE', 'excess-deposit-or-rebasing');

  // Funded event contradicts exact balance delta
  throwsEscrow(() => verifyExactDepositDelta({
    assetKind: 'erc20', asset: erc20Terms.asset, expectedPrincipalBaseUnits: '1000000',
    escrowBalanceBeforeBaseUnits: '0', escrowBalanceAfterBaseUnits: '1000000',
    observedFundedEventAmountBaseUnits: '999999',
  }), 'INTEGRITY_FAILURE', 'funded-event-amount-mismatch');

  // Malformed inputs fail with INVALID_INPUT
  throwsEscrow(() => verifyExactDepositDelta({
    assetKind: 'native', asset: erc20Terms.asset, expectedPrincipalBaseUnits: '1',
    escrowBalanceBeforeBaseUnits: '0', escrowBalanceAfterBaseUnits: '1',
  }), 'INVALID_INPUT');
  throwsEscrow(() => verifyExactDepositDelta({
    assetKind: 'erc20', asset: ZERO, expectedPrincipalBaseUnits: '1',
    escrowBalanceBeforeBaseUnits: '0', escrowBalanceAfterBaseUnits: '1',
  }), 'INVALID_INPUT');
  throwsEscrow(() => verifyExactDepositDelta({
    assetKind: 'erc20', asset: erc20Terms.asset, expectedPrincipalBaseUnits: '0',
    escrowBalanceBeforeBaseUnits: '0', escrowBalanceAfterBaseUnits: '0',
  }), 'INVALID_INPUT');
});

test('verifyEscrowAssetBacking detects rebasing shortfall and separates unowned forced surplus', () => {
  const exact = verifyEscrowAssetBacking({
    assetKind: 'erc20', asset: erc20Terms.asset,
    escrowBalanceBaseUnits: '1500', totalFundedPrincipalBaseUnits: '1000', totalPendingWithdrawalsBaseUnits: '500',
  });
  assert.equal(exact.solvent, true);
  assert.equal(exact.totalLiabilitiesBaseUnits, '1500');
  assert.equal(exact.unownedSurplusBaseUnits, '0');
  assert.equal(exact.hasUnownedSurplus, false);

  const surplus = verifyEscrowAssetBacking({
    assetKind: 'native', asset: ZERO,
    escrowBalanceBaseUnits: '1600', totalFundedPrincipalBaseUnits: '1000', totalPendingWithdrawalsBaseUnits: '500',
  });
  assert.equal(surplus.solvent, true);
  assert.equal(surplus.unownedSurplusBaseUnits, '100');
  assert.equal(surplus.hasUnownedSurplus, true);

  // Shortfall by 1 base unit (e.g. rebasing token shrunk escrow balance)
  throwsEscrow(() => verifyEscrowAssetBacking({
    assetKind: 'erc20', asset: erc20Terms.asset,
    escrowBalanceBaseUnits: '1499', totalFundedPrincipalBaseUnits: '1000', totalPendingWithdrawalsBaseUnits: '500',
  }), 'INTEGRITY_FAILURE', 'undercollateralized-or-rebasing');

  // Liabilities exceeding uint256 max cannot wrap around and pass
  throwsEscrow(() => verifyEscrowAssetBacking({
    assetKind: 'erc20', asset: erc20Terms.asset,
    escrowBalanceBaseUnits: MAX_UINT256_BASE_UNITS,
    totalFundedPrincipalBaseUnits: MAX_UINT256_BASE_UNITS,
    totalPendingWithdrawalsBaseUnits: '1',
  }), 'INTEGRITY_FAILURE', 'undercollateralized-or-rebasing');
});
