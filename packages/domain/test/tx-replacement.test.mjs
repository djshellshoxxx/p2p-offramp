import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { encodeIntentPayload, decodeIntentPayload, parseIntent } from '../../schemas/index.ts';
import { evmFinalityPolicy } from '../src/tx-lifecycle.ts';
import {
  adoptExternalReplacement,
  verifyExternalReplacement,
  verifyHashlessApprovalNonceProof,
} from '../src/tx-replacement.ts';

const h = label => `0x${createHash('sha256').update(String(label)).digest('hex')}`;
const intentId = fill => Buffer.alloc(32, fill).toString('base64url');

const CHAIN_ID = '31337';
const ACCOUNT = `0x${'a1'.repeat(20)}`;
const OTHER = `0x${'b2'.repeat(20)}`;
const ESCROW = `0x${'ee'.repeat(20)}`;
const TOKEN = `0x${'cc'.repeat(20)}`;
const PROFILE_A = 'aa'.repeat(16);
const PROFILE_B = 'bb'.repeat(16);

const FUND_DATA = '0xf00d1234';
const RELEASE_DATA = '0x11223344';
const REFUND_DATA = '0x55667788';
const APPROVE_DATA = `0x095ea7b3${ESCROW.slice(2).padStart(64, '0')}${(1000n).toString(16).padStart(64, '0')}`;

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

