/**
 * C07-L14-4: Safe, deterministic ordered trade-chat transcript engine for NIP-17 private chat.
 *
 * Pure, immutable-input engine:
 * - Deduplicates by canonical rumor ID (and identical sender+messageId replays) across relays.
 * - Orders deterministically despite reordered relay delivery and bounded clock skew:
 *   primary sort by validated created_at, deterministic tie-breaker by canonical rumor ID + sender role.
 * - Rejects expired, out-of-window future-skew, wrong-conversation, wrong-binding, wrong-participant,
 *   conflicting, and oversized candidates explicitly without silently dropping valid messages.
 * - Sanitizes and flags unsafe display control characters (Unicode BiDi overrides/isolates, null bytes,
 *   unsafe C0/C1 controls) while preserving exact raw body text and SHA-256 digest integrity.
 * - Enforces bounded message count and total byte budgets with explicit truncation metadata.
 * - Strictly separates display text from non-authoritative fiat/payment claims; messaging failures
 *   never grant economic authority or block independent on-chain escrow recovery.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { tradeConversationId } from '../../nostr-crypto/index.ts';
import { parseTradeBinding, sameBinding, type CoreResult, type TradeBinding } from '../../schemas/index.ts';
import { decodeMessage, errorCode, failure, MAX_MESSAGE_BYTES, stop, type TextMessageV1 } from './envelope.ts';

export const DEFAULT_TRANSCRIPT_MAX_MESSAGES = 256;
export const MAX_TRANSCRIPT_MAX_MESSAGES = 1024;
export const DEFAULT_TRANSCRIPT_MAX_BYTES = 1_048_576;
export const MAX_TRANSCRIPT_MAX_BYTES = 4_194_304;
export const DEFAULT_TRANSCRIPT_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
export const DEFAULT_TRANSCRIPT_MAX_FUTURE_SKEW_SECONDS = 10 * 60;
export const MAX_TRANSCRIPT_CANDIDATES = 8192;
const MAX_UNIX_SECONDS = 0xffff_ffff;

export type ParticipantRole = 'maker' | 'taker';
export type TruncationPolicy = 'keep-latest' | 'keep-earliest';
export type DisplayControlFlag = 'bidi-override' | 'null-byte' | 'control-character';
export type TranscriptRejectionReason =
  | 'invalid-candidate'
  | 'unauthorized-participant'
  | 'wrong-conversation'
  | 'wrong-binding'
  | 'expired'
  | 'future-clock-skew'
  | 'oversized-payload'
  | 'invalid-envelope'
  | 'conflicting-duplicate';

export interface TranscriptParticipants {
  readonly maker: string;
  readonly taker: string;
}

export interface TranscriptConfig {
  readonly binding: TradeBinding;
  readonly participants: TranscriptParticipants;
  /** Optional local viewer pubkey (must be maker or taker) to compute inbound/outbound direction. */
  readonly selfPublicKey?: string;
  /** Current reference wall clock in Unix seconds used to bound message age and future skew. */
  readonly nowSeconds: number;
  /** Maximum permitted age in seconds (nowSeconds - createdAt <= maxAgeSeconds). */
  readonly maxAgeSeconds?: number;
  /** Maximum permitted future clock skew in seconds (createdAt - nowSeconds <= maxFutureSkewSeconds). */
  readonly maxFutureSkewSeconds?: number;
  /** Maximum UTF-8 byte length per individual message payload (<= MAX_MESSAGE_BYTES). */
  readonly maxPayloadBytes?: number;
  /** Maximum retained deduplicated messages in the returned transcript. */
  readonly maxMessages?: number;
  /** Maximum cumulative UTF-8 envelope bytes retained in the returned transcript. */
  readonly maxTotalBytes?: number;
  /** Contiguous retention policy when valid messages exceed maxMessages or maxTotalBytes. */
  readonly truncationPolicy?: TruncationPolicy;
  /** When true, also enforce the [nowSeconds - maxAgeSeconds, nowSeconds + maxFutureSkewSeconds] window on inner envelope.createdAt. */
  readonly enforceEnvelopeTimestampWindow?: boolean;
}

