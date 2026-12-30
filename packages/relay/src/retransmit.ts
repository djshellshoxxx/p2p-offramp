/**
 * C06-L13-W2: Bounded manual retransmission of byte-identical already-signed Nostr events.
 *
 * Security & operational invariants:
 * - Supports adverts (kind 30078), NIP-09 deletions (kind 5), private negotiation gift wraps
 *   (offers, acceptances, cancels; kind 1059), and private chat gift wraps (kind 1059).
 * - Holds ONLY the exact already-signed NostrEvent (byte-identical id, pubkey, sig, created_at,
 *   tags, content) and its canonical NIP-01 wire frame. Crypto verification is injected; signing
 *   does not exist here, so a retry can NEVER mutate or re-sign an event.
 * - Re-verifies structural immutability, canonical frame equality, and BIP-340 signature validity
 *   via the injected verifier immediately before every retry attempt.
 * - Enforces strict per-event retry cap, minimum retry cooldown, total entry count cap, total
 *   UTF-8 byte memory cap, TTL expiration, and a per-relay attempt ledger.
 * - An advert is never sent again at or after its own NIP-40 expiry, nor once a same-author deletion for its order with an
 *   equal or later `created_at` was registered here. Register every deletion when it is first published, whatever its outcome:
 *   the store cannot know about one it never saw. Nor is it sent once a newer advert of the same author and order (higher
 *   revision or later `created_at`) was registered here: register every published revision. Adverts need Unix milliseconds for every time argument.
 * - ZERO automatic background resubmission: every retry requires explicit caller invocation with
 *   `manualTrigger: true`.
 * - Relay publication outcomes are discovery/delivery metadata only (`authority: 'relay-discovery-only'`)
 *   and never block independent on-chain escrow recovery (`independentEscrowRecoveryAvailable: true`).
 */
import { adKey, DELETION_KIND, MAX_AD_LIFETIME_SECONDS, parseDeletion, validateAdEvent } from './ad.ts';
import { encodeEvent, FRAME_LIMITS, isHex64, parseEvent, type EventCrypto, type NostrEvent } from './nip01.ts';
import type { PublishResult } from './pool.ts';
import { indexedValues } from './snapshot.ts';

export const GIFT_WRAP_KIND = 1059;
export const NIP04_FORBIDDEN_KIND = 4;

export const RETRANSMIT_LIMITS = Object.freeze({
  defaultMaxEntries: 128,
  maxEntries: 512,
  defaultMaxTotalBytes: 2_097_152,
  maxTotalBytes: 4_194_304,
  defaultMaxRetriesPerEvent: 3,
  maxRetriesPerEvent: 10,
  defaultMinRetryIntervalMs: 5_000,
  maxMinRetryIntervalMs: 300_000,
  defaultTtlMs: 300_000,
  maxTtlMs: 3_600_000,
  maxRelaysPerEvent: 16,
  /** Orders whose deletion is remembered, each until no advert it covers can still be alive. */
  maxWithdrawnOrders: 512,
  /** Orders whose newest advert is remembered, each until no advert created up to then can still be alive. */
  maxAdvertisedOrders: 512,
});

export type RetransmitEventCategory =
  | 'advert'
  | 'deletion'
  | 'negotiation-offer'
  | 'negotiation-accept'
  | 'negotiation-cancel'
  | 'chat-wrap';

export type RelayAttemptOutcome = 'pending' | 'accepted' | 'rejected' | 'unknown';

export type RetransmitError =
  | 'INVALID_INPUT'
  | 'INVALID_EVENT'
  | 'INTEGRITY_FAILURE'
  | 'CONFLICT'
  | 'NOT_FOUND'
  | 'EXPIRED'
  | 'WITHDRAWN'
  | 'SUPERSEDED'
  | 'LIMIT_EXCEEDED'
  | 'RETRY_CAP_REACHED'
  | 'COOLDOWN_ACTIVE'
  | 'IN_FLIGHT'
  | 'ALREADY_ACCEPTED'
  | 'MANUAL_TRIGGER_REQUIRED'
  | 'PUBLISH_FAILED';

export type RetransmitResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: RetransmitError };

export interface RetransmitStoreOptions {
  /** Injected NIP-01 event verifier (packages/nostr-crypto). Never signs. */
  readonly verifier: Pick<EventCrypto, 'verifyEvent'>;
  readonly maxEntries?: number;
  readonly maxTotalBytes?: number;
  readonly maxRetriesPerEvent?: number;
  readonly minRetryIntervalMs?: number;
  readonly defaultTtlMs?: number;
}

