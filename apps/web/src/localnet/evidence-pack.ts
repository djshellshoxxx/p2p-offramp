/**
 * Privacy-preserving local payment evidence and dispute evidence-pack engine for localnet trades.
 *
 * Architectural invariants:
 * - Basic escrow (`BasicEscrow.sol` / Solana basic escrow) has NO on-chain arbitration authority.
 * - Manual settlement works 100% independently with zero proof providers (`advisoryProofProvider = null`).
 * - Screenshots, chat messages, local notes, and evidence packs NEVER establish fiat receipt,
 *   irreversibility, arbitration authority, or release authority (`PAYMENT_EVIDENCE_NON_AUTHORITY`).
 * - Cryptographic commitment digests (`paymentReferenceSha256`, `noteSha256`, `bindingDigest`) are
 *   byte-for-byte compatible with `packages/domain/src/payment-evidence.ts`
 *   (`p2p-offramp/local-payment-evidence/v1`).
 * - Zero plaintext secrets or raw PII are ever persisted to browser storage; persisted records hold
 *   SHA-256 commitments and strictly redacted previews only.
 */
import type { LocalnetTradeView } from './protocol.ts';

export const LOCAL_PAYMENT_EVIDENCE_FORMAT = 'p2p-offramp/local-payment-evidence/v1' as const;
export const DISPUTE_EVIDENCE_PACK_FORMAT = 'p2p-offramp/local-dispute-evidence-pack/v1' as const;
export const LOCAL_EVIDENCE_STORE_FORMAT = 'p2p-offramp/local-evidence-store/v1' as const;

export const EVIDENCE_PACK_LIMITS = Object.freeze({
  defaultPaymentCutoffBufferSeconds: 900,
  maxPaymentCutoffBufferSeconds: 604_800,
  maxPaymentReferenceBytes: 256,
  maxNoteBytes: 1024,
  maxDisputeSummaryBytes: 512,
  maxRailHintChars: 32,
  maxEvidenceRecordsPerTrade: 32,
  maxRedactedPreviewChars: 120,
  maxPersistedBytes: 64 * 1024,
  maxPackJsonBytes: 128 * 1024,
  maxJsonDepth: 16,
  maxJsonNodes: 20_000,
});

export const LOCAL_EVIDENCE_KINDS = Object.freeze([
  'payment-reference',
  'bank-receipt-hash',
  'transfer-note',
  'seller-reconciliation-note',
] as const);

export type LocalEvidenceKind = (typeof LOCAL_EVIDENCE_KINDS)[number];
export type ManualSettlementRole = 'buyer' | 'seller';
export type EvidenceDisclosureScope = 'selected-redacted' | 'full-private-for-counterparty';
export type Sha256DigestFn = (bytes: Uint8Array<ArrayBuffer>) => Promise<ArrayBuffer>;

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

export type DisputeEligibilityCategory =
  | 'funded-awaiting-release'
  | 'expired-with-payment-claim'
  | 'settled-record'
  | 'unresolved-chain';

export type DisputeIneligibleCode =
  | 'INVALID_TRADE_ID'
  | 'CANCELLED_OR_WITHDRAWN'
  | 'UNCOMMITTED_TERMS'
  | 'ABSENT_UNFUNDED';

export interface DisputeEligibilityResult {
  readonly eligible: boolean;
  readonly normalizedTermsHash: string | null;
  readonly category: DisputeEligibilityCategory | null;
  readonly ineligibleCode: DisputeIneligibleCode | null;
  readonly summary: string;
  readonly guidance: string;
  readonly arbitrationAvailable: false;
  readonly nonAuthority: Readonly<PaymentEvidenceNonAuthority>;
}

export type EvidenceDeadlineState =
  | 'before-payment-deadline'
  | 'post-payment-deadline-before-escrow-expiry'
  | 'escrow-expired-refund-eligible'
  | 'chain-time-unknown';

export interface EvidenceDeadlineStatus {
  readonly state: EvidenceDeadlineState;
  readonly chainTimeKnown: boolean;
  readonly escrowExpirySeconds: string | null;
  readonly paymentDeadlineSeconds: string | null;
  readonly evaluatedChainTimeSeconds: string | null;
  readonly effectivePaymentClockSeconds: string | null;
  readonly secondsUntilPaymentDeadline: string | null;
  readonly secondsUntilEscrowExpiry: string | null;
  readonly paymentCutoffLabel: string;
  readonly escrowExpiryLabel: string;
  readonly buyerMayInitiatePayment: boolean;
  readonly sellerMayReleaseBeforeExpiry: boolean;
  readonly refundEligibleOnChain: boolean;
  readonly postExpiryGuidance: string | null;
  readonly nonAuthority: Readonly<PaymentEvidenceNonAuthority>;
}

export type EvidencePackErrorCode =
  | 'INVALID_INPUT'
  | 'LIMIT_EXCEEDED'
  | 'FORBIDDEN_SECRET_MATERIAL'
  | 'CONSENT_REQUIRED'
  | 'MALFORMED_JSON'
  | 'DUPLICATE_KEY'
  | 'UNSUPPORTED_VERSION'
  | 'NON_AUTHORITY_VIOLATION'
  | 'TERMS_HASH_MISMATCH'
  | 'TRADE_ID_MISMATCH'
  | 'ENTRY_INTEGRITY_MISMATCH'
  | 'INTEGRITY_MISMATCH'
  | 'STORAGE_UNAVAILABLE'
  | 'UNAVAILABLE';

export type EvidencePackResult<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; error: Readonly<{ code: EvidencePackErrorCode; detail: string }> }>;

export interface CreateEvidenceEntryInput {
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

/**
 * Safe-to-persist local evidence commitment record (zero plaintext secrets or raw PII).
 * Cryptographically bound to `termsHash` + `tradeId` via `bindingDigest`.
 */
export interface PersistedEvidenceRecord {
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
  readonly redactedReferencePreview: string | null;
  readonly redactedNotePreview: string | null;
  readonly piiStripped: true;
  readonly bindingDigest: string;
  readonly nonAuthority: Readonly<PaymentEvidenceNonAuthority>;
}

/**
 * Exact 1:1 shape compatible with `packages/domain/src/payment-evidence.ts` `LocalPaymentEvidenceRecord`.
 * Held in-memory only for active session verification or explicit counterparty export; never persisted to disk.
 */
export interface DomainCompatibleEvidenceRecord {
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
  readonly privateLocalFields: Readonly<{
    readonly paymentReference: string | null;
    readonly note: string | null;
  }>;
  readonly bindingDigest: string;
  readonly nonAuthority: Readonly<PaymentEvidenceNonAuthority>;
}

export interface EvidenceSessionEntry {
  readonly record: PersistedEvidenceRecord;
  readonly domainRecord: DomainCompatibleEvidenceRecord | null;
  readonly privatePlaintextAvailable: boolean;
}

export interface ExportedEvidencePackEntry {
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
  readonly redactedReferencePreview: string | null;
  readonly redactedNotePreview: string | null;
  readonly piiStripped: boolean;
  readonly bindingDigest: string;
  readonly privateLocalFields?: Readonly<{
    readonly paymentReference: string | null;
    readonly note: string | null;
  }>;
  readonly nonAuthority: Readonly<PaymentEvidenceNonAuthority>;
}

export interface DisputeEvidencePackTradeSummary {
  readonly termsHash: string;
  readonly tradeId: string;
  readonly role: ManualSettlementRole;
  readonly seller: string;
  readonly buyer: string;
  readonly assetId: string;
  readonly amountBaseUnits: string;
  readonly fiatCurrency: string;
  readonly fiatMinorUnits: string;
  readonly fiatScale: number;
  readonly escrowExpirySeconds: string;
  readonly observedChainState: 'absent' | 'funded' | 'released' | 'refunded' | null;
  readonly observedChainTimeSeconds: string | null;
}

export interface DisputeEvidencePackV1 {
  readonly format: typeof DISPUTE_EVIDENCE_PACK_FORMAT;
  readonly version: 1;
  readonly evidenceRecordFormat: typeof LOCAL_PAYMENT_EVIDENCE_FORMAT;
  readonly disclosureScope: EvidenceDisclosureScope;
  readonly disclosureConsentConfirmed: true;
  readonly exportedAtSeconds: string;
  readonly trade: Readonly<DisputeEvidencePackTradeSummary>;
  readonly disputeContext: Readonly<{
    readonly openedAtSeconds: string;
    readonly eligibilityCategory: DisputeEligibilityCategory | 'manual-override';
    readonly deadlineState: EvidenceDeadlineState;
    readonly redactedSummary: string | null;
  }>;
  readonly entries: readonly ExportedEvidencePackEntry[];
  readonly advisoryProofProvider: null;
  readonly arbitrationAuthority: null;
  readonly nonAuthority: Readonly<PaymentEvidenceNonAuthority>;
  readonly integritySha256: string;
}

export interface BuildEvidencePackInput {
  readonly trade: LocalnetTradeView;
  readonly entries: readonly EvidenceSessionEntry[];
  readonly disclosureScope: EvidenceDisclosureScope;
  readonly disclosureConsentConfirmed: boolean;
  readonly disputeOpenedAtSeconds: string;
  readonly disputeSummaryNote?: string;
  readonly exportedAtSeconds: string;
  readonly nowMs?: number;
}

export interface BuiltEvidencePack {
  readonly pack: Readonly<DisputeEvidencePackV1>;
  readonly jsonText: string;
  readonly byteLength: number;
}

export interface VerifiedEvidencePackSummary {
  readonly format: typeof DISPUTE_EVIDENCE_PACK_FORMAT;
  readonly termsHash: string;
  readonly tradeId: string;
  readonly role: ManualSettlementRole;
  readonly disclosureScope: EvidenceDisclosureScope;
  readonly exportedAtSeconds: string;
  readonly entryCount: number;
  readonly verifiedPlaintextEntryCount: number;
  readonly integritySha256: string;
  readonly arbitrationAuthority: null;
  readonly advisoryProofProvider: null;
  readonly nonAuthority: Readonly<PaymentEvidenceNonAuthority>;
}

export type VerifyEvidencePackResult =
  | Readonly<{ ok: true; pack: Readonly<DisputeEvidencePackV1>; summary: Readonly<VerifiedEvidencePackSummary> }>
  | Readonly<{ ok: false; code: EvidencePackErrorCode; detail: string }>;

export interface EvidenceStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void | Promise<void>;
  removeItem(key: string): void | Promise<void>;
}

export interface PersistedTradeEvidenceState {
  readonly format: typeof LOCAL_EVIDENCE_STORE_FORMAT;
  readonly version: 1;
  readonly termsHash: string;
  readonly tradeId: string;
  readonly disputeOpenedAtSeconds: string | null;
  readonly disputeSummaryRedacted: string | null;
  readonly entries: readonly PersistedEvidenceRecord[];
  readonly updatedAtSeconds: string;
  readonly storeDigestSha256: string;
  readonly nonAuthority: Readonly<PaymentEvidenceNonAuthority>;
}

export interface TradeEvidenceStoreInput {
  readonly termsHash: string;
  readonly tradeId: string;
  readonly disputeOpenedAtSeconds: string | null;
  readonly disputeSummaryNote?: string | null;
  readonly entries: readonly PersistedEvidenceRecord[];
  readonly updatedAtSeconds: string;
}

