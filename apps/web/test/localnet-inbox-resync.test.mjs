import test from 'node:test';
import assert from 'node:assert/strict';
import { confirmManualRisk } from '../../../scripts/lib/localnet-manual-risk.mjs';
import { createGiftWrap, createLocalNobleNostrProvider, createSeal, createUnsignedEvent } from '../../../packages/nostr-crypto/index.ts';
import { PASS, negotiate, until, world } from './support/localnet-resumption-fixture.mjs';

// Real encrypted controllers and signed wraps over the in-memory relay/RPC fixture. No browser or chain claim.
const settle = () => new Promise(resolve => setTimeout(resolve, 100));
/** A second seller whose gift-wrap REQs are recorded; the fixture's own seller stays idle. */
async function watched(t) {
  const w = await world(t), connect = w.hub.connect, requests = [];
  w.hub.connect = () => {
    const socket = connect(), send = socket.send;
    socket.send = text => { const frame = JSON.parse(text); if (frame[0] === 'REQ' && frame[2].kinds.includes(1059)) requests.push(frame[1]); send(text); };
    return socket;
  };
  const seller = await w.party(0);
  await seller.command({ type: 'profile.create', passphrase: PASS });
  await seller.command({ type: 'wallet.connect' });
  return { ...w, seller, requests };
}
const accept = async ({ buyer }) => {
  await buyer.command({ type: 'review.prepare', action: 'accept', sessionId: buyer.snapshot.sessions[0].id });
  await buyer.command(confirmManualRisk(buyer.snapshot.review, 'buyer'));
};
/** Every seller RPC fails while `down`, exactly like an unreachable node: the peer verifier reports UNAVAILABLE. */
function outage({ seller }) {
  const request = seller.external.request, state = { down: false, refused: 0 };
  seller.external.request = async args => { if (state.down) { state.refused++; throw new Error('Synthetic RPC outage'); } return request(args); };
  return state;
}

test('an accept refused during an RPC outage is processed after the relay replays it, without signing or resending', async t => {
  const w = await watched(t), { seller, buyer, chain, hub, requests } = w;
  await negotiate(w, { complete: false });
  const rpc = outage(w); rpc.down = true;
  await accept(w);
  await until(() => rpc.refused > 0 && seller.snapshot.phase === 'ready', 'accept refused');
  assert.equal(seller.snapshot.sessions[0].state, 'offered');
  assert.equal(requests.length, 1);
  rpc.down = false;
  const before = { ...chain.counts }, published = hub.events.length;
  await until(() => seller.snapshot.trades[0].peerAcceptance === 'both-verified', 'accept recovered');
  assert.equal(seller.snapshot.sessions[0].state, 'accepted');
  assert.equal(requests.length, 2);
  assert.notEqual(requests[0], requests[1], 'the replay needs a new subscription id');
  await settle();
  assert.equal(seller.snapshot.trades.length, 1);
  assert.equal(seller.snapshot.relay, 'open');
  assert.equal(buyer.snapshot.trades[0].peerAcceptance, 'both-verified');
  assert.deepEqual(chain.counts, before);
  assert.equal(hub.events.length, published);
});

test('a kept accept survives a relay that no longer stores it', async t => {
  const w = await watched(t), { seller, hub } = w;
  await negotiate(w, { complete: false });
  const rpc = outage(w); rpc.down = true;
  await accept(w);
  await until(() => rpc.refused > 0 && seller.snapshot.phase === 'ready');
  hub.events.length = 0; rpc.down = false;
  await until(() => seller.snapshot.trades[0].peerAcceptance === 'both-verified', 'kept accept processed');
});

