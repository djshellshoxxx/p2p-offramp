import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { LocalnetTradeStatus } from '../src/localnet/LocalnetTradeStatus.tsx';

// Synthetic snapshot rows; the component is display-only and renders no controls.
const trade = (patch = {}) => ({ id: 'ab'.repeat(32), sessionId: 's1', role: 'buyer', restored: false, seller: '0x1', buyer: '0x2',
  assetId: 'native', amountBaseUnits: '1', fiatCurrency: 'EUR', fiatMinorUnits: '100', fiatScale: 2, canCheckPayment: true,
  payment: { termsHash: 'ab'.repeat(32), instructions: 'Synthetic details <img src=x>', startedAtMs: patch.chainObservedAtMs ?? 1_000_000,
    monotonicStartedAtMs: performance.timeOrigin + performance.now(), lifetimeMs: 30_000 },
  acceptBeforeSeconds: '1700003600', escrowExpirySeconds: '1700086400', peerAcceptance: 'both-verified', resumption: 'not-required',
  manualRiskAcknowledged: true, canResume: false, chainState: 'funded', chainObservedAtMs: 1_000_000, chainFresh: true, chainTimeSeconds: '1700000000', intents: [], chat: [],
  approval: null, tokenReadError: false, canApprove: false, canFund: false, canRelease: false, canRefund: false, ...patch });
const sessions = [{ id: 's1', role: 'buyer', state: 'accepted', selected: true, buyerAddress: '0x2', tradeId: null }];
const render = (row, nowMs) => renderToStaticMarkup(createElement(LocalnetTradeStatus, { trade: row, sessions, now: () => nowMs }));

test('the card reads the clock at render time: a snapshot older than 60 s is stale even if chainFresh was true', () => {
  const fresh = render(trade(), 1_000_000 + 10_000);
  assert.match(fresh, /data-trade-status="in-escrow"/);
  assert.match(fresh, /Simulation only\. Never send real money\./);
  assert.match(fresh, /Synthetic details &lt;img src=x&gt;/);
  assert.doesNotMatch(fresh, /Pay the exact agreed amount|Buyer: send money only|<img/);
  const expiredCheck = render(trade(), 1_000_000 + 30_000);
  assert.match(expiredCheck, /data-trade-status="in-escrow"/);
  assert.match(expiredCheck, /Buyer: do not send money now/);
  assert.doesNotMatch(expiredCheck, /Synthetic details|payment-instructions/);
  const stale = render(trade(), 1_000_000 + 60_000);
  assert.match(stale, /data-trade-status="indeterminate"/);
  assert.match(stale, /The chain status is out of date/);
  assert.doesNotMatch(stale, /send money only/);
  assert.doesNotMatch(stale, /<button|<form|<input/);
});

test('missing local consent hides payment directions while preserving the finalized funded state and deadline', () => {
  for (const manualRiskAcknowledged of [false, undefined]) {
    const html = render(trade({ manualRiskAcknowledged }), 1_000_010);
    assert.match(html, /data-trade-status="in-escrow"/);
    assert.match(html, /Escrow expiry, at the last chain read: 1 d remaining/);
    assert.match(html, /Buyer: do not send money now/);
    assert.doesNotMatch(html, /send money only|aria-current="step"/);
  }
});

test('each card names its own trade and sits under the trade heading', () => {
  const first = render(trade(), 1_000_010), second = render(trade({ id: 'cd'.repeat(32) }), 1_000_010);
  assert.match(first, new RegExp(`aria-labelledby="trade-title-${'ab'.repeat(32)} trade-status-${'ab'.repeat(32)}"`));
  assert.match(first, /<h4 id="trade-status-[a-f0-9]{64}" class="status-card-title">Trade status<span class="visually-hidden"> abababab<\/span><\/h4>/);
  assert.match(second, /<span class="visually-hidden"> cdcdcdcd<\/span>/);
  assert.match(first, /Escrow expiry, at the last chain read: 1 d remaining/);
});

test('the escrow countdown uses chain time even when the device clock is ahead of it', () => {
  // Chain time 1700000000, expiry 1700086400: one day left on chain time. The device clock is 50,000 s later.
  const html = render(trade({ chainObservedAtMs: 1_700_050_000_000 }), 1_700_050_010_000);
  assert.match(html, /Escrow expiry, at the last chain read: 1 d remaining/);
});

test('receipt details require a resolved terminal trade and a current observation at render time', () => {
  const renderReceipt = () => createElement('div', null, 'Verified receipt data');
  const status = (patch, now = 1_000_010) => renderToStaticMarkup(createElement(LocalnetTradeStatus, {
    trade: trade(patch), sessions, now: () => now, renderReceipt,
  }));
  for (const chainState of ['released', 'refunded']) {
    assert.match(status({ chainState }), /Verified receipt data/);
    assert.doesNotMatch(status({ chainState }, 1_060_000), /Verified receipt data/);
    assert.doesNotMatch(status({ chainState, intents: [{ action: 'fund', state: 'reorged' }] }), /Verified receipt data/);
  }
  assert.doesNotMatch(status({ chainState: 'funded' }), /Verified receipt data/);
});
