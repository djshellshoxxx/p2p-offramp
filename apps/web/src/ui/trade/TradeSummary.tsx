import { effectiveRate, recommendedFundingDeadline, type ReviewedEvmTerms } from '../../../../../packages/domain/index.ts';
import { messageGroup } from '../locale/runtime.ts';
import { tradeMessages as t } from './trade-messages.ts';
import { describeDeadline, formatFiatMinor, formatUnits } from './trade-terms-display.ts';

const objectCreate = Object.create;
const m = messageGroup('tradeSummary');

/**
 * Plain-language view of exact reviewed terms. Every figure is derived with bigint arithmetic from the canonical
 * values; the per-unit price is truncated (never overstated) and labelled as rounded when inexact.
 */
export function TradeSummary({ review, nowSeconds }: { readonly review: ReviewedEvmTerms; readonly nowSeconds: string }) {
  const asset = review.asset;
  const agreement = review.agreement;
  const amountBaseUnits = review.amountBaseUnits;
  const acceptBeforeSeconds = review.acceptBeforeSeconds;
  const escrowExpirySeconds = review.escrowExpirySeconds;
  const decimals = asset.decimals;
  const fiatMinorUnits = agreement.fiatMinorUnits;
  const fiatScale = agreement.fiatScale;
  const fiatCurrency = agreement.fiatCurrency;

  const crypto = formatUnits(amountBaseUnits, decimals);
  const fiat = formatFiatMinor(fiatMinorUnits, fiatScale, fiatCurrency);
  const rateInput = objectCreate(null) as {
    amountBaseUnits: string;
    decimals: number;
    fiatMinorUnits: string;
    fiatScale: number;
  };
  rateInput.amountBaseUnits = amountBaseUnits;
  rateInput.decimals = decimals;
  rateInput.fiatMinorUnits = fiatMinorUnits;
  rateInput.fiatScale = fiatScale;
  const rate = effectiveRate(rateInput);
  // Same deadline the status card uses: acceptance closes, or too little escrow time would remain for the buyer to pay.
  const lockBy = recommendedFundingDeadline(acceptBeforeSeconds, escrowExpirySeconds);
  const acceptBy = lockBy === null ? null : describeDeadline(lockBy, nowSeconds), releaseUntil = describeDeadline(escrowExpirySeconds, nowSeconds);
  return <section className="summary-card" aria-labelledby="trade-summary-title">
    <h3 id="trade-summary-title">{m.title}</h3>
    <dl className="summary-facts">
      <dt>{m.sellerLocks}</dt>
      <dd>{crypto.ok ? <strong className="amount">{crypto.value} {asset.id}</strong> : <span className="notice error">{t.invalid}</span>}</dd>
      <dt>{m.buyerSends}</dt>
      <dd>{fiat.ok ? <strong className="amount">{fiat.value}</strong> : <span className="notice error">{t.invalid}</span>}</dd>
      <dt>{m.price}</dt>
      <dd>{rate.ok ? <><span className="amount">{rate.value.perWholeUnit} {fiatCurrency}</span>
        {rate.value.exact ? null : <><br /><small className="helper">{m.priceRounded}</small></>}</> : m.priceUnavailable}</dd>
      <dt>{m.fees}</dt><dd>{m.feesText}</dd>
      <dt>{m.acceptBy}</dt><dd>{acceptBy?.ok ? acceptBy.value.text : <span className="notice error">{t.invalid}</span>}</dd>
      <dt>{m.releaseUntil}</dt><dd>{releaseUntil.ok ? releaseUntil.value.text : <span className="notice error">{t.invalid}</span>}
        <br /><small className="helper">{m.releaseUntilHelp}</small></dd>
    </dl>
  </section>;
}