test('a replayed accept cannot reopen a session cancelled while it waited', async t => {
  const w = await watched(t), { seller, chain, requests } = w;
  await negotiate(w, { complete: false });
  const session = seller.snapshot.sessions[0], rpc = outage(w); rpc.down = true;
  await accept(w);
  await until(() => rpc.refused > 0 && seller.snapshot.phase === 'ready');
  rpc.down = false;
  await seller.command({ type: 'session.cancel', sessionId: session.id, endId: session.endId, tradeId: session.tradeId });
  const before = { ...chain.counts };
  await until(() => requests.length === 2, 'replay requested');
  await settle();
  assert.equal(seller.snapshot.sessions[0].state, 'cancelled');
  assert.equal(seller.snapshot.trades[0].peerAcceptance, 'withdrawn');
  assert.equal(seller.snapshot.trades[0].canFund, false);
  assert.deepEqual(chain.counts, before);
});

test('retries of one refused wrap are bounded, then the relay state shows it, and a lock stops them', async t => {
  const w = await watched(t), { seller, requests, chain } = w;
  await negotiate(w, { complete: false });
  const rpc = outage(w); rpc.down = true;
  const before = chain.counts.signatures, real = globalThis.setTimeout, delays = [];
  // Only the recovery delays are shortened: a full run takes about two minutes.
  t.mock.method(globalThis, 'setTimeout', (work, ms, ...rest) => {
    const own = new Error().stack.includes('#resync'); if (own) delays.push(ms);
    return real(work, own ? ms / 200 : ms, ...rest);
  });
  await accept(w);
  await until(() => seller.snapshot.relay === 'degraded', 'visible notice');
  assert.equal(requests.length, 6, 'five reopens after the first subscription');
  assert.deepEqual(delays.slice(0, 4), [1000, 2000, 4000, 8000]);
  assert.ok(delays[4] > 55_000, 'a fifth reopen waits for the per-minute cap');
  await settle(); await settle();
  assert.equal(requests.length, 6);
  assert.equal(seller.snapshot.sessions[0].state, 'offered');
  assert.equal(seller.snapshot.trades[0].canFund, false);
  assert.equal(chain.counts.signatures, before + 2, 'only the buyer signed its one acceptance');
  await seller.controller.dispatch({ type: 'profile.lock' });
  assert.equal(seller.snapshot.relay, 'closed');
  await settle();
  assert.equal(requests.length, 6);
});

test('a 100-wrap replay larger than the inbox loses nothing', { timeout: 60_000 }, async t => {
  const w = await watched(t), { seller, buyer, hub, chain, requests } = w, tradeId = await negotiate(w);
  const { profileId, publicKey } = seller.snapshot, provider = createLocalNobleNostrProvider(), stranger = await provider.generate();
  await seller.command({ type: 'profile.lock' });
  hub.events.length = 0;
  const junk = async index => {
    const rumor = createUnsignedEvent(stranger.publicKey, { kind: 14, created_at: chain.now, tags: [['p', publicKey]], content: `synthetic ${index}` });
    return createGiftWrap(await createSeal(rumor, stranger.secretKey, publicKey, provider, chain.now), publicKey, provider, chain.now);
  };
  const texts = [];
  for (let index = 1; index <= 100; index++) {
    if (index % 20) hub.events.push(await junk(index));
    else { texts.push(`message ${index}`); await buyer.command({ type: 'chat.send', tradeId, text: texts.at(-1) }); }
  }
  assert.equal(hub.events.filter(event => event.kind === 1059).length, 100);
  const before = { ...chain.counts };
  await seller.command({ type: 'profile.unlock', profileId, passphrase: PASS });
  await until(() => seller.snapshot.trades[0].chat.length === texts.length, 'all messages after the overflow');
  assert.deepEqual(seller.snapshot.trades[0].chat.map(message => message.text), texts);
  assert.ok(requests.length >= 3, 'the first unlock overflowed and reopened');
  const reopened = requests.length;
  await new Promise(resolve => setTimeout(resolve, 2500));
  assert.equal(requests.length, reopened, 'a completed replay stops');
  assert.equal(seller.snapshot.relay, 'open');
  assert.equal(seller.snapshot.trades[0].chat.length, texts.length, 'replayed messages are not applied twice');
  assert.deepEqual(chain.counts, before);
});