export interface TranscriptCandidate {
  /** Canonical NIP-17 kind-14 rumor event ID (64 lowercase hex). */
  readonly rumorId: string;
  /** Authenticated NIP-59 seal/rumor author pubkey (64 lowercase hex). */
  readonly author: string;
  /** Validated rumor created_at in Unix seconds. */
  readonly createdAt: number;
  /** NIP-17 conversation tag value (64 lowercase hex). */
  readonly conversationId: string;
  /** NIP-17 trade tag value (64 lowercase hex). */
  readonly tradeId: string;
  /** Raw UTF-8 JSON text or UTF-8 bytes of the TextMessageV1 application envelope. */
  readonly payload: string | Uint8Array;
  /** Optional source relay identifier where this candidate was observed. */
  readonly relayId?: string;
  /** Optional outer NIP-59 gift-wrap event ID (64 lowercase hex). */
  readonly wrapEventId?: string;
}

export interface SanitizedDisplayText {
  /** Display-safe text with unsafe BiDi overrides/isolates, null bytes, and control chars removed. */
  readonly displayText: string;
  /** Exact SHA-256 hex digest of the unmodified raw UTF-8 bytes. */
  readonly rawSha256: string;
  /** Exact UTF-8 byte length of the unmodified raw text. */
  readonly rawByteLength: number;
  /** True iff one or more unsafe characters were stripped or normalized. */
  readonly sanitized: boolean;
  /** Distinct sorted unsafe-character categories detected. */
  readonly flags: readonly DisplayControlFlag[];
  /** Total count of unsafe characters removed or normalized. */
  readonly strippedCount: number;
}

export interface TranscriptEntryDisplay {
  readonly text: string;
  readonly sanitized: boolean;
  readonly flags: readonly DisplayControlFlag[];
  readonly strippedCount: number;
}

export interface TranscriptEntryIntegrity {
  /** Exact unmodified UTF-8 body string from the authenticated application envelope. */
  readonly rawBody: string;
  /** SHA-256 hex digest of UTF-8(rawBody). */
  readonly rawBodySha256: string;
  readonly rawBodyByteLength: number;
  /** SHA-256 hex digest of the exact canonical envelope UTF-8 bytes. */
  readonly rawEnvelopeSha256: string;
  readonly envelopeByteLength: number;
}

export interface TranscriptClaimBoundary {
  /** Chat messages NEVER carry economic, settlement, or payment-proof authority. */
  readonly authoritative: false;
  readonly fiatPaymentProof: false;
  readonly escrowStateAuthority: false;
  /** Purely informational display cue that the body mentions payment/fiat keywords (never proof). */
  readonly containsPaymentClaimKeywords: boolean;
}

export interface TranscriptEntry {
  readonly rumorId: string;
  readonly messageId: string;
  readonly author: string;
  readonly recipient: string;
  readonly senderRole: ParticipantRole;
  readonly direction: 'inbound' | 'outbound' | 'peer';
  readonly createdAt: number;
  readonly envelopeCreatedAt: number;
  readonly clockSkewSeconds: number;
  readonly withinFutureSkewWindow: boolean;
  readonly display: TranscriptEntryDisplay;
  readonly integrity: TranscriptEntryIntegrity;
  readonly claimBoundary: TranscriptClaimBoundary;
  readonly observedRelays: readonly string[];
  readonly observedWrapIds: readonly string[];
  readonly duplicateCount: number;
}

export interface TranscriptRejection {
  readonly index: number;
  readonly rumorId: string | null;
  readonly relayId: string | null;
  readonly reason: TranscriptRejectionReason;
}

export interface TranscriptTruncation {
  readonly truncated: boolean;
  readonly policy: TruncationPolicy;
  readonly reason: 'none' | 'message-count-limit' | 'byte-budget-limit' | 'both';
  readonly omittedCount: number;
  readonly omittedBytes: number;
  readonly omittedRumorIds: readonly string[];
  readonly totalValidCount: number;
  readonly totalValidBytes: number;
  readonly retainedCount: number;
  readonly retainedBytes: number;
  readonly maxMessages: number;
  readonly maxTotalBytes: number;
}

