/** Maps a localnet snapshot trade to the portable display-only status input. Never grants or gates an action. */
import { deriveTradeStatus, type NegotiationState, type PeerAcceptance, type PendingAction, type TradeStatusInput, type TradeStatusView } from '../../../../packages/domain/index.ts';
import type { LocalnetSessionView, LocalnetTradeView } from './protocol.ts';

const NEGOTIATION: ReadonlySet<string> = new Set(['taken', 'offered', 'accepted', 'rejected', 'cancelled']);
const ACTIONS: ReadonlySet<string> = new Set(['approve', 'fund', 'release', 'refund']);
// Mirrors the controller's terminal intent states; anything else is still unresolved and blocks settled labels.
const RESOLVED_INTENT: ReadonlySet<string> = new Set(['finalized', 'failed', 'expired', 'replaced']);

function acceptance(value: string): PeerAcceptance {
  if (value === 'both-verified') return 'verified';
  if (value === 'invalid' || value === 'withdrawn') return 'invalid';
  if (value === 'none' || value === 'seller-verified' || value === 'expired') return 'absent';
  return 'unknown'; // recheck-required and any unrecognised value: never treated as verified.
}

export function localnetStatusInput(trade: LocalnetTradeView, sessions: readonly LocalnetSessionView[]): TradeStatusInput {
  const session = trade.sessionId === null ? undefined : sessions.find(candidate => candidate.id === trade.sessionId);
  const peerAcceptance = acceptance(trade.peerAcceptance);
  // A restored trade has no live session; only a verified bilateral acceptance stands in for "accepted".
  const negotiation: NegotiationState = session && NEGOTIATION.has(session.state) ? session.state as NegotiationState
    : peerAcceptance === 'verified' ? 'accepted' : 'none';
  const pendingActions: PendingAction[] = trade.intents.filter(intent => !RESOLVED_INTENT.has(intent.state))
    .map(intent => ACTIONS.has(intent.action) ? intent.action as PendingAction : 'other');
  return {
    role: trade.role, negotiation, peerAcceptance,
    // Localnet reads escrow state at the finalized block tag; freshness is the controller's 60 s observation window.
    chain: trade.chainState === null ? null : { state: trade.chainState, finality: 'finalized', freshness: trade.chainFresh ? 'fresh' : 'stale' },
    pendingActions: pendingActions.slice(0, 64), chainTimeSeconds: trade.chainTimeSeconds,
    acceptBeforeSeconds: trade.acceptBeforeSeconds, escrowExpirySeconds: trade.escrowExpirySeconds,
  };
}

export const localnetTradeStatus = (trade: LocalnetTradeView, sessions: readonly LocalnetSessionView[]): TradeStatusView =>
  deriveTradeStatus(localnetStatusInput(trade, sessions));
