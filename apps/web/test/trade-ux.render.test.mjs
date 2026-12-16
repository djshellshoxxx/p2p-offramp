import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFile } from 'node:fs/promises';
import { deriveTradeStatus, TRADE_STATUSES, FUNDING_SUBMISSION_MARGIN_SECONDS, SELLER_FUNDING_CUTOFF_SECONDS } from '../../../packages/domain/index.ts';
import { TradeStatusCard } from '../src/ui/trade/TradeStatusCard.tsx';
import { TradeSummary } from '../src/ui/trade/TradeSummary.tsx';
import { TradeGuide } from '../src/ui/guide/TradeGuide.tsx';
import { statusCopy } from '../src/ui/trade/trade-status-copy.ts';
import { sourceCatalog } from '../src/ui/locale/en.ts';

// Static DOM renders of the first-time trade UX components. Inputs are synthetic; nothing here touches a chain or wallet.
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ');
const card = view => renderToStaticMarkup(createElement(TradeStatusCard, { view, headingId: 'status-title' }));
const source = key => sourceCatalog[key].source;
const base = { role: 'buyer', negotiation: 'accepted', peerAcceptance: 'verified', chain: null, pendingActions: [],
  chainTimeSeconds: '1700000000', deviceTimeSeconds: null, acceptBeforeSeconds: '1700003600', escrowExpirySeconds: '1700086400' };
const funded = { state: 'funded', finality: 'finalized', freshness: 'fresh' };

function* inputs() {
  const chains = [null, funded, { ...funded, state: 'absent' }, { ...funded, state: 'released' }, { ...funded, state: 'refunded' },
    { ...funded, finality: 'provisional' }, ...['loading', 'stale', 'unavailable', 'reorged'].map(freshness => ({ ...funded, freshness }))];
  for (const role of ['seller', 'buyer']) for (const negotiation of ['none', 'taken', 'offered', 'accepted', 'rejected', 'cancelled'])
    for (const peerAcceptance of ['absent', 'verified', 'invalid', 'unknown']) for (const chain of chains)
      for (const pendingActions of [[], ['release']]) for (const chainTimeSeconds of [null, '1700000000', '1700003600', '1700090000'])
        yield { ...base, role, negotiation, peerAcceptance, chain, pendingActions, chainTimeSeconds };
}

test('every reachable status renders complete catalog copy, one current step and no controls', () => {
  const seen = new Set();
  for (const input of inputs()) {
    const view = deriveTradeStatus(input), html = card(view), body = text(html);
    seen.add(view.status);
    assert.doesNotMatch(html, /<button|<form|<input|<a |href=|\{|\}/, 'display only, no unresolved placeholders');
    assert.ok(body.includes(statusCopy(view.status).text));
    assert.ok(body.includes(source('tradeStatus.notAuthority')));
    assert.ok((html.match(/aria-current="step"/g) ?? []).length <= 1);
    assert.match(html, new RegExp(`data-trade-status="${view.status}"`));
    // The app cannot see fiat payments: the pay step is never rendered as done, on any path.
    assert.doesNotMatch(html, /<li data-state="done"><span class="step-marker" aria-hidden="true">✓<\/span><span class="step-text"><span class="step-label">Buyer pays/);
    if (view.status === 'refund-available') assert.ok(!body.includes(source('tradeStatus.requirementsTitle')));
    if (view.paymentGuidance === 'do-not-pay') assert.ok(body.includes(source('tradeStatus.paymentDoNotPay')));
    if (input.role === 'seller') assert.ok(!body.includes(source('tradeStatus.paymentDoNotPay')) && !body.includes(source('tradeStatus.paymentFollow')));
  }
  assert.deepEqual([...seen].sort(), [...TRADE_STATUSES].sort(), 'the sweep reaches every status');
});

test('status labels are distinct and tone is always paired with text', () => {
  const labels = TRADE_STATUSES.map(status => statusCopy(status).text);
  assert.equal(new Set(labels).size, labels.length);
  const html = card(deriveTradeStatus({ ...base, chain: funded }));
  assert.match(html, /<span class="status-badge tone-info"><span class="status-glyph" aria-hidden="true">i<\/span>Crypto locked in escrow<\/span>/);
});

test('seller in escrow sees the manual bank check before release; the app never claims to see payments', () => {
  const view = deriveTradeStatus({ ...base, role: 'seller', chain: funded }), body = text(card(view));
  assert.equal(view.status, 'in-escrow');
  assert.ok(body.includes(source('tradeStatus.nextCheckBankThenRelease')));
  assert.ok(body.includes(source('tradeStatus.requirementBankReceipt')));
  assert.ok(body.includes(source('tradeStatus.requirementManual')));
  assert.ok(body.includes(source('tradeStatus.requirementsTitle')));
});

