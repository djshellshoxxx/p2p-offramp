import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { evmFinalityPolicy } from '../src/tx-lifecycle.ts';
import {
  analyzeReconciliation,
  arbitrateConcurrentMarkSending,
  evaluatePostReloadReconciliation,
  resolveCrossTabCasConflict,
} from '../src/reorg-reconciliation.ts';

const h = label => `0x${createHash('sha256').update(String(label)).digest('hex')}`;
const intentId = fill => Buffer.alloc(32, fill).toString('base64url');

const CHAIN_ID = '31337';
const ACCOUNT = `0x${'a1'.repeat(20)}`;
const OTHER = `0x${'b2'.repeat(20)}`;
const ESCROW = `0x${'ee'.repeat(20)}`;
const PROFILE_A = 'aa'.repeat(16);
const PROFILE_B = 'bb'.repeat(16);
const FUND_DATA = '0xf00d1234';
const RELEASE_DATA = '0x11223344';

const BINDING = Object.freeze({
  chain: 'evm',
  networkId: 'local-evm',
  deploymentId: 'escrow-local-v1',
  tradeId: 'ab'.repeat(32),
});

const POLICY = evmFinalityPolicy({ chain: 'evm', finality: { kind: 'evm-finalized-tag' } }, 2, 5);

function makePreparedRequest(overrides = {}) {
  return JSON.stringify({
    v: 1,
    chainId: CHAIN_ID,
    from: ACCOUNT,
    to: ESCROW,
    data: FUND_DATA,
    value: '1000',
    nonce: '4',
    preparedAtBlock: '10',
    ...overrides,
  });
}

function makeIntent(overrides = {}, reqOverrides = {}) {
  const req = makePreparedRequest(reqOverrides);
  const parsedReq = JSON.parse(req);
  return {
    version: 2,
    intentId: intentId(1),
    binding: BINDING,
    account: parsedReq.from,
    action: 'fund',
    state: 'pending',
    walletGeneration: 1,
    expectedEscrowState: 'absent',
    preparedRequest: req,
    submission: { chain: 'evm', hash: h('orig-tx'), nonce: parsedReq.nonce },
    replacementOf: null,
    createdAt: 1000,
    updatedAt: 1200,
    sendMarkedAt: 1100,
    originProfileId: PROFILE_A,
    ...overrides,
  };
}

const bHash = (n, fork = 'main') => h(`block-${n}-${fork}`);

function makeObs(overrides = {}) {
  return {
    observationId: 'obs-1',
    observedAt: 2000,
    chainId: CHAIN_ID,
    latestHead: { number: '15', hash: bHash(15) },
    finalizedHead: { number: '13', hash: bHash(13) },
    canonicalBlockHashes: { 12: bHash(12), 13: bHash(13), 15: bHash(15) },
    accountLatestNonce: '4',
    accountPendingNonce: '4',
    transaction: null,
    receipt: null,
    nonceOccupant: null,
    escrowObservation: {
      binding: BINDING,
      generation: 0,
      requestSequence: 1,
      anchor: { height: '15', hash: bHash(15) },
      state: 'absent',
      finality: 'pending',
      observedAt: 2000,
    },
    finalizedEscrowState: 'absent',
    ...overrides,
  };
}

