/** Maps a localnet snapshot trade to the portable display-only status input. Never grants or gates an action. */
import { deriveTradeStatus, settlementEvidenceFromDeferredPayout, type NegotiationState, type PeerAcceptance, type PendingAction, type SettlementEvidenceInput, type TradeStatusInput, type TradeStatusView } from '../../../../packages/domain/index.ts';
import type { LocalnetSessionView, LocalnetTradeView } from './protocol.ts';
import { paymentRemainingMs } from './payment.ts';
import { reconcileLocalnetSettlement } from './SettlementReceipt.tsx';

const NEGOTIATION: ReadonlySet<string> = new Set(['taken', 'offered', 'accepted', 'rejected', 'cancelled']);
const ACTIONS: ReadonlySet<string> = new Set(['approve', 'fund', 'release', 'refund']);
// Mirrors the controller's terminal intent states; anything else is still unresolved and blocks settled labels.
const RESOLVED_INTENT: ReadonlySet<string> = new Set(['finalized', 'failed', 'expired', 'replaced']);
/** Same window as the controller's action gates (controller.ts `fresh`). */
export const LOCALNET_FRESHNESS_MS = 60_000;

function acceptance(value: string): PeerAcceptance {
  if (value === 'both-verified') return 'verified';
  if (value === 'invalid') return 'invalid';
  // withdrawn accompanies a rejected or cancelled session; expired is judged on chain time by the domain.
  if (value === 'none' || value === 'seller-verified' || value === 'expired' || value === 'withdrawn') return 'absent';
  return 'unknown'; // recheck-required and any unrecognised value: never treated as verified.
}

/**
 * Facts about this trade's payout, from its verified settlement receipt. Without that receipt nothing is known: neither
 * `recipientCredit` nor a withdrawal receipt is read alone, because both cover every trade of the recipient and asset.
 */
function settlementEvidence(trade: LocalnetTradeView): SettlementEvidenceInput | null {
  const receipt = trade.settlement ?? null, state = trade.chainState;
  if (receipt === null || (state === 'released' || state === 'refunded') && receipt.state !== state) return null;
  const withdrawalReceipt = trade.withdrawalReceipt ?? null;
  // The controller verified the withdrawal for this trade's own recipient and asset. A known token must still agree.
  const reconciled = reconcileLocalnetSettlement(trade, receipt, { assetAddress: trade.approval?.token ?? withdrawalReceipt?.asset, withdrawalReceipt });
  return reconciled === null ? null : settlementEvidenceFromDeferredPayout(reconciled.status);
}

/**
 * `nowMs` is the display clock. The snapshot's `chainFresh` was computed when it was emitted and is not re-emitted when
 * the window lapses, so freshness is re-checked here against the observation time.
 */
export function localnetStatusInput(trade: LocalnetTradeView, sessions: readonly LocalnetSessionView[], nowMs: number): TradeStatusInput {
  const session = trade.sessionId === null ? undefined : sessions.find(candidate => candidate.id === trade.sessionId);
  const peerAcceptance = acceptance(trade.peerAcceptance);
  // Withdrawn acceptance means the terms were tombstoned: they can never be accepted or funded, whatever the session says.
  // A restored trade has no live session: while its recheck is pending or blocked it is accepted-but-unknown (status
  // unknown, refresh); with no bilateral proof ('unavailable') only a new negotiation can continue.
  const restoredPending = trade.restored && trade.sessionId === null && (trade.resumption === 'required' || trade.resumption === 'blocked');
  const negotiation: NegotiationState = trade.peerAcceptance === 'withdrawn' ? 'cancelled'
    : session && NEGOTIATION.has(session.state) ? session.state as NegotiationState
    : peerAcceptance === 'verified' || restoredPending ? 'accepted' : 'none';
  const observed = trade.chainObservedAtMs;
  const fresh = trade.chainFresh && observed !== null && Number.isFinite(nowMs) && nowMs >= observed && nowMs - observed < LOCALNET_FRESHNESS_MS;
  const pendingActions: PendingAction[] = trade.intents.filter(intent => !RESOLVED_INTENT.has(intent.state) || intent.unsettled === true)
    .map(intent => ACTIONS.has(intent.action) ? intent.action as PendingAction : 'other');
  return {
    role: trade.role, negotiation, peerAcceptance,
    // Localnet reads escrow state at the finalized block tag; freshness is the controller's 60 s observation window.
    chain: trade.chainState === null ? null : { state: trade.chainState, finality: 'finalized', freshness: fresh ? 'fresh' : 'stale' },
    pendingActions: pendingActions.slice(0, 64), chainTimeSeconds: trade.chainTimeSeconds,
    // The exchange checks its funding margin against this clock; advice uses the later of it and chain time.
    deviceTimeSeconds: Number.isSafeInteger(Math.floor(nowMs)) && nowMs >= 0 ? String(Math.floor(nowMs / 1000)) : null,
    acceptBeforeSeconds: trade.acceptBeforeSeconds, escrowExpirySeconds: trade.escrowExpirySeconds,
    settlement: settlementEvidence(trade),
  };
}

export function localnetTradeStatus(trade: LocalnetTradeView, sessions: readonly LocalnetSessionView[], nowMs: number, monotonicMs?: number): TradeStatusView {
  const view = deriveTradeStatus(localnetStatusInput(trade, sessions, nowMs));
  // The ordinary 60-second chain display alone never admits payment details.
  if (view.paymentGuidance === 'follow-agreed-instructions' && (trade.manualRiskAcknowledged !== true || !trade.canCheckPayment ||
      !trade.payment || trade.payment.termsHash !== trade.id || !paymentRemainingMs(trade.payment, nowMs, monotonicMs))) {
    return Object.freeze({ ...view, nextAction: 'refresh', paymentGuidance: 'do-not-pay', progress: null });
  }
  return view;
}
