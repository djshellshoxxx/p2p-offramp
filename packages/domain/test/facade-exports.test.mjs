import test from 'node:test';
import assert from 'node:assert/strict';
import * as domainIndex from '../index.ts';
import * as domainLocalnet from '../localnet.ts';
import * as storageIndex from '../../storage/index.ts';
import * as solanaLocalnet from '../../chain-solana/localnet.ts';

test('packages/domain/index.ts re-exports payment-evidence, deferred-payout, and cross-chain-model APIs', () => {
  const expectedFunctions = [
    // payment-evidence.ts
    'redactSensitivePii',
    'evaluatePaymentDeadlineEligibility',
    'createPaymentRiskAcknowledgment',
    'verifyPaymentRiskAcknowledgment',
    'createLocalPaymentEvidenceRecord',
    'verifyLocalPaymentEvidenceRecord',
    'buildPublicEvidenceSummary',
    'evaluateOptionalPaymentProof',
    'recoverManualSettlementState',
    // deferred-payout.ts
    'expectedWithdrawCalldata',
    'reconcileDeferredPayout',
    'verifyUnsignedWithdrawalPlan',
    // cross-chain-model.ts
    'parseCanonicalChainIdentity',
    'chainIdentityFromNetwork',
    'sameCanonicalChain',
    'parseCanonicalAssetIdentity',
    'assetIdentityFromNetwork',
    'canonicalAssetKey',
    'sameCanonicalAsset',
    'normalizeEvmTradeTerms',
    'normalizeSolanaTradeTerms',
    'compareCanonicalTradeTerms',
    'settlementModelForChain',
    'createEvmFinalityModel',
    'createSolanaFinalityModel',
    'evaluateEvmBlockFinality',
    'evaluateSolanaSlotFinality',
    'normalizeCrossChainTransactionRecord',
    'mapChainErrorSemantics',
  ];
  for (const name of expectedFunctions) {
    assert.equal(typeof domainIndex[name], 'function', `domainIndex.${name}`);
  }
  const expectedConstants = [
    'PAYMENT_EVIDENCE_LIMITS',
    'PAYMENT_EVIDENCE_NON_AUTHORITY',
    'WITHDRAW_FUNCTION_SELECTOR',
    'EVM_ZERO_ADDRESS',
    'SOLANA_SYSTEM_PROGRAM_ID',
    'SOLANA_SPL_TOKEN_PROGRAM_ID',
    'SOLANA_TOKEN_2022_PROGRAM_ID',
    'SOLANA_WRAPPED_SOL_MINTS',
    'CROSS_CHAIN_TX_RECORD_VERSION',
    'SOLANA_MIN_LANDING_MARGIN_SECONDS',
    'SOLANA_DEFAULT_FINALIZED_LAG_SLOTS',
    'SOLANA_DEFAULT_BLOCKHASH_VALIDITY_BLOCKS',
    'SOLANA_DEFAULT_RELEASE_MARGIN_SECONDS',
  ];
  for (const name of expectedConstants) {
    assert.notEqual(domainIndex[name], undefined, `domainIndex.${name}`);
  }

  // Functional facade smoke checks
  assert.equal(domainIndex.PAYMENT_EVIDENCE_NON_AUTHORITY.establishesFiatReceipt, false);
  assert.equal(domainIndex.redactSensitivePii('Send to alice@example.com'), 'Send to [REDACTED_EMAIL]');
  const deadline = domainIndex.evaluatePaymentDeadlineEligibility({
    escrowExpirySeconds: '1700003600',
    chainTimeSeconds: '1700000000',
  });
  assert.equal(deadline.ok, true);
  assert.equal(deadline.value.state, 'before-payment-deadline');

  assert.equal(domainIndex.WITHDRAW_FUNCTION_SELECTOR, 'f940e385');
  assert.match(
    domainIndex.expectedWithdrawCalldata(`0x${'1'.repeat(40)}`, domainIndex.EVM_ZERO_ADDRESS),
    /^0xf940e385[0-9a-f]{128}$/,
  );

  const evmChain = domainIndex.parseCanonicalChainIdentity('eip155:31337');
  assert.equal(evmChain.ok, true);
  assert.equal(evmChain.value.chain, 'evm');
  assert.equal(domainIndex.settlementModelForChain('evm').kind, 'evm-single-step-with-pull-credit');
  assert.equal(domainIndex.settlementModelForChain('solana').kind, 'solana-two-step-decision-then-payout');
});

test('packages/domain/localnet.ts re-exports tx-replacement and reorg-reconciliation APIs', () => {
  const expectedFunctions = [
    // tx-replacement.ts
    'verifyExternalReplacement',
    'adoptExternalReplacement',
    'verifyHashlessApprovalNonceProof',
    // reorg-reconciliation.ts
    'analyzeReconciliation',
    'resolveCrossTabCasConflict',
    'arbitrateConcurrentMarkSending',
    'evaluatePostReloadReconciliation',
  ];
  for (const name of expectedFunctions) {
    assert.equal(typeof domainLocalnet[name], 'function', `domainLocalnet.${name}`);
  }
  assert.equal(domainLocalnet.RELEASE_ENABLED, 0);

  // Fail-closed smoke checks through facade
  const invalidReplacement = domainLocalnet.verifyExternalReplacement(null);
  assert.equal(invalidReplacement.ok, false);
  assert.equal(invalidReplacement.mayAutoResubmit, false);
  assert.equal(invalidReplacement.sendMarkedAtPreserved, true);

  const invalidReorg = domainLocalnet.analyzeReconciliation(null);
  assert.equal(invalidReorg.ok, false);
  assert.equal(invalidReorg.mayAutoResubmit, false);
  assert.equal(invalidReorg.sendMarkedAtPreserved, true);

  const postReload = domainLocalnet.evaluatePostReloadReconciliation([], 'a'.repeat(32));
  assert.equal(postReload.ok, true);
  assert.equal(postReload.value.requiresNativeReconciliation, false);
  assert.equal(postReload.value.mayAutoResubmit, false);
});

