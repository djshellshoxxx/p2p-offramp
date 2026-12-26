import test from 'node:test';
import assert from 'node:assert/strict';
import { CandidatePeerReplayLedger } from '../../../packages/wallet/localnet.ts';
import { confirmManualRisk } from '../../../scripts/lib/localnet-manual-risk.mjs';
import { PASS, world, negotiate, until } from './support/localnet-resumption-fixture.mjs';

/** Fail relay publications while `down`. Records the exact event of every attempt; `kept` also stores it, as a lost ACK would. */
function flaky(hub) {
  const push = hub.events.push.bind(hub.events), link = { down: true, kept: false, attempts: [] };
  hub.events.push = event => {
    link.attempts.push(structuredClone(event));
    if (!link.down) return push(event);
    if (link.kept) push(event);
    throw new Error('Synthetic relay failure');
  };
  return link;
}
const held = party => party.snapshot.sessions.find(session => session.deliveryPending);
const retry = session => ({ type: 'delivery.retry', sessionId: session.id, rumorId: session.deliveryPending.rumorId });
async function taken({ seller, buyer }) {
  await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '1000', currency: 'USD' });
  await until(() => buyer.snapshot.ads.length === 1);
  await buyer.command({ type: 'ad.take', adKey: buyer.snapshot.ads[0].key });
  await until(() => seller.snapshot.sessions.length === 1);
  await seller.command({ type: 'session.select', sessionId: seller.snapshot.sessions[0].id });
}
/** The seller signs an offer that no relay acknowledges. */
async function undeliveredOffer(w, link = flaky(w.hub)) {
  const { seller, chain } = w, sessionId = seller.snapshot.sessions[0].id;
  await seller.command({ type: 'review.prepare', action: 'offer', sessionId, fiatMinorUnits: '1000', fiatScale: 2, paymentInstructions: 'Synthetic' });
  const refused = await seller.command(confirmManualRisk(seller.snapshot.review, 'seller'), false);
  assert.equal(refused.code, 'RELAY_ACK_UNKNOWN');
  const session = held(seller);
  assert.equal(session.state, 'offered');
  assert.match(session.deliveryPending.rumorId, /^[0-9a-f]{64}$/);
  return { link, session, before: { ...chain.counts } };
}

test('an undelivered offer is republished byte for byte on request and reaches the buyer without a signature or send', async t => {
  const w = await world(t), { seller, buyer, chain } = w;
  await taken(w);
  const { link, session, before } = await undeliveredOffer(w);
  assert.equal(buyer.snapshot.sessions[0].state, 'taken');
  await seller.command({ type: 'refresh' });
  assert.equal(link.attempts.length, 1, 'nothing republishes on its own');
  link.down = false;
  const calls = seller.external.calls.length;
  await seller.command(retry(session));
  assert.equal(seller.external.calls.length, calls, 'no wallet or chain request at all');
  await until(() => buyer.snapshot.sessions[0].state === 'offered');
  assert.equal(link.attempts.length, 2);
  assert.deepEqual(link.attempts[1], link.attempts[0], 'identical event, same id and signature');
  assert.equal(held(seller), undefined);
  assert.equal((await seller.command(retry(session), false)).code, 'DELIVERY_RETRY_UNAVAILABLE');
  assert.equal(link.attempts.length, 2);
  assert.deepEqual(chain.counts, before);
});

