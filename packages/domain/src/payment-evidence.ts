/**
 * Manual settlement workflow state machine, privacy-preserving local payment evidence records,
 * interrupted-recovery restoration, and strictly optional advisory proof-provider seam.
 *
 * Core architectural invariants:
 * - Manual settlement is 100% independently usable with zero proof providers (`provider = null`).
 * - Screenshots, chat messages, local notes, acknowledgments, and optional proof providers NEVER
 *   establish fiat receipt, irreversibility, or arbitration authority.
 * - Authoritative on-chain escrow state ALWAYS wins over local evidence or provider verdicts.
 * - Seller release authority remains solely the seller's independent out-of-band verification plus
 *   separate explicit wallet signing (`authorizesOnChainRelease: false`).
 * - Core domain module: zero Node builtins, zero browser globals, zero network/signing/storage I/O.
 */
import type { CoreErrorCode, CoreResult } from '../../schemas/index.ts';
import { createCoreError, createOperationId } from './errors.ts';

export const PAYMENT_EVIDENCE_LIMITS = Object.freeze({
  defaultPaymentCutoffBufferSeconds: 900,
  maxPaymentReferenceBytes: 256,
  maxNoteBytes: 1024,
  maxRailHintChars: 32,
  maxEvidenceRecordsPerTrade: 32,
  maxRedactedPreviewChars: 120,
});

const ACK_PREFIX = 'p2p-offramp/payment-risk-ack/v1';
const EVIDENCE_PREFIX = 'p2p-offramp/local-payment-evidence/v1';
const HEX32 = /^[0-9a-f]{64}$/;
const CANONICAL_U64 = /^(0|[1-9][0-9]{0,19})$/;
const U64_MAX = (1n << 64n) - 1n;
const RAIL_HINT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const utf8 = new TextEncoder();

export type Sha256DigestFn = (bytes: Uint8Array<ArrayBuffer>) => Promise<ArrayBuffer>;
const defaultSha256: Sha256DigestFn = bytes => globalThis.crypto.subtle.digest('SHA-256', bytes);

export interface PaymentEvidenceNonAuthority {
  readonly establishesFiatReceipt: false;
  readonly establishesIrreversibility: false;
  readonly grantsArbitrationAuthority: false;
  readonly overridesChainState: false;
  readonly overridesSellerReleaseAuthority: false;
}

export const PAYMENT_EVIDENCE_NON_AUTHORITY: Readonly<PaymentEvidenceNonAuthority> = Object.freeze({
  establishesFiatReceipt: false,
  establishesIrreversibility: false,
  grantsArbitrationAuthority: false,
  overridesChainState: false,
  overridesSellerReleaseAuthority: false,
});

export type ManualSettlementRole = 'buyer' | 'seller';
export type PaymentDeadlineState =
  | 'before-payment-deadline'
  | 'post-payment-deadline-before-escrow-expiry'
  | 'escrow-expired-refund-eligible';

export interface PaymentDeadlineEligibilityInput {
  readonly escrowExpirySeconds: string;
  readonly chainTimeSeconds: string;
  /** Optional device clock (seconds). Only ever tightens the buyer payment cutoff; never alters chain escrow expiry. */
  readonly deviceTimeSeconds?: string | null;
  /** Optional explicit buyer payment deadline (< escrowExpirySeconds). Defaults to escrowExpirySeconds - buffer. */
  readonly paymentDeadlineSeconds?: string;
  /** Optional safety buffer in seconds (>= 900). Used when `paymentDeadlineSeconds` is omitted. */
  readonly paymentCutoffBufferSeconds?: number;
}

export interface PaymentDeadlineEligibility {
  readonly state: PaymentDeadlineState;
  readonly escrowExpirySeconds: string;
  readonly paymentDeadlineSeconds: string;
  readonly evaluatedChainTimeSeconds: string;
  readonly effectivePaymentClockSeconds: string;
  readonly secondsUntilPaymentDeadline: string;
  readonly secondsUntilEscrowExpiry: string;
  readonly buyerMayInitiatePayment: boolean;
  readonly sellerMayReleaseBeforeExpiry: boolean;
  readonly refundEligibleOnChain: boolean;
  readonly nonAuthority: Readonly<PaymentEvidenceNonAuthority>;
}

export interface PaymentRiskChecklist {
  readonly noArbitrationOrDisputePath: true;
  readonly fiatIrreversibilityUnverifiedByApp: true;
  readonly counterpartyRiskAccepted: true;
  readonly screenshotsAndMessagesNotProof: true;
}

export interface CreatePaymentRiskAcknowledgmentInput {
  readonly termsHash: string;
  readonly tradeId: string;
  readonly role: ManualSettlementRole;
  readonly acknowledgedAtSeconds: string;
  readonly risks: PaymentRiskChecklist;
}

export interface PaymentRiskAcknowledgment {
  readonly version: 1;
  readonly termsHash: string;
  readonly tradeId: string;
  readonly role: ManualSettlementRole;
  readonly acknowledgedAtSeconds: string;
  readonly risks: Readonly<PaymentRiskChecklist>;
  readonly acknowledgmentDigest: string;
  readonly nonReusableAcrossTrades: true;
  readonly nonAuthority: Readonly<PaymentEvidenceNonAuthority>;
}

export type LocalEvidenceKind =
  | 'payment-reference'
  | 'bank-receipt-hash'
  | 'transfer-note'
  | 'seller-reconciliation-note';

export interface CreateLocalPaymentEvidenceInput {
  readonly termsHash: string;
  readonly tradeId: string;
  readonly role: ManualSettlementRole;
  readonly kind: LocalEvidenceKind;
  readonly createdAtSeconds: string;
  readonly paymentReference?: string;
  readonly artifactSha256?: string;
  readonly note?: string;
  readonly counterpartyRailHint?: string;
}

export interface LocalPaymentEvidenceRecord {
  readonly version: 1;
  readonly termsHash: string;
  readonly tradeId: string;
  readonly role: ManualSettlementRole;
  readonly kind: LocalEvidenceKind;
  readonly createdAtSeconds: string;
  readonly counterpartyRailHint: string | null;
  readonly artifactSha256: string | null;
  readonly paymentReferenceSha256: string | null;
  readonly noteSha256: string | null;
  /** Strictly local-only fields; excluded from public summaries. */
  readonly privateLocalFields: Readonly<{
    readonly paymentReference: string | null;
    readonly note: string | null;
  }>;
  readonly bindingDigest: string;
  readonly nonAuthority: Readonly<PaymentEvidenceNonAuthority>;
}

