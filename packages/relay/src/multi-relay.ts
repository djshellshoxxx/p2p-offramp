/**
 * Multi-relay consistency, reconciliation, failover prioritization, public advert metadata-minimization,
 * and NIP-59 gift-wrap privacy verification engine.
 *
 * Policy & security boundaries:
 * - Injected-crypto relay profile only: this module performs no cryptography and never signs events.
 * - Relay observations are untrusted discovery metadata (`authority: 'relay-discovery-only'`) and
 *   NEVER block independent on-chain escrow recovery (`independentEscrowRecoveryAvailable: true`).
 * - NIP-42 client AUTH and kind-10050 DM inbox relay discovery remain explicit policy-gated owner
 *   decisions and are not silently answered or auto-enabled here.
 */
import { AD_D_PREFIX, AD_KIND, AD_TOPIC, adKey, DELETION_KIND, parseAdContent, parseDeletion, type PublicAdV1 } from './ad.ts';
import { isHex64, parseEvent, type EventCrypto, type NostrEvent } from './nip01.ts';
import type { PublishResult, RelayState, RelayStatus } from './pool.ts';
import { indexedValues } from './snapshot.ts';

export const MULTI_RELAY_GIFT_WRAP_KIND = 1059;
export const NIP59_TIMESTAMP_WINDOW_SECONDS = 2 * 24 * 60 * 60;
export const NIP59_MAX_FUTURE_SKEW_SECONDS = 10 * 60;

export const MULTI_RELAY_LIMITS = Object.freeze({
  maxRelays: 16,
  defaultMaxTrackedEvents: 2048,
  maxTrackedEvents: 8192,
  defaultMaxTrackedPublications: 512,
  maxTrackedPublications: 4096,
  defaultMaxTombstones: 1000,
  maxTombstones: 4096,
  defaultMaxTrackedWrapKeys: 4096,
  maxTrackedWrapKeys: 16_384,
  defaultMaxSubscriptions: 32,
  maxSubscriptions: 128,
});

export type MetadataViolationCode =
  | 'non-canonical-ad-schema'
  | 'extra-public-fields'
  | 'extra-or-invalid-tags'
  | 'embedded-wallet-address'
  | 'embedded-bank-details'
  | 'embedded-pii'
  | 'embedded-url-or-contact'
  | 'embedded-price-or-terms';

export type PublicAdMetadataAudit =
  | { readonly ok: true; readonly authority: 'relay-discovery-only'; readonly ad: PublicAdV1 }
  | { readonly ok: false; readonly authority: 'relay-discovery-only'; readonly violations: readonly MetadataViolationCode[] };

export type GiftWrapViolationCode =
  | 'invalid-event'
  | 'invalid-kind'
  | 'invalid-signature'
  | 'excessive-wrap-tags'
  | 'missing-or-invalid-recipient-tag'
  | 'wrong-recipient'
  | 'static-key-leak'
  | 'timestamp-future-skew'
  | 'timestamp-too-old'
  | 'reused-ephemeral-pubkey'
  | 'unrandomized-timestamps';

export interface GiftWrapAuditOptions {
  readonly nowSeconds: number;
  readonly verifier?: Pick<EventCrypto, 'verifyEvent'>;
  readonly expectedRecipient?: string;
  /** Static participant pubkeys that MUST NOT appear as the outer one-time wrap pubkey. */
  readonly forbiddenPubkeys?: readonly string[];
  /** Maximum future skew tolerance in seconds (default 600s). */
  readonly maxFutureSkewSeconds?: number;
  /** Maximum past randomization window in seconds (default 172800 + 600s). */
  readonly maxPastWindowSeconds?: number;
  /** Minimum distinct wraps required before batch timestamp-randomization variance check triggers (default 3). */
  readonly minBatchForRandomizationCheck?: number;
}

export type GiftWrapAuditResult =
  | { readonly ok: true; readonly eventId: string; readonly ephemeralPubkey: string; readonly recipient: string; readonly createdAt: number }
  | { readonly ok: false; readonly eventId: string | null; readonly violations: readonly GiftWrapViolationCode[] };

export interface GiftWrapBatchAuditResult {
  readonly ok: boolean;
  readonly totalWraps: number;
  readonly distinctEventIds: number;
  readonly distinctEphemeralPubkeys: number;
  readonly reusedEphemeralPubkeys: readonly string[];
  readonly minCreatedAt: number | null;
  readonly maxCreatedAt: number | null;
  readonly timestampSpreadSeconds: number;
  readonly violations: readonly GiftWrapViolationCode[];
  readonly perWrap: readonly GiftWrapAuditResult[];
}

export type PublicationConsistencyStatus = 'accepted-all' | 'partial-divergence' | 'unknown' | 'rejected-all';

export interface PublicationDivergenceDetail {
  readonly acceptedAndUnknown: boolean;
  readonly acceptedAndRejected: boolean;
  readonly rejectedAndUnknown: boolean;
}

export interface PublicationReconciliation {
  readonly authority: 'relay-discovery-only';
  readonly independentEscrowRecoveryAvailable: true;
  readonly eventId: string;
  readonly status: PublicationConsistencyStatus;
  readonly divergent: boolean;
  readonly divergenceDetail: PublicationDivergenceDetail;
  readonly acceptedRelays: readonly string[];
  readonly rejectedRelays: readonly string[];
  readonly unknownRelays: readonly string[];
  readonly missingRelays: readonly string[];
  readonly retryCandidateRelays: readonly string[];
  readonly needsManualRetry: boolean;
  readonly updatedAtMs: number;
}

export interface RelayHealthInput {
  readonly state?: RelayState;
  readonly failures?: number;
  readonly penalty?: number;
  readonly latencyMs?: number | null;
  readonly lastSuccessAtMs?: number | null;
  readonly lastErrorAtMs?: number | null;
}

export interface RelayHealthRank {
  readonly relayId: string;
  readonly state: RelayState;
  readonly failures: number;
  readonly penalty: number;
  readonly latencyMs: number | null;
  readonly validEvents: number;
  readonly invalidEvents: number;
  readonly eoseCount: number;
  readonly publishAccepted: number;
  readonly publishRejected: number;
  readonly publishUnknown: number;
  readonly reliabilityScore: number;
  readonly excluded: boolean;
}

export interface FailoverPlanOptions {
  readonly primaryCount?: number;
  readonly includeRecoverableFailed?: boolean;
}

