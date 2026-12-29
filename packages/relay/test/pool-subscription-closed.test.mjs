import test from 'node:test';
import assert from 'node:assert/strict';
import { createRelayPool, POOL_LIMITS } from '../src/pool.ts';
import { AD_KIND, FAST, makeBroker, memoryNetwork, NOW, until } from './support/harness.mjs';

// A subscription the pool or the relay ends must not fail silently: the owner learns through the optional `onClosed`
// handler with a fixed reason. The pool itself never resubscribes and never forwards relay-supplied text.
const filter = () => ({ kinds: [AD_KIND], '#t': ['p2p-offramp-ad-v1'], since: NOW - 3600, limit: 50 });
const fake = i => ({ id: i.toString(16).padStart(64, '0'), pubkey: 'b'.repeat(64), created_at: NOW, kind: AD_KIND,
  tags: [['t', 'p2p-offramp-ad-v1']], content: '', sig: 'c'.repeat(128) });
const stateOf = (pool, id) => pool.status().find(s => s.endpointId === id);

function harness(relayIds = ['relay-a']) {
  const net = memoryNetwork(), { broker } = makeBroker({ endpoints: relayIds });
  const state = { clock: 0 };
  const pool = createRelayPool({ broker, relays: relayIds.map(endpointId => ({ endpointId, url: 'wss://fixture.example/' })),
    verifier: { verifyEvent: () => true }, connect: net.connector, nowSeconds: () => NOW, clock: () => state.clock, timing: FAST });
  const open = () => until(() => relayIds.every(id => stateOf(pool, id).state === 'open'));
  return { net, pool, state, open };
}
const recorder = () => { const closed = [], events = []; return { closed, events, handlers: { onEvent: e => { events.push(e.id); }, onClosed: (...args) => { closed.push(args); } } }; };

test('hitting the per-subscription event cap calls onClosed once with the fixed reason event-cap', async () => {
  const { net, pool, state, open } = harness();
  try {
    const rec = recorder(), sub = pool.subscribe([filter()], rec.handlers).value;
    await open();
    for (let i = 0; i < POOL_LIMITS.maxEventsPerSubscription + 30; i++) { state.clock += 600; net.sockets[0].deliver(JSON.stringify(['EVENT', sub.id, fake(i)])); }
    assert.equal(rec.events.length, POOL_LIMITS.maxEventsPerSubscription);
    assert.deepEqual(rec.closed, [['relay-a', 'event-cap']], 'one notification, exactly relayId and reason');
    assert.ok(net.sockets[0].sent.some(m => m[0] === 'CLOSE' && m[1] === sub.id));
    assert.equal(stateOf(pool, 'relay-a').state, 'open', 'a capped subscription is still not a ban');
    assert.equal(net.sockets[0].sent.filter(m => m[0] === 'REQ').length, 1, 'the pool does not resubscribe on its own');
  } finally { pool.close(); }
});

test('a relay CLOSED frame calls onClosed once with relay-closed and never surfaces relay text', async () => {
  const { net, pool, open } = harness();
  try {
    const rec = recorder(), sub = pool.subscribe([filter()], rec.handlers).value;
    await open();
    net.sockets[0].deliver(JSON.stringify(['CLOSED', sub.id, 'restricted: PRIVATE relay supplied text']));
    assert.deepEqual(rec.closed, [['relay-a', 'relay-closed']]);
    net.sockets[0].deliver(JSON.stringify(['CLOSED', sub.id, 'again']));
    assert.equal(rec.closed.length, 1, 'a second CLOSED for an ended subscription is not re-announced');
    assert.equal(net.sockets[0].sent.filter(m => m[0] === 'REQ').length, 1, 'no automatic resubscribe');
    net.sockets[0].deliver(JSON.stringify(['EVENT', sub.id, fake(1)]));
    assert.equal(rec.events.length, 0, 'the ended subscription stays ended');
  } finally { pool.close(); }
});

test('cap followed by a relay CLOSED, or the reverse, still announces one end per relay and subscription', async () => {
  const { net, pool, state, open } = harness();
  try {
    const rec = recorder(), sub = pool.subscribe([filter()], rec.handlers).value;
    await open();
    for (let i = 0; i < POOL_LIMITS.maxEventsPerSubscription + 1; i++) { state.clock += 600; net.sockets[0].deliver(JSON.stringify(['EVENT', sub.id, fake(i)])); }
    net.sockets[0].deliver(JSON.stringify(['CLOSED', sub.id, 'late']));
    assert.deepEqual(rec.closed, [['relay-a', 'event-cap']]);
  } finally { pool.close(); }
});

test('onClosed names the relay that ended the subscription; the other relay keeps delivering', async () => {
  const { net, pool, open } = harness(['relay-a', 'relay-b']);
  try {
    const rec = recorder(), sub = pool.subscribe([filter()], rec.handlers).value;
    await open();
    const [first, second] = net.sockets;
    first.deliver(JSON.stringify(['CLOSED', sub.id, 'x']));
    assert.deepEqual(rec.closed, [['relay-a', 'relay-closed']]);
    second.deliver(JSON.stringify(['EVENT', sub.id, fake(1)]));
    assert.equal(rec.events.length, 1);
    second.deliver(JSON.stringify(['CLOSED', sub.id, 'y']));
    assert.deepEqual(rec.closed, [['relay-a', 'relay-closed'], ['relay-b', 'relay-closed']]);
  } finally { pool.close(); }
});