export interface PublicPaymentEvidenceSummary {
  readonly termsHash: string;
  readonly tradeId: string;
  readonly role: ManualSettlementRole;
  readonly kind: LocalEvidenceKind;
  readonly createdAtSeconds: string;
  readonly counterpartyRailHint: string | null;
  readonly bindingDigest: string;
  readonly hasPaymentReference: boolean;
  readonly hasArtifactHash: boolean;
  readonly hasNote: boolean;
  readonly redactedNotePreview: string | null;
  readonly piiStripped: true;
  readonly nonAuthority: Readonly<PaymentEvidenceNonAuthority>;
}

export interface OptionalPaymentProofRequest {
  readonly termsHash: string;
  readonly tradeId: string;
  readonly evidenceBindingDigests: readonly string[];
}

export interface RawPaymentProofProviderOutput {
  readonly providerId: string;
  readonly verdict: 'matched' | 'unmatched' | 'inconclusive' | 'unavailable';
  readonly proofReferenceHash?: string | null;
  readonly evaluatedAtSeconds: string;
}

/**
 * Strictly optional pluggable proof-provider interface.
 * Defaults to `null`; manual settlement must remain 100% independently usable without any provider.
 */
export interface OptionalPaymentProofProvider {
  readonly providerId: string;
  evaluate(request: OptionalPaymentProofRequest, signal?: AbortSignal): Promise<RawPaymentProofProviderOutput>;
}

export type AdvisoryProofVerdict =
  | 'none'
  | 'matched'
  | 'unmatched'
  | 'inconclusive'
  | 'unavailable'
  | 'invalid-provider-output';

export interface AdvisoryPaymentProofAssessment {
  readonly providerConfigured: boolean;
  readonly providerId: string | null;
  readonly advisoryVerdict: AdvisoryProofVerdict;
  readonly proofReferenceHash: string | null;
  readonly evaluatedAtSeconds: string | null;
  readonly advisoryOnly: true;
  readonly requiredForSettlement: false;
  readonly nonAuthority: Readonly<PaymentEvidenceNonAuthority>;
}

export interface AuthoritativeEscrowChainSnapshot {
  readonly tradeId: string;
  readonly state: 'absent' | 'funded' | 'released' | 'refunded';
  readonly finality: 'pending' | 'confirmed' | 'finalized';
  readonly health: 'loading' | 'fresh' | 'stale' | 'unavailable' | 'reorged';
  readonly chainTimeSeconds: string | null;
}

export type ManualSettlementPhase =
  | 'awaiting-finalized-escrow'
  | 'instructions-presented'
  | 'risk-acknowledged-awaiting-payment'
  | 'payment-deadline-passed-awaiting-settlement'
  | 'seller-confirmation-ready'
  | 'escrow-expired-refund-eligible'
  | 'settled-released'
  | 'settled-refunded'
  | 'blocked-integrity-conflict';

export interface SellerConfirmationChecklist {
  readonly escrowFundedAndFinalized: boolean;
  readonly beforeEscrowExpiry: boolean;
  readonly sellerRiskAcknowledged: boolean;
  readonly sellerIndependentlyVerifiedAccountReceipt: boolean;
}

export interface RecoverManualSettlementInput {
  readonly termsHash: string;
  readonly tradeId: string;
  readonly role: ManualSettlementRole;
  readonly escrowExpirySeconds: string;
  readonly paymentDeadlineSeconds?: string;
  readonly paymentCutoffBufferSeconds?: number;
  readonly deviceTimeSeconds?: string | null;
  /** Authoritative on-chain escrow observation. Chain state ALWAYS wins over local notes. */
  readonly chain: AuthoritativeEscrowChainSnapshot | null;
  readonly localAcknowledgment: PaymentRiskAcknowledgment | null;
  readonly localEvidenceRecords: readonly LocalPaymentEvidenceRecord[];
  /**
   * True ONLY when the seller explicitly confirms independent verification of settled fiat receipt
   * in their own external payment account. Never populated from buyer notes, screenshots, or proof providers.
   */
  readonly sellerIndependentlyVerifiedReceipt?: boolean;
  /** Strictly optional advisory proof provider; defaults to null. */
  readonly optionalProofProvider?: OptionalPaymentProofProvider | null;
  readonly includeRedactedNotePreview?: boolean;
}

export interface RecoveredManualSettlementState {
  readonly termsHash: string;
  readonly tradeId: string;
  readonly role: ManualSettlementRole;
  readonly phase: ManualSettlementPhase;
  readonly paymentInstructionsVisible: boolean;
  readonly localAcknowledgmentValid: boolean;
  readonly deadlineEligibility: Readonly<PaymentDeadlineEligibility> | null;
  readonly sellerConfirmationChecklist: Readonly<SellerConfirmationChecklist>;
  readonly sellerReadyForManualRelease: boolean;
  /** Explicit wallet signing always remains separate; domain state never authorizes broadcast. */
  readonly authorizesOnChainRelease: false;
  readonly publicEvidenceSummaries: readonly PublicPaymentEvidenceSummary[];
  readonly ignoredInvalidEvidenceCount: number;
  readonly advisoryProof: Readonly<AdvisoryPaymentProofAssessment>;
  readonly chainAuthoritative: true;
  readonly manualWorkflowIndependent: true;
  readonly nonAuthority: Readonly<PaymentEvidenceNonAuthority>;
}

class EvidenceReject extends Error {
  readonly code: CoreErrorCode;
  constructor(code: CoreErrorCode) { super('Manual settlement evidence check refused.'); this.code = code; }
}
const fail = (code: CoreErrorCode): never => { throw new EvidenceReject(code); };
const failureResult = (code: CoreErrorCode): CoreResult<never> =>
  Object.freeze({ ok: false, error: createCoreError(code, { operationId: createOperationId(), readOnly: true }) });

function ownObject(input: unknown, required: readonly string[], optional: readonly string[] = []): Readonly<Record<string, unknown>> {
  try {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return fail('INVALID_INPUT');
    const proto = Object.getPrototypeOf(input);
    if (proto !== Object.prototype && proto !== null) return fail('INVALID_INPUT');
    const allowed = new Set([...required, ...optional]);
    const keys = Reflect.ownKeys(input);
    if (keys.some(key => typeof key !== 'string' || !allowed.has(key))) return fail('INVALID_INPUT');
    const out = Object.create(null) as Record<string, unknown>;
    for (const key of keys as string[]) {
      const descriptor = Object.getOwnPropertyDescriptor(input, key);
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return fail('INVALID_INPUT');
      out[key] = descriptor.value;
    }
    for (const key of required) if (!Object.hasOwn(out, key)) return fail('INVALID_INPUT');
    return Object.freeze(out);
  } catch { return fail('INVALID_INPUT'); }
}