test('detects contradictory RPC observations: same-height block hash conflict, receipt-tx mismatch, pool-vs-finalized nonce conflict', () => {
  const intent = makeIntent();

  // 1. Multi-RPC disagreement on block hash at the same height.
  const multiRpc = analyzeReconciliation({
    intent,
    policy: POLICY,
    mode: 'multi-rpc',
    observations: [
      makeObs({ observationId: 'rpc-a', latestHead: { number: '15', hash: bHash(15, 'a') }, canonicalBlockHashes: { 13: bHash(13), 15: bHash(15, 'a') }, escrowObservation: null }),
      makeObs({ observationId: 'rpc-b', latestHead: { number: '15', hash: bHash(15, 'b') }, canonicalBlockHashes: { 13: bHash(13), 15: bHash(15, 'b') }, escrowObservation: null }),
    ],
  });
  assert.equal(multiRpc.ok, true, JSON.stringify(multiRpc));
  assert.equal(multiRpc.value.classification, 'rpc-contradiction');
  assert.equal(multiRpc.value.hasRpcContradiction, true);
  assert.equal(multiRpc.value.mayAutoResubmit, false);
  assert.equal(multiRpc.value.recommendedAction, 'switch-rpc-and-reconcile');
  assert.ok(multiRpc.value.contradictions.some(a => a.code === 'same-height-block-hash-conflict'));

  // 2. Receipt disagrees with transaction body block number & blockHash.
  const txHash = intent.submission.hash;
  const mismatch = analyzeReconciliation({
    intent,
    policy: POLICY,
    observations: [
      makeObs({
        accountLatestNonce: '5',
        transaction: { hash: txHash, from: ACCOUNT, to: ESCROW, nonce: '4', input: FUND_DATA, value: '1000', blockNumber: '12', blockHash: bHash(12), transactionIndex: '0' },
        receipt: { transactionHash: txHash, blockNumber: '13', blockHash: bHash(13), status: 'success', transactionIndex: '0', from: ACCOUNT, to: ESCROW },
      }),
    ],
  });
  assert.equal(mismatch.ok, true);
  assert.equal(mismatch.value.classification, 'rpc-contradiction');
  assert.ok(mismatch.value.contradictions.some(a => a.code === 'receipt-tx-mismatch'));
  assert.equal(mismatch.value.mayAutoResubmit, false);

  // 3. Pool says pending (blockNumber: null) while account nonce already advanced on finalized block.
  const poolConflict = analyzeReconciliation({
    intent,
    policy: POLICY,
    observations: [
      makeObs({
        accountLatestNonce: '5',
        accountPendingNonce: '5',
        transaction: { hash: txHash, from: ACCOUNT, to: ESCROW, nonce: '4', input: FUND_DATA, value: '1000', blockNumber: null, blockHash: null, transactionIndex: null },
        receipt: null,
      }),
    ],
  });
  assert.equal(poolConflict.ok, true);
  assert.equal(poolConflict.value.classification, 'rpc-contradiction');
  assert.ok(poolConflict.value.contradictions.some(a => a.code === 'pool-vs-finalized-nonce-conflict'));
  assert.equal(poolConflict.value.mayAutoResubmit, false);
});

test('preserves F1 hold when finalized or provisional escrow state contradicts a receiptless submission', () => {
  const intent = makeIntent();

  // Finalized escrow shows 'funded' while submitted hash has NO receipt -> F1 hold + RPC contradiction!
  const finalizedF1 = analyzeReconciliation({
    intent,
    policy: POLICY,
    observations: [
      makeObs({
        latestHead: { number: '20', hash: bHash(20) },
        finalizedHead: { number: '18', hash: bHash(18) },
        canonicalBlockHashes: { 18: bHash(18), 20: bHash(20) },
        accountLatestNonce: '4',
        accountPendingNonce: '4',
        transaction: null,
        receipt: null,
        escrowObservation: {
          binding: BINDING,
          generation: 0,
          requestSequence: 1,
          anchor: { height: '20', hash: bHash(20) },
          state: 'funded',
          finality: 'finalized',
          observedAt: 2000,
        },
        finalizedEscrowState: 'funded',
      }),
    ],
  });
  assert.equal(finalizedF1.ok, true);
  assert.equal(finalizedF1.value.f1HoldActive, true);
  assert.equal(finalizedF1.value.classification, 'rpc-contradiction');
  assert.equal(finalizedF1.value.recommendedAction, 'hold-do-not-resubmit-escrow-effect-visible');
  assert.equal(finalizedF1.value.eligibleForExplicitSameNonceRetry, false);
  assert.equal(finalizedF1.value.mayAutoResubmit, false);
  assert.ok(finalizedF1.value.contradictions.some(a => a.code === 'finalized-escrow-contradicts-receiptless-submission'));

  // Provisional escrow shows 'funded' without receipt -> uncertain-broadcast with F1 hold (never dropped-candidate!).
  const provisionalF1 = analyzeReconciliation({
    intent,
    policy: POLICY,
    observations: [
      makeObs({
        latestHead: { number: '20', hash: bHash(20) },
        finalizedHead: { number: '18', hash: bHash(18) },
        canonicalBlockHashes: { 18: bHash(18), 20: bHash(20) },
        accountLatestNonce: '4',
        accountPendingNonce: '4',
        transaction: null,
        receipt: null,
        escrowObservation: {
          binding: BINDING,
          generation: 0,
          requestSequence: 1,
          anchor: { height: '20', hash: bHash(20) },
          state: 'funded',
          finality: 'pending',
          observedAt: 2000,
        },
        finalizedEscrowState: 'absent',
      }),
    ],
  });
  assert.equal(provisionalF1.ok, true);
  assert.equal(provisionalF1.value.f1HoldActive, true);
  assert.equal(provisionalF1.value.classification, 'uncertain-broadcast');
  assert.equal(provisionalF1.value.recommendedAction, 'hold-do-not-resubmit-escrow-effect-visible');
  assert.equal(provisionalF1.value.eligibleForExplicitSameNonceRetry, false);
  assert.equal(provisionalF1.value.mayAutoResubmit, false);
});

