import test from 'node:test';
import assert from 'node:assert/strict';
import { createRelayPool, POOL_LIMITS } from '../src/pool.ts';
import { startFakeRelay } from './support/fake-relay.mjs';
import { AD_KIND, FAST, loopbackRelayFixture, makeBroker, memoryNetwork, NOW, sellerCrypto, signedAd, until, wait } from './support/harness.mjs';

// A relay replays stored events right after REQ. Those frames are bounded by the subscription's own `limit` and must
// all arrive, while a flood past that limit, duplicates and post-EOSE traffic stay under the per-relay bucket.
const filter = (limit = 50) => ({ kinds: [AD_KIND], '#t': ['p2p-offramp-ad-v1'], since: NOW - 3600, limit });
const fake = i => ({ id: i.toString(16).padStart(64, '0'), pubkey: 'b'.repeat(64), created_at: NOW, kind: AD_KIND,
  tags: [['t', 'p2p-offramp-ad-v1']], content: '', sig: 'c'.repeat(128) });
const stateOf = (pool, id) => pool.status().find(s => s.endpointId === id);

function harness(relayIds = ['relay-a']) {
  const net = memoryNetwork(), { broker } = makeBroker({ endpoints: relayIds });
  const state = { clock: 0, verified: 0 };
  const pool = createRelayPool({ broker, relays: relayIds.map(endpointId => ({ endpointId, url: 'wss://fixture.example/' })),
    verifier: { verifyEvent: () => { state.verified++; return true; } }, connect: net.connector, nowSeconds: () => NOW, clock: () => state.clock, timing: FAST });
  const recorder = () => { const events = [], eose = []; return { events, eose, handlers: { onEvent: e => { events.push(e.id); }, onEose: id => { eose.push(id); } } }; };
  const frame = (socket, subId, event) => socket.deliver(JSON.stringify(['EVENT', subId, event]));
  const eose = (socket, subId) => socket.deliver(JSON.stringify(['EOSE', subId]));
  return { net, pool, state, recorder, frame, eose };
}

test('a stored-history burst of 50 events from a real relay socket is delivered once each, followed by EOSE', async () => {
  const stored = [];
  for (let i = 0; i < 50; i++) stored.push(await signedAd({ orderId: i.toString(16).padStart(64, '0') }));
  const fakeRelay = await startFakeRelay(); fakeRelay.events.push(...stored);
  const fixture = loopbackRelayFixture([fakeRelay]);
  const pool = createRelayPool({ broker: makeBroker({ endpointURLs: fixture.endpointURLs }).broker, relays: fixture.relays, connect: fixture.connect,
    verifier: sellerCrypto, timing: FAST, nowSeconds: () => NOW });
  try {
    const ids = []; let eose = 0;
    assert.equal(pool.subscribe([filter(50)], { onEvent: e => { ids.push(e.id); }, onEose: () => { eose++; } }).ok, true);
    await until(() => eose === 1);
    assert.equal(ids.length, 50, 'every stored event arrives, not just the burst bucket');
    assert.deepEqual([...new Set(ids)].sort(), stored.map(e => e.id).sort());
    assert.equal(stateOf(pool, 'relay-a').state, 'open');
    assert.equal(stateOf(pool, 'relay-a').penalty, 0);
  } finally { pool.close(); await fakeRelay.stop(); }
});

test('a 50-event history burst and its EOSE are all delivered once with no penalty (deterministic clock)', async () => {
  const { net, pool, recorder, frame, eose } = harness();
  try {
    const rec = recorder(), sub = pool.subscribe([filter(50)], rec.handlers).value;
    await until(() => stateOf(pool, 'relay-a').state === 'open');
    for (let i = 0; i < 50; i++) frame(net.sockets[0], sub.id, fake(i));
    eose(net.sockets[0], sub.id);
    assert.equal(rec.events.length, 50);
    assert.equal(new Set(rec.events).size, 50);
    assert.deepEqual(rec.eose, ['relay-a'], 'EOSE sent behind the burst is not shed');
    assert.equal(stateOf(pool, 'relay-a').penalty, 0);
    assert.equal(stateOf(pool, 'relay-a').state, 'open');
  } finally { pool.close(); }
});

test('a 200-event flood past the subscription limit is bounded by that limit, then the bucket still applies', async () => {
  const { net, pool, state, recorder, frame } = harness();
  try {
    const rec = recorder(), sub = pool.subscribe([filter(50)], rec.handlers).value;
    await until(() => stateOf(pool, 'relay-a').state === 'open');
    for (let i = 0; i < 200; i++) frame(net.sockets[0], sub.id, fake(i));
    assert.equal(rec.events.length, 50, 'burst bucket plus allowance never exceed the sub limit before EOSE');
    assert.equal(stateOf(pool, 'relay-a').penalty, 0, 'over-limit frames are shed, not penalized');
    assert.equal(stateOf(pool, 'relay-a').state, 'open');
    frame(net.sockets[0], sub.id, fake(1000));
    assert.equal(rec.events.length, 50, 'no tokens and no allowance left: the next frame is shed');
    state.clock += 600; // refills 1.2 tokens: the ordinary bucket path still admits traffic
    frame(net.sockets[0], sub.id, fake(1001));
    assert.equal(rec.events.length, 51);
  } finally { pool.close(); }
});

test('the allowance never exceeds POOL_LIMITS.maxFilterLimit even when filters sum higher', async () => {
  const { net, pool, recorder, frame } = harness();
  try {
    const rec = recorder(), sub = pool.subscribe([filter(100), { ...filter(100), kinds: [AD_KIND + 1] }], rec.handlers).value;
    await until(() => stateOf(pool, 'relay-a').state === 'open');
    for (let i = 0; i < 300; i++) frame(net.sockets[0], sub.id, fake(i));
    assert.equal(rec.events.length, POOL_LIMITS.maxFilterLimit);
  } finally { pool.close(); }
});

