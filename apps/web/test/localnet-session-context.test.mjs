import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { transformWithOxc } from 'vite';
import { ACCEPT_MINUTES, ESCROW_HOURS, parseOfferTiming } from '../src/localnet/offer-timing.ts';
import { confirmManualRisk } from '../../../scripts/lib/localnet-manual-risk.mjs';
import { world, until } from './support/localnet-resumption-fixture.mjs';

const context = ({ adKey, assetId, amountBaseUnits, currency }) => ({ adKey, assetId, amountBaseUnits, currency });
async function publishAndTake({ seller, buyer }, amountBaseUnits, currency) {
  const known = new Set(buyer.snapshot.ads.map(ad => ad.key)), sessions = new Set(seller.snapshot.sessions.map(session => session.id));
  await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits, currency });
  const next = () => buyer.snapshot.ads.find(ad => !known.has(ad.key));
  await until(next, 'advert');
  const ad = next();
  await buyer.command({ type: 'ad.take', adKey: ad.key });
  const session = () => seller.snapshot.sessions.find(item => !sessions.has(item.id));
  await until(session, 'session');
  return { ad, sessionId: session().id };
}

test('each negotiation names the offer it prices, on both sides, until that offer is gone', async t => {
  const w = await world(t), { seller, buyer } = w;
  const first = await publishAndTake(w, '1000', 'USD'), second = await publishAndTake(w, '2500', 'EUR');
  const view = (party, id) => context(party.snapshot.sessions.find(session => session.id === id));
  for (const party of [seller, buyer]) {
    assert.deepEqual(view(party, first.sessionId), { adKey: first.ad.key, assetId: 'native', amountBaseUnits: '1000', currency: 'USD' });
    assert.deepEqual(view(party, second.sessionId), { adKey: second.ad.key, assetId: 'native', amountBaseUnits: '2500', currency: 'EUR' });
  }
  // The shown amount is the one the Worker puts in the terms.
  await seller.command({ type: 'session.select', sessionId: second.sessionId });
  await seller.command({ type: 'review.prepare', action: 'offer', sessionId: second.sessionId, fiatMinorUnits: '1000', fiatScale: 2, paymentInstructions: 'Synthetic' });
  assert.equal(seller.snapshot.review.fields.find(field => field.label === 'Crypto base units').value, '2500');
  await seller.command(confirmManualRisk(seller.snapshot.review, 'seller'));
  assert.equal(view(seller, second.sessionId).amountBaseUnits, '2500');

  const own = seller.snapshot.ads.find(ad => ad.key === first.ad.key);
  await seller.command({ type: 'ad.withdraw', adKey: own.key, eventId: own.withdrawEventId });
  for (const party of [seller, buyer]) {
    await until(() => !party.snapshot.ads.some(ad => ad.key === own.key), 'withdrawal');
    assert.deepEqual(view(party, first.sessionId), { adKey: own.key, assetId: null, amountBaseUnits: null, currency: null });
    assert.equal(view(party, second.sessionId).currency, 'EUR', 'the other offer keeps its context');
  }
});

test('the session label and the offer form heading show that context', async () => {
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('function OfferForm('), source.indexOf('/** The Worker issues a new one-shot review ID'));
  const { code } = await transformWithOxc(body, 'LocalnetRoot.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } });
  const scope = { useState: initial => [initial, () => {}], ACCEPT_MINUTES, ESCROW_HOURS, parseOfferTiming, React: { Fragment: 'fragment' },
    jsx: (type, props, ...children) => typeof type === 'function' ? type(props) : { type, props, children } };
  runInNewContext(`${code}\nglobalThis.render = Sessions;`, scope);
  const session = { id: `x|${'ab'.repeat(32)}`, adKey: 'maker:p2p-offramp:v1:1234567890abcdef', role: 'seller', state: 'taken', selected: true, endId: null, tradeId: null,
    buyerAddress: '0x1', deliveryPending: null, assetId: 'native', amountBaseUnits: '2500', currency: 'EUR' };
  const flat = node => Array.isArray(node) ? node.map(flat).join('') : node && typeof node === 'object' ? flat(node.children) : node === false || node == null ? '' : String(node);
  const find = (node, type) => Array.isArray(node) ? node.map(child => find(child, type)).find(Boolean)
    : !node || typeof node !== 'object' ? undefined : node.type === type ? node : find(node.children, type);
  const render = patch => scope.render({ snapshot: { sessions: [{ ...session, ...patch }], wallet: { account: '0x2' } }, busy: false, send: async () => {} });
  const shown = render({});
  assert.equal(flat(find(shown, 'button')), 'seller · taken · 2500 base units · native / EUR · abababababab');
  assert.match(flat(find(shown, 'h3')), /2500 base units · native \/ EUR/);
  const gone = render({ assetId: null, amountBaseUnits: null, currency: null });
  assert.equal(flat(find(gone, 'button')), 'seller · taken · offer no longer listed · abababababab');
  assert.match(flat(find(gone, 'h3')), /no longer listed/);
  assert.doesNotMatch(flat(gone), /null|undefined/);
});