export interface OrderedTranscript {
  readonly authority: 'untrusted-chat-display-only';
  readonly economicAuthority: false;
  readonly paymentEvidenceAuthority: false;
  readonly independentEscrowRecoveryAvailable: true;
  readonly conversationId: string;
  readonly binding: TradeBinding;
  readonly participants: TranscriptParticipants;
  readonly evaluatedAtSeconds: number;
  readonly entries: readonly TranscriptEntry[];
  readonly rejected: readonly TranscriptRejection[];
  readonly duplicatesCollapsed: number;
  readonly totalCandidatesProcessed: number;
  readonly truncation: TranscriptTruncation;
}

const encoder = new TextEncoder();
const HEX64 = /^[0-9a-f]{64}$/;
const RELAY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
// Purely informational detector to warn UI that free-text chat claims are not payment proofs.
const PAYMENT_CLAIM_KEYWORDS = /\b(?:paid|sent|transferred|wire|iban|sepa|zelle|interac|venmo|revolut|wise|receipt|proof|released|confirm(?:ed)?\s+payment|bank\s+transfer)\b/i;

const compareCodeUnits = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
const roleRank = (role: ParticipantRole): number => (role === 'maker' ? 0 : 1);
const bytesToHex = (bytes: Uint8Array): string => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
const sha256HexSync = (bytes: Uint8Array): string => bytesToHex(sha256(bytes));

function isBidiControl(code: number): boolean {
  return (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069) || code === 0x200e || code === 0x200f || code === 0x061c;
}
function isUnsafeControl(code: number): boolean {
  return (code >= 0x0001 && code <= 0x0008) || code === 0x000b || code === 0x000c || (code >= 0x000e && code <= 0x001f) || (code >= 0x007f && code <= 0x009f);
}

/**
 * Sanitize display text by stripping Unicode BiDi overrides/isolates, null bytes, and unsafe control
 * characters (normalizing U+2028/U+2029 to '\n') while computing exact unmodified UTF-8 digest & length.
 */
export function sanitizeDisplayText(rawText: string): SanitizedDisplayText {
  if (typeof rawText !== 'string') stop('INVALID_INPUT');
  const rawBytes = encoder.encode(rawText);
  let rawSha256: string;
  let rawByteLength: number;
  try {
    rawSha256 = sha256HexSync(rawBytes);
    rawByteLength = rawBytes.byteLength;
  } finally {
    rawBytes.fill(0);
  }
  const flagSet = new Set<DisplayControlFlag>();
  let displayText = '';
  let strippedCount = 0;
  for (let index = 0; index < rawText.length; index++) {
    const code = rawText.charCodeAt(index);
    if (code === 0x0000) {
      flagSet.add('null-byte');
      strippedCount++;
      continue;
    }
    if (isBidiControl(code)) {
      flagSet.add('bidi-override');
      strippedCount++;
      continue;
    }
    if (code === 0x2028 || code === 0x2029) {
      flagSet.add('control-character');
      strippedCount++;
      displayText += '\n';
      continue;
    }
    if (isUnsafeControl(code)) {
      flagSet.add('control-character');
      strippedCount++;
      continue;
    }
    displayText += rawText[index]!;
  }
  const flags = Object.freeze([...flagSet].sort(compareCodeUnits)) as readonly DisplayControlFlag[];
  return Object.freeze({
    displayText,
    rawSha256,
    rawByteLength,
    sanitized: strippedCount > 0,
    flags,
    strippedCount,
  });
}

/**
 * Deterministic total comparator for ordered trade chat transcript entries:
 * primary sort by validated createdAt, tie-breaker by canonical rumorId, then senderRole.
 */
export function compareTranscriptEntries(
  left: Pick<TranscriptEntry, 'createdAt' | 'rumorId' | 'senderRole'>,
  right: Pick<TranscriptEntry, 'createdAt' | 'rumorId' | 'senderRole'>,
): number {
  if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt;
  const byId = compareCodeUnits(left.rumorId, right.rumorId);
  if (byId !== 0) return byId;
  return roleRank(left.senderRole) - roleRank(right.senderRole);
}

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

