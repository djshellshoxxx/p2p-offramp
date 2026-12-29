import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WITHDRAW_FUNCTION_SELECTOR,
  expectedWithdrawCalldata,
  reconcileDeferredPayout,
  verifyUnsignedWithdrawalPlan,
} from '../src/deferred-payout.ts';
import { buildWithdraw } from '../../wallet/src/evm-escrow.ts';

const ESCROW = `0x${'ee'.repeat(20)}`;
const BUYER = `0x${'bb'.repeat(20)}`;
const SELLER = `0x${'aa'.repeat(20)}`;
const THIRD_PARTY = `0x${'cc'.repeat(20)}`;
const TOKEN = `0x${'77'.repeat(20)}`;
const OTHER_TOKEN = `0x${'88'.repeat(20)}`;
const ZERO = `0x${'00'.repeat(20)}`;
const TRADE_ID = '11'.repeat(32);
const SETTLEMENT_TX = `0x${'22'.repeat(32)}`;
const WITHDRAW_TX = `0x${'33'.repeat(32)}`;

const binding = { chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-local-v1', tradeId: TRADE_ID };

const deferredEvent = {
  tradeId: TRADE_ID,
  disposition: 'released',
  recipient: BUYER,
  asset: ZERO,
  principal: '1000000000000000000',
  settlementBlock: '100',
  settlementTxHash: SETTLEMENT_TX,
  settlementLogIndex: 4,
};

const ok = res => {
  assert.equal(res.ok, true, JSON.stringify(res));
  return res.value;
};
const err = (res, code) => {
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.error.code, code);
};

test('aggregate creditOf drop alone (even to 0) NEVER establishes withdrawal of an individual trade without verified Withdrawn receipt', () => {
  // Credit dropped from 1 ETH to 0 with NO Withdrawn receipt
  const droppedToZero = ok(reconcileDeferredPayout({
    binding,
    escrowAddress: ESCROW,
    deferredEvent,
    aggregateCredit: {
      recipient: BUYER,
      asset: ZERO,
      creditOf: '0',
      priorCreditOf: '1000000000000000000',
      observedBlock: '105',
      finality: 'finalized',
    },
    withdrawalReceipt: null,
  }));
  assert.equal(droppedToZero.status, 'credit-change-unproven');
  assert.equal(droppedToZero.reason, 'aggregate-credit-dropped-without-withdrawn-receipt');
  assert.equal(droppedToZero.canClaimIndividualTradeWithdrawn, false);
  assert.equal(droppedToZero.creditDeltaAloneInsufficient, true);
  assert.equal(droppedToZero.retainEvidenceGuard, true);
  assert.equal(droppedToZero.aggregateCredit.aggregateCreditDropped, true);
  assert.equal(droppedToZero.withdrawalEvidence.receiptVerified, false);
  assert.equal(droppedToZero.economicPreparationAllowed, false);

  // Aggregate credit dropped from 3 ETH to 1.5 ETH (still >= 1 ETH principal) without receipt -> still deferred-pending!
  const partialAggregateDrop = ok(reconcileDeferredPayout({
    binding,
    escrowAddress: ESCROW,
    deferredEvent,
    aggregateCredit: {
      recipient: BUYER,
      asset: ZERO,
      creditOf: '1500000000000000000',
      priorCreditOf: '3000000000000000000',
      observedBlock: '105',
      finality: 'finalized',
    },
    withdrawalReceipt: null,
  }));
  assert.equal(partialAggregateDrop.status, 'deferred-pending');
  assert.equal(partialAggregateDrop.canClaimIndividualTradeWithdrawn, false);
  assert.equal(partialAggregateDrop.aggregateCredit.aggregateIncludesOtherTrades, true);
  assert.equal(partialAggregateDrop.aggregateCredit.aggregateCreditDropped, true);
  assert.equal(partialAggregateDrop.withdrawalRequired, true);
  assert.equal(partialAggregateDrop.retainEvidenceGuard, true);

  // Aggregate credit dropped below principal (e.g. 0.5 ETH < 1 ETH) without receipt -> credit-change-unproven!
  const partialShort = ok(reconcileDeferredPayout({
    binding,
    escrowAddress: ESCROW,
    deferredEvent,
    aggregateCredit: {
      recipient: BUYER,
      asset: ZERO,
      creditOf: '500000000000000000',
      priorCreditOf: '1000000000000000000',
      observedBlock: '105',
      finality: 'finalized',
    },
    withdrawalReceipt: null,
  }));
  assert.equal(partialShort.status, 'credit-change-unproven');
  assert.equal(partialShort.canClaimIndividualTradeWithdrawn, false);
  assert.equal(partialShort.retainEvidenceGuard, true);
});