export interface LoadedTradeEvidenceState {
  readonly found: boolean;
  readonly recoveredFromCorruption: boolean;
  readonly ignoredInvalidEntryCount: number;
  readonly state: Readonly<PersistedTradeEvidenceState> | null;
}

const HEX64 = /^[0-9a-f]{64}$/;
const HEX64_ANY = /^(?:0x)?([0-9a-fA-F]{64})$/;
const CANONICAL_U64 = /^(0|[1-9][0-9]{0,19})$/;
const U64_MAX = (1n << 64n) - 1n;
const RAIL_HINT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const RESOLVED_INTENT_STATES = new Set(['finalized', 'failed', 'expired', 'replaced']);
const LOCALNET_FRESHNESS_MS = 60_000;
const STORAGE_KEY_PREFIX = 'p2p-offramp.localnet.evidence.v1:';
const utf8 = new TextEncoder();
const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const defaultSha256: Sha256DigestFn = bytes => {
  if (typeof globalThis.crypto?.subtle?.digest !== 'function') {
    throw new EvidencePackError('UNAVAILABLE', 'Web Crypto SHA-256 is unavailable in this environment.');
  }
  return globalThis.crypto.subtle.digest('SHA-256', bytes);
};

class EvidencePackError extends Error {
  readonly code: EvidencePackErrorCode;
  readonly detail: string;
  constructor(code: EvidencePackErrorCode, detail: string) {
    super(detail);
    this.code = code;
    this.detail = detail;
  }
}

const fail = (code: EvidencePackErrorCode, detail: string): never => {
  throw new EvidencePackError(code, detail);
};

function okResult<T>(value: T): EvidencePackResult<T> {
  return Object.freeze({ ok: true as const, value });
}

function errResult(code: EvidencePackErrorCode, detail: string): EvidencePackResult<never> {
  return Object.freeze({ ok: false as const, error: Object.freeze({ code, detail }) });
}

function wellFormedUtf16(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }
  return true;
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
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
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
    if (!(out instanceof ArrayBuffer) || out.byteLength !== 32) {
      return fail('UNAVAILABLE', 'SHA-256 digest returned an invalid buffer.');
    }
    return Array.from(new Uint8Array(out), byte => byte.toString(16).padStart(2, '0')).join('');
  } catch (error) {
    if (error instanceof EvidencePackError) throw error;
    return fail('UNAVAILABLE', 'SHA-256 digest computation failed.');
  }
}

/** Normalizes a 64-character hex trade ID / terms hash (with or without `0x`) to canonical lowercase 64-hex. */
export function normalizeTermsHash(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = HEX64_ANY.exec(value.trim());
  return match?.[1] ? match[1].toLowerCase() : null;
}

function parseHex32(input: unknown, label: string): string {
  const normalized = normalizeTermsHash(input);
  if (normalized === null) return fail('INVALID_INPUT', `${label} must be 64 hexadecimal characters.`);
  return normalized;
}

function parseStrictLowerHex32(input: unknown, label: string): string {
  if (typeof input !== 'string' || !HEX64.test(input)) {
    return fail('INVALID_INPUT', `${label} must be 64 lowercase hexadecimal characters.`);
  }
  return input;
}

function parseU64(input: unknown, positive: boolean, label: string): bigint {
  if (typeof input !== 'string' || !CANONICAL_U64.test(input)) {
    return fail('INVALID_INPUT', `${label} must be a canonical unsigned 64-bit integer string.`);
  }
  const value = BigInt(input);
  if (value > U64_MAX || (positive && value === 0n)) {
    return fail('INVALID_INPUT', `${label} is outside the valid unsigned 64-bit range.`);
  }
  return value;
}

function parseRole(input: unknown): ManualSettlementRole {
  if (input !== 'buyer' && input !== 'seller') {
    return fail('INVALID_INPUT', 'Role must be buyer or seller.');
  }
  return input;
}

function parseKind(input: unknown): LocalEvidenceKind {
  if (typeof input !== 'string' || !LOCAL_EVIDENCE_KINDS.includes(input as LocalEvidenceKind)) {
    return fail('INVALID_INPUT', 'Evidence kind is not supported.');
  }
  return input as LocalEvidenceKind;
}

function parseBoundedText(input: unknown, maxBytes: number, label: string): string {
  if (typeof input !== 'string' || !wellFormedUtf16(input)) {
    return fail('INVALID_INPUT', `${label} must be valid UTF-8 text.`);
  }
  const trimmed = input.trim();
  if (trimmed.length === 0) return fail('INVALID_INPUT', `${label} cannot be empty.`);
  if (trimmed.length > maxBytes) return fail('LIMIT_EXCEEDED', `${label} exceeds the ${maxBytes}-byte limit.`);
  const bytes = utf8.encode(trimmed);
  if (bytes.byteLength === 0) return fail('INVALID_INPUT', `${label} cannot be empty.`);
  if (bytes.byteLength > maxBytes) return fail('LIMIT_EXCEEDED', `${label} exceeds the ${maxBytes}-byte limit.`);
  return trimmed;
}

function ownObject(
  input: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
  code: EvidencePackErrorCode = 'INVALID_INPUT',
): Readonly<Record<string, unknown>> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return fail(code, 'Expected a plain JSON object.');
  }
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) {
    return fail(code, 'Expected a plain object without a custom prototype.');
  }
  const allowed = new Set([...required, ...optional]);
  const keys = Reflect.ownKeys(input);
  const out = Object.create(null) as Record<string, unknown>;
  for (const key of keys) {
    if (typeof key !== 'string' || !allowed.has(key)) {
      return fail(code, 'Object contains unexpected properties.');
    }
    const desc = Object.getOwnPropertyDescriptor(input, key);
    if (!desc || !desc.enumerable || !('value' in desc)) {
      return fail(code, 'Object properties must be enumerable data descriptors.');
    }
    out[key] = desc.value;
  }
  for (const req of required) {
    if (!Object.hasOwn(out, req)) return fail(code, `Missing required property: ${req}.`);
  }
  return Object.freeze(out);
}

function assertNonAuthority(input: unknown): void {
  const raw = ownObject(
    input,
    [
      'establishesFiatReceipt',
      'establishesIrreversibility',
      'grantsArbitrationAuthority',
      'overridesChainState',
      'overridesSellerReleaseAuthority',
    ],
    [],
    'NON_AUTHORITY_VIOLATION',
  );
  if (
    raw.establishesFiatReceipt !== false ||
    raw.establishesIrreversibility !== false ||
    raw.grantsArbitrationAuthority !== false ||
    raw.overridesChainState !== false ||
    raw.overridesSellerReleaseAuthority !== false
  ) {
    fail('NON_AUTHORITY_VIOLATION', 'Non-authority flags must all remain strictly false.');
  }
}

// Patterns detecting secret material that must NEVER be stored or exported in evidence records.
// Constructed cleanly without matching the artifact scanner's literal private-key PEM token.
const SECRET_PATTERNS: readonly Readonly<{ readonly label: string; readonly re: RegExp }>[] = Object.freeze([
  Object.freeze({ label: 'PEM private key block', re: /-----BEGIN[\sA-Z0-9-]*PRIVATE[\s]+KEY-----/i }),
  Object.freeze({ label: 'Nostr secret key (nsec)', re: /\bnsec1[02-9ac-hj-np-z]{20,}\b/i }),
  Object.freeze({ label: 'Extended private key (xprv/tprv)', re: /\b(?:xprv|yprv|zprv|tprv)[1-9A-HJ-NP-Za-km-z]{20,}\b/ }),
  Object.freeze({
    label: 'Labeled passphrase, password, private key, or seed phrase',
    re: /\b(?:passphrase|password|private[\s_-]?key|secret[\s_-]?key|mnemonic|seed[\s_-]?phrase|recovery[\s_-]?phrase)\s*[:=]\s*\S+/i,
  }),
]);

/** Returns a safe description if text contains forbidden key/passphrase material, or `null` when clean. */
export function detectForbiddenSecretPatterns(text: string): string | null {
  if (typeof text !== 'string' || text.length === 0) return null;
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.re.test(text)) return pattern.label;
  }
  return null;
}

/**
 * Redacts raw PII (emails, IBANs, payment handles/cashtags, 6+ digit bank/card/phone numbers)
 * and secret credential patterns for privacy-preserving display and redacted evidence exports.
 */
