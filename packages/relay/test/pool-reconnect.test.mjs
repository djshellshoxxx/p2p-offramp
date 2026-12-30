import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createRelayPool, POOL_LIMITS } from '../src/pool.ts';
import { AD_KIND, FAST, makeBroker, memoryNetwork, NOW, sellerCrypto, signedAd, until, wait } from './support/harness.mjs';

// `reconnect()` is one explicit user action: new read connections for the same subscriptions. It never sends an EVENT.
const filter = { kinds: [AD_KIND], '#t': ['p2p-offramp-ad-v1'], since: NOW - 3600, limit: 50 };
const COOLDOWN = POOL_LIMITS.minManualReconnectIntervalMs;
function setup({ ids = ['relay-a'], connect, broker = makeBroker({ endpoints: ids }).broker, ...extra } = {}) {
  const net = memoryNetwork(), time = { ms: 1_000_000 }, statuses = [];
  const pool = createRelayPool({ broker, relays: ids.map(endpointId => ({ endpointId, url: 'wss://fixture.example/' })), verifier: sellerCrypto,
    connect: connect ?? net.connector, nowSeconds: () => NOW, clock: () => time.ms, random: () => 0, timing: { ...FAST, stableMs: 60_000 },
    onStatus: status => { statuses.push(status[0]?.state); }, ...extra });
  const subscribe = () => { const seen = { events: [], eose: 0 }, result = pool.subscribe([filter], { onEvent: e => { seen.events.push(e.id); }, onEose: () => { seen.eose++; } });
    assert.equal(result.ok, true); return Object.assign(seen, result.value); };
  const state = (id = ids[0]) => pool.status().find(s => s.endpointId === id);
  return { net, pool, time, statuses, subscribe, state, open: (id = ids[0]) => until(() => state(id).state === 'open') };
}
const event = (socket, subId, value) => socket.deliver(JSON.stringify(['EVENT', subId, value]));
const requests = socket => socket.sent.filter(m => m[0] === 'REQ').map(m => m[1]);
const eventsSent = net => net.sockets.flatMap(socket => socket.sent).filter(m => m[0] === 'EVENT');

test('reconnect opens a new connection for the same subscriptions, without a second delivery or any EVENT', async () => {
  const s = setup();
  try {
    const first = s.subscribe(), second = s.subscribe(); await s.open();
    const ad = await signedAd(); event(s.net.sockets[0], first.id, ad); assert.deepEqual(first.events, [ad.id]);
    const result = s.pool.reconnect();
    assert.deepEqual(result, { ok: true, relayIds: ['relay-a'] }); assert.equal(Object.isFrozen(result), true);
    assert.equal(s.net.sockets[0].closed, true);
    await until(() => s.net.sockets.length === 2 && s.state().state === 'open');
    assert.deepEqual(requests(s.net.sockets[1]), [first.id, second.id], 'the same subscription ids');
    event(s.net.sockets[0], first.id, await signedAd({ revision: 2 })); assert.equal(first.events.length, 1, 'the old connection is dead');
    const fresh = await signedAd({ revision: 3 });
    event(s.net.sockets[1], first.id, ad); event(s.net.sockets[1], first.id, fresh); s.net.sockets[1].deliver(JSON.stringify(['EOSE', first.id]));
    assert.deepEqual(first.events, [ad.id, fresh.id]); assert.equal(first.eose, 1);
    assert.deepEqual(eventsSent(s.net), []);
  } finally { s.pool.close(); }
});

test('an in-flight publish settles as unknown, never rejected, and is not sent again', async () => {
  // The publish bound is far away, so only the reconnect itself can settle it.
  const s = setup({ maxRelays: 2, timing: { ...FAST, stableMs: 60_000, publishTimeoutMs: 60_000 } });
  try {
    s.subscribe(); await s.open();
    const ad = await signedAd(), pending = s.pool.publish(ad);
    await until(() => eventsSent(s.net).length === 1);
    assert.equal(s.pool.reconnect().ok, true);
    assert.deepEqual(await Promise.race([pending, wait(500)]), { ok: true, value: [{ eventId: ad.id, relayId: 'relay-a', status: 'unknown' }] });
    await until(() => s.state().state === 'open'); await setImmediate();
    assert.equal(eventsSent(s.net).length, 1, 'no automatic republish');
  } finally { s.pool.close(); }
});

test('reconnect is rate limited; a refused call changes nothing and does not extend the wait', async () => {
  const s = setup();
  try {
    s.subscribe(); await s.open();
    assert.equal(s.pool.reconnect().ok, true); await s.open();
    s.time.ms += COOLDOWN - 1; const before = s.net.attempts;
    for (let i = 0; i < 20; i++) assert.deepEqual(s.pool.reconnect(), { ok: false, error: 'COOLDOWN_ACTIVE', retryAfterMs: 1 });
    await setImmediate(); assert.equal(s.net.attempts, before); assert.equal(s.state().state, 'open');
    s.time.ms += 1; assert.equal(s.pool.reconnect().ok, true);
    await s.open(); s.time.ms -= 5;
    assert.deepEqual(s.pool.reconnect(), { ok: false, error: 'COOLDOWN_ACTIVE', retryAfterMs: COOLDOWN }, 'a clock that went back never shortens the wait');
  } finally { s.pool.close(); }
});

