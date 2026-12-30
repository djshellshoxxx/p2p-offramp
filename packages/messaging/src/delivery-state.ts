/**
 * C07-L14-3: Per-message and per-relay Nostr delivery state machine.
 *
 * Design invariants:
 * - Tracks per-message and per-relay outcomes cleanly across:
 *   'pending' | 'unknown' | 'accepted' | 'rejected' | 'expired'.
 * - Models unknown outcomes honestly (socket drop before OK, publish timeout, relay disconnect
 *   during send, transport abort): NEVER reported as delivered ('accepted') or failed ('rejected').
 * - Computes explicit user-initiated resend eligibility strictly bounded by maxAttempts,
 *   minRetryIntervalMs, and message expiration, preserving the exact original signedEventId
 *   (no automatic retries, no re-signing).
 * - Surfaces degraded communications status while ALWAYS marking
 *   independentEscrowRecoveryAvailable: true and economicAuthority: false so messaging failure
 *   never blocks settlement, refund, or independent on-chain escrow recovery.
 */
import type { CoreResult } from '../../schemas/index.ts';
import { errorCode, failure, stop } from './envelope.ts';

export const DEFAULT_MAX_DELIVERY_ATTEMPTS = 3;
export const MAX_DELIVERY_ATTEMPTS = 10;
export const DEFAULT_MIN_RETRY_INTERVAL_MS = 5_000;
export const MAX_MIN_RETRY_INTERVAL_MS = 300_000;
export const DEFAULT_MAX_TRACKED_MESSAGES = 256;
export const MAX_TRACKED_MESSAGES = 2048;
export const DEFAULT_MAX_RELAYS_PER_MESSAGE = 8;
export const MAX_RELAYS_PER_MESSAGE = 16;

export type RelayDeliveryStatus = 'pending' | 'unknown' | 'accepted' | 'rejected' | 'expired';
export type MessageDeliveryStatus = 'pending' | 'unknown' | 'accepted' | 'rejected' | 'expired';

export type UnknownOutcomeReason =
  | 'socket-dropped-before-ok'
  | 'publish-timeout'
  | 'relay-disconnected'
  | 'transport-aborted'
  | 'relay-unavailable'
  | 'unknown';

export type RelayRejectionCategory =
  | 'policy-rejected'
  | 'rate-limited'
  | 'duplicate-or-invalid'
  | 'auth-required'
  | 'rejected';

export type ResendBlockReason =
  | 'already-accepted-all-relays'
  | 'attempt-in-flight'
  | 'max-attempts-reached'
  | 'retry-cooldown-active'
  | 'expired'
  | 'no-eligible-relays';

export type CommsStatus = 'healthy' | 'degraded' | 'unavailable';

export interface DeliveryPolicyOptions {
  readonly maxAttempts?: number;
  readonly minRetryIntervalMs?: number;
  readonly maxTrackedMessages?: number;
  readonly maxRelaysPerMessage?: number;
}

export interface RegisterDeliveryInput {
  /** Logical message key (32 lowercase hex envelope messageId or 64 lowercase hex rumor/event ID). */
  readonly messageId: string;
  /** Exact canonical 64-hex NIP-01 signed event ID (e.g. outer NIP-59 gift wrap ID). Immutable across retries. */
  readonly signedEventId: string;
  /** Target relay endpoint IDs for this publication. */
  readonly relayIds: readonly string[];
  /** Creation / initial dispatch timestamp in milliseconds. */
  readonly createdAtMs: number;
  /** Expiration timestamp in milliseconds (strictly greater than createdAtMs). */
  readonly expiresAtMs: number;
  /** Optional initial status for relays; defaults to 'pending' (initial publish attempt in flight). */
  readonly initialStatus?: 'pending' | 'unknown';
  /** Optional unknown reason when initialStatus is 'unknown'. */
  readonly initialUnknownReason?: UnknownOutcomeReason;
}

export interface RelayOutcomeInput {
  readonly messageId: string;
  readonly signedEventId: string;
  readonly relayId: string;
  readonly status: 'accepted' | 'rejected' | 'unknown';
  readonly observedAtMs: number;
  readonly unknownReason?: UnknownOutcomeReason;
  readonly rejectionCategory?: RelayRejectionCategory;
}

