import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { deriveTradeStatus, TRADE_STATUSES } from '../../../packages/domain/index.ts';
import { TradeStatusCard } from '../src/ui/trade/TradeStatusCard.tsx';
import { LocalnetTradeStatus } from '../src/localnet/LocalnetTradeStatus.tsx';
import { sourceCatalog } from '../src/ui/locale/en.ts';

// After-payment and dispute guidance. Static renders of synthetic inputs; nothing here touches a chain, wallet or bank.
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ');
const source = key => sourceCatalog[`tradeStatus.${key}`]?.source ?? assert.fail(`missing tradeStatus.${key}`);
const ALWAYS = ['paidTitle', 'paidRecords', 'paidContact', 'paidLimits', 'paidNoSecond'];
const KEYS = [...ALWAYS, 'paidWithholding'];
const card = view => renderToStaticMarkup(createElement(TradeStatusCard, { view, headingId: 'status-title' }));
const base = { role: 'buyer', negotiation: 'accepted', peerAcceptance: 'verified', chain: null, pendingActions: [],
  chainTimeSeconds: '1700000000', deviceTimeSeconds: null, acceptBeforeSeconds: '1700003600', escrowExpirySeconds: '1700086400' };
const funded = { state: 'funded', finality: 'finalized', freshness: 'fresh' };

/** Which lines a view shows: 'open' adds the withholding risk (release still possible), 'closed' omits it. */
function shown(body) {
  const present = KEYS.filter(key => body.includes(source(key)));
  if (present.length === 0) return 'none';
  for (const key of ALWAYS) assert.ok(present.includes(key), `partial guidance, missing ${key}`);
  return present.includes('paidWithholding') ? 'open' : 'closed';
}

const BUYER_CASES = [
  ['payable escrow, waiting for release', { chain: funded }, 'in-escrow', 'open'],
  ['too late to pay', { chain: funded, chainTimeSeconds: '1700085000' }, 'in-escrow', 'open'],
  ['funded, chain time unknown', { chain: funded, chainTimeSeconds: null }, 'in-escrow', 'open'],
  ['escrow expired', { chain: funded, chainTimeSeconds: '1700090000' }, 'refund-available', 'closed'],
  ['refunded', { chain: { ...funded, state: 'refunded' } }, 'refunded', 'closed'],
  ['refund not final', { chain: { ...funded, state: 'refunded', finality: 'provisional' } }, 'awaiting-confirmation', 'closed'],
  ['offer expired unfunded', { chain: { ...funded, state: 'absent' }, chainTimeSeconds: '1700003600' }, 'expired', 'closed'],
  ...['loading', 'stale', 'unavailable', 'reorged'].map(freshness => [`chain read ${freshness}`, { chain: { ...funded, freshness } }, 'indeterminate', 'open']),
  ['offer under discussion', { negotiation: 'offered', peerAcceptance: 'absent' }, 'proposed', 'none'],
  ['accepted, not funded', { chain: { ...funded, state: 'absent' } }, 'accepted', 'none'],
  ['funding pending', { chain: { ...funded, state: 'absent' }, pendingActions: ['fund'] }, 'awaiting-confirmation', 'none'],
  ['release not final', { chain: { ...funded, state: 'released', finality: 'provisional' } }, 'awaiting-confirmation', 'none'],
  ['released to the buyer', { chain: { ...funded, state: 'released' } }, 'completed', 'none'],
  ['cancelled', { negotiation: 'cancelled', peerAcceptance: 'absent' }, 'cancelled', 'none'],
  ['unreadable input', { role: 'nobody' }, 'indeterminate', 'none'],
];

test('each buyer state shows the guidance only where money may already have been sent', () => {
  for (const [name, patch, status, expected] of BUYER_CASES) {
    const view = deriveTradeStatus({ ...base, ...patch });
    assert.equal(view.status, status, name);
    assert.equal(shown(text(card(view))), expected, name);
  }
});

test('no seller state shows buyer guidance', () => {
  for (const [name, patch] of BUYER_CASES) {
    if (patch.role !== undefined) continue;
    assert.equal(shown(text(card(deriveTradeStatus({ ...base, ...patch, role: 'seller' })))), 'none', name);
  }
});