test('unsolicited CLOSED for an unknown subscription is a penalty, not an onClosed', async () => {
  const { net, pool, open } = harness();
  try {
    const rec = recorder(); pool.subscribe([filter()], rec.handlers);
    await open();
    net.sockets[0].deliver(JSON.stringify(['CLOSED', 's99', 'nope']));
    assert.deepEqual(rec.closed, []);
    assert.equal(stateOf(pool, 'relay-a').penalty, 3);
  } finally { pool.close(); }
});

test('a caller-initiated close, pool.close and a reconnect never call onClosed', async () => {
  const { net, pool, open } = harness();
  try {
    const rec = recorder(), other = recorder();
    const sub = pool.subscribe([filter()], rec.handlers).value;
    pool.subscribe([filter()], other.handlers);
    await open();
    sub.close();
    assert.ok(net.sockets[0].sent.some(m => m[0] === 'CLOSE' && m[1] === sub.id));
    net.sockets[0].deliver(JSON.stringify(['CLOSED', sub.id, 'late reply to our CLOSE']));
    assert.deepEqual(rec.closed, [], 'closeSub is not a silent failure');
    net.sockets[0].onclose({});
    await until(() => net.sockets.length === 2 && stateOf(pool, 'relay-a').state === 'open');
    assert.deepEqual(other.closed, [], 'a reconnect re-REQs, it does not announce an end');
    pool.close();
    assert.deepEqual(rec.closed, []);
    assert.deepEqual(other.closed, [], 'pool.close does not call onClosed');
  } finally { pool.close(); }
});

test('a throwing onClosed is isolated: the relay, the other subscriptions and later events are unaffected', async () => {
  const { net, pool, open } = harness();
  try {
    const seen = [], healthy = recorder();
    const bad = pool.subscribe([filter()], { onEvent: e => { seen.push(e.id); }, onClosed() { throw new Error('PRIVATE handler fault'); } }).value;
    const good = pool.subscribe([filter()], healthy.handlers).value;
    await open();
    net.sockets[0].deliver(JSON.stringify(['CLOSED', bad.id, 'x']));
    assert.equal(stateOf(pool, 'relay-a').state, 'open');
    assert.equal(stateOf(pool, 'relay-a').penalty, 0);
    net.sockets[0].deliver(JSON.stringify(['EVENT', good.id, fake(2)]));
    assert.equal(healthy.events.length, 1);
  } finally { pool.close(); }
});

test('onClosed may close its subscription or the pool re-entrantly', async () => {
  const { net, pool, open } = harness();
  try {
    const reasons = [], again = [];
    pool.subscribe([filter()], { onEvent() {} }); // keeps the socket alive while the other subscriptions end
    const sub = pool.subscribe([filter()], { onEvent() {}, onClosed: (_relay, reason) => { reasons.push(reason); sub.value.close(); } });
    const other = pool.subscribe([filter()], { onEvent() {}, onClosed: (_relay, reason) => { again.push(reason); pool.close(); } });
    await open();
    net.sockets[0].deliver(JSON.stringify(['CLOSED', sub.value.id, 'x']));
    assert.deepEqual(reasons, ['relay-closed']);
    assert.equal(stateOf(pool, 'relay-a').state, 'open');
    net.sockets[0].deliver(JSON.stringify(['CLOSED', other.value.id, 'x']));
    assert.deepEqual(again, ['relay-closed']);
    assert.deepEqual(pool.subscribe([filter()], { onEvent() {} }), { ok: false, error: 'CLOSED' });
  } finally { pool.close(); }
});

test('onClosed is captured like the other handlers: receiver kept, accessors never invoked, non-functions refused', async () => {
  const { net, pool, open } = harness();
  try {
    let getters = 0, receiver;
    const handlers = { marker: 'receiver', onEvent() {}, onClosed(relayId, reason) { receiver = [this, relayId, reason]; } };
    const sub = pool.subscribe([filter()], handlers).value;
    await open();
    net.sockets[0].deliver(JSON.stringify(['CLOSED', sub.id, 'x']));
    assert.deepEqual(receiver, [handlers, 'relay-a', 'relay-closed']);
    const accessor = { onEvent() {} }; Object.defineProperty(accessor, 'onClosed', { get() { getters++; throw new Error('PRIVATE closed'); } });
    for (const bad of [accessor, { onEvent() {}, onClosed: 1 }, { onEvent() {}, onClosed: 'x' }])
      assert.deepEqual(pool.subscribe([filter()], bad), { ok: false, error: 'INVALID_FILTER' });
    assert.equal(getters, 0);
    assert.equal(pool.subscribe([filter()], { onEvent() {}, onClosed: undefined }).ok, true, 'onClosed stays optional');
  } finally { pool.close(); }
});