test('reconcileDeferredPayout strictly separates trade settlement event, caller execution gas fee, and aggregate creditOf', () => {
  // Multi-trade aggregate drain by a third-party caller paying execution gas
  const finalized = ok(reconcileDeferredPayout({
    binding,
    escrowAddress: ESCROW,
    deferredEvent,
    aggregateCredit: {
      recipient: BUYER,
      asset: ZERO,
      creditOf: '0',
      priorCreditOf: '2500000000000000000',
      observedBlock: '112',
      finality: 'finalized',
    },
    withdrawalReceipt: {
      recipient: BUYER,
      caller: THIRD_PARTY,
      asset: ZERO,
      withdrawnAmount: '2500000000000000000',
      withdrawalBlock: '112',
      withdrawalTxHash: WITHDRAW_TX,
      withdrawalLogIndex: 0,
      executionGasFeeWei: '420000000000000',
      finality: 'finalized',
    },
  }));
  assert.equal(finalized.status, 'withdrawn-finalized');
  assert.equal(finalized.canClaimIndividualTradeWithdrawn, true);
  assert.equal(finalized.retainEvidenceGuard, false);
  assert.equal(finalized.withdrawalRequired, false);

  // Original trade settlement event kept separate
  assert.deepEqual(finalized.tradeSettlement, {
    tradeId: TRADE_ID,
    disposition: 'released',
    recipient: BUYER,
    asset: ZERO,
    principal: '1000000000000000000',
    settlementBlock: '100',
    settlementTxHash: SETTLEMENT_TX,
  });

  // Execution gas fee paid by third-party caller strictly separated from principal
  assert.deepEqual(finalized.callerExecutionFee, {
    caller: THIRD_PARTY,
    executionGasFeeWei: '420000000000000',
    callerIsThirdParty: true,
    separateFromPrincipal: true,
  });

  // Aggregate withdrawal separated into trade principal vs other trades portion
  assert.equal(finalized.withdrawalEvidence.receiptVerified, true);
  assert.equal(finalized.withdrawalEvidence.withdrawnAmount, '2500000000000000000');
  assert.equal(finalized.withdrawalEvidence.aggregateDrain, true);
  assert.equal(finalized.withdrawalEvidence.otherTradesPortionBaseUnits, '1500000000000000000');

  // Unfinalized receipt stays provisional and preserves evidence retention guard
  const provisional = ok(reconcileDeferredPayout({
    binding,
    escrowAddress: ESCROW,
    deferredEvent,
    aggregateCredit: { recipient: BUYER, asset: ZERO, creditOf: '0', observedBlock: '112', finality: 'confirmed' },
    withdrawalReceipt: {
      recipient: BUYER, caller: BUYER, asset: ZERO, withdrawnAmount: '1000000000000000000',
      withdrawalBlock: '112', withdrawalTxHash: WITHDRAW_TX, executionGasFeeWei: '210000000000000', finality: 'confirmed',
    },
  }));
  assert.equal(provisional.status, 'withdrawn-provisional');
  assert.equal(provisional.canClaimIndividualTradeWithdrawn, false);
  assert.equal(provisional.retainEvidenceGuard, true);
  assert.equal(provisional.callerExecutionFee.callerIsThirdParty, false);
});

