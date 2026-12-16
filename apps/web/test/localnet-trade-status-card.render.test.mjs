import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { LocalnetTradeStatus } from '../src/localnet/LocalnetTradeStatus.tsx';

// Synthetic snapshot rows; the component is display-only and renders no controls.
const trade = (patch = {}) => ({ id: 'ab'.repeat(32), sessionId: 's1', role: 'buyer', restored: false, seller: '0x1', buyer: '0x2',
  assetId: 'native', amountBaseUnits: '1', fiatCurrency: 'EUR', fiatMinorUnits: '100', fiatScale: 2, paymentInstructions: '',
  acceptBeforeSeconds: '1700003600', escrowExpirySeconds: '1700086400', peerAcceptance: 'both-verified', resumption: 'not-required',
  canResume: false, chainState: 'funded', chainObservedAtMs: 1_000_000, chainFresh: true, chainTimeSeconds: '1700000000', intents: [], chat: [],
  approval: null, tokenReadError: false, canApprove: false, canFund: false, canRelease: false, canRefund: false, ...patch });
const sessions = [{ id: 's1', role: 'buyer', state: 'accepted', selected: true, buyerAddress: '0x2', tradeId: null }];
const render = (row, nowMs) => renderToStaticMarkup(createElement(LocalnetTradeStatus, { trade: row, sessions, now: () => nowMs }));

test('the card reads the clock at render time: a snapshot older than 60 s is stale even if chainFresh was true', () => {
  const fresh = render(trade(), 1_000_000 + 10_000);
  assert.match(fresh, /data-trade-status="in-escrow"/);
  assert.match(fresh, /Buyer: send money only with the agreed payment instructions/);
  const stale = render(trade(), 1_000_000 + 60_000);
  assert.match(stale, /data-trade-status="indeterminate"/);
  assert.match(stale, /The chain status is out of date/);
  assert.doesNotMatch(stale, /send money only/);
  assert.doesNotMatch(stale, /<button|<form|<input/);
});

test('each card names its own trade and sits under the trade heading', () => {
  const first = render(trade(), 1_000_010), second = render(trade({ id: 'cd'.repeat(32) }), 1_000_010);
  assert.match(first, new RegExp(`aria-labelledby="trade-title-${'ab'.repeat(32)} trade-status-${'ab'.repeat(32)}"`));
  assert.match(first, /<h4 id="trade-status-[a-f0-9]{64}" class="status-card-title">Trade status<span class="visually-hidden"> abababab<\/span><\/h4>/);
  assert.match(second, /<span class="visually-hidden"> cdcdcdcd<\/span>/);
  assert.match(first, /Escrow expiry, at the last chain read: 1 d remaining/);
});
