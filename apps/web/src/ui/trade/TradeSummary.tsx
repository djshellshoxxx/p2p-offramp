import { effectiveRate, recommendedFundingDeadline, type ReviewedEvmTerms } from '../../../../../packages/domain/index.ts';
import { messageGroup } from '../locale/runtime.ts';
import { tradeMessages as t } from './trade-messages.ts';
import { describeDeadline, formatFiatMinor, formatUnits } from './trade-terms-display.ts';

const objectCreate = Object.create;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const m = messageGroup('tradeSummary');

function readOwnData(target: unknown, key: string): unknown {
  if (!target || typeof target !== 'object') return undefined;
  try {
    const desc = objectGetOwnPropertyDescriptor(target, key);
    return desc && objectHasOwn(desc, 'value') ? desc.value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Plain-language view of exact reviewed terms. Every figure is derived with bigint arithmetic from the canonical
 * values; the per-unit price is truncated (never overstated) and labelled as rounded when inexact.
 */
export function TradeSummary({ review, nowSeconds }: { readonly review: ReviewedEvmTerms; readonly nowSeconds: string }) {
  const asset = readOwnData(review, 'asset');
  const agreement = readOwnData(review, 'agreement');
  const amountBaseUnits = readOwnData(review, 'amountBaseUnits');
  const acceptBeforeSeconds = readOwnData(review, 'acceptBeforeSeconds');
  const escrowExpirySeconds = readOwnData(review, 'escrowExpirySeconds');
  const assetId = readOwnData(asset, 'id');
  const decimals = readOwnData(asset, 'decimals');
  const fiatMinorUnits = readOwnData(agreement, 'fiatMinorUnits');
  const fiatScale = readOwnData(agreement, 'fiatScale');
  const fiatCurrency = readOwnData(agreement, 'fiatCurrency');

  const safeAmountBaseUnits = typeof amountBaseUnits === 'string' ? amountBaseUnits : '';
  const safeDecimals = typeof decimals === 'number' ? decimals : -1;
  const safeFiatMinorUnits = typeof fiatMinorUnits === 'string' ? fiatMinorUnits : '';
  const safeFiatScale = typeof fiatScale === 'number' ? fiatScale : -1;
  const safeFiatCurrency = typeof fiatCurrency === 'string' ? fiatCurrency : '';
  const safeAcceptBefore = typeof acceptBeforeSeconds === 'string' ? acceptBeforeSeconds : '';
  const safeEscrowExpiry = typeof escrowExpirySeconds === 'string' ? escrowExpirySeconds : '';
  const safeNowSeconds = typeof nowSeconds === 'string' ? nowSeconds : '';

  const crypto = formatUnits(safeAmountBaseUnits, safeDecimals);
  const fiat = formatFiatMinor(safeFiatMinorUnits, safeFiatScale, safeFiatCurrency);
  const rateInput = objectCreate(null) as {
    amountBaseUnits: string;
    decimals: number;
    fiatMinorUnits: string;
    fiatScale: number;
  };
  rateInput.amountBaseUnits = safeAmountBaseUnits;
  rateInput.decimals = safeDecimals;
  rateInput.fiatMinorUnits = safeFiatMinorUnits;
  rateInput.fiatScale = safeFiatScale;
  const rate = effectiveRate(rateInput);
  // Same deadline the status card uses: acceptance closes, or too little escrow time would remain for the buyer to pay.
  const lockBy = recommendedFundingDeadline(safeAcceptBefore, safeEscrowExpiry);
  const acceptBy = lockBy === null ? null : describeDeadline(lockBy, safeNowSeconds);
  const releaseUntil = describeDeadline(safeEscrowExpiry, safeNowSeconds);
  const validAssetId = typeof assetId === 'string' && assetId.length > 0;
  return <section className="summary-card" aria-labelledby="trade-summary-title">
    <h3 id="trade-summary-title">{m.title}</h3>
    <dl className="summary-facts">
      <dt>{m.sellerLocks}</dt>
      <dd>{crypto.ok && validAssetId ? <strong className="amount">{crypto.value} {assetId}</strong> : <span className="notice error">{t.invalid}</span>}</dd>
      <dt>{m.buyerSends}</dt>
      <dd>{fiat.ok ? <strong className="amount">{fiat.value}</strong> : <span className="notice error">{t.invalid}</span>}</dd>
      <dt>{m.price}</dt>
      <dd>{rate.ok && fiat.ok ? <><span className="amount">{rate.value.perWholeUnit} {safeFiatCurrency}</span>
        {rate.value.exact ? null : <><br /><small className="helper">{m.priceRounded}</small></>}</> : m.priceUnavailable}</dd>
      <dt>{m.fees}</dt><dd>{m.feesText}</dd>
      <dt>{m.acceptBy}</dt><dd>{acceptBy?.ok ? acceptBy.value.text : <span className="notice error">{t.invalid}</span>}</dd>
      <dt>{m.releaseUntil}</dt><dd>{releaseUntil.ok ? releaseUntil.value.text : <span className="notice error">{t.invalid}</span>}
        <br /><small className="helper">{m.releaseUntilHelp}</small></dd>
    </dl>
  </section>;
}