test('reconcileDeferredPayout distinguishes direct push settlement from unrelated aggregate creditOf', () => {
  const pushed = ok(reconcileDeferredPayout({
    binding,
    escrowAddress: ESCROW,
    deferredEvent: null,
    pushSettled: true,
    aggregateCredit: { recipient: BUYER, asset: TOKEN, creditOf: '500000', observedBlock: '100', finality: 'finalized' },
    withdrawalReceipt: null,
  }));
  assert.equal(pushed.status, 'push-settled');
  assert.equal(pushed.reason, 'direct-push-completed');
  assert.equal(pushed.tradeSettlement, null);
  assert.equal(pushed.aggregateCredit.aggregateIncludesOtherTrades, true);
  assert.equal(pushed.canClaimIndividualTradeWithdrawn, false);
  assert.equal(pushed.withdrawalRequired, false);
  assert.equal(pushed.retainEvidenceGuard, false);

  // Contradiction: pushSettled: true AND deferredEvent present -> INTEGRITY_FAILURE
  err(reconcileDeferredPayout({
    binding, escrowAddress: ESCROW, deferredEvent, pushSettled: true,
    aggregateCredit: { recipient: BUYER, asset: ZERO, creditOf: '0', observedBlock: '100', finality: 'finalized' },
    withdrawalReceipt: null,
  }), 'INTEGRITY_FAILURE');
});

test('reconcileDeferredPayout enforces causal ordering and rejects forged/contradictory receipts', () => {
  // Withdrawn receipt predates settlement block
  const earlierBlock = ok(reconcileDeferredPayout({
    binding,
    escrowAddress: ESCROW,
    deferredEvent,
    aggregateCredit: { recipient: BUYER, asset: ZERO, creditOf: '1000000000000000000', observedBlock: '101', finality: 'finalized' },
    withdrawalReceipt: {
      recipient: BUYER, caller: BUYER, asset: ZERO, withdrawnAmount: '1000000000000000000',
      withdrawalBlock: '99', withdrawalTxHash: WITHDRAW_TX, executionGasFeeWei: '1000', finality: 'finalized',
    },
  }));
  assert.equal(earlierBlock.status, 'credit-change-unproven');
  assert.equal(earlierBlock.reason, 'withdrawn-receipt-predates-settlement');
  assert.equal(earlierBlock.canClaimIndividualTradeWithdrawn, false);
  assert.equal(earlierBlock.withdrawalRequired, true);

  // Same block without log indices -> ambiguous ordering, cannot claim withdrawn
  const ambiguousSameBlock = ok(reconcileDeferredPayout({
    binding,
    escrowAddress: ESCROW,
    deferredEvent: { ...deferredEvent, settlementLogIndex: undefined },
    aggregateCredit: { recipient: BUYER, asset: ZERO, creditOf: '0', observedBlock: '100', finality: 'finalized' },
    withdrawalReceipt: {
      recipient: BUYER, caller: BUYER, asset: ZERO, withdrawnAmount: '1000000000000000000',
      withdrawalBlock: '100', withdrawalTxHash: WITHDRAW_TX, executionGasFeeWei: '1000', finality: 'finalized',
    },
  }));
  assert.equal(ambiguousSameBlock.status, 'credit-change-unproven');
  assert.equal(ambiguousSameBlock.reason, 'same-block-order-ambiguous');
  assert.equal(ambiguousSameBlock.canClaimIndividualTradeWithdrawn, false);

  // Same block with withdrawalLogIndex <= settlementLogIndex -> predates settlement
  const earlierSameBlock = ok(reconcileDeferredPayout({
    binding,
    escrowAddress: ESCROW,
    deferredEvent,
    aggregateCredit: { recipient: BUYER, asset: ZERO, creditOf: '1000000000000000000', observedBlock: '100', finality: 'finalized' },
    withdrawalReceipt: {
      recipient: BUYER, caller: BUYER, asset: ZERO, withdrawnAmount: '1000000000000000000',
      withdrawalBlock: '100', withdrawalTxHash: WITHDRAW_TX, withdrawalLogIndex: 4, executionGasFeeWei: '1000', finality: 'finalized',
    },
  }));
  assert.equal(earlierSameBlock.reason, 'withdrawn-receipt-predates-settlement');
  assert.equal(earlierSameBlock.canClaimIndividualTradeWithdrawn, false);

  // Same block with withdrawalLogIndex > settlementLogIndex -> proven!
  const laterSameBlock = ok(reconcileDeferredPayout({
    binding,
    escrowAddress: ESCROW,
    deferredEvent,
    aggregateCredit: { recipient: BUYER, asset: ZERO, creditOf: '0', observedBlock: '100', finality: 'finalized' },
    withdrawalReceipt: {
      recipient: BUYER, caller: BUYER, asset: ZERO, withdrawnAmount: '1000000000000000000',
      withdrawalBlock: '100', withdrawalTxHash: WITHDRAW_TX, withdrawalLogIndex: 5, executionGasFeeWei: '1000', finality: 'finalized',
    },
  }));
  assert.equal(laterSameBlock.status, 'withdrawn-finalized');
  assert.equal(laterSameBlock.canClaimIndividualTradeWithdrawn, true);

  // Subsequent Withdrawn amount smaller than principal is impossible in BasicEscrow -> INTEGRITY_FAILURE
  err(reconcileDeferredPayout({
    binding,
    escrowAddress: ESCROW,
    deferredEvent,
    aggregateCredit: { recipient: BUYER, asset: ZERO, creditOf: '0', observedBlock: '105', finality: 'finalized' },
    withdrawalReceipt: {
      recipient: BUYER, caller: BUYER, asset: ZERO, withdrawnAmount: '999999999999999999',
      withdrawalBlock: '105', withdrawalTxHash: WITHDRAW_TX, executionGasFeeWei: '1000', finality: 'finalized',
    },
  }), 'INTEGRITY_FAILURE');

  // Wrong recipient or asset -> INTEGRITY_FAILURE
  err(reconcileDeferredPayout({
    binding,
    escrowAddress: ESCROW,
    deferredEvent,
    aggregateCredit: { recipient: BUYER, asset: ZERO, creditOf: '0', observedBlock: '105', finality: 'finalized' },
    withdrawalReceipt: {
      recipient: SELLER, caller: SELLER, asset: ZERO, withdrawnAmount: '1000000000000000000',
      withdrawalBlock: '105', withdrawalTxHash: WITHDRAW_TX, executionGasFeeWei: '1000', finality: 'finalized',
    },
  }), 'INTEGRITY_FAILURE');
});

