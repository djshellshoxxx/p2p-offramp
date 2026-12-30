import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { deriveTradeStatus } from '../../../packages/domain/index.ts';
import { TradeStatusCard } from '../src/ui/trade/TradeStatusCard.tsx';
import { statusCopy } from '../src/ui/trade/trade-status-copy.ts';

// L11-5: static renders of synthetic inputs. The escrow decision and the arrival of the crypto are shown apart.
const base = { role: 'buyer', negotiation: 'accepted', peerAcceptance: 'verified', pendingActions: [], chainTimeSeconds: '1700000000',
  deviceTimeSeconds: null, acceptBeforeSeconds: '1700003600', escrowExpirySeconds: '1700086400' };
const card = (state, settlement, patch = {}) => renderToStaticMarkup(createElement(TradeStatusCard, { headingId: 'h',
  view: deriveTradeStatus({ ...base, chain: { state, finality: 'finalized', freshness: 'fresh', ...patch }, settlement }) }));

test('only final delivery evidence for this trade reads as received or carries the success tone', () => {
  const cases = [
    [null, 'unknown', /Payout: not confirmed\. The decision alone/],
    [{ chain: 'evm', payout: 'unknown', withdrawal: 'none' }, 'unknown', /Payout: not confirmed/],
    [{ chain: 'evm', payout: 'deferred', withdrawal: 'none' }, 'awaiting-withdrawal', /holds it as a credit until it is withdrawn/],
    [{ chain: 'evm', payout: 'deferred', withdrawal: 'unproven' }, 'withdrawal-unproven', /no checked withdrawal covers this trade/],
    [{ chain: 'evm', payout: 'deferred', withdrawal: 'provisional' }, 'provisional', /not final yet/],
    [{ chain: 'solana', payout: 'not-observed' }, 'awaiting-payout', /separate payout transaction/],
    [{ chain: 'evm', payout: 'pushed', withdrawal: 'none' }, 'received', /Payout: received/],
    [{ chain: 'evm', payout: 'deferred', withdrawal: 'finalized' }, 'received', /Payout: received/],
    [{ chain: 'solana', payout: 'finalized' }, 'received', /Payout: received/],
  ];
  for (const state of ['released', 'refunded']) for (const [settlement, delivery, copy] of cases) {
    const html = card(state, settlement);
    assert.match(html, new RegExp(`data-settlement-delivery="${delivery}"`));
    assert.match(html, copy); assert.match(html, state === 'released' ? /release to the buyer/ : /refund to the seller/);
    assert.equal(/Payout: received/.test(html), delivery === 'received');
    assert.equal(/tone-success/.test(html), state === 'released' && delivery === 'received');
  }
});

test('an unsettled, provisional or stale escrow shows no decision and no payout line', () => {
  for (const [state, patch] of [['absent'], ['funded'], ['released', { finality: 'provisional' }], ['released', { freshness: 'stale' }]])
    assert.doesNotMatch(card(state, null, patch), /data-settlement|Payout:/);
});

test('the completed label names the escrow release, never a finished trade or payment, and is not a success by itself', () => {
  const { text, tone } = statusCopy('completed');
  assert.equal(text, 'Escrow released to the buyer'); assert.doesNotMatch(text, /complet|paid|payment|received|done/i);
  assert.equal(tone, 'info');
  assert.match(card('released', null), /data-trade-status="completed"/); // the status id is unchanged
  assert.match(card('released', null), /tone-info"><span[^>]*>[^<]*<\/span>Escrow released to the buyer</);
  assert.match(card('released', { chain: 'evm', payout: 'pushed', withdrawal: 'none' }), /tone-success"><span[^>]*>[^<]*<\/span>Escrow released to the buyer</);
});