test('buyer after escrow expiry is told not to pay and the fourth step reads as a refund', () => {
  const view = deriveTradeStatus({ ...base, chain: funded, chainTimeSeconds: '1700090000' }), html = card(view), body = text(html);
  assert.equal(view.status, 'refund-available');
  assert.ok(body.includes(source('tradeStatus.nextDoNotPayContactSeller')));
  assert.ok(body.includes(source('tradeStatus.paymentDoNotPay')));
  assert.ok(body.includes(source('tradeStatus.stepRefund')) && !body.includes(source('tradeStatus.stepRelease')));
  assert.match(html, /<li data-state="current" aria-current="step">.*?Refund to seller/);
});

test('completed trade marks steps done except the unchecked payment, shows chain evidence and no release requirements', () => {
  const html = card(deriveTradeStatus({ ...base, chain: { ...funded, state: 'released' } })), body = text(html);
  assert.equal((html.match(/data-state="done"/g) ?? []).length, 4);
  assert.match(html, /<li data-state="unchecked"><span class="step-marker" aria-hidden="true">3<\/span><span class="step-text"><span class="step-label">Buyer pays<\/span><span class="step-state">Not checked by the app/);
  assert.doesNotMatch(html, /aria-current/);
  assert.ok(body.includes(source('tradeStatus.evidenceChainFinalized')));
  assert.ok(!body.includes(source('tradeStatus.requirementsTitle')));
});

test('a buyer inside the payment cutoff is told not to pay; a refunded seller is told to return any payment', () => {
  const late = text(card(deriveTradeStatus({ ...base, chain: funded, chainTimeSeconds: '1700085000' })));
  assert.ok(late.includes(source('tradeStatus.nextTooLateToPay')) && late.includes(source('tradeStatus.paymentDoNotPay')));
  const refunded = text(card(deriveTradeStatus({ ...base, role: 'seller', chain: { ...funded, state: 'refunded' } })));
  assert.ok(refunded.includes(source('tradeStatus.nextCheckRefundReturnPayment')));
  assert.ok(!/Nothing else is needed/.test(refunded));
});

test('heading level and region name follow the surrounding outline; the status label is announced', () => {
  const html = renderToStaticMarkup(createElement(TradeStatusCard, { view: deriveTradeStatus({ ...base, role: 'seller', chain: funded }),
    headingId: 'card-1', headingLevel: 4, contextLabelId: 'trade-1' }));
  assert.match(html, /^<section class="status-card" aria-labelledby="trade-1 card-1"/);
  assert.match(html, /<h4 id="card-1" class="status-card-title">Trade status<\/h4>/); assert.match(html, /<h5 class="status-card-subtitle">What to do now<\/h5>/);
  assert.doesNotMatch(html, /<h3|<h4>/);
  const named = renderToStaticMarkup(createElement(TradeStatusCard, { view: deriveTradeStatus({ ...base, chain: funded }), headingId: 'c', contextLabel: 'ab12cd34' }));
  assert.match(named, /Trade status<span class="visually-hidden"> ab12cd34<\/span><\/h3>/);
  assert.match(html, /<span role="status"><span class="status-badge tone-info">/);
});

test('active escrow shows time left on chain time; other statuses and missing chain time show none', () => {
  const props = view => ({ view, headingId: 'h', escrowExpirySeconds: base.escrowExpirySeconds, chainTimeSeconds: '1700000000' });
  const active = text(renderToStaticMarkup(createElement(TradeStatusCard, props(deriveTradeStatus({ ...base, chain: funded })))));
  assert.ok(active.includes(`${source('tradeStatus.expiryLabel')}: 1 d remaining`));
  const proposed = text(renderToStaticMarkup(createElement(TradeStatusCard, props(deriveTradeStatus({ ...base, negotiation: 'offered', peerAcceptance: 'absent' })))));
  assert.ok(!proposed.includes(source('tradeStatus.expiryLabel')));
  assert.ok(!text(card(deriveTradeStatus({ ...base, chain: funded }))).includes(source('tradeStatus.expiryLabel')));
});

test('unknown chain freshness never shows a settled or successful label', () => {
  for (const freshness of ['loading', 'stale', 'unavailable', 'reorged']) {
    const body = text(card(deriveTradeStatus({ ...base, chain: { ...funded, state: 'released', freshness } })));
    assert.ok(body.includes(source('tradeStatus.statusIndeterminate')));
    assert.ok(!body.includes(source('tradeStatus.statusCompleted')));
  }
});