test('every reachable status keeps the role and state boundary', () => {
  const seen = new Set();
  const chains = [null, funded, { ...funded, state: 'absent' }, { ...funded, state: 'released' }, { ...funded, state: 'refunded' },
    { ...funded, finality: 'provisional' }, { ...funded, freshness: 'stale' }];
  for (const role of ['seller', 'buyer']) for (const negotiation of ['none', 'taken', 'offered', 'accepted', 'rejected', 'cancelled'])
    for (const peerAcceptance of ['absent', 'verified', 'invalid', 'unknown']) for (const chain of chains)
      for (const chainTimeSeconds of [null, '1700000000', '1700003600', '1700090000']) {
        const view = deriveTradeStatus({ ...base, role, negotiation, peerAcceptance, chain, chainTimeSeconds });
        const state = shown(text(card(view)));
        seen.add(view.status);
        if (role === 'seller' || ['proposed', 'accepted', 'completed', 'cancelled'].includes(view.status)) assert.equal(state, 'none', view.status);
        else if (['in-escrow', 'refund-available', 'refunded', 'expired'].includes(view.status)) assert.notEqual(state, 'none', view.status);
      }
  assert.deepEqual([...seen].sort(), [...TRADE_STATUSES].sort(), 'the sweep reaches every status');
});

test('the guidance gives concrete next steps and states the limits of the app', () => {
  const body = KEYS.map(source).join(' ');
  for (const phrase of [/bank or payment reference/i, /trade ID/, /transaction hashes/, /contact the seller/i, /your bank or payment provider/,
    /not guaranteed/, /no arbitration/i, /cannot verify, reverse or recover/, /never send a second payment/i, /can withhold release/, /even if you paid/]) {
    assert.match(body, phrase);
  }
  for (const key of KEYS) {
    const copy = source(key);
    // Never a claim that fiat arrived, is final, or will come back.
    assert.doesNotMatch(copy, /payment (is |was |has been )?(verified|confirmed|received|reported)|irreversib|will (be )?(return|refund|recover|get)|you (can|will) get|screenshot|message proves/i, key);
    assert.equal(sourceCatalog[`tradeStatus.${key}`].severity, 'critical', key);
  }
});

test('heading level follows the card outline and the guidance adds no controls', () => {
  const view = deriveTradeStatus({ ...base, chain: funded });
  const html = renderToStaticMarkup(createElement(TradeStatusCard, { view, headingId: 'c', headingLevel: 4 }));
  assert.ok(html.includes(`<h5 class="status-card-subtitle">${source('paidTitle')}</h5>`), html);
  assert.doesNotMatch(card(view), /<button|<form|<input|<a |href=/);
});

const trade = (patch = {}) => ({ id: 'ab'.repeat(32), sessionId: 's1', role: 'buyer', restored: false, peerAcceptance: 'both-verified',
  manualRiskAcknowledged: true, canCheckPayment: true,
  payment: { termsHash: 'ab'.repeat(32), instructions: 'Synthetic details', startedAtMs: 1_000_000,
    monotonicStartedAtMs: performance.timeOrigin + performance.now(), lifetimeMs: 30_000 },
  acceptBeforeSeconds: '1700003600', escrowExpirySeconds: '1700086400', chainState: 'funded', chainObservedAtMs: 1_000_000, chainFresh: true,
  chainTimeSeconds: '1700000000', intents: [], ...patch });
const live = (row, nowMs) => text(renderToStaticMarkup(createElement(LocalnetTradeStatus, { trade: row,
  sessions: [{ id: 's1', state: 'accepted' }], now: () => nowMs })));

test('the live buyer card keeps the guidance while details show, after they lapse and once the read goes stale', () => {
  const showing = live(trade(), 1_000_010);
  assert.ok(showing.includes('Synthetic details'));
  assert.equal(shown(showing), 'open');
  for (const nowMs of [1_030_000, 1_060_000]) {
    const later = live(trade(), nowMs);
    assert.ok(!later.includes('Synthetic details'));
    assert.equal(shown(later), 'open', String(nowMs));
  }
  assert.equal(shown(live(trade({ role: 'seller', payment: undefined }), 1_000_010)), 'none');
});
