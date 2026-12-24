import test from 'node:test';
import assert from 'node:assert/strict';
import { createRelayPool, POOL_LIMITS } from '../src/pool.ts';
import { AD_KIND, FAST, makeBroker, makeKey, memoryNetwork, NOW, sellerCrypto, signedAd, until } from './support/harness.mjs';

const WRAP_KIND = 1059, DELETION_KIND = 5;
const adFilter = (limit = 50) => ({ kinds: [AD_KIND], since: NOW - 3600, limit });
const deletionFilter = (limit = 100) => ({ kinds: [DELETION_KIND], since: NOW - 3600, limit });
const wrapFilter = (limit = 100) => ({ kinds: [WRAP_KIND], since: NOW - 3600, limit });
let serial = 0;
const fake = (kind = AD_KIND, content = '') => ({ id: (++serial).toString(16).padStart(64, '0'), pubkey: 'b'.repeat(64), created_at: NOW, kind, tags: [], content, sig: 'c'.repeat(128) });
const event = (socket, subId, value) => socket.deliver(JSON.stringify(['EVENT', subId, value]));
const flood = (socket, subId, count, kind = AD_KIND) => { for (let i = 0; i < count; i++) event(socket, subId, fake(kind)); };
const eose = (socket, subId) => socket.deliver(JSON.stringify(['EOSE', subId]));
const statusOf = (pool, id = 'relay-a') => pool.status().find(s => s.endpointId === id);
const newest = net => net.sockets.at(-1);

/** One in-memory relay per id, a frozen clock (no token refill) and a counting verifier. */
function setup({ ids = ['relay-a'], ...extra } = {}) {
  const net = memoryNetwork(), stats = { verified: 0 }, time = { ms: 1_000_000 };
  const pool = createRelayPool({ broker: makeBroker().broker, relays: ids.map(endpointId => ({ endpointId, url: 'wss://fixture.example/' })),
    verifier: { verifyEvent: () => { stats.verified++; return true; } }, connect: net.connector, nowSeconds: () => NOW, clock: () => time.ms, random: () => 0, timing: FAST, storedHistoryCredit: true, ...extra });
  const subscribe = (...filters) => {
    const seen = { events: 0, eose: 0, close: null };
    const result = pool.subscribe(filters, { onEvent: () => { seen.events++; }, onEose: () => { seen.eose++; } });
    assert.equal(result.ok, true); seen.id = result.value.id; seen.close = result.value.close; return seen;
  };
  return { net, pool, stats, time, subscribe, open: (id = 'relay-a') => until(() => statusOf(pool, id).state === 'open') };
}

test('without the option stored history stays under the live token bucket', async () => {
  for (const extra of [{ storedHistoryCredit: undefined }, { storedHistoryCredit: false }, { storedHistoryCredit: 'yes' }]) {
    const { net, pool, subscribe, open } = setup(extra);
    try {
      const ads = subscribe(adFilter()); await open();
      flood(net.sockets[0], ads.id, 50);
      assert.equal(ads.events, POOL_LIMITS.burst);
    } finally { pool.close(); }
  }
});

test('stored adverts, deletions and gift wraps up to each filter limit are all delivered before EOSE', async () => {
  const { net, pool, subscribe, open } = setup();
  try {
    const ads = subscribe(adFilter(50)), deletions = subscribe(deletionFilter(100)), wraps = subscribe(wrapFilter(100)); await open();
    const s = net.sockets[0];
    flood(s, ads.id, 50); eose(s, ads.id);
    flood(s, deletions.id, 100, DELETION_KIND); eose(s, deletions.id);
    flood(s, wraps.id, 100, WRAP_KIND); eose(s, wraps.id);
    assert.deepEqual([ads.events, deletions.events, wraps.events], [50, 100, 100]);
    assert.deepEqual([ads.eose, deletions.eose, wraps.eose], [1, 1, 1]);
    assert.equal(statusOf(pool).state, 'open'); assert.equal(statusOf(pool).penalty, 0);
    flood(s, ads.id, 60);
    assert.equal(ads.events, 50 + POOL_LIMITS.burst, 'the full live burst, and nothing more, remains after EOSE');
  } finally { pool.close(); }
});

test('EOSE forfeits unused credit: live traffic is limited to the burst and to 120 per minute', async () => {
  const { net, pool, subscribe, open, time } = setup();
  try {
    const ads = subscribe(adFilter(100)); await open();
    const s = net.sockets[0]; eose(s, ads.id); assert.equal(ads.eose, 1);
    flood(s, ads.id, 100); assert.equal(ads.events, POOL_LIMITS.burst);
    eose(s, ads.id); flood(s, ads.id, 20); assert.equal(ads.events, POOL_LIMITS.burst, 'a replayed EOSE grants nothing');
    time.ms += 1000; flood(s, ads.id, 20); assert.equal(ads.events, POOL_LIMITS.burst + 2);
  } finally { pool.close(); }
});