test('packages/storage/index.ts re-exports recovery-slot single-flight coordination primitives', () => {
  for (const name of [
    'claimRecoverySlotLease',
    'claimRecoverySlot',
    'isRecoverySlotHeld',
    'currentRecoverySlotEpoch',
  ]) {
    assert.equal(typeof storageIndex[name], 'function', `storageIndex.${name}`);
  }

  assert.equal(storageIndex.isRecoverySlotHeld(), false);
  const beforeEpoch = storageIndex.currentRecoverySlotEpoch();
  const lease = storageIndex.claimRecoverySlotLease();
  assert.ok(lease);
  try {
    assert.equal(lease.epoch, beforeEpoch + 1);
    assert.equal(lease.isCurrent(), true);
    assert.equal(storageIndex.isRecoverySlotHeld(), true);
    assert.equal(storageIndex.claimRecoverySlotLease(), undefined);
    assert.equal(storageIndex.claimRecoverySlot(), undefined);
  } finally {
    lease.release();
  }
  assert.equal(lease.isCurrent(), false);
  assert.equal(storageIndex.isRecoverySlotHeld(), false);
});

test('packages/chain-solana/localnet.ts re-exports SPL funding, review, recovery, and peer-port preparation APIs', () => {
  const expectedFunctions = [
    // spl-funding-source.ts
    'assessSplFundingSource',
    // spl-funding-contract.ts
    'hashSplFundingProposalBytes',
    'deriveSplTradeAddresses',
    'createSplFundingProposal',
    'parseSplFundingProposal',
    'parseSplFundingProposalBytes',
    'encodeSplFundingProposal',
    'verifySplFundingProposalForTrade',
    'verifySplDerivations',
    'checkSplBlockhashValidity',
    'assertSplBlockhashValid',
    'verifyPreparedSplTransaction',
    // spl-funding-review.ts
    'formatSplBaseUnits',
    'decodeFundSplMessage',
    'decodeUnsignedFundSplTransaction',
    'splMintObservationFromRaw',
    'splSourceObservationFromAccount',
    'projectSplFundingReview',
    // spl-recovery.ts
    'createSplRecoveryDocument',
    'parseSplRecoveryDocument',
    'parseSplRecoveryDocumentBytes',
    'encodeSplRecoveryDocument',
    'splRecoveryRegistry',
    'splRecoveryBinding',
    'bindSplRecoveryTrade',
    'toBaseRecoveryDocument',
    'fromBaseRecoveryDocument',
    'verifyOriginalRecipientAta',
    'verifySplRecoveryPayoutMessage',
    'classifySplRecoveryIntent',
    'assessSplJournalCompatibility',
    // peer-port-contract.ts
    'isSolanaPeerVerifiedEvidence',
    'parseSolanaPeerAcceptanceWire',
    'parseSolanaPeerEnvelope',
    'encodeSolanaPeerEnvelope',
    'verifySolanaPeerEnvelope',
    'createSolanaPeerAcceptancePorts',
    'solanaPeerRoleLabel',
    'summarizeSolanaPeerAcceptanceStatus',
  ];
  for (const name of expectedFunctions) {
    assert.equal(typeof solanaLocalnet[name], 'function', `solanaLocalnet.${name}`);
  }
  const expectedConstants = [
    'SOLANA_SPL_FUNDING_PROPOSAL_FORMAT',
    'SOLANA_SPL_PROPOSAL_HASH_DOMAIN',
    'SOLANA_SPL_PROPOSAL_VERSION',
    'MAX_SOLANA_SPL_PROPOSAL_BYTES',
    'SOLANA_SPL_RECOVERY_FORMAT',
    'SOLANA_SPL_RECOVERY_VERSION',
    'MAX_SPL_RECOVERY_DOCUMENT_BYTES',
    'SOLANA_PEER_ENVELOPE_FORMAT',
    'SOLANA_PEER_ENVELOPE_VERSION',
    'SOLANA_PEER_SIGNATURE_BYTES',
    'MAX_SOLANA_PEER_ENVELOPE_BYTES',
    'MAX_SOLANA_OFFER_TERMS_BYTES',
    'MAX_SOLANA_MESSAGE_LIFETIME_SECONDS',
    'SOLANA_PEER_ACCEPT_HORIZON_SECONDS',
    'SOLANA_BOTH_VERIFIED_LABEL',
  ];
  for (const name of expectedConstants) {
    assert.notEqual(solanaLocalnet[name], undefined, `solanaLocalnet.${name}`);
  }

  // Functional facade smoke checks (read-only/pure)
  assert.equal(solanaLocalnet.formatSplBaseUnits('1234567', 6), '1.234567');
  assert.equal(solanaLocalnet.assessSplFundingSource(null, null).ok, false);
  assert.equal(solanaLocalnet.parseSplFundingProposal(null).ok, false);
  assert.equal(solanaLocalnet.parseSolanaPeerEnvelope('not-json').ok, false);
  assert.equal(solanaLocalnet.isSolanaPeerVerifiedEvidence({}), false);
});