export interface BatchRelayOutcomeItem {
  readonly relayId: string;
  readonly status: 'accepted' | 'rejected' | 'unknown';
  readonly unknownReason?: UnknownOutcomeReason;
  readonly rejectionCategory?: RelayRejectionCategory;
}

export interface BeginUserResendInput {
  readonly messageId: string;
  /** Must match the exact original signedEventId; re-signing is strictly forbidden. */
  readonly signedEventId: string;
  /** Explicit caller confirmation that a human user initiated this resend. */
  readonly userInitiated: true;
  readonly nowMs: number;
  /** Optional subset of non-accepted relays to retry; defaults to all eligible non-accepted relays. */
  readonly targetRelayIds?: readonly string[];
}

export interface RelayDeliverySnapshot {
  readonly relayId: string;
  readonly status: RelayDeliveryStatus;
  readonly lastObservedOutcome: 'pending' | 'unknown' | 'accepted' | 'rejected';
  readonly attempts: number;
  readonly lastAttemptAtMs: number;
  readonly lastUpdatedAtMs: number;
  readonly unknownReason: UnknownOutcomeReason | null;
  readonly rejectionCategory: RelayRejectionCategory | null;
}

export interface ResendEligibility {
  readonly eligible: boolean;
  readonly requiresExplicitUserIntent: true;
  readonly preserveSignedEventId: string;
  readonly resignForbidden: true;
  readonly eligibleRelayIds: readonly string[];
  readonly remainingAttempts: number;
  readonly nextEligibleAtMs: number | null;
  readonly reason: ResendBlockReason | null;
}

export interface ResendAuthorization {
  readonly messageId: string;
  readonly signedEventId: string;
  readonly preserveSignedEventId: true;
  readonly resignForbidden: true;
  readonly attemptNumber: number;
  readonly targetRelayIds: readonly string[];
  readonly startedAtMs: number;
}

export interface MessageDeliverySnapshot {
  readonly economicAuthority: false;
  readonly independentEscrowRecoveryAvailable: true;
  readonly messageId: string;
  readonly signedEventId: string;
  readonly status: MessageDeliveryStatus;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly expired: boolean;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly lastAttemptAtMs: number;
  readonly acceptedRelayCount: number;
  readonly pendingRelayCount: number;
  readonly unknownRelayCount: number;
  readonly rejectedRelayCount: number;
  readonly expiredRelayCount: number;
  readonly partialAcceptance: boolean;
  readonly degradedRelayIds: readonly string[];
  readonly relays: readonly RelayDeliverySnapshot[];
  readonly resend: ResendEligibility;
}

export interface CommsHealthSummary {
  readonly status: CommsStatus;
  readonly economicAuthority: false;
  /** Messaging or relay failure NEVER blocks on-chain settlement, refund, or independent escrow recovery. */
  readonly independentEscrowRecoveryAvailable: true;
  readonly evaluatedAtMs: number;
  readonly totalTrackedMessages: number;
  readonly acceptedCount: number;
  readonly pendingCount: number;
  readonly unknownCount: number;
  readonly rejectedCount: number;
  readonly expiredCount: number;
  readonly partialAcceptanceCount: number;
  readonly degradedRelayIds: readonly string[];
}

export interface DeliveryStateTracker {
  registerMessage(input: unknown): CoreResult<MessageDeliverySnapshot>;
  recordRelayOutcome(input: unknown): CoreResult<MessageDeliverySnapshot>;
  recordBatchOutcomes(messageId: string, signedEventId: string, outcomes: unknown, observedAtMs: number): CoreResult<MessageDeliverySnapshot>;
  resendEligibility(messageId: string, nowMs: number): CoreResult<ResendEligibility>;
  beginUserResend(input: unknown): CoreResult<ResendAuthorization>;
  evaluateExpirations(nowMs: number): CoreResult<number>;
  pruneExpired(nowMs: number): CoreResult<number>;
  remove(messageId: string): boolean;
  getMessage(messageId: string, nowMs: number): CoreResult<MessageDeliverySnapshot>;
  listMessages(nowMs: number): CoreResult<readonly MessageDeliverySnapshot[]>;
  commsHealth(nowMs: number): CoreResult<CommsHealthSummary>;
  readonly size: number;
}

