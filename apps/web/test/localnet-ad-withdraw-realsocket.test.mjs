import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { world, until } from './support/localnet-resumption-fixture.mjs';
import { DELETION_KIND } from '../../../packages/relay/index.ts';

// Actual controllers over Node's native WebSocket and a loopback server. A native socket reports its close in a later task,
// so the pool's slot of one publish is still taken when the next publish starts. The in-memory fixture hides that.
const GIFT_WRAP_KIND = 1059;
const withdraw = ad => ({ type: 'ad.withdraw', adKey: ad.key, eventId: ad.withdrawEventId });
const states = party => party.snapshot.sessions.map(session => session.state);

/** The fixture world with two new parties whose sockets are native. `wrap` may replace a seller socket before the pool owns it. */
async function nativeWorld(t, wrap = socket => socket) {
  const w = await world(t), { hub } = w, memory = hub.connect;
  w.seller.close(); w.buyer.close();
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise(resolve => server.on('listening', resolve));
  t.after(() => { for (const client of server.clients) client.terminate(); server.close(); });
  server.on('connection', client => {
    const peer = memory(), queued = []; let open = false;
    peer.onopen = () => { open = true; for (const text of queued) peer.send(text); };
    peer.onmessage = event => client.send(event.data);
    client.on('message', data => { if (open) peer.send(String(data)); else queued.push(String(data)); });
    client.on('close', () => peer.close());
  });
  const url = `ws://127.0.0.1:${server.address().port}`, parties = [];
  for (const [index, connect] of [[0, () => wrap(new WebSocket(url))], [1, () => new WebSocket(url)]]) {
    hub.connect = connect; parties.push(await w.party(index));
  }
  hub.connect = memory;
  for (const party of parties) {
    await party.command({ type: 'profile.create', passphrase: 'public synthetic native socket passphrase' });
    await party.command({ type: 'wallet.connect' });
    await until(() => party.snapshot.relay === 'open', 'native relay socket');
  }
  return { ...w, seller: parties[0], buyer: parties[1] };
}
/** Slots of earlier publishes are free again, so only the withdrawal's own sockets matter. */
const settle = () => new Promise(resolve => setTimeout(resolve, 150));
async function takenAd({ seller, buyer }, takes = 1) {
  await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '1000', currency: 'USD' });
  await until(() => buyer.snapshot.ads.length === 1, 'advert');
  await buyer.command({ type: 'ad.take', adKey: buyer.snapshot.ads[0].key });
  await until(() => seller.snapshot.sessions.length === takes, 'take');
  await settle();
}

test('over native sockets a withdrawal delivers the private cancel, so the buyer sees the end', async t => {
  const w = await nativeWorld(t), { seller, buyer, hub, chain } = w;
  await takenAd(w);
  const events = hub.events.length, before = { ...chain.counts };
  await seller.command(withdraw(seller.snapshot.ads[0]));
  assert.deepEqual(hub.events.slice(events).map(event => event.kind), [DELETION_KIND, GIFT_WRAP_KIND]);
  assert.deepEqual(states(seller), ['cancelled']);
  await until(() => states(buyer)[0] === 'cancelled', 'buyer receives the cancel');
  assert.deepEqual(chain.counts, before);
});

test('over native sockets every unanswered take of the withdrawn ad gets its own cancel', async t => {
  const w = await nativeWorld(t), { seller, buyer, hub, party } = w;
  await takenAd(w);
  const third = await party(1);
  await third.command({ type: 'profile.create', passphrase: 'public synthetic third party passphrase' });
  await third.command({ type: 'wallet.connect' });
  await until(() => third.snapshot.ads.length === 1, 'advert for the third party');
  await third.command({ type: 'ad.take', adKey: third.snapshot.ads[0].key });
  await until(() => seller.snapshot.sessions.length === 2, 'second take'); await settle();
  const events = hub.events.length;
  await seller.command(withdraw(seller.snapshot.ads[0]));
  assert.deepEqual(hub.events.slice(events).map(event => event.kind), [DELETION_KIND, GIFT_WRAP_KIND, GIFT_WRAP_KIND]);
  await until(() => states(buyer)[0] === 'cancelled' && states(third)[0] === 'cancelled', 'both buyers receive their cancel');
});

test('without a free socket the takes stay open and are reported once, and the seller can end them by hand later', { timeout: 60_000 }, async t => {
  // The peer never finishes the close handshake of the deletion socket: the close event waits for `release`.
  let hold = false; const held = [];
  const w = await nativeWorld(t, socket => {
    const face = { onopen: null, onmessage: null, onclose: null, onerror: null, send: text => socket.send(text), close: () => socket.close() };
    for (const name of ['onopen', 'onmessage', 'onerror']) socket[name] = event => face[name]?.(event);
    socket.onclose = event => { if (hold) held.push(() => face.onclose?.(event)); else face.onclose?.(event); };
    return face;
  }), { seller, buyer, hub } = w;
  await takenAd(w);
  const events = hub.events.length; hold = true;
  const result = await seller.command(withdraw(seller.snapshot.ads[0]), false);
  assert.equal(result.code, 'NEGOTIATION_STILL_OPEN');
  assert.deepEqual(hub.events.slice(events).map(event => event.kind), [DELETION_KIND]);
  assert.deepEqual(states(seller), ['taken'], 'the final local end is not committed without a way to send it');
  assert.deepEqual(result.snapshot.ads, []);
  assert.equal(held.length, 1); hold = false; held.pop()();
  await settle();
  assert.equal(hub.events.length, events + 1, 'nothing is sent later on its own');
  const sessionId = seller.snapshot.sessions[0].id;
  await seller.command({ type: 'session.select', sessionId });
  const { endId } = seller.snapshot.sessions[0];
  await seller.command({ type: 'session.cancel', sessionId, endId, tradeId: null });
  await until(() => states(buyer)[0] === 'cancelled', 'buyer receives the manual cancel');
});

test('one unconfirmed cancel and one take left open are reported as both, not as every negotiation ended', { timeout: 60_000 }, async t => {
  // The first private cancel is lost while sending, and its socket never reports the close, so the second take gets no slot.
  let armed = false, hold = false; const held = [];
  const w = await nativeWorld(t, socket => {
    const face = { onopen: null, onmessage: null, onclose: null, onerror: null, close: () => socket.close(), send(text) {
      if (armed && JSON.parse(text)[1]?.kind === GIFT_WRAP_KIND) { hold = true; throw new Error('Synthetic send failure'); }
      socket.send(text);
    } };
    for (const name of ['onopen', 'onmessage', 'onerror']) socket[name] = event => face[name]?.(event);
    socket.onclose = event => { if (hold) held.push(() => face.onclose?.(event)); else face.onclose?.(event); };
    return face;
  }), { seller, hub, party } = w;
  await takenAd(w);
  const third = await party(1);
  await third.command({ type: 'profile.create', passphrase: 'public synthetic third party passphrase' });
  await third.command({ type: 'wallet.connect' });
  await until(() => third.snapshot.ads.length === 1, 'advert for the third party');
  await third.command({ type: 'ad.take', adKey: third.snapshot.ads[0].key });
  await until(() => seller.snapshot.sessions.length === 2, 'second take'); await settle();
  const events = hub.events.length; armed = true;
  const result = await seller.command(withdraw(seller.snapshot.ads[0]), false);
  assert.deepEqual(states(seller).sort(), ['cancelled', 'taken']);
  assert.equal(result.code, 'NEGOTIATION_PARTLY_OPEN');
  assert.deepEqual(hub.events.slice(events).map(event => event.kind), [DELETION_KIND]);
});