export interface FailoverPlan {
  readonly authority: 'relay-discovery-only';
  readonly independentEscrowRecoveryAvailable: true;
  readonly orderedRelays: readonly RelayHealthRank[];
  readonly primaryRelays: readonly string[];
  readonly fallbackRelays: readonly string[];
  readonly excludedRelays: readonly string[];
  readonly degraded: boolean;
}

export interface EventVisibilityState {
  readonly authority: 'relay-discovery-only';
  readonly eventId: string;
  readonly kind: number;
  readonly author: string;
  readonly createdAt: number;
  readonly firstSeenRelayId: string;
  readonly seenOnRelays: readonly string[];
  readonly tombstoned: boolean;
  readonly deletedByEventId: string | null;
  readonly adKey: string | null;
}

export interface DivergentSubscriptionEvent {
  readonly eventId: string;
  readonly seenOnRelays: readonly string[];
  readonly missingFromEoseRelays: readonly string[];
}

export interface SubscriptionReconciliation {
  readonly authority: 'relay-discovery-only';
  readonly independentEscrowRecoveryAvailable: true;
  readonly subId: string;
  readonly totalRelays: number;
  readonly eoseRelays: readonly string[];
  readonly pendingRelays: readonly string[];
  readonly allHealthyEose: boolean;
  readonly visibleEventIds: readonly string[];
  readonly tombstonedEventIds: readonly string[];
  readonly divergentEvents: readonly DivergentSubscriptionEvent[];
}

export type ObserveEventResult =
  | { readonly ok: true; readonly disposition: 'new' | 'duplicate' | 'deleted'; readonly eventId: string; readonly seenOnRelays: readonly string[]; readonly tombstoned: boolean }
  | { readonly ok: false; readonly reason: 'unknown-relay' | 'invalid-event' | 'invalid-signature' | 'metadata-violation' | 'gift-wrap-violation' | 'clock-unknown' | 'limit-exceeded'; readonly violations?: readonly string[] };

export interface MultiRelayCoordinatorOptions {
  readonly relays: readonly string[];
  readonly verifier: Pick<EventCrypto, 'verifyEvent'>;
  readonly nowSeconds: () => number | null;
  readonly nowMs?: () => number;
  readonly maxTrackedEvents?: number;
  readonly maxTrackedPublications?: number;
  readonly maxTombstones?: number;
  readonly maxTrackedWrapKeys?: number;
  readonly maxSubscriptions?: number;
  /** Optional static participant pubkeys that must never appear as outer NIP-59 wrap keys. */
  readonly staticParticipantPubkeys?: readonly string[];
}

export interface MultiRelaySnapshot {
  readonly authority: 'relay-discovery-only';
  readonly independentEscrowRecoveryAvailable: true;
  readonly relays: readonly RelayHealthRank[];
  readonly trackedEvents: number;
  readonly tombstones: number;
  readonly trackedPublications: number;
  readonly divergentPublicationIds: readonly string[];
  readonly subscriptions: readonly SubscriptionReconciliation[];
}

export interface MultiRelayCoordinator {
  observeEvent(relayId: string, event: unknown, subId?: string): ObserveEventResult;
  observeEose(relayId: string, subId: string): { readonly ok: true; readonly value: SubscriptionReconciliation } | { readonly ok: false; readonly reason: 'unknown-relay' | 'invalid-input' | 'limit-exceeded' };
  recordPublishOutcomes(eventId: string, outcomes: readonly PublishResult[], nowMs?: number): { readonly ok: true; readonly value: PublicationReconciliation } | { readonly ok: false; readonly reason: 'invalid-input' | 'limit-exceeded' };
  updateRelayHealth(relayId: string, update: RelayHealthInput | RelayStatus): boolean;
  prioritizeRelays(options?: FailoverPlanOptions): FailoverPlan;
  getEventConsistency(eventId: string): EventVisibilityState | null;
  getSubscriptionState(subId: string): SubscriptionReconciliation | null;
  getPublicationState(eventId: string): PublicationReconciliation | null;
  isTombstoned(author: string, orderId: string, createdAt: number): boolean;
  snapshot(): MultiRelaySnapshot;
}

const RELAY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SUB_ID = /^[\x21-\x7e]{1,64}$/;
const CANONICAL_AD_KEYS = new Set([
  'app', 'v', 'orderId', 'revision', 'networkId', 'assetId', 'amountMin', 'amountMax', 'currency', 'railClass', 'expiresAtSeconds', 'maker',
]);