function makeV2Intent(overrides = {}, reqOverrides = {}) {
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

function makeV1Intent(overrides = {}, reqOverrides = {}) {
  const req = makePreparedRequest(reqOverrides);
  const parsedReq = JSON.parse(req);
  return {
    version: 1,
    intentId: intentId(2),
    binding: BINDING,
    account: parsedReq.from,
    action: 'fund',
    state: 'pending',
    walletGeneration: 1,
    expectedEscrowState: 'absent',
    preparedRequest: req,
    submission: { chain: 'evm', hash: h('orig-v1-tx'), nonce: parsedReq.nonce },
    replacementOf: null,
    createdAt: 1000,
    updatedAt: 1200,
    ...overrides,
  };
}

function makeEvidence(overrides = {}) {
  const candidateHash = overrides.candidateHash ?? h('speedup-tx');
  const receiptBlock = overrides.receiptBlock ?? '12';
  const finalizedBlock = overrides.finalizedBlock ?? '14';
  const latestBlock = overrides.latestBlock ?? '15';
  const bHash = n => h(`block-${n}`);
  return {
    chainId: CHAIN_ID,
    latestHead: { number: latestBlock, hash: bHash(latestBlock) },
    finalizedHead: { number: finalizedBlock, hash: bHash(finalizedBlock) },
    canonicalBlockHashes: {
      [receiptBlock]: bHash(receiptBlock),
      [finalizedBlock]: bHash(finalizedBlock),
      [latestBlock]: bHash(latestBlock),
    },
    transaction: {
      hash: candidateHash,
      from: ACCOUNT,
      to: ESCROW,
      nonce: '4',
      input: FUND_DATA,
      value: '1000',
      blockNumber: receiptBlock,
      blockHash: bHash(receiptBlock),
      transactionIndex: '0',
    },
    receipt: {
      transactionHash: candidateHash,
      blockNumber: receiptBlock,
      blockHash: bHash(receiptBlock),
      status: 'success',
      transactionIndex: '0',
      from: ACCOUNT,
      to: ESCROW,
    },
    accountLatestNonce: '5',
    escrowObservation: {
      binding: BINDING,
      generation: 0,
      requestSequence: 1,
      anchor: { height: latestBlock, hash: bHash(latestBlock) },
      state: 'funded',
      finality: 'finalized',
      observedAt: 2000,
    },
    finalizedEscrowState: 'funded',
    postReadHead: { number: latestBlock, hash: bHash(latestBlock) },
    ...overrides.evidence,
  };
}

test('L01-1/C02-02-2 adopts verified exact-call speed-up replacement and preserves original sendMarkedAt irreversibly', () => {
  const orig = makeV2Intent();
  const speedupHash = h('speedup-tx');
  const res = verifyExternalReplacement({
    intent: orig,
    candidateHash: speedupHash,
    policy: POLICY,
    evidence: makeEvidence({ candidateHash: speedupHash }),
    successorOptions: { successorIntentId: intentId(9), now: 5000 },
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.value.classification, 'same-effect-replacement');
  assert.equal(res.value.replacementKind, 'speedup');
  assert.equal(res.value.matchBasis, 'exact-call');
  assert.equal(res.value.originalIntentId, orig.intentId);
  assert.equal(res.value.targetOriginalState, 'replaced');
  assert.equal(res.value.originalSendMarkedAt, 1100);
  assert.equal(res.value.legacyPossiblySent, false);
  assert.equal(res.value.sendMarkedAtPreserved, true);
  assert.equal(res.value.mayAutoResubmit, false);
  assert.equal(res.value.escrowState, 'funded');
  assert.equal(res.value.escrowEffectObserved, true);
  assert.equal(res.value.finalityProof.transactionHash, speedupHash);
  assert.equal(res.value.finalityProof.confirmations, '4');

  const link = res.value.successorLink;
  assert.ok(link);
  assert.equal(link.replacementOf, orig.intentId);
  assert.equal(link.replacementKind, 'speedup');
  assert.equal(link.executionStatus, 'success');
  assert.equal(link.derivedState, 'finalized');
  assert.equal(link.originalSendMarkedAt, 1100);
  assert.equal(link.sendMarkedAtPreserved, true);

  const succ = link.successorIntent;
  assert.ok(succ);
  assert.equal(succ.version, 2);
  assert.equal(succ.replacementOf, orig.intentId);
  assert.equal(succ.sendMarkedAt, orig.sendMarkedAt, 'D9 Option A: sendMarkedAt preserved verbatim');
  assert.equal(succ.originProfileId, PROFILE_A);
  assert.equal(succ.state, 'finalized');
  assert.equal(succ.submission.hash, speedupHash);
  assert.equal(succ.submission.nonce, '4');
  assert.deepEqual(decodeIntentPayload(encodeIntentPayload(succ)), parseIntent(succ));
});

test('L01-1 adopts finalized reverted exact-call speed-up without clearing sendMarkedAt or allowing auto-resubmit', () => {
  const orig = makeV2Intent({ state: 'broadcast-unknown', submission: { chain: 'evm', hash: null, nonce: '4' } });
  const speedupHash = h('reverted-speedup');
  const base = makeEvidence({ candidateHash: speedupHash });
  const res = verifyExternalReplacement({
    intent: orig,
    candidateHash: speedupHash,
    policy: POLICY,
    evidence: {
      ...base,
      receipt: { ...base.receipt, status: 'reverted' },
      escrowObservation: { ...base.escrowObservation, state: 'absent' },
      finalizedEscrowState: 'absent',
    },
    successorOptions: { successorIntentId: intentId(10), now: 5000 },
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.value.classification, 'same-effect-replacement');
  assert.equal(res.value.successorLink.executionStatus, 'reverted');
  assert.equal(res.value.successorLink.derivedState, 'failed');
  assert.equal(res.value.successorLink.successorIntent.state, 'failed');
  assert.equal(res.value.successorLink.successorIntent.sendMarkedAt, 1100);
  assert.equal(res.value.mayAutoResubmit, false);
});

test('L01-1 adopts verified finalized escrow-transition speed-up for non-identical calldata targeting the bound escrow', () => {
  const orig = makeV2Intent(
    { action: 'release', expectedEscrowState: 'funded', submission: { chain: 'evm', hash: h('orig-rel'), nonce: '4' } },
    { data: RELEASE_DATA, value: '0' },
  );
  const altHash = h('alt-release-tx');
  const base = makeEvidence({ candidateHash: altHash });
  const res = verifyExternalReplacement({
    intent: orig,
    candidateHash: altHash,
    policy: POLICY,
    evidence: {
      ...base,
      transaction: { ...base.transaction, input: '0x99887766', value: '0' },
      escrowObservation: { ...base.escrowObservation, state: 'released', finality: 'finalized' },
      finalizedEscrowState: 'released',
    },
    successorOptions: { successorIntentId: intentId(11), now: 6000 },
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.value.classification, 'same-effect-replacement');
  assert.equal(res.value.replacementKind, 'speedup');
  assert.equal(res.value.matchBasis, 'verified-escrow-transition');
  assert.equal(res.value.successorLink.replacementOf, orig.intentId);
  assert.equal(res.value.successorLink.successorIntent.sendMarkedAt, 1100);

  // Partial or provisional escrow evidence for non-identical escrow calldata MUST fail closed.
  const provisionalOnly = verifyExternalReplacement({
    intent: orig,
    candidateHash: altHash,
    policy: POLICY,
    evidence: {
      ...base,
      transaction: { ...base.transaction, input: '0x99887766', value: '0' },
      escrowObservation: { ...base.escrowObservation, state: 'released', finality: 'confirmed' },
      finalizedEscrowState: null,
    },
  });
  assert.equal(provisionalOnly.ok, false);
  assert.equal(provisionalOnly.reason, 'missing-escrow-evidence');
  assert.equal(provisionalOnly.mayAutoResubmit, false);

  const finalizedStateWithoutBindingObs = verifyExternalReplacement({
    intent: orig,
    candidateHash: altHash,
    policy: POLICY,
    evidence: {
      ...base,
      transaction: { ...base.transaction, input: '0x99887766', value: '0' },
      escrowObservation: null,
      finalizedEscrowState: 'released',
    },
  });
  assert.equal(finalizedStateWithoutBindingObs.ok, false);
  assert.equal(finalizedStateWithoutBindingObs.reason, 'missing-escrow-evidence');
});

test('L01-1 classifies finalized 0-value self-transfer as proven-cancellation even if counterparty caused permissionless refund', () => {
  const orig = makeV2Intent(
    { action: 'refund', expectedEscrowState: 'funded', submission: { chain: 'evm', hash: h('orig-ref'), nonce: '4' } },
    { data: REFUND_DATA, value: '0' },
  );
  const cancelHash = h('cancel-self-tx');
  const base = makeEvidence({ candidateHash: cancelHash });
  const res = verifyExternalReplacement({
    intent: orig,
    candidateHash: cancelHash,
    policy: POLICY,
    evidence: {
      ...base,
      transaction: { ...base.transaction, to: ACCOUNT, input: '0x', value: '0' },
      receipt: { ...base.receipt, to: ACCOUNT },
      escrowObservation: { ...base.escrowObservation, state: 'refunded', finality: 'finalized' },
      finalizedEscrowState: 'refunded',
    },
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.value.classification, 'proven-cancellation');
  assert.equal(res.value.replacementKind, 'cancel');
  assert.equal(res.value.successorLink, null);
  assert.equal(res.value.escrowEffectObserved, true);
  assert.equal(res.value.originalSendMarkedAt, 1100);
  assert.equal(res.value.sendMarkedAtPreserved, true);
  assert.equal(res.value.mayAutoResubmit, false);
});

test('L01-1 classifies unrelated finalized tx at same (from, nonce) as conflicting-nonce-replacement and never treats non-exact approve as speedup', () => {
  const origApprove = makeV2Intent(
    { action: 'approve', expectedEscrowState: 'absent', submission: { chain: 'evm', hash: h('orig-app'), nonce: '4' } },
    { to: TOKEN, data: APPROVE_DATA, value: '0' },
  );
  const otherHash = h('other-nonce-tx');
  const base = makeEvidence({ candidateHash: otherHash });
  const res = verifyExternalReplacement({
    intent: origApprove,
    candidateHash: otherHash,
    policy: POLICY,
    evidence: {
      ...base,
      transaction: { ...base.transaction, to: OTHER, input: '0xdeadbeef', value: '50' },
      receipt: { ...base.receipt, to: OTHER },
      escrowObservation: null,
      finalizedEscrowState: null,
    },
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.value.classification, 'conflicting-nonce-replacement');
  assert.equal(res.value.replacementKind, 'conflicting-nonce');
  assert.equal(res.value.successorLink, null);
  assert.equal(res.value.originalSendMarkedAt, 1100);
  assert.equal(res.value.mayAutoResubmit, false);
});

test('D9 Option A: legacy v1 records without sendMarkedAt are eligible as possibly-sent and never fabricate sendMarkedAt: null on successor', () => {
  const v1 = makeV1Intent({ state: 'prepared', submission: { chain: 'evm', hash: null, nonce: '4' } });
  const speedupHash = h('v1-speedup');
  const res = verifyExternalReplacement({
    intent: v1,
    candidateHash: speedupHash,
    policy: POLICY,
    evidence: makeEvidence({ candidateHash: speedupHash }),
    successorOptions: { successorIntentId: intentId(12), now: 4000 },
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.value.legacyPossiblySent, true);
  assert.equal(res.value.originalSendMarkedAt, null);
  assert.equal(res.value.successorLink.successorIntent.version, 1);
  assert.equal(Object.hasOwn(res.value.successorLink.successorIntent, 'sendMarkedAt'), false);
});

test('L01-1 fails closed on every invalid, unconfirmed, moving-tip, mismatched, conflicting-RPC, or duplicate scenario', () => {
  const orig = makeV2Intent();
  const speedupHash = h('speedup-tx');
  const baseEv = makeEvidence({ candidateHash: speedupHash });

  const cases = [
    ['already finalized original', { intent: makeV2Intent({ state: 'finalized' }), candidateHash: speedupHash, evidence: baseEv }, 'CONFLICT', 'already-finalized'],
    ['unmarked v2 preparation', { intent: makeV2Intent({ state: 'prepared', sendMarkedAt: null, submission: { chain: 'evm', hash: null, nonce: '4' } }), candidateHash: speedupHash, evidence: baseEv }, 'CONFLICT', 'missing-send-mark'],
    ['same tx hash as original', { intent: orig, candidateHash: orig.submission.hash, evidence: baseEv }, 'CONFLICT', 'same-transaction-hash'],
    ['wrong chainId', { intent: orig, candidateHash: speedupHash, evidence: { ...baseEv, chainId: '1' } }, 'WRONG_CHAIN', 'wrong-chain'],
    ['missing finalizedHead', { intent: orig, candidateHash: speedupHash, evidence: { ...baseEv, finalizedHead: null } }, 'UNAVAILABLE', 'missing-finalized-head'],
    ['unconfirmed mempool tx', { intent: orig, candidateHash: speedupHash, evidence: { ...baseEv, transaction: { ...baseEv.transaction, blockNumber: null, blockHash: null, transactionIndex: null }, receipt: null } }, 'UNAVAILABLE', 'unconfirmed'],
    ['confirmed but unfinalized', { intent: orig, candidateHash: speedupHash, evidence: makeEvidence({ candidateHash: speedupHash, receiptBlock: '14', finalizedBlock: '13', latestBlock: '15' }) }, 'UNAVAILABLE', 'unconfirmed'],
    ['insufficient confirmations', { intent: orig, candidateHash: speedupHash, evidence: makeEvidence({ candidateHash: speedupHash, receiptBlock: '15', finalizedBlock: '15', latestBlock: '15' }) }, 'UNAVAILABLE', 'insufficient-confirmations'],
    ['moving tip postReadHead advanced', { intent: orig, candidateHash: speedupHash, evidence: { ...baseEv, postReadHead: { number: '16', hash: h('block-16') } } }, 'UNAVAILABLE', 'moving-tip'],
    ['postReadHead regression', { intent: orig, candidateHash: speedupHash, evidence: { ...baseEv, postReadHead: { number: '14', hash: h('block-14') } } }, 'INTEGRITY_FAILURE', 'conflicting-rpc'],
    ['postReadHead same-height hash conflict', { intent: orig, candidateHash: speedupHash, evidence: { ...baseEv, postReadHead: { number: '15', hash: h('fork-15') } } }, 'INTEGRITY_FAILURE', 'conflicting-rpc'],
    ['missing receipt for mined tx', { intent: orig, candidateHash: speedupHash, evidence: { ...baseEv, receipt: null } }, 'INTEGRITY_FAILURE', 'missing-receipt'],
    ['receipt without tx body', { intent: orig, candidateHash: speedupHash, evidence: { ...baseEv, transaction: null } }, 'INTEGRITY_FAILURE', 'missing-transaction'],
    ['non-canonical receipt block', { intent: orig, candidateHash: speedupHash, evidence: { ...baseEv, canonicalBlockHashes: { ...baseEv.canonicalBlockHashes, 12: h('orphan-12') } } }, 'INTEGRITY_FAILURE', 'noncanonical-receipt'],
    ['mismatched from', { intent: orig, candidateHash: speedupHash, evidence: { ...baseEv, transaction: { ...baseEv.transaction, from: OTHER }, receipt: { ...baseEv.receipt, from: OTHER } } }, 'INTEGRITY_FAILURE', 'mismatched-from'],
    ['mismatched nonce', { intent: orig, candidateHash: speedupHash, evidence: { ...baseEv, transaction: { ...baseEv.transaction, nonce: '5' } } }, 'INTEGRITY_FAILURE', 'mismatched-nonce'],
    ['pre-preparation block', { intent: orig, candidateHash: speedupHash, evidence: makeEvidence({ candidateHash: speedupHash, receiptBlock: '10', finalizedBlock: '14', latestBlock: '15' }) }, 'INTEGRITY_FAILURE', 'pre-preparation-block'],
    ['account nonce not advanced', { intent: orig, candidateHash: speedupHash, evidence: { ...baseEv, accountLatestNonce: '4' } }, 'INTEGRITY_FAILURE', 'conflicting-rpc'],
    ['rpcConflictDetected flag', { intent: orig, candidateHash: speedupHash, evidence: { ...baseEv, rpcConflictDetected: true } }, 'INTEGRITY_FAILURE', 'conflicting-rpc'],
    ['escrow contradicts exact-call fund success', { intent: orig, candidateHash: speedupHash, evidence: { ...baseEv, finalizedEscrowState: 'absent', escrowObservation: { ...baseEv.escrowObservation, state: 'absent' } } }, 'INTEGRITY_FAILURE', 'escrow-contradiction'],
    ['duplicate hash in journal', { intent: orig, candidateHash: speedupHash, evidence: baseEv, existingJournalIntents: [makeV2Intent({ intentId: intentId(20), submission: { chain: 'evm', hash: speedupHash, nonce: '4' } })] }, 'CONFLICT', 'duplicate-journal-hash'],
    ['existing successor in journal', { intent: orig, candidateHash: speedupHash, evidence: baseEv, existingJournalIntents: [makeV2Intent({ intentId: intentId(21), replacementOf: orig.intentId, submission: { chain: 'evm', hash: h('other'), nonce: '5' } }, { nonce: '5' })] }, 'CONFLICT', 'existing-successor'],
  ];

  for (const [label, input, expectedCode, expectedReason] of cases) {
    const res = verifyExternalReplacement({ policy: POLICY, ...input });
    assert.equal(res.ok, false, `${label}: expected failure`);
    assert.equal(res.error.code, expectedCode, `${label}: wrong error code`);
    assert.equal(res.reason, expectedReason, `${label}: wrong reason`);
    assert.equal(res.mayAutoResubmit, false, `${label}: must never auto-resubmit`);
    assert.equal(res.sendMarkedAtPreserved, true, `${label}: must preserve sendMarkedAt`);
  }
});

test('L01-1 rejects hostile getters/proxies without invoking accessors or leaking diagnostics', () => {
  let calls = 0;
  const hostile = {};
  Object.defineProperty(hostile, 'intent', { get() { calls++; throw new Error('SECRET_DIAGNOSTIC'); } });
  const res = verifyExternalReplacement(hostile);
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'INVALID_INPUT');
  assert.equal(calls, 0);
  assert.doesNotMatch(JSON.stringify(res), /SECRET_DIAGNOSTIC/);
});

test('L01-1 async adoptExternalReplacement verifies via EvmChainReader and detects moving tip mid-read', async () => {
  const orig = makeV2Intent();
  const speedupHash = h('async-speedup');
  const bHash = n => h(`async-b-${n}`);
  let latestCalls = 0;
  let movingTip = false;

  const reader = {
    chainId: async () => ({ ok: true, value: CHAIN_ID }),
    head: async tag => {
      if (tag === 'finalized') return { ok: true, value: { number: '14', hash: bHash('14') } };
      latestCalls++;
      const n = movingTip && latestCalls > 1 ? '16' : '15';
      return { ok: true, value: { number: n, hash: bHash(n) } };
    },
    blockHashAt: async n => ({ ok: true, value: bHash(n) }),
    transactionCount: async (_account, at) => {
      assert.deepEqual(at, { blockHash: bHash('15') });
      return { ok: true, value: '5' };
    },
    transaction: async hash => ({
      ok: true,
      value: hash === speedupHash
        ? { hash: speedupHash, from: ACCOUNT, to: ESCROW, nonce: '4', input: FUND_DATA, value: '1000', blockNumber: '12', blockHash: bHash('12'), transactionIndex: '0' }
        : null,
    }),
    receipt: async hash => ({
      ok: true,
      value: hash === speedupHash
        ? { transactionHash: speedupHash, blockNumber: '12', blockHash: bHash('12'), status: 'success', transactionIndex: '0', from: ACCOUNT, to: ESCROW }
        : null,
    }),
    escrowState: async () => ({ ok: true, value: 'funded' }),
    escrowObservation: async (binding, req) => ({
      ok: true,
      value: { binding, generation: req.generation, requestSequence: req.requestSequence, anchor: { height: '15', hash: bHash('15') }, state: 'funded', finality: 'finalized', observedAt: 3000 },
    }),
  };

  const okRes = await adoptExternalReplacement({ intent: orig, candidateHash: speedupHash, reader, policy: POLICY });
  assert.equal(okRes.ok, true, JSON.stringify(okRes));
  assert.equal(okRes.value.classification, 'same-effect-replacement');
  assert.equal(okRes.value.mayAutoResubmit, false);

  // Moving tip between pre-read and post-read head MUST fail closed.
  latestCalls = 0;
  movingTip = true;
  const moved = await adoptExternalReplacement({ intent: orig, candidateHash: speedupHash, reader, policy: POLICY });
  assert.equal(moved.ok, false);
  assert.equal(moved.reason, 'moving-tip');
  assert.equal(moved.error.code, 'UNAVAILABLE');
});

test('L05-2 verifyHashlessApprovalNonceProof strictly refuses value-moving actions (fund/release/refund)', () => {
  const bHash = n => h(`l05-b-${n}`);
  const consumerHash = h('other-consumer');
  for (const [action, expectedEscrowState, data] of [
    ['fund', 'absent', FUND_DATA],
    ['release', 'funded', RELEASE_DATA],
    ['refund', 'funded', REFUND_DATA],
  ]) {
    const intent = makeV2Intent(
      { action, expectedEscrowState, state: 'broadcast-unknown', submission: { chain: 'evm', hash: null, nonce: '4' } },
      { data, value: action === 'fund' ? '1000' : '0' },
    );
    const res = verifyHashlessApprovalNonceProof({
      intent,
      chainId: CHAIN_ID,
      latestHead: { number: '15', hash: bHash('15') },
      finalizedHead: { number: '14', hash: bHash('14') },
      canonicalBlockHashes: { 12: bHash('12'), 14: bHash('14'), 15: bHash('15') },
      consumingTransaction: { hash: consumerHash, from: ACCOUNT, to: ACCOUNT, nonce: '4', input: '0x', value: '0', blockNumber: '12', blockHash: bHash('12'), transactionIndex: '0' },
      consumingReceipt: { transactionHash: consumerHash, blockNumber: '12', blockHash: bHash('12'), status: 'success', transactionIndex: '0', from: ACCOUNT, to: ACCOUNT },
      accountLatestNonce: '5',
      policy: POLICY,
    });
    assert.equal(res.ok, false, `${action} must be refused`);
    assert.equal(res.error.code, 'INVALID_INPUT');
    assert.equal(res.reason, 'value-moving-action-refused');
    assert.equal(res.mayAutoResubmit, false);
    assert.equal(res.sendMarkedAtPreserved, true);
  }
});

test('L05-2 proves hashless approval superseded vs executed vs reverted and enforces allowance/escrow consistency', () => {
  const bHash = n => h(`l05-ok-${n}`);
  const approval = makeV2Intent(
    { action: 'approve', expectedEscrowState: 'absent', state: 'broadcast-unknown', submission: { chain: 'evm', hash: null, nonce: '4' } },
    { to: TOKEN, data: APPROVE_DATA, value: '0' },
  );
  const baseProof = {
    intent: approval,
    chainId: CHAIN_ID,
    latestHead: { number: '15', hash: bHash('15') },
    finalizedHead: { number: '14', hash: bHash('14') },
    canonicalBlockHashes: { 12: bHash('12'), 14: bHash('14'), 15: bHash('15') },
    accountLatestNonce: '5',
    policy: POLICY,
    escrowObservation: {
      binding: BINDING,
      generation: 0,
      requestSequence: 1,
      anchor: { height: '15', hash: bHash('15') },
      state: 'absent',
      finality: 'finalized',
      observedAt: 2000,
    },
    finalizedEscrowState: 'absent',
  };

  // 1. Different finalized tx consumed (from, nonce) -> decisively superseded.
  const otherHash = h('cancel-tx');
  const superseded = verifyHashlessApprovalNonceProof({
    ...baseProof,
    consumingTransaction: { hash: otherHash, from: ACCOUNT, to: ACCOUNT, nonce: '4', input: '0x', value: '0', blockNumber: '12', blockHash: bHash('12'), transactionIndex: '0' },
    consumingReceipt: { transactionHash: otherHash, blockNumber: '12', blockHash: bHash('12'), status: 'success', transactionIndex: '0', from: ACCOUNT, to: ACCOUNT },
    allowanceCheck: { tokenAddress: TOKEN, owner: ACCOUNT, spender: ESCROW, observedAllowance: '0', observedAtBlock: '12' },
  });
  assert.equal(superseded.ok, true, JSON.stringify(superseded));
  assert.equal(superseded.value.outcome, 'superseded-by-other-tx');
  assert.equal(superseded.value.provenSuperseded, true);
  assert.equal(superseded.value.provenNeverIncluded, true);
  assert.equal(superseded.value.derivedIntentState, 'failed');
  assert.equal(superseded.value.discoveredHash, null);
  assert.equal(superseded.value.originalSendMarkedAt, 1100);
  assert.equal(superseded.value.allowanceSufficientForIntent, false);
  assert.equal(superseded.value.mayAutoResubmit, false);

  // 2. Exact same approval tx actually succeeded -> NOT superseded; discovers hash and finalizes.
  const sameHash = h('actual-approve-tx');
  const executed = verifyHashlessApprovalNonceProof({
    ...baseProof,
    consumingTransaction: { hash: sameHash, from: ACCOUNT, to: TOKEN, nonce: '4', input: APPROVE_DATA, value: '0', blockNumber: '12', blockHash: bHash('12'), transactionIndex: '0' },
    consumingReceipt: { transactionHash: sameHash, blockNumber: '12', blockHash: bHash('12'), status: 'success', transactionIndex: '0', from: ACCOUNT, to: TOKEN },
    allowanceCheck: { tokenAddress: TOKEN, owner: ACCOUNT, spender: ESCROW, observedAllowance: '1000', observedAtBlock: '12' },
  });
  assert.equal(executed.ok, true, JSON.stringify(executed));
  assert.equal(executed.value.outcome, 'executed-same-approval');
  assert.equal(executed.value.provenSuperseded, false);
  assert.equal(executed.value.derivedIntentState, 'finalized');
  assert.equal(executed.value.discoveredHash, sameHash);
  assert.equal(executed.value.allowanceSufficientForIntent, true);

  // 3. Exact same approval succeeded at block 12 with escrow still absent, yet allowance at block 12 is 0 -> contradiction!
  const badAllowance = verifyHashlessApprovalNonceProof({
    ...baseProof,
    consumingTransaction: { hash: sameHash, from: ACCOUNT, to: TOKEN, nonce: '4', input: APPROVE_DATA, value: '0', blockNumber: '12', blockHash: bHash('12'), transactionIndex: '0' },
    consumingReceipt: { transactionHash: sameHash, blockNumber: '12', blockHash: bHash('12'), status: 'success', transactionIndex: '0', from: ACCOUNT, to: TOKEN },
    allowanceCheck: { tokenAddress: TOKEN, owner: ACCOUNT, spender: ESCROW, observedAllowance: '0', observedAtBlock: '12' },
  });
  assert.equal(badAllowance.ok, false);
  assert.equal(badAllowance.reason, 'allowance-contradiction');

  // 4. Spender mismatch in allowanceCheck fails closed.
  const wrongSpender = verifyHashlessApprovalNonceProof({
    ...baseProof,
    consumingTransaction: { hash: otherHash, from: ACCOUNT, to: ACCOUNT, nonce: '4', input: '0x', value: '0', blockNumber: '12', blockHash: bHash('12'), transactionIndex: '0' },
    consumingReceipt: { transactionHash: otherHash, blockNumber: '12', blockHash: bHash('12'), status: 'success', transactionIndex: '0', from: ACCOUNT, to: ACCOUNT },
    allowanceCheck: { tokenAddress: TOKEN, owner: ACCOUNT, spender: OTHER, observedAllowance: '0', observedAtBlock: '12' },
  });
  assert.equal(wrongSpender.ok, false);
  assert.equal(wrongSpender.reason, 'allowance-mismatch');

  // 5. Exact same approval reverted -> reverted-same-approval.
  const reverted = verifyHashlessApprovalNonceProof({
    ...baseProof,
    consumingTransaction: { hash: sameHash, from: ACCOUNT, to: TOKEN, nonce: '4', input: APPROVE_DATA, value: '0', blockNumber: '12', blockHash: bHash('12'), transactionIndex: '0' },
    consumingReceipt: { transactionHash: sameHash, blockNumber: '12', blockHash: bHash('12'), status: 'reverted', transactionIndex: '0', from: ACCOUNT, to: TOKEN },
  });
  assert.equal(reverted.ok, true, JSON.stringify(reverted));
  assert.equal(reverted.value.outcome, 'reverted-same-approval');
  assert.equal(reverted.value.provenSuperseded, false);
  assert.equal(reverted.value.derivedIntentState, 'failed');
  assert.equal(reverted.value.discoveredHash, sameHash);

  // 6. Restored backup unmarked v2 approval (originProfileId !== activeProfileId) is accepted as restoredPossiblySent;
  //    active-profile unmarked v2 approval is refused as unmarked-local-preparation.
  const unmarked = makeV2Intent(
    { action: 'approve', expectedEscrowState: 'absent', state: 'failed', sendMarkedAt: null, submission: { chain: 'evm', hash: null, nonce: '4' } },
    { to: TOKEN, data: APPROVE_DATA, value: '0' },
  );
  const localRefused = verifyHashlessApprovalNonceProof({
    ...baseProof,
    intent: unmarked,
    activeProfileId: PROFILE_A,
    consumingTransaction: { hash: otherHash, from: ACCOUNT, to: ACCOUNT, nonce: '4', input: '0x', value: '0', blockNumber: '12', blockHash: bHash('12'), transactionIndex: '0' },
    consumingReceipt: { transactionHash: otherHash, blockNumber: '12', blockHash: bHash('12'), status: 'success', transactionIndex: '0', from: ACCOUNT, to: ACCOUNT },
  });
  assert.equal(localRefused.ok, false);
  assert.equal(localRefused.reason, 'unmarked-local-preparation');

  const restoredOk = verifyHashlessApprovalNonceProof({
    ...baseProof,
    intent: unmarked,
    activeProfileId: PROFILE_B,
    consumingTransaction: { hash: otherHash, from: ACCOUNT, to: ACCOUNT, nonce: '4', input: '0x', value: '0', blockNumber: '12', blockHash: bHash('12'), transactionIndex: '0' },
    consumingReceipt: { transactionHash: otherHash, blockNumber: '12', blockHash: bHash('12'), status: 'success', transactionIndex: '0', from: ACCOUNT, to: ACCOUNT },
  });
  assert.equal(restoredOk.ok, true, JSON.stringify(restoredOk));
  assert.equal(restoredOk.value.restoredPossiblySent, true);
  assert.equal(restoredOk.value.provenSuperseded, true);
  assert.equal(restoredOk.value.originalSendMarkedAt, null);
});

test('L01-1 handles contract-creation replacement (to: null) as conflicting-nonce-replacement and rejects hostile AbortSignal without getter calls', async () => {
  const orig = makeV2Intent();
  const deployHash = h('contract-deploy-tx');
  const base = makeEvidence({ candidateHash: deployHash });
  const deployed = verifyExternalReplacement({
    intent: orig,
    candidateHash: deployHash,
    policy: POLICY,
    evidence: {
      ...base,
      transaction: { ...base.transaction, to: null, input: '0x60806040', value: '0' },
      receipt: { ...base.receipt, to: null },
      escrowObservation: { ...base.escrowObservation, state: 'absent' },
      finalizedEscrowState: 'absent',
    },
  });
  assert.equal(deployed.ok, true, JSON.stringify(deployed));
  assert.equal(deployed.value.classification, 'conflicting-nonce-replacement');
  assert.equal(deployed.value.finalityProof.to, null);
  assert.equal(deployed.value.mayAutoResubmit, false);

  let signalCalls = 0;
  const hostileSig = {};
  Object.defineProperty(hostileSig, 'aborted', { get() { signalCalls++; throw new Error('SECRET_SIG'); } });
  const res = await adoptExternalReplacement({
    intent: orig,
    candidateHash: deployHash,
    policy: POLICY,
    signal: hostileSig,
    reader: {
      chainId: async () => { throw new Error('must not be called'); },
      head: async () => { throw new Error('must not be called'); },
      blockHashAt: async () => { throw new Error('must not be called'); },
      transactionCount: async () => { throw new Error('must not be called'); },
      transaction: async () => { throw new Error('must not be called'); },
      receipt: async () => { throw new Error('must not be called'); },
      escrowState: async () => { throw new Error('must not be called'); },
      escrowObservation: async () => { throw new Error('must not be called'); },
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'INVALID_INPUT');
  assert.equal(signalCalls, 0);
  assert.doesNotMatch(JSON.stringify(res), /SECRET_SIG/);
});