test('an undelivered take and an undelivered acceptance can each be delivered by an explicit retry', async t => {
  const w = await world(t), { seller, buyer, chain, hub } = w;
  await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '1000', currency: 'USD' });
  await until(() => buyer.snapshot.ads.length === 1);
  const link = flaky(hub);
  assert.equal((await buyer.command({ type: 'ad.take', adKey: buyer.snapshot.ads[0].key }, false)).code, 'RELAY_ACK_UNKNOWN');
  assert.equal(held(buyer).state, 'taken');
  link.down = false;
  await buyer.command(retry(held(buyer)));
  await until(() => seller.snapshot.sessions.length === 1);
  const sessionId = seller.snapshot.sessions[0].id;
  await seller.command({ type: 'session.select', sessionId });
  await seller.command({ type: 'review.prepare', action: 'offer', sessionId, fiatMinorUnits: '1000', fiatScale: 2, paymentInstructions: 'Synthetic' });
  await seller.command(confirmManualRisk(seller.snapshot.review, 'seller'));
  await until(() => buyer.snapshot.sessions[0].state === 'offered' && buyer.snapshot.phase === 'ready');
  await buyer.command({ type: 'review.prepare', action: 'accept', sessionId });
  link.down = true;
  assert.equal((await buyer.command(confirmManualRisk(buyer.snapshot.review, 'buyer'), false)).code, 'RELAY_ACK_UNKNOWN');
  const session = held(buyer), before = { ...chain.counts };
  assert.equal(session.state, 'accepted');
  assert.equal(session.endId, null, 'an accepted session cannot be cancelled, so retry is the only way forward');
  link.down = false;
  await buyer.command(retry(session));
  await until(() => seller.snapshot.trades[0].peerAcceptance === 'both-verified');
  assert.deepEqual(link.attempts.at(-1), link.attempts.at(-2));
  assert.equal(before.sends, 0);
  assert.deepEqual(chain.counts, before);
});

test('retry after only the acknowledgement was lost is harmless', async t => {
  const w = await world(t), { seller, buyer, chain, hub } = w;
  await taken(w);
  const link = flaky(hub); link.kept = true;
  const { session, before } = await undeliveredOffer(w, link);
  link.down = false;
  await seller.command(retry(session));
  await until(() => buyer.snapshot.sessions[0].state === 'offered' && buyer.snapshot.trades.length > 0);
  assert.equal(hub.events.filter(event => event.id === link.attempts[0].id).length, 2, 'the relay saw the same event twice');
  assert.equal(buyer.snapshot.trades.length, 1);
  assert.deepEqual(chain.counts, before);
});

test('the attempt budget counts publications only and never renews itself', async t => {
  const w = await world(t), { seller, chain } = w;
  await taken(w);
  const { link, session, before } = await undeliveredOffer(w), budget = session.deliveryPending.retriesLeft;
  assert.ok(budget >= 1 && budget <= 10);
  for (const wrong of [{ rumorId: '00'.repeat(32) }, { sessionId: 'unknown' }])
    assert.equal((await seller.command({ ...retry(session), ...wrong }, false)).code, 'DELIVERY_RETRY_UNAVAILABLE');
  assert.equal(held(seller).deliveryPending.retriesLeft, budget, 'a refused command costs nothing');
  for (let left = budget - 1; left >= 0; left--) {
    assert.equal((await seller.command(retry(session), false)).code, 'RELAY_ACK_UNKNOWN');
    assert.equal(held(seller).deliveryPending.retriesLeft, left);
  }
  link.down = false;
  assert.equal((await seller.command(retry(session), false)).code, 'DELIVERY_RETRY_UNAVAILABLE');
  assert.equal(link.attempts.length, budget + 1);
  assert.equal(new Set(link.attempts.map(event => JSON.stringify(event))).size, 1);
  assert.deepEqual(chain.counts, before);
});

test('a cancelled negotiation refuses redelivery of its offer and never offers retry for the cancellation', async t => {
  const w = await world(t), { seller, buyer } = w;
  await taken(w);
  const { link, session } = await undeliveredOffer(w);
  const ended = await seller.command({ type: 'session.cancel', sessionId: session.id, endId: session.endId, tradeId: session.tradeId }, false);
  assert.equal(ended.code, 'NEGOTIATION_DELIVERY_UNKNOWN');
  assert.equal(held(seller), undefined);
  link.down = false;
  assert.equal((await seller.command(retry(session), false)).code, 'DELIVERY_RETRY_UNAVAILABLE');
  assert.equal(link.attempts.length, 2, 'one offer and one cancellation, nothing after');
  assert.equal(buyer.snapshot.sessions[0].state, 'taken');
});