test('detects chain reorganizations: parent-hash break, canonical hash change across restart, head regression, moving tip, and disappeared latched receipt', () => {
  const intent = makeIntent({ state: 'confirmed' });
  const txHash = intent.submission.hash;

  // 1. Parent-hash chain break in blockHeaders.
  const parentBreak = analyzeReconciliation({
    intent: makeIntent(),
    policy: POLICY,
    observations: [
      makeObs({
        blockHeaders: [
          { number: '13', hash: bHash(13), parentHash: bHash(12) },
          { number: '14', hash: bHash(14), parentHash: bHash(13, 'wrong-parent') },
          { number: '15', hash: bHash(15), parentHash: bHash(14) },
        ],
      }),
    ],
  });
  assert.equal(parentBreak.ok, true);
  assert.equal(parentBreak.value.classification, 'reorg-detected');
  assert.equal(parentBreak.value.hasReorg, true);
  assert.ok(parentBreak.value.reorgs.some(a => a.code === 'parent-hash-chain-break'));
  assert.equal(parentBreak.value.mayAutoResubmit, false);

  // 2. Previously observed unfinalized block hash no longer canonical after restart (via priorAnchor).
  const priorAnchorReorg = analyzeReconciliation({
    intent,
    policy: POLICY,
    priorAnchor: { number: '14', hash: bHash(14, 'old-fork'), finalized: false },
    observations: [
      makeObs({
        latestHead: { number: '15', hash: bHash(15, 'new-fork') },
        finalizedHead: { number: '13', hash: bHash(13) },
        canonicalBlockHashes: { 13: bHash(13), 14: bHash(14, 'new-fork'), 15: bHash(15, 'new-fork') },
        escrowObservation: null,
        finalizedEscrowState: null,
      }),
    ],
  });
  assert.equal(priorAnchorReorg.ok, true);
  assert.equal(priorAnchorReorg.value.classification, 'reorg-detected');
  assert.equal(priorAnchorReorg.value.mustUnlatch, true);
  assert.ok(priorAnchorReorg.value.reorgs.some(a => a.code === 'canonical-block-hash-changed'));
  assert.ok(priorAnchorReorg.value.reorgs.some(a => a.code === 'previously-latched-inclusion-disappeared'));

  // 3. Head height regression across sequential observations.
  const regression = analyzeReconciliation({
    intent: makeIntent(),
    policy: POLICY,
    observations: [
      makeObs({ observationId: 't1', observedAt: 1000, latestHead: { number: '16', hash: bHash(16) }, canonicalBlockHashes: { 13: bHash(13), 16: bHash(16) }, escrowObservation: null }),
      makeObs({ observationId: 't2', observedAt: 2000, latestHead: { number: '15', hash: bHash(15) }, canonicalBlockHashes: { 13: bHash(13), 15: bHash(15) }, escrowObservation: null }),
    ],
  });
  assert.equal(regression.ok, true);
  assert.equal(regression.value.classification, 'reorg-detected');
  assert.ok(regression.value.reorgs.some(a => a.code === 'head-height-regression'));

  // 4. Moving tip: receipt block > observed latest head.
  const movingTip = analyzeReconciliation({
    intent: makeIntent(),
    policy: POLICY,
    observations: [
      makeObs({
        latestHead: { number: '15', hash: bHash(15) },
        accountLatestNonce: '5',
        accountPendingNonce: '5',
        transaction: { hash: txHash, from: ACCOUNT, to: ESCROW, nonce: '4', input: FUND_DATA, value: '1000', blockNumber: '16', blockHash: bHash(16), transactionIndex: '0' },
        receipt: { transactionHash: txHash, blockNumber: '16', blockHash: bHash(16), status: 'success', transactionIndex: '0', from: ACCOUNT, to: ESCROW },
      }),
    ],
  });
  assert.equal(movingTip.ok, true);
  assert.equal(movingTip.value.classification, 'reorg-detected');
  assert.ok(movingTip.value.reorgs.some(a => a.code === 'moving-tip-receipt-ahead-of-head'));
});

