import { effectiveRate, recommendedFundingDeadline, type ReviewedEvmTerms } from '../../../../../packages/domain/index.ts';
import { messageGroup } from '../locale/runtime.ts';
import { tradeMessages as t } from './trade-messages.ts';
import { describeDeadline, formatFiatMinor, formatUnits } from './trade-terms-display.ts';

const m = messageGroup('tradeSummary');

/**
 * Plain-language view of exact reviewed terms. Every figure is derived with bigint arithmetic from the canonical
 * values; the per-unit price is truncated (never overstated) and labelled as rounded when inexact.
 */
export function TradeSummary({ review, nowSeconds }: { readonly review: ReviewedEvmTerms; readonly nowSeconds: string }) {
  const { asset, agreement } = review;
  const crypto = formatUnits(review.amountBaseUnits, asset.decimals);
  const fiat = formatFiatMinor(agreement.fiatMinorUnits, agreement.fiatScale, agreement.fiatCurrency);
  const rate = effectiveRate({ amountBaseUnits: review.amountBaseUnits, decimals: asset.decimals, fiatMinorUnits: agreement.fiatMinorUnits, fiatScale: agreement.fiatScale });
  // Same deadline the status card uses: acceptance closes, or too little escrow time would remain for the buyer to pay.
  const lockBy = recommendedFundingDeadline(review.acceptBeforeSeconds, review.escrowExpirySeconds);
  const acceptBy = lockBy === null ? null : describeDeadline(lockBy, nowSeconds), releaseUntil = describeDeadline(review.escrowExpirySeconds, nowSeconds);
  return <section className="summary-card" aria-labelledby="trade-summary-title">
    <h3 id="trade-summary-title">{m.title}</h3>
    <dl className="summary-facts">
      <dt>{m.sellerLocks}</dt>
      <dd>{crypto.ok ? <strong className="amount">{crypto.value} {asset.id}</strong> : <span className="notice error">{t.invalid}</span>}</dd>
      <dt>{m.buyerSends}</dt>
      <dd>{fiat.ok ? <strong className="amount">{fiat.value}</strong> : <span className="notice error">{t.invalid}</span>}</dd>
      <dt>{m.price}</dt>
      <dd>{rate.ok ? <><span className="amount">{rate.value.perWholeUnit} {agreement.fiatCurrency}</span>
        {rate.value.exact ? null : <><br /><small className="helper">{m.priceRounded}</small></>}</> : m.priceUnavailable}</dd>
      <dt>{m.fees}</dt><dd>{m.feesText}</dd>
      <dt>{m.acceptBy}</dt><dd>{acceptBy?.ok ? acceptBy.value.text : <span className="notice error">{t.invalid}</span>}</dd>
      <dt>{m.releaseUntil}</dt><dd>{releaseUntil.ok ? releaseUntil.value.text : <span className="notice error">{t.invalid}</span>}
        <br /><small className="helper">{m.releaseUntilHelp}</small></dd>
    </dl>
  </section>;
}