function readPlainArray(input: unknown, maxLength: number): readonly unknown[] {
  try {
    if (!Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype) return stop('INVALID_INPUT');
    const length: unknown = Object.getOwnPropertyDescriptor(input, 'length')?.value;
    if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) return stop('INVALID_INPUT');
    if (length > maxLength) return stop('LIMIT_EXCEEDED');
    if (Reflect.ownKeys(input).length !== length + 1) return stop('INVALID_INPUT');
    const values: unknown[] = [];
    for (let index = 0; index < length; index++) {
      const descriptor = Object.getOwnPropertyDescriptor(input, String(index));
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return stop('INVALID_INPUT');
      values.push(descriptor.value);
    }
    return values;
  } catch (error) {
    return stop(errorCode(error));
  }
}

const isHex64 = (value: unknown): value is string => typeof value === 'string' && HEX64.test(value);
const isNonNegativeInt = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

interface NormalizedConfig {
  readonly binding: TradeBinding;
  readonly participants: TranscriptParticipants;
  readonly conversationId: string;
  readonly selfPublicKey: string | undefined;
  readonly nowSeconds: number;
  readonly maxAgeSeconds: number;
  readonly maxFutureSkewSeconds: number;
  readonly maxPayloadBytes: number;
  readonly maxMessages: number;
  readonly maxTotalBytes: number;
  readonly truncationPolicy: TruncationPolicy;
  readonly enforceEnvelopeTimestampWindow: boolean;
}

function parseConfig(input: unknown): NormalizedConfig {
  const raw = readPlainObject(input, [
    'binding', 'participants', 'selfPublicKey', 'nowSeconds', 'maxAgeSeconds', 'maxFutureSkewSeconds',
    'maxPayloadBytes', 'maxMessages', 'maxTotalBytes', 'truncationPolicy', 'enforceEnvelopeTimestampWindow',
  ]);
  if (raw === null) return stop('INVALID_INPUT');
  const binding = parseTradeBinding(raw.binding);
  if (!isHex64(binding.tradeId)) return stop('INVALID_INPUT');
  const partRaw = readPlainObject(raw.participants, ['maker', 'taker']);
  if (partRaw === null || !isHex64(partRaw.maker) || !isHex64(partRaw.taker) || partRaw.maker === partRaw.taker) return stop('INVALID_INPUT');
  const participants: TranscriptParticipants = Object.freeze({ maker: partRaw.maker, taker: partRaw.taker });
  const selfPublicKey = raw.selfPublicKey === undefined ? undefined : (isHex64(raw.selfPublicKey) ? raw.selfPublicKey : stop('INVALID_INPUT'));
  if (selfPublicKey !== undefined && selfPublicKey !== participants.maker && selfPublicKey !== participants.taker) return stop('UNAUTHORIZED');
  if (!isNonNegativeInt(raw.nowSeconds) || raw.nowSeconds > MAX_UNIX_SECONDS) return stop('INVALID_INPUT');
  const maxAgeSeconds = raw.maxAgeSeconds === undefined ? DEFAULT_TRANSCRIPT_MAX_AGE_SECONDS : raw.maxAgeSeconds;
  const maxFutureSkewSeconds = raw.maxFutureSkewSeconds === undefined ? DEFAULT_TRANSCRIPT_MAX_FUTURE_SKEW_SECONDS : raw.maxFutureSkewSeconds;
  const maxPayloadBytes = raw.maxPayloadBytes === undefined ? MAX_MESSAGE_BYTES : raw.maxPayloadBytes;
  const maxMessages = raw.maxMessages === undefined ? DEFAULT_TRANSCRIPT_MAX_MESSAGES : raw.maxMessages;
  const maxTotalBytes = raw.maxTotalBytes === undefined ? DEFAULT_TRANSCRIPT_MAX_BYTES : raw.maxTotalBytes;
  const truncationPolicy = raw.truncationPolicy === undefined ? 'keep-latest' : raw.truncationPolicy;
  const enforceEnvelopeTimestampWindow = raw.enforceEnvelopeTimestampWindow === undefined ? false : raw.enforceEnvelopeTimestampWindow;

  if (!isNonNegativeInt(maxAgeSeconds) || maxAgeSeconds > MAX_UNIX_SECONDS) return stop('INVALID_INPUT');
  if (!isNonNegativeInt(maxFutureSkewSeconds) || maxFutureSkewSeconds > MAX_UNIX_SECONDS) return stop('INVALID_INPUT');
  if (!isNonNegativeInt(maxPayloadBytes) || maxPayloadBytes < 1 || maxPayloadBytes > MAX_MESSAGE_BYTES) return stop('INVALID_INPUT');
  if (!isNonNegativeInt(maxMessages) || maxMessages < 1 || maxMessages > MAX_TRANSCRIPT_MAX_MESSAGES) return stop('INVALID_INPUT');
  if (!isNonNegativeInt(maxTotalBytes) || maxTotalBytes < 1 || maxTotalBytes > MAX_TRANSCRIPT_MAX_BYTES) return stop('INVALID_INPUT');
  if (truncationPolicy !== 'keep-latest' && truncationPolicy !== 'keep-earliest') return stop('INVALID_INPUT');
  if (typeof enforceEnvelopeTimestampWindow !== 'boolean') return stop('INVALID_INPUT');

  const conversationId = tradeConversationId(binding, [participants.maker, participants.taker]);
  return {
    binding, participants, conversationId, selfPublicKey,
    nowSeconds: raw.nowSeconds, maxAgeSeconds, maxFutureSkewSeconds,
    maxPayloadBytes, maxMessages, maxTotalBytes, truncationPolicy, enforceEnvelopeTimestampWindow,
  };
}