const HEX64 = /^[0-9a-f]{64}$/;
const MESSAGE_KEY = /^[0-9a-f]{32}(?:[0-9a-f]{32})?$/;
const RELAY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const UNKNOWN_REASONS: readonly UnknownOutcomeReason[] = Object.freeze([
  'socket-dropped-before-ok', 'publish-timeout', 'relay-disconnected', 'transport-aborted', 'relay-unavailable', 'unknown',
]);
const REJECTION_CATEGORIES: readonly RelayRejectionCategory[] = Object.freeze([
  'policy-rejected', 'rate-limited', 'duplicate-or-invalid', 'auth-required', 'rejected',
]);

const compareCodeUnits = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
const isNonNegativeInt = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function readPlainObject(input: unknown, allowedKeys: readonly string[]): Record<string, unknown> {
  try {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return stop('INVALID_INPUT');
    const proto: unknown = Object.getPrototypeOf(input);
    if (proto !== Object.prototype && proto !== null) return stop('INVALID_INPUT');
    const own = Reflect.ownKeys(input);
    if (own.some(key => typeof key !== 'string' || !allowedKeys.includes(key))) return stop('INVALID_INPUT');
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of own as string[]) {
      const descriptor = Object.getOwnPropertyDescriptor(input, key);
      if (!descriptor || !('value' in descriptor)) return stop('INVALID_INPUT');
      out[key] = descriptor.value;
    }
    return out;
  } catch {
    return stop('INVALID_INPUT');
  }
}

function readPlainArray(input: unknown, min: number, max: number): readonly unknown[] {
  try {
    if (!Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype) return stop('INVALID_INPUT');
    const length: unknown = Object.getOwnPropertyDescriptor(input, 'length')?.value;
    if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < min) return stop('INVALID_INPUT');
    if (length > max) return stop('LIMIT_EXCEEDED');
    if (Reflect.ownKeys(input).length !== length + 1) return stop('INVALID_INPUT');
    const out: unknown[] = [];
    for (let index = 0; index < length; index++) {
      const descriptor = Object.getOwnPropertyDescriptor(input, String(index));
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return stop('INVALID_INPUT');
      out.push(descriptor.value);
    }
    return out;
  } catch (error) {
    return stop(errorCode(error));
  }
}

function parseRelayIdList(input: unknown, max: number): readonly string[] {
  const values = readPlainArray(input, 1, max);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string' || !RELAY_ID.test(value) || seen.has(value)) return stop('INVALID_INPUT');
    seen.add(value);
    out.push(value);
  }
  out.sort(compareCodeUnits);
  return out;
}

interface RelayEntry {
  readonly relayId: string;
  outcome: 'pending' | 'unknown' | 'accepted' | 'rejected';
  attempts: number;
  lastAttemptAtMs: number;
  lastUpdatedAtMs: number;
  unknownReason: UnknownOutcomeReason | null;
  rejectionCategory: RelayRejectionCategory | null;
}

interface MessageRecord {
  readonly messageId: string;
  readonly signedEventId: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  attempts: number;
  lastAttemptAtMs: number;
  expiredEvaluated: boolean;
  readonly relays: Map<string, RelayEntry>;
}

interface Policy {
  readonly maxAttempts: number;
  readonly minRetryIntervalMs: number;
  readonly maxTrackedMessages: number;
  readonly maxRelaysPerMessage: number;
}

function computeResendEligibility(record: MessageRecord, nowMs: number, policy: Policy): ResendEligibility {
  const expired = nowMs >= record.expiresAtMs;
  const remainingAttempts = Math.max(0, policy.maxAttempts - record.attempts);
  const eligibleRelayIds: string[] = [];
  let hasPending = false;
  let allAccepted = true;

  for (const relay of record.relays.values()) {
    if (relay.outcome !== 'accepted') allAccepted = false;
    if (relay.outcome === 'pending') hasPending = true;
    if (relay.outcome === 'unknown' || relay.outcome === 'rejected') eligibleRelayIds.push(relay.relayId);
  }
  eligibleRelayIds.sort(compareCodeUnits);

  const cooldownUntil = record.lastAttemptAtMs + policy.minRetryIntervalMs;

  let reason: ResendBlockReason | null = null;
  let nextEligibleAtMs: number | null = null;
  if (allAccepted) {
    reason = 'already-accepted-all-relays';
  } else if (expired) {
    reason = 'expired';
  } else if (hasPending) {
    reason = 'attempt-in-flight';
  } else if (remainingAttempts <= 0) {
    reason = 'max-attempts-reached';
  } else if (eligibleRelayIds.length === 0) {
    reason = 'no-eligible-relays';
  } else if (nowMs < cooldownUntil) {
    reason = 'retry-cooldown-active';
    nextEligibleAtMs = cooldownUntil < record.expiresAtMs ? cooldownUntil : null;
  } else {
    nextEligibleAtMs = nowMs;
  }

  const eligible = reason === null;
  return Object.freeze({
    eligible,
    requiresExplicitUserIntent: true,
    preserveSignedEventId: record.signedEventId,
    resignForbidden: true,
    eligibleRelayIds: Object.freeze(eligible ? eligibleRelayIds : []),
    remainingAttempts,
    nextEligibleAtMs,
    reason,
  });
}

