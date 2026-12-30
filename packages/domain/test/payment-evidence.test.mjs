import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PAYMENT_EVIDENCE_NON_AUTHORITY,
  buildPublicEvidenceSummary,
  createLocalPaymentEvidenceRecord,
  createPaymentRiskAcknowledgment,
  evaluateOptionalPaymentProof,
  evaluatePaymentDeadlineEligibility,
  recoverManualSettlementState,
  redactSensitivePii,
  verifyLocalPaymentEvidenceRecord,
  verifyPaymentRiskAcknowledgment,
} from '../src/payment-evidence.ts';

const TERMS_A = 'aa'.repeat(32);
const TERMS_B = 'bb'.repeat(32);
const ARTIFACT_HASH = 'cc'.repeat(32);
const PROOF_REF_HASH = 'dd'.repeat(32);
const ALL_RISKS = {
  noArbitrationOrDisputePath: true,
  fiatIrreversibilityUnverifiedByApp: true,
  counterpartyRiskAccepted: true,
  screenshotsAndMessagesNotProof: true,
};

const ok = res => {
  assert.equal(res.ok, true, JSON.stringify(res));
  return res.value;
};
const err = (res, code) => {
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.error.code, code);
};

test('evaluatePaymentDeadlineEligibility strictly distinguishes all three deadline phases and conservative device clock', () => {
  // escrowExpiry = 3600, default buffer = 900 -> paymentDeadline = 2700
  const before = ok(evaluatePaymentDeadlineEligibility({
    escrowExpirySeconds: '3600',
    chainTimeSeconds: '2699',
  }));
  assert.equal(before.state, 'before-payment-deadline');
  assert.equal(before.paymentDeadlineSeconds, '2700');
  assert.equal(before.secondsUntilPaymentDeadline, '1');
  assert.equal(before.secondsUntilEscrowExpiry, '901');
  assert.equal(before.buyerMayInitiatePayment, true);
  assert.equal(before.sellerMayReleaseBeforeExpiry, true);
  assert.equal(before.refundEligibleOnChain, false);
  assert.deepEqual(before.nonAuthority, PAYMENT_EVIDENCE_NON_AUTHORITY);

  // Exact payment deadline boundary -> post-payment-deadline-before-escrow-expiry
  const postCutoff = ok(evaluatePaymentDeadlineEligibility({
    escrowExpirySeconds: '3600',
    chainTimeSeconds: '2700',
  }));
  assert.equal(postCutoff.state, 'post-payment-deadline-before-escrow-expiry');
  assert.equal(postCutoff.buyerMayInitiatePayment, false);
  assert.equal(postCutoff.sellerMayReleaseBeforeExpiry, true);
  assert.equal(postCutoff.refundEligibleOnChain, false);
  assert.equal(postCutoff.secondsUntilPaymentDeadline, '0');
  assert.equal(postCutoff.secondsUntilEscrowExpiry, '900');

  // Last second before escrow expiry -> seller still eligible to release, refund not yet eligible
  const lastSec = ok(evaluatePaymentDeadlineEligibility({
    escrowExpirySeconds: '3600',
    chainTimeSeconds: '3599',
  }));
  assert.equal(lastSec.state, 'post-payment-deadline-before-escrow-expiry');
  assert.equal(lastSec.sellerMayReleaseBeforeExpiry, true);
  assert.equal(lastSec.refundEligibleOnChain, false);

  // Exact escrow expiry -> escrow-expired-refund-eligible
  const expired = ok(evaluatePaymentDeadlineEligibility({
    escrowExpirySeconds: '3600',
    chainTimeSeconds: '3600',
  }));
  assert.equal(expired.state, 'escrow-expired-refund-eligible');
  assert.equal(expired.buyerMayInitiatePayment, false);
  assert.equal(expired.sellerMayReleaseBeforeExpiry, false);
  assert.equal(expired.refundEligibleOnChain, true);
  assert.equal(expired.secondsUntilEscrowExpiry, '0');

  // Faster device clock tightens buyer payment cutoff, but NEVER triggers on-chain escrow expiry!
  const tightened = ok(evaluatePaymentDeadlineEligibility({
    escrowExpirySeconds: '3600',
    chainTimeSeconds: '2500',
    deviceTimeSeconds: '4000',
  }));
  assert.equal(tightened.state, 'post-payment-deadline-before-escrow-expiry');
  assert.equal(tightened.buyerMayInitiatePayment, false);
  assert.equal(tightened.sellerMayReleaseBeforeExpiry, true);
  assert.equal(tightened.refundEligibleOnChain, false);

  // Slower device clock NEVER relaxes a passed chain payment deadline!
  const cannotRelax = ok(evaluatePaymentDeadlineEligibility({
    escrowExpirySeconds: '3600',
    chainTimeSeconds: '2750',
    deviceTimeSeconds: '1000',
  }));
  assert.equal(cannotRelax.state, 'post-payment-deadline-before-escrow-expiry');
  assert.equal(cannotRelax.buyerMayInitiatePayment, false);

  // Invalid cutoffs rejected
  err(evaluatePaymentDeadlineEligibility({ escrowExpirySeconds: '3600', chainTimeSeconds: '100', paymentDeadlineSeconds: '3600' }), 'INVALID_INPUT');
  err(evaluatePaymentDeadlineEligibility({ escrowExpirySeconds: '3600', chainTimeSeconds: '100', paymentCutoffBufferSeconds: 899 }), 'INVALID_INPUT');
});

