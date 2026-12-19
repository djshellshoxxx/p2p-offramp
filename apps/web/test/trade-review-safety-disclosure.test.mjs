import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TradeTermsReview, REVIEW_SAFETY_COPY } from '../src/ui/trade/TradeTermsReview.tsx';
import { tradeMessages as t } from '../src/ui/trade/trade-messages.ts';
import { inspectApplicationSource } from '../scripts/artifact-policy.mjs';

const SELLER = '0xacf7b7c8271e99b3be70c3f476c7c20963e06b8e';
const BUYER = '0x3b0d3efcce062566bd2a28c2f2bba7e1d1504ee5';
const CONTRACT = '0x5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e';
const TOKEN = '0x7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a';
const ORDER_ID = 'a1'.repeat(32);
const NONCE = '3c'.repeat(32);
const AGREEMENT_HASH = '97'.repeat(32);
const CAPABILITIES_HASH = '6a'.repeat(32);

function makeReview(overrides = {}) {
  return {
    network: { id: 'local-evm', chainId: '31337', environment: 'local' },
    deployment: { id: 'escrow-local-v1', address: CONTRACT, protocolVersion: 1 },
    asset: { id: 'test-usd', kind: 'erc20', address: TOKEN, decimals: 6 },
    orderId: ORDER_ID,
    revision: '7',
    sellerNonce: NONCE,
    seller: SELLER,
    buyer: BUYER,
    amountBaseUnits: '25000000',
    acceptBeforeSeconds: '1700000000',
    escrowExpirySeconds: '1700086400',
    agreement: {
      fiatCurrency: 'USD',
      fiatMinorUnits: '2500',
      fiatScale: 2,
      paymentInstructions: 'SYNTHETIC bank transfer ref 123',
      capabilities: [],
    },
    privateAgreementSha256: AGREEMENT_HASH,
    capabilitiesSha256: CAPABILITIES_HASH,
    unsupportedCapabilities: [],
    ...overrides,
  };
}

const render = (overrides = {}) => renderToStaticMarkup(createElement(TradeTermsReview, {
  review: makeReview(overrides),
  nowSeconds: '1699990000',
  source: 'file',
}));
const strip = (html) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ');

function splitDisclosure(html) {
  const start = html.indexOf('<details');
  const end = html.indexOf('</details>');
  assert.ok(start !== -1 && end > start, 'expected a single <details> block');
  const closePos = end + '</details>'.length;
  return {
    inside: html.slice(start, closePos),
    outside: html.slice(0, start) + html.slice(closePos),
  };
}

test('technical identifiers are collapsed into one accessible disclosure with no nesting', () => {
  const html = render();
  assert.equal((html.match(/<details\b/g) ?? []).length, 1, 'exactly one disclosure element');
  assert.equal((html.match(/<\/details>/g) ?? []).length, 1, 'single closing tag');
  assert.match(html, /<details class="disclosure"><summary id="technical-details-summary">Technical details \(network, contract and transaction IDs\)<\/summary>/);
  assert.doesNotMatch(html, /<details\b[^>]*\bopen\b/, 'disclosure must be collapsed by default');

  const { inside, outside } = splitDisclosure(html);
  const insideText = strip(inside);

  // Full technical identifiers stay exact and intact inside the disclosure.
  for (const exact of ['local-evm', '31337', 'escrow-local-v1', CONTRACT, ORDER_ID, NONCE, AGREEMENT_HASH, CAPABILITIES_HASH, t.termsDigestUnavailable]) {
    assert.ok(insideText.includes(exact), `expected ${exact} inside technical disclosure`);
  }
  const groupedContract = `0x ${CONTRACT.slice(2).match(/.{4}/g).join(' ')}`;
  assert.ok(inside.includes(`<code class="exact"><bdi dir="ltr">${CONTRACT}</bdi></code>`), 'full contract address exact code element');
  assert.ok(insideText.includes(groupedContract), 'grouped contract address inside disclosure');
  assert.ok(insideText.includes(t.revision) && insideText.includes('7'));

  // Raw protocol hashes, order ID, seller nonce and contract address are not duplicated outside.
  for (const id of [CONTRACT, ORDER_ID, NONCE, AGREEMENT_HASH, CAPABILITIES_HASH]) {
    assert.ok(!outside.includes(id), `${id} should live inside the collapsed disclosure`);
  }

  // Counterparty and ERC-20 token addresses remain always visible outside the disclosure.
  for (const addr of [SELLER, BUYER, TOKEN]) {
    assert.ok(outside.includes(`<code class="exact"><bdi dir="ltr">${addr}</bdi></code>`), `${addr} stays visible outside disclosure`);
  }
});

test('fiat payment safety and Confirmation-of-Payee callout is always visible with accessible semantics', () => {
  const html = render();
  const { inside, outside } = splitDisclosure(html);
  const body = strip(outside);

  assert.ok(!inside.includes('payment-safety-title'), 'safety callout must never be hidden inside disclosure');
  assert.ok(!inside.includes('settlement-risk-title'), 'manual settlement risk must never be hidden inside disclosure');

  assert.match(outside, /<section class="warning" aria-labelledby="payment-safety-title"><h3 id="payment-safety-title">Fiat payment safety checks<\/h3>/);
  assert.ok(outside.includes('<ul class="check-list">'), 'safety checks rendered as an accessible list');

  assert.ok(body.includes(t.risk), 'existing manual settlement risk stays visible');
  assert.ok(body.includes(REVIEW_SAFETY_COPY.paymentSafetyTitle));
  assert.ok(body.includes(REVIEW_SAFETY_COPY.paymentSafetyIntro));
  for (const item of REVIEW_SAFETY_COPY.paymentSafetyChecks) {
    assert.ok(body.includes(item), `missing safety item: ${item}`);
  }

  assert.match(body, /no guaranteed finality/i);
  assert.match(body, /Confirmation of Payee/i);
  assert.match(body, /recipient name/i);
  assert.match(body, /fake payment receipts/i);
  assert.match(body, /chargebacks/i);
  assert.match(body, /pressure to release early/i);
});

test('TradeTermsReview stays strictly display-only and complies with artifact policy', async () => {
  const sourcePath = new URL('../src/ui/trade/TradeTermsReview.tsx', import.meta.url);
  const source = await readFile(sourcePath, 'utf8');
  assert.doesNotThrow(() => inspectApplicationSource('apps/web/src/ui/trade/TradeTermsReview.tsx', source));

  const html = render();
  assert.doesNotMatch(html, /\bstyle=/i, 'no inline style attributes');
  assert.doesNotMatch(html, /<button|<form|<input|href=/i, 'no interactive action controls or links');
  assert.doesNotMatch(html, /https?:\/\//i, 'no external URLs');
  assert.doesNotMatch(html, /…|\.\.\./, 'no truncated addresses or text');
});