function snapshotRecord(record: MessageRecord, nowMs: number, policy: Policy): MessageDeliverySnapshot {
  const expired = nowMs >= record.expiresAtMs;
  const relaySnapshots: RelayDeliverySnapshot[] = [];
  const degradedRelays: string[] = [];
  let acceptedRelayCount = 0;
  let pendingRelayCount = 0;
  let unknownRelayCount = 0;
  let rejectedRelayCount = 0;
  let expiredRelayCount = 0;

  const sortedRelays = [...record.relays.values()].sort((a, b) => compareCodeUnits(a.relayId, b.relayId));
  for (const relay of sortedRelays) {
    const effectiveStatus: RelayDeliveryStatus =
      relay.outcome === 'accepted' ? 'accepted' : expired ? 'expired' : relay.outcome;
    if (effectiveStatus === 'accepted') acceptedRelayCount++;
    else if (effectiveStatus === 'pending') pendingRelayCount++;
    else if (effectiveStatus === 'unknown') { unknownRelayCount++; degradedRelays.push(relay.relayId); }
    else if (effectiveStatus === 'rejected') { rejectedRelayCount++; degradedRelays.push(relay.relayId); }
    else { expiredRelayCount++; degradedRelays.push(relay.relayId); }

    relaySnapshots.push(Object.freeze({
      relayId: relay.relayId,
      status: effectiveStatus,
      lastObservedOutcome: relay.outcome,
      attempts: relay.attempts,
      lastAttemptAtMs: relay.lastAttemptAtMs,
      lastUpdatedAtMs: relay.lastUpdatedAtMs,
      unknownReason: relay.unknownReason,
      rejectionCategory: relay.rejectionCategory,
    }));
  }

  // Honest aggregate status:
  // 1. At least one relay accepted -> 'accepted' (with partialAcceptance flag if others did not).
  // 2. Otherwise if expired -> 'expired'.
  // 3. Otherwise if any relay is still in flight -> 'pending'.
  // 4. Otherwise if ANY relay outcome is 'unknown' -> 'unknown' (NEVER report as 'accepted' or 'rejected').
  // 5. Otherwise every relay explicitly returned OK false -> 'rejected'.
  let status: MessageDeliveryStatus;
  if (acceptedRelayCount > 0) status = 'accepted';
  else if (expired) status = 'expired';
  else if (pendingRelayCount > 0) status = 'pending';
  else if (unknownRelayCount > 0) status = 'unknown';
  else status = 'rejected';

  const partialAcceptance = acceptedRelayCount > 0 && acceptedRelayCount < sortedRelays.length;
  const resend = computeResendEligibility(record, nowMs, policy);

  return Object.freeze({
    economicAuthority: false,
    independentEscrowRecoveryAvailable: true,
    messageId: record.messageId,
    signedEventId: record.signedEventId,
    status,
    createdAtMs: record.createdAtMs,
    expiresAtMs: record.expiresAtMs,
    expired,
    attempts: record.attempts,
    maxAttempts: policy.maxAttempts,
    lastAttemptAtMs: record.lastAttemptAtMs,
    acceptedRelayCount,
    pendingRelayCount,
    unknownRelayCount,
    rejectedRelayCount,
    expiredRelayCount,
    partialAcceptance,
    degradedRelayIds: Object.freeze(degradedRelays),
    relays: Object.freeze(relaySnapshots),
    resend,
  });
}

