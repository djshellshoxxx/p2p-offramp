import { useEffect, useState, type ReactNode } from 'react';
import { StatusBadge } from '../ui/design/StatusBadge.tsx';
import { TradeStatusCard } from '../ui/trade/TradeStatusCard.tsx';
import { tradeMessages as t } from '../ui/trade/trade-messages.ts';
import { classifyLocalnetFundState, type FundStateView } from './fund-state.ts';
import type { LocalnetSessionView, LocalnetTradeView } from './protocol.ts';
import { localnetTradeStatus } from './trade-status.ts';

/** Re-render cadence for the freshness re-check; the controller's action gates are unaffected. */
export const STATUS_TICK_MS = 5000;

/**
 * Display-only status card for one localnet trade. Freshness is evaluated against the clock at render time, so a
 * snapshot that outlives the controller's 60 s observation window reads as stale even when no new snapshot arrives.
 */
export function LocalnetTradeStatus({ trade, sessions, renderReceipt, now = Date.now }: {
  readonly renderReceipt?: () => ReactNode;
  readonly trade: LocalnetTradeView; readonly sessions: readonly LocalnetSessionView[]; readonly now?: (() => number) | undefined;
}) {
  const [, setTick] = useState(0);
  useEffect(() => { const timer = setInterval(() => setTick(tick => tick + 1), STATUS_TICK_MS); return () => clearInterval(timer); }, []);
  const currentNow = now();
  const view = localnetTradeStatus(trade, sessions, currentNow);
  // Guarded so stripped-VM wiring tests that evaluate only the component body without imports remain isolated.
  const fundState: FundStateView | null = typeof classifyLocalnetFundState === 'function'
    ? classifyLocalnetFundState(trade, sessions, currentNow) : null;
  const fundStatus = fundState ? <div className="localnet-fund-status" data-testid="fund-status"
    data-fund-state={fundState.state} data-fund-tone={fundState.tone}
    data-fund-terminal={String(fundState.terminal)}
    data-fund-deferred={String(fundState.deferredPayoutPending)}
    data-fund-expired-refund-eligible={String(fundState.expiredRefundEligible)}>
    <span className="helper">Fund status: </span>
    {typeof StatusBadge === 'function'
      ? <StatusBadge tone={fundState.tone} label={fundState.label} />
      : <span className={`status-badge tone-${fundState.tone}`}>{fundState.label}</span>}
    <p className="helper" data-testid="fund-status-summary">{fundState.summary} {fundState.nextStep}</p>
  </div> : null;
  const card = <TradeStatusCard view={view} headingId={`trade-status-${trade.id}`} headingLevel={4}
    simulatedPayment={view.paymentGuidance === 'follow-agreed-instructions' && trade.payment ? <>
      <p className="warning"><strong>{t.simulatedPayment}</strong></p>
      <p role="status">{t.paymentChecked}</p>
      {trade.payment.mixedScript && <p className="notice error" role="alert">{t.mixedScript}</p>}
      <pre className="localnet-preserve" data-testid="payment-instructions">{trade.payment.instructions}</pre>
    </> : null}
    contextLabelId={`trade-title-${trade.id}`} contextLabel={trade.id.slice(0, 8)}
    escrowExpirySeconds={trade.escrowExpirySeconds} chainTimeSeconds={trade.chainTimeSeconds} />;
  const receipt = renderReceipt && (view.status === 'completed' || view.status === 'refunded') ? renderReceipt() : null;
  if (!fundStatus && !receipt) return card;
  return <div className="localnet-status-stack">{fundStatus}{card}{receipt}</div>;
}

