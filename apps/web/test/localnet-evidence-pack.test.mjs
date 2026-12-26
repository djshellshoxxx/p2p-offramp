import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  buildEvidencePack,
  clearTradeEvidenceState,
  computeEvidenceDeadlines,
  createEvidenceEntry,
  detectForbiddenSecretPatterns,
  DISPUTE_EVIDENCE_PACK_FORMAT,
  evaluateDisputeEligibility,
  EVIDENCE_PACK_LIMITS,
  formatCountdownSeconds,
  loadTradeEvidenceState,
  LOCAL_PAYMENT_EVIDENCE_FORMAT,
  PAYMENT_EVIDENCE_NON_AUTHORITY,
  redactPaymentReferencePreview,
  redactSensitiveEvidenceText,
  saveTradeEvidenceState,
  verifyEvidencePackJson,
} from '../src/localnet/evidence-pack.ts';
import { LocalnetEvidencePanel, localnetEvidenceMessages } from '../src/localnet/LocalnetEvidencePanel.tsx';
import { verifyLocalPaymentEvidenceRecord } from '../../../packages/domain/src/payment-evidence.ts';

const TRADE_A = 'ab'.repeat(32);
const TRADE_B = 'cd'.repeat(32);
const RECEIPT_HASH = '12'.repeat(32);

function makeTrade(patch = {}) {
  return {
    settlement: null,
    recipientCredit: null,
    id: TRADE_A,
    sessionId: 'sess-1',
    role: 'buyer',
    restored: false,
    seller: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    buyer: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    assetId: 'eth',
    amountBaseUnits: '10000000000000000',
    fiatCurrency: 'USD',
    fiatMinorUnits: '25000',
    fiatScale: 2,
    canCheckPayment: true,
    payment: null,
    acceptBeforeSeconds: '1700003600',
    escrowExpirySeconds: '1700086400',
    peerAcceptance: 'both-verified',
    manualRiskAcknowledged: true,
    resumption: 'not-required',
    canResume: false,
    canArchive: false,
    chainState: 'funded',
    chainObservedAtMs: 1_700_000_000_000,
    chainFresh: true,
    chainTimeSeconds: '1700000000',
    chainLagSeconds: 0,
    intents: [],
    chatUnavailable: false,
    chatRefusal: null,
    chat: [],
    approval: null,
    tokenReadError: false,
    canApprove: false,
    canFund: false,
    canRelease: false,
    canRefund: false,
    ...patch,
  };
}

function makeMemoryStorage() {
  const map = new Map();
  return {
    map,
    getItem(key) { return map.has(key) ? map.get(key) : null; },
    setItem(key, value) { map.set(key, String(value)); },
    removeItem(key) { map.delete(key); },
  };
}

test('dispute eligibility classifies funded, expired, settled, unresolved, and ineligible trades with strict non-authority invariants', () => {
  const nowMs = 1_700_000_010_000;

  const funded = evaluateDisputeEligibility(makeTrade(), nowMs);
  assert.equal(funded.eligible, true);
  assert.equal(funded.category, 'funded-awaiting-release');
  assert.equal(funded.normalizedTermsHash, TRADE_A);
  assert.equal(funded.arbitrationAvailable, false);
  assert.deepEqual(funded.nonAuthority, PAYMENT_EVIDENCE_NON_AUTHORITY);

  const expiredFunded = evaluateDisputeEligibility(makeTrade({ chainTimeSeconds: '1700086400', canRefund: true }), nowMs);
  assert.equal(expiredFunded.eligible, true);
  assert.equal(expiredFunded.category, 'expired-with-payment-claim');

  const refunded = evaluateDisputeEligibility(makeTrade({ chainState: 'refunded' }), nowMs);
  assert.equal(refunded.eligible, true);
  assert.equal(refunded.category, 'expired-with-payment-claim');

  const released = evaluateDisputeEligibility(makeTrade({ chainState: 'released' }), nowMs);
  assert.equal(released.eligible, true);
  assert.equal(released.category, 'settled-record');

  const unresolved = evaluateDisputeEligibility(makeTrade({
    chainState: null,
    chainFresh: false,
    chainTimeSeconds: null,
    intents: [{ id: 'i1', action: 'fund', state: 'submitted', hash: '0x' + '33'.repeat(32) }],
  }), nowMs);
  assert.equal(unresolved.eligible, true);
  assert.equal(unresolved.category, 'unresolved-chain');

  const withdrawn = evaluateDisputeEligibility(makeTrade({ peerAcceptance: 'withdrawn', chainState: 'absent' }), nowMs);
  assert.equal(withdrawn.eligible, false);
  assert.equal(withdrawn.ineligibleCode, 'CANCELLED_OR_WITHDRAWN');
  assert.equal(withdrawn.arbitrationAvailable, false);

  const uncommitted = evaluateDisputeEligibility(makeTrade({ peerAcceptance: 'seller-verified', chainState: 'absent' }), nowMs);
  assert.equal(uncommitted.eligible, false);
  assert.equal(uncommitted.ineligibleCode, 'UNCOMMITTED_TERMS');

  const absentUnfunded = evaluateDisputeEligibility(makeTrade({ peerAcceptance: 'both-verified', chainState: 'absent' }), nowMs);
  assert.equal(absentUnfunded.eligible, false);
  assert.equal(absentUnfunded.ineligibleCode, 'ABSENT_UNFUNDED');

  const badId = evaluateDisputeEligibility(makeTrade({ id: 'not-a-hash' }), nowMs);
  assert.equal(badId.eligible, false);
  assert.equal(badId.ineligibleCode, 'INVALID_TRADE_ID');
});