export function createDeliveryStateTracker(options: DeliveryPolicyOptions = {}): CoreResult<DeliveryStateTracker> {
  try {
    const raw = readPlainObject(options, ['maxAttempts', 'minRetryIntervalMs', 'maxTrackedMessages', 'maxRelaysPerMessage']);
    const maxAttempts = raw.maxAttempts === undefined ? DEFAULT_MAX_DELIVERY_ATTEMPTS : raw.maxAttempts;
    const minRetryIntervalMs = raw.minRetryIntervalMs === undefined ? DEFAULT_MIN_RETRY_INTERVAL_MS : raw.minRetryIntervalMs;
    const maxTrackedMessages = raw.maxTrackedMessages === undefined ? DEFAULT_MAX_TRACKED_MESSAGES : raw.maxTrackedMessages;
    const maxRelaysPerMessage = raw.maxRelaysPerMessage === undefined ? DEFAULT_MAX_RELAYS_PER_MESSAGE : raw.maxRelaysPerMessage;

    if (!isNonNegativeInt(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_DELIVERY_ATTEMPTS) return failure('INVALID_INPUT');
    if (!isNonNegativeInt(minRetryIntervalMs) || minRetryIntervalMs > MAX_MIN_RETRY_INTERVAL_MS) return failure('INVALID_INPUT');
    if (!isNonNegativeInt(maxTrackedMessages) || maxTrackedMessages < 1 || maxTrackedMessages > MAX_TRACKED_MESSAGES) return failure('INVALID_INPUT');
    if (!isNonNegativeInt(maxRelaysPerMessage) || maxRelaysPerMessage < 1 || maxRelaysPerMessage > MAX_RELAYS_PER_MESSAGE) return failure('INVALID_INPUT');

    const policy: Policy = Object.freeze({ maxAttempts, minRetryIntervalMs, maxTrackedMessages, maxRelaysPerMessage });
    const records = new Map<string, MessageRecord>();

    const getRecord = (messageId: unknown): MessageRecord => {
      if (typeof messageId !== 'string' || !MESSAGE_KEY.test(messageId)) return stop('INVALID_INPUT');
      const found = records.get(messageId);
      if (found === undefined) return stop('INVALID_INPUT');
      return found;
    };

    const applyOutcome = (
      record: MessageRecord,
      relayId: unknown,
      status: unknown,
      observedAtMs: number,
      unknownReasonRaw: unknown,
      rejectionCategoryRaw: unknown,
    ): void => {
      if (typeof relayId !== 'string' || !RELAY_ID.test(relayId)) return stop('INVALID_INPUT');
      const relay = record.relays.get(relayId);
      if (relay === undefined) return stop('INVALID_INPUT');
      if (status !== 'accepted' && status !== 'rejected' && status !== 'unknown') return stop('INVALID_INPUT');
      let unknownReason: UnknownOutcomeReason | null = null;
      let rejectionCategory: RelayRejectionCategory | null = null;
      if (status === 'unknown') {
        const chosen = unknownReasonRaw === undefined ? 'unknown' : unknownReasonRaw;
        if (typeof chosen !== 'string' || !(UNKNOWN_REASONS as readonly string[]).includes(chosen)) return stop('INVALID_INPUT');
        unknownReason = chosen as UnknownOutcomeReason;
      } else if (unknownReasonRaw !== undefined) {
        return stop('INVALID_INPUT');
      }
      if (status === 'rejected') {
        const chosen = rejectionCategoryRaw === undefined ? 'rejected' : rejectionCategoryRaw;
        if (typeof chosen !== 'string' || !(REJECTION_CATEGORIES as readonly string[]).includes(chosen)) return stop('INVALID_INPUT');
        rejectionCategory = chosen as RelayRejectionCategory;
      } else if (rejectionCategoryRaw !== undefined) {
        return stop('INVALID_INPUT');
      }

      // Monotonic acceptance: once a relay returned OK true for this exact signed event,
      // a late disconnect/timeout/rejection cannot downgrade that relay's confirmed acceptance.
      if (relay.outcome === 'accepted') {
        if (observedAtMs > relay.lastUpdatedAtMs) relay.lastUpdatedAtMs = observedAtMs;
        return;
      }
      relay.outcome = status;
      relay.lastUpdatedAtMs = Math.max(relay.lastUpdatedAtMs, observedAtMs);
      relay.unknownReason = unknownReason;
      relay.rejectionCategory = rejectionCategory;
    };

    const tracker: DeliveryStateTracker = {
      get size() { return records.size; },

      registerMessage(input) {
        try {
          const rawInput = readPlainObject(input, ['messageId', 'signedEventId', 'relayIds', 'createdAtMs', 'expiresAtMs', 'initialStatus', 'initialUnknownReason']);
          const messageId = rawInput.messageId;
          const signedEventId = rawInput.signedEventId;
          if (typeof messageId !== 'string' || !MESSAGE_KEY.test(messageId)) return failure('INVALID_INPUT');
          if (typeof signedEventId !== 'string' || !HEX64.test(signedEventId)) return failure('INVALID_INPUT');
          const relayIds = parseRelayIdList(rawInput.relayIds, policy.maxRelaysPerMessage);
          const createdAtMs = rawInput.createdAtMs;
          const expiresAtMs = rawInput.expiresAtMs;
          if (!isNonNegativeInt(createdAtMs) || !isNonNegativeInt(expiresAtMs) || expiresAtMs <= createdAtMs) return failure('INVALID_INPUT');
          const initialStatus = rawInput.initialStatus === undefined ? 'pending' : rawInput.initialStatus;
          if (initialStatus !== 'pending' && initialStatus !== 'unknown') return failure('INVALID_INPUT');
          let initialUnknownReason: UnknownOutcomeReason | null = null;
          if (initialStatus === 'unknown') {
            const reason = rawInput.initialUnknownReason === undefined ? 'unknown' : rawInput.initialUnknownReason;
            if (typeof reason !== 'string' || !(UNKNOWN_REASONS as readonly string[]).includes(reason)) return failure('INVALID_INPUT');
            initialUnknownReason = reason as UnknownOutcomeReason;
          } else if (rawInput.initialUnknownReason !== undefined) {
            return failure('INVALID_INPUT');
          }

          const existing = records.get(messageId);
          if (existing !== undefined) {
            if (existing.signedEventId !== signedEventId) return failure('CONFLICT');
            return { ok: true, value: snapshotRecord(existing, createdAtMs, policy) };
          }
          if (records.size >= policy.maxTrackedMessages) return failure('LIMIT_EXCEEDED');

          const relays = new Map<string, RelayEntry>();
          for (const relayId of relayIds) {
            relays.set(relayId, {
              relayId,
              outcome: initialStatus,
              attempts: 1,
              lastAttemptAtMs: createdAtMs,
              lastUpdatedAtMs: createdAtMs,
              unknownReason: initialUnknownReason,
              rejectionCategory: null,
            });
          }
          const record: MessageRecord = {
            messageId,
            signedEventId,
            createdAtMs,
            expiresAtMs,
            attempts: 1,
            lastAttemptAtMs: createdAtMs,
            expiredEvaluated: false,
            relays,
          };
          records.set(messageId, record);
          return { ok: true, value: snapshotRecord(record, createdAtMs, policy) };
        } catch (error) {
          return failure(errorCode(error));
        }
      },

      recordRelayOutcome(input) {
        try {
          const rawInput = readPlainObject(input, ['messageId', 'signedEventId', 'relayId', 'status', 'observedAtMs', 'unknownReason', 'rejectionCategory']);
          const record = getRecord(rawInput.messageId);
          if (typeof rawInput.signedEventId !== 'string' || !HEX64.test(rawInput.signedEventId)) return failure('INVALID_INPUT');
          if (rawInput.signedEventId !== record.signedEventId) return failure('CONFLICT');
          if (!isNonNegativeInt(rawInput.observedAtMs) || rawInput.observedAtMs < record.createdAtMs) return failure('INVALID_INPUT');
          applyOutcome(record, rawInput.relayId, rawInput.status, rawInput.observedAtMs, rawInput.unknownReason, rawInput.rejectionCategory);
          return { ok: true, value: snapshotRecord(record, rawInput.observedAtMs, policy) };
        } catch (error) {
          return failure(errorCode(error));
        }
      },

      recordBatchOutcomes(messageId, signedEventId, outcomes, observedAtMs) {
        try {
          const record = getRecord(messageId);
          if (typeof signedEventId !== 'string' || !HEX64.test(signedEventId)) return failure('INVALID_INPUT');
          if (signedEventId !== record.signedEventId) return failure('CONFLICT');
          if (!isNonNegativeInt(observedAtMs) || observedAtMs < record.createdAtMs) return failure('INVALID_INPUT');
          const items = readPlainArray(outcomes, 1, policy.maxRelaysPerMessage);
          // Validate every item before mutating any relay state so batch updates are atomic.
          const parsed: Array<{ readonly relayId: string; readonly status: 'accepted' | 'rejected' | 'unknown'; readonly unknownReason: unknown; readonly rejectionCategory: unknown }> = [];
          const seenRelays = new Set<string>();
          for (const item of items) {
            const rawItem = readPlainObject(item, ['relayId', 'status', 'unknownReason', 'rejectionCategory']);
            if (typeof rawItem.relayId !== 'string' || !RELAY_ID.test(rawItem.relayId) || !record.relays.has(rawItem.relayId) || seenRelays.has(rawItem.relayId)) {
              return failure('INVALID_INPUT');
            }
            seenRelays.add(rawItem.relayId);
            if (rawItem.status !== 'accepted' && rawItem.status !== 'rejected' && rawItem.status !== 'unknown') return failure('INVALID_INPUT');
            if (rawItem.status === 'unknown') {
              const r = rawItem.unknownReason === undefined ? 'unknown' : rawItem.unknownReason;
              if (typeof r !== 'string' || !(UNKNOWN_REASONS as readonly string[]).includes(r)) return failure('INVALID_INPUT');
            } else if (rawItem.unknownReason !== undefined) return failure('INVALID_INPUT');
            if (rawItem.status === 'rejected') {
              const c = rawItem.rejectionCategory === undefined ? 'rejected' : rawItem.rejectionCategory;
              if (typeof c !== 'string' || !(REJECTION_CATEGORIES as readonly string[]).includes(c)) return failure('INVALID_INPUT');
            } else if (rawItem.rejectionCategory !== undefined) return failure('INVALID_INPUT');
            parsed.push({ relayId: rawItem.relayId, status: rawItem.status, unknownReason: rawItem.unknownReason, rejectionCategory: rawItem.rejectionCategory });
          }
          for (const item of parsed) {
            applyOutcome(record, item.relayId, item.status, observedAtMs, item.unknownReason, item.rejectionCategory);
          }
          return { ok: true, value: snapshotRecord(record, observedAtMs, policy) };
        } catch (error) {
          return failure(errorCode(error));
        }
      },

      resendEligibility(messageId, nowMs) {
        try {
          const record = getRecord(messageId);
          if (!isNonNegativeInt(nowMs)) return failure('INVALID_INPUT');
          return { ok: true, value: computeResendEligibility(record, nowMs, policy) };
        } catch (error) {
          return failure(errorCode(error));
        }
      },

      beginUserResend(input) {
        try {
          const rawInput = readPlainObject(input, ['messageId', 'signedEventId', 'userInitiated', 'nowMs', 'targetRelayIds']);
          if (rawInput.userInitiated !== true) return failure('UNAUTHORIZED');
          const record = getRecord(rawInput.messageId);
          if (typeof rawInput.signedEventId !== 'string' || !HEX64.test(rawInput.signedEventId)) return failure('INVALID_INPUT');
          // Strictly preserve exact original signedEventId — re-signing is forbidden.
          if (rawInput.signedEventId !== record.signedEventId) return failure('CONFLICT');
          if (!isNonNegativeInt(rawInput.nowMs) || rawInput.nowMs < record.lastAttemptAtMs) return failure('INVALID_INPUT');

          const eligibility = computeResendEligibility(record, rawInput.nowMs, policy);
          if (!eligibility.eligible) {
            if (eligibility.reason === 'expired') return failure('EXPIRED');
            if (eligibility.reason === 'max-attempts-reached' || eligibility.reason === 'retry-cooldown-active') return failure('LIMIT_EXCEEDED');
            return failure('CONFLICT');
          }

          let targets = eligibility.eligibleRelayIds;
          if (rawInput.targetRelayIds !== undefined) {
            const requested = parseRelayIdList(rawInput.targetRelayIds, policy.maxRelaysPerMessage);
            const allowed = new Set(eligibility.eligibleRelayIds);
            if (requested.some(id => !allowed.has(id))) return failure('CONFLICT');
            targets = requested;
          }

          record.attempts++;
          record.lastAttemptAtMs = rawInput.nowMs;
          for (const relayId of targets) {
            const relay = record.relays.get(relayId)!;
            relay.outcome = 'pending';
            relay.attempts++;
            relay.lastAttemptAtMs = rawInput.nowMs;
            relay.lastUpdatedAtMs = rawInput.nowMs;
            relay.unknownReason = null;
            relay.rejectionCategory = null;
          }

          return {
            ok: true,
            value: Object.freeze({
              messageId: record.messageId,
              signedEventId: record.signedEventId,
              preserveSignedEventId: true,
              resignForbidden: true,
              attemptNumber: record.attempts,
              targetRelayIds: Object.freeze([...targets]),
              startedAtMs: rawInput.nowMs,
            }),
          };
        } catch (error) {
          return failure(errorCode(error));
        }
      },

      evaluateExpirations(nowMs) {
        if (!isNonNegativeInt(nowMs)) return failure('INVALID_INPUT');
        let newlyExpired = 0;
        for (const record of records.values()) {
          if (nowMs >= record.expiresAtMs && !record.expiredEvaluated) {
            const anyAccepted = [...record.relays.values()].some(r => r.outcome === 'accepted');
            if (!anyAccepted) {
              record.expiredEvaluated = true;
              newlyExpired++;
            }
          }
        }
        return { ok: true, value: newlyExpired };
      },

      pruneExpired(nowMs) {
        if (!isNonNegativeInt(nowMs)) return failure('INVALID_INPUT');
        let removed = 0;
        for (const [id, record] of records) {
          if (nowMs >= record.expiresAtMs) {
            records.delete(id);
            removed++;
          }
        }
        return { ok: true, value: removed };
      },

      remove(messageId) {
        if (typeof messageId !== 'string' || !MESSAGE_KEY.test(messageId)) return false;
        return records.delete(messageId);
      },

      getMessage(messageId, nowMs) {
        try {
          const record = getRecord(messageId);
          if (!isNonNegativeInt(nowMs)) return failure('INVALID_INPUT');
          return { ok: true, value: snapshotRecord(record, nowMs, policy) };
        } catch (error) {
          return failure(errorCode(error));
        }
      },

      listMessages(nowMs) {
        if (!isNonNegativeInt(nowMs)) return failure('INVALID_INPUT');
        const list = [...records.values()]
          .sort((a, b) => a.createdAtMs - b.createdAtMs || compareCodeUnits(a.messageId, b.messageId))
          .map(record => snapshotRecord(record, nowMs, policy));
        return { ok: true, value: Object.freeze(list) };
      },

      commsHealth(nowMs) {
        if (!isNonNegativeInt(nowMs)) return failure('INVALID_INPUT');
        let acceptedCount = 0;
        let pendingCount = 0;
        let unknownCount = 0;
        let rejectedCount = 0;
        let expiredCount = 0;
        let partialAcceptanceCount = 0;
        const allRelays = new Set<string>();
        const degradedRelays = new Set<string>();
        const healthyRelays = new Set<string>();

        for (const record of records.values()) {
          const snap = snapshotRecord(record, nowMs, policy);
          if (snap.status === 'accepted') acceptedCount++;
          else if (snap.status === 'pending') pendingCount++;
          else if (snap.status === 'unknown') unknownCount++;
          else if (snap.status === 'rejected') rejectedCount++;
          else expiredCount++;
          if (snap.partialAcceptance) partialAcceptanceCount++;

          for (const relay of snap.relays) {
            allRelays.add(relay.relayId);
            if (relay.status === 'accepted') healthyRelays.add(relay.relayId);
            else if (relay.status === 'unknown' || relay.status === 'rejected' || relay.status === 'expired') {
              degradedRelays.add(relay.relayId);
            }
          }
        }

        const hasFailures = unknownCount > 0 || rejectedCount > 0 || expiredCount > 0 || partialAcceptanceCount > 0 || degradedRelays.size > 0;
        let status: CommsStatus;
        if (!hasFailures) {
          status = 'healthy';
        } else if (acceptedCount === 0 && pendingCount === 0 && healthyRelays.size === 0 && records.size > 0) {
          status = 'unavailable';
        } else {
          status = 'degraded';
        }

        return {
          ok: true,
          value: Object.freeze({
            status,
            economicAuthority: false,
            independentEscrowRecoveryAvailable: true,
            evaluatedAtMs: nowMs,
            totalTrackedMessages: records.size,
            acceptedCount,
            pendingCount,
            unknownCount,
            rejectedCount,
            expiredCount,
            partialAcceptanceCount,
            degradedRelayIds: Object.freeze([...degradedRelays].sort(compareCodeUnits)),
          }),
        };
      },
    };

    return { ok: true, value: Object.freeze(tracker) };
  } catch (error) {
    return failure(errorCode(error));
  }
}