test('a take superseded by a new request cannot be redelivered', async t => {
  const w = await world(t), { seller, buyer, hub } = w;
  await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '1000', currency: 'USD' });
  await until(() => buyer.snapshot.ads.length === 1);
  const link = flaky(hub), adKey = buyer.snapshot.ads[0].key;
  await buyer.command({ type: 'ad.take', adKey }, false);
  const first = held(buyer);
  await buyer.command({ type: 'session.select', sessionId: first.id });
  const selected = buyer.snapshot.sessions[0];
  await buyer.command({ type: 'session.cancel', sessionId: first.id, endId: selected.endId, tradeId: null }, false);
  link.down = false;
  await buyer.command({ type: 'ad.take', adKey });
  const attempts = link.attempts.length;
  assert.equal((await buyer.command(retry(first), false)).code, 'DELIVERY_RETRY_UNAVAILABLE');
  assert.equal(link.attempts.length, attempts);
});

test('a pending wallet review refuses redelivery until it is cancelled', async t => {
  const w = await world(t), { seller, buyer, chain, hub } = w;
  await negotiate(w, { complete: false });
  await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '2000', currency: 'USD' });
  await until(() => buyer.snapshot.ads.length === 2);
  const link = flaky(hub);
  await buyer.command({ type: 'ad.take', adKey: buyer.snapshot.ads.find(ad => ad.amountBaseUnits === '2000').key }, false);
  const session = held(buyer), other = buyer.snapshot.sessions.find(item => item.id !== session.id), before = { ...chain.counts };
  link.down = false;
  await buyer.command({ type: 'review.prepare', action: 'accept', sessionId: other.id });
  assert.equal((await buyer.command(retry(session), false)).code, 'REVIEW_PENDING');
  assert.ok(buyer.snapshot.review, 'the review is untouched');
  assert.equal(link.attempts.length, 1);
  await buyer.command({ type: 'review.cancel' });
  await buyer.command(retry(session));
  assert.equal(link.attempts.length, 2);
  assert.deepEqual(chain.counts, before);
});

test('a durable tombstone refuses redelivery and drops the held message', async t => {
  const w = await world(t), { seller } = w;
  await taken(w);
  const { link, session } = await undeliveredOffer(w), { status } = CandidatePeerReplayLedger.prototype;
  link.down = false;
  t.after(() => { CandidatePeerReplayLedger.prototype.status = status; });
  let asked = null;
  CandidatePeerReplayLedger.prototype.status = async function (...args) {
    asked = args[0];
    const result = await status.apply(this, args);
    return result.ok ? { ok: true, value: { ...result.value, tombstoned: true } } : result;
  };
  assert.equal((await seller.command(retry(session), false)).code, 'DELIVERY_RETRY_UNAVAILABLE');
  CandidatePeerReplayLedger.prototype.status = status;
  assert.equal(asked, session.tradeId);
  assert.equal(held(seller), undefined);
  assert.equal(link.attempts.length, 1);
});

test('an expired message is dropped for good', async t => {
  const w = await world(t), { seller, chain } = w;
  await taken(w);
  const { link, session } = await undeliveredOffer(w);
  link.down = false;
  chain.now += 899;
  assert.ok(held(seller));
  chain.now += 1;
  assert.equal(held(seller), undefined, 'the envelope lifetime is over');
  assert.equal((await seller.command(retry(session), false)).code, 'DELIVERY_RETRY_UNAVAILABLE');
  chain.now -= 900;
  assert.equal(held(seller), undefined, 'a clock that moves back does not revive it');
  assert.equal(link.attempts.length, 1);
});

test('lock and unlock clear the held message; nothing is persisted or republished', async t => {
  const w = await world(t), { seller, chain } = w;
  await taken(w);
  const { link, session, before } = await undeliveredOffer(w), { profileId } = seller.snapshot;
  link.down = false;
  await seller.command({ type: 'profile.lock' });
  assert.equal((await seller.command(retry(session), false)).code, 'LOCKED');
  await seller.command({ type: 'profile.unlock', profileId, passphrase: PASS });
  await until(() => seller.snapshot.phase === 'ready');
  assert.equal(held(seller), undefined);
  assert.equal((await seller.command(retry(session), false)).code, 'DELIVERY_RETRY_UNAVAILABLE');
  assert.equal(link.attempts.length, 1);
  assert.deepEqual(chain.counts, before);
});

test('an acknowledged negotiation never shows a pending delivery', async t => {
  const w = await world(t);
  await negotiate(w);
  for (const party of [w.seller, w.buyer]) assert.equal(party.snapshot.sessions[0].deliveryPending, null);
});