test('deadline calculation enforces payment cutoff buffer, monotonic device-clock tightening, and post-expiry refund guidance', () => {
  // Expiry = 1700086400, cutoff = 1700085500 (900s buffer).
  const before = computeEvidenceDeadlines(makeTrade({ chainTimeSeconds: '1700000000' }), 1_700_000_000_000);
  assert.equal(before.state, 'before-payment-deadline');
  assert.equal(before.paymentDeadlineSeconds, '1700085500');
  assert.equal(before.secondsUntilPaymentDeadline, '85500');
  assert.equal(before.secondsUntilEscrowExpiry, '86400');
  assert.equal(before.buyerMayInitiatePayment, true);
  assert.equal(before.sellerMayReleaseBeforeExpiry, true);
  assert.equal(before.refundEligibleOnChain, false);
  assert.equal(before.postExpiryGuidance, null);
  assert.equal(formatCountdownSeconds('85500'), '23h 45m');

  // Faster device clock tightens buyer payment cutoff without altering chain escrow expiry.
  const tightenedByDevice = computeEvidenceDeadlines(makeTrade({ chainTimeSeconds: '1700085000' }), 1_700_085_600_000);
  assert.equal(tightenedByDevice.state, 'post-payment-deadline-before-escrow-expiry');
  assert.equal(tightenedByDevice.buyerMayInitiatePayment, false);
  assert.equal(tightenedByDevice.sellerMayReleaseBeforeExpiry, true);
  assert.equal(tightenedByDevice.refundEligibleOnChain, false);
  assert.equal(tightenedByDevice.secondsUntilEscrowExpiry, '1400');
  assert.ok(tightenedByDevice.postExpiryGuidance);

  // Slower device clock NEVER relaxes a closed payment cutoff.
  const slowDevice = computeEvidenceDeadlines(makeTrade({ chainTimeSeconds: '1700085600' }), 1_700_000_000_000);
  assert.equal(slowDevice.state, 'post-payment-deadline-before-escrow-expiry');
  assert.equal(slowDevice.buyerMayInitiatePayment, false);

  // On-chain escrow expiry reached -> refund eligible on-chain, release closed.
  const expiredBuyer = computeEvidenceDeadlines(makeTrade({ role: 'buyer', chainTimeSeconds: '1700086400' }), 1_700_086_400_000);
  assert.equal(expiredBuyer.state, 'escrow-expired-refund-eligible');
  assert.equal(expiredBuyer.buyerMayInitiatePayment, false);
  assert.equal(expiredBuyer.sellerMayReleaseBeforeExpiry, false);
  assert.equal(expiredBuyer.refundEligibleOnChain, true);
  assert.match(expiredBuyer.postExpiryGuidance, /no arbitration authority/i);

  const expiredSeller = computeEvidenceDeadlines(makeTrade({ role: 'seller', chainTimeSeconds: '1700086405' }), 1_700_086_405_000);
  assert.equal(expiredSeller.refundEligibleOnChain, true);
  assert.match(expiredSeller.postExpiryGuidance, /on-chain refund transaction/i);

  // Chain time unknown degrades safely without claiming refund eligibility.
  const unknown = computeEvidenceDeadlines(makeTrade({ chainTimeSeconds: null }), 1_700_000_000_000);
  assert.equal(unknown.state, 'chain-time-unknown');
  assert.equal(unknown.chainTimeKnown, false);
  assert.equal(unknown.refundEligibleOnChain, false);
  assert.match(unknown.escrowExpiryLabel, /unverified device clock/i);
});