test('explicit payment-risk acknowledgment is bound to exact termsHash, tradeId, and role and is non-reusable across trades', async () => {
  const ack = ok(await createPaymentRiskAcknowledgment({
    termsHash: TERMS_A,
    tradeId: TERMS_A,
    role: 'buyer',
    acknowledgedAtSeconds: '2000',
    risks: ALL_RISKS,
  }));
  assert.equal(ack.nonReusableAcrossTrades, true);
  assert.deepEqual(ack.nonAuthority, PAYMENT_EVIDENCE_NON_AUTHORITY);
  assert.equal(Object.isFrozen(ack), true);

  // Valid for exact same trade + role
  ok(await verifyPaymentRiskAcknowledgment(ack, { termsHash: TERMS_A, tradeId: TERMS_A, role: 'buyer' }));

  // Refused for different termsHash / tradeId (non-reusable across trades!)
  err(await verifyPaymentRiskAcknowledgment(ack, { termsHash: TERMS_B, tradeId: TERMS_B, role: 'buyer' }), 'CONFLICT');
  err(await verifyPaymentRiskAcknowledgment(ack, { termsHash: TERMS_A, tradeId: TERMS_B, role: 'buyer' }), 'CONFLICT');

  // Refused for swapped role (buyer ack cannot authorize seller workflow!)
  err(await verifyPaymentRiskAcknowledgment(ack, { termsHash: TERMS_A, tradeId: TERMS_A, role: 'seller' }), 'CONFLICT');

  // Refused on tampered timestamp or tampered non-authority flag
  err(await verifyPaymentRiskAcknowledgment({ ...ack, acknowledgedAtSeconds: '2001' }, { termsHash: TERMS_A, tradeId: TERMS_A, role: 'buyer' }), 'INTEGRITY_FAILURE');
  err(await verifyPaymentRiskAcknowledgment({
    ...ack,
    nonAuthority: { ...PAYMENT_EVIDENCE_NON_AUTHORITY, establishesFiatReceipt: true },
  }, { termsHash: TERMS_A, tradeId: TERMS_A, role: 'buyer' }), 'INTEGRITY_FAILURE');

  // Missing any mandatory risk acceptance refuses creation
  err(await createPaymentRiskAcknowledgment({
    termsHash: TERMS_A,
    tradeId: TERMS_A,
    role: 'buyer',
    acknowledgedAtSeconds: '2000',
    risks: { ...ALL_RISKS, screenshotsAndMessagesNotProof: false },
  }), 'UNAUTHORIZED');
});