function parseHex32(input: unknown): string {
  if (typeof input !== 'string' || !HEX32.test(input)) return fail('INVALID_INPUT');
  return input;
}
function parseU64(input: unknown, positive = false): bigint {
  if (typeof input !== 'string' || !CANONICAL_U64.test(input)) return fail('INVALID_INPUT');
  const value = BigInt(input);
  if (value > U64_MAX || (positive && value === 0n)) return fail('INVALID_INPUT');
  return value;
}
function parseRole(input: unknown): ManualSettlementRole {
  if (input !== 'buyer' && input !== 'seller') return fail('INVALID_INPUT');
  return input;
}
function parseBoundedText(input: unknown, maxBytes: number): string {
  if (typeof input !== 'string') return fail('INVALID_INPUT');
  if (input.length > maxBytes) return fail('LIMIT_EXCEEDED');
  if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(input)) return fail('INVALID_INPUT');
  const bytes = utf8.encode(input);
  if (bytes.byteLength === 0) return fail('INVALID_INPUT');
  if (bytes.byteLength > maxBytes) return fail('LIMIT_EXCEEDED');
  return input;
}

function beU32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  out[0] = (value >>> 24) & 0xff;
  out[1] = (value >>> 16) & 0xff;
  out[2] = (value >>> 8) & 0xff;
  out[3] = value & 0xff;
  return out;
}
function concatBytes(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.byteLength; }
  return out;
}
function lpString(value: string): readonly Uint8Array[] {
  const bytes = utf8.encode(value);
  return [beU32(bytes.byteLength), bytes];
}
async function digestSha256Hex(sha256: Sha256DigestFn, bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  try {
    const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
    copy.set(bytes);
    const out: unknown = await sha256(copy);
    if (!(out instanceof ArrayBuffer) || out.byteLength !== 32) return fail('UNAVAILABLE');
    return Array.from(new Uint8Array(out), byte => byte.toString(16).padStart(2, '0')).join('');
  } catch (error) {
    if (error instanceof EvidenceReject) throw error;
    return fail('UNAVAILABLE');
  }
}

function assertNonAuthority(input: unknown): void {
  const raw = ownObject(input, [
    'establishesFiatReceipt',
    'establishesIrreversibility',
    'grantsArbitrationAuthority',
    'overridesChainState',
    'overridesSellerReleaseAuthority',
  ]);
  if (
    raw.establishesFiatReceipt !== false ||
    raw.establishesIrreversibility !== false ||
    raw.grantsArbitrationAuthority !== false ||
    raw.overridesChainState !== false ||
    raw.overridesSellerReleaseAuthority !== false
  ) {
    fail('INTEGRITY_FAILURE');
  }
}

/**
 * Redacts common raw PII patterns (email addresses, IBANs, payment handles, and long numeric sequences
 * such as phone numbers, bank accounts, routing numbers, or payment cards) for privacy-preserving display.
 */
