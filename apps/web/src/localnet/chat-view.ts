/**
 * Pure trade-chat transcript adapter wiring packages/messaging/index.ts into Localnet trade views.
 * - Deterministically orders messages via compareTranscriptEntries (createdAt -> id -> senderRole).
 * - Sanitizes display text via sanitizeDisplayText (stripping BiDi overrides, null bytes, unsafe controls).
 * - Projects honest local delivery visibility: outbound messages are 'saved-local' (never claiming verified
 *   relay delivery when unknown), and inbound authenticated messages are 'peer-received'.
 * - Never grants economic or payment-proof authority; on-chain recovery stays independent of chat.
 */
import {
  compareTranscriptEntries,
  sanitizeDisplayText,
  type CommsStatus,
  type DisplayControlFlag,
  type MessageDeliveryStatus,
  type ParticipantRole,
} from '../../../../packages/messaging/index.ts';
import type { LocalnetTradeView } from './protocol.ts';

export type LocalChatDeliveryIndicator =
  | 'saved-local'
  | 'relay-accepted'
  | 'delivery-unknown'
  | 'delivery-rejected'
  | 'delivery-expired'
  | 'peer-received';

export interface TradeChatEntryView {
  readonly id: string;
  /** 1-based sequence number in deterministic canonical transcript order. */
  readonly sequence: number;
  readonly direction: 'inbound' | 'outbound';
  readonly senderLabel: 'You' | 'Peer';
  /** Display-safe text with BiDi overrides, null bytes, and unsafe control chars removed. */
  readonly text: string;
  readonly sanitized: boolean;
  readonly controlFlags: readonly DisplayControlFlag[];
  readonly createdAt: number;
  /** Formatted local timestamp, or 'Time unavailable' if createdAt is invalid/out-of-range. */
  readonly formattedTime: string;
  /** Honest local delivery badge. */
  readonly deliveryIndicator: LocalChatDeliveryIndicator;
  /** Underlying messaging delivery state from DeliveryStateTracker (or 'unknown' for restored local-only outbound). */
  readonly deliveryState: MessageDeliveryStatus;
  readonly deliveryLabel: string;
  /** True only when an unconfirmed outbound message still has a bounded manual resend budget in this unlocked session. */
  readonly canResend: boolean;
  readonly retriesLeft: number;
  /** Display invariant: chat messages never prove fiat payment or escrow settlement. */
  readonly authoritative: false;
}

export interface TradeChatProjection {
  readonly entries: readonly TradeChatEntryView[];
  readonly unavailable: boolean;
  readonly refusal: 'CHAT_HISTORY_FULL' | null;
  readonly commsStatus: CommsStatus;
  readonly totalCount: number;
  readonly sanitizedCount: number;
  readonly independentEscrowRecoveryAvailable: true;
  readonly economicAuthority: false;
}

export interface ChatProjectionOptions {
  readonly locale?: string | undefined;
  readonly timeZone?: string | undefined;
  /** Optional snapshot relay status string (e.g. 'open', 'degraded', 'backoff', 'closed'). */
  readonly relayState?: string | undefined;
}

export type TradeChatInput = Pick<LocalnetTradeView, 'chat' | 'chatUnavailable' | 'chatRefusal'>;

/** Threshold separating Unix seconds (valid through year 5138) from Unix milliseconds (Date.now() ~ 1.7e12). */
const MILLISECOND_THRESHOLD = 100_000_000_000;
const MAX_DATE_MS = 8_640_000_000_000_000;
const UNAVAILABLE_RELAY_STATES = new Set(['closed', 'failed', 'banned', 'blocked']);
const DEGRADED_RELAY_STATES = new Set(['degraded', 'backoff', 'connecting', 'idle']);

/** Formats a Unix-second or Unix-millisecond chat timestamp safely without ever throwing or rendering "Invalid Date". */
export function formatChatTimestamp(createdAt: number, options: Pick<ChatProjectionOptions, 'locale' | 'timeZone'> = {}): string {
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt) || createdAt <= 0 || createdAt > MAX_DATE_MS) {
    return 'Time unavailable';
  }
  const whole = Math.trunc(createdAt);
  const epochMs = whole >= MILLISECOND_THRESHOLD ? whole : whole * 1000;
  if (epochMs <= 0 || epochMs > MAX_DATE_MS) return 'Time unavailable';
  try {
    return new Intl.DateTimeFormat(options.locale, {
      dateStyle: 'short',
      timeStyle: 'short',
      ...(options.timeZone === undefined ? {} : { timeZone: options.timeZone }),
    }).format(epochMs);
  } catch {
    return 'Time unavailable';
  }
}

function resolveCommsStatus(
  unavailable: boolean,
  refusal: 'CHAT_HISTORY_FULL' | null,
  relayState: string | undefined,
): CommsStatus {
  if (unavailable) return 'unavailable';
  if (relayState !== undefined && relayState !== 'open') {
    if (UNAVAILABLE_RELAY_STATES.has(relayState)) return 'unavailable';
    if (DEGRADED_RELAY_STATES.has(relayState)) return 'degraded';
    return 'unavailable';
  }
  if (refusal === 'CHAT_HISTORY_FULL') return 'degraded';
  return 'healthy';
}

interface SortableChatRecord {
  readonly id: string;
  readonly direction: 'inbound' | 'outbound';
  readonly text: string;
  readonly createdAt: number;
  readonly rumorId: string;
  readonly senderRole: ParticipantRole;
  readonly deliveryState?: MessageDeliveryStatus | undefined;
  readonly retriesLeft?: number | undefined;
}