test('privacy-preserving local evidence binds cryptographically to termsHash+tradeId+createdAt and strips/redacts raw PII from public summaries', async () => {
  const rawNote = 'Sent via SEPA from alice.smith@bank.example IBAN DE89370400440532013000 phone +1 (416) 555-0199 card 4532-1111-2222-3333 handle $alicepay';
  const rawRef = 'WIRE-REF-9988776655';

  const record = ok(await createLocalPaymentEvidenceRecord({
    termsHash: TERMS_A,
    tradeId: TERMS_A,
    role: 'buyer',
    kind: 'payment-reference',
    createdAtSeconds: '2100',
    paymentReference: rawRef,
    artifactSha256: ARTIFACT_HASH,
    note: rawNote,
    counterpartyRailHint: 'sepa',
  }));

  assert.deepEqual(record.nonAuthority, {
    establishesFiatReceipt: false,
    establishesIrreversibility: false,
    grantsArbitrationAuthority: false,
    overridesChainState: false,
    overridesSellerReleaseAuthority: false,
  });
  ok(await verifyLocalPaymentEvidenceRecord(record, { termsHash: TERMS_A, tradeId: TERMS_A }));

  // Cross-trade reuse rejected
  err(await verifyLocalPaymentEvidenceRecord(record, { termsHash: TERMS_B, tradeId: TERMS_B }), 'CONFLICT');

  // Tampering with note, reference, timestamp, or nonAuthority fails integrity
  err(await verifyLocalPaymentEvidenceRecord({
    ...record,
    privateLocalFields: { ...record.privateLocalFields, paymentReference: 'WIRE-REF-TAMPERED' },
  }, { termsHash: TERMS_A, tradeId: TERMS_A }), 'INTEGRITY_FAILURE');
  err(await verifyLocalPaymentEvidenceRecord({
    ...record,
    createdAtSeconds: '2101',
  }, { termsHash: TERMS_A, tradeId: TERMS_A }), 'INTEGRITY_FAILURE');

  // Default public summary strips ALL raw references and notes completely
  const summary = ok(buildPublicEvidenceSummary(record));
  const summaryJson = JSON.stringify(summary);
  assert.equal(summary.piiStripped, true);
  assert.equal(summary.hasPaymentReference, true);
  assert.equal(summary.hasArtifactHash, true);
  assert.equal(summary.hasNote, true);
  assert.equal(summary.redactedNotePreview, null);
  assert.doesNotMatch(summaryJson, /WIRE-REF-9988776655|alice\.smith|DE89370400440532013000|555-0199|4532|alicepay/);
  assert.deepEqual(summary.nonAuthority, PAYMENT_EVIDENCE_NON_AUTHORITY);

  // Opt-in redacted preview strips emails, IBANs, phone/card numbers, and handles
  const withPreview = ok(buildPublicEvidenceSummary(record, { includeRedactedPreview: true }));
  assert.ok(typeof withPreview.redactedNotePreview === 'string');
  assert.doesNotMatch(withPreview.redactedNotePreview, /alice\.smith|DE89370400440532013000|555-0199|4532|alicepay|WIRE-REF/);

  const redacted = redactSensitivePii(rawNote);
  assert.match(redacted, /\[REDACTED_EMAIL\]/);
  assert.match(redacted, /\[REDACTED_IBAN\]/);
  assert.match(redacted, /\[REDACTED_NUMBER\]/);
  assert.match(redacted, /\[REDACTED_HANDLE\]/);
});

