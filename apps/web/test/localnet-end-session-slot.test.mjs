import test from 'node:test';
import assert from 'node:assert/strict';
import { PASS, world, negotiate, until } from './support/localnet-resumption-fixture.mjs';

// A finished publish keeps its pool slot until the socket reports its close. Here one party's socket can delay that report,
// so a manual end meets a pool that cannot send yet. Ending is final, so it must not happen before it can be sent.
const end = (session, type = 'session.cancel') => ({ type, sessionId: session.id, endId: session.endId, tradeId: session.tradeId });

/** The fixture world with party `index` replaced by one whose socket closes are reported only on `release` while `gate.hold`. */
async function heldWorld(t, index) {
  const w = await world(t), { hub } = w, memory = hub.connect, gate = { hold: false, closes: [],
    release() { gate.hold = false; for (const close of gate.closes.splice(0)) close(); } };
  (index === 0 ? w.seller : w.buyer).close();
  hub.connect = () => {
    const socket = memory();
    return new Proxy(socket, { set(target, name, handler) {
      target[name] = name !== 'onclose' || !handler ? handler
        : event => { if (gate.hold) gate.closes.push(() => handler(event)); else handler(event); };
      return true;
    }, get(target, name) { const found = target[name]; return typeof found === 'function' ? found.bind(target) : found; } });
  };
  const party = await w.party(index); hub.connect = memory;
  await party.command({ type: 'profile.create', passphrase: PASS });
  await party.command({ type: 'wallet.connect' });
  return { ...w, gate, [index === 0 ? 'seller' : 'buyer']: party };
}
async function select(party) {
  await party.command({ type: 'session.select', sessionId: party.snapshot.sessions[0].id });
  return party.snapshot.sessions[0];
}
async function takenWithoutSlot(t) {
  const w = await heldWorld(t, 0), { seller, buyer, gate } = w;
  gate.hold = true;
  await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '1000', currency: 'USD' });
  await until(() => buyer.snapshot.ads.length === 1);
  await buyer.command({ type: 'ad.take', adKey: buyer.snapshot.ads[0].key });
  await until(() => seller.snapshot.sessions.length === 1);
  await until(() => gate.closes.length === 1, 'the advert socket is still closing');
  return { ...w, session: await select(seller) };
}

test('a manual cancel waits for the previous publish to free its slot, then is delivered once', async t => {
  const { seller, buyer, hub, chain, gate, session } = await takenWithoutSlot(t);
  const events = hub.events.length, before = { ...chain.counts };
  const pending = seller.controller.dispatch(end(session));
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(seller.snapshot.phase, 'working');
  assert.equal(seller.snapshot.sessions[0].state, 'taken', 'nothing is final while it cannot be sent');
  assert.equal(hub.events.length, events);
  gate.release();
  const result = await pending;
  assert.equal(result.ok, true, result.code);
  assert.equal(result.snapshot.sessions[0].state, 'cancelled');
  await until(() => buyer.snapshot.sessions[0].state === 'cancelled', 'buyer receives the cancel');
  assert.equal(hub.events.length, events + 1);
  assert.deepEqual(chain.counts, before);
});

test('without a slot a manual cancel ends nothing, is reported once, and the user can cancel again later', { timeout: 60_000 }, async t => {
  const { seller, buyer, hub, chain, gate, session } = await takenWithoutSlot(t);
  const events = hub.events.length, before = { ...chain.counts };
  const result = await seller.command(end(session), false);
  assert.equal(result.code, 'NEGOTIATION_END_NOT_SENT');
  assert.equal(result.snapshot.sessions[0].state, 'taken');
  assert.equal(result.snapshot.sessions[0].endId, session.endId, 'the same negotiation can still be ended');
  gate.release();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(hub.events.length, events, 'nothing is sent later on its own');
  await seller.command(end(session));
  await until(() => buyer.snapshot.sessions[0].state === 'cancelled', 'buyer receives the later cancel');
  assert.equal(hub.events.length, events + 1);
  assert.deepEqual(chain.counts, before);
});

test('without a slot a rejection of offered terms tombstones nothing', { timeout: 60_000 }, async t => {
  const w = await heldWorld(t, 1), { seller, buyer, hub, chain, gate } = w;
  gate.hold = true;
  await negotiate(w, { complete: false });
  await until(() => gate.closes.length === 1, 'the take socket is still closing');
  const session = await select(buyer), events = hub.events.length, before = { ...chain.counts };
  const result = await buyer.command(end(session, 'session.reject'), false);
  assert.equal(result.code, 'NEGOTIATION_END_NOT_SENT');
  assert.equal(result.snapshot.sessions[0].state, 'offered');
  assert.equal(result.snapshot.trades[0].peerAcceptance, 'seller-verified');
  assert.equal(hub.events.length, events);
  gate.release();
  await buyer.command(end(session, 'session.reject'));
  await until(() => seller.snapshot.trades[0].peerAcceptance === 'withdrawn', 'seller receives the later rejection');
  assert.deepEqual(chain.counts, before);
});

test('funding that appears while the end waits for a slot still vetoes it', async t => {
  const w = await heldWorld(t, 0), { seller, hub, chain, gate } = w;
  const id = await negotiate(w, { complete: false });
  // Occupy the slot with a further advert, whose socket keeps closing.
  gate.hold = true;
  await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '2000', currency: 'USD' });
  await until(() => gate.closes.length === 1);
  const session = seller.snapshot.sessions[0], trade = seller.snapshot.trades[0], events = hub.events.length;
  const pending = seller.controller.dispatch(end(session));
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(seller.snapshot.phase, 'working');
  chain.escrows.set(id, '0x' + [trade.seller, trade.escrowExpirySeconds, 1, trade.buyer, 0, trade.amountBaseUnits]
    .map(value => BigInt(value).toString(16).padStart(64, '0')).join(''));
  gate.release();
  const result = await pending;
  assert.equal(result.code, 'SESSION_CHANGED');
  assert.equal(result.snapshot.sessions[0].state, 'offered');
  assert.equal(hub.events.length, events);
});

test('a lock during the wait for a slot ends nothing and sends nothing', async t => {
  const { seller, buyer, hub, gate, session } = await takenWithoutSlot(t), events = hub.events.length;
  const pending = seller.controller.dispatch(end(session));
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(seller.snapshot.phase, 'working');
  await seller.controller.dispatch({ type: 'profile.lock' });
  const result = await pending; gate.release();
  assert.equal(result.code, 'LOCKED');
  assert.equal(hub.events.length, events);
  assert.equal(buyer.snapshot.sessions[0].state, 'taken');
});