export interface RegisterRetransmitInput {
  readonly event: NostrEvent;
  readonly category: RetransmitEventCategory;
  readonly relayIds: readonly string[];
  readonly registeredAtMs: number;
  /** Lifetime in milliseconds (1..RETRANSMIT_LIMITS.maxTtlMs); defaults to store defaultTtlMs. */
  readonly ttlMs?: number;
  /** Optional outcomes from the initial publish attempt. */
  readonly initialOutcomes?: readonly PublishResult[];
}

export interface RelayAttemptRecord {
  readonly relayId: string;
  readonly attempts: number;
  readonly lastAttemptAtMs: number | null;
  readonly lastOutcome: RelayAttemptOutcome;
}

export interface RetransmitEligibility {
  readonly eligible: boolean;
  readonly eventId: string;
  readonly reason: 'eligible' | 'withdrawn' | 'superseded' | 'expired' | 'in-flight' | 'retry-cap-reached' | 'cooldown-active' | 'already-accepted' | 'no-eligible-relays';
  readonly eligibleRelayIds: readonly string[];
  readonly retriesUsed: number;
  readonly retriesRemaining: number;
  readonly nextRetryAtMs: number | null;
  readonly expired: boolean;
}

export interface RetransmitEntrySnapshot {
  readonly authority: 'relay-discovery-only';
  readonly independentEscrowRecoveryAvailable: true;
  readonly eventId: string;
  readonly category: RetransmitEventCategory;
  readonly event: NostrEvent;
  readonly canonicalFrame: string;
  readonly byteLength: number;
  readonly registeredAtMs: number;
  readonly expiresAtMs: number;
  readonly expired: boolean;
  readonly inFlight: boolean;
  readonly retriesUsed: number;
  readonly maxRetries: number;
  readonly lastRetryAtMs: number | null;
  readonly relays: readonly RelayAttemptRecord[];
  readonly eligibility: RetransmitEligibility;
}

export type RetransmitPublisher = (
  event: NostrEvent,
  targetRelayIds: readonly string[],
  signal?: AbortSignal,
) => Promise<readonly PublishResult[]>;

export interface ManualRetryOptions {
  /** Explicit caller confirmation of manual retry intent. Background/auto retries are forbidden. */
  readonly manualTrigger: true;
  readonly nowMs: number;
  /** Exact event publisher receiving the already-signed immutable NostrEvent. */
  readonly publish: RetransmitPublisher;
  /** Optional subset of eligible non-accepted relays; defaults to all eligible non-accepted relays. */
  readonly targetRelayIds?: readonly string[];
  /** Optional assertion that the caller expects this exact event ID. */
  readonly expectedEventId?: string;
  readonly signal?: AbortSignal;
}

export interface ManualRetryReceipt {
  readonly authority: 'relay-discovery-only';
  readonly independentEscrowRecoveryAvailable: true;
  readonly eventId: string;
  readonly category: RetransmitEventCategory;
  readonly retryNumber: number;
  readonly retriesRemaining: number;
  readonly byteIdenticalVerified: true;
  readonly canonicalFrame: string;
  readonly targetRelayIds: readonly string[];
  readonly outcomes: readonly PublishResult[];
  readonly completedAtMs: number;
}

export interface RetransmitStoreSnapshot {
  readonly authority: 'relay-discovery-only';
  readonly independentEscrowRecoveryAvailable: true;
  readonly evaluatedAtMs: number;
  readonly totalEntries: number;
  readonly totalBytes: number;
  readonly maxEntries: number;
  readonly maxTotalBytes: number;
  readonly entries: readonly RetransmitEntrySnapshot[];
}

export interface RetransmitStore {
  register(input: unknown): RetransmitResult<{ readonly entry: RetransmitEntrySnapshot; readonly duplicate: boolean }>;
  recordOutcomes(eventId: string, outcomes: unknown, observedAtMs: number): RetransmitResult<RetransmitEntrySnapshot>;
  canRetry(eventId: string, nowMs: number): RetransmitResult<RetransmitEligibility>;
  triggerRetry(eventId: string, options: unknown): Promise<RetransmitResult<ManualRetryReceipt>>;
  get(eventId: string, nowMs: number): RetransmitResult<RetransmitEntrySnapshot>;
  remove(eventId: string): RetransmitResult<boolean>;
  pruneExpired(nowMs: number): RetransmitResult<{ readonly removedCount: number; readonly reclaimedBytes: number }>;
  snapshot(nowMs: number): RetransmitResult<RetransmitStoreSnapshot>;
  readonly size: number;
  readonly totalBytes: number;
}

