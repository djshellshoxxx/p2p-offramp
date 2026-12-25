import { createContext, useContext } from 'react';
import { reviewPlainReading, tradeFactRows, type AssetDecimals, type FactRow } from './display.ts';
import type { LocalnetReview, LocalnetTradeView } from './protocol.ts';

/** Asset decimals from the verified registry, supplied once by the screen so trade cards need no extra prop. */
export const LocalnetAssetsContext = createContext<readonly AssetDecimals[] | null>(null);

function Rows({ rows }: { rows: readonly FactRow[] }) {
  return <dl className="localnet-facts">{rows.map(row => <div key={row.label}><dt>{row.label}</dt>
    {row.lines.length === 1 ? <dd>{row.lines[0]}</dd> : <dd><ul>{row.lines.map((line, index) => <li key={index}>{line}</li>)}</ul></dd>}
  </div>)}</dl>;
}

/**
 * Display-only plain reading of one trade: exact decimal amounts, local deadlines against chain time, and plain words for
 * the protocol tokens. It sits beside the raw rows, which stay visible, and a value that cannot be read is shown raw.
 */
export function LocalnetTradeFacts({ trade }: { readonly trade: LocalnetTradeView }) {
  const rows = tradeFactRows(trade, useContext(LocalnetAssetsContext));
  return <section aria-label="Plain reading of this trade" data-testid="trade-plain-reading">
    <h4>Plain reading</h4>
    <Rows rows={rows} />
    <p className="helper">Amounts are exact. Times use this device's time zone. Time left is measured against the last chain time read, not this device's clock.</p>
  </section>;
}

/** The same reading for an open wallet review, derived from its fields by label. It never replaces a field. */
export function LocalnetReviewReading({ fields, assets }: { readonly fields: LocalnetReview['fields']; readonly assets: readonly AssetDecimals[] | null }) {
  const rows = reviewPlainReading(fields, assets);
  return rows.length === 0 ? null : <section aria-label="Plain reading of these terms" data-testid="review-plain-reading">
    <h3>Plain reading</h3>
    <Rows rows={rows} />
    <p className="helper">The fields above are what the wallet is asked to approve. This reading only restates them and uses this device's time zone.</p>
  </section>;
}