test('evidence entries compute SHA-256 commitments byte-for-byte compatible with packages/domain/src/payment-evidence.ts', async () => {
  const created = await createEvidenceEntry({
    termsHash: `0x${TRADE_A.toUpperCase()}`,
    tradeId: TRADE_A,
    role: 'buyer',
    kind: 'payment-reference',
    createdAtSeconds: '1700000100',
    paymentReference: 'SEPA-REF-99887766',
    artifactSha256: RECEIPT_HASH,
    note: 'Sent EUR transfer from alice@bank.example IBAN DE89370400440532013000 phone +1-555-867-5309',
    counterpartyRailHint: 'SEPA',
  });
  assert.equal(created.ok, true);
  const { record, domainRecord, privatePlaintextAvailable } = created.value;
  assert.equal(privatePlaintextAvailable, true);
  assert.equal(record.termsHash, TRADE_A);
  assert.equal(record.tradeId, TRADE_A);
  assert.equal(record.piiStripped, true);
  assert.deepEqual(record.nonAuthority, PAYMENT_EVIDENCE_NON_AUTHORITY);

  // Cross-verify the exact in-memory domain record using packages/domain/src/payment-evidence.ts!
  assert.ok(domainRecord);
  const domainVerified = await verifyLocalPaymentEvidenceRecord(domainRecord, { termsHash: TRADE_A, tradeId: TRADE_A });
  assert.equal(domainVerified.ok, true, 'must interoperate 1:1 with domain payment-evidence.ts verifier');
  assert.equal(domainVerified.value.bindingDigest, record.bindingDigest);
  assert.equal(domainVerified.value.paymentReferenceSha256, record.paymentReferenceSha256);
  assert.equal(domainVerified.value.noteSha256, record.noteSha256);

  // Redacted previews must strip all raw PII.
  assert.doesNotMatch(record.redactedNotePreview, /alice@bank\.example|DE89370400440532013000|867-5309/);
  assert.match(record.redactedNotePreview, /\[REDACTED_EMAIL\]/);
  assert.match(record.redactedNotePreview, /\[REDACTED_IBAN\]/);
  assert.match(record.redactedNotePreview, /\[REDACTED_NUMBER\]/);
  assert.doesNotMatch(record.redactedReferencePreview, /99887766/);
});

test('privacy redaction and secret-material detection refuse keys, passphrases, nsec, xprv, and PEM blocks', async () => {
  const pemPrefix = '-----BEGIN ' + 'EC PRIVATE KEY-----';
  const forbiddenInputs = [
    `${pemPrefix}\nMHcCAQEEIExample`,
    'nsec1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq',
    'xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi',
    'passphrase=correct-horse-battery-staple',
    'private_key: 0x1111111111111111111111111111111111111111111111111111111111111111',
    'mnemonic: abandon abandon abandon',
  ];
  for (const secret of forbiddenInputs) {
    assert.ok(detectForbiddenSecretPatterns(secret), `must detect secret: ${secret.slice(0, 20)}`);
    const rejected = await createEvidenceEntry({
      termsHash: TRADE_A,
      tradeId: TRADE_A,
      role: 'buyer',
      kind: 'transfer-note',
      createdAtSeconds: '1700000100',
      note: secret,
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error.code, 'FORBIDDEN_SECRET_MATERIAL');
    const redacted = redactSensitiveEvidenceText(secret);
    assert.match(redacted, /\[REDACTED_SECRET\]/);
  }

  assert.equal(redactPaymentReferencePreview('ACCT-9876543210'), '[REDACTED_REF]');
  assert.equal(redactPaymentReferencePreview('Jane Doe acct 123456 ref TX99A'), '[REDACTED_REF]');
  assert.equal(redactPaymentReferencePreview('WIRE-AB12CD'), '***12CD');
  assert.equal(redactPaymentReferencePreview('123'), '[REDACTED_REF]');

  // Missing payload fields or oversized inputs are refused cleanly.
  const emptyEntry = await createEvidenceEntry({
    termsHash: TRADE_A,
    tradeId: TRADE_A,
    role: 'seller',
    kind: 'seller-reconciliation-note',
    createdAtSeconds: '1700000100',
  });
  assert.equal(emptyEntry.ok, false);
  assert.equal(emptyEntry.error.code, 'INVALID_INPUT');

  const tooLong = await createEvidenceEntry({
    termsHash: TRADE_A,
    tradeId: TRADE_A,
    role: 'buyer',
    kind: 'payment-reference',
    createdAtSeconds: '1700000100',
    paymentReference: 'x'.repeat(EVIDENCE_PACK_LIMITS.maxPaymentReferenceBytes + 1),
  });
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.error.code, 'LIMIT_EXCEEDED');
});