interface ParsedCandidateEntry {
  readonly index: number;
  readonly rumorId: string;
  readonly author: string;
  readonly recipient: string;
  readonly senderRole: ParticipantRole;
  readonly createdAt: number;
  readonly message: TextMessageV1;
  readonly rawEnvelopeSha256: string;
  readonly envelopeByteLength: number;
  readonly relayId: string | null;
  readonly wrapEventId: string | null;
}

function readPayloadBytes(payload: unknown, maxPayloadBytes: number): { ok: true; bytes: Uint8Array<ArrayBuffer> } | { ok: false; reason: 'invalid-candidate' | 'oversized-payload' } {
  if (typeof payload === 'string') {
    if (payload.length === 0) return { ok: false, reason: 'invalid-candidate' };
    if (payload.length > maxPayloadBytes) return { ok: false, reason: 'oversized-payload' };
    const encoded = encoder.encode(payload);
    if (encoded.byteLength > maxPayloadBytes) { encoded.fill(0); return { ok: false, reason: 'oversized-payload' }; }
    return { ok: true, bytes: encoded };
  }
  if (payload instanceof Uint8Array) {
    try {
      const length = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(payload) as number;
      if (length === 0) return { ok: false, reason: 'invalid-candidate' };
      if (length > maxPayloadBytes) return { ok: false, reason: 'oversized-payload' };
      const copy = new Uint8Array(length);
      Uint8Array.prototype.set.call(copy, payload);
      return { ok: true, bytes: copy };
    } catch {
      return { ok: false, reason: 'invalid-candidate' };
    }
  }
  return { ok: false, reason: 'invalid-candidate' };
}

