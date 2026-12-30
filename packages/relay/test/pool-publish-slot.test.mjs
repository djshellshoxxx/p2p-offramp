import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createRelayPool } from '../src/pool.ts';
import { AD_KIND, FAST, makeBroker, NOW, sellerCrypto, signedAd } from './support/harness.mjs';

// `close` only asks: the test delivers the native close event itself, as a real socket does in a later task.
function setup(timing = FAST) {
  const sockets = [], { broker } = makeBroker();
  const connect = () => {
    const socket = { onopen: null, onmessage: null, onclose: null, onerror: null, closing: false,
      send(text) { const [type, event] = JSON.parse(text); if (type === 'EVENT') queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(['OK', event.id, true, '']) })); },
      close() { this.closing = true; } };
    sockets.push(socket); queueMicrotask(() => socket.onopen?.({})); return socket;
  };
  const pool = createRelayPool({ broker, relays: [{ endpointId: 'relay-a', url: 'wss://fixture.example' }], verifier: sellerCrypto,
    connect, timing, nowSeconds: () => NOW, maxRelays: 2 });
  return { pool, sockets, done() { pool.close(); broker.dispose(); } };
}
async function published(s) {
  s.pool.subscribe([{ kinds: [AD_KIND], '#t': ['p2p-offramp-ad-v1'], since: NOW - 60, limit: 10 }], { onEvent() {} }); await setImmediate();
  assert.equal((await s.pool.publish(await signedAd())).value[0].status, 'accepted');
  assert.equal(s.sockets.length, 2); assert.equal(s.sockets[1].closing, true);
}
const settled = async promise => await Promise.race([promise.then(() => true), setImmediate(false)]);

test('publishSlot waits for the native close of the previous publish, and then a publish fits', async () => {
  const s = setup();
  try {
    assert.equal(await s.pool.publishSlot(), true, 'an idle pool has a slot at once');
    await published(s);
    assert.deepEqual(await s.pool.publish(await signedAd()), { ok: false, error: 'LIMIT_EXCEEDED' }, 'publish itself still never waits');
    const slot = s.pool.publishSlot();
    assert.equal(await settled(slot), false);
    s.sockets[1].onclose({});
    assert.equal(await slot, true);
    assert.equal(s.sockets.length, 2, 'waiting opens no socket');
    assert.equal((await s.pool.publish(await signedAd())).value[0].status, 'accepted');
  } finally { s.done(); }
});

test('publishSlot is false after its bound, an abort or the pool close', async () => {
  const s = setup({ ...FAST, publishTimeoutMs: 40 });
  try {
    await published(s);
    assert.equal(await s.pool.publishSlot(), false, 'the wait is bounded');
    assert.equal(await s.pool.publishSlot(AbortSignal.abort()), false);
    const controller = new AbortController(), aborted = s.pool.publishSlot(controller.signal);
    controller.abort(); assert.equal(await aborted, false);
    const waiting = s.pool.publishSlot(); s.pool.close(); assert.equal(await waiting, false);
    assert.equal(await s.pool.publishSlot(), false);
  } finally { s.done(); }
});

test('publishSlot is false when the only relay is banned, because a publish would reach nobody', async () => {
  const s = setup();
  try {
    await published(s); s.sockets[1].onclose({}); await setImmediate();
    s.sockets[0].onmessage({ data: 'x'.repeat(300_000) });
    assert.equal(s.pool.status()[0].state, 'banned');
    assert.equal(await s.pool.publishSlot(), false);
  } finally { s.done(); }
});

test('awaitPublishSlot names why no slot is free, and publishSlot stays its boolean', async () => {
  const banned = setup();
  try {
    assert.deepEqual(await banned.pool.awaitPublishSlot(), { free: true });
    await published(banned); banned.sockets[1].onclose({}); await setImmediate();
    banned.sockets[0].onmessage({ data: 'x'.repeat(300_000) });
    const refused = await banned.pool.awaitPublishSlot();
    assert.deepEqual(refused, { free: false, reason: 'RELAY_BANNED' }); assert.equal(Object.isFrozen(refused), true);
    assert.equal(await banned.pool.publishSlot(), false); assert.equal(banned.sockets.length, 2, 'asking opens nothing');
    assert.deepEqual(await banned.pool.awaitPublishSlot(AbortSignal.abort()), { free: false, reason: 'CANCELLED' });
  } finally { banned.done(); }
  assert.deepEqual(await banned.pool.awaitPublishSlot(), { free: false, reason: 'CLOSED' });

  const busy = setup({ ...FAST, publishTimeoutMs: 40 });
  try {
    await published(busy);
    assert.deepEqual(await busy.pool.awaitPublishSlot(), { free: false, reason: 'TIMEOUT' });
    const controller = new AbortController(), waiting = busy.pool.awaitPublishSlot(controller.signal);
    controller.abort(); assert.deepEqual(await waiting, { free: false, reason: 'CANCELLED' });
    // The relay is banned while the caller waits and no socket reports its close: the ban is the reason, not the clock.
    const pending = busy.pool.awaitPublishSlot(); busy.sockets[0].onmessage({ data: 'x'.repeat(300_000) });
    assert.deepEqual(await pending, { free: false, reason: 'RELAY_BANNED' });
  } finally { busy.done(); }
});

test('awaitPublishSlot tells an empty relay list from a banned relay', async () => {
  const { broker } = makeBroker();
  const pool = createRelayPool({ broker, relays: [], verifier: sellerCrypto, nowSeconds: () => NOW, timing: FAST });
  try { assert.deepEqual(await pool.awaitPublishSlot(), { free: false, reason: 'NO_RELAY' }); assert.equal(await pool.publishSlot(), false); }
  finally { pool.close(); broker.dispose(); }
});