test('the allowance is per subscription: one subscription cannot spend another one\'s history', async () => {
  const { net, pool, recorder, frame } = harness();
  try {
    const a = recorder(), b = recorder();
    const subA = pool.subscribe([filter(50)], a.handlers).value, subB = pool.subscribe([filter(30)], b.handlers).value;
    await until(() => stateOf(pool, 'relay-a').state === 'open');
    for (let i = 0; i < 60; i++) frame(net.sockets[0], subA.id, fake(i));
    assert.equal(a.events.length, 50);
    for (let i = 0; i < 60; i++) frame(net.sockets[0], subB.id, fake(i));
    assert.equal(b.events.length, 30, 'B still gets its own full limit although A already drained the bucket');
  } finally { pool.close(); }
});

test('frames after EOSE are not history: the existing bucket applies unchanged', async () => {
  const { net, pool, recorder, frame, eose } = harness();
  try {
    const rec = recorder(), sub = pool.subscribe([filter(50)], rec.handlers).value;
    await until(() => stateOf(pool, 'relay-a').state === 'open');
    for (let i = 0; i < 30; i++) frame(net.sockets[0], sub.id, fake(i));
    eose(net.sockets[0], sub.id);
    assert.equal(rec.events.length, 30);
    for (let i = 100; i < 140; i++) frame(net.sockets[0], sub.id, fake(i));
    assert.equal(rec.events.length, 30, 'bucket was spent by history and no allowance remains after EOSE');
    assert.equal(stateOf(pool, 'relay-a').penalty, 0);
  } finally { pool.close(); }
});

test('duplicates do not consume the allowance and cost no signature work', async () => {
  const { net, pool, state, recorder, frame } = harness();
  try {
    const rec = recorder(), sub = pool.subscribe([filter(50)], rec.handlers).value;
    await until(() => stateOf(pool, 'relay-a').state === 'open');
    for (let i = 0; i < 30; i++) frame(net.sockets[0], sub.id, fake(i));
    for (let i = 0; i < 30; i++) frame(net.sockets[0], sub.id, fake(i)); // 30 replays of delivered events
    for (let i = 100; i < 120; i++) frame(net.sockets[0], sub.id, fake(i));
    assert.equal(rec.events.length, 50, 'the 20 fresh events still fit behind 30 duplicates');
    assert.equal(state.verified, 50, 'duplicates are dropped before signature work');
    assert.equal(stateOf(pool, 'relay-a').penalty, 0);
  } finally { pool.close(); }
});

test('reconnect replay of stored history stays deduped and delivers only the new events', async () => {
  const { net, pool, recorder, frame, eose } = harness();
  try {
    const rec = recorder(), sub = pool.subscribe([filter(50)], rec.handlers).value;
    await until(() => stateOf(pool, 'relay-a').state === 'open');
    for (let i = 0; i < 30; i++) frame(net.sockets[0], sub.id, fake(i));
    eose(net.sockets[0], sub.id);
    assert.equal(rec.events.length, 30);
    net.sockets[0].onclose({});
    await until(() => net.sockets.length === 2 && stateOf(pool, 'relay-a').state === 'open');
    assert.equal(net.sockets[1].sent.filter(m => m[0] === 'REQ').length, 1, 'REQ is replayed on the new socket');
    for (let i = 0; i < 40; i++) frame(net.sockets[1], sub.id, fake(i)); // 30 already seen + 10 new
    eose(net.sockets[1], sub.id);
    assert.equal(rec.events.length, 40);
    assert.equal(new Set(rec.events).size, 40, 'no event is delivered twice');
    assert.equal(rec.eose.length, 2);
    assert.equal(stateOf(pool, 'relay-a').penalty, 0);
  } finally { pool.close(); }
});

test('over-bucket frames that are not history (junk, unknown subscriptions) are dropped without penalty or delivery', async () => {
  const { net, pool, recorder, frame } = harness();
  try {
    const rec = recorder(), sub = pool.subscribe([filter(50)], rec.handlers).value;
    await until(() => stateOf(pool, 'relay-a').state === 'open');
    for (let i = 0; i < 20; i++) frame(net.sockets[0], sub.id, fake(i)); // spend the bucket
    for (let i = 0; i < 10; i++) { net.sockets[0].deliver('{not json'); frame(net.sockets[0], 'nope', fake(500 + i)); net.sockets[0].deliver('["NOTICE","x"]'); }
    assert.equal(stateOf(pool, 'relay-a').penalty, 0, 'shed frames never penalize');
    assert.equal(rec.events.length, 20);
  } finally { pool.close(); }
});

test('sustained flooding past the allowance still disconnects the relay after three overloaded windows', async () => {
  const { net, pool, state, recorder, frame } = harness();
  try {
    const sub = pool.subscribe([filter(50)], recorder().handlers).value;
    await until(() => stateOf(pool, 'relay-a').state === 'open');
    let i = 0;
    for (let window = 0; window < 6 && stateOf(pool, 'relay-a').state === 'open'; window++) {
      for (let k = 0; k < 60; k++) frame(net.sockets[0], sub.id, fake(i++));
      state.clock += 10_000;
    }
    assert.equal(stateOf(pool, 'relay-a').state, 'backoff');
    assert.equal(stateOf(pool, 'relay-a').reason, 'overload');
    await wait(1);
  } finally { pool.close(); }
});