export function redactSensitiveEvidenceText(text: string): string {
  if (typeof text !== 'string') return '';
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(new RegExp(pattern.re.source, pattern.re.flags.includes('g') ? pattern.re.flags : `${pattern.re.flags}g`), '[REDACTED_SECRET]');
  }
  return out
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]')
    .replace(/\b[A-Z]{2}\d{2}(?:[ -]?[A-Z0-9]){10,30}\b/g, '[REDACTED_IBAN]')
    .replace(/(^|[\s([,;:])([@$][A-Za-z][A-Za-z0-9._-]{1,31})\b/g, '$1[REDACTED_HANDLE]')
    .replace(/\+?(?:\d[\d\s().-]{4,}\d|\d{6,})/g, match => {
      const digits = match.replace(/\D/g, '');
      return digits.length >= 6 ? '[REDACTED_NUMBER]' : match;
    });
}

function sliceCodePointsWithinUtf16Limit(text: string, maxUtf16Length: number): string {
  if (maxUtf16Length <= 0) return '';
  let out = '';
  for (const cp of text) {
    if (out.length + cp.length > maxUtf16Length) break;
    out += cp;
  }
  return out;
}

/**
 * Produces a strictly redacted preview of a payment reference so raw reference strings,
 * bank account numbers, IBANs, or emails are never exposed in redacted exports or stored summaries.
 */
export function redactPaymentReferencePreview(reference: string): string {
  const cleaned = redactSensitiveEvidenceText(reference).replace(/\s+/g, ' ').trim();
  if (cleaned.length === 0) return '[REDACTED_REF]';
  if (/\[REDACTED_(?:EMAIL|IBAN|HANDLE|NUMBER|SECRET)\]/.test(cleaned)) {
    return '[REDACTED_REF]';
  }
  const codePoints = Array.from(cleaned);
  if (codePoints.length <= 4) return '[REDACTED_REF]';
  const tail = codePoints.slice(-4).join('');
  return `***${tail}`;
}

function buildRedactedNotePreview(note: string | null): string | null {
  if (note === null) return null;
  let current = redactSensitiveEvidenceText(note).replace(/\s+/g, ' ').trim();
  if (current.length === 0) return null;
  for (let pass = 0; pass < 3; pass++) {
    const truncated = current.length <= EVIDENCE_PACK_LIMITS.maxRedactedPreviewChars
      ? current
      : `${sliceCodePointsWithinUtf16Limit(current, EVIDENCE_PACK_LIMITS.maxRedactedPreviewChars - 3)}...`;
    const rechecked = redactSensitiveEvidenceText(truncated).replace(/\s+/g, ' ').trim();
    if (rechecked === truncated && rechecked.length <= EVIDENCE_PACK_LIMITS.maxRedactedPreviewChars) return rechecked;
    current = rechecked;
  }
  return current.length <= EVIDENCE_PACK_LIMITS.maxRedactedPreviewChars
    ? current
    : `${sliceCodePointsWithinUtf16Limit(current, EVIDENCE_PACK_LIMITS.maxRedactedPreviewChars - 3)}...`;
}

/** Formats a non-negative integer second countdown into compact, readable duration text. */
export function formatCountdownSeconds(secondsText: string): string {
  if (!CANONICAL_U64.test(secondsText)) return 'Unknown';
  const total = BigInt(secondsText);
  if (total === 0n) return '0s (elapsed)';
  const days = total / 86_400n;
  const hours = (total % 86_400n) / 3_600n;
  const minutes = (total % 3_600n) / 60n;
  const seconds = total % 60n;
  const parts: string[] = [];
  if (days > 0n) parts.push(`${days}d`);
  if (hours > 0n) parts.push(`${hours}h`);
  if (minutes > 0n) parts.push(`${minutes}m`);
  if (parts.length < 2 && seconds > 0n) parts.push(`${seconds}s`);
  return parts.join(' ');
}

/**
 * Evaluates buyer payment cutoff, escrow refund deadline, and post-expiry guidance for a localnet trade.
 * Device clock only ever tightens the buyer payment cutoff and never alters on-chain escrow expiry.
 */
export function computeEvidenceDeadlines(
  trade: LocalnetTradeView,
  nowMs: number = Date.now(),
  paymentCutoffBufferSeconds: number = EVIDENCE_PACK_LIMITS.defaultPaymentCutoffBufferSeconds,
): Readonly<EvidenceDeadlineStatus> {
  const validBuffer =
    Number.isSafeInteger(paymentCutoffBufferSeconds) &&
    paymentCutoffBufferSeconds >= EVIDENCE_PACK_LIMITS.defaultPaymentCutoffBufferSeconds &&
    paymentCutoffBufferSeconds <= EVIDENCE_PACK_LIMITS.maxPaymentCutoffBufferSeconds
      ? BigInt(paymentCutoffBufferSeconds)
      : BigInt(EVIDENCE_PACK_LIMITS.defaultPaymentCutoffBufferSeconds);

  let expiry: bigint | null = null;
  try {
    expiry = parseU64(trade.escrowExpirySeconds, true, 'escrowExpirySeconds');
  } catch {
    expiry = null;
  }

  let chainTime: bigint | null = null;
  if (trade.chainTimeSeconds !== null) {
    try {
      chainTime = parseU64(trade.chainTimeSeconds, false, 'chainTimeSeconds');
    } catch {
      chainTime = null;
    }
  }

  const deviceTime = Number.isFinite(nowMs) && nowMs >= 0 ? BigInt(Math.floor(nowMs / 1000)) : null;

  if (expiry === null) {
    return Object.freeze({
      state: 'chain-time-unknown' as const,
      chainTimeKnown: false,
      escrowExpirySeconds: null,
      paymentDeadlineSeconds: null,
      evaluatedChainTimeSeconds: chainTime === null ? null : chainTime.toString(),
      effectivePaymentClockSeconds: null,
      secondsUntilPaymentDeadline: null,
      secondsUntilEscrowExpiry: null,
      paymentCutoffLabel: 'Unavailable (invalid escrow expiry)',
      escrowExpiryLabel: 'Unavailable (invalid escrow expiry)',
      buyerMayInitiatePayment: false,
      sellerMayReleaseBeforeExpiry: false,
      refundEligibleOnChain: false,
      postExpiryGuidance: 'Escrow expiry timestamp could not be read. Refresh finalized chain state before acting.',
      nonAuthority: PAYMENT_EVIDENCE_NON_AUTHORITY,
    });
  }

  const paymentDeadline = expiry > validBuffer ? expiry - validBuffer : 0n;

  if (chainTime === null) {
    const advisoryPayment = deviceTime === null ? null : (deviceTime < paymentDeadline ? paymentDeadline - deviceTime : 0n);
    const advisoryExpiry = deviceTime === null ? null : (deviceTime < expiry ? expiry - deviceTime : 0n);
    return Object.freeze({
      state: 'chain-time-unknown' as const,
      chainTimeKnown: false,
      escrowExpirySeconds: expiry.toString(),
      paymentDeadlineSeconds: paymentDeadline.toString(),
      evaluatedChainTimeSeconds: null,
      effectivePaymentClockSeconds: deviceTime === null ? null : deviceTime.toString(),
      secondsUntilPaymentDeadline: advisoryPayment === null ? null : advisoryPayment.toString(),
      secondsUntilEscrowExpiry: advisoryExpiry === null ? null : advisoryExpiry.toString(),
      paymentCutoffLabel: advisoryPayment === null ? 'Chain time unknown' : `${formatCountdownSeconds(advisoryPayment.toString())} (unverified device clock)`,
      escrowExpiryLabel: advisoryExpiry === null ? 'Chain time unknown' : `${formatCountdownSeconds(advisoryExpiry.toString())} (unverified device clock)`,
      buyerMayInitiatePayment: false,
      sellerMayReleaseBeforeExpiry: false,
      refundEligibleOnChain: false,
      postExpiryGuidance: 'Finalized chain time is unavailable. Refresh chain state before initiating payment, release, or timeout refund.',
      nonAuthority: PAYMENT_EVIDENCE_NON_AUTHORITY,
    });
  }

  const effectivePaymentClock = deviceTime !== null && deviceTime > chainTime ? deviceTime : chainTime;

  let state: EvidenceDeadlineState;
  let postExpiryGuidance: string | null = null;
  if (chainTime >= expiry) {
    state = 'escrow-expired-refund-eligible';
    postExpiryGuidance =
      trade.role === 'seller'
        ? 'Escrow expiry has passed on chain. You may submit the on-chain refund transaction directly if escrow is still funded, or preserve local reconciliation evidence if fiat arrived.'
        : 'Escrow expiry has passed on chain and timeout refund is eligible. Do not send any new fiat payment. If you already paid, preserve your local evidence pack and contact the seller or your bank/payment provider directly; this app has no arbitration authority.';
  } else if (effectivePaymentClock >= paymentDeadline) {
    state = 'post-payment-deadline-before-escrow-expiry';
    postExpiryGuidance =
      'The buyer payment cutoff window has closed to reduce expiry-race risk. Do not initiate a new payment now. If fiat was already sent, the seller can still manually release after independently confirming receipt before escrow expiry.';
  } else {
    state = 'before-payment-deadline';
  }

  const untilPayment = effectivePaymentClock < paymentDeadline ? paymentDeadline - effectivePaymentClock : 0n;
  const untilExpiry = chainTime < expiry ? expiry - chainTime : 0n;

  return Object.freeze({
    state,
    chainTimeKnown: true,
    escrowExpirySeconds: expiry.toString(),
    paymentDeadlineSeconds: paymentDeadline.toString(),
    evaluatedChainTimeSeconds: chainTime.toString(),
    effectivePaymentClockSeconds: effectivePaymentClock.toString(),
    secondsUntilPaymentDeadline: untilPayment.toString(),
    secondsUntilEscrowExpiry: untilExpiry.toString(),
    paymentCutoffLabel: untilPayment === 0n ? 'Payment cutoff passed' : `${formatCountdownSeconds(untilPayment.toString())} remaining`,
    escrowExpiryLabel: untilExpiry === 0n ? 'Escrow expired (refund eligible)' : `${formatCountdownSeconds(untilExpiry.toString())} remaining`,
    buyerMayInitiatePayment: state === 'before-payment-deadline',
    sellerMayReleaseBeforeExpiry: state !== 'escrow-expired-refund-eligible',
    refundEligibleOnChain: state === 'escrow-expired-refund-eligible',
    postExpiryGuidance,
    nonAuthority: PAYMENT_EVIDENCE_NON_AUTHORITY,
  });
}

/**
 * Evaluates whether a localnet trade is eligible to record local payment evidence or build a dispute pack.
 * Never grants arbitration, refund, or release authority.
 */
export function evaluateDisputeEligibility(
  trade: LocalnetTradeView,
  nowMs: number = Date.now(),
): Readonly<DisputeEligibilityResult> {
  const normalizedTermsHash = normalizeTermsHash(trade.id);
  if (normalizedTermsHash === null) {
    return Object.freeze({
      eligible: false,
      normalizedTermsHash: null,
      category: null,
      ineligibleCode: 'INVALID_TRADE_ID' as const,
      summary: 'Trade identifier is not a valid 32-byte terms hash.',
      guidance: 'Local payment evidence must be cryptographically bound to a canonical 64-character hex terms hash.',
      arbitrationAvailable: false as const,
      nonAuthority: PAYMENT_EVIDENCE_NON_AUTHORITY,
    });
  }

  const hasPendingIntent = trade.intents.some(intent => !RESOLVED_INTENT_STATES.has(intent.state) || intent.unsettled === true);
  const deadlines = computeEvidenceDeadlines(trade, nowMs);
  const fresh =
    trade.chainFresh &&
    trade.chainObservedAtMs !== null &&
    Number.isFinite(nowMs) &&
    nowMs >= trade.chainObservedAtMs &&
    nowMs - trade.chainObservedAtMs < LOCALNET_FRESHNESS_MS;

  if (trade.peerAcceptance === 'withdrawn' && trade.chainState !== 'funded' && trade.chainState !== 'released' && trade.chainState !== 'refunded' && !hasPendingIntent) {
    return Object.freeze({
      eligible: false,
      normalizedTermsHash,
      category: null,
      ineligibleCode: 'CANCELLED_OR_WITHDRAWN' as const,
      summary: 'Trade terms were withdrawn or cancelled before funding.',
      guidance: 'No escrow funding exists for these terms. Do not send fiat payment for cancelled or withdrawn terms.',
      arbitrationAvailable: false as const,
      nonAuthority: PAYMENT_EVIDENCE_NON_AUTHORITY,
    });
  }

  if (trade.chainState === 'released' || trade.settlement?.state === 'released') {
    return Object.freeze({
      eligible: true,
      normalizedTermsHash,
      category: 'settled-record' as const,
      ineligibleCode: null,
      summary: 'Escrow is released on chain; local reconciliation records remain exportable.',
      guidance: 'You may attach or export local payment references for personal bookkeeping or bank reconciliation. On-chain settlement is final.',
      arbitrationAvailable: false as const,
      nonAuthority: PAYMENT_EVIDENCE_NON_AUTHORITY,
    });
  }

  if (trade.chainState === 'refunded' || trade.settlement?.state === 'refunded') {
    return Object.freeze({
      eligible: true,
      normalizedTermsHash,
      category: 'expired-with-payment-claim' as const,
      ineligibleCode: null,
      summary: 'Escrow was refunded on chain; local evidence can still be preserved for off-chain payment follow-up.',
      guidance: 'If fiat payment was sent before refund, preserve your payment reference and receipt hash for direct counterparty contact or bank/payment-provider inquiry. This app has no arbitration authority.',
      arbitrationAvailable: false as const,
      nonAuthority: PAYMENT_EVIDENCE_NON_AUTHORITY,
    });
  }

  if (trade.chainState === 'funded') {
    if (deadlines.refundEligibleOnChain || trade.canRefund) {
      return Object.freeze({
        eligible: true,
        normalizedTermsHash,
        category: 'expired-with-payment-claim' as const,
        ineligibleCode: null,
        summary: 'Funded escrow has passed expiry and is eligible for on-chain refund.',
        guidance: 'Preserve payment references and receipt hashes locally for counterparty reconciliation or bank follow-up. On-chain timeout refund remains governed strictly by the immutable escrow contract.',
        arbitrationAvailable: false as const,
        nonAuthority: PAYMENT_EVIDENCE_NON_AUTHORITY,
      });
    }
    return Object.freeze({
      eligible: true,
      normalizedTermsHash,
      category: 'funded-awaiting-release' as const,
      ineligibleCode: null,
      summary: 'Escrow is funded and awaiting manual settlement.',
      guidance: 'You can commit payment references, receipt SHA-256 digests, and reconciliation notes locally. Evidence packs never prove fiat receipt or authorize release; the seller must independently confirm settled receipt in their own account.',
      arbitrationAvailable: false as const,
      nonAuthority: PAYMENT_EVIDENCE_NON_AUTHORITY,
    });
  }

  const bilaterallyCommitted =
    trade.peerAcceptance === 'both-verified' ||
    trade.restored ||
    hasPendingIntent;

  if (!bilaterallyCommitted && (trade.chainState === 'absent' || trade.chainState === null)) {
    return Object.freeze({
      eligible: false,
      normalizedTermsHash,
      category: null,
      ineligibleCode: 'UNCOMMITTED_TERMS' as const,
      summary: 'Terms are not bilaterally verified or funded yet.',
      guidance: 'Wait for bilateral acceptance and finalized on-chain escrow funding before sending fiat or recording payment evidence.',
      arbitrationAvailable: false as const,
      nonAuthority: PAYMENT_EVIDENCE_NON_AUTHORITY,
    });
  }

  if (trade.chainState === 'absent' && !hasPendingIntent) {
    return Object.freeze({
      eligible: false,
      normalizedTermsHash,
      category: null,
      ineligibleCode: 'ABSENT_UNFUNDED' as const,
      summary: 'Escrow is absent on chain and unfunded.',
      guidance: 'No funded escrow exists yet. Do not send fiat payment until finalized on-chain funding is confirmed.',
      arbitrationAvailable: false as const,
      nonAuthority: PAYMENT_EVIDENCE_NON_AUTHORITY,
    });
  }

  return Object.freeze({
    eligible: true,
    normalizedTermsHash,
    category: 'unresolved-chain' as const,
    ineligibleCode: null,
    summary: fresh
      ? 'Transaction or chain settlement is still unresolved.'
      : 'Chain observation is missing or stale; local evidence may be preserved while refreshing.',
    guidance: 'You can preserve local payment evidence while chain status is unresolved. Always refresh finalized on-chain state before taking action; authoritative chain state overrides local notes.',
    arbitrationAvailable: false as const,
    nonAuthority: PAYMENT_EVIDENCE_NON_AUTHORITY,
  });
}

async function computeEvidenceBindingDigest(
  params: {
    readonly termsHash: string;
    readonly tradeId: string;
    readonly role: ManualSettlementRole;
    readonly kind: LocalEvidenceKind;
    readonly createdAtSeconds: string;
    readonly counterpartyRailHint: string | null;
    readonly artifactSha256: string | null;
    readonly paymentReferenceSha256: string | null;
    readonly noteSha256: string | null;
  },
  sha256: Sha256DigestFn,
): Promise<string> {
  // Byte-for-byte identical binary framing to `packages/domain/src/payment-evidence.ts`.
  const payload = concatBytes([
    utf8.encode(LOCAL_PAYMENT_EVIDENCE_FORMAT),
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
    new Uint8Array([0, 0, 0, 0, 0]),
  ]);
  return digestSha256Hex(sha256, payload);
}

/**
 * Creates a privacy-preserving local evidence entry cryptographically bound to `termsHash` + `tradeId`.
 * Rejects secret material (private keys, nsec, xprv, passphrases), enforces byte bounds, and produces
 * both a safe digest+redacted persisted record and a 1:1 domain-compatible in-memory record.
 */
export async function createEvidenceEntry(
  input: CreateEvidenceEntryInput,
  sha256: Sha256DigestFn = defaultSha256,
): Promise<EvidencePackResult<EvidenceSessionEntry>> {
  try {
    const raw = ownObject(
      input,
      ['termsHash', 'tradeId', 'role', 'kind', 'createdAtSeconds'],
      ['paymentReference', 'artifactSha256', 'note', 'counterpartyRailHint'],
    );
    const termsHash = parseHex32(raw.termsHash, 'termsHash');
    const tradeId = parseHex32(raw.tradeId, 'tradeId');
    const role = parseRole(raw.role);
    const kind = parseKind(raw.kind);
    const createdAtSeconds = parseU64(raw.createdAtSeconds, true, 'createdAtSeconds').toString();

    const paymentReference =
      raw.paymentReference === undefined || raw.paymentReference === ''
        ? null
        : parseBoundedText(raw.paymentReference, EVIDENCE_PACK_LIMITS.maxPaymentReferenceBytes, 'Payment reference');

    const artifactSha256 =
      raw.artifactSha256 === undefined || raw.artifactSha256 === ''
        ? null
        : parseHex32(raw.artifactSha256, 'Receipt artifact SHA-256');

    const note =
      raw.note === undefined || raw.note === ''
        ? null
        : parseBoundedText(raw.note, EVIDENCE_PACK_LIMITS.maxNoteBytes, 'Evidence note');

    let counterpartyRailHint: string | null = null;
    if (raw.counterpartyRailHint !== undefined && raw.counterpartyRailHint !== '') {
      if (typeof raw.counterpartyRailHint !== 'string') {
        return fail('INVALID_INPUT', 'Payment rail hint must be text.');
      }
      const trimmedRail = raw.counterpartyRailHint.trim();
      if (trimmedRail.length > 0) {
        if (!RAIL_HINT.test(trimmedRail)) {
          return fail('INVALID_INPUT', 'Payment rail hint must be 1–32 alphanumeric, dot, underscore, or hyphen characters.');
        }
        counterpartyRailHint = trimmedRail;
      }
    }

    if (paymentReference === null && artifactSha256 === null && note === null) {
      return fail('INVALID_INPUT', 'Provide at least a payment reference, a 64-hex receipt SHA-256 digest, or a reconciliation note.');
    }

    for (const [label, candidate] of [
      ['Payment reference', paymentReference],
      ['Evidence note', note],
    ] as const) {
      if (candidate !== null) {
        const secret = detectForbiddenSecretPatterns(candidate);
        if (secret !== null) {
          return fail('FORBIDDEN_SECRET_MATERIAL', `${label} appears to contain sensitive key or passphrase material (${secret}) and was refused.`);
        }
      }
    }

    const paymentReferenceSha256 =
      paymentReference === null
        ? null
        : await digestSha256Hex(sha256, concatBytes([utf8.encode('ref:'), utf8.encode(paymentReference)]));
    const noteSha256 =
      note === null
        ? null
        : await digestSha256Hex(sha256, concatBytes([utf8.encode('note:'), utf8.encode(note)]));

    const bindingDigest = await computeEvidenceBindingDigest(
      {
        termsHash,
        tradeId,
        role,
        kind,
        createdAtSeconds,
        counterpartyRailHint,
        artifactSha256,
        paymentReferenceSha256,
        noteSha256,
      },
      sha256,
    );

    const record: PersistedEvidenceRecord = Object.freeze({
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
      redactedReferencePreview: paymentReference === null ? null : redactPaymentReferencePreview(paymentReference),
      redactedNotePreview: buildRedactedNotePreview(note),
      piiStripped: true as const,
      bindingDigest,
      nonAuthority: PAYMENT_EVIDENCE_NON_AUTHORITY,
    });

    const domainRecord: DomainCompatibleEvidenceRecord = Object.freeze({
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
    });

    return okResult(
      Object.freeze({
        record,
        domainRecord,
        privatePlaintextAvailable: paymentReference !== null || note !== null,
      }),
    );
  } catch (error) {
    if (error instanceof EvidencePackError) return errResult(error.code, error.detail);
    return errResult('INVALID_INPUT', 'Unable to create local payment evidence entry.');
  }
}

/** Verifies a persisted digest-only evidence record against expected `termsHash` and `tradeId`. */
export async function verifyPersistedEvidenceRecord(
  candidate: unknown,
  expected: { readonly termsHash: string; readonly tradeId: string },
  sha256: Sha256DigestFn = defaultSha256,
): Promise<EvidencePackResult<PersistedEvidenceRecord>> {
  try {
    const expTermsHash = parseHex32(expected.termsHash, 'expected.termsHash');
    const expTradeId = parseHex32(expected.tradeId, 'expected.tradeId');
    const raw = ownObject(candidate, [
      'version',
      'termsHash',
      'tradeId',
      'role',
      'kind',
      'createdAtSeconds',
      'counterpartyRailHint',
      'artifactSha256',
      'paymentReferenceSha256',
      'noteSha256',
      'redactedReferencePreview',
      'redactedNotePreview',
      'piiStripped',
      'bindingDigest',
      'nonAuthority',
    ]);
    if (raw.version !== 1) return fail('UNSUPPORTED_VERSION', 'Unsupported evidence record version.');
    if (raw.piiStripped !== true) return fail('ENTRY_INTEGRITY_MISMATCH', 'Persisted evidence record must be PII-stripped.');
    assertNonAuthority(raw.nonAuthority);
    const termsHash = parseStrictLowerHex32(raw.termsHash, 'termsHash');
    const tradeId = parseStrictLowerHex32(raw.tradeId, 'tradeId');
    if (termsHash !== expTermsHash) return fail('TERMS_HASH_MISMATCH', 'Evidence record termsHash does not match this trade.');
    if (tradeId !== expTradeId) return fail('TRADE_ID_MISMATCH', 'Evidence record tradeId does not match this trade.');
    const role = parseRole(raw.role);
    const kind = parseKind(raw.kind);
    const createdAtSeconds = parseU64(raw.createdAtSeconds, true, 'createdAtSeconds').toString();
    const counterpartyRailHint =
      raw.counterpartyRailHint === null
        ? null
        : typeof raw.counterpartyRailHint === 'string' && RAIL_HINT.test(raw.counterpartyRailHint)
          ? raw.counterpartyRailHint
          : fail('INVALID_INPUT', 'Invalid payment rail hint.');
    const artifactSha256 = raw.artifactSha256 === null ? null : parseStrictLowerHex32(raw.artifactSha256, 'artifactSha256');
    const paymentReferenceSha256 =
      raw.paymentReferenceSha256 === null ? null : parseStrictLowerHex32(raw.paymentReferenceSha256, 'paymentReferenceSha256');
    const noteSha256 = raw.noteSha256 === null ? null : parseStrictLowerHex32(raw.noteSha256, 'noteSha256');
    if (artifactSha256 === null && paymentReferenceSha256 === null && noteSha256 === null) {
      return fail('ENTRY_INTEGRITY_MISMATCH', 'Evidence record must commit to at least one artifact, reference, or note.');
    }
    const redactedReferencePreview =
      raw.redactedReferencePreview === null
        ? null
        : typeof raw.redactedReferencePreview === 'string' &&
            raw.redactedReferencePreview.length <= EVIDENCE_PACK_LIMITS.maxRedactedPreviewChars + 3 &&
            detectForbiddenSecretPatterns(raw.redactedReferencePreview) === null &&
            redactSensitiveEvidenceText(raw.redactedReferencePreview) === raw.redactedReferencePreview &&
            /^(?:\[REDACTED_REF\]|\*\*\*.{1,4})$/u.test(raw.redactedReferencePreview)
          ? raw.redactedReferencePreview
          : fail('INVALID_INPUT', 'Invalid redacted reference preview.');
    const redactedNotePreview =
      raw.redactedNotePreview === null
        ? null
        : typeof raw.redactedNotePreview === 'string' &&
            raw.redactedNotePreview.length <= EVIDENCE_PACK_LIMITS.maxRedactedPreviewChars + 3 &&
            detectForbiddenSecretPatterns(raw.redactedNotePreview) === null &&
            buildRedactedNotePreview(raw.redactedNotePreview) === raw.redactedNotePreview
          ? raw.redactedNotePreview
          : fail('INVALID_INPUT', 'Invalid redacted note preview.');
    const bindingDigest = parseStrictLowerHex32(raw.bindingDigest, 'bindingDigest');

    const recomputed = await computeEvidenceBindingDigest(
      {
        termsHash,
        tradeId,
        role,
        kind,
        createdAtSeconds,
        counterpartyRailHint,
        artifactSha256,
        paymentReferenceSha256,
        noteSha256,
      },
      sha256,
    );
    if (recomputed !== bindingDigest) {
      return fail('ENTRY_INTEGRITY_MISMATCH', 'Evidence entry bindingDigest does not match its committed fields.');
    }

    return okResult(
      Object.freeze({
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
        redactedReferencePreview,
        redactedNotePreview,
        piiStripped: true as const,
        bindingDigest,
        nonAuthority: PAYMENT_EVIDENCE_NON_AUTHORITY,
      }),
    );
  } catch (error) {
    if (error instanceof EvidencePackError) return errResult(error.code, error.detail);
    return errResult('INVALID_INPUT', 'Evidence record failed validation.');
  }
}

/** Bounded RFC 8259 JSON parser rejecting duplicate keys, prototype keys, excessive depth/nodes, and trailing bytes. */
class StrictJsonParser {
  #index = 0;
  #nodes = 0;
  readonly #source: string;
  constructor(source: string) {
    this.#source = source;
  }

  #ws(): void {
    while (this.#index < this.#source.length) {
      const ch = this.#source.charCodeAt(this.#index);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) this.#index++;
      else break;
    }
  }

  #string(): string {
    const start = this.#index++;
    while (this.#index < this.#source.length) {
      const ch = this.#source[this.#index++]!;
      if (ch === '\\') {
        if (this.#index >= this.#source.length) return fail('MALFORMED_JSON', 'Unterminated string escape.');
        this.#index++;
      } else if (ch === '"') {
        let parsed: string;
        try {
          parsed = JSON.parse(this.#source.slice(start, this.#index)) as string;
        } catch {
          return fail('MALFORMED_JSON', 'Malformed JSON string literal.');
        }
        if (!wellFormedUtf16(parsed)) return fail('MALFORMED_JSON', 'String contains a lone UTF-16 surrogate.');
        return parsed;
      } else if (ch.charCodeAt(0) < 0x20) {
        return fail('MALFORMED_JSON', 'Unescaped control character in JSON string.');
      }
    }
    return fail('MALFORMED_JSON', 'Unterminated JSON string.');
  }

  #literal(word: string, value: unknown): unknown {
    if (this.#source.startsWith(word, this.#index)) {
      this.#index += word.length;
      return value;
    }
    return fail('MALFORMED_JSON', 'Unexpected JSON token.');
  }

  #number(): number {
    const start = this.#index;
    if (this.#source[this.#index] === '-') this.#index++;
    if (this.#source[this.#index] === '0') {
      this.#index++;
    } else if (/[1-9]/.test(this.#source[this.#index] ?? '')) {
      while (/[0-9]/.test(this.#source[this.#index] ?? '')) this.#index++;
    } else {
      return fail('MALFORMED_JSON', 'Invalid JSON number.');
    }
    if (this.#source[this.#index] === '.') {
      this.#index++;
      if (!/[0-9]/.test(this.#source[this.#index] ?? '')) return fail('MALFORMED_JSON', 'Invalid JSON fraction.');
      while (/[0-9]/.test(this.#source[this.#index] ?? '')) this.#index++;
    }
    if (this.#source[this.#index] === 'e' || this.#source[this.#index] === 'E') {
      this.#index++;
      if (this.#source[this.#index] === '+' || this.#source[this.#index] === '-') this.#index++;
      if (!/[0-9]/.test(this.#source[this.#index] ?? '')) return fail('MALFORMED_JSON', 'Invalid JSON exponent.');
      while (/[0-9]/.test(this.#source[this.#index] ?? '')) this.#index++;
    }
    const num = Number(this.#source.slice(start, this.#index));
    if (!Number.isFinite(num)) return fail('MALFORMED_JSON', 'Non-finite JSON number.');
    return Object.is(num, -0) ? 0 : num;
  }

  #value(depth: number): unknown {
    if (depth > EVIDENCE_PACK_LIMITS.maxJsonDepth) return fail('LIMIT_EXCEEDED', 'JSON nesting exceeds maximum depth.');
    if (++this.#nodes > EVIDENCE_PACK_LIMITS.maxJsonNodes) return fail('LIMIT_EXCEEDED', 'JSON structure exceeds maximum node count.');
    this.#ws();
    const ch = this.#source[this.#index];
    if (ch === undefined) return fail('MALFORMED_JSON', 'Unexpected end of JSON input.');
    if (ch === '"') return this.#string();
    if (ch === 't') return this.#literal('true', true);
    if (ch === 'f') return this.#literal('false', false);
    if (ch === 'n') return this.#literal('null', null);
    if (ch === '[') {
      this.#index++;
      this.#ws();
      const list: unknown[] = [];
      if (this.#source[this.#index] === ']') {
        this.#index++;
        return list;
      }
      for (;;) {
        list.push(this.#value(depth + 1));
        this.#ws();
        const sep = this.#source[this.#index++];
        if (sep === ']') return list;
        if (sep !== ',') return fail('MALFORMED_JSON', 'Expected comma or closing bracket in JSON array.');
      }
    }
    if (ch === '{') {
      this.#index++;
      this.#ws();
      const obj = Object.create(null) as Record<string, unknown>;
      if (this.#source[this.#index] === '}') {
        this.#index++;
        return obj;
      }
      for (;;) {
        this.#ws();
        if (this.#source[this.#index] !== '"') return fail('MALFORMED_JSON', 'Expected property name in JSON object.');
        const key = this.#string();
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
          return fail('MALFORMED_JSON', 'Forbidden prototype property key in JSON object.');
        }
        if (Object.hasOwn(obj, key)) return fail('DUPLICATE_KEY', `Duplicate JSON key "${key}" is forbidden.`);
        this.#ws();
        if (this.#source[this.#index++] !== ':') return fail('MALFORMED_JSON', 'Expected colon after JSON property name.');
        obj[key] = this.#value(depth + 1);
        this.#ws();
        const sep = this.#source[this.#index++];
        if (sep === '}') return obj;
        if (sep !== ',') return fail('MALFORMED_JSON', 'Expected comma or closing brace in JSON object.');
      }
    }
    return this.#number();
  }

  parse(): unknown {
    const out = this.#value(0);
    this.#ws();
    if (this.#index !== this.#source.length) return fail('MALFORMED_JSON', 'Unexpected trailing characters after JSON document.');
    return out;
  }
}

function parseStrictJsonText(text: string, maxBytes: number): unknown {
  if (typeof text !== 'string' || text.length === 0) return fail('MALFORMED_JSON', 'JSON input cannot be empty.');
  const bytes = utf8.encode(text);
  if (bytes.byteLength > maxBytes) return fail('LIMIT_EXCEEDED', `JSON payload exceeds the ${maxBytes}-byte limit.`);
  if (text.charCodeAt(0) === 0xfeff) return fail('MALFORMED_JSON', 'UTF-8 BOM is not permitted.');
  return new StrictJsonParser(text).parse();
}

function canonicalizeJson(value: unknown): string {
  const counter = { nodes: 0 };
  const encode = (node: unknown, depth: number): string => {
    if (depth > EVIDENCE_PACK_LIMITS.maxJsonDepth) return fail('LIMIT_EXCEEDED', 'Canonical JSON depth exceeded.');
    if (++counter.nodes > EVIDENCE_PACK_LIMITS.maxJsonNodes) return fail('LIMIT_EXCEEDED', 'Canonical JSON node limit exceeded.');
    if (node === null) return 'null';
    if (typeof node === 'boolean') return node ? 'true' : 'false';
    if (typeof node === 'number') {
      if (!Number.isFinite(node)) return fail('INVALID_INPUT', 'Non-finite number cannot be canonicalized.');
      return Object.is(node, -0) ? '0' : JSON.stringify(node);
    }
    if (typeof node === 'string') {
      if (!wellFormedUtf16(node)) return fail('INVALID_INPUT', 'Malformed UTF-16 string.');
      return JSON.stringify(node);
    }
    if (Array.isArray(node)) {
      return '[' + node.map(item => encode(item, depth + 1)).join(',') + ']';
    }
    if (typeof node === 'object') {
      const keys = Object.keys(node as Record<string, unknown>).sort(compareCodeUnits);
      return (
        '{' +
        keys
          .map(key => JSON.stringify(key) + ':' + encode((node as Record<string, unknown>)[key], depth + 1))
          .join(',') +
        '}'
      );
    }
    return fail('INVALID_INPUT', 'Unsupported value in canonical JSON.');
  };
  return encode(value, 0);
}

/**
 * Builds a tamper-evident self-contained dispute evidence pack JSON bundle with explicit
 * non-authority flags, explicit disclosure scope, and SHA-256 canonical integrity digest.
 */
export async function buildEvidencePack(
  input: BuildEvidencePackInput,
  sha256: Sha256DigestFn = defaultSha256,
): Promise<EvidencePackResult<BuiltEvidencePack>> {
  try {
    if (input.disclosureConsentConfirmed !== true) {
      return fail('CONSENT_REQUIRED', 'Explicit disclosure consent must be confirmed before generating an evidence pack.');
    }
    if (input.disclosureScope !== 'selected-redacted' && input.disclosureScope !== 'full-private-for-counterparty') {
      return fail('INVALID_INPUT', 'Unsupported disclosure scope.');
    }
    const normalizedTermsHash = normalizeTermsHash(input.trade.id);
    if (normalizedTermsHash === null) {
      return fail('INVALID_INPUT', 'Trade identifier is not a valid 64-character hex terms hash.');
    }
    if (!Array.isArray(input.entries) || input.entries.length > EVIDENCE_PACK_LIMITS.maxEvidenceRecordsPerTrade) {
      return fail('LIMIT_EXCEEDED', `A trade evidence pack may include at most ${EVIDENCE_PACK_LIMITS.maxEvidenceRecordsPerTrade} entries.`);
    }
    const openedAtSeconds = parseU64(input.disputeOpenedAtSeconds, true, 'disputeOpenedAtSeconds').toString();
    const exportedAtSeconds = parseU64(input.exportedAtSeconds, true, 'exportedAtSeconds').toString();
    const escrowExpirySeconds = parseU64(input.trade.escrowExpirySeconds, true, 'escrowExpirySeconds').toString();

    let redactedSummary: string | null = null;
    if (input.disputeSummaryNote !== undefined && input.disputeSummaryNote.trim().length > 0) {
      const bounded = parseBoundedText(input.disputeSummaryNote, EVIDENCE_PACK_LIMITS.maxDisputeSummaryBytes, 'Dispute summary');
      const secret = detectForbiddenSecretPatterns(bounded);
      if (secret !== null) {
        return fail('FORBIDDEN_SECRET_MATERIAL', `Dispute summary appears to contain ${secret} and was refused.`);
      }
      redactedSummary = buildRedactedNotePreview(bounded);
    }

    const nowMs = input.nowMs ?? Date.now();
    const eligibility = evaluateDisputeEligibility(input.trade, nowMs);
    const deadlines = computeEvidenceDeadlines(input.trade, nowMs);

    const exportedEntries: ExportedEvidencePackEntry[] = [];
    for (const sessionEntry of input.entries) {
      const verified = await verifyPersistedEvidenceRecord(
        sessionEntry.record,
        { termsHash: normalizedTermsHash, tradeId: normalizedTermsHash },
        sha256,
      );
      if (!verified.ok) return verified;

      if (input.disclosureScope === 'full-private-for-counterparty' && sessionEntry.domainRecord !== null) {
        const priv = sessionEntry.domainRecord.privateLocalFields;
        if (priv.paymentReference !== null) {
          const refSecret = detectForbiddenSecretPatterns(priv.paymentReference);
          if (refSecret !== null) {
            return fail('FORBIDDEN_SECRET_MATERIAL', `In-memory payment reference appears to contain ${refSecret} and was refused.`);
          }
          const refHash = await digestSha256Hex(sha256, concatBytes([utf8.encode('ref:'), utf8.encode(priv.paymentReference)]));
          if (refHash !== verified.value.paymentReferenceSha256) {
            return fail('ENTRY_INTEGRITY_MISMATCH', 'In-memory payment reference does not match its SHA-256 commitment.');
          }
        }
        if (priv.note !== null) {
          const noteSecret = detectForbiddenSecretPatterns(priv.note);
          if (noteSecret !== null) {
            return fail('FORBIDDEN_SECRET_MATERIAL', `In-memory evidence note appears to contain ${noteSecret} and was refused.`);
          }
          const noteHash = await digestSha256Hex(sha256, concatBytes([utf8.encode('note:'), utf8.encode(priv.note)]));
          if (noteHash !== verified.value.noteSha256) {
            return fail('ENTRY_INTEGRITY_MISMATCH', 'In-memory evidence note does not match its SHA-256 commitment.');
          }
        }
        exportedEntries.push(
          Object.freeze({
            ...verified.value,
            piiStripped: priv.paymentReference === null && priv.note === null,
            privateLocalFields: Object.freeze({
              paymentReference: priv.paymentReference,
              note: priv.note,
            }),
          }),
        );
      } else {
        exportedEntries.push(Object.freeze({ ...verified.value }));
      }
    }

    const tradeSummary: DisputeEvidencePackTradeSummary = Object.freeze({
      termsHash: normalizedTermsHash,
      tradeId: normalizedTermsHash,
      role: input.trade.role,
      seller: input.trade.seller,
      buyer: input.trade.buyer,
      assetId: input.trade.assetId,
      amountBaseUnits: input.trade.amountBaseUnits,
      fiatCurrency: input.trade.fiatCurrency,
      fiatMinorUnits: input.trade.fiatMinorUnits,
      fiatScale: input.trade.fiatScale,
      escrowExpirySeconds,
      observedChainState: input.trade.chainState,
      observedChainTimeSeconds: input.trade.chainTimeSeconds,
    });

    const unsignedPack = {
      format: DISPUTE_EVIDENCE_PACK_FORMAT,
      version: 1 as const,
      evidenceRecordFormat: LOCAL_PAYMENT_EVIDENCE_FORMAT,
      disclosureScope: input.disclosureScope,
      disclosureConsentConfirmed: true as const,
      exportedAtSeconds,
      trade: tradeSummary,
      disputeContext: Object.freeze({
        openedAtSeconds,
        eligibilityCategory: eligibility.category ?? ('manual-override' as const),
        deadlineState: deadlines.state,
        redactedSummary,
      }),
      entries: Object.freeze(exportedEntries),
      advisoryProofProvider: null,
      arbitrationAuthority: null,
      nonAuthority: PAYMENT_EVIDENCE_NON_AUTHORITY,
    };

    const canonicalPayload = utf8.encode(canonicalizeJson(unsignedPack));
    const integritySha256 = await digestSha256Hex(sha256, canonicalPayload);

    const pack: Readonly<DisputeEvidencePackV1> = Object.freeze({
      ...unsignedPack,
      integritySha256,
    });

    const jsonText = JSON.stringify(pack, null, 2);
    const byteLength = utf8.encode(jsonText).byteLength;
    if (byteLength > EVIDENCE_PACK_LIMITS.maxPackJsonBytes) {
      return fail('LIMIT_EXCEEDED', `Generated evidence pack exceeds the ${EVIDENCE_PACK_LIMITS.maxPackJsonBytes}-byte limit.`);
    }

    return okResult(Object.freeze({ pack, jsonText, byteLength }));
  } catch (error) {
    if (error instanceof EvidencePackError) return errResult(error.code, error.detail);
    return errResult('INVALID_INPUT', 'Unable to build dispute evidence pack.');
  }
}

const VALID_CHAIN_STATES = new Set(['absent', 'funded', 'released', 'refunded']);
const VALID_ELIGIBILITY_CATEGORIES = new Set([
  'funded-awaiting-release',
  'expired-with-payment-claim',
  'settled-record',
  'unresolved-chain',
  'manual-override',
]);
const VALID_DEADLINE_STATES = new Set([
  'before-payment-deadline',
  'post-payment-deadline-before-escrow-expiry',
  'escrow-expired-refund-eligible',
  'chain-time-unknown',
]);

/**
 * Verifies a dispute evidence pack JSON string completely offline.
 * Detects malformed JSON, duplicate keys, tampered fields, mutated non-authority flags,
 * wrong `termsHash`/`tradeId`, entry binding digest mismatches, and unredacted field leaks.
 */
export async function verifyEvidencePackJson(
  jsonText: string,
  expected?: { readonly termsHash?: string; readonly tradeId?: string },
  sha256: Sha256DigestFn = defaultSha256,
): Promise<VerifyEvidencePackResult> {
  try {
    const parsed = parseStrictJsonText(jsonText, EVIDENCE_PACK_LIMITS.maxPackJsonBytes);
    const raw = ownObject(parsed, [
      'format',
      'version',
      'evidenceRecordFormat',
      'disclosureScope',
      'disclosureConsentConfirmed',
      'exportedAtSeconds',
      'trade',
      'disputeContext',
      'entries',
      'advisoryProofProvider',
      'arbitrationAuthority',
      'nonAuthority',
      'integritySha256',
    ]);

    if (raw.format !== DISPUTE_EVIDENCE_PACK_FORMAT || raw.version !== 1 || raw.evidenceRecordFormat !== LOCAL_PAYMENT_EVIDENCE_FORMAT) {
      return fail('UNSUPPORTED_VERSION', 'Unsupported evidence pack format or version.');
    }
    if (raw.disclosureScope !== 'selected-redacted' && raw.disclosureScope !== 'full-private-for-counterparty') {
      return fail('INVALID_INPUT', 'Unsupported disclosure scope in evidence pack.');
    }
    const disclosureScope: EvidenceDisclosureScope = raw.disclosureScope;
    if (raw.disclosureConsentConfirmed !== true) {
      return fail('CONSENT_REQUIRED', 'Evidence pack is missing explicit disclosure consent confirmation.');
    }
    if (raw.advisoryProofProvider !== null || raw.arbitrationAuthority !== null) {
      return fail('NON_AUTHORITY_VIOLATION', 'Evidence pack cannot claim an arbitration authority or mandatory proof provider.');
    }
    assertNonAuthority(raw.nonAuthority);

    const exportedAtSeconds = parseU64(raw.exportedAtSeconds, true, 'exportedAtSeconds').toString();
    const claimedIntegrity = parseStrictLowerHex32(raw.integritySha256, 'integritySha256');

    const tradeRaw = ownObject(raw.trade, [
      'termsHash',
      'tradeId',
      'role',
      'seller',
      'buyer',
      'assetId',
      'amountBaseUnits',
      'fiatCurrency',
      'fiatMinorUnits',
      'fiatScale',
      'escrowExpirySeconds',
      'observedChainState',
      'observedChainTimeSeconds',
    ]);
    const termsHash = parseStrictLowerHex32(tradeRaw.termsHash, 'trade.termsHash');
    const tradeId = parseStrictLowerHex32(tradeRaw.tradeId, 'trade.tradeId');
    const role = parseRole(tradeRaw.role);
    if (
      typeof tradeRaw.seller !== 'string' || tradeRaw.seller.length === 0 ||
      typeof tradeRaw.buyer !== 'string' || tradeRaw.buyer.length === 0 ||
      typeof tradeRaw.assetId !== 'string' || tradeRaw.assetId.length === 0 ||
      typeof tradeRaw.amountBaseUnits !== 'string' || !/^[1-9][0-9]*$/.test(tradeRaw.amountBaseUnits) ||
      typeof tradeRaw.fiatCurrency !== 'string' || !/^[A-Z]{3}$/.test(tradeRaw.fiatCurrency) ||
      typeof tradeRaw.fiatMinorUnits !== 'string' || !/^(0|[1-9][0-9]*)$/.test(tradeRaw.fiatMinorUnits) ||
      typeof tradeRaw.fiatScale !== 'number' || !Number.isInteger(tradeRaw.fiatScale) || tradeRaw.fiatScale < 0 || tradeRaw.fiatScale > 8
    ) {
      return fail('INVALID_INPUT', 'Evidence pack trade summary contains invalid fields.');
    }
    const escrowExpirySeconds = parseU64(tradeRaw.escrowExpirySeconds, true, 'trade.escrowExpirySeconds').toString();
    if (tradeRaw.observedChainState !== null && (typeof tradeRaw.observedChainState !== 'string' || !VALID_CHAIN_STATES.has(tradeRaw.observedChainState))) {
      return fail('INVALID_INPUT', 'Invalid observedChainState in evidence pack.');
    }
    const observedChainTimeSeconds =
      tradeRaw.observedChainTimeSeconds === null
        ? null
        : parseU64(tradeRaw.observedChainTimeSeconds, false, 'trade.observedChainTimeSeconds').toString();

    if (expected?.termsHash !== undefined) {
      const expTerms = parseHex32(expected.termsHash, 'expected.termsHash');
      if (termsHash !== expTerms) {
        return fail('TERMS_HASH_MISMATCH', 'Evidence pack termsHash does not match the selected trade.');
      }
    }
    if (expected?.tradeId !== undefined) {
      const expTrade = parseHex32(expected.tradeId, 'expected.tradeId');
      if (tradeId !== expTrade) {
        return fail('TRADE_ID_MISMATCH', 'Evidence pack tradeId does not match the selected trade.');
      }
    }

    const ctxRaw = ownObject(raw.disputeContext, [
      'openedAtSeconds',
      'eligibilityCategory',
      'deadlineState',
      'redactedSummary',
    ]);
    const openedAtSeconds = parseU64(ctxRaw.openedAtSeconds, true, 'disputeContext.openedAtSeconds').toString();
    if (typeof ctxRaw.eligibilityCategory !== 'string' || !VALID_ELIGIBILITY_CATEGORIES.has(ctxRaw.eligibilityCategory)) {
      return fail('INVALID_INPUT', 'Invalid dispute eligibility category.');
    }
    if (typeof ctxRaw.deadlineState !== 'string' || !VALID_DEADLINE_STATES.has(ctxRaw.deadlineState)) {
      return fail('INVALID_INPUT', 'Invalid deadline state.');
    }
    if (ctxRaw.redactedSummary !== null && typeof ctxRaw.redactedSummary !== 'string') {
      return fail('INVALID_INPUT', 'Invalid redacted dispute summary.');
    }

    if (!Array.isArray(raw.entries)) return fail('INVALID_INPUT', 'Evidence pack entries must be an array.');
    if (raw.entries.length > EVIDENCE_PACK_LIMITS.maxEvidenceRecordsPerTrade) {
      return fail('LIMIT_EXCEEDED', `Evidence pack exceeds maximum of ${EVIDENCE_PACK_LIMITS.maxEvidenceRecordsPerTrade} entries.`);
    }

    const verifiedEntries: ExportedEvidencePackEntry[] = [];
    let verifiedPlaintextEntryCount = 0;

    for (const item of raw.entries) {
      const entryRaw = ownObject(
        item,
        [
          'version',
          'termsHash',
          'tradeId',
          'role',
          'kind',
          'createdAtSeconds',
          'counterpartyRailHint',
          'artifactSha256',
          'paymentReferenceSha256',
          'noteSha256',
          'redactedReferencePreview',
          'redactedNotePreview',
          'piiStripped',
          'bindingDigest',
          'nonAuthority',
        ],
        ['privateLocalFields'],
      );
      if (entryRaw.version !== 1) return fail('UNSUPPORTED_VERSION', 'Unsupported evidence entry version.');
      assertNonAuthority(entryRaw.nonAuthority);
      const entryTerms = parseStrictLowerHex32(entryRaw.termsHash, 'entry.termsHash');
      const entryTrade = parseStrictLowerHex32(entryRaw.tradeId, 'entry.tradeId');
      if (entryTerms !== termsHash) return fail('TERMS_HASH_MISMATCH', 'Evidence entry termsHash disagrees with pack trade.');
      if (entryTrade !== tradeId) return fail('TRADE_ID_MISMATCH', 'Evidence entry tradeId disagrees with pack trade.');
      const entryRole = parseRole(entryRaw.role);
      const entryKind = parseKind(entryRaw.kind);
      const entryCreated = parseU64(entryRaw.createdAtSeconds, true, 'entry.createdAtSeconds').toString();
      const counterpartyRailHint =
        entryRaw.counterpartyRailHint === null
          ? null
          : typeof entryRaw.counterpartyRailHint === 'string' && RAIL_HINT.test(entryRaw.counterpartyRailHint)
            ? entryRaw.counterpartyRailHint
            : fail('INVALID_INPUT', 'Invalid rail hint on evidence entry.');
      const artifactSha256 = entryRaw.artifactSha256 === null ? null : parseStrictLowerHex32(entryRaw.artifactSha256, 'entry.artifactSha256');
      const paymentReferenceSha256 =
        entryRaw.paymentReferenceSha256 === null ? null : parseStrictLowerHex32(entryRaw.paymentReferenceSha256, 'entry.paymentReferenceSha256');
      const noteSha256 = entryRaw.noteSha256 === null ? null : parseStrictLowerHex32(entryRaw.noteSha256, 'entry.noteSha256');
      if (artifactSha256 === null && paymentReferenceSha256 === null && noteSha256 === null) {
        return fail('ENTRY_INTEGRITY_MISMATCH', 'Evidence entry has no committed digest.');
      }
      if (entryRaw.redactedReferencePreview !== null && typeof entryRaw.redactedReferencePreview !== 'string') {
        return fail('INVALID_INPUT', 'Invalid redactedReferencePreview.');
      }
      if (entryRaw.redactedNotePreview !== null && typeof entryRaw.redactedNotePreview !== 'string') {
        return fail('INVALID_INPUT', 'Invalid redactedNotePreview.');
      }
      if (typeof entryRaw.piiStripped !== 'boolean') {
        return fail('INVALID_INPUT', 'Invalid piiStripped flag.');
      }
      const bindingDigest = parseStrictLowerHex32(entryRaw.bindingDigest, 'entry.bindingDigest');
      const recomputedBinding = await computeEvidenceBindingDigest(
        {
          termsHash: entryTerms,
          tradeId: entryTrade,
          role: entryRole,
          kind: entryKind,
          createdAtSeconds: entryCreated,
          counterpartyRailHint,
          artifactSha256,
          paymentReferenceSha256,
          noteSha256,
        },
        sha256,
      );
      if (recomputedBinding !== bindingDigest) {
        return fail('ENTRY_INTEGRITY_MISMATCH', 'Evidence entry bindingDigest failed cryptographic verification.');
      }

      if (disclosureScope === 'selected-redacted') {
        if (Object.hasOwn(entryRaw, 'privateLocalFields') || entryRaw.piiStripped !== true) {
          return fail('ENTRY_INTEGRITY_MISMATCH', 'Redacted evidence pack cannot contain unredacted privateLocalFields.');
        }
        verifiedEntries.push(
          Object.freeze({
            version: 1 as const,
            termsHash: entryTerms,
            tradeId: entryTrade,
            role: entryRole,
            kind: entryKind,
            createdAtSeconds: entryCreated,
            counterpartyRailHint,
            artifactSha256,
            paymentReferenceSha256,
            noteSha256,
            redactedReferencePreview: entryRaw.redactedReferencePreview,
            redactedNotePreview: entryRaw.redactedNotePreview,
            piiStripped: true,
            bindingDigest,
            nonAuthority: PAYMENT_EVIDENCE_NON_AUTHORITY,
          }),
        );
      } else if (Object.hasOwn(entryRaw, 'privateLocalFields')) {
        const priv = ownObject(entryRaw.privateLocalFields, ['paymentReference', 'note']);
        const paymentReference =
          priv.paymentReference === null
            ? null
            : parseBoundedText(priv.paymentReference, EVIDENCE_PACK_LIMITS.maxPaymentReferenceBytes, 'privateLocalFields.paymentReference');
        const note =
          priv.note === null
            ? null
            : parseBoundedText(priv.note, EVIDENCE_PACK_LIMITS.maxNoteBytes, 'privateLocalFields.note');
        if ((paymentReference === null) !== (paymentReferenceSha256 === null) || (note === null) !== (noteSha256 === null)) {
          return fail('ENTRY_INTEGRITY_MISMATCH', 'Disclosed privateLocalFields do not align with entry SHA-256 commitments.');
        }
        if (paymentReference !== null) {
          const refHash = await digestSha256Hex(sha256, concatBytes([utf8.encode('ref:'), utf8.encode(paymentReference)]));
          if (refHash !== paymentReferenceSha256) {
            return fail('ENTRY_INTEGRITY_MISMATCH', 'Disclosed paymentReference does not match paymentReferenceSha256.');
          }
        }
        if (note !== null) {
          const noteHash = await digestSha256Hex(sha256, concatBytes([utf8.encode('note:'), utf8.encode(note)]));
          if (noteHash !== noteSha256) {
            return fail('ENTRY_INTEGRITY_MISMATCH', 'Disclosed note does not match noteSha256.');
          }
        }
        if (paymentReference !== null || note !== null) verifiedPlaintextEntryCount++;
        verifiedEntries.push(
          Object.freeze({
            version: 1 as const,
            termsHash: entryTerms,
            tradeId: entryTrade,
            role: entryRole,
            kind: entryKind,
            createdAtSeconds: entryCreated,
            counterpartyRailHint,
            artifactSha256,
            paymentReferenceSha256,
            noteSha256,
            redactedReferencePreview: entryRaw.redactedReferencePreview,
            redactedNotePreview: entryRaw.redactedNotePreview,
            piiStripped: entryRaw.piiStripped,
            bindingDigest,
            privateLocalFields: Object.freeze({ paymentReference, note }),
            nonAuthority: PAYMENT_EVIDENCE_NON_AUTHORITY,
          }),
        );
      } else {
        verifiedEntries.push(
          Object.freeze({
            version: 1 as const,
            termsHash: entryTerms,
            tradeId: entryTrade,
            role: entryRole,
            kind: entryKind,
            createdAtSeconds: entryCreated,
            counterpartyRailHint,
            artifactSha256,
            paymentReferenceSha256,
            noteSha256,
            redactedReferencePreview: entryRaw.redactedReferencePreview,
            redactedNotePreview: entryRaw.redactedNotePreview,
            piiStripped: entryRaw.piiStripped,
            bindingDigest,
            nonAuthority: PAYMENT_EVIDENCE_NON_AUTHORITY,
          }),
        );
      }
    }

    const unsignedRebuilt = {
      format: DISPUTE_EVIDENCE_PACK_FORMAT,
      version: 1 as const,
      evidenceRecordFormat: LOCAL_PAYMENT_EVIDENCE_FORMAT,
      disclosureScope,
      disclosureConsentConfirmed: true as const,
      exportedAtSeconds,
      trade: Object.freeze({
        termsHash,
        tradeId,
        role,
        seller: tradeRaw.seller,
        buyer: tradeRaw.buyer,
        assetId: tradeRaw.assetId,
        amountBaseUnits: tradeRaw.amountBaseUnits,
        fiatCurrency: tradeRaw.fiatCurrency,
        fiatMinorUnits: tradeRaw.fiatMinorUnits,
        fiatScale: tradeRaw.fiatScale,
        escrowExpirySeconds,
        observedChainState: tradeRaw.observedChainState as DisputeEvidencePackTradeSummary['observedChainState'],
        observedChainTimeSeconds,
      }),
      disputeContext: Object.freeze({
        openedAtSeconds,
        eligibilityCategory: ctxRaw.eligibilityCategory as DisputeEvidencePackV1['disputeContext']['eligibilityCategory'],
        deadlineState: ctxRaw.deadlineState as EvidenceDeadlineState,
        redactedSummary: ctxRaw.redactedSummary,
      }),
      entries: Object.freeze(verifiedEntries),
      advisoryProofProvider: null,
      arbitrationAuthority: null,
      nonAuthority: PAYMENT_EVIDENCE_NON_AUTHORITY,
    };

    const recomputedIntegrity = await digestSha256Hex(sha256, utf8.encode(canonicalizeJson(unsignedRebuilt)));
    if (recomputedIntegrity !== claimedIntegrity) {
      return fail('INTEGRITY_MISMATCH', 'Evidence pack integritySha256 mismatch — one or more fields were altered after export.');
    }

    const pack: Readonly<DisputeEvidencePackV1> = Object.freeze({
      ...unsignedRebuilt,
      integritySha256: claimedIntegrity,
    });

    const summary: Readonly<VerifiedEvidencePackSummary> = Object.freeze({
      format: DISPUTE_EVIDENCE_PACK_FORMAT,
      termsHash,
      tradeId,
      role,
      disclosureScope,
      exportedAtSeconds,
      entryCount: verifiedEntries.length,
      verifiedPlaintextEntryCount,
      integritySha256: claimedIntegrity,
      arbitrationAuthority: null,
      advisoryProofProvider: null,
      nonAuthority: PAYMENT_EVIDENCE_NON_AUTHORITY,
    });

    return Object.freeze({ ok: true as const, pack, summary });
  } catch (error) {
    if (error instanceof EvidencePackError) {
      return Object.freeze({ ok: false as const, code: error.code, detail: error.detail });
    }
    return Object.freeze({ ok: false as const, code: 'INVALID_INPUT' as const, detail: 'Evidence pack verification failed.' });
  }
}

/** Returns the versioned local storage key for one canonical trade ID, or `null` if invalid. */
export function localEvidenceStorageKey(tradeId: string): string | null {
  const normalized = normalizeTermsHash(tradeId);
  return normalized === null ? null : `${STORAGE_KEY_PREFIX}${normalized}`;
}

/** Lazily resolves browser `localStorage` if accessible; returns `null` in SSR or blocked-storage contexts. */
export function getDefaultLocalEvidenceStorage(): EvidenceStorageLike | null {
  try {
    const candidate = (globalThis as { readonly localStorage?: EvidenceStorageLike }).localStorage;
    if (
      candidate &&
      typeof candidate.getItem === 'function' &&
      typeof candidate.setItem === 'function' &&
      typeof candidate.removeItem === 'function'
    ) {
      return candidate;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Safely persists a trade's digest-only local dispute evidence state with a versioned schema,
 * integrity digest, strict 64 KiB byte cap, and zero plaintext secret storage.
 */
export async function saveTradeEvidenceState(
  storage: EvidenceStorageLike | null,
  input: TradeEvidenceStoreInput,
  sha256: Sha256DigestFn = defaultSha256,
): Promise<EvidencePackResult<PersistedTradeEvidenceState>> {
  try {
    if (!storage) return fail('STORAGE_UNAVAILABLE', 'Local browser storage is unavailable.');
    const termsHash = parseHex32(input.termsHash, 'termsHash');
    const tradeId = parseHex32(input.tradeId, 'tradeId');
    const key = localEvidenceStorageKey(tradeId);
    if (!key) return fail('INVALID_INPUT', 'Invalid trade ID for local evidence persistence.');

    if (!Array.isArray(input.entries) || input.entries.length > EVIDENCE_PACK_LIMITS.maxEvidenceRecordsPerTrade) {
      return fail('LIMIT_EXCEEDED', `At most ${EVIDENCE_PACK_LIMITS.maxEvidenceRecordsPerTrade} evidence entries can be stored per trade.`);
    }

    const disputeOpenedAtSeconds =
      input.disputeOpenedAtSeconds === null ? null : parseU64(input.disputeOpenedAtSeconds, true, 'disputeOpenedAtSeconds').toString();
    const updatedAtSeconds = parseU64(input.updatedAtSeconds, true, 'updatedAtSeconds').toString();

    let disputeSummaryRedacted: string | null = null;
    if (typeof input.disputeSummaryNote === 'string' && input.disputeSummaryNote.trim().length > 0) {
      const secret = detectForbiddenSecretPatterns(input.disputeSummaryNote);
      if (secret !== null) {
        return fail('FORBIDDEN_SECRET_MATERIAL', `Dispute summary contains forbidden secret material (${secret}).`);
      }
      disputeSummaryRedacted = buildRedactedNotePreview(input.disputeSummaryNote);
    }

    const verifiedEntries: PersistedEvidenceRecord[] = [];
    for (const item of input.entries) {
      const checked = await verifyPersistedEvidenceRecord(item, { termsHash, tradeId }, sha256);
      if (!checked.ok) return checked;
      verifiedEntries.push(checked.value);
    }

    const unsigned = {
      format: LOCAL_EVIDENCE_STORE_FORMAT,
      version: 1 as const,
      termsHash,
      tradeId,
      disputeOpenedAtSeconds,
      disputeSummaryRedacted,
      entries: Object.freeze(verifiedEntries),
      updatedAtSeconds,
      nonAuthority: PAYMENT_EVIDENCE_NON_AUTHORITY,
    };

    const storeDigestSha256 = await digestSha256Hex(sha256, utf8.encode(canonicalizeJson(unsigned)));
    const persisted: Readonly<PersistedTradeEvidenceState> = Object.freeze({
      ...unsigned,
      storeDigestSha256,
    });

    const serialized = JSON.stringify(persisted);
    if (utf8.encode(serialized).byteLength > EVIDENCE_PACK_LIMITS.maxPersistedBytes) {
      return fail('LIMIT_EXCEEDED', `Local evidence state exceeds the ${EVIDENCE_PACK_LIMITS.maxPersistedBytes}-byte storage cap.`);
    }

    try {
      await storage.setItem(key, serialized);
    } catch {
      return fail('STORAGE_UNAVAILABLE', 'Local storage refused the write (quota exceeded or restricted).');
    }

    return okResult(persisted);
  } catch (error) {
    if (error instanceof EvidencePackError) return errResult(error.code, error.detail);
    return errResult('INVALID_INPUT', 'Unable to persist local evidence state.');
  }
}

/**
 * Restores persisted per-trade evidence state across reloads. Verifies integrity and binding digests
 * for every entry; safely ignores corrupted or foreign-trade records instead of crashing.
 */
export async function loadTradeEvidenceState(
  storage: EvidenceStorageLike | null,
  tradeId: string,
  expectedTermsHash?: string,
  sha256: Sha256DigestFn = defaultSha256,
): Promise<Readonly<LoadedTradeEvidenceState>> {
  const empty = (found: boolean, recoveredFromCorruption: boolean, ignoredInvalidEntryCount = 0): Readonly<LoadedTradeEvidenceState> =>
    Object.freeze({ found, recoveredFromCorruption, ignoredInvalidEntryCount, state: null });

  const normalizedTradeId = normalizeTermsHash(tradeId);
  const normalizedTermsHash = expectedTermsHash === undefined ? normalizedTradeId : normalizeTermsHash(expectedTermsHash);
  if (!storage || normalizedTradeId === null || normalizedTermsHash === null) {
    return empty(false, false);
  }
  const key = localEvidenceStorageKey(normalizedTradeId);
  if (!key) return empty(false, false);

  let rawText: string | null;
  try {
    rawText = storage.getItem(key);
  } catch {
    return empty(false, false);
  }
  if (rawText === null) return empty(false, false);

  try {
    const parsed = parseStrictJsonText(rawText, EVIDENCE_PACK_LIMITS.maxPersistedBytes);
    const raw = ownObject(parsed, [
      'format',
      'version',
      'termsHash',
      'tradeId',
      'disputeOpenedAtSeconds',
      'disputeSummaryRedacted',
      'entries',
      'updatedAtSeconds',
      'storeDigestSha256',
      'nonAuthority',
    ]);
    if (raw.format !== LOCAL_EVIDENCE_STORE_FORMAT || raw.version !== 1) return empty(true, true);
    assertNonAuthority(raw.nonAuthority);
    const storedTermsHash = parseStrictLowerHex32(raw.termsHash, 'termsHash');
    const storedTradeId = parseStrictLowerHex32(raw.tradeId, 'tradeId');
    if (storedTermsHash !== normalizedTermsHash || storedTradeId !== normalizedTradeId) {
      return empty(true, true);
    }
    const disputeOpenedAtSeconds =
      raw.disputeOpenedAtSeconds === null ? null : parseU64(raw.disputeOpenedAtSeconds, true, 'disputeOpenedAtSeconds').toString();
    const updatedAtSeconds = parseU64(raw.updatedAtSeconds, true, 'updatedAtSeconds').toString();
    const summaryCorrupted =
      raw.disputeSummaryRedacted !== null &&
      (typeof raw.disputeSummaryRedacted !== 'string' ||
        detectForbiddenSecretPatterns(raw.disputeSummaryRedacted) !== null ||
        buildRedactedNotePreview(raw.disputeSummaryRedacted) !== raw.disputeSummaryRedacted);
    const disputeSummaryRedacted =
      raw.disputeSummaryRedacted === null
        ? null
        : typeof raw.disputeSummaryRedacted === 'string' &&
            detectForbiddenSecretPatterns(raw.disputeSummaryRedacted) === null
          ? buildRedactedNotePreview(raw.disputeSummaryRedacted)
          : null;
    const claimedStoreDigest = parseStrictLowerHex32(raw.storeDigestSha256, 'storeDigestSha256');
    if (!Array.isArray(raw.entries)) return empty(true, true);

    const cappedEntries = raw.entries.slice(0, EVIDENCE_PACK_LIMITS.maxEvidenceRecordsPerTrade);
    let ignoredInvalidEntryCount = raw.entries.length - cappedEntries.length;
    const validEntries: PersistedEvidenceRecord[] = [];
    for (const candidate of cappedEntries) {
      const checked = await verifyPersistedEvidenceRecord(
        candidate,
        { termsHash: normalizedTermsHash, tradeId: normalizedTradeId },
        sha256,
      );
      if (checked.ok) validEntries.push(checked.value);
      else ignoredInvalidEntryCount++;
    }

    const unsigned = {
      format: LOCAL_EVIDENCE_STORE_FORMAT,
      version: 1 as const,
      termsHash: normalizedTermsHash,
      tradeId: normalizedTradeId,
      disputeOpenedAtSeconds,
      disputeSummaryRedacted,
      entries: Object.freeze(validEntries),
      updatedAtSeconds,
      nonAuthority: PAYMENT_EVIDENCE_NON_AUTHORITY,
    };
    const recomputedDigest = await digestSha256Hex(sha256, utf8.encode(canonicalizeJson(unsigned)));
    const recoveredFromCorruption = summaryCorrupted || ignoredInvalidEntryCount > 0 || recomputedDigest !== claimedStoreDigest;

    return Object.freeze({
      found: true,
      recoveredFromCorruption,
      ignoredInvalidEntryCount,
      state: Object.freeze({
        ...unsigned,
        storeDigestSha256: recomputedDigest,
      }),
    });
  } catch {
    return empty(true, true);
  }
}

/** Removes any persisted local evidence state for one trade ID (sync helper). */
export function clearTradeEvidenceState(storage: EvidenceStorageLike | null, tradeId: string): boolean {
  const key = localEvidenceStorageKey(tradeId);
  if (!storage || !key) return false;
  try {
    storage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

/** Removes persisted local evidence state for one trade ID and awaits async storage backends (such as the encrypted Worker vault). */
export async function clearTradeEvidenceStateAsync(storage: EvidenceStorageLike | null, tradeId: string): Promise<boolean> {
  const key = localEvidenceStorageKey(tradeId);
  if (!storage || !key) return false;
  try {
    await storage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}