test('a failed relay gets one new bounded budget of attempts, and a pending backoff is replaced instead of doubled', async () => {
  const net = { attempts: 0 };
  const s = setup({ connect: () => { net.attempts++; throw Error('offline'); } });
  try {
    const sub = s.subscribe(); await until(() => s.state().state === 'failed');
    assert.equal(net.attempts, 1 + POOL_LIMITS.maxReconnects);
    assert.equal(s.pool.reconnect().ok, true);
    await until(() => net.attempts > 1 + POOL_LIMITS.maxReconnects && s.state().state === 'failed');
    assert.equal(net.attempts, 2 * (1 + POOL_LIMITS.maxReconnects)); assert.equal(sub.events.length, 0);
  } finally { s.pool.close(); }
  const waiting = setup({ timing: { ...FAST, backoffCeilingsMs: [30] }, random: () => 0.9 });
  try {
    waiting.subscribe(); await waiting.open(); waiting.net.sockets[0].onclose({});
    assert.equal(waiting.state().state, 'backoff'); assert.equal(waiting.pool.reconnect().ok, true);
    await waiting.open(); await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(waiting.net.attempts, 2, 'the old timer opened nothing');
  } finally { waiting.pool.close(); }
});

test('reconnect never revives a banned relay and keeps earlier penalties', async () => {
  const s = setup({ ids: ['relay-a', 'relay-b'] });
  try {
    s.subscribe(); await s.open('relay-a'); await s.open('relay-b');
    s.net.sockets[0].deliver('x'.repeat(300_000)); assert.equal(s.state('relay-a').state, 'banned');
    s.net.sockets[1].deliver('{broken'); const penalty = s.state('relay-b').penalty; assert.ok(penalty > 0);
    assert.deepEqual(s.pool.reconnect(), { ok: true, relayIds: ['relay-b'] });
    await until(() => s.net.sockets.length === 3 && s.state('relay-b').state === 'open');
    assert.equal(s.state('relay-a').state, 'banned'); assert.equal(s.state('relay-b').penalty, penalty);
    s.net.sockets[2].deliver('x'.repeat(300_000)); s.time.ms += COOLDOWN;
    assert.deepEqual(s.pool.reconnect(), { ok: false, error: 'RELAY_BANNED', retryAfterMs: null });
  } finally { s.pool.close(); }
});

test('refusals: no subscription, no relay, closed pool; none of them opens a socket', async () => {
  const s = setup();
  assert.deepEqual(s.pool.reconnect(), { ok: false, error: 'NO_SUBSCRIPTION', retryAfterMs: null });
  const sub = s.subscribe(); await s.open(); sub.close();
  assert.deepEqual(s.pool.reconnect(), { ok: false, error: 'NO_SUBSCRIPTION', retryAfterMs: null });
  s.subscribe(); await s.open(); s.pool.close(); const attempts = s.net.attempts;
  assert.deepEqual(s.pool.reconnect(), { ok: false, error: 'CLOSED', retryAfterMs: null });
  await setImmediate(); assert.equal(s.net.attempts, attempts);
  const none = setup({ ids: [], broker: makeBroker().broker }); none.subscribe();
  assert.deepEqual(none.pool.reconnect(), { ok: false, error: 'NO_RELAY', retryAfterMs: null }); none.pool.close();
});

test('the physical socket budget holds: a new socket waits for the native close of the old one', async () => {
  const sockets = [];
  const connect = () => { const socket = { onopen: null, onmessage: null, onclose: null, onerror: null, sent: [], send(text) { this.sent.push(JSON.parse(text)); }, close() { this.closing = true; } };
    sockets.push(socket); queueMicrotask(() => socket.onopen?.({})); return socket; };
  const s = setup({ connect, maxRelays: 1 });
  try {
    const sub = s.subscribe(); await s.open();
    assert.equal(s.pool.reconnect().ok, true); await setImmediate();
    assert.equal(sockets.length, 1); assert.equal(sockets[0].closing, true); assert.deepEqual([s.state().state, s.state().reason], ['idle', 'reconnect']);
    sockets[0].onclose({}); await until(() => sockets.length === 2 && s.state().state === 'open');
    assert.deepEqual(requests(sockets[1]), [sub.id]);
  } finally { s.pool.close(); }
});

test('a policy refusal still applies after reconnect: no socket and no direct fallback', async () => {
  const { broker } = makeBroker(); let allowed = true;
  const s = setup({ broker: { capture: (...args) => broker.capture(...args), authorize: request => allowed ? broker.authorize(request) : 'POLICY_BLOCKED' } });
  try {
    s.subscribe(); await s.open(); allowed = false; const attempts = s.net.attempts;
    assert.equal(s.pool.reconnect().ok, true); await until(() => s.state().state === 'blocked');
    assert.equal(s.net.attempts, attempts);
  } finally { s.pool.close(); }
});

test('an observer that closes the pool or calls reconnect again during a reconnect leaves no connection behind', async () => {
  for (const reaction of ['close', 'again']) {
    let act = null; const s = setup({ onStatus: () => { const run = act; act = null; run?.(); } });
    try {
      s.subscribe(); await s.open(); let inner = null;
      act = () => { if (reaction === 'close') s.pool.close(); else inner = s.pool.reconnect(); };
      s.pool.reconnect(); await setImmediate(); await setImmediate();
      if (reaction === 'close') assert.equal(s.net.sockets.filter(socket => !socket.closed).length, 0);
      else { assert.equal(inner.error, 'COOLDOWN_ACTIVE'); assert.equal(s.net.sockets.filter(socket => !socket.closed).length, 1); }
    } finally { s.pool.close(); }
  }
});
