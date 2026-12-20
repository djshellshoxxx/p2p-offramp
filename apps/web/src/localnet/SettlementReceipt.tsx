import { useState } from 'react';
import type { LocalnetTradeView } from './protocol.ts';

export function SettlementReceipt({ trade, busy, check }: {
  trade: LocalnetTradeView; busy: boolean; check: (hash: string) => void;
}) {
  const [entered, setEntered] = useState<string | null>(null);
  if (trade.chainState !== 'released' && trade.chainState !== 'refunded') return null;
  const action = trade.chainState === 'released' ? 'release' : 'refund';
  const known = trade.intents.find(intent => intent.action === action && intent.state === 'finalized' && intent.hash);
  const hash = entered ?? known?.hash ?? '';
  const receipt = trade.settlement?.hash === hash ? trade.settlement : null;
  return <section aria-label="Settlement receipt">
    <h4>Settlement receipt</h4>
    <p>Escrow finality alone does not prove delivery or irreversible bank payment. Check the {action} transaction against this trade.</p>
    <form onSubmit={event => { event.preventDefault(); check(hash); }}>
      <label htmlFor={`receipt-${trade.id}`}>{action === 'release' ? 'Release' : 'Refund'} transaction hash</label>
      <input id={`receipt-${trade.id}`} autoComplete="off" spellCheck={false} maxLength={66} value={hash}
        placeholder="0x…" onChange={event => setEntered(event.target.value.trim().toLowerCase())} />
      <button disabled={busy || !/^0x[0-9a-f]{64}$/.test(hash)}>Check finalized receipt</button>
    </form>
    {receipt ? <div role="status" data-testid="settlement-receipt">
      <dl className="localnet-facts">
        <dt>Finalized {action}</dt><dd><code>{receipt.hash}</code></dd>
        <dt>Inclusion block</dt><dd>{receipt.block} · <code>{receipt.blockHash}</code></dd>
        <dt>Principal</dt><dd>{trade.amountBaseUnits} base units · {trade.assetId}</dd>
        <dt>Recipient</dt><dd><code>{receipt.recipient}</code></dd>
        <dt>Execution gas fee</dt><dd>{receipt.feeWei} wei paid by <code>{receipt.payer}</code></dd>
        <dt>Original payout</dt><dd>{receipt.deferred ? 'Deferred credit recorded. Check withdrawal history.' : 'No deferred credit reported in this receipt.'}</dd>
        <dt>Recipient credit across all trades in this asset</dt><dd>{receipt.aggregateCredit} base units at finalized block {receipt.observedBlock} · <code>{receipt.observedHash}</code></dd>
      </dl>
      <p>This shared balance cannot tell you whether this specific payout has been withdrawn. Check the recipient wallet independently.</p>
    </div> : <p className="helper">Payout and fee details unverified. Use the transaction hash from your wallet or ask the other party for it.</p>}
  </section>;
}