function outboundDeliveryMeta(
  state: MessageDeliveryStatus | undefined,
  retriesRaw: number | undefined,
): {
  readonly deliveryIndicator: LocalChatDeliveryIndicator;
  readonly deliveryState: MessageDeliveryStatus;
  readonly deliveryLabel: string;
  readonly canResend: boolean;
  readonly retriesLeft: number;
} {
  const retriesLeft = typeof retriesRaw === 'number' && Number.isSafeInteger(retriesRaw) && retriesRaw > 0 ? retriesRaw : 0;
  if (state === 'accepted') {
    return {
      deliveryIndicator: 'relay-accepted',
      deliveryState: 'accepted',
      deliveryLabel: 'Relay accepted (not payment proof)',
      canResend: false,
      retriesLeft: 0,
    };
  }
  if (state === 'unknown') {
    return {
      deliveryIndicator: 'delivery-unknown',
      deliveryState: 'unknown',
      deliveryLabel: 'Saved locally · relay unconfirmed',
      canResend: retriesLeft > 0,
      retriesLeft,
    };
  }
  if (state === 'rejected') {
    return {
      deliveryIndicator: 'delivery-rejected',
      deliveryState: 'rejected',
      deliveryLabel: 'Saved locally · relay rejected',
      canResend: retriesLeft > 0,
      retriesLeft,
    };
  }
  if (state === 'expired') {
    return {
      deliveryIndicator: 'delivery-expired',
      deliveryState: 'expired',
      deliveryLabel: 'Saved locally · resend window expired',
      canResend: false,
      retriesLeft: 0,
    };
  }
  if (state === 'pending') {
    return {
      deliveryIndicator: 'saved-local',
      deliveryState: 'pending',
      deliveryLabel: 'Sending to relay…',
      canResend: false,
      retriesLeft: 0,
    };
  }
  return {
    deliveryIndicator: 'saved-local',
    deliveryState: 'unknown',
    deliveryLabel: 'Saved locally · delivery unconfirmed',
    canResend: false,
    retriesLeft: 0,
  };
}

/**
 * Projects a trade's persisted chat list, availability flag, and capacity refusal into a
 * deterministically ordered, sanitized, honestly labelled transcript view.
 */
export function projectTradeChat(
  input: TradeChatInput,
  options: ChatProjectionOptions = {},
): TradeChatProjection {
  const unavailable = input.chatUnavailable === true;
  const refusal = input.chatRefusal === 'CHAT_HISTORY_FULL' ? 'CHAT_HISTORY_FULL' : null;
  const commsStatus = resolveCommsStatus(unavailable, refusal, options.relayState);

  if (unavailable) {
    return Object.freeze({
      entries: Object.freeze([]),
      unavailable: true,
      refusal,
      commsStatus,
      totalCount: 0,
      sanitizedCount: 0,
      independentEscrowRecoveryAvailable: true,
      economicAuthority: false,
    });
  }

  const rawMessages = Array.isArray(input.chat) ? input.chat : [];
  const byId = new Map<string, SortableChatRecord>();

  for (const item of rawMessages) {
    if (!item || typeof item.id !== 'string' || item.id.length === 0) continue;
    const direction: 'inbound' | 'outbound' = item.direction === 'outbound' ? 'outbound' : 'inbound';
    const createdAt =
      typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) && item.createdAt >= 0
        ? Math.trunc(item.createdAt)
        : 0;
    const candidate: SortableChatRecord = {
      id: item.id,
      direction,
      text: typeof item.text === 'string' ? item.text : '',
      createdAt,
      rumorId: item.id,
      senderRole: direction === 'outbound' ? 'maker' : 'taker',
      deliveryState: item.deliveryState,
      retriesLeft: item.retriesLeft,
    };
    const existing = byId.get(item.id);
    if (existing === undefined || compareTranscriptEntries(candidate, existing) < 0) {
      byId.set(item.id, candidate);
    }
  }

  const ordered = [...byId.values()].sort(compareTranscriptEntries);
  let sanitizedCount = 0;

  const entries: TradeChatEntryView[] = ordered.map((item, index) => {
    const sanitized = sanitizeDisplayText(item.text);
    if (sanitized.sanitized) sanitizedCount++;
    const isOutbound = item.direction === 'outbound';
    const delivery = isOutbound
      ? outboundDeliveryMeta(item.deliveryState, item.retriesLeft)
      : {
          deliveryIndicator: 'peer-received' as const,
          deliveryState: 'accepted' as const,
          deliveryLabel: 'Received from peer',
          canResend: false,
          retriesLeft: 0,
        };

    return Object.freeze({
      id: item.id,
      sequence: index + 1,
      direction: item.direction,
      senderLabel: isOutbound ? 'You' : 'Peer',
      text: sanitized.displayText,
      sanitized: sanitized.sanitized,
      controlFlags: sanitized.flags,
      createdAt: item.createdAt,
      formattedTime: formatChatTimestamp(item.createdAt, options),
      deliveryIndicator: delivery.deliveryIndicator,
      deliveryState: delivery.deliveryState,
      deliveryLabel: delivery.deliveryLabel,
      canResend: delivery.canResend,
      retriesLeft: delivery.retriesLeft,
      authoritative: false,
    });
  });

  return Object.freeze({
    entries: Object.freeze(entries),
    unavailable: false,
    refusal,
    commsStatus,
    totalCount: entries.length,
    sanitizedCount,
    independentEscrowRecoveryAvailable: true,
    economicAuthority: false,
  });
}