test('distinguishes proven-cancellation vs dropped-candidate vs uncertain-broadcast vs confirmed/finalized with mayAutoResubmit always false', () => {
  const intent = makeIntent();

  // 1. Proven cancellation: finalized non-matching tx at exact (from, nonce).
  const cancelHash = h('cancel-tx');
  const cancelled = analyzeReconciliation({
    intent,
    policy: POLICY,
    observations: [
      makeObs({
        latestHead: { number: '16', hash: bHash(16) },
        finalizedHead: { number: '14', hash: bHash(14) },
        canonicalBlockHashes: { 12: bHash(12), 14: bHash(14), 16: bHash(16) },
        accountLatestNonce: '5',
        accountPendingNonce: '5',
        nonceOccupant: {
          transaction: { hash: cancelHash, from: ACCOUNT, to: ACCOUNT, nonce: '4', input: '0x', value: '0', blockNumber: '12', blockHash: bHash(12), transactionIndex: '0' },
          receipt: { transactionHash: cancelHash, blockNumber: '12', blockHash: bHash(12), status: 'success', transactionIndex: '0', from: ACCOUNT, to: ACCOUNT },
        },
        escrowObservation: { binding: BINDING, generation: 0, requestSequence: 1, anchor: { height: '16', hash: bHash(16) }, state: 'absent', finality: 'finalized', observedAt: 2000 },
        finalizedEscrowState: 'absent',
      }),
    ],
  });
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
  assert.equal(cancelled.value.classification, 'proven-cancellation');
  assert.equal(cancelled.value.provenNonceConsumedByHash, cancelHash);
  assert.equal(cancelled.value.recommendedAction, 'verify-escrow-then-explicit-new-attempt');
  assert.equal(cancelled.value.mayAutoResubmit, false);

  // 2. Unfinalized nonce occupant MUST NOT be classified as proven-cancellation.
  const unfinalizedCancel = analyzeReconciliation({
    intent,
    policy: POLICY,
    observations: [
      makeObs({
        latestHead: { number: '16', hash: bHash(16) },
        finalizedHead: { number: '11', hash: bHash(11) },
        canonicalBlockHashes: { 11: bHash(11), 12: bHash(12), 16: bHash(16) },
        accountLatestNonce: '5',
        accountPendingNonce: '5',
        nonceOccupant: {
          transaction: { hash: cancelHash, from: ACCOUNT, to: ACCOUNT, nonce: '4', input: '0x', value: '0', blockNumber: '12', blockHash: bHash(12), transactionIndex: '0' },
          receipt: { transactionHash: cancelHash, blockNumber: '12', blockHash: bHash(12), status: 'success', transactionIndex: '0', from: ACCOUNT, to: ACCOUNT },
        },
        escrowObservation: { binding: BINDING, generation: 0, requestSequence: 1, anchor: { height: '16', hash: bHash(16) }, state: 'absent', finality: 'pending', observedAt: 2000 },
        finalizedEscrowState: 'absent',
      }),
    ],
  });
  assert.equal(unfinalizedCancel.ok, true);
  assert.equal(unfinalizedCancel.value.classification, 'uncertain-broadcast');
  assert.equal(unfinalizedCancel.value.mayAutoResubmit, false);

  // 3. Dropped candidate: above dropAfterBlocks (10 + 5 = 15), absent from mempool, nonce unconsumed, no escrow effect.
  const dropped = analyzeReconciliation({
    intent,
    policy: POLICY,
    observations: [makeObs()],
  });
  assert.equal(dropped.ok, true);
  assert.equal(dropped.value.classification, 'dropped-candidate');
  assert.equal(dropped.value.dropWindowElapsed, true);
  assert.equal(dropped.value.nonceUnconsumed, true);
  assert.equal(dropped.value.eligibleForExplicitSameNonceRetry, true);
  assert.equal(dropped.value.recommendedAction, 'verify-escrow-then-explicit-same-nonce-retry');
  assert.equal(dropped.value.mayAutoResubmit, false);

  // 4. Uncertain broadcast: missing tx hash, wallet rejected after markSending, and interrupted execution.
  const hashless = makeIntent({ state: 'broadcast-unknown', submission: { chain: 'evm', hash: null, nonce: '4' } });
  const uncHashless = analyzeReconciliation({ intent: hashless, policy: POLICY, observations: [makeObs()] });
  assert.equal(uncHashless.ok, true);
  assert.equal(uncHashless.value.classification, 'uncertain-broadcast');
  assert.equal(uncHashless.value.recommendedAction, 'inspect-wallet-and-supply-tx-hash');
  assert.equal(uncHashless.value.mayAutoResubmit, false);

  const uncWalletRej = analyzeReconciliation({
    intent,
    policy: POLICY,
    observations: [makeObs({ walletRejectedAfterSendMark: true })],
  });
  assert.equal(uncWalletRej.ok, true);
  assert.equal(uncWalletRej.value.classification, 'uncertain-broadcast');
  assert.equal(uncWalletRej.value.mayAutoResubmit, false);
  assert.equal(uncWalletRej.value.originalSendMarkedAt, 1100);

  const uncInterrupted = analyzeReconciliation({
    intent,
    policy: POLICY,
    observations: [makeObs({ executionInterrupted: true })],
  });
  assert.equal(uncInterrupted.ok, true);
  assert.equal(uncInterrupted.value.classification, 'uncertain-broadcast');
  assert.equal(uncInterrupted.value.mayAutoResubmit, false);

  // 5. Confirmed (not yet finalized) receipt with finalizedHead < receiptBlock does NOT trigger false escrow contradiction.
  const confirmed = analyzeReconciliation({
    intent,
    policy: POLICY,
    observations: [
      makeObs({
        latestHead: { number: '15', hash: bHash(15) },
        finalizedHead: { number: '12', hash: bHash(12) },
        canonicalBlockHashes: { 12: bHash(12), 14: bHash(14), 15: bHash(15) },
        accountLatestNonce: '5',
        accountPendingNonce: '5',
        transaction: { hash: intent.submission.hash, from: ACCOUNT, to: ESCROW, nonce: '4', input: FUND_DATA, value: '1000', blockNumber: '14', blockHash: bHash(14), transactionIndex: '0' },
        receipt: { transactionHash: intent.submission.hash, blockNumber: '14', blockHash: bHash(14), status: 'success', transactionIndex: '0', from: ACCOUNT, to: ESCROW },
        escrowObservation: { binding: BINDING, generation: 0, requestSequence: 1, anchor: { height: '15', hash: bHash(15) }, state: 'funded', finality: 'confirmed', observedAt: 2000 },
        finalizedEscrowState: 'absent', // block 12 < block 14, completely consistent!
      }),
    ],
  });
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
  assert.equal(confirmed.value.classification, 'confirmed');
  assert.equal(confirmed.value.hasRpcContradiction, false);
  assert.equal(confirmed.value.recommendedAction, 'wait-for-finality');
  assert.equal(confirmed.value.mayAutoResubmit, false);
});

