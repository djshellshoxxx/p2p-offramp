import test from 'node:test';
import assert from 'node:assert/strict';
import { LocalnetController } from '../src/localnet/controller.ts';
import { createLocalNobleNostrProvider, createRelayEventCrypto } from '../../../packages/nostr-crypto/index.ts';
import { AD_KIND, DELETION_KIND, POOL_LIMITS, createAdEvent } from '../../../packages/relay/index.ts';
import { PASS, memoryStore, until, world } from './support/localnet-resumption-fixture.mjs';

// Actual controller and relay pool over a scripted in-memory relay. No browser or native relay claim.
const pause = () => new Promise(resolve => setTimeout(resolve, 60));
async function scripted(t, onRequest = () => {}, scale = 200) {
  const w = await world(t), requests = [], closes = [], delays = [], real = globalThis.setTimeout, clock = performance.now.bind(performance);
  let live, offset = 0;
  t.mock.method(globalThis, 'setTimeout', (work, ms, ...rest) => {
    const own = new Error().stack.includes('#resync'); if (own) delays.push(ms);
    return real(work, own ? ms / scale : ms, ...rest);
  });
  const deliver = message => queueMicrotask(() => live?.onmessage?.({ data: JSON.stringify(message) }));
  const connectRelay = () => {
    const socket = { onopen: null, onmessage: null, onclose: null, onerror: null,
      send(text) {
        const frame = JSON.parse(text);
        if (frame[0] === 'REQ') { live = socket; requests.push({ id: frame[1], kind: frame[2].kinds[0], since: frame[2].since }); if (!onRequest(frame[1], frame[2].kinds[0], deliver)) deliver(['EOSE', frame[1]]); }
        if (frame[0] === 'CLOSE') closes.push(frame[1]);
      },
      close() { queueMicrotask(() => socket.onclose?.({})); } };
    queueMicrotask(() => socket.onopen?.({})); return socket;
  };
  const controller = new LocalnetController(w.config, { request: async () => assert.fail('no wallet or RPC call'), on() {}, removeListener() {} },
    { store: memoryStore(), now: () => w.chain.now * 1000, monotonicNow: () => clock() + offset, connectRelay });
  t.after(() => controller.dispose());
  assert.equal((await controller.dispatch({ type: 'profile.create', passphrase: PASS })).ok, true);
  await until(() => requests.length >= 3, 'three subscriptions');
  await pause();
  const of = kind => requests.filter(request => request.kind === kind);
  return { w, controller, requests, closes, delays, deliver, of, advance(ms) { offset += ms; }, drop() { const socket = live; socket.onclose?.({}); } };
}

for (const [name, kind, window] of [['ads', AD_KIND, 3600], ['deletions', DELETION_KIND, 3600], ['gift wraps', 1059, 250_000]]) {
  test(`a CLOSED ${name} subscription reopens once under a new id with a fresh since`, async t => {
    const s = await scripted(t), [first] = s.of(kind);
    s.w.chain.now += 100;
    s.deliver(['CLOSED', first.id, 'synthetic private relay text']);
    await until(() => s.of(kind).length === 2, 'reopened');
    const next = s.of(kind)[1];
    assert.notEqual(next.id, first.id);
    assert.equal(next.since, s.w.chain.now - window);
    assert.deepEqual(s.delays, [1000]);
    await pause();
    assert.equal(s.requests.length, 4, 'other feeds are untouched');
    assert.equal(s.controller.snapshot().relay, 'open');
    assert.doesNotMatch(JSON.stringify(s.controller.snapshot()), /synthetic private/);
  });
}

test('a relay that always closes a feed gets a bounded number of requests and a visible state', async t => {
  const s = await scripted(t, (id, kind, deliver) => { if (kind === AD_KIND) { deliver(['CLOSED', id, 'no']); return true; } return false; });
  await until(() => s.controller.snapshot().relay === 'degraded', 'visible notice');
  assert.equal(s.of(AD_KIND).length, 7, 'the first request and six attempts');
  assert.deepEqual(s.delays.slice(0, 4), [1000, 2000, 4000, 8000]);
  assert.ok(s.delays.slice(4).every(delay => delay > 15_000 && delay <= 60_000));
  await pause(); await pause();
  assert.equal(s.of(AD_KIND).length, 7);
  assert.equal(s.of(DELETION_KIND).length, 1);
  assert.equal(s.of(1059).length, 1);
});

test('a reconnect that serves the feed again clears the notice', async t => {
  let refuse = true;
  const s = await scripted(t, (id, kind, deliver) => { if (refuse && kind === AD_KIND) { deliver(['CLOSED', id, 'no']); return true; } return false; });
  await until(() => s.controller.snapshot().relay === 'degraded');
  refuse = false; s.drop();
  await until(() => s.controller.snapshot().relay === 'open', 'served after reconnect');
});

test('locking the profile cancels a pending reopen', async t => {
  const s = await scripted(t, undefined, 5);
  s.deliver(['CLOSED', s.of(1059)[0].id, '']);
  await until(() => s.delays.length === 1);
  await s.controller.dispatch({ type: 'profile.lock' });
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(s.requests.length, 3);
});

test('an event-cap end recovers without looping, and a quiet window restores the attempts', { timeout: 60_000 }, async t => {
  const s = await scripted(t), provider = createLocalNobleNostrProvider(), owner = await provider.generate();
  const signer = await createRelayEventCrypto(provider, owner.secretKey);
  t.after(() => signer.dispose());
  let clock = performance.now(); // The pool's bucket reads the platform clock: half a second per event never sheds.
  t.mock.method(performance, 'now', () => clock);
  const advert = index => createAdEvent(signer, { app: 'p2p-offramp', v: 1, orderId: index.toString(16).padStart(64, '0'), revision: 1,
    networkId: s.w.config.network.id, assetId: 'native', amountMin: '1000', amountMax: '1000', currency: 'USD', railClass: 'bank-transfer',
    expiresAtSeconds: String(s.w.chain.now + 1800), maker: owner.publicKey }, s.w.chain.now);
  const id = s.of(AD_KIND)[0].id;
  for (let index = 1; index <= POOL_LIMITS.maxEventsPerSubscription + 1; index++) {
    clock += 250; s.deliver(['EVENT', id, await advert(index)]);
    if (index % 20 === 0) await new Promise(resolve => setImmediate(resolve));
    clock += 250;
  }
  await until(() => s.of(AD_KIND).length === 2, 'reopened after the cap');
  assert.ok(s.closes.includes(id));
  assert.deepEqual(s.delays, [1000]);
  const last = await advert(5000);
  s.deliver(['EVENT', s.of(AD_KIND)[1].id, last]);
  await pause();
  assert.equal(s.of(AD_KIND).length, 2, 'live traffic alone never reopens');
  s.advance(61_000);
  s.deliver(['CLOSED', s.of(AD_KIND)[1].id, '']);
  await until(() => s.of(AD_KIND).length === 3);
  assert.deepEqual(s.delays, [1000, 1000]);
  assert.equal(s.controller.snapshot().relay, 'open');
});