test('one subscription cannot spend the credit of another, and live traffic does not consume pending wrap history', async () => {
  const { net, pool, subscribe, open } = setup();
  try {
    const ads = subscribe(adFilter(50)), wraps = subscribe(wrapFilter(100)); await open();
    const s = net.sockets[0];
    eose(s, ads.id); flood(s, ads.id, 200);
    assert.equal(ads.events, POOL_LIMITS.burst, 'no credit after its own EOSE although wraps are still loading');
    flood(s, wraps.id, 100, WRAP_KIND);
    assert.equal(wraps.events, 100);
  } finally { pool.close(); }
});

test('a relay that never sends EOSE gets the credit once: over-credit events fall back to the bucket', async () => {
  const { net, pool, subscribe, open, stats } = setup();
  try {
    const ads = subscribe(adFilter(50)); await open();
    flood(net.sockets[0], ads.id, 2000);
    assert.equal(ads.events, 50 + POOL_LIMITS.burst);
    assert.equal(stats.verified, 50 + POOL_LIMITS.burst, 'signature work has the same bound');
  } finally { pool.close(); }
});

test('replaying the same stored event spends credit instead of renewing it', async () => {
  const { net, pool, subscribe, open } = setup();
  try {
    const ads = subscribe(adFilter(50)); await open();
    const s = net.sockets[0], same = fake(); for (let i = 0; i < 50; i++) event(s, ads.id, same);
    assert.equal(ads.events, 1);
    flood(s, ads.id, 100);
    assert.equal(ads.events, 1 + POOL_LIMITS.burst);
  } finally { pool.close(); }
});

test('withholding EOSE does not bank credit past the history window', async () => {
  const { net, pool, subscribe, open, time } = setup();
  try {
    const ads = subscribe(adFilter(100)); await open();
    time.ms += POOL_LIMITS.historyWindowMs - 1; flood(net.sockets[0], ads.id, 10); assert.equal(ads.events, 10);
    time.ms += 1; flood(net.sockets[0], ads.id, 90);
    assert.equal(ads.events, 10 + POOL_LIMITS.burst);
  } finally { pool.close(); }
});

test('total work per connection is bounded when a relay floods non-history frames under open credit', async () => {
  const { net, pool, subscribe, open } = setup(); const parse = JSON.parse; let parsed = 0;
  try {
    subscribe(adFilter(100), adFilter(100)); await open();
    const s = net.sockets[0], notice = JSON.stringify(['NOTICE', 'x']);
    JSON.parse = (...args) => { parsed++; return parse(...args); };
    for (let i = 0; i < 5000; i++) s.deliver(notice);
    JSON.parse = parse;
    assert.equal(parsed, POOL_LIMITS.maxHistoryFramesPerConnection + POOL_LIMITS.burst);
    assert.equal(statusOf(pool).state, 'open');
  } finally { JSON.parse = parse; pool.close(); }
});

test('the history byte budget is bounded: maximal frames fall back to the bucket before the count runs out', async () => {
  const { net, pool, subscribe, open } = setup();
  try {
    const ads = subscribe(adFilter(100)); await open();
    const content = 'é'.repeat(30_000), size = new TextEncoder().encode(JSON.stringify(['EVENT', ads.id, fake(AD_KIND, content)])).byteLength;
    const affordable = Math.floor((100 * POOL_LIMITS.historyBytesPerEvent) / size);
    assert.ok(affordable < 100);
    for (let i = 0; i < 100; i++) event(net.sockets[0], ads.id, fake(AD_KIND, content));
    assert.equal(ads.events, affordable + POOL_LIMITS.burst);
  } finally { pool.close(); }
});

test('overload still disconnects a relay that keeps flooding after its credit is spent', async () => {
  const { net, pool, subscribe, open, time } = setup({ timing: { ...FAST, backoffCeilingsMs: [60_000] }, random: () => 0.5 });
  try {
    const ads = subscribe(adFilter(10)); await open();
    for (let window = 0; window < 5 && statusOf(pool).state === 'open'; window++) { flood(net.sockets[0], ads.id, 60); time.ms += POOL_LIMITS.overloadWindowMs; }
    assert.equal(statusOf(pool).state, 'backoff'); assert.equal(statusOf(pool).reason, 'overload');
  } finally { pool.close(); }
});