function validateCandidate(
  input: unknown,
  index: number,
  cfg: NormalizedConfig,
): { ok: true; value: ParsedCandidateEntry } | { ok: false; rejection: TranscriptRejection } {
  const raw = readPlainObject(input, ['rumorId', 'author', 'createdAt', 'conversationId', 'tradeId', 'payload', 'relayId', 'wrapEventId']);
  if (raw === null) {
    return { ok: false, rejection: Object.freeze({ index, rumorId: null, relayId: null, reason: 'invalid-candidate' }) };
  }
  const rumorId = isHex64(raw.rumorId) ? raw.rumorId : null;
  const relayId = raw.relayId === undefined ? null : (typeof raw.relayId === 'string' && RELAY_ID.test(raw.relayId) ? raw.relayId : undefined);
  const reject = (reason: TranscriptRejectionReason) => ({
    ok: false as const,
    rejection: Object.freeze({ index, rumorId, relayId: relayId === undefined ? null : relayId, reason }),
  });

  if (rumorId === null || relayId === undefined) return reject('invalid-candidate');
  if (raw.wrapEventId !== undefined && !isHex64(raw.wrapEventId)) return reject('invalid-candidate');
  const wrapEventId = raw.wrapEventId === undefined ? null : raw.wrapEventId;
  if (!isHex64(raw.author)) return reject('unauthorized-participant');
  if (!isNonNegativeInt(raw.createdAt) || raw.createdAt > MAX_UNIX_SECONDS) return reject('invalid-candidate');
  if (!isHex64(raw.tradeId) || raw.tradeId !== cfg.binding.tradeId) return reject('wrong-binding');
  if (!isHex64(raw.conversationId) || raw.conversationId !== cfg.conversationId) return reject('wrong-conversation');
  if (raw.author !== cfg.participants.maker && raw.author !== cfg.participants.taker) return reject('unauthorized-participant');

  // Time window enforcement (expired vs excessive future clock skew).
  if (cfg.nowSeconds - raw.createdAt > cfg.maxAgeSeconds) return reject('expired');
  if (raw.createdAt - cfg.nowSeconds > cfg.maxFutureSkewSeconds) return reject('future-clock-skew');

  const senderRole: ParticipantRole = raw.author === cfg.participants.maker ? 'maker' : 'taker';
  const expectedRecipient = senderRole === 'maker' ? cfg.participants.taker : cfg.participants.maker;

  const loaded = readPayloadBytes(raw.payload, cfg.maxPayloadBytes);
  if (!loaded.ok) return reject(loaded.reason);

  const bytes = loaded.bytes;
  try {
    const rawEnvelopeSha256 = sha256HexSync(bytes);
    const envelopeByteLength = bytes.byteLength;
    const decoded = decodeMessage(bytes);
    if (!decoded.ok) {
      return reject(decoded.error.code === 'LIMIT_EXCEEDED' ? 'oversized-payload' : 'invalid-envelope');
    }
    const message = decoded.value;
    if (!sameBinding(message.binding, cfg.binding)) return reject('wrong-binding');
    if (message.sender !== raw.author || message.recipient !== expectedRecipient) return reject('unauthorized-participant');
    if (cfg.enforceEnvelopeTimestampWindow) {
      if (cfg.nowSeconds - message.createdAt > cfg.maxAgeSeconds) return reject('expired');
      if (message.createdAt - cfg.nowSeconds > cfg.maxFutureSkewSeconds) return reject('future-clock-skew');
    }
    return {
      ok: true,
      value: {
        index,
        rumorId,
        author: raw.author,
        recipient: expectedRecipient,
        senderRole,
        createdAt: raw.createdAt,
        message,
        rawEnvelopeSha256,
        envelopeByteLength,
        relayId,
        wrapEventId,
      },
    };
  } finally {
    bytes.fill(0);
  }
}

interface MutableAccumulator {
  winner: ParsedCandidateEntry;
  readonly relays: Set<string>;
  readonly wraps: Set<string>;
  duplicateCount: number;
}

/**
 * Pure, immutable-input deterministic transcript builder for NIP-17 private trade chat.
 * Never mutates inputs, never silently loses valid messages, and always returns explicit
 * rejection, deduplication, sanitization, truncation, and non-authority metadata.
 */