test('tamper-evident evidence pack requires explicit consent, redacts PII in redacted scope, and detects every tamper vector offline', async () => {
  const trade = makeTrade();
  const entry = await createEvidenceEntry({
    termsHash: TRADE_A,
    tradeId: TRADE_A,
    role: 'buyer',
    kind: 'payment-reference',
    createdAtSeconds: '1700000200',
    paymentReference: 'IBAN-DE89370400440532013000-REF77',
    note: 'Paid via @alice_pay and alice@private.example account 4111222233334444',
    counterpartyRailHint: 'SEPA',
  });
  assert.equal(entry.ok, true);

  // Refuses without explicit disclosure consent.
  const noConsent = await buildEvidencePack({
    trade,
    entries: [entry.value],
    disclosureScope: 'selected-redacted',
    disclosureConsentConfirmed: false,
    disputeOpenedAtSeconds: '1700000150',
    exportedAtSeconds: '1700000300',
    nowMs: 1_700_000_300_000,
  });
  assert.equal(noConsent.ok, false);
  assert.equal(noConsent.error.code, 'CONSENT_REQUIRED');

  // Redacted pack verifies offline and leaks zero raw PII.
  const redactedBuilt = await buildEvidencePack({
    trade,
    entries: [entry.value],
    disclosureScope: 'selected-redacted',
    disclosureConsentConfirmed: true,
    disputeOpenedAtSeconds: '1700000150',
    disputeSummaryNote: 'Buyer paid from alice@private.example waiting on seller',
    exportedAtSeconds: '1700000300',
    nowMs: 1_700_000_300_000,
  });
  assert.equal(redactedBuilt.ok, true);
  assert.equal(redactedBuilt.value.pack.format, DISPUTE_EVIDENCE_PACK_FORMAT);
  assert.equal(redactedBuilt.value.pack.evidenceRecordFormat, LOCAL_PAYMENT_EVIDENCE_FORMAT);
  assert.equal(redactedBuilt.value.pack.arbitrationAuthority, null);
  assert.equal(redactedBuilt.value.pack.advisoryProofProvider, null);
  assert.deepEqual(redactedBuilt.value.pack.nonAuthority, PAYMENT_EVIDENCE_NON_AUTHORITY);
  assert.doesNotMatch(redactedBuilt.value.jsonText, /alice@private\.example|DE89370400440532013000|4111222233334444|@alice_pay|privateLocalFields/);

  const verifiedRedacted = await verifyEvidencePackJson(redactedBuilt.value.jsonText, { termsHash: TRADE_A, tradeId: TRADE_A });
  assert.equal(verifiedRedacted.ok, true);
  assert.equal(verifiedRedacted.summary.entryCount, 1);
  assert.equal(verifiedRedacted.summary.verifiedPlaintextEntryCount, 0);
  assert.equal(verifiedRedacted.summary.disclosureScope, 'selected-redacted');

  // Full private-for-counterparty pack verifies plaintext against SHA-256 commitments.
  const fullBuilt = await buildEvidencePack({
    trade,
    entries: [entry.value],
    disclosureScope: 'full-private-for-counterparty',
    disclosureConsentConfirmed: true,
    disputeOpenedAtSeconds: '1700000150',
    exportedAtSeconds: '1700000300',
    nowMs: 1_700_000_300_000,
  });
  assert.equal(fullBuilt.ok, true);
  const verifiedFull = await verifyEvidencePackJson(fullBuilt.value.jsonText, { termsHash: TRADE_A, tradeId: TRADE_A });
  assert.equal(verifiedFull.ok, true);
  assert.equal(verifiedFull.summary.verifiedPlaintextEntryCount, 1);

  // Tamper vector 1: altered trade amount.
  const tamperedAmount = JSON.parse(redactedBuilt.value.jsonText);
  tamperedAmount.trade.amountBaseUnits = '99999999999999999';
  const badAmount = await verifyEvidencePackJson(JSON.stringify(tamperedAmount));
  assert.equal(badAmount.ok, false);
  assert.equal(badAmount.code, 'INTEGRITY_MISMATCH');

  // Tamper vector 2: mutated non-authority flag.
  const tamperedNonAuth = JSON.parse(redactedBuilt.value.jsonText);
  tamperedNonAuth.nonAuthority.grantsArbitrationAuthority = true;
  const badNonAuth = await verifyEvidencePackJson(JSON.stringify(tamperedNonAuth));
  assert.equal(badNonAuth.ok, false);
  assert.equal(badNonAuth.code, 'NON_AUTHORITY_VIOLATION');

  // Tamper vector 3: wrong expected termsHash.
  const wrongTrade = await verifyEvidencePackJson(redactedBuilt.value.jsonText, { termsHash: TRADE_B, tradeId: TRADE_B });
  assert.equal(wrongTrade.ok, false);
  assert.equal(wrongTrade.code, 'TERMS_HASH_MISMATCH');

  // Tamper vector 4: altered plaintext payment reference in full pack.
  const tamperedPlaintext = JSON.parse(fullBuilt.value.jsonText);
  tamperedPlaintext.entries[0].privateLocalFields.paymentReference = 'FORGED-REF';
  const badPlaintext = await verifyEvidencePackJson(JSON.stringify(tamperedPlaintext));
  assert.equal(badPlaintext.ok, false);
  assert.equal(badPlaintext.code, 'ENTRY_INTEGRITY_MISMATCH');

  // Tamper vector 5: duplicate JSON key and malformed JSON.
  const dupKey = await verifyEvidencePackJson('{"version":1,"version":1}');
  assert.equal(dupKey.ok, false);
  assert.equal(dupKey.code, 'DUPLICATE_KEY');

  const protoPollution = await verifyEvidencePackJson('{"__proto__":{"polluted":true}}');
  assert.equal(protoPollution.ok, false);
  assert.equal(protoPollution.code, 'MALFORMED_JSON');

  // Refuses secret material injected into privateLocalFields even if caller bypassed createEvidenceEntry.
  const injectedSecretEntry = {
    record: entry.value.record,
    privatePlaintextAvailable: true,
    domainRecord: {
      ...entry.value.domainRecord,
      privateLocalFields: {
        paymentReference: 'nsec1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq',
        note: null,
      },
    },
  };
  const secretExport = await buildEvidencePack({
    trade,
    entries: [injectedSecretEntry],
    disclosureScope: 'full-private-for-counterparty',
    disclosureConsentConfirmed: true,
    disputeOpenedAtSeconds: '1700000150',
    exportedAtSeconds: '1700000300',
  });
  assert.equal(secretExport.ok, false);
  assert.equal(secretExport.error.code, 'FORBIDDEN_SECRET_MATERIAL');

  // Enforces <= 32 entries cap.
  const tooMany = await buildEvidencePack({
    trade,
    entries: Array.from({ length: 33 }, () => entry.value),
    disclosureScope: 'selected-redacted',
    disclosureConsentConfirmed: true,
    disputeOpenedAtSeconds: '1700000150',
    exportedAtSeconds: '1700000300',
  });
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.error.code, 'LIMIT_EXCEEDED');
});

