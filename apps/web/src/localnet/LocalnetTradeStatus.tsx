import { useEffect, useState, type ReactNode } from 'react';
import { TradeStatusCard } from '../ui/trade/TradeStatusCard.tsx';
import { tradeMessages as t } from '../ui/trade/trade-messages.ts';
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
  const view = localnetTradeStatus(trade, sessions, now());
  const card = <TradeStatusCard view={view} headingId={`trade-status-${trade.id}`} headingLevel={4}
    simulatedPayment={view.paymentGuidance === 'follow-agreed-instructions' && trade.payment ? <>
      <p className="warning"><strong>{t.simulatedPayment}</strong></p>
      <p role="status">{t.paymentChecked}</p>
      {trade.payment.mixedScript && <p className="notice error" role="alert">{t.mixedScript}</p>}
      <pre className="localnet-preserve" data-testid="payment-instructions">{trade.payment.instructions}</pre>
    </> : null}
    contextLabelId={`trade-title-${trade.id}`} contextLabel={trade.id.slice(0, 8)}
    escrowExpirySeconds={trade.escrowExpirySeconds} chainTimeSeconds={trade.chainTimeSeconds} />;
  return renderReceipt && (view.status === 'completed' || view.status === 'refunded') ? <>{card}{renderReceipt()}</> : card;
}
