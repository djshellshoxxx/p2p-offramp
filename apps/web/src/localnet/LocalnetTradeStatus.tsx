import { useEffect, useState } from 'react';
import { TradeStatusCard } from '../ui/trade/TradeStatusCard.tsx';
import type { LocalnetSessionView, LocalnetTradeView } from './protocol.ts';
import { localnetTradeStatus } from './trade-status.ts';

/** Re-render cadence for the freshness re-check; the controller's action gates are unaffected. */
export const STATUS_TICK_MS = 5000;

/**
 * Display-only status card for one localnet trade. Freshness is evaluated against the clock at render time, so a
 * snapshot that outlives the controller's 60 s observation window reads as stale even when no new snapshot arrives.
 */
export function LocalnetTradeStatus({ trade, sessions, now = Date.now }: {
  readonly trade: LocalnetTradeView; readonly sessions: readonly LocalnetSessionView[]; readonly now?: (() => number) | undefined;
}) {
  const [, setTick] = useState(0);
  useEffect(() => { const timer = setInterval(() => setTick(tick => tick + 1), STATUS_TICK_MS); return () => clearInterval(timer); }, []);
  return <TradeStatusCard view={localnetTradeStatus(trade, sessions, now())} headingId={`trade-status-${trade.id}`} headingLevel={4}
    contextLabelId={`trade-title-${trade.id}`} contextLabel={trade.id.slice(0, 8)}
    escrowExpirySeconds={trade.escrowExpirySeconds} chainTimeSeconds={trade.chainTimeSeconds} />;
}
