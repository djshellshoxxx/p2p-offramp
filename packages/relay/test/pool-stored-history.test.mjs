import test from 'node:test';
import assert from 'node:assert/strict';
import { createRelayPool, POOL_LIMITS } from '../src/pool.ts';
import { FRAME_LIMITS } from '../src/nip01.ts';
import { AD_KIND, FAST, makeBroker, makeKey, memoryNetwork, NOW, sellerCrypto, signedAd, until } from './support/harness.mjs';

// The pool's pre-EOSE stored-history allowance, driven with the three subscriptions a seller opens on unlock and with a
// hostile relay. pool-history-replay.test.mjs covers the allowance itself; this file holds the unlock and bound cases.
const WRAP_KIND = 1059, DELETION_KIND = 5, SELF = 'd'.repeat(64);
const adFilter = (limit = 50) => ({ kinds: [AD_KIND], '#t': ['p2p-offramp-ad-v1'], since: NOW - 3600, limit });
const deletionFilter = (limit = 100) => ({ kinds: [DELETION_KIND], '#k': [String(AD_KIND)], since: NOW - 3600, limit });
const wrapFilter = (limit = 100) => ({ kinds: [WRAP_KIND], '#p': [SELF], since: NOW - 3600, limit });
const TAGS = { [AD_KIND]: [['t', 'p2p-offramp-ad-v1']], [DELETION_KIND]: [['k', String(AD_KIND)]], [WRAP_KIND]: [['p', SELF]] };
let serial = 0;
const fake = (kind = AD_KIND, content = '') => ({ id: (++serial).toString(16).padStart(64, '0'), pubkey: 'b'.repeat(64), created_at: NOW, kind, tags: TAGS[kind] ?? [], content, sig: 'c'.repeat(128) });
const event = (socket, subId, value) => socket.deliver(JSON.stringify(['EVENT', subId, value]));
const flood = (socket, subId, count, kind = AD_KIND) => { for (let i = 0; i < count; i++) event(socket, subId, fake(kind)); };
const eose = (socket, subId) => socket.deliver(JSON.stringify(['EOSE', subId]));
const statusOf = (pool, id = 'relay-a') => pool.status().find(s => s.endpointId === id);
const newest = net => net.sockets.at(-1);
/** Upper bound on the frames one connection parses before the live bucket refills: two per allowed history event. */
const inspectable = (...limits) => POOL_LIMITS.burst + limits.reduce((sum, limit) => sum + 2 * limit, 0);

/** One in-memory relay per id, a frozen clock (no token refill) and a counting verifier. */
function setup({ ids = ['relay-a'], ...extra } = {}) {
  const net = memoryNetwork(), stats = { verified: 0 }, time = { ms: 1_000_000 };
  const pool = createRelayPool({ broker: makeBroker().broker, relays: ids.map(endpointId => ({ endpointId, url: 'wss://fixture.example/' })),
    verifier: { verifyEvent: () => { stats.verified++; return true; } }, connect: net.connector, nowSeconds: () => NOW, clock: () => time.ms, random: () => 0, timing: FAST, ...extra });
  const subscribe = (...filters) => {
    const seen = { events: 0, eose: 0, close: null };
    const result = pool.subscribe(filters, { onEvent: () => { seen.events++; }, onEose: () => { seen.eose++; } });
    assert.equal(result.ok, true); seen.id = result.value.id; seen.close = result.value.close; return seen;
  };
  return { net, pool, stats, time, subscribe, open: (id = 'relay-a') => until(() => statusOf(pool, id).state === 'open') };
}
/** What inbound frames cost: JSON.parse calls and the bytes handed to it. */
function parseCost(work) {
  const parse = JSON.parse, cost = { frames: 0, bytes: 0 }, encoder = new TextEncoder();
  JSON.parse = (...args) => { cost.frames++; cost.bytes += encoder.encode(args[0]).byteLength; return parse(...args); };
  try { work(); } finally { JSON.parse = parse; }
  return cost;
}

/** The seller's unlock: adverts, deletions and gift wraps, in the order the localnet client requests them. */
async function unlock() {
  const context = setup(), { subscribe, open, net } = context;
  const ads = subscribe(adFilter(50)), deletions = subscribe(deletionFilter(100)), wraps = subscribe(wrapFilter(100)); await open();
  return { ...context, s: net.sockets[0], ads, deletions, wraps };
}