// Metadata-minimization detectors for public adverts (G19).
const EVM_ADDRESS_RE = /0x[0-9a-fA-F]{40}/;
const BTC_BECH32_RE = /\b(?:bc1|tb1)[a-z0-9]{25,87}\b/i;
const NOSTR_BECH32_RE = /\b(?:npub1|nsec1|nprofile1|nevent1|naddr1)[a-z0-9]{20,}\b/i;
// Base58 32-44 char runs (e.g. Solana pubkey or Bitcoin legacy address) outside canonical hex64 IDs.
const BASE58_ADDR_RE = /(?:^|[^A-Za-z0-9])[1-9A-HJ-NP-Za-km-z]{32,44}(?:$|[^A-Za-z0-9])/;
const IBAN_RE = /\b[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}\b/;
const BANK_KEY_OR_TERM_RE = /\b(?:iban|swift|bic|routing|sort[_-]?code|account[_-]?number|account[_-]?no|bsb|clabe|ifsc|bank[_-]?name|bank[_-]?account|zelle|interac|venmo|cashapp|revolut|wise|sepa[_-]?ref|payment[_-]?ref|wire[_-]?ref|memo)\b/i;
const CARD_DIGITS_RE = /\b(?:\d[ -]?){13,19}\b/;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const PHONE_RE = /(?:\+[1-9]\d{0,2}[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]\d{3}[\s.-]\d{4}/;
const PII_KEY_RE = /^(?:email|phone|mobile|name|full[_-]?name|first[_-]?name|last[_-]?name|address|street|city|postal|zip|passport|ssn|tax[_-]?id|dob|location|geo|lat|lng|ip|contact|handle|telegram|whatsapp|signal)$/i;
const URL_OR_CONTACT_RE = /(?:https?:\/\/|wss?:\/\/|mailto:|tel:|t\.me\/|@[A-Za-z0-9_]{3,})/i;
const PRICE_OR_TERMS_KEY_RE = /^(?:price|rate|fx[_-]?rate|exchange[_-]?rate|terms[_-]?digest|terms[_-]?hash|trade[_-]?id|escrow|reference|payment[_-]?reference|fiat[_-]?amount)$/i;

const compareCodeUnits = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
const isNonNegativeInt = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function scanValueForLeaks(value: string, violations: Set<MetadataViolationCode>, options: { readonly allowNumericDigits?: boolean } = {}): void {
  if (EVM_ADDRESS_RE.test(value) || BTC_BECH32_RE.test(value) || NOSTR_BECH32_RE.test(value)) {
    violations.add('embedded-wallet-address');
  }
  // Check base58 wallet address pattern when string is not purely lowercase hex64 (orderId/maker).
  if (!isHex64(value) && BASE58_ADDR_RE.test(value)) {
    // Require at least one uppercase letter or non-hex base58 char to avoid matching plain lowercase slugs.
    if (/[G-HJ-NP-Za-km-z]/.test(value) && /[A-Z]/.test(value) && /[0-9]/.test(value)) {
      violations.add('embedded-wallet-address');
    }
  }
  if (IBAN_RE.test(value) || BANK_KEY_OR_TERM_RE.test(value)) {
    violations.add('embedded-bank-details');
  }
  if (!options.allowNumericDigits && CARD_DIGITS_RE.test(value)) {
    violations.add('embedded-bank-details');
  }
  if (EMAIL_RE.test(value) || PHONE_RE.test(value)) {
    violations.add('embedded-pii');
  }
  if (URL_OR_CONTACT_RE.test(value)) {
    violations.add('embedded-url-or-contact');
  }
}

function scanKeyForLeaks(key: string, violations: Set<MetadataViolationCode>): void {
  if (BANK_KEY_OR_TERM_RE.test(key)) violations.add('embedded-bank-details');
  if (PII_KEY_RE.test(key)) violations.add('embedded-pii');
  if (PRICE_OR_TERMS_KEY_RE.test(key)) violations.add('embedded-price-or-terms');
  if (/^(?:wallet|wallet[_-]?address|payout[_-]?address|evm[_-]?address|solana[_-]?address|btc[_-]?address|address)$/i.test(key)) {
    violations.add('embedded-wallet-address');
  }
}

/**
 * Enforce strict metadata-minimization on a public G19 advertisement event (or raw JSON/object).
 * Rejects embedded wallet addresses, bank details, PII, contact URLs, price/terms leaks, extra fields,
 * and extra or malformed tags.
 */
export function auditPublicAdMetadata(input: unknown): PublicAdMetadataAudit {
  const violations = new Set<MetadataViolationCode>();
  let contentText: string | null = null;
  let eventAuthor: string | null = null;
  let eventTags: readonly (readonly string[])[] | null = null;

  if (typeof input === 'string') {
    contentText = input;
  } else if (typeof input === 'object' && input !== null && !Array.isArray(input)) {
    const parsedEvent = parseEvent(input);
    if (parsedEvent !== null) {
      if (parsedEvent.kind !== AD_KIND) violations.add('non-canonical-ad-schema');
      contentText = parsedEvent.content;
      eventAuthor = parsedEvent.pubkey;
      eventTags = parsedEvent.tags;
    } else {
      // Allow auditing a plain ad object directly before signing without triggering foreign getters.
      try {
        const proto: unknown = Object.getPrototypeOf(input);
        if (proto !== Object.prototype && proto !== null) {
          violations.add('non-canonical-ad-schema');
        } else {
          const snapshot: Record<string, unknown> = {};
          let validPlain = true;
          for (const key of Reflect.ownKeys(input)) {
            if (typeof key !== 'string') { validPlain = false; break; }
            const desc = Object.getOwnPropertyDescriptor(input, key);
            if (!desc || !('value' in desc)) { validPlain = false; break; }
            snapshot[key] = desc.value;
          }
          if (!validPlain) violations.add('non-canonical-ad-schema');
          else contentText = JSON.stringify(snapshot);
        }
      } catch {
        violations.add('non-canonical-ad-schema');
      }
    }
  } else {
    violations.add('non-canonical-ad-schema');
  }

  if (eventTags !== null) {
    if (eventTags.length !== 3) violations.add('extra-or-invalid-tags');
    for (const tag of eventTags) {
      if (tag.length !== 2) violations.add('extra-or-invalid-tags');
      const name = tag[0] ?? '';
      const val = tag[1] ?? '';
      if (name !== 'd' && name !== 't' && name !== 'expiration') {
        violations.add('extra-or-invalid-tags');
        scanKeyForLeaks(name, violations);
        scanValueForLeaks(val, violations);
      } else if (name === 'd') {
        if (!val.startsWith(AD_D_PREFIX) || !isHex64(val.slice(AD_D_PREFIX.length))) {
          violations.add('extra-or-invalid-tags');
          scanValueForLeaks(val, violations);
        }
      } else if (name === 't') {
        if (val !== AD_TOPIC) {
          violations.add('extra-or-invalid-tags');
          scanValueForLeaks(val, violations);
        }
      } else if (name === 'expiration') {
        if (!/^[1-9][0-9]{0,11}$/.test(val)) {
          violations.add('extra-or-invalid-tags');
          scanValueForLeaks(val, violations);
        }
      }
    }
  }

  let parsedJson: unknown = null;
  if (contentText !== null) {
    try {
      parsedJson = JSON.parse(contentText) as unknown;
    } catch {
      violations.add('non-canonical-ad-schema');
      scanValueForLeaks(contentText, violations);
    }
  }

  if (typeof parsedJson === 'object' && parsedJson !== null && !Array.isArray(parsedJson)) {
    const obj = parsedJson as Record<string, unknown>;
    for (const [k, v] of Object.entries(obj)) {
      if (!CANONICAL_AD_KEYS.has(k)) {
        violations.add('extra-public-fields');
        scanKeyForLeaks(k, violations);
      }
      if (typeof v === 'string') {
        if (k === 'orderId' || k === 'maker') {
          if (!isHex64(v)) scanValueForLeaks(v, violations);
        } else if (k === 'amountMin' || k === 'amountMax' || k === 'expiresAtSeconds') {
          if (!/^[1-9][0-9]{0,38}$/.test(v)) scanValueForLeaks(v, violations);
        } else if (k === 'railClass') {
          if (v !== 'bank-transfer' && v !== 'instant-bank' && v !== 'card' && v !== 'cash' && v !== 'mobile-money' && v !== 'other') {
            scanValueForLeaks(v, violations);
          }
        } else {
          scanValueForLeaks(v, violations);
        }
      } else if (typeof v === 'object' && v !== null) {
        try { scanValueForLeaks(JSON.stringify(v), violations); } catch { violations.add('non-canonical-ad-schema'); }
      }
    }
  } else if (contentText !== null) {
    violations.add('non-canonical-ad-schema');
  }

  const ad = contentText !== null ? parseAdContent(contentText) : null;
  if (ad === null) {
    violations.add('non-canonical-ad-schema');
  } else {
    if (eventAuthor !== null && ad.maker !== eventAuthor) violations.add('non-canonical-ad-schema');
    if (eventTags !== null) {
      const [d, t, x] = eventTags;
      if (d?.[0] !== 'd' || d[1] !== AD_D_PREFIX + ad.orderId || t?.[0] !== 't' || t[1] !== AD_TOPIC || x?.[0] !== 'expiration' || x[1] !== ad.expiresAtSeconds) {
        violations.add('extra-or-invalid-tags');
      }
    }
  }

  if (violations.size > 0 || ad === null) {
    return Object.freeze({
      ok: false,
      authority: 'relay-discovery-only',
      violations: Object.freeze([...violations].sort(compareCodeUnits)),
    });
  }
  return Object.freeze({ ok: true, authority: 'relay-discovery-only', ad });
}

/**
 * Verify NIP-59 gift-wrap privacy & structural properties for a single kind-1059 event:
 * exact kind 1059, single 'p' tag (no leaking tags), optional signature check, non-static ephemeral
 * key check, and randomized timestamp window bounds.
 */
export function auditGiftWrapMetadata(input: unknown, options: GiftWrapAuditOptions): GiftWrapAuditResult {
  const violations = new Set<GiftWrapViolationCode>();
  if (!isNonNegativeInt(options.nowSeconds)) {
    return Object.freeze({ ok: false, eventId: null, violations: Object.freeze(['invalid-event'] as const) });
  }
  const maxFutureSkew = options.maxFutureSkewSeconds ?? NIP59_MAX_FUTURE_SKEW_SECONDS;
  const maxPastWindow = options.maxPastWindowSeconds ?? (NIP59_TIMESTAMP_WINDOW_SECONDS + NIP59_MAX_FUTURE_SKEW_SECONDS);
  if (!isNonNegativeInt(maxFutureSkew) || !isNonNegativeInt(maxPastWindow)) {
    return Object.freeze({ ok: false, eventId: null, violations: Object.freeze(['invalid-event'] as const) });
  }

  const event = parseEvent(input);
  if (event === null) {
    return Object.freeze({ ok: false, eventId: null, violations: Object.freeze(['invalid-event'] as const) });
  }
  if (event.kind !== MULTI_RELAY_GIFT_WRAP_KIND) violations.add('invalid-kind');
  if (options.verifier !== undefined) {
    let valid = false;
    try { valid = options.verifier.verifyEvent(event) === true; } catch { valid = false; }
    if (!valid) violations.add('invalid-signature');
  }

  const pTags = event.tags.filter(tag => tag[0] === 'p');
  if (event.tags.length !== 1) violations.add('excessive-wrap-tags');
  let recipient: string | null = null;
  if (pTags.length !== 1 || pTags[0]!.length !== 2 || !isHex64(pTags[0]![1])) {
    violations.add('missing-or-invalid-recipient-tag');
  } else {
    recipient = pTags[0]![1];
    if (options.expectedRecipient !== undefined && recipient !== options.expectedRecipient) {
      violations.add('wrong-recipient');
    }
    if (event.pubkey === recipient) violations.add('static-key-leak');
  }

  if (options.forbiddenPubkeys !== undefined && options.forbiddenPubkeys.includes(event.pubkey)) {
    violations.add('static-key-leak');
  }
  if (event.created_at > options.nowSeconds + maxFutureSkew) violations.add('timestamp-future-skew');
  if (event.created_at < options.nowSeconds - maxPastWindow) violations.add('timestamp-too-old');

  if (violations.size > 0 || recipient === null) {
    return Object.freeze({
      ok: false,
      eventId: event.id,
      violations: Object.freeze([...violations].sort(compareCodeUnits)),
    });
  }
  return Object.freeze({
    ok: true,
    eventId: event.id,
    ephemeralPubkey: event.pubkey,
    recipient,
    createdAt: event.created_at,
  });
}

/**
 * Audit a batch of NIP-59 gift wraps for ephemeral key uniqueness across distinct event IDs
 * and timestamp randomization spread within the NIP-59 window.
 */
export function auditGiftWrapBatch(wraps: readonly unknown[], options: GiftWrapAuditOptions): GiftWrapBatchAuditResult {
  const minBatch = options.minBatchForRandomizationCheck ?? 3;
  const perWrap: GiftWrapAuditResult[] = [];
  const allViolations = new Set<GiftWrapViolationCode>();
  const distinctEvents = new Map<string, { readonly pubkey: string; readonly createdAt: number }>();
  const pubkeyToEventId = new Map<string, string>();
  const reusedPubkeys = new Set<string>();

  for (const wrap of wraps) {
    const result = auditGiftWrapMetadata(wrap, options);
    perWrap.push(result);
    if (!result.ok) {
      for (const v of result.violations) allViolations.add(v);
      continue;
    }
    const existing = distinctEvents.get(result.eventId);
    if (existing !== undefined) continue; // exact duplicate wrap event ID
    distinctEvents.set(result.eventId, { pubkey: result.ephemeralPubkey, createdAt: result.createdAt });

    const priorEventId = pubkeyToEventId.get(result.ephemeralPubkey);
    if (priorEventId !== undefined && priorEventId !== result.eventId) {
      reusedPubkeys.add(result.ephemeralPubkey);
      allViolations.add('reused-ephemeral-pubkey');
    } else {
      pubkeyToEventId.set(result.ephemeralPubkey, result.eventId);
    }
  }

  let minCreatedAt: number | null = null;
  let maxCreatedAt: number | null = null;
  const distinctTimestamps = new Set<number>();
  for (const info of distinctEvents.values()) {
    distinctTimestamps.add(info.createdAt);
    if (minCreatedAt === null || info.createdAt < minCreatedAt) minCreatedAt = info.createdAt;
    if (maxCreatedAt === null || info.createdAt > maxCreatedAt) maxCreatedAt = info.createdAt;
  }

  // If >= minBatch distinct wraps all carry the exact same created_at (zero randomization spread),
  // flag unrandomized timestamps.
  if (distinctEvents.size >= minBatch && distinctTimestamps.size <= 1) {
    allViolations.add('unrandomized-timestamps');
  }

  const timestampSpreadSeconds = minCreatedAt !== null && maxCreatedAt !== null ? maxCreatedAt - minCreatedAt : 0;
  return Object.freeze({
    ok: allViolations.size === 0,
    totalWraps: wraps.length,
    distinctEventIds: distinctEvents.size,
    distinctEphemeralPubkeys: pubkeyToEventId.size,
    reusedEphemeralPubkeys: Object.freeze([...reusedPubkeys].sort(compareCodeUnits)),
    minCreatedAt,
    maxCreatedAt,
    timestampSpreadSeconds,
    violations: Object.freeze([...allViolations].sort(compareCodeUnits)),
    perWrap: Object.freeze(perWrap),
  });
}

interface RelayHealthRec {
  readonly relayId: string;
  state: RelayState;
  failures: number;
  penalty: number;
  latencyMs: number | null;
  lastSuccessAtMs: number | null;
  lastErrorAtMs: number | null;
  validEvents: number;
  invalidEvents: number;
  eoseCount: number;
  publishAccepted: number;
  publishRejected: number;
  publishUnknown: number;
}

interface TrackedEventRec {
  readonly eventId: string;
  readonly kind: number;
  readonly author: string;
  readonly createdAt: number;
  readonly firstSeenRelayId: string;
  readonly seenOnRelays: Set<string>;
  readonly subIds: Set<string>;
  readonly adKey: string | null;
  tombstoned: boolean;
  deletedByEventId: string | null;
}

interface TombstoneRec {
  readonly key: string;
  readonly author: string;
  createdAt: number;
  deletionEventId: string;
  readonly seenOnRelays: Set<string>;
}

interface SubscriptionRec {
  readonly subId: string;
  readonly eoseRelays: Set<string>;
  readonly eventIds: Set<string>;
}

interface PublicationRec {
  readonly eventId: string;
  readonly outcomes: Map<string, PublishResult['status']>;
  updatedAtMs: number;
}

const STATE_TIER: Readonly<Record<RelayState, number>> = Object.freeze({
  open: 0,
  idle: 1,
  connecting: 2,
  backoff: 3,
  failed: 4,
  blocked: 5,
  banned: 6,
});

function reliabilityOf(rec: RelayHealthRec): number {
  return (rec.validEvents + rec.eoseCount * 2 + rec.publishAccepted * 3) -
    (rec.invalidEvents * 4 + rec.publishRejected * 2 + rec.publishUnknown * 2 + rec.failures * 2 + rec.penalty * 3);
}

function rankRecord(rec: RelayHealthRec, includeRecoverableFailed: boolean): RelayHealthRank {
  const excluded = rec.state === 'banned' || rec.state === 'blocked' || (rec.state === 'failed' && !includeRecoverableFailed);
  return Object.freeze({
    relayId: rec.relayId,
    state: rec.state,
    failures: rec.failures,
    penalty: rec.penalty,
    latencyMs: rec.latencyMs,
    validEvents: rec.validEvents,
    invalidEvents: rec.invalidEvents,
    eoseCount: rec.eoseCount,
    publishAccepted: rec.publishAccepted,
    publishRejected: rec.publishRejected,
    publishUnknown: rec.publishUnknown,
    reliabilityScore: reliabilityOf(rec),
    excluded,
  });
}

function compareRanks(left: RelayHealthRank, right: RelayHealthRank): number {
  const tierDiff = STATE_TIER[left.state] - STATE_TIER[right.state];
  if (tierDiff !== 0) return tierDiff;
  if (left.penalty !== right.penalty) return left.penalty - right.penalty;
  if (left.failures !== right.failures) return left.failures - right.failures;
  if (left.reliabilityScore !== right.reliabilityScore) return right.reliabilityScore - left.reliabilityScore;
  const leftLatency = left.latencyMs ?? Number.MAX_SAFE_INTEGER;
  const rightLatency = right.latencyMs ?? Number.MAX_SAFE_INTEGER;
  if (leftLatency !== rightLatency) return leftLatency - rightLatency;
  return compareCodeUnits(left.relayId, right.relayId);
}

export function createMultiRelayCoordinator(options: MultiRelayCoordinatorOptions): MultiRelayCoordinator {
  const relayItems = indexedValues(options.relays, 1, MULTI_RELAY_LIMITS.maxRelays);
  if (relayItems === null) throw new RangeError('INVALID_MULTI_RELAY_CONFIG');
  if (typeof options.verifier?.verifyEvent !== 'function' || typeof options.nowSeconds !== 'function') {
    throw new RangeError('INVALID_MULTI_RELAY_CONFIG');
  }
  const maxTrackedEvents = options.maxTrackedEvents ?? MULTI_RELAY_LIMITS.defaultMaxTrackedEvents;
  const maxTrackedPublications = options.maxTrackedPublications ?? MULTI_RELAY_LIMITS.defaultMaxTrackedPublications;
  const maxTombstones = options.maxTombstones ?? MULTI_RELAY_LIMITS.defaultMaxTombstones;
  const maxTrackedWrapKeys = options.maxTrackedWrapKeys ?? MULTI_RELAY_LIMITS.defaultMaxTrackedWrapKeys;
  const maxSubscriptions = options.maxSubscriptions ?? MULTI_RELAY_LIMITS.defaultMaxSubscriptions;

  if (!isNonNegativeInt(maxTrackedEvents) || maxTrackedEvents < 1 || maxTrackedEvents > MULTI_RELAY_LIMITS.maxTrackedEvents ||
      !isNonNegativeInt(maxTrackedPublications) || maxTrackedPublications < 1 || maxTrackedPublications > MULTI_RELAY_LIMITS.maxTrackedPublications ||
      !isNonNegativeInt(maxTombstones) || maxTombstones < 1 || maxTombstones > MULTI_RELAY_LIMITS.maxTombstones ||
      !isNonNegativeInt(maxTrackedWrapKeys) || maxTrackedWrapKeys < 1 || maxTrackedWrapKeys > MULTI_RELAY_LIMITS.maxTrackedWrapKeys ||
      !isNonNegativeInt(maxSubscriptions) || maxSubscriptions < 1 || maxSubscriptions > MULTI_RELAY_LIMITS.maxSubscriptions) {
    throw new RangeError('INVALID_MULTI_RELAY_CONFIG');
  }

  const relays = new Map<string, RelayHealthRec>();
  for (const item of relayItems) {
    if (typeof item !== 'string' || !RELAY_ID.test(item) || relays.has(item)) throw new RangeError('INVALID_MULTI_RELAY_CONFIG');
    relays.set(item, {
      relayId: item, state: 'idle', failures: 0, penalty: 0, latencyMs: null,
      lastSuccessAtMs: null, lastErrorAtMs: null, validEvents: 0, invalidEvents: 0,
      eoseCount: 0, publishAccepted: 0, publishRejected: 0, publishUnknown: 0,
    });
  }

  const forbiddenStaticKeys = options.staticParticipantPubkeys
    ? Object.freeze(options.staticParticipantPubkeys.filter(key => isHex64(key)))
    : undefined;
  const nowMs = options.nowMs ?? (() => Date.now());
  const readNowSeconds = (): number | null => {
    try {
      const value = options.nowSeconds();
      return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
    } catch { return null; }
  };

  const events = new Map<string, TrackedEventRec>();
  const tombstones = new Map<string, TombstoneRec>();
  const subscriptions = new Map<string, SubscriptionRec>();
  const publications = new Map<string, PublicationRec>();
  const seenWrapKeys = new Map<string, string>(); // ephemeralPubkey -> eventId

  const evictOldest = <K, V>(map: Map<K, V>, limit: number): void => {
    while (map.size > limit) {
      const first = map.keys().next();
      if (first.done) break;
      map.delete(first.value);
    }
  };

  const ensureSub = (subId: string): SubscriptionRec | null => {
    if (!SUB_ID.test(subId)) return null;
    let sub = subscriptions.get(subId);
    if (sub === undefined) {
      if (subscriptions.size >= maxSubscriptions) return null;
      sub = { subId, eoseRelays: new Set(), eventIds: new Set() };
      subscriptions.set(subId, sub);
    }
    return sub;
  };

  const buildSubReconciliation = (sub: SubscriptionRec): SubscriptionReconciliation => {
    const eoseRelays = [...sub.eoseRelays].sort(compareCodeUnits);
    const pendingRelays: string[] = [];
    let allHealthyEose = true;
    for (const rec of relays.values()) {
      const healthy = rec.state !== 'banned' && rec.state !== 'failed' && rec.state !== 'blocked';
      if (!sub.eoseRelays.has(rec.relayId)) {
        pendingRelays.push(rec.relayId);
        if (healthy) allHealthyEose = false;
      }
    }
    pendingRelays.sort(compareCodeUnits);

    const visibleEventIds: string[] = [];
    const tombstonedEventIds: string[] = [];
    const divergentEvents: DivergentSubscriptionEvent[] = [];

    const sortedEventIds = [...sub.eventIds].sort(compareCodeUnits);
    for (const eventId of sortedEventIds) {
      const ev = events.get(eventId);
      if (ev === undefined) continue;
      if (ev.tombstoned) {
        tombstonedEventIds.push(eventId);
      } else {
        visibleEventIds.push(eventId);
      }
      if (eoseRelays.length >= 2) {
        const missingFromEoseRelays = eoseRelays.filter(relayId => !ev.seenOnRelays.has(relayId));
        if (missingFromEoseRelays.length > 0 && missingFromEoseRelays.length < eoseRelays.length) {
          divergentEvents.push(Object.freeze({
            eventId,
            seenOnRelays: Object.freeze([...ev.seenOnRelays].sort(compareCodeUnits)),
            missingFromEoseRelays: Object.freeze(missingFromEoseRelays),
          }));
        }
      }
    }

    return Object.freeze({
      authority: 'relay-discovery-only',
      independentEscrowRecoveryAvailable: true,
      subId: sub.subId,
      totalRelays: relays.size,
      eoseRelays: Object.freeze(eoseRelays),
      pendingRelays: Object.freeze(pendingRelays),
      allHealthyEose,
      visibleEventIds: Object.freeze(visibleEventIds),
      tombstonedEventIds: Object.freeze(tombstonedEventIds),
      divergentEvents: Object.freeze(divergentEvents),
    });
  };

  const buildPublicationReconciliation = (pub: PublicationRec): PublicationReconciliation => {
    const acceptedRelays: string[] = [];
    const rejectedRelays: string[] = [];
    const unknownRelays: string[] = [];
    const missingRelays: string[] = [];

    for (const relayId of [...relays.keys()].sort(compareCodeUnits)) {
      const status = pub.outcomes.get(relayId);
      if (status === 'accepted') acceptedRelays.push(relayId);
      else if (status === 'rejected') rejectedRelays.push(relayId);
      else if (status === 'unknown') unknownRelays.push(relayId);
      else missingRelays.push(relayId);
    }

    const acceptedAndUnknown = acceptedRelays.length > 0 && (unknownRelays.length > 0 || missingRelays.length > 0);
    const acceptedAndRejected = acceptedRelays.length > 0 && rejectedRelays.length > 0;
    const rejectedAndUnknown = rejectedRelays.length > 0 && (unknownRelays.length > 0 || missingRelays.length > 0);
    const divergent = acceptedAndUnknown || acceptedAndRejected || rejectedAndUnknown;

    let status: PublicationConsistencyStatus;
    if (acceptedRelays.length === relays.size) status = 'accepted-all';
    else if (acceptedRelays.length > 0) status = 'partial-divergence';
    else if (unknownRelays.length > 0 || missingRelays.length > 0) status = 'unknown';
    else status = 'rejected-all';

    const retryCandidateRelays = [...unknownRelays, ...rejectedRelays, ...missingRelays].sort(compareCodeUnits);

    return Object.freeze({
      authority: 'relay-discovery-only',
      independentEscrowRecoveryAvailable: true,
      eventId: pub.eventId,
      status,
      divergent,
      divergenceDetail: Object.freeze({ acceptedAndUnknown, acceptedAndRejected, rejectedAndUnknown }),
      acceptedRelays: Object.freeze(acceptedRelays),
      rejectedRelays: Object.freeze(rejectedRelays),
      unknownRelays: Object.freeze(unknownRelays),
      missingRelays: Object.freeze(missingRelays),
      retryCandidateRelays: Object.freeze(retryCandidateRelays),
      needsManualRetry: retryCandidateRelays.length > 0,
      updatedAtMs: pub.updatedAtMs,
    });
  };

  const coordinator: MultiRelayCoordinator = {
    observeEvent(relayId, input, subId) {
      const relay = relays.get(relayId);
      if (relay === undefined) return Object.freeze({ ok: false, reason: 'unknown-relay' });
      const parsed = parseEvent(input);
      if (parsed === null) {
        relay.invalidEvents++;
        relay.penalty += 3;
        return Object.freeze({ ok: false, reason: 'invalid-event' });
      }
      let valid = false;
      try { valid = options.verifier.verifyEvent(parsed) === true; } catch { valid = false; }
      if (!valid) {
        relay.invalidEvents++;
        relay.penalty += 4;
        return Object.freeze({ ok: false, reason: 'invalid-signature' });
      }

      let resolvedAdKey: string | null = null;
      let isTombstonedEvent = false;
      let deletedByEventId: string | null = null;

      if (parsed.kind === AD_KIND) {
        const audit = auditPublicAdMetadata(parsed);
        if (!audit.ok) {
          relay.invalidEvents++;
          relay.penalty += 2;
          return Object.freeze({ ok: false, reason: 'metadata-violation', violations: audit.violations });
        }
        resolvedAdKey = adKey(parsed.pubkey, audit.ad.orderId);
        const existingTomb = tombstones.get(resolvedAdKey);
        if (existingTomb !== undefined && parsed.created_at <= existingTomb.createdAt) {
          isTombstonedEvent = true;
          deletedByEventId = existingTomb.deletionEventId;
        }
      } else if (parsed.kind === DELETION_KIND) {
        const target = parseDeletion(parsed);
        if (target === null) {
          relay.invalidEvents++;
          relay.penalty += 2;
          return Object.freeze({ ok: false, reason: 'invalid-event' });
        }
        const prior = tombstones.get(target.key);
        if (prior === undefined) {
          tombstones.set(target.key, {
            key: target.key,
            author: parsed.pubkey,
            createdAt: target.createdAt,
            deletionEventId: parsed.id,
            seenOnRelays: new Set([relayId]),
          });
          evictOldest(tombstones, maxTombstones);
        } else {
          prior.seenOnRelays.add(relayId);
          if (target.createdAt > prior.createdAt) {
            prior.createdAt = target.createdAt;
            prior.deletionEventId = parsed.id;
          }
        }
        // Propagate tombstone across all tracked events from every relay immediately.
        const activeTomb = tombstones.get(target.key)!;
        for (const tracked of events.values()) {
          if (tracked.adKey === target.key && tracked.createdAt <= activeTomb.createdAt) {
            tracked.tombstoned = true;
            tracked.deletedByEventId = activeTomb.deletionEventId;
          }
        }
      } else if (parsed.kind === MULTI_RELAY_GIFT_WRAP_KIND) {
        const now = readNowSeconds();
        if (now === null) return Object.freeze({ ok: false, reason: 'clock-unknown' });
        const audit = auditGiftWrapMetadata(parsed, {
          nowSeconds: now,
          ...(forbiddenStaticKeys === undefined ? {} : { forbiddenPubkeys: forbiddenStaticKeys }),
        });
        if (!audit.ok) {
          relay.invalidEvents++;
          relay.penalty += 2;
          return Object.freeze({ ok: false, reason: 'gift-wrap-violation', violations: audit.violations });
        }
        const priorWrapId = seenWrapKeys.get(parsed.pubkey);
        if (priorWrapId !== undefined && priorWrapId !== parsed.id) {
          relay.invalidEvents++;
          relay.penalty += 2;
          return Object.freeze({ ok: false, reason: 'gift-wrap-violation', violations: Object.freeze(['reused-ephemeral-pubkey']) });
        }
        seenWrapKeys.set(parsed.pubkey, parsed.id);
        evictOldest(seenWrapKeys, maxTrackedWrapKeys);
      }

      let sub: SubscriptionRec | null = null;
      if (subId !== undefined) {
        sub = ensureSub(subId);
        if (sub === null) return Object.freeze({ ok: false, reason: 'limit-exceeded' });
      }

      relay.validEvents++;
      const existing = events.get(parsed.id);
      if (existing !== undefined) {
        existing.seenOnRelays.add(relayId);
        if (sub !== null) {
          existing.subIds.add(sub.subId);
          sub.eventIds.add(parsed.id);
        }
        return Object.freeze({
          ok: true,
          disposition: existing.tombstoned ? 'deleted' : 'duplicate',
          eventId: parsed.id,
          seenOnRelays: Object.freeze([...existing.seenOnRelays].sort(compareCodeUnits)),
          tombstoned: existing.tombstoned,
        });
      }

      const rec: TrackedEventRec = {
        eventId: parsed.id,
        kind: parsed.kind,
        author: parsed.pubkey,
        createdAt: parsed.created_at,
        firstSeenRelayId: relayId,
        seenOnRelays: new Set([relayId]),
        subIds: new Set(sub === null ? [] : [sub.subId]),
        adKey: resolvedAdKey,
        tombstoned: isTombstonedEvent,
        deletedByEventId,
      };
      events.set(parsed.id, rec);
      evictOldest(events, maxTrackedEvents);
      if (sub !== null) sub.eventIds.add(parsed.id);

      return Object.freeze({
        ok: true,
        disposition: isTombstonedEvent ? 'deleted' : 'new',
        eventId: parsed.id,
        seenOnRelays: Object.freeze([relayId]),
        tombstoned: isTombstonedEvent,
      });
    },

    observeEose(relayId, subId) {
      const relay = relays.get(relayId);
      if (relay === undefined) return Object.freeze({ ok: false, reason: 'unknown-relay' });
      if (!SUB_ID.test(subId)) return Object.freeze({ ok: false, reason: 'invalid-input' });
      const sub = ensureSub(subId);
      if (sub === null) return Object.freeze({ ok: false, reason: 'limit-exceeded' });
      if (!sub.eoseRelays.has(relayId)) {
        sub.eoseRelays.add(relayId);
        relay.eoseCount++;
      }
      return { ok: true, value: buildSubReconciliation(sub) };
    },

    recordPublishOutcomes(eventId, outcomes, observedAtMs) {
      if (!isHex64(eventId)) return Object.freeze({ ok: false, reason: 'invalid-input' });
      const items = indexedValues(outcomes, 1, MULTI_RELAY_LIMITS.maxRelays);
      if (items === null) return Object.freeze({ ok: false, reason: 'invalid-input' });
      const timestamp = observedAtMs ?? nowMs();
      if (!isNonNegativeInt(timestamp)) return Object.freeze({ ok: false, reason: 'invalid-input' });

      const parsed: PublishResult[] = [];
      const seenRelays = new Set<string>();
      for (const item of items) {
        if (typeof item !== 'object' || item === null || Array.isArray(item)) return Object.freeze({ ok: false, reason: 'invalid-input' });
        const o = item as Record<string, unknown>;
        if (o.eventId !== eventId || typeof o.relayId !== 'string' || !relays.has(o.relayId) || seenRelays.has(o.relayId)) {
          return Object.freeze({ ok: false, reason: 'invalid-input' });
        }
        if (o.status !== 'accepted' && o.status !== 'rejected' && o.status !== 'unknown') {
          return Object.freeze({ ok: false, reason: 'invalid-input' });
        }
        seenRelays.add(o.relayId);
        parsed.push({ eventId: o.eventId, relayId: o.relayId, status: o.status });
      }

      let pub = publications.get(eventId);
      if (pub === undefined) {
        pub = { eventId, outcomes: new Map(), updatedAtMs: timestamp };
        publications.set(eventId, pub);
        evictOldest(publications, maxTrackedPublications);
      }
      pub.updatedAtMs = Math.max(pub.updatedAtMs, timestamp);

      for (const outcome of parsed) {
        const relay = relays.get(outcome.relayId)!;
        const prev = pub.outcomes.get(outcome.relayId);
        // Monotonic acceptance per relay.
        if (prev !== 'accepted') {
          pub.outcomes.set(outcome.relayId, outcome.status);
          if (outcome.status === 'accepted') {
            relay.publishAccepted++;
            relay.lastSuccessAtMs = Math.max(relay.lastSuccessAtMs ?? 0, timestamp);
          } else if (outcome.status === 'rejected') {
            relay.publishRejected++;
            relay.lastErrorAtMs = Math.max(relay.lastErrorAtMs ?? 0, timestamp);
          } else {
            relay.publishUnknown++;
            relay.lastErrorAtMs = Math.max(relay.lastErrorAtMs ?? 0, timestamp);
          }
        }
      }

      return { ok: true, value: buildPublicationReconciliation(pub) };
    },

    updateRelayHealth(relayId, update) {
      const relay = relays.get(relayId);
      if (relay === undefined || typeof update !== 'object' || update === null) return false;
      const u = update as RelayHealthInput;
      if (u.state !== undefined) {
        if (!(u.state in STATE_TIER)) return false;
        relay.state = u.state;
      }
      if (u.failures !== undefined) {
        if (!isNonNegativeInt(u.failures)) return false;
        relay.failures = u.failures;
      }
      if (u.penalty !== undefined) {
        if (!isNonNegativeInt(u.penalty)) return false;
        relay.penalty = u.penalty;
      }
      if (u.latencyMs !== undefined) {
        if (u.latencyMs !== null && !isNonNegativeInt(u.latencyMs)) return false;
        relay.latencyMs = u.latencyMs;
      }
      if (u.lastSuccessAtMs !== undefined) {
        if (u.lastSuccessAtMs !== null && !isNonNegativeInt(u.lastSuccessAtMs)) return false;
        relay.lastSuccessAtMs = u.lastSuccessAtMs;
      }
      if (u.lastErrorAtMs !== undefined) {
        if (u.lastErrorAtMs !== null && !isNonNegativeInt(u.lastErrorAtMs)) return false;
        relay.lastErrorAtMs = u.lastErrorAtMs;
      }
      return true;
    },

    prioritizeRelays(planOptions = {}) {
      const includeRecoverableFailed = planOptions.includeRecoverableFailed === true;
      const primaryCount = Math.max(1, Math.min(planOptions.primaryCount ?? 2, relays.size));
      const ranked = [...relays.values()]
        .map(rec => rankRecord(rec, includeRecoverableFailed))
        .sort(compareRanks);

      const eligible = ranked.filter(r => !r.excluded);
      const excludedRelays = ranked.filter(r => r.excluded).map(r => r.relayId);
      const primaryRelays = eligible.slice(0, primaryCount).map(r => r.relayId);
      const fallbackRelays = eligible.slice(primaryCount).map(r => r.relayId);
      const degraded = excludedRelays.length > 0 || eligible.some(r => r.state === 'backoff' || r.failures > 0 || r.penalty > 0 || r.publishUnknown > 0);

      return Object.freeze({
        authority: 'relay-discovery-only',
        independentEscrowRecoveryAvailable: true,
        orderedRelays: Object.freeze(ranked),
        primaryRelays: Object.freeze(primaryRelays),
        fallbackRelays: Object.freeze(fallbackRelays),
        excludedRelays: Object.freeze(excludedRelays),
        degraded,
      });
    },

    getEventConsistency(eventId) {
      if (!isHex64(eventId)) return null;
      const ev = events.get(eventId);
      if (ev === undefined) return null;
      return Object.freeze({
        authority: 'relay-discovery-only',
        eventId: ev.eventId,
        kind: ev.kind,
        author: ev.author,
        createdAt: ev.createdAt,
        firstSeenRelayId: ev.firstSeenRelayId,
        seenOnRelays: Object.freeze([...ev.seenOnRelays].sort(compareCodeUnits)),
        tombstoned: ev.tombstoned,
        deletedByEventId: ev.deletedByEventId,
        adKey: ev.adKey,
      });
    },

    getSubscriptionState(subId) {
      const sub = subscriptions.get(subId);
      return sub === undefined ? null : buildSubReconciliation(sub);
    },

    getPublicationState(eventId) {
      if (!isHex64(eventId)) return null;
      const pub = publications.get(eventId);
      return pub === undefined ? null : buildPublicationReconciliation(pub);
    },

    isTombstoned(author, orderId, createdAt) {
      if (!isHex64(author) || !isHex64(orderId) || !isNonNegativeInt(createdAt)) return false;
      const tomb = tombstones.get(adKey(author, orderId));
      return tomb !== undefined && createdAt <= tomb.createdAt;
    },

    snapshot() {
      const ranked = [...relays.values()].map(rec => rankRecord(rec, false)).sort(compareRanks);
      const divergentPublicationIds: string[] = [];
      for (const pub of publications.values()) {
        if (buildPublicationReconciliation(pub).divergent) divergentPublicationIds.push(pub.eventId);
      }
      divergentPublicationIds.sort(compareCodeUnits);
      const subs = [...subscriptions.values()]
        .sort((a, b) => compareCodeUnits(a.subId, b.subId))
        .map(buildSubReconciliation);
      return Object.freeze({
        authority: 'relay-discovery-only',
        independentEscrowRecoveryAvailable: true,
        relays: Object.freeze(ranked),
        trackedEvents: events.size,
        tombstones: tombstones.size,
        trackedPublications: publications.size,
        divergentPublicationIds: Object.freeze(divergentPublicationIds),
        subscriptions: Object.freeze(subs),
      });
    },
  };

  return Object.freeze(coordinator);
}
