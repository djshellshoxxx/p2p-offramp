/** Local/test-only G20 text/history composition. This facade grants no network or wallet authority. */
export { encodeMessage, decodeMessage, MESSAGE_FORMAT, MAX_TEXT_BYTES, MAX_MESSAGE_BYTES } from './src/envelope.ts';
export type { TextMessageV1, MessageExpectation } from './src/envelope.ts';
export { createDurableTradeChat, HISTORY_FORMAT, DEFAULT_HISTORY_MESSAGES, MAX_HISTORY_MESSAGES, MAX_HISTORY_BYTES } from './src/durable-chat.ts';
export type { DurableTradeChat, DurableTradeChatOptions, HistoryMessage, HistoryReceipt, HistoryView } from './src/durable-chat.ts';
export {
  buildOrderedTranscript, sanitizeDisplayText, compareTranscriptEntries,
  DEFAULT_TRANSCRIPT_MAX_MESSAGES, MAX_TRANSCRIPT_MAX_MESSAGES,
  DEFAULT_TRANSCRIPT_MAX_BYTES, MAX_TRANSCRIPT_MAX_BYTES,
  DEFAULT_TRANSCRIPT_MAX_AGE_SECONDS, DEFAULT_TRANSCRIPT_MAX_FUTURE_SKEW_SECONDS,
  MAX_TRANSCRIPT_CANDIDATES,
} from './src/transcript.ts';
export type {
  ParticipantRole, TruncationPolicy, DisplayControlFlag, TranscriptRejectionReason,
  TranscriptParticipants, TranscriptConfig, TranscriptCandidate, SanitizedDisplayText,
  TranscriptEntryDisplay, TranscriptEntryIntegrity, TranscriptClaimBoundary,
  TranscriptEntry, TranscriptRejection, TranscriptTruncation, OrderedTranscript,
} from './src/transcript.ts';
export {
  createDeliveryStateTracker,
  DEFAULT_MAX_DELIVERY_ATTEMPTS, MAX_DELIVERY_ATTEMPTS,
  DEFAULT_MIN_RETRY_INTERVAL_MS, MAX_MIN_RETRY_INTERVAL_MS,
  DEFAULT_MAX_TRACKED_MESSAGES, MAX_TRACKED_MESSAGES,
  DEFAULT_MAX_RELAYS_PER_MESSAGE, MAX_RELAYS_PER_MESSAGE,
} from './src/delivery-state.ts';
export type {
  RelayDeliveryStatus, MessageDeliveryStatus, UnknownOutcomeReason, RelayRejectionCategory,
  ResendBlockReason, CommsStatus, DeliveryPolicyOptions, RegisterDeliveryInput,
  RelayOutcomeInput, BatchRelayOutcomeItem, BeginUserResendInput, RelayDeliverySnapshot,
  ResendEligibility, ResendAuthorization, MessageDeliverySnapshot, CommsHealthSummary,
  DeliveryStateTracker,
} from './src/delivery-state.ts';
