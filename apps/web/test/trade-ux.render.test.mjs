import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { deriveTradeStatus, TRADE_STATUSES } from '../../../packages/domain/index.ts';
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
  chainTimeSeconds: '1700000000', acceptBeforeSeconds: '1700003600', escrowExpirySeconds: '1700086400' };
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

test('completed trade marks every step done, shows chain evidence and no release requirements', () => {
  const html = card(deriveTradeStatus({ ...base, chain: { ...funded, state: 'released' } })), body = text(html);
  assert.equal((html.match(/data-state="done"/g) ?? []).length, 5);
  assert.doesNotMatch(html, /aria-current/);
  assert.ok(body.includes(source('tradeStatus.evidenceChainFinalized')));
  assert.ok(!body.includes(source('tradeStatus.requirementsTitle')));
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
  assert.doesNotMatch(html, /<button|<form|<input|href=/);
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