test('cross-tab CAS conflict helpers detect stale revisions, concurrent markSending winners, rollback, and immutable hash conflicts', () => {
  const marked = makeIntent({ state: 'broadcast-unknown', submission: { chain: 'evm', hash: null, nonce: '4' } });

  // Losing tab tries markSending after winning tab committed sendMarkedAt at revision 3.
  const lostSend = resolveCrossTabCasConflict({
    localAttempt: { tabId: 'tab-b', operation: 'markSending', expectedRevision: 2, intentId: marked.intentId, expectedState: 'prepared' },
    persistedRevision: 3,
    persistedIntent: marked,
  });
  assert.equal(lostSend.ok, true);
  assert.equal(lostSend.value.resolution, 'concurrent-mark-sending-lost');
  assert.equal(lostSend.value.staleRevision, true);
  assert.equal(lostSend.value.concurrentMarkSendingWinner, true);
  assert.equal(lostSend.value.mayProceedWithWalletSend, false);
  assert.equal(lostSend.value.requiresReload, true);
  assert.equal(lostSend.value.requiresNativeReconciliation, true);
  assert.equal(lostSend.value.mayAutoResubmit, false);

  // Losing tab tries recover-cancel on an approval that another tab already marked sent (REDTEAM-D9-2).
  const blockedCancel = resolveCrossTabCasConflict({
    localAttempt: { tabId: 'tab-b', operation: 'recover-cancel', expectedRevision: 2, intentId: marked.intentId, expectedState: 'prepared', proposedState: 'failed' },
    persistedRevision: 3,
    persistedIntent: marked,
  });
  assert.equal(blockedCancel.ok, true);
  assert.equal(blockedCancel.value.resolution, 'concurrent-mark-sending-lost');
  assert.equal(blockedCancel.value.sendMarkViolationBlocked, true);
  assert.equal(blockedCancel.value.mayProceedWithWalletSend, false);

  // Storage rollback anomaly (persisted revision < expected revision).
  const rollback = resolveCrossTabCasConflict({
    localAttempt: { tabId: 'tab-a', operation: 'observe', expectedRevision: 5, intentId: marked.intentId, proposedState: 'pending', proposedHash: h('tx-1') },
    persistedRevision: 3,
    persistedIntent: marked,
  });
  assert.equal(rollback.ok, true);
  assert.equal(rollback.value.resolution, 'storage-rollback-anomaly');
  assert.equal(rollback.value.storageRollbackDetected, true);
  assert.equal(rollback.value.requiresNativeReconciliation, true);

  // Immutable hash conflict: tab proposes a different hash after one was already recorded.
  const pending = makeIntent({ state: 'pending', submission: { chain: 'evm', hash: h('winner-hash'), nonce: '4' } });
  const hashConflict = resolveCrossTabCasConflict({
    localAttempt: { tabId: 'tab-b', operation: 'observe', expectedRevision: 4, intentId: pending.intentId, proposedState: 'confirmed', proposedHash: h('loser-hash') },
    persistedRevision: 4,
    persistedIntent: pending,
  });
  assert.equal(hashConflict.ok, true);
  assert.equal(hashConflict.value.resolution, 'immutable-hash-conflict');
  assert.equal(hashConflict.value.hashConflict, true);
  assert.equal(hashConflict.value.requiresReload, true);

  // Multi-tab markSending race arbitration enforces exactly one winner.
  const arb = arbitrateConcurrentMarkSending({
    intentId: marked.intentId,
    persistedRevision: 2,
    committedWinnerTabId: 'tab-a',
    attempts: [
      { tabId: 'tab-a', operation: 'markSending', expectedRevision: 2, intentId: marked.intentId },
      { tabId: 'tab-b', operation: 'markSending', expectedRevision: 2, intentId: marked.intentId },
      { tabId: 'tab-c', operation: 'markSending', expectedRevision: 1, intentId: marked.intentId },
    ],
  });
  assert.equal(arb.ok, true);
  assert.equal(arb.value.winnerTabId, 'tab-a');
  assert.deepEqual(arb.value.loserTabIds, ['tab-b', 'tab-c']);
  assert.equal(arb.value.invariantSingleWinnerHeld, true);
  assert.equal(arb.value.losersMayCallWallet, false);
  assert.equal(arb.value.mayAutoResubmit, false);
});