test('local persistence adapter stores zero plaintext secrets, recovers cleanly after reload, and isolates corrupted entries', async () => {
  const storage = makeMemoryStorage();
  const e1 = await createEvidenceEntry({
    termsHash: TRADE_A,
    tradeId: TRADE_A,
    role: 'buyer',
    kind: 'payment-reference',
    createdAtSeconds: '1700000100',
    paymentReference: 'RAW-SECRET-REF-123456789',
    note: 'Bank transfer from bob@bank.example account 9988776655',
    counterpartyRailHint: 'ACH',
  });
  const e2 = await createEvidenceEntry({
    termsHash: TRADE_A,
    tradeId: TRADE_A,
    role: 'buyer',
    kind: 'bank-receipt-hash',
    createdAtSeconds: '1700000200',
    artifactSha256: RECEIPT_HASH,
  });
  assert.equal(e1.ok, true);
  assert.equal(e2.ok, true);

  const saved = await saveTradeEvidenceState(storage, {
    termsHash: TRADE_A,
    tradeId: TRADE_A,
    disputeOpenedAtSeconds: '1700000050',
    disputeSummaryNote: 'Contacted bob@bank.example regarding transfer',
    entries: [e1.value.record, e2.value.record],
    updatedAtSeconds: '1700000250',
  });
  assert.equal(saved.ok, true);

  // Confirm raw PII/payment references never hit browser storage.
  const rawStored = [...storage.map.values()][0];
  assert.ok(rawStored);
  assert.doesNotMatch(rawStored, /RAW-SECRET-REF-123456789|bob@bank\.example|9988776655/);

  // Clean reload restoration.
  const reloaded = await loadTradeEvidenceState(storage, TRADE_A, TRADE_A);
  assert.equal(reloaded.found, true);
  assert.equal(reloaded.recoveredFromCorruption, false);
  assert.equal(reloaded.ignoredInvalidEntryCount, 0);
  assert.equal(reloaded.state.entries.length, 2);
  assert.equal(reloaded.state.disputeOpenedAtSeconds, '1700000050');

  // Inject one corrupted entry and verify reload preserves valid entries while ignoring corrupted one.
  const key = [...storage.map.keys()][0];
  const mutated = JSON.parse(rawStored);
  mutated.entries[1].bindingDigest = 'f'.repeat(64);
  storage.setItem(key, JSON.stringify(mutated));
  const recovered = await loadTradeEvidenceState(storage, TRADE_A, TRADE_A);
  assert.equal(recovered.found, true);
  assert.equal(recovered.recoveredFromCorruption, true);
  assert.equal(recovered.ignoredInvalidEntryCount, 1);
  assert.equal(recovered.state.entries.length, 1);
  assert.equal(recovered.state.entries[0].bindingDigest, e1.value.record.bindingDigest);

  // Completely broken storage JSON fails cleanly without throwing.
  storage.setItem(key, '{broken');
  const broken = await loadTradeEvidenceState(storage, TRADE_A, TRADE_A);
  assert.equal(broken.found, true);
  assert.equal(broken.recoveredFromCorruption, true);
  assert.equal(broken.state, null);

  assert.equal(clearTradeEvidenceState(storage, TRADE_A), true);
  const afterClear = await loadTradeEvidenceState(storage, TRADE_A, TRADE_A);
  assert.equal(afterClear.found, false);
});