test('a seller unlock delivers 24 or 50 stored adverts and the pending take wrap', async () => {
  for (const stored of [24, 50]) {
    const { pool, s, ads, deletions, wraps, stats } = await unlock();
    try {
      flood(s, ads.id, stored); eose(s, ads.id); eose(s, deletions.id);
      flood(s, wraps.id, 1, WRAP_KIND); eose(s, wraps.id);
      assert.deepEqual([ads.events, wraps.events], [stored, 1]);
      assert.deepEqual([ads.eose, deletions.eose, wraps.eose], [1, 1, 1]);
      assert.equal(stats.verified, stored + 1);
      assert.equal(statusOf(pool).state, 'open'); assert.equal(statusOf(pool).penalty, 0);
    } finally { pool.close(); }
  }
});

test('stored adverts, deletions and gift wraps up to each filter limit all arrive, one replay after another or interleaved', async () => {
  for (const interleaved of [false, true]) {
    const { pool, s, ads, deletions, wraps } = await unlock();
    try {
      const replays = [[ads, AD_KIND, 50], [deletions, DELETION_KIND, 100], [wraps, WRAP_KIND, 100]];
      if (interleaved) { for (let i = 0; i < 100; i++) for (const [sub, kind, count] of replays) if (i < count) event(s, sub.id, fake(kind)); }
      else for (const [sub, kind, count] of replays) flood(s, sub.id, count, kind);
      for (const [sub] of replays) eose(s, sub.id);
      assert.deepEqual([ads.events, deletions.events, wraps.events], [50, 100, 100]);
      assert.deepEqual([ads.eose, deletions.eose, wraps.eose], [1, 1, 1]);
      assert.equal(statusOf(pool).penalty, 0);
    } finally { pool.close(); }
  }
});

test('EOSE forfeits the unused allowance: live traffic is limited to the burst and to 120 per minute', async () => {
  const { net, pool, subscribe, open, time } = setup();
  try {
    const ads = subscribe(adFilter(100)); await open();
    const s = net.sockets[0]; eose(s, ads.id); assert.equal(ads.eose, 1);
    const live = POOL_LIMITS.burst - 1; // the EOSE itself took one token
    flood(s, ads.id, 100); assert.equal(ads.events, live);
    eose(s, ads.id); flood(s, ads.id, 20); assert.equal(ads.events, live, 'a replayed EOSE grants nothing');
    time.ms += 1000; flood(s, ads.id, 20); assert.equal(ads.events, live + 2);
  } finally { pool.close(); }
});

test('a relay that never sends EOSE gets the allowance once: events and signature checks stop at the filter limit', async () => {
  const { net, pool, subscribe, open, stats, time } = setup();
  try {
    const ads = subscribe(adFilter(50)); await open();
    flood(net.sockets[0], ads.id, 2000);
    assert.equal(ads.events, 50); assert.equal(stats.verified, 50);
    time.ms += 500; flood(net.sockets[0], ads.id, 2000);
    assert.equal(ads.events, 51, 'withholding EOSE banks nothing: only the refilled token admits more');
  } finally { pool.close(); }
});

test('duplicates cost no signature work and cannot keep the pool parsing', async () => {
  const { net, pool, subscribe, open, stats } = setup();
  try {
    const ads = subscribe(adFilter(50)); await open();
    const s = net.sockets[0], frame = JSON.stringify(['EVENT', ads.id, fake()]);
    const cost = parseCost(() => { for (let i = 0; i < 5000; i++) s.deliver(frame); });
    assert.equal(cost.frames, inspectable(50));
    assert.equal(ads.events, 1); assert.equal(stats.verified, 1);
    flood(s, ads.id, 100); assert.equal(ads.events, 1, 'the inspection budget is spent, not renewed');
  } finally { pool.close(); }
});

test('the parse work of one connection is bounded in frames and bytes under a flood', async () => {
  const limits = Array(POOL_LIMITS.maxSubscriptionsPerRelay).fill(POOL_LIMITS.maxFilterLimit);
  for (const content of ['', 'x'.repeat(64_000)]) {
    const { net, pool, subscribe, open } = setup();
    try {
      const subs = limits.map(limit => subscribe(adFilter(limit), adFilter(limit))); await open();
      const s = net.sockets[0], frames = subs.map(sub => JSON.stringify(['EVENT', sub.id, fake(AD_KIND, content)]));
      const cost = parseCost(() => {
        for (let i = 0; i < 1500; i++) for (const frame of frames) s.deliver(frame);
        for (let i = 0; i < 5000; i++) s.deliver('["NOTICE","x"]');
      });
      assert.ok(cost.frames <= inspectable(...limits), `${cost.frames} frames`);
      assert.ok(cost.bytes <= inspectable(...limits) * FRAME_LIMITS.maxFrameBytes);
      assert.equal(statusOf(pool).state, 'open');
    } finally { pool.close(); }
  }
});

