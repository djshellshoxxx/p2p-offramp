import type { ReviewedEvmTerms } from '../../../../../packages/domain/index.ts';
import { checkDisplayText } from './display-text.ts';
import { tradeMessages as t } from './trade-messages.ts';
import { describeDeadline, formatFiatMinor, formatUnits, fullAddress, type DisplayResult } from './trade-terms-display.ts';
import { TradeSummary } from './TradeSummary.tsx';
import { messageGroup } from '../locale/runtime.ts';

const summaryMessages = messageGroup('tradeSummary');

export type TermsSource = 'file' | 'synthetic-sample' | 'saved-review' | 'local-draft';
export interface TradeTermsReviewProps {
  /** Output of the domain terms review. Display only: no callbacks, wallet, network or state. */
  readonly review: ReviewedEvmTerms;
  /** Device clock in unix seconds, display only. */
  readonly nowSeconds: string;
  readonly source: TermsSource;
}

/**
 * Display-only English copy for progressive disclosure and fiat payment safety checks.
 * Kept local here so locale/ files remain untouched in this change; promote to locale/en.ts in a catalog batch.
 */
export const REVIEW_SAFETY_COPY = Object.freeze({
  technicalSummary: 'Technical details (network, contract and transaction IDs)',
  technicalNote: 'Exact protocol identifiers and hashes are kept here in full for verification. Nothing is hidden or shortened.',
  paymentSafetyTitle: 'Fiat payment safety checks',
  paymentSafetyIntro: 'Bank and card payments have no guaranteed finality: a transfer that appears in an account can still be reversed or charged back later, and this app cannot verify or reverse fiat payments.',
  paymentSafetyChecks: Object.freeze([
    'Check Confirmation of Payee: make sure the recipient name shown by your bank matches the agreed payment instructions before sending money.',
    'Do not trust screenshots, emails, or fake payment receipts. Sellers should release only after checking their own bank or payment account directly.',
    'Watch for chargebacks and third-party payments. Use only the agreed payment method and account details.',
    'Ignore pressure to release early or pay to a different account outside these agreed terms.',
  ]),
});

function Text({ result }: { readonly result: DisplayResult<string> }) {
  return result.ok ? <>{result.value}</> : <span className="notice error">{t.invalid}</span>;
}
function Address({ value }: { readonly value: string }) {
  const result = fullAddress(value);
  if (!result.ok) return <span className="notice error">{t.invalid}</span>;
  return <>
    <code className="exact"><bdi dir="ltr">{result.value.full}</bdi></code>
    <br /><small className="helper">{t.groupedLabel}: <code><bdi dir="ltr">{result.value.grouped}</bdi></code></small>
  </>;
}
function Deadline({ target, now }: { readonly target: string; readonly now: string }) {
  const result = describeDeadline(target, now);
  if (!result.ok) return <span className="notice error">{t.invalid}</span>;
  return <>{result.value.text} <small className="helper">({t.unixSeconds}: <code><bdi dir="ltr">{target}</bdi></code>)</small></>;
}
function Amount({ review }: { readonly review: ReviewedEvmTerms }) {
  const result = formatUnits(review.amountBaseUnits, review.asset.decimals);
  if (!result.ok) return <span className="notice error">{t.invalid}</span>;
  return <><strong>{result.value} {review.asset.id}</strong>
    <br /><small className="helper">{t.baseUnits(review.amountBaseUnits, review.asset.decimals)}</small></>;
}
function Instructions({ text }: { readonly text: string }) {
  if (text === '') return <>{t.instructionsEmpty}</>;
  const checked = checkDisplayText(text);
  if (!checked.ok) return <span className="notice error" role="alert">{t.instructionsHidden}</span>;
  return <>{checked.mixedScript ? <span className="notice error" role="alert">{t.mixedScript}</span> : null}
    <pre className="instructions">{checked.text}</pre></>;
}

/** G16 allows any UTF-8 version text; screen it like instructions and isolate it so it cannot reorder nearby warnings. */
function CapabilityVersion({ version }: { readonly version: string }) {
  const checked = checkDisplayText(version);
  return checked.ok && !checked.text.includes('\n') ? <>{t.versionPrefix}<bdi>{checked.text}</bdi></> : <span className="notice error">{t.versionHidden}</span>;
}

/** True when the device clock is at or past the acceptance deadline (display only, never chain authority). */
export function acceptanceExpired(review: ReviewedEvmTerms, nowSeconds: string): boolean {
  const deadline = describeDeadline(review.acceptBeforeSeconds, nowSeconds);
  return !deadline.ok || deadline.value.state.kind === 'expired';
}