test('evaluatePostReloadReconciliation enforces D9 Option A across legacy v1, restored backups, value-moving prepared, and local unmarked approvals', () => {
  const legacyV1Prepared = {
    version: 1,
    intentId: intentId(31),
    binding: BINDING,
    account: ACCOUNT,
    action: 'approve',
    state: 'prepared',
    walletGeneration: 0,
    expectedEscrowState: 'absent',
    preparedRequest: makePreparedRequest({ nonce: '1', value: '0', data: '0x00' }),
    submission: { chain: 'evm', hash: null, nonce: '1' },
    replacementOf: null,
    createdAt: 100,
    updatedAt: 100,
  };
  const restoredUnmarkedApprove = makeIntent(
    { intentId: intentId(32), action: 'approve', state: 'failed', sendMarkedAt: null, originProfileId: PROFILE_B, submission: { chain: 'evm', hash: null, nonce: '2' } },
    { nonce: '2', value: '0', data: '0x00' },
  );
  const localPreparedApprove = makeIntent(
    { intentId: intentId(33), action: 'approve', state: 'prepared', sendMarkedAt: null, originProfileId: PROFILE_A, submission: { chain: 'evm', hash: null, nonce: '3' } },
    { nonce: '3', value: '0', data: '0x00' },
  );
  const localVerifiedFailedApprove = makeIntent(
    { intentId: intentId(34), action: 'approve', state: 'failed', sendMarkedAt: null, originProfileId: PROFILE_A, submission: { chain: 'evm', hash: null, nonce: '3' } },
    { nonce: '3', value: '0', data: '0x00' },
  );
  const localPreparedRelease = makeIntent(
    { intentId: intentId(35), action: 'release', expectedEscrowState: 'funded', state: 'prepared', sendMarkedAt: null, originProfileId: PROFILE_A, submission: { chain: 'evm', hash: null, nonce: '4' } },
    { nonce: '4', value: '0', data: RELEASE_DATA },
  );
  const markedPending = makeIntent(
    { intentId: intentId(36), state: 'broadcast-unknown', sendMarkedAt: 1100, originProfileId: PROFILE_A, submission: { chain: 'evm', hash: null, nonce: '5' } },
    { nonce: '5' },
  );
  const persistedFinalized = makeIntent(
    { intentId: intentId(37), state: 'finalized', sendMarkedAt: 1100, originProfileId: PROFILE_A, submission: { chain: 'evm', hash: h('fin'), nonce: '6' } },
    { nonce: '6' },
  );

  const plan = evaluatePostReloadReconciliation(
    [legacyV1Prepared, restoredUnmarkedApprove, localPreparedApprove, localVerifiedFailedApprove, localPreparedRelease, markedPending, persistedFinalized],
    PROFILE_A,
  );
  assert.equal(plan.ok, true, JSON.stringify(plan));
  assert.equal(plan.value.mayAutoResubmit, false);
  assert.equal(plan.value.requiresNativeReconciliation, true);
  assert.deepEqual(plan.value.locallyCancellableUnmarkedApprovals, [localPreparedApprove.intentId]);
  assert.deepEqual(plan.value.locallyVerifiedUnmarkedApprovals, [localVerifiedFailedApprove.intentId]);

  const byId = new Map(plan.value.mustReconcile.map(r => [r.intentId, r]));
  assert.equal(byId.get(legacyV1Prepared.intentId).reason, 'legacy-v1-possibly-sent');
  assert.equal(byId.get(legacyV1Prepared.intentId).legacyPossiblySent, true);
  assert.equal(byId.get(restoredUnmarkedApprove.intentId).reason, 'restored-profile-possibly-sent');
  assert.equal(byId.get(localPreparedRelease.intentId).reason, 'value-moving-prepared-hold');
  assert.equal(byId.get(markedPending.intentId).reason, 'send-marked-unresolved');
  assert.equal(byId.get(persistedFinalized.intentId).reason, 'persisted-terminal-unverified');

  assert.deepEqual(plan.value.blockedNoncesByOwner[`local-evm:${ACCOUNT}`], ['1', '2', '4', '5', '6']);
});