const SELLER = '0xacf7b7c8271e99b3be70c3f476c7c20963e06b8e', BUYER = '0x3b0d3efcce062566bd2a28c2f2bba7e1d1504ee5';
const review = (overrides = {}) => ({
  network: { id: 'local-evm', chainId: '31337', environment: 'local' },
  deployment: { id: 'escrow-local-v1', address: '0x5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e', protocolVersion: 1 },
  asset: { id: 'native', kind: 'native', address: null, decimals: 18 },
  orderId: 'a1'.repeat(32), revision: '1', sellerNonce: '3c'.repeat(32), seller: SELLER, buyer: BUYER,
  amountBaseUnits: '250000000000000000', acceptBeforeSeconds: '1700000000', escrowExpirySeconds: '1700086400',
  agreement: { fiatCurrency: 'EUR', fiatMinorUnits: '12345', fiatScale: 2, paymentInstructions: 'SYNTHETIC', capabilities: [] },
  privateAgreementSha256: '97'.repeat(32), capabilitiesSha256: '6a'.repeat(32), unsupportedCapabilities: [], ...overrides,
});
const summary = props => renderToStaticMarkup(createElement(TradeSummary, { nowSeconds: '1699990000', ...props }));

test('summary shows both exact amounts, an exact effective price and the fee disclosure', () => {
  const html = summary({ review: review() }), body = text(html);
  assert.ok(html.includes('<strong class="amount">0.25 native</strong>'));
  assert.ok(html.includes('<strong class="amount">123.45 EUR</strong>'));
  assert.ok(html.includes('<span class="amount">493.80 EUR</span>'));
  assert.ok(!body.includes(source('tradeSummary.priceRounded')), 'exact price carries no rounding note');
  assert.ok(body.includes(source('tradeSummary.feesText')));
  assert.ok(body.includes(`${source('tradeSummary.releaseUntil')} 1 d 2 h 46 min 40 s remaining`));
  assert.ok(body.includes(source('tradeSummary.releaseUntilHelp')) && body.includes(source('tradeSummary.acceptBy')));
  assert.ok(!/refund possible/.test(body), 'the expiry countdown is never paired with refund wording');
  assert.doesNotMatch(html, /<button|<form|<input|href=/);
});

test('summary lock deadline matches the status card when the escrow expiry is the binding limit', () => {
  // Expiry is 1700086400; acceptBefore is later than expiry - 2700 (1700083700), so the earlier funding limit is shown.
  const body = text(summary({ review: review({ acceptBeforeSeconds: '1700085000' }), nowSeconds: '1700080100' }));
  assert.ok(body.includes(`${source('tradeSummary.acceptBy')} 1 h remaining`), body);
});

test('summary lock deadline stops at the funding margin when the acceptance deadline is the binding limit', () => {
  // Localnet defaults: 900 s to accept, 3600 s escrow. The app refuses to fund in the last 120 s before acceptance.
  const body = text(summary({ review: review({ acceptBeforeSeconds: '1700000900', escrowExpirySeconds: '1700003600' }), nowSeconds: '1700000000' }));
  assert.ok(body.includes(`${source('tradeSummary.acceptBy')} 13 min remaining`), body);
});

test('copy that states funding limits follows the domain constants, and the UX spec quotes the too-late copy verbatim', async () => {
  const stepFund = source('guide.stepFund');
  assert.ok(stepFund.includes(`More than ${FUNDING_SUBMISSION_MARGIN_SECONDS / 60} minutes before the acceptance deadline`), stepFund);
  assert.ok(stepFund.includes(`more than ${SELLER_FUNDING_CUTOFF_SECONDS / 60} minutes before the escrow expires`), stepFund);
  const spec = (await readFile(new URL('../../../docs/ux/README.md', import.meta.url), 'utf8')).replace(/\s+/g, ' ');
  assert.ok(spec.includes(source('tradeStatus.nextTooLateToFund')), 'docs/ux/README.md quotes tradeStatus.nextTooLateToFund');
});

test('summary labels a truncated price as rounded and never overstates it', () => {
  const body = text(summary({ review: review({ amountBaseUnits: '3000000000000000000', agreement: { ...review().agreement, fiatMinorUnits: '1000' } }) }));
  assert.ok(body.includes('3.3333 EUR'), '10.00 / 3 truncated two places past the fiat scale');
  assert.ok(body.includes(source('tradeSummary.priceRounded')));
});

test('summary refuses noncanonical values with fixed notices, never echoing them', () => {
  const html = summary({ review: review({ amountBaseUnits: '01', agreement: { ...review().agreement, fiatMinorUnits: 'x' } }) });
  assert.ok(!html.includes('>01') && !html.includes('>x<'));
  assert.ok(text(html).includes(source('tradeSummary.priceUnavailable')));
});

test('guide teaches five steps, escrow limits and the buyer expiry risk without controls', () => {
  const html = renderToStaticMarkup(createElement(TradeGuide)), body = text(html);
  assert.equal((html.match(/<li><div><strong>/g) ?? []).length, 5);
  for (const key of ['guide.escrowLimits', 'guide.buyerRisk', 'guide.safetyReceipt', 'guide.disabledNote']) assert.ok(body.includes(source(key)), key);
  for (const key of ['guide.escrowLimits', 'guide.buyerRisk', 'guide.safetyReceipt']) assert.equal(sourceCatalog[key].severity, 'critical');
  assert.doesNotMatch(html, /<button|<form|<input|href=/);
});
