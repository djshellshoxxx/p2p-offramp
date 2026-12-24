import test from 'node:test';
import assert from 'node:assert/strict';
import { confirmManualRisk } from '../../../scripts/lib/localnet-manual-risk.mjs';
import { world, until } from './support/localnet-resumption-fixture.mjs';

const LIMIT = 8;
const archive = tradeId => ({ type: 'trade.archive', tradeId, confirmed: true });
const byId = (party, id) => party.snapshot.trades.find(trade => trade.id === id);
const offer = sessionId => ({ type: 'review.prepare', action: 'offer', sessionId, fiatMinorUnits: '1000', fiatScale: 2, paymentInstructions: 'Synthetic' });
async function take({ seller, buyer }) {
  const adverts = new Set(buyer.snapshot.ads.map(ad => ad.key)), earlier = new Set(seller.snapshot.sessions.map(session => session.id));
  await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '1000', currency: 'USD' });
  const next = () => buyer.snapshot.ads.find(ad => !adverts.has(ad.key));
  await until(next, 'new advert');
  await buyer.command({ type: 'ad.take', adKey: next().key });
  const session = () => seller.snapshot.sessions.find(item => !earlier.has(item.id));
  await until(session, 'new session');
  const { id } = session();
  await seller.command({ type: 'session.select', sessionId: id });
  return id;
}
/** Both profiles hold eight unfunded trades whose acceptance deadline has passed. */
async function full(t) {
  const w = await world(t), ids = [];
  for (let index = 0; index < LIMIT; index++) {
    await w.seller.command(offer(await take(w)));
    await w.seller.command(confirmManualRisk(w.seller.snapshot.review, 'seller'));
    const { id } = w.seller.snapshot.trades.find(trade => !ids.includes(trade.id));
    await until(() => byId(w.buyer, id), 'offer'); ids.push(id); w.chain.now += 1000;
  }
  assert.deepEqual(w.seller.snapshot.tradeCapacity, { used: LIMIT, limit: LIMIT });
  assert.deepEqual(w.buyer.snapshot.tradeCapacity, { used: LIMIT, limit: LIMIT });
  return { ...w, ids };
}
const state = (party, id) => party.snapshot.sessions.find(session => session.id === id)?.state;

test('a full seller profile refuses a new offer before any wallet prompt or exchange change', async t => {
  const w = await full(t), { seller, buyer, chain, hub, ids } = w, sessionId = await take(w);
  const before = { ...chain.counts }, calls = seller.external.calls.length, events = hub.events.length;
  const result = await seller.command(offer(sessionId), false);
  assert.equal(result.code, 'LIMIT_EXCEEDED');
  assert.equal(seller.snapshot.review, null);
  assert.equal(state(seller, sessionId), 'taken');
  assert.deepEqual(chain.counts, before); assert.equal(hub.events.length, events);
  assert.equal(seller.external.calls.slice(calls).some(call => /^eth_(sign|send)/.test(call.method)), false);
  assert.equal(byId(buyer, ids[0]) !== undefined, true);
  // The same negotiation continues once a slot is free.
  await seller.command(archive(ids[0]));
  await seller.command(offer(sessionId));
  await seller.command(confirmManualRisk(seller.snapshot.review, 'seller'));
  assert.equal(state(seller, sessionId), 'offered');
  assert.equal(seller.snapshot.tradeCapacity.used, LIMIT);
});

test('a full buyer profile refuses an inbound offer cleanly, keeps draining, and can accept after archiving', async t => {
  const w = await full(t), { seller, buyer, chain, ids } = w;
  await seller.command(archive(ids[0]));
  const sessionId = await take(w);
  await seller.command(offer(sessionId));
  // Queue the offer and a later chat message in one inbox pass.
  let release; const gate = new Promise(resolve => { release = resolve; });
  let gated = true;
  const request = buyer.external.request;
  buyer.external.request = async input => { if (gated) await gate; return request(input); };
  const refreshing = buyer.controller.dispatch({ type: 'refresh' });
  await seller.command(confirmManualRisk(seller.snapshot.review, 'seller'));
  await seller.command({ type: 'chat.send', tradeId: ids[1], text: 'Sent after the refused offer' });
  gated = false; release();
  assert.equal((await refreshing).ok, true);
  await until(() => byId(buyer, ids[1]).chat.length === 1, 'the message behind the refused offer');
  assert.equal(buyer.snapshot.error, 'LIMIT_EXCEEDED');
  assert.equal(buyer.snapshot.trades.length, LIMIT);
  assert.equal(state(buyer, sessionId), 'offered');

  const before = { ...chain.counts };
  assert.equal((await buyer.command({ type: 'review.prepare', action: 'accept', sessionId }, false)).code, 'LIMIT_EXCEEDED');
  assert.equal(buyer.snapshot.review, null);
  assert.deepEqual(chain.counts, before);
  assert.equal(state(buyer, sessionId), 'offered');

  await buyer.command(archive(ids[0]));
  await buyer.command({ type: 'review.prepare', action: 'accept', sessionId });
  await buyer.command(confirmManualRisk(buyer.snapshot.review, 'buyer'));
  const { tradeId } = buyer.snapshot.sessions.find(session => session.id === sessionId);
  await until(() => byId(seller, tradeId)?.peerAcceptance === 'both-verified', 'acceptance');
  assert.equal(buyer.snapshot.tradeCapacity.used, LIMIT);
});

test('a full profile can still accept terms it already saved, and capacity is hidden while locked', async t => {
  const w = await world(t), { seller, buyer } = w;
  let last;
  for (let index = 0; index < LIMIT; index++) {
    last = await take(w);
    await seller.command(offer(last));
    await seller.command(confirmManualRisk(seller.snapshot.review, 'seller'));
    await until(() => buyer.snapshot.trades.length === index + 1, 'offer');
    if (index < LIMIT - 1) w.chain.now += 1000;
  }
  await buyer.command({ type: 'review.prepare', action: 'accept', sessionId: last });
  await buyer.command(confirmManualRisk(buyer.snapshot.review, 'buyer'));
  await until(() => seller.snapshot.trades.at(-1).peerAcceptance === 'both-verified', 'acceptance');
  await buyer.command({ type: 'profile.lock' });
  assert.equal(buyer.snapshot.tradeCapacity, undefined);
});