const encoder = new TextEncoder();
const RELAY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CATEGORIES: readonly RetransmitEventCategory[] = Object.freeze([
  'advert', 'deletion', 'negotiation-offer', 'negotiation-accept', 'negotiation-cancel', 'chat-wrap',
]);

const compareCodeUnits = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
const isNonNegativeInt = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const err = (error: RetransmitError): RetransmitResult<never> => Object.freeze({ ok: false, error });

function readPlainObject(input: unknown, allowedKeys: readonly string[]): Record<string, unknown> | null {
  try {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
    const proto: unknown = Object.getPrototypeOf(input);
    if (proto !== Object.prototype && proto !== null) return null;
    const own = Reflect.ownKeys(input);
    if (own.some(key => typeof key !== 'string' || !allowedKeys.includes(key))) return null;
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of own as string[]) {
      const descriptor = Object.getOwnPropertyDescriptor(input, key);
      if (!descriptor || !('value' in descriptor)) return null;
      out[key] = descriptor.value;
    }
    return out;
  } catch {
    return null;
  }
}

function parseRelayIds(input: unknown): readonly string[] | null {
  try {
    const items = indexedValues(input, 1, RETRANSMIT_LIMITS.maxRelaysPerEvent);
    if (items === null) return null;
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of items) {
      if (typeof item !== 'string' || !RELAY_ID.test(item) || seen.has(item)) return null;
      seen.add(item);
      out.push(item);
    }
    out.sort(compareCodeUnits);
    return out;
  } catch {
    return null;
  }
}

function validateCategoryEvent(event: NostrEvent, category: RetransmitEventCategory): boolean {
  if (event.kind === NIP04_FORBIDDEN_KIND) return false;
  switch (category) {
    case 'advert': {
      // Judged at its own creation time: kind, tags, content, maker and lifetime. Expiry against the clock is checked separately.
      return validateAdEvent(event, event.created_at).ok;
    }
    case 'deletion': {
      if (event.kind !== DELETION_KIND) return false;
      return parseDeletion(event) !== null;
    }
    case 'negotiation-offer':
    case 'negotiation-accept':
    case 'negotiation-cancel':
    case 'chat-wrap': {
      if (event.kind !== GIFT_WRAP_KIND) return false;
      const pTags = event.tags.filter(tag => tag[0] === 'p');
      return pTags.length === 1 && pTags[0]!.length === 2 && isHex64(pTags[0]![1]) && event.content.length > 0;
    }
  }
}

/** Order key and expiry of an advert that passed `validateCategoryEvent`. */
function advertTerms(event: NostrEvent): { readonly orderKey: string; readonly createdAt: number; readonly revision: number; readonly expiresAtMs: number } | null {
  const checked = validateAdEvent(event, event.created_at);
  if (!checked.ok) return null;
  const { author, createdAt, ad } = checked.value;
  return { orderKey: adKey(author, ad.orderId), createdAt, revision: ad.revision, expiresAtMs: Number(ad.expiresAtSeconds) * 1000 };
}

function cloneFrozenEvent(event: NostrEvent): NostrEvent {
  return Object.freeze({
    id: event.id,
    pubkey: event.pubkey,
    created_at: event.created_at,
    kind: event.kind,
    tags: Object.freeze(event.tags.map(tag => Object.freeze([...tag]))),
    content: event.content,
    sig: event.sig,
  });
}

function parsePublishResults(input: unknown, expectedEventId: string, knownRelays: ReadonlyMap<string, unknown>): readonly PublishResult[] | null {
  try {
    const items = indexedValues(input, 0, RETRANSMIT_LIMITS.maxRelaysPerEvent);
    if (items === null) return null;
    const seen = new Set<string>();
    const out: PublishResult[] = [];
    for (const item of items) {
      const raw = readPlainObject(item, ['eventId', 'relayId', 'status']);
      if (raw === null) return null;
      if (raw.eventId !== expectedEventId) return null;
      if (typeof raw.relayId !== 'string' || !knownRelays.has(raw.relayId) || seen.has(raw.relayId)) return null;
      if (raw.status !== 'accepted' && raw.status !== 'rejected' && raw.status !== 'unknown') return null;
      seen.add(raw.relayId);
      out.push(Object.freeze({ eventId: raw.eventId, relayId: raw.relayId, status: raw.status }));
    }
    return Object.freeze(out);
  } catch {
    return null;
  }
}

interface MutableRelayAttempt {
  readonly relayId: string;
  attempts: number;
  lastAttemptAtMs: number | null;
  lastOutcome: RelayAttemptOutcome;
}