test('credit never bypasses verification, filter, subscription or size checks', async () => {
  const stranger = makeKey('stranger');
  const { net, pool, subscribe, open } = setup({ verifier: sellerCrypto });
  try {
    const ads = subscribe(adFilter()); await open();
    const s = net.sockets[0], good = await signedAd();
    event(s, ads.id, { ...good, pubkey: stranger.pubkey }); assert.equal(statusOf(pool).penalty, 4);
    event(s, ads.id, fake(1)); assert.equal(statusOf(pool).penalty, 7);
    event(s, 'nope', good); assert.equal(statusOf(pool).state, 'banned'); assert.equal(ads.events, 0);
  } finally { pool.close(); }
  const second = setup();
  try {
    second.subscribe(adFilter()); await second.open();
    second.net.sockets[0].deliver('x'.repeat(70_000)); assert.equal(statusOf(second.pool).reason, 'oversized-frame');
  } finally { second.pool.close(); }
});

test('CLOSED and an app close both forfeit the credit of that subscription only', async () => {
  const { net, pool, subscribe, open, stats } = setup();
  try {
    const ads = subscribe(adFilter(100)), wraps = subscribe(wrapFilter(100)), deletions = subscribe(deletionFilter(100)); await open();
    const s = net.sockets[0];
    s.deliver(JSON.stringify(['CLOSED', ads.id, 'x'])); deletions.close();
    flood(s, ads.id, 30); assert.equal(ads.events, 0); assert.equal(stats.verified, 0);
    flood(s, wraps.id, 100, WRAP_KIND); assert.equal(wraps.events, 100);
  } finally { pool.close(); }
});

test('a subscription added on an open connection gets its own credit; churn cannot exceed the connection bound', async () => {
  const { net, pool, subscribe, open } = setup();
  try {
    subscribe(wrapFilter(1)); await open(); const s = net.sockets[0]; let total = 0;
    for (let i = 0; i < 12; i++) { const ads = subscribe(adFilter(100)); flood(s, ads.id, 100); total += ads.events; ads.close(); }
    assert.equal(total, POOL_LIMITS.maxHistoryFramesPerConnection + POOL_LIMITS.burst);
  } finally { pool.close(); }
});

test('credit is per relay: one relay spending its own leaves the other relay untouched', async () => {
  const { net, pool, subscribe, open } = setup({ ids: ['relay-a', 'relay-b'] });
  try {
    const ads = subscribe(adFilter(50)); await open('relay-a'); await open('relay-b');
    flood(net.sockets[0], ads.id, 500); assert.equal(ads.events, 50 + POOL_LIMITS.burst);
    flood(net.sockets[1], ads.id, 500); assert.equal(ads.events, 2 * (50 + POOL_LIMITS.burst));
  } finally { pool.close(); }
});

test('a reconnect replays history on credit, but a relay cannot mint credit by reconnecting forever', async () => {
  const { net, pool, subscribe, time } = setup();
  try {
    const ads = subscribe(adFilter(50)), perConnection = [];
    for (let i = 0; i < POOL_LIMITS.maxHistoryConnections + 3; i++) {
      await until(() => net.sockets.length === i + 1 && statusOf(pool).state === 'open');
      const before = ads.events; flood(newest(net), ads.id, 200); perConnection.push(ads.events - before);
      time.ms += 60_000; newest(net).onclose({}); // stable uptime resets the reconnect counter, not the credit
    }
    assert.deepEqual(perConnection, [...Array(POOL_LIMITS.maxHistoryConnections).fill(50 + POOL_LIMITS.burst), ...Array(3).fill(POOL_LIMITS.burst)]);
  } finally { pool.close(); }
});

test('only explicit user actions renew the connection allowance', async () => {
  const { net, pool, subscribe, time } = setup();
  try {
    let ads = subscribe(adFilter(50));
    for (let i = 0; i < POOL_LIMITS.maxHistoryConnections; i++) {
      await until(() => net.sockets.length === i + 1 && statusOf(pool).state === 'open');
      if (i < POOL_LIMITS.maxHistoryConnections - 1) { time.ms += 60_000; newest(net).onclose({}); }
    }
    ads.close(); assert.equal(statusOf(pool).state, 'idle');
    await until(() => net.sockets.at(-1).closed); await new Promise(resolve => setTimeout(resolve, 5));
    ads = subscribe(adFilter(50)); await until(() => statusOf(pool).state === 'open');
    flood(newest(net), ads.id, 200); assert.equal(ads.events, 50 + POOL_LIMITS.burst, 'a fresh subscription set starts over');
  } finally { pool.close(); }
});