export function buildOrderedTranscript(candidates: unknown, config: unknown): CoreResult<OrderedTranscript> {
  try {
    const cfg = parseConfig(config);
    const list = readPlainArray(candidates, MAX_TRANSCRIPT_CANDIDATES);

    const rejected: TranscriptRejection[] = [];
    const byRumorId = new Map<string, { readonly acc: MutableAccumulator; readonly author: string; readonly createdAt: number; readonly rawEnvelopeSha256: string }>();
    const byMessageKey = new Map<string, MutableAccumulator>();
    let duplicatesCollapsed = 0;

    for (let index = 0; index < list.length; index++) {
      const result = validateCandidate(list[index], index, cfg);
      if (!result.ok) {
        rejected.push(result.rejection);
        continue;
      }
      const item = result.value;
      const existingByRumor = byRumorId.get(item.rumorId);
      if (existingByRumor !== undefined) {
        const same = existingByRumor.author === item.author &&
          existingByRumor.createdAt === item.createdAt &&
          existingByRumor.rawEnvelopeSha256 === item.rawEnvelopeSha256;
        if (!same) {
          rejected.push(Object.freeze({ index, rumorId: item.rumorId, relayId: item.relayId, reason: 'conflicting-duplicate' }));
          continue;
        }
        if (item.relayId !== null) existingByRumor.acc.relays.add(item.relayId);
        if (item.wrapEventId !== null) existingByRumor.acc.wraps.add(item.wrapEventId);
        existingByRumor.acc.duplicateCount++;
        duplicatesCollapsed++;
        continue;
      }

      const msgKey = `${item.author}:${item.message.messageId}`;
      const existingByMsg = byMessageKey.get(msgKey);
      if (existingByMsg !== undefined) {
        if (existingByMsg.winner.rawEnvelopeSha256 !== item.rawEnvelopeSha256) {
          rejected.push(Object.freeze({ index, rumorId: item.rumorId, relayId: item.relayId, reason: 'conflicting-duplicate' }));
          continue;
        }
        // Exact same application message re-wrapped under a different rumorId: choose the
        // canonically earlier winner so output stays permutation-invariant across relay orders.
        if (compareTranscriptEntries(item, existingByMsg.winner) < 0) {
          existingByMsg.winner = item;
        }
        byRumorId.set(item.rumorId, { acc: existingByMsg, author: item.author, createdAt: item.createdAt, rawEnvelopeSha256: item.rawEnvelopeSha256 });
        if (item.relayId !== null) existingByMsg.relays.add(item.relayId);
        if (item.wrapEventId !== null) existingByMsg.wraps.add(item.wrapEventId);
        existingByMsg.duplicateCount++;
        duplicatesCollapsed++;
        continue;
      }

      const relays = new Set<string>();
      const wraps = new Set<string>();
      if (item.relayId !== null) relays.add(item.relayId);
      if (item.wrapEventId !== null) wraps.add(item.wrapEventId);
      const acc: MutableAccumulator = { winner: item, relays, wraps, duplicateCount: 0 };
      byRumorId.set(item.rumorId, { acc, author: item.author, createdAt: item.createdAt, rawEnvelopeSha256: item.rawEnvelopeSha256 });
      byMessageKey.set(msgKey, acc);
    }

    // Build frozen TranscriptEntry records and sort into deterministic canonical order.
    const allEntries: TranscriptEntry[] = [];
    for (const acc of byMessageKey.values()) {
      const w = acc.winner;
      const sanitized = sanitizeDisplayText(w.message.body);
      const direction: TranscriptEntry['direction'] = cfg.selfPublicKey === undefined
        ? 'peer'
        : (w.author === cfg.selfPublicKey ? 'outbound' : 'inbound');
      const clockSkewSeconds = w.createdAt - cfg.nowSeconds;
      allEntries.push(Object.freeze({
        rumorId: w.rumorId,
        messageId: w.message.messageId,
        author: w.author,
        recipient: w.recipient,
        senderRole: w.senderRole,
        direction,
        createdAt: w.createdAt,
        envelopeCreatedAt: w.message.createdAt,
        clockSkewSeconds,
        withinFutureSkewWindow: clockSkewSeconds > 0,
        display: Object.freeze({
          text: sanitized.displayText,
          sanitized: sanitized.sanitized,
          flags: sanitized.flags,
          strippedCount: sanitized.strippedCount,
        }),
        integrity: Object.freeze({
          rawBody: w.message.body,
          rawBodySha256: sanitized.rawSha256,
          rawBodyByteLength: sanitized.rawByteLength,
          rawEnvelopeSha256: w.rawEnvelopeSha256,
          envelopeByteLength: w.envelopeByteLength,
        }),
        claimBoundary: Object.freeze({
          authoritative: false as const,
          fiatPaymentProof: false as const,
          escrowStateAuthority: false as const,
          containsPaymentClaimKeywords: PAYMENT_CLAIM_KEYWORDS.test(sanitized.displayText),
        }),
        observedRelays: Object.freeze([...acc.relays].sort(compareCodeUnits)),
        observedWrapIds: Object.freeze([...acc.wraps].sort(compareCodeUnits)),
        duplicateCount: acc.duplicateCount,
      }));
    }

    allEntries.sort(compareTranscriptEntries);

    const totalValidCount = allEntries.length;
    const totalValidBytes = allEntries.reduce((sum, entry) => sum + entry.integrity.envelopeByteLength, 0);

    // Enforce bounded count and byte budgets contiguously with explicit truncation metadata.
    const retained: TranscriptEntry[] = [];
    const omitted: TranscriptEntry[] = [];
    let retainedBytes = 0;
    let hitCountLimit = false;
    let hitByteLimit = false;

    if (cfg.truncationPolicy === 'keep-latest') {
      let stopped = false;
      for (let index = allEntries.length - 1; index >= 0; index--) {
        const entry = allEntries[index]!;
        if (!stopped) {
          const wouldExceedCount = retained.length + 1 > cfg.maxMessages;
          const wouldExceedBytes = retainedBytes + entry.integrity.envelopeByteLength > cfg.maxTotalBytes;
          if (wouldExceedCount) hitCountLimit = true;
          if (wouldExceedBytes) hitByteLimit = true;
          if (!wouldExceedCount && !wouldExceedBytes) {
            retained.push(entry);
            retainedBytes += entry.integrity.envelopeByteLength;
            continue;
          }
          stopped = true;
        }
        omitted.push(entry);
      }
      retained.reverse();
      omitted.reverse();
    } else {
      let stopped = false;
      for (let index = 0; index < allEntries.length; index++) {
        const entry = allEntries[index]!;
        if (!stopped) {
          const wouldExceedCount = retained.length + 1 > cfg.maxMessages;
          const wouldExceedBytes = retainedBytes + entry.integrity.envelopeByteLength > cfg.maxTotalBytes;
          if (wouldExceedCount) hitCountLimit = true;
          if (wouldExceedBytes) hitByteLimit = true;
          if (!wouldExceedCount && !wouldExceedBytes) {
            retained.push(entry);
            retainedBytes += entry.integrity.envelopeByteLength;
            continue;
          }
          stopped = true;
        }
        omitted.push(entry);
      }
    }

    // Re-evaluate whether both limits were exceeded globally so reporting is exact.
    if (totalValidCount > cfg.maxMessages) hitCountLimit = true;
    if (totalValidBytes > cfg.maxTotalBytes) hitByteLimit = true;

    const truncationReason: TranscriptTruncation['reason'] = omitted.length === 0
      ? 'none'
      : hitCountLimit && hitByteLimit
        ? 'both'
        : hitCountLimit
          ? 'message-count-limit'
          : 'byte-budget-limit';

    const truncation: TranscriptTruncation = Object.freeze({
      truncated: omitted.length > 0,
      policy: cfg.truncationPolicy,
      reason: truncationReason,
      omittedCount: omitted.length,
      omittedBytes: omitted.reduce((sum, entry) => sum + entry.integrity.envelopeByteLength, 0),
      omittedRumorIds: Object.freeze(omitted.map(entry => entry.rumorId)),
      totalValidCount,
      totalValidBytes,
      retainedCount: retained.length,
      retainedBytes,
      maxMessages: cfg.maxMessages,
      maxTotalBytes: cfg.maxTotalBytes,
    });

    return {
      ok: true,
      value: Object.freeze({
        authority: 'untrusted-chat-display-only',
        economicAuthority: false,
        paymentEvidenceAuthority: false,
        independentEscrowRecoveryAvailable: true,
        conversationId: cfg.conversationId,
        binding: cfg.binding,
        participants: cfg.participants,
        evaluatedAtSeconds: cfg.nowSeconds,
        entries: Object.freeze(retained),
        rejected: Object.freeze(rejected),
        duplicatesCollapsed,
        totalCandidatesProcessed: list.length,
        truncation,
      }),
    };
  } catch (error) {
    return failure(errorCode(error));
  }
}