test('overload still disconnects a relay that keeps flooding after its allowance is spent', async () => {
  const { net, pool, subscribe, open, time } = setup({ timing: { ...FAST, backoffCeilingsMs: [60_000] }, random: () => 0.5 });
  try {
    const ads = subscribe(adFilter(10)); await open();
    for (let window = 0; window < 5 && statusOf(pool).state === 'open'; window++) { flood(net.sockets[0], ads.id, 60); time.ms += POOL_LIMITS.overloadWindowMs; }
    assert.equal(statusOf(pool).state, 'backoff'); assert.equal(statusOf(pool).reason, 'overload');
  } finally { pool.close(); }
});

test('the allowance never bypasses verification, filter, subscription or size checks', async () => {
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

test('CLOSED and an app close forfeit the allowance of that subscription only', async () => {
  const { net, pool, subscribe, open, stats } = setup();
  try {
    const ads = subscribe(adFilter(100)), wraps = subscribe(wrapFilter(100)), deletions = subscribe(deletionFilter(100)); await open();
    const s = net.sockets[0];
    s.deliver(JSON.stringify(['CLOSED', ads.id, 'x'])); deletions.close();
    flood(s, ads.id, 30); assert.equal(ads.events, 0); assert.equal(stats.verified, 0);
    flood(s, wraps.id, 100, WRAP_KIND); assert.equal(wraps.events, 100);
  } finally { pool.close(); }
});

test('a forfeited allowance is gone at once: over-bucket frames of an ended subscription are not even parsed', async () => {
  for (const end of ['relay-closed', 'app-close', 'eose']) {
    const { net, pool, subscribe, open } = setup();
    try {
      const ended = subscribe(adFilter(100)), other = subscribe(wrapFilter(100)); await open();
      const s = net.sockets[0];
      if (end === 'app-close') ended.close();
      else s.deliver(JSON.stringify(end === 'eose' ? ['EOSE', ended.id] : ['CLOSED', ended.id, 'x']));
      for (let i = 0; i < POOL_LIMITS.burst; i++) s.deliver('["NOTICE","x"]'); // spends the bucket, so only an allowance can admit more
      const late = JSON.stringify(['EVENT', ended.id, fake()]), lateEose = JSON.stringify(['EOSE', ended.id]);
      const cost = parseCost(() => { for (let i = 0; i < 50; i++) { s.deliver(late); s.deliver(lateEose); } });
      assert.equal(cost.frames, 0, `${end}: no inspection is left`);
      flood(s, other.id, 100, WRAP_KIND); assert.equal(other.events, 100, `${end}: the other allowance is whole`);
    } finally { pool.close(); }
  }
});

test('a spent inspection budget still admits exactly one EOSE inspection for that subscription', async () => {
  const { net, pool, subscribe, open } = setup();
  try {
    const ads = subscribe(adFilter(50)), wraps = subscribe(wrapFilter(100)); await open();
    const s = net.sockets[0], same = fake();
    for (let i = 0; i < 500; i++) event(s, ads.id, same); // duplicates spend the whole budget
    assert.equal(ads.events, 1);
    const cost = parseCost(() => { for (let i = 0; i < 50; i++) eose(s, ads.id); event(s, ads.id, fake()); });
    assert.equal(ads.eose, 1, 'the end of stored history is not lost'); assert.equal(ads.events, 1);
    assert.equal(cost.frames, 1, 'one inspection, then the subscription is live and shed unparsed');
    assert.equal(wraps.eose, 0); flood(s, wraps.id, 100, WRAP_KIND); eose(s, wraps.id);
    assert.deepEqual([wraps.events, wraps.eose], [100, 1]); assert.equal(statusOf(pool).penalty, 0);
  } finally { pool.close(); }
});

test('the reserved EOSE inspection cannot be renewed: malformed EOSE frames spend it once', async () => {
  const { net, pool, subscribe, open, time } = setup();
  try {
    const ads = subscribe(adFilter(50)); await open();
    const s = net.sockets[0], same = fake(); for (let i = 0; i < 500; i++) event(s, ads.id, same);
    const cost = parseCost(() => { for (let i = 0; i < 200; i++) s.deliver(`["EOSE","${ads.id}",{`); });
    assert.equal(cost.frames, 1); assert.equal(ads.eose, 0); assert.equal(statusOf(pool).penalty, 0);
    eose(s, ads.id); assert.equal(ads.eose, 0);
    time.ms += 500; eose(s, ads.id); assert.equal(ads.eose, 1, 'the ordinary bucket still ends the replay once a token is back');
  } finally { pool.close(); }
});

test('the allowance is per relay: one relay spending its own leaves the other relay untouched', async () => {
  const { net, pool, subscribe, open } = setup({ ids: ['relay-a', 'relay-b'] });
  try {
    const ads = subscribe(adFilter(50)); await open('relay-a'); await open('relay-b');
    flood(net.sockets[0], ads.id, 500); assert.equal(ads.events, 50);
    flood(net.sockets[1], ads.id, 500); assert.equal(ads.events, 100);
  } finally { pool.close(); }
});

test('a relay that keeps dropping the connection gets one allowance for each of seven connections, then is left alone', async () => {
  const { net, pool, subscribe } = setup();
  try {
    const ads = subscribe(adFilter(50)), perConnection = [];
    for (let i = 0; i <= POOL_LIMITS.maxReconnects; i++) {
      await until(() => net.sockets.length === i + 1 && statusOf(pool).state === 'open');
      const before = ads.events; flood(newest(net), ads.id, 200); perConnection.push(ads.events - before);
      newest(net).onclose({});
    }
    assert.deepEqual(perConnection, Array(1 + POOL_LIMITS.maxReconnects).fill(50));
    assert.equal(statusOf(pool).state, 'failed'); assert.equal(net.sockets.length, 1 + POOL_LIMITS.maxReconnects);
  } finally { pool.close(); }
});

test('a live advert flood after its EOSE does not spend the deletion and wrap history still on its way', async () => {
  const { pool, s, ads, deletions, wraps } = await unlock();
  try {
    flood(s, ads.id, 24); eose(s, ads.id);
    flood(s, ads.id, 600);
    flood(s, deletions.id, 100, DELETION_KIND); eose(s, deletions.id);
    flood(s, wraps.id, 1, WRAP_KIND); eose(s, wraps.id);
    assert.deepEqual([deletions.events, wraps.events], [100, 1]);
    assert.deepEqual([deletions.eose, wraps.eose], [1, 1]);
    assert.equal(statusOf(pool).state, 'open'); assert.equal(statusOf(pool).penalty, 0);
  } finally { pool.close(); }
});

test('one subscription flooded with new or repeated events before EOSE leaves the other histories whole', async () => {
  for (const repeated of [false, true]) {
    const { pool, s, ads, deletions, wraps } = await unlock();
    try {
      const same = fake(); for (let i = 0; i < 2000; i++) event(s, ads.id, repeated ? same : fake());
      assert.equal(ads.events, repeated ? 1 : 50);
      flood(s, deletions.id, 100, DELETION_KIND); eose(s, deletions.id);
      flood(s, wraps.id, 100, WRAP_KIND); eose(s, wraps.id);
      assert.deepEqual([deletions.events, wraps.events], [100, 100]);
      assert.deepEqual([deletions.eose, wraps.eose], [1, 1]);
    } finally { pool.close(); }
  }
});

test('an over-bucket frame that names no pending subscription is shed without being parsed', async () => {
  const { net, pool, subscribe, open } = setup();
  try {
    const ads = subscribe(adFilter(50)), wraps = subscribe(wrapFilter(100)); await open();
    const s = net.sockets[0]; eose(s, ads.id);
    flood(s, ads.id, 100); // empties the bucket
    const late = JSON.stringify(['EVENT', ads.id, fake()]);
    const cost = parseCost(() => {
      for (const frame of [late, '["NOTICE","x"]', '["CLOSED","' + wraps.id + '","x"]', '{not json', '["EVENT","nope",{}]', '["EVENT","s\\u0032",{}]']) s.deliver(frame);
    });
    assert.equal(cost.frames, 0);
    assert.equal(statusOf(pool).penalty, 0);
    s.deliver(JSON.stringify(['EVENT', wraps.id, fake(WRAP_KIND)], null, 1));
    assert.equal(wraps.events, 1, 'whitespace between the elements does not lose stored history');
  } finally { pool.close(); }
});