interface StoredEventEntry {
  readonly eventId: string;
  readonly category: RetransmitEventCategory;
  readonly event: NostrEvent;
  readonly canonicalFrame: string;
  readonly byteLength: number;
  readonly registeredAtMs: number;
  readonly expiresAtMs: number;
  /** Adverts only: the order this event lists. */
  readonly orderKey: string | null;
  readonly revision: number;
  /** Adverts only: why this event must never be sent again. */
  retired: 'withdrawn' | 'superseded' | null;
  inFlight: boolean;
  retriesUsed: number;
  lastRetryAtMs: number | null;
  readonly relays: Map<string, MutableRelayAttempt>;
}

interface StoreConfig {
  readonly verifier: Pick<EventCrypto, 'verifyEvent'>;
  readonly maxEntries: number;
  readonly maxTotalBytes: number;
  readonly maxRetriesPerEvent: number;
  readonly minRetryIntervalMs: number;
  readonly defaultTtlMs: number;
}

function computeEligibility(entry: StoredEventEntry, nowMs: number, cfg: StoreConfig): RetransmitEligibility {
  const expired = nowMs >= entry.expiresAtMs;
  const retriesRemaining = Math.max(0, cfg.maxRetriesPerEvent - entry.retriesUsed);
  const eligibleRelayIds: string[] = [];
  let allAccepted = true;
  for (const relay of entry.relays.values()) {
    if (relay.lastOutcome !== 'accepted') allAccepted = false;
    if (relay.lastOutcome === 'unknown' || relay.lastOutcome === 'rejected') eligibleRelayIds.push(relay.relayId);
  }
  eligibleRelayIds.sort(compareCodeUnits);

  const lastReferenceMs = entry.lastRetryAtMs ?? entry.registeredAtMs;
  const cooldownUntil = lastReferenceMs + cfg.minRetryIntervalMs;

  let reason: RetransmitEligibility['reason'] = 'eligible';
  let nextRetryAtMs: number | null = null;
  if (entry.retired !== null) {
    reason = entry.retired;
  } else if (allAccepted) {
    reason = 'already-accepted';
  } else if (expired) {
    reason = 'expired';
  } else if (entry.inFlight) {
    reason = 'in-flight';
  } else if (retriesRemaining <= 0) {
    reason = 'retry-cap-reached';
  } else if (eligibleRelayIds.length === 0) {
    reason = 'no-eligible-relays';
  } else if (nowMs < cooldownUntil) {
    reason = 'cooldown-active';
    nextRetryAtMs = cooldownUntil < entry.expiresAtMs ? cooldownUntil : null;
  } else {
    nextRetryAtMs = nowMs;
  }

  return Object.freeze({
    eligible: reason === 'eligible',
    eventId: entry.eventId,
    reason,
    eligibleRelayIds: Object.freeze(reason === 'eligible' ? eligibleRelayIds : []),
    retriesUsed: entry.retriesUsed,
    retriesRemaining,
    nextRetryAtMs,
    expired,
  });
}

function snapshotEntry(entry: StoredEventEntry, nowMs: number, cfg: StoreConfig): RetransmitEntrySnapshot {
  const relays = [...entry.relays.values()]
    .sort((a, b) => compareCodeUnits(a.relayId, b.relayId))
    .map(relay => Object.freeze({
      relayId: relay.relayId,
      attempts: relay.attempts,
      lastAttemptAtMs: relay.lastAttemptAtMs,
      lastOutcome: relay.lastOutcome,
    }));
  const eligibility = computeEligibility(entry, nowMs, cfg);
  return Object.freeze({
    authority: 'relay-discovery-only',
    independentEscrowRecoveryAvailable: true,
    eventId: entry.eventId,
    category: entry.category,
    event: cloneFrozenEvent(entry.event),
    canonicalFrame: entry.canonicalFrame,
    byteLength: entry.byteLength,
    registeredAtMs: entry.registeredAtMs,
    expiresAtMs: entry.expiresAtMs,
    expired: nowMs >= entry.expiresAtMs,
    inFlight: entry.inFlight,
    retriesUsed: entry.retriesUsed,
    maxRetries: cfg.maxRetriesPerEvent,
    lastRetryAtMs: entry.lastRetryAtMs,
    relays: Object.freeze(relays),
    eligibility,
  });
}

