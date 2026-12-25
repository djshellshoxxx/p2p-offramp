import { useState } from 'react';
import { tradeMessages as t } from '../ui/trade/trade-messages.ts';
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
  // Read with the escrow state, without a transaction hash, so both roles see a payout that the escrow still holds.
  const credit = trade.recipientCredit ?? null, recorded = credit !== null && credit !== 'unavailable' ? credit : null;
  return <section aria-label={t.receiptTitle}>
    <h4>{t.receiptTitle}</h4>
    <p>{t.receiptScope}</p>
    <form onSubmit={event => { event.preventDefault(); check(hash); }}>
      <label htmlFor={`receipt-${trade.id}`}>{action === 'release' ? t.receiptReleaseHash : t.receiptRefundHash}</label>
      <input id={`receipt-${trade.id}`} autoComplete="off" spellCheck={false} maxLength={66} value={hash}
        placeholder="0x…" onChange={event => setEntered(event.target.value.trim().toLowerCase())} />
      <button disabled={busy || !/^0x[0-9a-f]{64}$/.test(hash)}>{t.receiptCheck}</button>
    </form>
    {receipt ? <div role="status" data-testid="settlement-receipt">
      <dl className="localnet-facts">
        <dt>{action === 'release' ? t.receiptRelease : t.receiptRefund}</dt><dd><code>{receipt.hash}</code></dd>
        <dt>{t.receiptBlock}</dt><dd>{receipt.block} · <code>{receipt.blockHash}</code></dd>
        <dt>{t.receiptPrincipal}</dt><dd>{trade.amountBaseUnits} {t.receiptUnits} · {trade.assetId}</dd>
        <dt>{t.receiptRecipient}</dt><dd><code>{receipt.recipient}</code></dd>
        <dt>{t.receiptFee}</dt><dd>{receipt.feeWei} {t.receiptFeePayer} <code>{receipt.payer}</code></dd>
        <dt>{t.receiptPayout}</dt><dd>{receipt.deferred ? t.receiptDeferred : t.receiptDirect}</dd>
        <dt>{t.receiptAggregate}</dt>
        <dd>{receipt.aggregateCredit} {t.receiptUnits} {t.receiptAtBlock} {receipt.observedBlock} · <code>{receipt.observedHash}</code></dd>
      </dl>
    </div> : <p className="helper">{t.receiptUnverified}</p>}
    {credit === 'unavailable' ? <p className="notice" role="status" data-testid="recipient-credit-unavailable">
      The escrow's recorded credit for the recipient could not be read. It is unknown, not zero. Refresh to check again.
    </p> : null}
    {recorded ? <div role="status" data-testid="recipient-credit">
      <dl className="localnet-facts">
        <dt>Credit waiting in the escrow</dt>
        <dd>{recorded.amountBaseUnits} {t.receiptUnits} · {recorded.assetId} {t.receiptAtBlock} {recorded.observedBlock}</dd>
        <dt>{t.receiptRecipient}</dt><dd><code>{recorded.recipient}</code></dd>
      </dl>
      <p className="helper">This is the recipient's total across all trades in this asset, not this trade's payout. Zero does not prove that a payout arrived.</p>
    </div> : null}
    {receipt || recorded ? <p>{t.receiptCreditWarning}</p> : null}
    {receipt?.deferred || recorded && recorded.amountBaseUnits !== '0' ? <p>
      This app cannot withdraw a deferred payout. The escrow's <code>withdraw(recipient, asset)</code> is callable by anyone,
      but it pays only the recorded recipient. To claim it, use the offline canonical EVM recovery guide,{' '}
      <code>docs/recovery/CANONICAL-EVM.md</code>, and its <code>prepare-withdraw</code> command.
    </p> : null}
  </section>;
}