test('manual settlement workflow works 100% independently with zero proof providers and progresses through all phases', async () => {
  const buyerAck = ok(await createPaymentRiskAcknowledgment({
    termsHash: TERMS_A, tradeId: TERMS_A, role: 'buyer', acknowledgedAtSeconds: '2000', risks: ALL_RISKS,
  }));
  const sellerAck = ok(await createPaymentRiskAcknowledgment({
    termsHash: TERMS_A, tradeId: TERMS_A, role: 'seller', acknowledgedAtSeconds: '2010', risks: ALL_RISKS,
  }));
  const buyerNote = ok(await createLocalPaymentEvidenceRecord({
    termsHash: TERMS_A, tradeId: TERMS_A, role: 'buyer', kind: 'payment-reference',
    createdAtSeconds: '2100', paymentReference: 'INTERAC-445566', note: 'Paid from bob@example.org',
  }));

  // Step 1: Unfinalized or absent escrow -> awaiting-finalized-escrow (even if buyer attached notes!)
  const unfinalized = ok(await recoverManualSettlementState({
    termsHash: TERMS_A, tradeId: TERMS_A, role: 'buyer', escrowExpirySeconds: '3600',
    chain: { tradeId: TERMS_A, state: 'funded', finality: 'confirmed', health: 'fresh', chainTimeSeconds: '2200' },
    localAcknowledgment: buyerAck,
    localEvidenceRecords: [buyerNote],
  }));
  assert.equal(unfinalized.phase, 'awaiting-finalized-escrow');
  assert.equal(unfinalized.paymentInstructionsVisible, false);
  assert.equal(unfinalized.advisoryProof.providerConfigured, false);
  assert.equal(unfinalized.manualWorkflowIndependent, true);

  // Step 2: Finalized funded escrow, no risk acknowledgment yet -> instructions-presented
  const presented = ok(await recoverManualSettlementState({
    termsHash: TERMS_A, tradeId: TERMS_A, role: 'buyer', escrowExpirySeconds: '3600',
    chain: { tradeId: TERMS_A, state: 'funded', finality: 'finalized', health: 'fresh', chainTimeSeconds: '2200' },
    localAcknowledgment: null,
    localEvidenceRecords: [],
  }));
  assert.equal(presented.phase, 'instructions-presented');
  assert.equal(presented.paymentInstructionsVisible, true);
  assert.equal(presented.localAcknowledgmentValid, false);

  // Step 3: Risk acknowledged before payment deadline -> risk-acknowledged-awaiting-payment
  const acked = ok(await recoverManualSettlementState({
    termsHash: TERMS_A, tradeId: TERMS_A, role: 'buyer', escrowExpirySeconds: '3600',
    chain: { tradeId: TERMS_A, state: 'funded', finality: 'finalized', health: 'fresh', chainTimeSeconds: '2200' },
    localAcknowledgment: buyerAck,
    localEvidenceRecords: [buyerNote],
  }));
  assert.equal(acked.phase, 'risk-acknowledged-awaiting-payment');
  assert.equal(acked.paymentInstructionsVisible, true);
  assert.equal(acked.publicEvidenceSummaries.length, 1);
  assert.doesNotMatch(JSON.stringify(acked.publicEvidenceSummaries), /INTERAC-445566|bob@example\.org/);

  // Step 4: Post-payment-deadline before escrow expiry -> payment-deadline-passed-awaiting-settlement
  const postDeadline = ok(await recoverManualSettlementState({
    termsHash: TERMS_A, tradeId: TERMS_A, role: 'buyer', escrowExpirySeconds: '3600',
    chain: { tradeId: TERMS_A, state: 'funded', finality: 'finalized', health: 'fresh', chainTimeSeconds: '2750' },
    localAcknowledgment: buyerAck,
    localEvidenceRecords: [buyerNote],
  }));
  assert.equal(postDeadline.phase, 'payment-deadline-passed-awaiting-settlement');
  assert.equal(postDeadline.paymentInstructionsVisible, false);

  // Step 5: Seller has NOT independently verified bank receipt -> NOT ready even with buyer evidence!
  const sellerNotVerified = ok(await recoverManualSettlementState({
    termsHash: TERMS_A, tradeId: TERMS_A, role: 'seller', escrowExpirySeconds: '3600',
    chain: { tradeId: TERMS_A, state: 'funded', finality: 'finalized', health: 'fresh', chainTimeSeconds: '2750' },
    localAcknowledgment: sellerAck,
    localEvidenceRecords: [buyerNote],
    sellerIndependentlyVerifiedReceipt: false,
  }));
  assert.equal(sellerNotVerified.sellerReadyForManualRelease, false);
  assert.equal(sellerNotVerified.phase, 'payment-deadline-passed-awaiting-settlement');

  // Step 6: Seller acknowledges risk AND independently verifies external bank account receipt before expiry -> seller-confirmation-ready
  const sellerReady = ok(await recoverManualSettlementState({
    termsHash: TERMS_A, tradeId: TERMS_A, role: 'seller', escrowExpirySeconds: '3600',
    chain: { tradeId: TERMS_A, state: 'funded', finality: 'finalized', health: 'fresh', chainTimeSeconds: '3500' },
    localAcknowledgment: sellerAck,
    localEvidenceRecords: [buyerNote],
    sellerIndependentlyVerifiedReceipt: true,
  }));
  assert.equal(sellerReady.phase, 'seller-confirmation-ready');
  assert.equal(sellerReady.sellerReadyForManualRelease, true);
  assert.equal(sellerReady.authorizesOnChainRelease, false, 'wallet signing remains a separate explicit action');

  // Step 7: Escrow expired -> escrow-expired-refund-eligible even if seller toggles receipt!
  const expired = ok(await recoverManualSettlementState({
    termsHash: TERMS_A, tradeId: TERMS_A, role: 'seller', escrowExpirySeconds: '3600',
    chain: { tradeId: TERMS_A, state: 'funded', finality: 'finalized', health: 'fresh', chainTimeSeconds: '3600' },
    localAcknowledgment: sellerAck,
    localEvidenceRecords: [buyerNote],
    sellerIndependentlyVerifiedReceipt: true,
  }));
  assert.equal(expired.phase, 'escrow-expired-refund-eligible');
  assert.equal(expired.sellerReadyForManualRelease, false);
});