export function TradeTermsReview({ review, nowSeconds, source }: TradeTermsReviewProps) {
  const { asset, agreement } = review;
  const expired = acceptanceExpired(review, nowSeconds);
  return <section className="panel" aria-labelledby="trade-terms-title">
    <p className="warning" role="status">{t.banner}</p>
    <h2 id="trade-terms-title">{t.title}</h2>
    <p className="helper">{t.intro}</p>
    <p className={source === 'synthetic-sample' ? 'warning' : 'helper'}>{source === 'synthetic-sample' ? t.sourceSynthetic : source === 'saved-review' ? t.sourceSaved : source === 'local-draft' ? t.sourceDraft : t.sourceFile}</p>
    <TradeSummary review={review} nowSeconds={nowSeconds} />
    <h3>{summaryMessages.exactTitle}</h3>
    <p className="helper">{t.addressHelp}</p>
    <dl className="terms">
      <dt>{t.amount}</dt><dd><Amount review={review} /></dd>
      <dt>{t.asset}</dt><dd>{asset.id} ({asset.kind === 'native' ? t.assetNative : t.assetToken})</dd>
      {asset.address !== null ? <><dt>{t.tokenAddress}</dt><dd><Address value={asset.address} /></dd></> : null}
      <dt>{t.fiat}</dt><dd><Text result={formatFiatMinor(agreement.fiatMinorUnits, agreement.fiatScale, agreement.fiatCurrency)} /></dd>
      <dt>{t.seller}</dt><dd><Address value={review.seller} /></dd>
      <dt>{t.buyer}</dt><dd><Address value={review.buyer} /></dd>
      <dt>{t.acceptBefore}</dt><dd><Deadline target={review.acceptBeforeSeconds} now={nowSeconds} /></dd>
      <dt>{t.escrowExpiry}</dt><dd><Deadline target={review.escrowExpirySeconds} now={nowSeconds} /></dd>
      <dt>{t.instructions}</dt><dd><Instructions text={agreement.paymentInstructions} /></dd>
      <dt>{t.capabilities}</dt><dd>{agreement.capabilities.length === 0 ? t.capabilitiesNone : <ul>
        {agreement.capabilities.map(capability => <li key={capability.id}><code><bdi dir="ltr">{capability.id}</bdi></code> <CapabilityVersion version={capability.version} />
          {review.unsupportedCapabilities.includes(capability.id) ? <> <span className="notice error">{t.capabilityUnsupported}</span></> : null}</li>)}
      </ul>}</dd>
    </dl>
    <p className="helper">{t.clockNote}</p>
    <details className="disclosure">
      <summary id="technical-details-summary">{REVIEW_SAFETY_COPY.technicalSummary}</summary>
      <p className="helper">{REVIEW_SAFETY_COPY.technicalNote}</p>
      <dl className="terms">
        <dt>{t.network}</dt><dd>{review.network.id}</dd>
        <dt>{t.chainId}</dt><dd>{review.network.chainId}</dd>
        <dt>{t.environment}</dt><dd>{review.network.environment}</dd>
        <dt>{t.deployment}</dt><dd>{review.deployment.id}</dd>
        <dt>{t.contract}</dt><dd><Address value={review.deployment.address} /></dd>
        <dt>{t.orderId}</dt><dd><code className="exact"><bdi dir="ltr">{review.orderId}</bdi></code></dd>
        <dt>{t.revision}</dt><dd>{review.revision}</dd>
        <dt>{t.sellerNonce}</dt><dd><code className="exact"><bdi dir="ltr">{review.sellerNonce}</bdi></code></dd>
      </dl>
      <h3>{t.hashes}</h3>
      <dl className="terms">
        <dt>{t.agreementHash}</dt><dd><code className="exact"><bdi dir="ltr">{review.privateAgreementSha256}</bdi></code></dd>
        <dt>{t.capabilitiesHash}</dt><dd><code className="exact"><bdi dir="ltr">{review.capabilitiesSha256}</bdi></code></dd>
        <dt>{t.termsDigest}</dt><dd>{t.termsDigestUnavailable}</dd>
      </dl>
    </details>
    <section className="warning" aria-labelledby="settlement-risk-title"><h3 id="settlement-risk-title">{t.riskTitle}</h3><p>{t.risk}</p></section>
    <section className="warning" aria-labelledby="payment-safety-title">
      <h3 id="payment-safety-title">{REVIEW_SAFETY_COPY.paymentSafetyTitle}</h3>
      <p>{REVIEW_SAFETY_COPY.paymentSafetyIntro}</p>
      <ul className="check-list">
        {REVIEW_SAFETY_COPY.paymentSafetyChecks.map(item => <li key={item}>{item}</li>)}
      </ul>
    </section>
    <section className="plain-section" aria-labelledby="blocked-title">
      <h3 id="blocked-title">{t.blockedTitle}</h3>
      <ul>
        <li>{t.blockedTrading}</li>
        {expired ? <li>{t.blockedExpired}</li> : null}
        {review.unsupportedCapabilities.length > 0 ? <li>{t.blockedCapabilities}</li> : null}
      </ul>
    </section>
  </section>;
}