export function redactSensitivePii(text: string): string {
  if (typeof text !== 'string') return '';
  return text
    // Email addresses
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]')
    // IBAN-style account identifiers (2-letter country + 2 check digits + 10..30 alphanumerics, optional spaces)
    .replace(/\b[A-Z]{2}\d{2}(?:[ -]?[A-Z0-9]){10,30}\b/g, '[REDACTED_IBAN]')
    // Payment handles / cashtags (@user, $cashtag)
    .replace(/(^|[\s([,;:])([@$][A-Za-z][A-Za-z0-9._-]{1,31})\b/g, '$1[REDACTED_HANDLE]')
    // Phone / card / bank account / routing numbers (6+ digits, allowing separators -, space, ., parentheses, leading +)
    .replace(/\+?(?:\d[\d\s().-]{4,}\d|\d{6,})/g, match => {
      const digits = match.replace(/\D/g, '');
      return digits.length >= 6 ? '[REDACTED_NUMBER]' : match;
    });
}

/**
 * Evaluates payment deadline eligibility strictly separating:
 * - `before-payment-deadline`: buyer may initiate payment (subject to finalized escrow + risk acknowledgment)
 * - `post-payment-deadline-before-escrow-expiry`: too close to expiry to start fiat payment, seller can still release
 * - `escrow-expired-refund-eligible`: chain time >= escrowExpirySeconds; refund eligible on-chain, release closed
 */
export function evaluatePaymentDeadlineEligibility(
  input: PaymentDeadlineEligibilityInput,
): CoreResult<Readonly<PaymentDeadlineEligibility>> {
  try {
    const raw = ownObject(
      input,
      ['escrowExpirySeconds', 'chainTimeSeconds'],
      ['deviceTimeSeconds', 'paymentDeadlineSeconds', 'paymentCutoffBufferSeconds'],
    );
    const expiry = parseU64(raw.escrowExpirySeconds, true);
    const chainTime = parseU64(raw.chainTimeSeconds, false);
    const deviceTime = raw.deviceTimeSeconds === undefined || raw.deviceTimeSeconds === null
      ? null
      : parseU64(raw.deviceTimeSeconds, false);

    let paymentDeadline: bigint;
    if (raw.paymentDeadlineSeconds !== undefined) {
      paymentDeadline = parseU64(raw.paymentDeadlineSeconds, false);
      if (paymentDeadline >= expiry) return fail('INVALID_INPUT');
    } else {
      const bufferNum = raw.paymentCutoffBufferSeconds === undefined
        ? PAYMENT_EVIDENCE_LIMITS.defaultPaymentCutoffBufferSeconds
        : raw.paymentCutoffBufferSeconds;
      if (typeof bufferNum !== 'number' || !Number.isSafeInteger(bufferNum) ||
          bufferNum < PAYMENT_EVIDENCE_LIMITS.defaultPaymentCutoffBufferSeconds || bufferNum > 604_800) {
        return fail('INVALID_INPUT');
      }
      const buffer = BigInt(bufferNum);
      paymentDeadline = expiry > buffer ? expiry - buffer : 0n;
    }

    // Device clock can ONLY tighten the buyer payment cutoff, never relax it and never alter chain escrow expiry.
    const effectivePaymentClock = deviceTime !== null && deviceTime > chainTime ? deviceTime : chainTime;

    let state: PaymentDeadlineState;
    if (chainTime >= expiry) {
      state = 'escrow-expired-refund-eligible';
    } else if (effectivePaymentClock >= paymentDeadline) {
      state = 'post-payment-deadline-before-escrow-expiry';
    } else {
      state = 'before-payment-deadline';
    }

    const untilPayment = effectivePaymentClock < paymentDeadline ? paymentDeadline - effectivePaymentClock : 0n;
    const untilExpiry = chainTime < expiry ? expiry - chainTime : 0n;

    return Object.freeze({
      ok: true,
      value: Object.freeze({
        state,
        escrowExpirySeconds: expiry.toString(),
        paymentDeadlineSeconds: paymentDeadline.toString(),
        evaluatedChainTimeSeconds: chainTime.toString(),
        effectivePaymentClockSeconds: effectivePaymentClock.toString(),
        secondsUntilPaymentDeadline: untilPayment.toString(),
        secondsUntilEscrowExpiry: untilExpiry.toString(),
        buyerMayInitiatePayment: state === 'before-payment-deadline',
        sellerMayReleaseBeforeExpiry: state !== 'escrow-expired-refund-eligible',
        refundEligibleOnChain: state === 'escrow-expired-refund-eligible',
        nonAuthority: PAYMENT_EVIDENCE_NON_AUTHORITY,
      }),
    });
  } catch (error) {
    return failureResult(error instanceof EvidenceReject ? error.code : 'INVALID_INPUT');
  }
}

async function computeAcknowledgmentDigest(
  termsHash: string,
  tradeId: string,
  role: ManualSettlementRole,
  acknowledgedAtSeconds: string,
  sha256: Sha256DigestFn,
): Promise<string> {
  const payload = concatBytes([
    utf8.encode(ACK_PREFIX),
    new Uint8Array([0, 1]),
    ...lpString(termsHash),
    ...lpString(tradeId),
    ...lpString(role),
    ...lpString(acknowledgedAtSeconds),
    new Uint8Array([1, 1, 1, 1]), // all 4 mandatory risk flags confirmed true
  ]);
  return digestSha256Hex(sha256, payload);
}

/**
 * Creates a trade-bound, role-bound explicit payment-risk acknowledgment.
 * Cryptographically bound to exact `termsHash`, `tradeId`, and `role`; non-reusable across trades.
 */
export async function createPaymentRiskAcknowledgment(
  input: CreatePaymentRiskAcknowledgmentInput,
  sha256: Sha256DigestFn = defaultSha256,
): Promise<CoreResult<Readonly<PaymentRiskAcknowledgment>>> {
  try {
    const raw = ownObject(input, ['termsHash', 'tradeId', 'role', 'acknowledgedAtSeconds', 'risks']);
    const termsHash = parseHex32(raw.termsHash);
    const tradeId = parseHex32(raw.tradeId);
    const role = parseRole(raw.role);
    const acknowledgedAtSeconds = parseU64(raw.acknowledgedAtSeconds, true).toString();
    const risksRaw = ownObject(raw.risks, [
      'noArbitrationOrDisputePath',
      'fiatIrreversibilityUnverifiedByApp',
      'counterpartyRiskAccepted',
      'screenshotsAndMessagesNotProof',
    ]);
    if (
      risksRaw.noArbitrationOrDisputePath !== true ||
      risksRaw.fiatIrreversibilityUnverifiedByApp !== true ||
      risksRaw.counterpartyRiskAccepted !== true ||
      risksRaw.screenshotsAndMessagesNotProof !== true
    ) {
      return failureResult('UNAUTHORIZED');
    }
    const acknowledgmentDigest = await computeAcknowledgmentDigest(termsHash, tradeId, role, acknowledgedAtSeconds, sha256);
    const risks: Readonly<PaymentRiskChecklist> = Object.freeze({
      noArbitrationOrDisputePath: true,
      fiatIrreversibilityUnverifiedByApp: true,
      counterpartyRiskAccepted: true,
      screenshotsAndMessagesNotProof: true,
    });
    return Object.freeze({
      ok: true,
      value: Object.freeze({
        version: 1 as const,
        termsHash,
        tradeId,
        role,
        acknowledgedAtSeconds,
        risks,
        acknowledgmentDigest,
        nonReusableAcrossTrades: true as const,
        nonAuthority: PAYMENT_EVIDENCE_NON_AUTHORITY,
      }),
    });
  } catch (error) {
    return failureResult(error instanceof EvidenceReject ? error.code : 'INVALID_INPUT');
  }
}

/**
 * Verifies an explicit payment-risk acknowledgment against the exact expected `termsHash`, `tradeId`, and `role`.
 * Rejects cross-trade reuse, role substitution, missing risk confirmations, or tampered digests.
 */
export async function verifyPaymentRiskAcknowledgment(
  acknowledgment: unknown,
  expected: { readonly termsHash: string; readonly tradeId: string; readonly role: ManualSettlementRole },
  sha256: Sha256DigestFn = defaultSha256,
): Promise<CoreResult<Readonly<PaymentRiskAcknowledgment>>> {
  try {
    const exp = ownObject(expected, ['termsHash', 'tradeId', 'role']);
    const expTermsHash = parseHex32(exp.termsHash);
    const expTradeId = parseHex32(exp.tradeId);
    const expRole = parseRole(exp.role);

    const raw = ownObject(acknowledgment, [
      'version', 'termsHash', 'tradeId', 'role', 'acknowledgedAtSeconds',
      'risks', 'acknowledgmentDigest', 'nonReusableAcrossTrades', 'nonAuthority',
    ]);
    if (raw.version !== 1) return failureResult('UNSUPPORTED_VERSION');
    if (raw.nonReusableAcrossTrades !== true) return failureResult('INTEGRITY_FAILURE');
    assertNonAuthority(raw.nonAuthority);
    const termsHash = parseHex32(raw.termsHash);
    const tradeId = parseHex32(raw.tradeId);
    const role = parseRole(raw.role);
    const acknowledgedAtSeconds = parseU64(raw.acknowledgedAtSeconds, true).toString();
    const digest = parseHex32(raw.acknowledgmentDigest);
    const risksRaw = ownObject(raw.risks, [
      'noArbitrationOrDisputePath',
      'fiatIrreversibilityUnverifiedByApp',
      'counterpartyRiskAccepted',
      'screenshotsAndMessagesNotProof',
    ]);
    if (
      risksRaw.noArbitrationOrDisputePath !== true ||
      risksRaw.fiatIrreversibilityUnverifiedByApp !== true ||
      risksRaw.counterpartyRiskAccepted !== true ||
      risksRaw.screenshotsAndMessagesNotProof !== true
    ) {
      return failureResult('UNAUTHORIZED');
    }
    if (termsHash !== expTermsHash || tradeId !== expTradeId || role !== expRole) {
      return failureResult('CONFLICT');
    }
    const recomputed = await computeAcknowledgmentDigest(termsHash, tradeId, role, acknowledgedAtSeconds, sha256);
    if (recomputed !== digest) return failureResult('INTEGRITY_FAILURE');

    return Object.freeze({
      ok: true,
      value: Object.freeze({
        version: 1 as const,
        termsHash,
        tradeId,
        role,
        acknowledgedAtSeconds,
        risks: Object.freeze({
          noArbitrationOrDisputePath: true as const,
          fiatIrreversibilityUnverifiedByApp: true as const,
          counterpartyRiskAccepted: true as const,
          screenshotsAndMessagesNotProof: true as const,
        }),
        acknowledgmentDigest: digest,
        nonReusableAcrossTrades: true as const,
        nonAuthority: PAYMENT_EVIDENCE_NON_AUTHORITY,
      }),
    });
  } catch (error) {
    return failureResult(error instanceof EvidenceReject ? error.code : 'INVALID_INPUT');
  }
}

const EVIDENCE_KINDS: readonly LocalEvidenceKind[] = [
  'payment-reference', 'bank-receipt-hash', 'transfer-note', 'seller-reconciliation-note',
];

async function computeEvidenceBindingDigest(params: {
  readonly termsHash: string;
  readonly tradeId: string;
  readonly role: ManualSettlementRole;
  readonly kind: LocalEvidenceKind;
  readonly createdAtSeconds: string;
  readonly counterpartyRailHint: string | null;
  readonly artifactSha256: string | null;
  readonly paymentReferenceSha256: string | null;
  readonly noteSha256: string | null;
}, sha256: Sha256DigestFn): Promise<string> {
  const payload = concatBytes([
    utf8.encode(EVIDENCE_PREFIX),
    new Uint8Array([0, 1]),
    ...lpString(params.termsHash),
    ...lpString(params.tradeId),
    ...lpString(params.role),
    ...lpString(params.kind),
    ...lpString(params.createdAtSeconds),
    ...lpString(params.counterpartyRailHint ?? ''),
    ...lpString(params.artifactSha256 ?? ''),
    ...lpString(params.paymentReferenceSha256 ?? ''),
    ...lpString(params.noteSha256 ?? ''),
    // Commit explicitly to the non-authority flags (all 0 = false)
    new Uint8Array([0, 0, 0, 0, 0]),
  ]);
  return digestSha256Hex(sha256, payload);
}

/**
 * Creates a privacy-preserving local evidence record cryptographically bound to the canonical accepted
 * `termsHash` + `tradeId` + `createdAtSeconds`, with immutable non-authority assertions embedded.
 */
export async function createLocalPaymentEvidenceRecord(
  input: CreateLocalPaymentEvidenceInput,
  sha256: Sha256DigestFn = defaultSha256,
): Promise<CoreResult<Readonly<LocalPaymentEvidenceRecord>>> {
  try {
    const raw = ownObject(
      input,
      ['termsHash', 'tradeId', 'role', 'kind', 'createdAtSeconds'],
      ['paymentReference', 'artifactSha256', 'note', 'counterpartyRailHint'],
    );
    const termsHash = parseHex32(raw.termsHash);
    const tradeId = parseHex32(raw.tradeId);
    const role = parseRole(raw.role);
    if (typeof raw.kind !== 'string' || !EVIDENCE_KINDS.includes(raw.kind as LocalEvidenceKind)) return fail('INVALID_INPUT');
    const kind = raw.kind as LocalEvidenceKind;
    const createdAtSeconds = parseU64(raw.createdAtSeconds, true).toString();

    const paymentReference = raw.paymentReference === undefined
      ? null
      : parseBoundedText(raw.paymentReference, PAYMENT_EVIDENCE_LIMITS.maxPaymentReferenceBytes);
    const artifactSha256 = raw.artifactSha256 === undefined ? null : parseHex32(raw.artifactSha256);
    const note = raw.note === undefined ? null : parseBoundedText(raw.note, PAYMENT_EVIDENCE_LIMITS.maxNoteBytes);
    let counterpartyRailHint: string | null = null;
    if (raw.counterpartyRailHint !== undefined) {
      if (typeof raw.counterpartyRailHint !== 'string' || !RAIL_HINT.test(raw.counterpartyRailHint)) return fail('INVALID_INPUT');
      counterpartyRailHint = raw.counterpartyRailHint;
    }

    // At least one local evidence payload (reference, artifact hash, or note) must be provided.
    if (paymentReference === null && artifactSha256 === null && note === null) return fail('INVALID_INPUT');

    const paymentReferenceSha256 = paymentReference === null
      ? null
      : await digestSha256Hex(sha256, concatBytes([utf8.encode('ref:'), utf8.encode(paymentReference)]));
    const noteSha256 = note === null
      ? null
      : await digestSha256Hex(sha256, concatBytes([utf8.encode('note:'), utf8.encode(note)]));

    const bindingDigest = await computeEvidenceBindingDigest({
      termsHash, tradeId, role, kind, createdAtSeconds,
      counterpartyRailHint, artifactSha256, paymentReferenceSha256, noteSha256,
    }, sha256);

    return Object.freeze({
      ok: true,
      value: Object.freeze({
        version: 1 as const,
        termsHash,
        tradeId,
        role,
        kind,
        createdAtSeconds,
        counterpartyRailHint,
        artifactSha256,
        paymentReferenceSha256,
        noteSha256,
        privateLocalFields: Object.freeze({ paymentReference, note }),
        bindingDigest,
        nonAuthority: PAYMENT_EVIDENCE_NON_AUTHORITY,
      }),
    });
  } catch (error) {
    return failureResult(error instanceof EvidenceReject ? error.code : 'INVALID_INPUT');
  }
}

/**
 * Verifies cryptographic binding of a local payment evidence record against the expected `termsHash` and `tradeId`.
 * Fails closed on any tampering, private-field digest mismatch, cross-trade reuse, or altered non-authority flags.
 */
export async function verifyLocalPaymentEvidenceRecord(
  record: unknown,
  expected: { readonly termsHash: string; readonly tradeId: string },
  sha256: Sha256DigestFn = defaultSha256,
): Promise<CoreResult<Readonly<LocalPaymentEvidenceRecord>>> {
  try {
    const exp = ownObject(expected, ['termsHash', 'tradeId']);
    const expTermsHash = parseHex32(exp.termsHash);
    const expTradeId = parseHex32(exp.tradeId);

    const raw = ownObject(record, [
      'version', 'termsHash', 'tradeId', 'role', 'kind', 'createdAtSeconds',
      'counterpartyRailHint', 'artifactSha256', 'paymentReferenceSha256', 'noteSha256',
      'privateLocalFields', 'bindingDigest', 'nonAuthority',
    ]);
    if (raw.version !== 1) return failureResult('UNSUPPORTED_VERSION');
    assertNonAuthority(raw.nonAuthority);
    const termsHash = parseHex32(raw.termsHash);
    const tradeId = parseHex32(raw.tradeId);
    const role = parseRole(raw.role);
    if (typeof raw.kind !== 'string' || !EVIDENCE_KINDS.includes(raw.kind as LocalEvidenceKind)) return fail('INVALID_INPUT');
    const kind = raw.kind as LocalEvidenceKind;
    const createdAtSeconds = parseU64(raw.createdAtSeconds, true).toString();
    const counterpartyRailHint = raw.counterpartyRailHint === null
      ? null
      : (typeof raw.counterpartyRailHint === 'string' && RAIL_HINT.test(raw.counterpartyRailHint) ? raw.counterpartyRailHint : fail('INVALID_INPUT'));
    const artifactSha256 = raw.artifactSha256 === null ? null : parseHex32(raw.artifactSha256);
    const paymentReferenceSha256 = raw.paymentReferenceSha256 === null ? null : parseHex32(raw.paymentReferenceSha256);
    const noteSha256 = raw.noteSha256 === null ? null : parseHex32(raw.noteSha256);
    const bindingDigest = parseHex32(raw.bindingDigest);

    const priv = ownObject(raw.privateLocalFields, ['paymentReference', 'note']);
    const paymentReference = priv.paymentReference === null
      ? null
      : parseBoundedText(priv.paymentReference, PAYMENT_EVIDENCE_LIMITS.maxPaymentReferenceBytes);
    const note = priv.note === null ? null : parseBoundedText(priv.note, PAYMENT_EVIDENCE_LIMITS.maxNoteBytes);

    if ((paymentReference === null) !== (paymentReferenceSha256 === null)) return failureResult('INTEGRITY_FAILURE');
    if ((note === null) !== (noteSha256 === null)) return failureResult('INTEGRITY_FAILURE');
    if (paymentReference === null && artifactSha256 === null && note === null) return failureResult('INTEGRITY_FAILURE');

    if (termsHash !== expTermsHash || tradeId !== expTradeId) return failureResult('CONFLICT');

    if (paymentReference !== null) {
      const refHash = await digestSha256Hex(sha256, concatBytes([utf8.encode('ref:'), utf8.encode(paymentReference)]));
      if (refHash !== paymentReferenceSha256) return failureResult('INTEGRITY_FAILURE');
    }
    if (note !== null) {
      const nHash = await digestSha256Hex(sha256, concatBytes([utf8.encode('note:'), utf8.encode(note)]));
      if (nHash !== noteSha256) return failureResult('INTEGRITY_FAILURE');
    }
    const recomputed = await computeEvidenceBindingDigest({
      termsHash, tradeId, role, kind, createdAtSeconds,
      counterpartyRailHint, artifactSha256, paymentReferenceSha256, noteSha256,
    }, sha256);
    if (recomputed !== bindingDigest) return failureResult('INTEGRITY_FAILURE');

    return Object.freeze({
      ok: true,
      value: Object.freeze({
        version: 1 as const,
        termsHash,
        tradeId,
        role,
        kind,
        createdAtSeconds,
        counterpartyRailHint,
        artifactSha256,
        paymentReferenceSha256,
        noteSha256,
        privateLocalFields: Object.freeze({ paymentReference, note }),
        bindingDigest,
        nonAuthority: PAYMENT_EVIDENCE_NON_AUTHORITY,
      }),
    });
  } catch (error) {
    return failureResult(error instanceof EvidenceReject ? error.code : 'INVALID_INPUT');
  }
}

/**
 * Produces a privacy-preserving public summary of a local evidence record.
 * Never exposes raw payment references or raw notes; optional note preview is strictly redacted and length-capped.
 */
export function buildPublicEvidenceSummary(
  record: LocalPaymentEvidenceRecord,
  options?: { readonly includeRedactedPreview?: boolean },
): CoreResult<Readonly<PublicPaymentEvidenceSummary>> {
  try {
    const raw = ownObject(record, [
      'version', 'termsHash', 'tradeId', 'role', 'kind', 'createdAtSeconds',
      'counterpartyRailHint', 'artifactSha256', 'paymentReferenceSha256', 'noteSha256',
      'privateLocalFields', 'bindingDigest', 'nonAuthority',
    ]);
    if (raw.version !== 1) return failureResult('UNSUPPORTED_VERSION');
    assertNonAuthority(raw.nonAuthority);
    const termsHash = parseHex32(raw.termsHash);
    const tradeId = parseHex32(raw.tradeId);
    const role = parseRole(raw.role);
    if (typeof raw.kind !== 'string' || !EVIDENCE_KINDS.includes(raw.kind as LocalEvidenceKind)) return fail('INVALID_INPUT');
    const kind = raw.kind as LocalEvidenceKind;
    const createdAtSeconds = parseU64(raw.createdAtSeconds, true).toString();
    const counterpartyRailHint = raw.counterpartyRailHint === null
      ? null
      : (typeof raw.counterpartyRailHint === 'string' && RAIL_HINT.test(raw.counterpartyRailHint) ? raw.counterpartyRailHint : fail('INVALID_INPUT'));
    const bindingDigest = parseHex32(raw.bindingDigest);
    const priv = ownObject(raw.privateLocalFields, ['paymentReference', 'note']);

    let includePreview = false;
    if (options !== undefined) {
      const opt = ownObject(options, [], ['includeRedactedPreview']);
      if (opt.includeRedactedPreview !== undefined) {
        if (typeof opt.includeRedactedPreview !== 'boolean') return fail('INVALID_INPUT');
        includePreview = opt.includeRedactedPreview;
      }
    }

    let redactedNotePreview: string | null = null;
    if (includePreview && typeof priv.note === 'string') {
      const sanitized = redactSensitivePii(priv.note).replace(/\s+/g, ' ').trim();
      redactedNotePreview = sanitized.length > PAYMENT_EVIDENCE_LIMITS.maxRedactedPreviewChars
        ? `${sanitized.slice(0, PAYMENT_EVIDENCE_LIMITS.maxRedactedPreviewChars)}...`
        : sanitized;
    }

    return Object.freeze({
      ok: true,
      value: Object.freeze({
        termsHash,
        tradeId,
        role,
        kind,
        createdAtSeconds,
        counterpartyRailHint,
        bindingDigest,
        hasPaymentReference: raw.paymentReferenceSha256 !== null,
        hasArtifactHash: raw.artifactSha256 !== null,
        hasNote: raw.noteSha256 !== null,
        redactedNotePreview,
        piiStripped: true as const,
        nonAuthority: PAYMENT_EVIDENCE_NON_AUTHORITY,
      }),
    });
  } catch (error) {
    return failureResult(error instanceof EvidenceReject ? error.code : 'INVALID_INPUT');
  }
}

/**
 * Invokes an optional payment proof provider if configured, strictly validating its output as advisory-only.
 * When `provider` is `null` or `undefined` (default), returns an empty advisory assessment with zero provider dependency.
 * Throwing, hostile, or malformed provider outputs degrade safely without ever blocking manual settlement.
 */
export async function evaluateOptionalPaymentProof(
  provider: OptionalPaymentProofProvider | null | undefined = null,
  request: OptionalPaymentProofRequest,
  signal?: AbortSignal,
): Promise<Readonly<AdvisoryPaymentProofAssessment>> {
  const none = (
    providerConfigured: boolean,
    providerId: string | null,
    advisoryVerdict: AdvisoryProofVerdict,
  ): Readonly<AdvisoryPaymentProofAssessment> => Object.freeze({
    providerConfigured,
    providerId,
    advisoryVerdict,
    proofReferenceHash: null,
    evaluatedAtSeconds: null,
    advisoryOnly: true as const,
    requiredForSettlement: false as const,
    nonAuthority: PAYMENT_EVIDENCE_NON_AUTHORITY,
  });

  if (provider === null || provider === undefined) return none(false, null, 'none');

  let providerId: string;
  let evaluateFn: OptionalPaymentProofProvider['evaluate'];
  try {
    const idDesc = Object.getOwnPropertyDescriptor(provider, 'providerId');
    const fnDesc = Object.getOwnPropertyDescriptor(provider, 'evaluate');
    if (!idDesc || !('value' in idDesc) || typeof idDesc.value !== 'string' || !PROVIDER_ID.test(idDesc.value)) {
      return none(true, null, 'invalid-provider-output');
    }
    if (!fnDesc || !('value' in fnDesc) || typeof fnDesc.value !== 'function') {
      return none(true, idDesc.value, 'invalid-provider-output');
    }
    providerId = idDesc.value;
    evaluateFn = fnDesc.value as OptionalPaymentProofProvider['evaluate'];
  } catch {
    return none(true, null, 'invalid-provider-output');
  }

  let validatedReq: OptionalPaymentProofRequest;
  try {
    const raw = ownObject(request, ['termsHash', 'tradeId', 'evidenceBindingDigests']);
    const termsHash = parseHex32(raw.termsHash);
    const tradeId = parseHex32(raw.tradeId);
    if (!Array.isArray(raw.evidenceBindingDigests) || raw.evidenceBindingDigests.length > PAYMENT_EVIDENCE_LIMITS.maxEvidenceRecordsPerTrade) {
      return none(true, providerId, 'invalid-provider-output');
    }
    const digests = Object.freeze(raw.evidenceBindingDigests.map(item => parseHex32(item)));
    validatedReq = Object.freeze({ termsHash, tradeId, evidenceBindingDigests: digests });
  } catch {
    return none(true, providerId, 'invalid-provider-output');
  }

  let output: unknown;
  try {
    output = await evaluateFn.call(provider, validatedReq, signal);
  } catch {
    return none(true, providerId, 'unavailable');
  }

  // Strictly read only allowed own enumerable data descriptors; any extra or spoofed authority fields are discarded/refused.
  try {
    if (typeof output !== 'object' || output === null || Array.isArray(output)) {
      return none(true, providerId, 'invalid-provider-output');
    }
    const readOwn = (key: string): unknown => {
      const d = Object.getOwnPropertyDescriptor(output, key);
      if (!d || !d.enumerable || !('value' in d)) return undefined;
      return d.value;
    };
    const outProviderId = readOwn('providerId');
    const verdict = readOwn('verdict');
    const evaluatedAt = readOwn('evaluatedAtSeconds');
    const refHash = readOwn('proofReferenceHash');
    if (outProviderId !== providerId) return none(true, providerId, 'invalid-provider-output');
    if (verdict !== 'matched' && verdict !== 'unmatched' && verdict !== 'inconclusive' && verdict !== 'unavailable') {
      return none(true, providerId, 'invalid-provider-output');
    }
    const evaluatedAtSeconds = parseU64(evaluatedAt, true).toString();
    let proofReferenceHash: string | null = null;
    if (refHash !== undefined && refHash !== null) {
      proofReferenceHash = parseHex32(refHash);
    }
    return Object.freeze({
      providerConfigured: true,
      providerId,
      advisoryVerdict: verdict,
      proofReferenceHash,
      evaluatedAtSeconds,
      advisoryOnly: true as const,
      requiredForSettlement: false as const,
      nonAuthority: PAYMENT_EVIDENCE_NON_AUTHORITY,
    });
  } catch {
    return none(true, providerId, 'invalid-provider-output');
  }
}

/**
 * Restores and evaluates the exact manual settlement workflow state from local evidence,
 * local risk acknowledgment, authoritative on-chain escrow state, and an optional advisory proof provider.
 *
 * Precedence guarantee: authoritative chain escrow state ALWAYS wins over local notes, acknowledgments,
 * and optional proof providers.
 */
export async function recoverManualSettlementState(
  input: RecoverManualSettlementInput,
  sha256: Sha256DigestFn = defaultSha256,
  signal?: AbortSignal,
): Promise<CoreResult<Readonly<RecoveredManualSettlementState>>> {
  try {
    const raw = ownObject(
      input,
      ['termsHash', 'tradeId', 'role', 'escrowExpirySeconds', 'chain', 'localAcknowledgment', 'localEvidenceRecords'],
      ['paymentDeadlineSeconds', 'paymentCutoffBufferSeconds', 'deviceTimeSeconds', 'sellerIndependentlyVerifiedReceipt', 'optionalProofProvider', 'includeRedactedNotePreview'],
    );
    const termsHash = parseHex32(raw.termsHash);
    const tradeId = parseHex32(raw.tradeId);
    const role = parseRole(raw.role);
    const escrowExpirySeconds = parseU64(raw.escrowExpirySeconds, true).toString();

    const sellerIndependentlyVerifiedReceipt = raw.sellerIndependentlyVerifiedReceipt === undefined
      ? false
      : typeof raw.sellerIndependentlyVerifiedReceipt === 'boolean' ? raw.sellerIndependentlyVerifiedReceipt : fail('INVALID_INPUT');
    const includeRedactedNotePreview = raw.includeRedactedNotePreview === undefined
      ? false
      : typeof raw.includeRedactedNotePreview === 'boolean' ? raw.includeRedactedNotePreview : fail('INVALID_INPUT');

    if (!Array.isArray(raw.localEvidenceRecords) || raw.localEvidenceRecords.length > PAYMENT_EVIDENCE_LIMITS.maxEvidenceRecordsPerTrade) {
      return fail(Array.isArray(raw.localEvidenceRecords) ? 'LIMIT_EXCEEDED' : 'INVALID_INPUT');
    }

    // Validate local acknowledgment strictly against (termsHash, tradeId, role). Invalid or foreign ack is ignored.
    let localAcknowledgmentValid = false;
    if (raw.localAcknowledgment !== null) {
      const ackCheck = await verifyPaymentRiskAcknowledgment(raw.localAcknowledgment, { termsHash, tradeId, role }, sha256);
      localAcknowledgmentValid = ackCheck.ok;
    }

    // Validate each local evidence record against (termsHash, tradeId); produce PII-stripped public summaries.
    const validSummaries: PublicPaymentEvidenceSummary[] = [];
    const validDigests: string[] = [];
    let ignoredInvalidEvidenceCount = 0;
    for (const candidate of raw.localEvidenceRecords) {
      const checked = await verifyLocalPaymentEvidenceRecord(candidate, { termsHash, tradeId }, sha256);
      if (!checked.ok) {
        ignoredInvalidEvidenceCount++;
        continue;
      }
      const summary = buildPublicEvidenceSummary(checked.value, { includeRedactedPreview: includeRedactedNotePreview });
      if (!summary.ok) {
        ignoredInvalidEvidenceCount++;
        continue;
      }
      validSummaries.push(summary.value);
      validDigests.push(checked.value.bindingDigest);
    }

    // Parse optional chain snapshot strictly.
    let chain: AuthoritativeEscrowChainSnapshot | null = null;
    if (raw.chain !== null) {
      const c = ownObject(raw.chain, ['tradeId', 'state', 'finality', 'health', 'chainTimeSeconds']);
      const cTradeId = parseHex32(c.tradeId);
      if (c.state !== 'absent' && c.state !== 'funded' && c.state !== 'released' && c.state !== 'refunded') return fail('INVALID_INPUT');
      if (c.finality !== 'pending' && c.finality !== 'confirmed' && c.finality !== 'finalized') return fail('INVALID_INPUT');
      if (c.health !== 'loading' && c.health !== 'fresh' && c.health !== 'stale' && c.health !== 'unavailable' && c.health !== 'reorged') return fail('INVALID_INPUT');
      const chainTimeSeconds = c.chainTimeSeconds === null ? null : parseU64(c.chainTimeSeconds, false).toString();
      chain = Object.freeze({ tradeId: cTradeId, state: c.state, finality: c.finality, health: c.health, chainTimeSeconds });
    }

    // Optional advisory proof provider (defaults to null -> zero external dependency).
    const provider = (raw.optionalProofProvider ?? null) as OptionalPaymentProofProvider | null;
    const advisoryProof = await evaluateOptionalPaymentProof(
      provider,
      { termsHash, tradeId, evidenceBindingDigests: Object.freeze(validDigests) },
      signal,
    );

    const buildOutput = (
      phase: ManualSettlementPhase,
      paymentInstructionsVisible: boolean,
      deadlineEligibility: Readonly<PaymentDeadlineEligibility> | null,
      checklist: SellerConfirmationChecklist,
    ): CoreResult<Readonly<RecoveredManualSettlementState>> => {
      const sellerReady =
        role === 'seller' &&
        checklist.escrowFundedAndFinalized &&
        checklist.beforeEscrowExpiry &&
        checklist.sellerRiskAcknowledged &&
        checklist.sellerIndependentlyVerifiedAccountReceipt;
      return Object.freeze({
        ok: true,
        value: Object.freeze({
          termsHash,
          tradeId,
          role,
          phase,
          paymentInstructionsVisible,
          localAcknowledgmentValid,
          deadlineEligibility,
          sellerConfirmationChecklist: Object.freeze(checklist),
          sellerReadyForManualRelease: sellerReady,
          authorizesOnChainRelease: false as const,
          publicEvidenceSummaries: Object.freeze(validSummaries),
          ignoredInvalidEvidenceCount,
          advisoryProof,
          chainAuthoritative: true as const,
          manualWorkflowIndependent: true as const,
          nonAuthority: PAYMENT_EVIDENCE_NON_AUTHORITY,
        }),
      });
    };

    const emptyChecklist: SellerConfirmationChecklist = {
      escrowFundedAndFinalized: false,
      beforeEscrowExpiry: false,
      sellerRiskAcknowledged: role === 'seller' && localAcknowledgmentValid,
      sellerIndependentlyVerifiedAccountReceipt: role === 'seller' && sellerIndependentlyVerifiedReceipt,
    };

    // Authoritative chain checks ALWAYS take precedence over local evidence and advisory proof verdicts.
    if (chain === null) {
      return buildOutput('awaiting-finalized-escrow', false, null, emptyChecklist);
    }
    if (chain.tradeId !== tradeId || chain.health === 'reorged') {
      return buildOutput('blocked-integrity-conflict', false, null, emptyChecklist);
    }
    if (chain.health !== 'fresh' || chain.finality !== 'finalized') {
      return buildOutput('awaiting-finalized-escrow', false, null, emptyChecklist);
    }
    if (chain.state === 'released') {
      return buildOutput('settled-released', false, null, emptyChecklist);
    }
    if (chain.state === 'refunded') {
      return buildOutput('settled-refunded', false, null, emptyChecklist);
    }
    if (chain.state !== 'funded' || chain.chainTimeSeconds === null) {
      return buildOutput('awaiting-finalized-escrow', false, null, emptyChecklist);
    }

    // Finalized fresh funded escrow with known chain time -> evaluate payment deadline eligibility.
    const deadlineInput: PaymentDeadlineEligibilityInput = {
      escrowExpirySeconds,
      chainTimeSeconds: chain.chainTimeSeconds,
      ...(raw.deviceTimeSeconds !== undefined ? { deviceTimeSeconds: raw.deviceTimeSeconds as string | null } : {}),
      ...(raw.paymentDeadlineSeconds !== undefined ? { paymentDeadlineSeconds: raw.paymentDeadlineSeconds as string } : {}),
      ...(raw.paymentCutoffBufferSeconds !== undefined ? { paymentCutoffBufferSeconds: raw.paymentCutoffBufferSeconds as number } : {}),
    };
    const deadlineResult = evaluatePaymentDeadlineEligibility(deadlineInput);
    if (!deadlineResult.ok) return deadlineResult;
    const deadline = deadlineResult.value;

    const checklist: SellerConfirmationChecklist = {
      escrowFundedAndFinalized: true,
      beforeEscrowExpiry: deadline.sellerMayReleaseBeforeExpiry,
      sellerRiskAcknowledged: role === 'seller' && localAcknowledgmentValid,
      sellerIndependentlyVerifiedAccountReceipt: role === 'seller' && sellerIndependentlyVerifiedReceipt,
    };

    if (deadline.state === 'escrow-expired-refund-eligible') {
      return buildOutput('escrow-expired-refund-eligible', false, deadline, checklist);
    }

    if (role === 'seller' && checklist.sellerRiskAcknowledged && checklist.sellerIndependentlyVerifiedAccountReceipt) {
      return buildOutput('seller-confirmation-ready', false, deadline, checklist);
    }

    if (!localAcknowledgmentValid) {
      // Present payment instructions / settlement risk notice, requiring explicit trade-bound acknowledgment before acting.
      return buildOutput('instructions-presented', deadline.buyerMayInitiatePayment, deadline, checklist);
    }

    if (deadline.state === 'post-payment-deadline-before-escrow-expiry') {
      return buildOutput('payment-deadline-passed-awaiting-settlement', false, deadline, checklist);
    }

    return buildOutput('risk-acknowledged-awaiting-payment', role === 'buyer' && deadline.buyerMayInitiatePayment, deadline, checklist);
  } catch (error) {
    return failureResult(error instanceof EvidenceReject ? error.code : 'INVALID_INPUT');
  }
}