test('reorg-reconciliation fails closed on hostile proxies and malformed inputs without invoking getters', () => {
  let calls = 0;
  const hostile = {};
  Object.defineProperty(hostile, 'intent', { get() { calls++; throw new Error('SECRET_RECON_LEAK'); } });
  const r1 = analyzeReconciliation(hostile);
  assert.equal(r1.ok, false);
  assert.equal(r1.error.code, 'INVALID_INPUT');
  assert.equal(r1.mayAutoResubmit, false);
  const r2 = resolveCrossTabCasConflict(hostile);
  assert.equal(r2.ok, false);
  assert.equal(r2.error.code, 'INVALID_INPUT');
  const r3 = evaluatePostReloadReconciliation(hostile, PROFILE_A);
  assert.equal(r3.ok, false);
  assert.equal(r3.error.code, 'INVALID_INPUT');
  assert.equal(calls, 0);
  assert.doesNotMatch(JSON.stringify([r1, r2, r3]), /SECRET_RECON_LEAK/);
});

test('sequential reorg rolling a mined tx back to mempool and legacy v1 uncertain broadcast preserve D9/F1 invariants', () => {
  const intent = makeIntent({ state: 'pending' });
  const txHash = intent.submission.hash;

  // Obs 1: mined at block 14 (unfinalized). Obs 2: block 14 reorged, tx back in pool, nonce rolled back to 4.
  const reorgToPool = analyzeReconciliation({
    intent,
    policy: POLICY,
    observations: [
      makeObs({
        observationId: 't1',
        observedAt: 1000,
        latestHead: { number: '14', hash: bHash(14, 'old') },
        finalizedHead: { number: '12', hash: bHash(12) },
        canonicalBlockHashes: { 12: bHash(12), 14: bHash(14, 'old') },
        accountLatestNonce: '5',
        accountPendingNonce: '5',
        transaction: { hash: txHash, from: ACCOUNT, to: ESCROW, nonce: '4', input: FUND_DATA, value: '1000', blockNumber: '14', blockHash: bHash(14, 'old'), transactionIndex: '0' },
        receipt: { transactionHash: txHash, blockNumber: '14', blockHash: bHash(14, 'old'), status: 'success', transactionIndex: '0', from: ACCOUNT, to: ESCROW },
        escrowObservation: { binding: BINDING, generation: 0, requestSequence: 1, anchor: { height: '14', hash: bHash(14, 'old') }, state: 'funded', finality: 'pending', observedAt: 1000 },
        finalizedEscrowState: 'absent',
      }),
      makeObs({
        observationId: 't2',
        observedAt: 2000,
        latestHead: { number: '15', hash: bHash(15, 'new') },
        finalizedHead: { number: '12', hash: bHash(12) },
        canonicalBlockHashes: { 12: bHash(12), 14: bHash(14, 'new'), 15: bHash(15, 'new') },
        accountLatestNonce: '4',
        accountPendingNonce: '5',
        transaction: { hash: txHash, from: ACCOUNT, to: ESCROW, nonce: '4', input: FUND_DATA, value: '1000', blockNumber: null, blockHash: null, transactionIndex: null },
        receipt: null,
        escrowObservation: null,
        finalizedEscrowState: 'absent',
      }),
    ],
  });
  assert.equal(reorgToPool.ok, true, JSON.stringify(reorgToPool));
  assert.equal(reorgToPool.value.classification, 'reorg-detected');
  assert.equal(reorgToPool.value.hasReorg, true);
  assert.equal(reorgToPool.value.hasRpcContradiction, false);
  assert.equal(reorgToPool.value.mayAutoResubmit, false);
  assert.ok(reorgToPool.value.reorgs.some(a => a.code === 'canonical-block-hash-changed'));
  assert.ok(reorgToPool.value.reorgs.some(a => a.code === 'previously-latched-inclusion-disappeared'));

  // Legacy v1 intent (no sendMarkedAt) above drop window stays uncertain-broadcast with explicit retry eligibility only.
  const v1 = {
    version: 1,
    intentId: intentId(44),
    binding: BINDING,
    account: ACCOUNT,
    action: 'fund',
    state: 'prepared',
    walletGeneration: 0,
    expectedEscrowState: 'absent',
    preparedRequest: makePreparedRequest(),
    submission: { chain: 'evm', hash: null, nonce: '4' },
    replacementOf: null,
    createdAt: 100,
    updatedAt: 100,
  };
  const v1Res = analyzeReconciliation({ intent: v1, policy: POLICY, observations: [makeObs()] });
  assert.equal(v1Res.ok, true);
  assert.equal(v1Res.value.legacyPossiblySent, true);
  assert.equal(v1Res.value.originalSendMarkedAt, null);
  assert.equal(v1Res.value.classification, 'uncertain-broadcast');
  assert.equal(v1Res.value.eligibleForExplicitSameNonceRetry, true);
  assert.equal(v1Res.value.mayAutoResubmit, false);

  // Clean admissible markSending CAS (matching revision and prepared state, sendMarkedAt null).
  const preparedV2 = makeIntent({ state: 'prepared', sendMarkedAt: null, submission: { chain: 'evm', hash: null, nonce: '4' } });
  const admissible = resolveCrossTabCasConflict({
    localAttempt: { tabId: 'tab-a', operation: 'markSending', expectedRevision: 2, intentId: preparedV2.intentId, expectedState: 'prepared' },
    persistedRevision: 2,
    persistedIntent: preparedV2,
  });
  assert.equal(admissible.ok, true);
  assert.equal(admissible.value.resolution, 'no-conflict-admissible');
  assert.equal(admissible.value.mayProceedWithWalletSend, true);
  assert.equal(admissible.value.requiresReload, false);
  assert.equal(admissible.value.mayAutoResubmit, false);
});