test('LocalnetEvidencePanel renders non-authority notices, eligibility, deadlines, and verifier cleanly without reading storage or clipboard', () => {
  const decode = html => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ');
  const priorNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const priorStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, get() { throw Error('UNEXPECTED_NAVIGATOR_READ'); } });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw Error('UNEXPECTED_STORAGE_READ'); } });
  try {
    const fundedHtml = renderToStaticMarkup(
      createElement(LocalnetEvidencePanel, { trade: makeTrade(), nowMs: 1_700_000_000_000 }),
    );
    const fundedText = decode(fundedHtml);
    assert.ok(fundedText.includes(localnetEvidenceMessages.title));
    assert.ok(fundedText.includes(localnetEvidenceMessages.nonAuthorityLead));
    assert.ok(fundedText.includes('grantsArbitrationAuthority=false'));
    assert.ok(fundedText.includes('establishesFiatReceipt=false'));
    assert.ok(fundedText.includes('advisory proof provider = null'));
    assert.ok(fundedText.includes(localnetEvidenceMessages.eligibleBadge));
    assert.ok(fundedText.includes(localnetEvidenceMessages.openButton));
    assert.ok(fundedText.includes(localnetEvidenceMessages.verifySummary));
    assert.doesNotMatch(fundedHtml, /\sstyle=/);

    const expiredText = decode(renderToStaticMarkup(
      createElement(LocalnetEvidencePanel, {
        trade: makeTrade({ chainTimeSeconds: '1700086400', canRefund: true }),
        nowMs: 1_700_086_400_000,
      }),
    ));
    assert.match(expiredText, /Escrow expired \(refund eligible\)/);
    assert.match(expiredText, /no arbitration authority/i);

    const cancelledText = decode(renderToStaticMarkup(
      createElement(LocalnetEvidencePanel, {
        trade: makeTrade({ peerAcceptance: 'withdrawn', chainState: 'absent' }),
        nowMs: 1_700_000_000_000,
      }),
    ));
    assert.ok(cancelledText.includes(localnetEvidenceMessages.ineligibleBadge));
    assert.equal(cancelledText.includes(localnetEvidenceMessages.openButton), false);
  } finally {
    if (priorNav) Object.defineProperty(globalThis, 'navigator', priorNav);
    else delete globalThis.navigator;
    if (priorStorage) Object.defineProperty(globalThis, 'localStorage', priorStorage);
    else delete globalThis.localStorage;
  }
});