export function createRetransmitStore(options: RetransmitStoreOptions): RetransmitResult<RetransmitStore> {
  const raw = readPlainObject(options, ['verifier', 'maxEntries', 'maxTotalBytes', 'maxRetriesPerEvent', 'minRetryIntervalMs', 'defaultTtlMs']);
  if (raw === null) return err('INVALID_INPUT');
  const verifier = raw.verifier as Pick<EventCrypto, 'verifyEvent'> | undefined;
  if (typeof verifier !== 'object' || verifier === null || typeof verifier.verifyEvent !== 'function') return err('INVALID_INPUT');

  const maxEntries = raw.maxEntries === undefined ? RETRANSMIT_LIMITS.defaultMaxEntries : raw.maxEntries;
  const maxTotalBytes = raw.maxTotalBytes === undefined ? RETRANSMIT_LIMITS.defaultMaxTotalBytes : raw.maxTotalBytes;
  const maxRetriesPerEvent = raw.maxRetriesPerEvent === undefined ? RETRANSMIT_LIMITS.defaultMaxRetriesPerEvent : raw.maxRetriesPerEvent;
  const minRetryIntervalMs = raw.minRetryIntervalMs === undefined ? RETRANSMIT_LIMITS.defaultMinRetryIntervalMs : raw.minRetryIntervalMs;
  const defaultTtlMs = raw.defaultTtlMs === undefined ? RETRANSMIT_LIMITS.defaultTtlMs : raw.defaultTtlMs;

  if (!isNonNegativeInt(maxEntries) || maxEntries < 1 || maxEntries > RETRANSMIT_LIMITS.maxEntries) return err('INVALID_INPUT');
  if (!isNonNegativeInt(maxTotalBytes) || maxTotalBytes < 1 || maxTotalBytes > RETRANSMIT_LIMITS.maxTotalBytes) return err('INVALID_INPUT');
  if (!isNonNegativeInt(maxRetriesPerEvent) || maxRetriesPerEvent < 1 || maxRetriesPerEvent > RETRANSMIT_LIMITS.maxRetriesPerEvent) return err('INVALID_INPUT');
  if (!isNonNegativeInt(minRetryIntervalMs) || minRetryIntervalMs > RETRANSMIT_LIMITS.maxMinRetryIntervalMs) return err('INVALID_INPUT');
  if (!isNonNegativeInt(defaultTtlMs) || defaultTtlMs < 1 || defaultTtlMs > RETRANSMIT_LIMITS.maxTtlMs) return err('INVALID_INPUT');

  const cfg: StoreConfig = Object.freeze({ verifier, maxEntries, maxTotalBytes, maxRetriesPerEvent, minRetryIntervalMs, defaultTtlMs });
  const entries = new Map<string, StoredEventEntry>();
  let totalBytes = 0;
  /** Order key -> newest registered deletion time (seconds). Survives removal of both the deletion and the advert. */
  const withdrawals = new Map<string, number>();
  /** Order key -> newest registered advert. Survives removal of that advert. */
  const newest = new Map<string, { readonly createdAt: number; readonly revision: number }>();

  const verifySafe = (event: NostrEvent): boolean => {
    try { return cfg.verifier.verifyEvent(event) === true; } catch { return false; }
  };

  const verifyStoredIntegrity = (entry: StoredEventEntry): boolean => {
    const reparsed = parseEvent(entry.event);
    if (reparsed === null) return false;
    if (reparsed.id !== entry.eventId) return false;
    if (encodeEvent(reparsed) !== entry.canonicalFrame) return false;
    if (!validateCategoryEvent(reparsed, entry.category)) return false;
    return verifySafe(reparsed);
  };

  const purgeExpired = (nowMs: number): { removedCount: number; reclaimedBytes: number } => {
    // An advert a deletion covers was created no later than it, so it expires within one advert lifetime of the deletion.
    for (const [key, deletedAt] of withdrawals) if (nowMs >= (deletedAt + MAX_AD_LIFETIME_SECONDS) * 1000) withdrawals.delete(key);
    for (const [key, { createdAt }] of newest) if (nowMs >= (createdAt + MAX_AD_LIFETIME_SECONDS) * 1000) newest.delete(key);
    let removedCount = 0;
    let reclaimedBytes = 0;
    for (const [id, entry] of entries) {
      if (!entry.inFlight && nowMs >= entry.expiresAtMs) {
        entries.delete(id);
        totalBytes -= entry.byteLength;
        removedCount++;
        reclaimedBytes += entry.byteLength;
      }
    }
    return { removedCount, reclaimedBytes };
  };

  /** Applies a verified deletion. Stored adverts are withdrawn first, so a full record never leaves one sendable. */
  const withdraw = (key: string, deletedAt: number): boolean => {
    for (const entry of entries.values()) if (entry.orderKey === key && entry.event.created_at <= deletedAt) entry.retired = 'withdrawn';
    const prior = withdrawals.get(key);
    if (prior === undefined && withdrawals.size >= RETRANSMIT_LIMITS.maxWithdrawnOrders) return false;
    withdrawals.set(key, Math.max(prior ?? 0, deletedAt));
    return true;
  };
  /** Records a verified advert that is not older than the newest known one, and retires the stored older ones first. */
  const supersede = (advert: NonNullable<ReturnType<typeof advertTerms>>): RetransmitError | null => {
    const { orderKey, createdAt, revision } = advert, prior = newest.get(orderKey);
    if (prior !== undefined && (createdAt < prior.createdAt || revision < prior.revision)) return 'SUPERSEDED';
    for (const entry of entries.values()) {
      if (entry.orderKey === orderKey && entry.retired === null && (entry.event.created_at < createdAt || entry.revision < revision)) entry.retired = 'superseded';
    }
    if (prior === undefined && newest.size >= RETRANSMIT_LIMITS.maxAdvertisedOrders) return 'LIMIT_EXCEEDED';
    newest.set(orderKey, { createdAt, revision });
    return null;
  };

  const store: RetransmitStore = {
    get size() { return entries.size; },
    get totalBytes() { return totalBytes; },

    register(input) {
      const rawInput = readPlainObject(input, ['event', 'category', 'relayIds', 'registeredAtMs', 'ttlMs', 'initialOutcomes']);
      if (rawInput === null) return err('INVALID_INPUT');
      const category = rawInput.category;
      if (typeof category !== 'string' || !(CATEGORIES as readonly string[]).includes(category)) return err('INVALID_INPUT');
      const typedCategory = category as RetransmitEventCategory;
      const relayIds = parseRelayIds(rawInput.relayIds);
      if (relayIds === null) return err('INVALID_INPUT');
      const registeredAtMs = rawInput.registeredAtMs;
      if (!isNonNegativeInt(registeredAtMs)) return err('INVALID_INPUT');
      const ttlMs = rawInput.ttlMs === undefined ? cfg.defaultTtlMs : rawInput.ttlMs;
      if (!isNonNegativeInt(ttlMs) || ttlMs < 1 || ttlMs > RETRANSMIT_LIMITS.maxTtlMs || !Number.isSafeInteger(registeredAtMs + ttlMs)) return err('INVALID_INPUT');

      const parsed = parseEvent(rawInput.event);
      if (parsed === null || !validateCategoryEvent(parsed, typedCategory)) return err('INVALID_EVENT');
      if (!verifySafe(parsed)) return err('INTEGRITY_FAILURE');

      // Reclaim expired non-in-flight entries before enforcing capacity caps, but never the one being registered again.
      const known = entries.has(parsed.id);
      if (!known) purgeExpired(registeredAtMs);
      const deleted = typedCategory === 'deletion' ? parseDeletion(parsed) : null;
      if (deleted !== null && !withdraw(deleted.key, deleted.createdAt)) return err('LIMIT_EXCEEDED');
      const advert = typedCategory === 'advert' ? advertTerms(parsed) : null;
      if (advert !== null && !known) {
        if (advert.createdAt <= (withdrawals.get(advert.orderKey) ?? -1)) return err('WITHDRAWN');
        // Before the expiry check: an expired newer advert still replaced the older one.
        const refusal = supersede(advert);
        if (refusal !== null) return err(refusal);
        if (registeredAtMs >= advert.expiresAtMs) return err('EXPIRED');
      }

      const canonicalFrame = encodeEvent(parsed);
      const byteLength = encoder.encode(canonicalFrame).byteLength;
      if (byteLength > FRAME_LIMITS.maxFrameBytes) return err('LIMIT_EXCEEDED');

      const existing = entries.get(parsed.id);
      if (existing !== undefined) {
        if (existing.canonicalFrame !== canonicalFrame || existing.category !== typedCategory) return err('CONFLICT');
        return { ok: true, value: Object.freeze({ entry: snapshotEntry(existing, registeredAtMs, cfg), duplicate: true }) };
      }

      if (entries.size >= cfg.maxEntries || totalBytes + byteLength > cfg.maxTotalBytes) return err('LIMIT_EXCEEDED');

      const relays = new Map<string, MutableRelayAttempt>();
      for (const relayId of relayIds) {
        relays.set(relayId, { relayId, attempts: 1, lastAttemptAtMs: registeredAtMs, lastOutcome: 'unknown' });
      }
      if (rawInput.initialOutcomes !== undefined) {
        const parsedOutcomes = parsePublishResults(rawInput.initialOutcomes, parsed.id, relays);
        if (parsedOutcomes === null) return err('INVALID_INPUT');
        for (const outcome of parsedOutcomes) {
          const rec = relays.get(outcome.relayId)!;
          rec.lastOutcome = outcome.status;
        }
      }

      const stored: StoredEventEntry = {
        eventId: parsed.id,
        category: typedCategory,
        event: cloneFrozenEvent(parsed),
        canonicalFrame,
        byteLength,
        registeredAtMs,
        expiresAtMs: Math.min(registeredAtMs + ttlMs, advert?.expiresAtMs ?? Infinity),
        orderKey: advert?.orderKey ?? null,
        revision: advert?.revision ?? 0,
        retired: null,
        inFlight: false,
        retriesUsed: 0,
        lastRetryAtMs: null,
        relays,
      };
      entries.set(stored.eventId, stored);
      totalBytes += byteLength;
      return { ok: true, value: Object.freeze({ entry: snapshotEntry(stored, registeredAtMs, cfg), duplicate: false }) };
    },

    recordOutcomes(eventId, outcomes, observedAtMs) {
      if (!isHex64(eventId) || !isNonNegativeInt(observedAtMs)) return err('INVALID_INPUT');
      const entry = entries.get(eventId);
      if (entry === undefined) return err('NOT_FOUND');
      const parsedOutcomes = parsePublishResults(outcomes, eventId, entry.relays);
      if (parsedOutcomes === null || parsedOutcomes.length === 0) return err('INVALID_INPUT');
      for (const outcome of parsedOutcomes) {
        const relay = entry.relays.get(outcome.relayId)!;
        // Monotonic acceptance per relay: once accepted, never downgrade.
        if (relay.lastOutcome !== 'accepted') relay.lastOutcome = outcome.status;
        relay.lastAttemptAtMs = Math.max(relay.lastAttemptAtMs ?? 0, observedAtMs);
      }
      return { ok: true, value: snapshotEntry(entry, observedAtMs, cfg) };
    },

    canRetry(eventId, nowMs) {
      if (!isHex64(eventId) || !isNonNegativeInt(nowMs)) return err('INVALID_INPUT');
      const entry = entries.get(eventId);
      if (entry === undefined) return err('NOT_FOUND');
      return { ok: true, value: computeEligibility(entry, nowMs, cfg) };
    },

    async triggerRetry(eventId, optionsInput) {
      if (!isHex64(eventId)) return err('INVALID_INPUT');
      const raw = readPlainObject(optionsInput, ['manualTrigger', 'nowMs', 'publish', 'targetRelayIds', 'expectedEventId', 'signal']);
      if (raw === null) return err('INVALID_INPUT');
      if (raw.manualTrigger !== true) return err('MANUAL_TRIGGER_REQUIRED');
      if (!isNonNegativeInt(raw.nowMs)) return err('INVALID_INPUT');
      if (typeof raw.publish !== 'function') return err('INVALID_INPUT');
      if (raw.expectedEventId !== undefined && raw.expectedEventId !== eventId) return err('CONFLICT');
      const signal = raw.signal as AbortSignal | undefined;
      if (signal !== undefined && (typeof signal !== 'object' || signal === null || typeof signal.aborted !== 'boolean')) return err('INVALID_INPUT');

      const entry = entries.get(eventId);
      if (entry === undefined) return err('NOT_FOUND');
      const lastReferenceMs = entry.lastRetryAtMs ?? entry.registeredAtMs;
      if (raw.nowMs < lastReferenceMs) return err('INVALID_INPUT');

      const eligibility = computeEligibility(entry, raw.nowMs, cfg);
      if (!eligibility.eligible) {
        if (eligibility.reason === 'withdrawn') return err('WITHDRAWN');
        if (eligibility.reason === 'superseded') return err('SUPERSEDED');
        if (eligibility.reason === 'expired') return err('EXPIRED');
        if (eligibility.reason === 'in-flight') return err('IN_FLIGHT');
        if (eligibility.reason === 'retry-cap-reached') return err('RETRY_CAP_REACHED');
        if (eligibility.reason === 'cooldown-active') return err('COOLDOWN_ACTIVE');
        return err('ALREADY_ACCEPTED');
      }

      let targetRelayIds = eligibility.eligibleRelayIds;
      if (raw.targetRelayIds !== undefined) {
        const requested = parseRelayIds(raw.targetRelayIds);
        if (requested === null) return err('INVALID_INPUT');
        const allowed = new Set(eligibility.eligibleRelayIds);
        if (requested.some(id => !allowed.has(id))) return err('CONFLICT');
        targetRelayIds = requested;
      }

      // Mandatory pre-retry byte-identical integrity & signature verification: never mutate or re-sign.
      if (!verifyStoredIntegrity(entry)) return err('INTEGRITY_FAILURE');

      const eventCopy = cloneFrozenEvent(entry.event);
      if (encodeEvent(eventCopy) !== entry.canonicalFrame) return err('INTEGRITY_FAILURE');

      entry.inFlight = true;
      entry.retriesUsed++;
      entry.lastRetryAtMs = raw.nowMs;
      const retryNumber = entry.retriesUsed;
      for (const relayId of targetRelayIds) {
        const relay = entry.relays.get(relayId)!;
        relay.attempts++;
        relay.lastAttemptAtMs = raw.nowMs;
        relay.lastOutcome = 'pending';
      }

      const publish = raw.publish as RetransmitPublisher;
      try {
        const rawOutcomes = await publish(eventCopy, Object.freeze([...targetRelayIds]), signal);
        // Verify post-publish that the stored event and canonical frame remain untouched.
        if (encodeEvent(entry.event) !== entry.canonicalFrame) return err('INTEGRITY_FAILURE');
        const targetMap = new Map(targetRelayIds.map(id => [id, true] as const));
        const parsedOutcomes = parsePublishResults(rawOutcomes, entry.eventId, targetMap);
        const byRelay = new Map<string, PublishResult>();
        if (parsedOutcomes !== null) {
          for (const outcome of parsedOutcomes) byRelay.set(outcome.relayId, outcome);
        }
        // Any targeted relay without a valid outcome settles honestly as 'unknown'.
        const normalizedOutcomes: PublishResult[] = targetRelayIds.map(relayId => {
          const outcome = byRelay.get(relayId) ?? Object.freeze({ eventId: entry.eventId, relayId, status: 'unknown' as const });
          const relay = entry.relays.get(relayId)!;
          if (relay.lastOutcome !== 'accepted') relay.lastOutcome = outcome.status;
          return outcome;
        });

        return {
          ok: true,
          value: Object.freeze({
            authority: 'relay-discovery-only',
            independentEscrowRecoveryAvailable: true,
            eventId: entry.eventId,
            category: entry.category,
            retryNumber,
            retriesRemaining: Math.max(0, cfg.maxRetriesPerEvent - entry.retriesUsed),
            byteIdenticalVerified: true,
            canonicalFrame: entry.canonicalFrame,
            targetRelayIds: Object.freeze([...targetRelayIds]),
            outcomes: Object.freeze(normalizedOutcomes),
            completedAtMs: raw.nowMs,
          }),
        };
      } catch {
        // Publisher fault leaves targeted relays honestly in 'unknown', never 'accepted' or 'rejected'.
        for (const relayId of targetRelayIds) {
          const relay = entry.relays.get(relayId)!;
          if (relay.lastOutcome === 'pending') relay.lastOutcome = 'unknown';
        }
        return err('PUBLISH_FAILED');
      } finally {
        entry.inFlight = false;
      }
    },

    get(eventId, nowMs) {
      if (!isHex64(eventId) || !isNonNegativeInt(nowMs)) return err('INVALID_INPUT');
      const entry = entries.get(eventId);
      if (entry === undefined) return err('NOT_FOUND');
      return { ok: true, value: snapshotEntry(entry, nowMs, cfg) };
    },

    remove(eventId) {
      if (!isHex64(eventId)) return err('INVALID_INPUT');
      const existing = entries.get(eventId);
      if (existing === undefined) return { ok: true, value: false };
      if (existing.inFlight) return err('IN_FLIGHT');
      entries.delete(eventId);
      totalBytes -= existing.byteLength;
      return { ok: true, value: true };
    },

    pruneExpired(nowMs) {
      if (!isNonNegativeInt(nowMs)) return err('INVALID_INPUT');
      return { ok: true, value: Object.freeze(purgeExpired(nowMs)) };
    },

    snapshot(nowMs) {
      if (!isNonNegativeInt(nowMs)) return err('INVALID_INPUT');
      const list = [...entries.values()]
        .sort((a, b) => a.registeredAtMs - b.registeredAtMs || compareCodeUnits(a.eventId, b.eventId))
        .map(entry => snapshotEntry(entry, nowMs, cfg));
      return {
        ok: true,
        value: Object.freeze({
          authority: 'relay-discovery-only',
          independentEscrowRecoveryAvailable: true,
          evaluatedAtMs: nowMs,
          totalEntries: entries.size,
          totalBytes,
          maxEntries: cfg.maxEntries,
          maxTotalBytes: cfg.maxTotalBytes,
          entries: Object.freeze(list),
        }),
      };
    },
  };

  return { ok: true, value: Object.freeze(store) };
}