test('interrupted recovery: authoritative chain state ALWAYS wins over local notes and optional advisory proof providers', async () => {
  const buyerAck = ok(await createPaymentRiskAcknowledgment({
    termsHash: TERMS_A, tradeId: TERMS_A, role: 'buyer', acknowledgedAtSeconds: '2000', risks: ALL_RISKS,
  }));
  const sellerAck = ok(await createPaymentRiskAcknowledgment({
    termsHash: TERMS_A, tradeId: TERMS_A, role: 'seller', acknowledgedAtSeconds: '2005', risks: ALL_RISKS,
  }));
  const validEvidence = ok(await createLocalPaymentEvidenceRecord({
    termsHash: TERMS_A, tradeId: TERMS_A, role: 'buyer', kind: 'bank-receipt-hash',
    createdAtSeconds: '2100', artifactSha256: ARTIFACT_HASH,
  }));
  const foreignEvidence = ok(await createLocalPaymentEvidenceRecord({
    termsHash: TERMS_B, tradeId: TERMS_B, role: 'buyer', kind: 'bank-receipt-hash',
    createdAtSeconds: '2100', artifactSha256: ARTIFACT_HASH,
  }));

  // Optional proof provider returning 'matched' and attempting to spoof authority flags
  const matchedProvider = {
    providerId: 'advisory-zk-rail-v1',
    async evaluate() {
      return {
        providerId: 'advisory-zk-rail-v1',
        verdict: 'matched',
        proofReferenceHash: PROOF_REF_HASH,
        evaluatedAtSeconds: '2200',
        // Hostile attempt to assert authority — must be ignored!
        establishesFiatReceipt: true,
        overrideSellerReleaseAuthority: true,
      };
    },
  };

  // 1. Chain says 'refunded' -> ALWAYS wins over buyer payment evidence AND 'matched' proof provider!
  const refunded = ok(await recoverManualSettlementState({
    termsHash: TERMS_A, tradeId: TERMS_A, role: 'buyer', escrowExpirySeconds: '3600',
    chain: { tradeId: TERMS_A, state: 'refunded', finality: 'finalized', health: 'fresh', chainTimeSeconds: '3700' },
    localAcknowledgment: buyerAck,
    localEvidenceRecords: [validEvidence, foreignEvidence],
    optionalProofProvider: matchedProvider,
  }));
  assert.equal(refunded.phase, 'settled-refunded');
  assert.equal(refunded.chainAuthoritative, true);
  assert.equal(refunded.publicEvidenceSummaries.length, 1);
  assert.equal(refunded.ignoredInvalidEvidenceCount, 1);
  assert.equal(refunded.advisoryProof.advisoryVerdict, 'matched');
  assert.equal(refunded.advisoryProof.advisoryOnly, true);
  assert.equal(refunded.advisoryProof.requiredForSettlement, false);
  assert.deepEqual(refunded.advisoryProof.nonAuthority, PAYMENT_EVIDENCE_NON_AUTHORITY);

  // 2. 'matched' proof provider NEVER overrides seller release authority when seller has not verified own bank!
  const cannotForceSeller = ok(await recoverManualSettlementState({
    termsHash: TERMS_A, tradeId: TERMS_A, role: 'seller', escrowExpirySeconds: '3600',
    chain: { tradeId: TERMS_A, state: 'funded', finality: 'finalized', health: 'fresh', chainTimeSeconds: '2300' },
    localAcknowledgment: sellerAck,
    localEvidenceRecords: [validEvidence],
    sellerIndependentlyVerifiedReceipt: false,
    optionalProofProvider: matchedProvider,
  }));
  assert.equal(cannotForceSeller.advisoryProof.advisoryVerdict, 'matched');
  assert.equal(cannotForceSeller.sellerReadyForManualRelease, false);
  assert.notEqual(cannotForceSeller.phase, 'seller-confirmation-ready');

  // 3. Throwing / broken proof provider NEVER blocks seller who independently verified their own bank!
  const brokenProvider = {
    providerId: 'broken-provider',
    async evaluate() { throw new Error('SECRET provider offline'); },
  };
  const sellerUnblocked = ok(await recoverManualSettlementState({
    termsHash: TERMS_A, tradeId: TERMS_A, role: 'seller', escrowExpirySeconds: '3600',
    chain: { tradeId: TERMS_A, state: 'funded', finality: 'finalized', health: 'fresh', chainTimeSeconds: '2300' },
    localAcknowledgment: sellerAck,
    localEvidenceRecords: [validEvidence],
    sellerIndependentlyVerifiedReceipt: true,
    optionalProofProvider: brokenProvider,
  }));
  assert.equal(sellerUnblocked.phase, 'seller-confirmation-ready');
  assert.equal(sellerUnblocked.sellerReadyForManualRelease, true);
  assert.equal(sellerUnblocked.advisoryProof.advisoryVerdict, 'unavailable');
  assert.doesNotMatch(JSON.stringify(sellerUnblocked), /SECRET/);

  // 4. Chain says 'released' -> ALWAYS wins even with zero local ack/evidence and failing provider!
  const released = ok(await recoverManualSettlementState({
    termsHash: TERMS_A, tradeId: TERMS_A, role: 'buyer', escrowExpirySeconds: '3600',
    chain: { tradeId: TERMS_A, state: 'released', finality: 'finalized', health: 'fresh', chainTimeSeconds: '2500' },
    localAcknowledgment: null,
    localEvidenceRecords: [],
    optionalProofProvider: brokenProvider,
  }));
  assert.equal(released.phase, 'settled-released');

  // 5. Reorged chain -> blocked-integrity-conflict!
  const reorged = ok(await recoverManualSettlementState({
    termsHash: TERMS_A, tradeId: TERMS_A, role: 'seller', escrowExpirySeconds: '3600',
    chain: { tradeId: TERMS_A, state: 'funded', finality: 'finalized', health: 'reorged', chainTimeSeconds: '2500' },
    localAcknowledgment: sellerAck,
    localEvidenceRecords: [validEvidence],
    sellerIndependentlyVerifiedReceipt: true,
  }));
  assert.equal(reorged.phase, 'blocked-integrity-conflict');
  assert.equal(reorged.sellerReadyForManualRelease, false);

  // 6. Direct evaluateOptionalPaymentProof default null and hostile provider outputs
  const defaultProof = await evaluateOptionalPaymentProof(null, {
    termsHash: TERMS_A, tradeId: TERMS_A, evidenceBindingDigests: [],
  });
  assert.equal(defaultProof.providerConfigured, false);
  assert.equal(defaultProof.advisoryVerdict, 'none');
  assert.equal(defaultProof.requiredForSettlement, false);

  const malformedProvider = {
    providerId: 'bad-id-mismatch',
    async evaluate() { return { providerId: 'other-id', verdict: 'matched', evaluatedAtSeconds: '2200' }; },
  };
  const badOut = await evaluateOptionalPaymentProof(malformedProvider, {
    termsHash: TERMS_A, tradeId: TERMS_A, evidenceBindingDigests: [],
  });
  assert.equal(badOut.advisoryVerdict, 'invalid-provider-output');
  assert.deepEqual(badOut.nonAuthority, PAYMENT_EVIDENCE_NON_AUTHORITY);
});