test('verifyUnsignedWithdrawalPlan locks calldata and recipient to original trade and separates third-party gas fee from principal', () => {
  // Cross-check pure domain calldata encoder against wallet ABI encoder for both native and ERC-20
  assert.equal(WITHDRAW_FUNCTION_SELECTOR, 'f940e385');
  assert.equal(expectedWithdrawCalldata(BUYER, ZERO), buildWithdraw(ESCROW, BUYER, ZERO).data);
  assert.equal(expectedWithdrawCalldata(SELLER, TOKEN), buildWithdraw(ESCROW, SELLER, TOKEN).data);

  const erc20Deferred = {
    tradeId: TRADE_ID,
    disposition: 'refunded',
    recipient: SELLER,
    asset: TOKEN,
    principal: '5000000',
    settlementBlock: '200',
    settlementTxHash: SETTLEMENT_TX,
  };
  const data = expectedWithdrawCalldata(SELLER, TOKEN);
  const verified = ok(verifyUnsignedWithdrawalPlan({
    binding,
    expectedChainId: '31337',
    expectedEscrowAddress: ESCROW,
    deferredEvent: erc20Deferred,
    aggregateCredit: { recipient: SELLER, asset: TOKEN, creditOf: '8500000', observedBlock: '205', finality: 'finalized' },
    plan: {
      chainId: '31337',
      from: THIRD_PARTY,
      to: ESCROW,
      data,
      value: '0',
      recipient: SELLER,
      asset: TOKEN,
      estimatedGasFeeWei: '150000000000000',
    },
  }));

  assert.equal(verified.callerAddress, THIRD_PARTY);
  assert.equal(verified.callerIsThirdParty, true);
  assert.equal(verified.recipient, SELLER);
  assert.equal(verified.asset, TOKEN);
  assert.equal(verified.tradePrincipalBaseUnits, '5000000');
  assert.equal(verified.totalAggregateCreditBaseUnits, '8500000');
  assert.equal(verified.otherTradesPortionBaseUnits, '3500000');
  assert.equal(verified.willDrainAggregateCredit, true);
  assert.equal(verified.estimatedGasFeeWei, '150000000000000');
  assert.equal(verified.gasFeeSeparateFromPrincipal, true);
  assert.equal(verified.destinationLockedToOriginalRecipient, true);
  assert.equal(verified.callerCanRedirectDestination, false);
  assert.equal(verified.authorizesSubmission, false);
  assert.equal(verified.economicPreparationAllowed, false);

  // Attempt to redirect recipient in plan.recipient -> UNAUTHORIZED
  err(verifyUnsignedWithdrawalPlan({
    binding, expectedChainId: '31337', expectedEscrowAddress: ESCROW, deferredEvent: erc20Deferred,
    aggregateCredit: { recipient: SELLER, asset: TOKEN, creditOf: '5000000', observedBlock: '205', finality: 'finalized' },
    plan: { chainId: '31337', from: THIRD_PARTY, to: ESCROW, data, value: '0', recipient: THIRD_PARTY, asset: TOKEN },
  }), 'UNAUTHORIZED');

  // Attempt to tamper calldata recipient while keeping plan.recipient honest -> INTEGRITY_FAILURE
  err(verifyUnsignedWithdrawalPlan({
    binding, expectedChainId: '31337', expectedEscrowAddress: ESCROW, deferredEvent: erc20Deferred,
    aggregateCredit: { recipient: SELLER, asset: TOKEN, creditOf: '5000000', observedBlock: '205', finality: 'finalized' },
    plan: {
      chainId: '31337', from: THIRD_PARTY, to: ESCROW,
      data: expectedWithdrawCalldata(THIRD_PARTY, TOKEN), value: '0', recipient: SELLER, asset: TOKEN,
    },
  }), 'INTEGRITY_FAILURE');

  // Attempt to swap asset in calldata -> INTEGRITY_FAILURE
  err(verifyUnsignedWithdrawalPlan({
    binding, expectedChainId: '31337', expectedEscrowAddress: ESCROW, deferredEvent: erc20Deferred,
    aggregateCredit: { recipient: SELLER, asset: TOKEN, creditOf: '5000000', observedBlock: '205', finality: 'finalized' },
    plan: {
      chainId: '31337', from: THIRD_PARTY, to: ESCROW,
      data: expectedWithdrawCalldata(SELLER, OTHER_TOKEN), value: '0', recipient: SELLER, asset: TOKEN,
    },
  }), 'INTEGRITY_FAILURE');

  // Wrong chain, wrong escrow target, non-zero value, zero credit, hostile getters
  err(verifyUnsignedWithdrawalPlan({
    binding, expectedChainId: '1', expectedEscrowAddress: ESCROW, deferredEvent: erc20Deferred,
    aggregateCredit: { recipient: SELLER, asset: TOKEN, creditOf: '5000000', observedBlock: '205', finality: 'finalized' },
    plan: { chainId: '31337', from: THIRD_PARTY, to: ESCROW, data, value: '0', recipient: SELLER, asset: TOKEN },
  }), 'WRONG_CHAIN');

  err(verifyUnsignedWithdrawalPlan({
    binding, expectedChainId: '31337', expectedEscrowAddress: ESCROW, deferredEvent: erc20Deferred,
    aggregateCredit: { recipient: SELLER, asset: TOKEN, creditOf: '5000000', observedBlock: '205', finality: 'finalized' },
    plan: { chainId: '31337', from: THIRD_PARTY, to: ESCROW, data, value: '1', recipient: SELLER, asset: TOKEN },
  }), 'INTEGRITY_FAILURE');

  err(verifyUnsignedWithdrawalPlan({
    binding, expectedChainId: '31337', expectedEscrowAddress: ESCROW, deferredEvent: erc20Deferred,
    aggregateCredit: { recipient: SELLER, asset: TOKEN, creditOf: '0', observedBlock: '205', finality: 'finalized' },
    plan: { chainId: '31337', from: THIRD_PARTY, to: ESCROW, data, value: '0', recipient: SELLER, asset: TOKEN },
  }), 'CONFLICT');

  let getterRan = 0;
  const hostilePlan = { chainId: '31337', from: THIRD_PARTY, to: ESCROW, data, value: '0', recipient: SELLER, get asset() { getterRan++; return TOKEN; } };
  err(verifyUnsignedWithdrawalPlan({
    binding, expectedChainId: '31337', expectedEscrowAddress: ESCROW, deferredEvent: erc20Deferred,
    aggregateCredit: { recipient: SELLER, asset: TOKEN, creditOf: '5000000', observedBlock: '205', finality: 'finalized' },
    plan: hostilePlan,
  }), 'INVALID_INPUT');
  assert.equal(getterRan, 0);
});
