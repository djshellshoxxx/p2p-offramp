import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyRelease } from '../../security/index.ts';
import { fixture } from '../../security/test/lib/release-fixture.mjs';
import {
  createDiagnostics,
  DIAGNOSTIC_LIMITS,
  DIAGNOSTIC_MODULES,
  DIAGNOSTIC_OPERATIONS,
  DIAGNOSTIC_ERRORS,
  DIAGNOSTIC_ROUTES,
  DIAGNOSTIC_CHAINS,
} from '../index.ts';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = (rng, list) => list[Math.floor(rng() * list.length)];
const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1));
const utf8 = new TextEncoder();
const dec = new TextDecoder();

const EVENT_FIELDS = [
  'v',
  'timeBucket',
  'releaseId',
  'module',
  'errorCode',
  'operation',
  'routeState',
  'chainNamespace',
  'storageSchema',
];

function randInput(rng) {
  return {
    module: pick(rng, DIAGNOSTIC_MODULES),
    errorCode: pick(rng, DIAGNOSTIC_ERRORS),
    operation: pick(rng, DIAGNOSTIC_OPERATIONS),
    routeState: pick(rng, DIAGNOSTIC_ROUTES),
    chainNamespace: pick(rng, DIAGNOSTIC_CHAINS),
  };
}

function hourBucket(nowSeconds) {
  return new Date(Math.floor(nowSeconds / 3600) * 3600_000).toISOString();
}

function assertDeepFrozen(value, ctx) {
  if (value === null || typeof value !== 'object' || value instanceof Uint8Array) return;
  assert.equal(Object.isFrozen(value), true, `expected frozen (${ctx})`);
  for (const key of Reflect.ownKeys(value)) {
    assertDeepFrozen(value[key], `${ctx}.${String(key)}`);
  }
}

function assertFailure(res, code, ctx) {
  assert.equal(res.ok, false, `expected failure ${code} (${ctx})`);
  assert.equal(res.error.code, code, `expected error.code=${code} (${ctx})`);
  assert.deepEqual(Object.keys(res.error), ['code'], `fixed error shape (${ctx})`);
  assert.equal(Object.isFrozen(res), true, `frozen failure (${ctx})`);
  assert.equal(Object.isFrozen(res.error), true, `frozen error (${ctx})`);
  assert.doesNotMatch(JSON.stringify(res), /SECRET_CANARY/, `no secret leak (${ctx})`);
}

async function createHarness({
  createdAt = 0,
  expiresAt = 2_592_000,
  minStorageSchema = 1,
  maxStorageSchema = 2,
  storageSchema = 1,
  initialTime = 1_000_000,
  verifyTime,
  isCurrent = () => true,
  storageOverride,
  clockOverride,
} = {}) {
  let time = initialTime;
  let verifyHighWater = initialTime;
  let raw = null;
  let reads = 0;
  let writes = 0;
  let clears = 0;
  const f = fixture(m => {
    m.createdAt = createdAt;
    m.expiresAt = expiresAt;
    m.minStorageSchema = minStorageSchema;
    m.maxStorageSchema = maxStorageSchema;
  });
  const verified = await verifyRelease(f.bytes, f.envelope, [f.key], 0, {
    ...f.options,
    nowSeconds: () => {
      if (verifyTime !== undefined) return verifyTime;
      if (time > verifyHighWater) verifyHighWater = time;
      return verifyHighWater;
    },
    isCurrent,
  });
  assert.equal(verified.ok, true, 'tag=diag-harness verifyRelease must succeed');
  const storage = storageOverride ?? {
    read() {
      reads++;
      return raw;
    },
    write(value) {
      writes++;
      raw = value;
    },
    clear() {
      clears++;
      raw = null;
    },
  };
  const service = createDiagnostics({
    storage,
    release: verified.value,
    storageSchema,
    nowSeconds: clockOverride ?? (() => time),
  });
  return {
    service,
    releaseId: f.manifest.releaseId,
    storageSchema,
    getTime: () => time,
    setTime: value => { time = value; },
    getRaw: () => raw,
    setRaw: value => { raw = value; },
    counts: () => ({ reads, writes, clears }),
  };
}

test('PBT: createDiagnostics multi-seed stateful model preserves ring bounds, monotonic high-water clock, snapshot/preview/confirm epoch binding, and defensive bytes', async () => {
  const seeds = [0x0d1a0001, 0x0d1a0002, 0x0d1a0003, 0x0d1a0004, 0x0d1a0005, 0x0d1a0006, 0x0d1a0007, 0x0d1a0008];
  const stats = {
    recordValid: 0,
    recordInvalid: 0,
    clockAdvance: 0,
    clockRollback: 0,
    expiredDrops: 0,
    collects: 0,
    previews: 0,
    confirms: 0,
    staleSnapshotRefusals: 0,
    stalePreviewRefusals: 0,
    clears: 0,
  };

  for (const seed of seeds) {
    const rng = mulberry32(seed);
    const h = await createHarness({ createdAt: 0, expiresAt: 2_592_000, initialTime: 100_000 });
    let modelEvents = [];
    let modelHighWater = 0;
    let modelEpoch = 0;
    const snapshots = []; // { snap, epoch, serialized }
    const previews = []; // { preview, epoch, serialized, expectedBytes, tampered }

    const applyClock = () => {
      const now = h.getTime();
      if (now > modelHighWater) modelHighWater = now;
      return modelHighWater;
    };

    const peekPruned = now => {
      const kept = [];
      let expired = false;
      for (const ev of modelEvents) {
        const ts = Date.parse(ev.timeBucket) / 1000;
        if (ts > now || now - ts >= DIAGNOSTIC_LIMITS.ageSeconds) {
          expired = true;
        } else {
          kept.push(ev);
        }
      }
      return { kept, expired };
    };

    const pruneExpired = now => {
      const { kept, expired } = peekPruned(now);
      modelEvents = kept;
      if (expired) stats.expiredDrops++;
      return expired;
    };

    const expectedSerialized = (events = modelEvents) => JSON.stringify({ v: 1, events });

    for (let step = 0; step < 90; step++) {
      const ctx = `seed=0x${seed.toString(16)} tag=diag-stateful step=${step}`;
      const roll = rng();

      if (roll < 0.28) {
        // Record valid event.
        const inp = randInput(rng);
        const now = applyClock();
        const res = h.service.record(inp);
        assert.equal(res.ok, true, ctx);
        assert.equal(Object.isFrozen(res), true, `${ctx} frozen`);

        pruneExpired(now);
        const ev = {
          v: 1,
          timeBucket: hourBucket(now),
          releaseId: h.releaseId,
          ...inp,
          storageSchema: h.storageSchema,
        };
        modelEvents.push(ev);
        while (
          modelEvents.length > DIAGNOSTIC_LIMITS.events ||
          utf8.encode(JSON.stringify({ v: 1, events: modelEvents })).length > DIAGNOSTIC_LIMITS.bytes
        ) {
          modelEvents.shift();
        }
        modelEpoch++;
        assert.equal(h.getRaw(), expectedSerialized(), `${ctx} storage parity`);
        assert.ok(utf8.encode(h.getRaw()).length <= DIAGNOSTIC_LIMITS.bytes, `${ctx} byte bound`);
        assert.ok(modelEvents.length <= DIAGNOSTIC_LIMITS.events, `${ctx} count bound`);
        stats.recordValid++;
      } else if (roll < 0.38) {
        // Record invalid / hostile input must not mutate storage or epoch (context() advances highWater before inputSnapshot throws).
        const beforeRaw = h.getRaw();
        const beforeWrites = h.counts().writes;
        let getterHits = 0;
        const variant = randInt(rng, 0, 5);
        let bad;
        if (variant === 0) {
          bad = { ...randInput(rng), errorCode: 'SECRET_CANARY' };
        } else if (variant === 1) {
          bad = { ...randInput(rng), extra: 'SECRET_CANARY' };
        } else if (variant === 2) {
          bad = Object.create(randInput(rng));
        } else if (variant === 3) {
          bad = { ...randInput(rng) };
          Object.defineProperty(bad, 'module', {
            enumerable: true,
            get() {
              getterHits++;
              return 'runtime';
            },
          });
        } else if (variant === 4) {
          bad = { ...randInput(rng) };
          Object.defineProperty(bad, 'operation', { value: 'init', enumerable: false });
        } else {
          bad = { module: 'runtime', errorCode: 'LOCKED' };
        }
        applyClock();
        const res = h.service.record(bad);
        assertFailure(res, 'REDACTION_FAILED', `${ctx} badVariant=${variant}`);
        assert.equal(getterHits, 0, `${ctx} zero getter hits`);
        assert.equal(h.getRaw(), beforeRaw, `${ctx} storage unchanged`);
        assert.equal(h.counts().writes, beforeWrites, `${ctx} no write on refusal`);
        stats.recordInvalid++;
      } else if (roll < 0.47) {
        // Advance clock from effective high-water (sometimes across 7-day boundary when events exist), staying inside 30-day manifest window.
        const maxSafe = 2_500_000;
        const base = Math.max(h.getTime(), modelHighWater);
        const jump = modelEvents.length > 0 && rng() < 0.35
          ? DIAGNOSTIC_LIMITS.ageSeconds + randInt(rng, 0, 7200)
          : randInt(rng, 0, 14_400);
        if (base + jump < maxSafe) {
          h.setTime(base + jump);
        } else {
          h.setTime(Math.min(maxSafe, base + randInt(rng, 0, 3600)));
        }
        stats.clockAdvance++;
      } else if (roll < 0.54) {
        // Roll wall clock backward; high-water mark prevents age resurrection.
        const rollback = randInt(rng, 3600, 900_000);
        h.setTime(Math.max(1000, h.getTime() - rollback));
        stats.clockRollback++;
      } else if (roll < 0.74) {
        // Collect diagnostics snapshot.
        const now = applyClock();
        const expired = pruneExpired(now);
        const res = h.service.collectDiagnostics();
        assert.equal(res.ok, true, ctx);
        assertDeepFrozen(res, ctx);
        assert.equal(res.value.configured, true, ctx);
        assert.deepEqual(res.value.events, modelEvents, `${ctx} collected events`);
        const expectedWarnings = [];
        if (expired) expectedWarnings.push('DISCARDED_EXPIRED');
        if (modelEvents.length === DIAGNOSTIC_LIMITS.events) expectedWarnings.push('CAP_REACHED');
        assert.deepEqual([...res.value.warnings].sort(), expectedWarnings.sort(), `${ctx} warnings`);
        const snapEntry = { snap: res.value, epoch: modelEpoch, serialized: expectedSerialized() };
        snapshots.push(snapEntry);
        stats.collects++;

        // Half the time when non-empty, immediately chain a randomized live preview (and optionally confirm) before epoch changes.
        if (res.value.events.length > 0 && rng() < 0.5) {
          const len = res.value.events.length;
          const k = randInt(rng, 1, Math.min(len, 6));
          const pool = Array.from({ length: len }, (_, i) => i);
          const indexes = [];
          for (let j = 0; j < k; j++) {
            const idx = randInt(rng, 0, pool.length - 1);
            indexes.push(pool.splice(idx, 1)[0]);
          }
          const prevRes = h.service.previewExport(res.value, indexes);
          assert.equal(prevRes.ok, true, `${ctx} chained live preview`);
          assertDeepFrozen(prevRes, `${ctx} chained preview frozen`);
          const selectedEvents = indexes.map(i => res.value.events[i]);
          const expectedJson = JSON.stringify(selectedEvents, null, 2);
          assert.equal(dec.decode(prevRes.value.bytes), expectedJson, `${ctx} chained preview bytes`);
          assert.equal(prevRes.value.rows.length, selectedEvents.length * EVENT_FIELDS.length, `${ctx} chained preview rows`);
          const prevEntry = {
            preview: prevRes.value,
            epoch: modelEpoch,
            serialized: snapEntry.serialized,
            expectedBytes: utf8.encode(expectedJson),
            tampered: false,
          };
          previews.push(prevEntry);
          stats.previews++;
          if (rng() < 0.6) {
            const confRes = h.service.confirmExport(prevRes.value);
            assert.equal(confRes.ok, true, `${ctx} chained confirm`);
            assert.deepEqual(confRes.value, prevEntry.expectedBytes, `${ctx} chained confirm bytes`);
            confRes.value[0] ^= 0xff;
            const confRes2 = h.service.confirmExport(prevRes.value);
            assert.equal(confRes2.ok, true, `${ctx} chained confirm repeatable`);
            assert.deepEqual(confRes2.value, prevEntry.expectedBytes, `${ctx} chained confirm defensive copy`);
            stats.confirms++;
          }
        }
      } else if (roll < 0.86 && snapshots.length > 0) {
        // Preview export: prefer live non-empty snapshot 75% of the time when available, else test stale/empty refusal.
        const now = applyClock();
        const peekedSerialized = expectedSerialized(peekPruned(now).kept);
        const liveSnaps = snapshots.filter(s => s.epoch === modelEpoch && s.serialized === peekedSerialized && s.snap.events.length > 0);
        const entry = liveSnaps.length > 0 && rng() < 0.75 ? liveSnaps[liveSnaps.length - 1] : pick(rng, snapshots);
        // SUT only invokes read(ctx) inside checkedSnapshot when entry.epoch === modelEpoch.
        if (entry.epoch === modelEpoch) pruneExpired(now);
        const isLive = entry.epoch === modelEpoch && entry.serialized === expectedSerialized();
        const len = entry.snap.events.length;

        if (!isLive) {
          const indexes = len > 0 ? [0] : [];
          const res = h.service.previewExport(entry.snap, indexes);
          assertFailure(res, 'REDACTION_FAILED', `${ctx} stale snapshot preview`);
          stats.staleSnapshotRefusals++;
        } else if (len > 0) {
          // Pick a random unique possibly out-of-order subset of indices.
          const k = randInt(rng, 1, Math.min(len, 6));
          const pool = Array.from({ length: len }, (_, i) => i);
          const indexes = [];
          for (let j = 0; j < k; j++) {
            const idx = randInt(rng, 0, pool.length - 1);
            indexes.push(pool.splice(idx, 1)[0]);
          }
          const res = h.service.previewExport(entry.snap, indexes);
          assert.equal(res.ok, true, `${ctx} live preview`);
          assertDeepFrozen(res, `${ctx} preview frozen`);
          const selectedEvents = indexes.map(i => entry.snap.events[i]);
          const expectedJson = JSON.stringify(selectedEvents, null, 2);
          assert.equal(dec.decode(res.value.bytes), expectedJson, `${ctx} preview bytes match order`);
          assert.equal(res.value.rows.length, selectedEvents.length * EVENT_FIELDS.length, `${ctx} preview rows`);
          for (let ei = 0; ei < selectedEvents.length; ei++) {
            for (let fi = 0; fi < EVENT_FIELDS.length; fi++) {
              const row = res.value.rows[ei * EVENT_FIELDS.length + fi];
              const field = EVENT_FIELDS[fi];
              assert.deepEqual(row, { event: ei + 1, field, value: String(selectedEvents[ei][field]) }, `${ctx} row[${ei},${field}]`);
            }
          }
          assert.deepEqual(res.value.warnings, entry.snap.warnings, `${ctx} preview warnings`);
          previews.push({
            preview: res.value,
            epoch: modelEpoch,
            serialized: entry.serialized,
            expectedBytes: utf8.encode(expectedJson),
            tampered: false,
          });
          stats.previews++;
        } else {
          // Empty snapshot: preview with [] or [0] must refuse.
          assertFailure(h.service.previewExport(entry.snap, []), 'REDACTION_FAILED', `${ctx} empty selection`);
          assertFailure(h.service.previewExport(entry.snap, [0]), 'REDACTION_FAILED', `${ctx} oob selection`);
        }
      } else if (roll < 0.95 && previews.length > 0) {
        // Confirm export: prefer live preview 75% of the time when available, else test stale/tampered refusal.
        const now = applyClock();
        const peekedSerialized = expectedSerialized(peekPruned(now).kept);
        const livePrevs = previews.filter(p => !p.tampered && p.epoch === modelEpoch && p.serialized === peekedSerialized);
        const entry = livePrevs.length > 0 && rng() < 0.75 ? livePrevs[livePrevs.length - 1] : pick(rng, previews);
        // SUT only invokes read(ctx) inside checkedSnapshot when entry.epoch === modelEpoch.
        if (entry.epoch === modelEpoch) pruneExpired(now);
        const isLive = !entry.tampered && entry.epoch === modelEpoch && entry.serialized === expectedSerialized();
        const res = h.service.confirmExport(entry.preview);
        if (isLive) {
          assert.equal(res.ok, true, `${ctx} live confirm`);
          assert.deepEqual(res.value, entry.expectedBytes, `${ctx} confirmed bytes`);
          // Mutate returned copy; must not corrupt preview's stored copy.
          res.value[0] ^= 0xff;
          const res2 = h.service.confirmExport(entry.preview);
          assert.equal(res2.ok, true, `${ctx} confirm repeatable`);
          assert.deepEqual(res2.value, entry.expectedBytes, `${ctx} defensive copy intact`);
          // Occasionally tamper preview.bytes in place to verify refusal.
          if (rng() < 0.25) {
            entry.preview.bytes[0] ^= 1;
            entry.tampered = true;
            assertFailure(h.service.confirmExport(entry.preview), 'REDACTION_FAILED', `${ctx} tampered preview bytes`);
          }
          stats.confirms++;
        } else {
          assertFailure(res, 'REDACTION_FAILED', `${ctx} stale/tampered confirm`);
          stats.stalePreviewRefusals++;
        }
      } else {
        // Clear diagnostics.
        const res = h.service.clearDiagnostics();
        assert.equal(res.ok, true, `${ctx} clear`);
        assert.equal(h.getRaw(), null, `${ctx} raw cleared`);
        modelEvents = [];
        modelEpoch++;
        stats.clears++;
      }
    }
  }

  assert.ok(stats.recordValid >= 100, `tag=diag-cov recordValid=${stats.recordValid}`);
  assert.ok(stats.recordInvalid >= 35, `tag=diag-cov recordInvalid=${stats.recordInvalid}`);
  assert.ok(stats.clockAdvance >= 30, `tag=diag-cov clockAdvance=${stats.clockAdvance}`);
  assert.ok(stats.clockRollback >= 15, `tag=diag-cov clockRollback=${stats.clockRollback}`);
  assert.ok(stats.expiredDrops >= 8, `tag=diag-cov expiredDrops=${stats.expiredDrops}`);
  assert.ok(stats.collects >= 40, `tag=diag-cov collects=${stats.collects}`);
  assert.ok(stats.previews >= 25, `tag=diag-cov previews=${stats.previews}`);
  assert.ok(stats.confirms >= 15, `tag=diag-cov confirms=${stats.confirms}`);
  assert.ok(stats.staleSnapshotRefusals >= 10, `tag=diag-cov staleSnap=${stats.staleSnapshotRefusals}`);
  assert.ok(stats.stalePreviewRefusals >= 5, `tag=diag-cov stalePrev=${stats.stalePreviewRefusals}`);
  assert.ok(stats.clears >= 10, `tag=diag-cov clears=${stats.clears}`);
});

test('PBT: exact ring cap (500 vs 501), exact 7-day expiry boundary, corrupt-neighbor survival, external tamper detection, and cross-instance isolation', async () => {
  const ctxCap = 'seed=0x0d1b0001 tag=diag-exact-caps';
  const h = await createHarness({ createdAt: 0, expiresAt: 2_592_000, initialTime: 3600 * 100 });

  // Fill exact 500 events with distinct deterministic error codes cycling across DIAGNOSTIC_ERRORS.
  for (let i = 0; i < DIAGNOSTIC_LIMITS.events; i++) {
    const res = h.service.record({
      module: DIAGNOSTIC_MODULES[i % DIAGNOSTIC_MODULES.length],
      errorCode: DIAGNOSTIC_ERRORS[i % DIAGNOSTIC_ERRORS.length],
      operation: DIAGNOSTIC_OPERATIONS[i % DIAGNOSTIC_OPERATIONS.length],
      routeState: DIAGNOSTIC_ROUTES[i % DIAGNOSTIC_ROUTES.length],
      chainNamespace: DIAGNOSTIC_CHAINS[i % DIAGNOSTIC_CHAINS.length],
    });
    assert.equal(res.ok, true, `${ctxCap} fill=${i}`);
  }
  const at500 = h.service.collectDiagnostics();
  assert.equal(at500.ok, true, `${ctxCap} collect500`);
  assert.equal(at500.value.events.length, 500, `${ctxCap} len500`);
  assert.deepEqual(at500.value.warnings, ['CAP_REACHED'], `${ctxCap} cap warning at 500`);
  assert.equal(at500.value.events[0].module, DIAGNOSTIC_MODULES[0], `${ctxCap} first=0`);

  // 501st record shifts out index 0 and retains exact 500 events.
  assert.equal(
    h.service.record({
      module: 'diagnostics',
      errorCode: 'REPORT_TOO_LARGE',
      operation: 'clearDiagnostics',
      routeState: 'verified-private',
      chainNamespace: 'solana',
    }).ok,
    true,
    `${ctxCap} record501`,
  );
  const at501 = h.service.collectDiagnostics();
  assert.equal(at501.ok, true, `${ctxCap} collect501`);
  assert.equal(at501.value.events.length, 500, `${ctxCap} len still 500`);
  assert.equal(at501.value.events[0].module, DIAGNOSTIC_MODULES[1], `${ctxCap} oldest shifted`);
  assert.equal(at501.value.events[499].errorCode, 'REPORT_TOO_LARGE', `${ctxCap} newest appended`);
  assert.deepEqual(at501.value.warnings, ['CAP_REACHED'], `${ctxCap} cap warning at 501`);

  // Exact 7-day age boundary: -1 second retained, 0 seconds expired, rollback cannot resurrect.
  const t0 = 3600 * 100;
  const hAge = await createHarness({ createdAt: 0, expiresAt: 2_592_000, initialTime: t0 });
  assert.equal(hAge.service.record(randInput(mulberry32(1))).ok, true, `${ctxCap} age seed`);
  hAge.setTime(t0 + DIAGNOSTIC_LIMITS.ageSeconds - 1);
  const beforeExpiry = hAge.service.collectDiagnostics();
  assert.equal(beforeExpiry.ok, true, `${ctxCap} age-1`);
  assert.equal(beforeExpiry.value.events.length, 1, `${ctxCap} retained at age-1`);
  assert.deepEqual(beforeExpiry.value.warnings, [], `${ctxCap} no expiry warning at age-1`);

  hAge.setTime(t0 + DIAGNOSTIC_LIMITS.ageSeconds);
  const atExpiry = hAge.service.collectDiagnostics();
  assert.equal(atExpiry.ok, true, `${ctxCap} age-exact`);
  assert.equal(atExpiry.value.events.length, 0, `${ctxCap} dropped at exact 7d`);
  assert.deepEqual(atExpiry.value.warnings, ['DISCARDED_EXPIRED'], `${ctxCap} expired warning`);

  // Clock rollback after expiry cannot bring back dropped event or extend future ages.
  hAge.setTime(t0);
  const afterRollback = hAge.service.collectDiagnostics();
  assert.equal(afterRollback.ok, true, `${ctxCap} rollback`);
  assert.equal(afterRollback.value.events.length, 0, `${ctxCap} no resurrection`);

  // Future timeBucket in storage is discarded as DISCARDED_EXPIRED.
  const goodSeed = {
    v: 1,
    timeBucket: hourBucket(t0 + DIAGNOSTIC_LIMITS.ageSeconds),
    releaseId: hAge.releaseId,
    module: 'runtime',
    errorCode: 'TIMEOUT',
    operation: 'init',
    routeState: 'direct',
    chainNamespace: 'none',
    storageSchema: 1,
  };
  const futureEvent = { ...goodSeed, timeBucket: hourBucket(t0 + DIAGNOSTIC_LIMITS.ageSeconds + 3600) };
  hAge.setRaw(JSON.stringify({ v: 1, events: [goodSeed, futureEvent] }));
  const futureCollect = hAge.service.collectDiagnostics();
  assert.equal(futureCollect.ok, true, `${ctxCap} future`);
  assert.deepEqual(futureCollect.value.events, [goodSeed], `${ctxCap} valid survives future neighbor`);
  assert.deepEqual(futureCollect.value.warnings, ['DISCARDED_EXPIRED'], `${ctxCap} future expired warning`);

  // Randomized corrupt-neighbor survival & durable scrubbing.
  const rng = mulberry32(0x0d1b0002);
  const hCorrupt = await createHarness({ createdAt: 0, expiresAt: 2_592_000, initialTime: 1_000_000 });
  const baseBucket = hourBucket(1_000_000);
  const makeGood = () => ({
    v: 1,
    timeBucket: baseBucket,
    releaseId: hCorrupt.releaseId,
    ...randInput(rng),
    storageSchema: 1,
  });

  for (let trial = 0; trial < 20; trial++) {
    const ctx = `seed=0x0d1b0002 tag=diag-corrupt-neighbors trial=${trial}`;
    const validRows = Array.from({ length: randInt(rng, 1, 6) }, () => makeGood());
    const corruptRows = [
      { ...makeGood(), releaseId: 'wrong-release' },
      { ...makeGood(), storageSchema: 2 },
      { ...makeGood(), extra: 'SECRET_CANARY' },
      { ...makeGood(), errorCode: 'NOT_AN_ALLOWLISTED_CODE' },
      { ...makeGood(), timeBucket: 'not-a-timestamp' },
      { ...makeGood(), timeBucket: '2026-02-30T00:00:00.000Z' },
      { ...makeGood(), v: 2 },
      'raw-string',
      null,
    ];
    const mixed = [];
    let vi = 0;
    let ci = 0;
    while (vi < validRows.length || ci < corruptRows.length) {
      if (vi < validRows.length && (ci >= corruptRows.length || rng() < 0.5)) {
        mixed.push(validRows[vi++]);
      } else {
        mixed.push(corruptRows[ci++]);
      }
    }
    hCorrupt.setRaw(JSON.stringify({ v: 1, events: mixed }));
    const first = hCorrupt.service.collectDiagnostics();
    assert.equal(first.ok, true, `${ctx} first collect`);
    assert.deepEqual(first.value.events, validRows, `${ctx} valid rows survive in exact order`);
    assert.deepEqual([...first.value.warnings].sort(), ['DISCARDED_EXPIRED', 'DISCARDED_INVALID'], `${ctx} discarded warnings`);
    assert.doesNotMatch(hCorrupt.getRaw(), /SECRET_CANARY/, `${ctx} secret scrubbed from storage`);

    // Second collect sees clean storage with no DISCARDED_INVALID warning.
    const second = hCorrupt.service.collectDiagnostics();
    assert.equal(second.ok, true, `${ctx} second collect`);
    assert.deepEqual(second.value.events, validRows, `${ctx} durable scrub`);
    assert.deepEqual(second.value.warnings, [], `${ctx} clean second collect`);
  }

  // Exact 1 MiB vs 1 MiB + 1 byte boundary on valid whitespace-padded JSON (tests diagnostics.ts:103 directly).
  const oneGood = makeGood();
  const baseValidJson = JSON.stringify({ v: 1, events: [oneGood] });
  const baseBytes = utf8.encode(baseValidJson).length;
  const exact1MiB = baseValidJson + ' '.repeat(DIAGNOSTIC_LIMITS.bytes - baseBytes);
  const over1MiB = baseValidJson + ' '.repeat(DIAGNOSTIC_LIMITS.bytes + 1 - baseBytes);
  assert.equal(utf8.encode(exact1MiB).length, DIAGNOSTIC_LIMITS.bytes, `${ctxCap} exact 1MiB byte len`);
  assert.equal(utf8.encode(over1MiB).length, DIAGNOSTIC_LIMITS.bytes + 1, `${ctxCap} over 1MiB byte len`);

  hCorrupt.setRaw(exact1MiB);
  const at1MiB = hCorrupt.service.collectDiagnostics();
  assert.equal(at1MiB.ok, true, `${ctxCap} exact 1MiB ok`);
  assert.deepEqual(at1MiB.value.events, [oneGood], `${ctxCap} exact 1MiB retained`);
  assert.deepEqual(at1MiB.value.warnings, [], `${ctxCap} exact 1MiB clean`);

  hCorrupt.setRaw(over1MiB);
  const above1MiB = hCorrupt.service.collectDiagnostics();
  assert.equal(above1MiB.ok, true, `${ctxCap} over 1MiB recovers`);
  assert.deepEqual(above1MiB.value.events, [], `${ctxCap} over 1MiB discarded`);
  assert.deepEqual(above1MiB.value.warnings, ['DISCARDED_INVALID'], `${ctxCap} over 1MiB warning`);

  // Corrupt outer envelopes (non-JSON, wrong version, 501 events, extra property).
  const arr501 = Array.from({ length: 501 }, () => makeGood());
  for (const raw of [
    '{broken',
    JSON.stringify({ v: 2, events: [] }),
    JSON.stringify({ v: 1, events: arr501 }),
    JSON.stringify({ v: 1, events: [], pad: 'extra' }),
  ]) {
    hCorrupt.setRaw(raw);
    const res = hCorrupt.service.collectDiagnostics();
    assert.equal(res.ok, true, `${ctxCap} outer corrupt recover`);
    assert.deepEqual(res.value.events, [], `${ctxCap} outer corrupt resets empty`);
    assert.deepEqual(res.value.warnings, ['DISCARDED_INVALID'], `${ctxCap} outer corrupt warning`);
  }

  // Invalid non-empty previewExport selections, external storage tampering, & cross-instance isolation.
  assert.equal(hCorrupt.service.record(randInput(rng)).ok, true, `${ctxCap} seed tamper`);
  const snap = hCorrupt.service.collectDiagnostics().value;
  for (const badSel of [[], [0, 0], [-1], [0.5], [snap.events.length], ['0'], null, {}]) {
    assertFailure(hCorrupt.service.previewExport(snap, badSel), 'REDACTION_FAILED', `${ctxCap} bad selection ${JSON.stringify(badSel)}`);
  }
  const prev = hCorrupt.service.previewExport(snap, [0]).value;
  hCorrupt.setRaw(JSON.stringify({ v: 1, events: [] }));
  assertFailure(hCorrupt.service.previewExport(snap, [0]), 'REDACTION_FAILED', `${ctxCap} external tamper blocks preview`);
  assertFailure(hCorrupt.service.confirmExport(prev), 'REDACTION_FAILED', `${ctxCap} external tamper blocks confirm`);

  // Cross-instance isolation.
  const other = await createHarness({ createdAt: 0, expiresAt: 2_592_000, initialTime: 1_000_000 });
  assert.equal(other.service.record(randInput(rng)).ok, true, `${ctxCap} other record`);
  assertFailure(other.service.previewExport(snap, [0]), 'REDACTION_FAILED', `${ctxCap} foreign snapshot`);
  assertFailure(other.service.confirmExport(prev), 'REDACTION_FAILED', `${ctxCap} foreign preview`);
});

test('PBT: release bounds, revocation purge, storage/clock faults, and secret-free failure sanitization across every entry point', async () => {
  const ctxRel = 'seed=0x0d1c0001 tag=diag-release-bounds';
  const sample = {
    module: 'runtime',
    errorCode: 'TIMEOUT',
    operation: 'init',
    routeState: 'direct',
    chainNamespace: 'none',
  };

  // Missing, forged, or shallow-cloned release values fail closed without touching storage.read; clear remains available.
  const fClone = fixture(m => { m.createdAt = 0; m.expiresAt = 2_592_000; });
  const liveProof = await verifyRelease(fClone.bytes, fClone.envelope, [fClone.key], 0, { ...fClone.options, nowSeconds: () => 1500 });
  assert.equal(liveProof.ok, true, `${ctxRel} live proof for clone test`);
  for (const badRelease of [undefined, null, {}, { ...liveProof.value }]) {
    let readCalls = 0;
    let clearCalls = 0;
    const svc = createDiagnostics({
      release: badRelease,
      storageSchema: 1,
      nowSeconds: () => 1500,
      storage: {
        read() { readCalls++; return null; },
        write() { assert.fail(`${ctxRel} write must not run`); },
        clear() { clearCalls++; },
      },
    });
    assertFailure(svc.record(sample), 'RELEASE_UNAVAILABLE', `${ctxRel} bad release record`);
    const coll = svc.collectDiagnostics();
    assert.equal(coll.ok, true, `${ctxRel} bad release collect ok`);
    assert.deepEqual(coll.value, { configured: false, events: [], warnings: [] }, `${ctxRel} bad release unconfigured`);
    assert.equal(svc.clearDiagnostics().ok, true, `${ctxRel} bad release clear ok`);
    assert.equal(readCalls, 0, `${ctxRel} bad release never reads storage`);
    assert.ok(clearCalls >= 2, `${ctxRel} bad release clear calls`);
  }

  // Exact createdAt / expiresAt boundaries (verifyTime held valid at 1500 so diagnostics.ts own bounds are isolated).
  for (const [time, shouldWork, label] of [
    [999, false, 'createdAt-1'],
    [1000, true, 'createdAt'],
    [1999, true, 'expiresAt-1'],
    [2000, false, 'expiresAt'],
  ]) {
    const h = await createHarness({ createdAt: 1000, expiresAt: 2000, initialTime: time, verifyTime: 1500 });
    const res = h.service.record(sample);
    if (shouldWork) {
      assert.equal(res.ok, true, `${ctxRel} ${label}`);
    } else {
      assertFailure(res, 'RELEASE_UNAVAILABLE', `${ctxRel} ${label}`);
    }
  }

  // Distinguish unclamped verifyRelease clock rollback (latches RELEASE_UNAVAILABLE & purges ring) from diagnostics-only rollback.
  {
    const ctxRb = 'seed=0x0d1c0003 tag=diag-verify-rollback';
    let sharedTime = 2000;
    let raw = null;
    const fRb = fixture(m => { m.createdAt = 0; m.expiresAt = 2_592_000; });
    const pRb = await verifyRelease(fRb.bytes, fRb.envelope, [fRb.key], 0, {
      ...fRb.options,
      nowSeconds: () => sharedTime,
    });
    assert.equal(pRb.ok, true, `${ctxRb} verify ok`);
    const svcRb = createDiagnostics({
      release: pRb.value,
      storageSchema: 1,
      nowSeconds: () => sharedTime,
      storage: { read: () => raw, write: v => { raw = v; }, clear: () => { raw = null; } },
    });
    assert.equal(svcRb.record(sample).ok, true, `${ctxRb} seed record`);
    assert.ok(raw && raw.length > 0, `${ctxRb} stored`);
    // Roll shared clock backward -> verifyRelease detects rollback, latches failure, diagnostics purges ring.
    sharedTime = 1500;
    assertFailure(svcRb.record(sample), 'RELEASE_UNAVAILABLE', `${ctxRb} verify rollback refuses record`);
    assert.equal(raw, null, `${ctxRb} verify rollback purged ring`);
    const collRb = svcRb.collectDiagnostics();
    assert.equal(collRb.ok, true, `${ctxRb} collect after verify rollback`);
    assert.deepEqual(collRb.value, { configured: false, events: [], warnings: [] }, `${ctxRb} unconfigured after verify rollback`);
  }

  // Exact minStorageSchema / maxStorageSchema bounds.
  for (const [schema, shouldWork] of [
    [0, false],
    [1, true],
    [2, true],
    [3, false],
    [1.5, false],
    [Number.NaN, false],
    [Number.POSITIVE_INFINITY, false],
  ]) {
    const h = await createHarness({ minStorageSchema: 1, maxStorageSchema: 2, storageSchema: schema });
    const res = h.service.record(sample);
    if (shouldWork) {
      assert.equal(res.ok, true, `${ctxRel} schema=${String(schema)}`);
    } else {
      assertFailure(res, 'RELEASE_UNAVAILABLE', `${ctxRel} schema=${String(schema)}`);
    }
  }

  // Invalid clock values fail with REDACTION_FAILED; clearDiagnostics remains operational.
  for (const badNow of [-1, 1.5, Number.NaN, 253402300800, Number.POSITIVE_INFINITY]) {
    const h = await createHarness({ clockOverride: () => badNow });
    assertFailure(h.service.record(sample), 'REDACTION_FAILED', `${ctxRel} badNow=${String(badNow)}`);
    assertFailure(h.service.collectDiagnostics(), 'REDACTION_FAILED', `${ctxRel} collect badNow=${String(badNow)}`);
    assert.equal(h.service.clearDiagnostics().ok, true, `${ctxRel} clear badNow=${String(badNow)}`);
  }
  const hThrowClock = await createHarness({ clockOverride: () => { throw new Error('SECRET_CANARY clock'); } });
  assertFailure(hThrowClock.service.record(sample), 'REDACTION_FAILED', `${ctxRel} throw clock`);
  assert.equal(hThrowClock.service.clearDiagnostics().ok, true, `${ctxRel} clear throw clock`);

  // Live-release failed clearDiagnostics() MUST still bump epoch and invalidate prior snapshots & previews (diagnostics.ts:81).
  {
    const ctxClearEpoch = 'seed=0x0d1c0004 tag=diag-clear-fail-epoch';
    let raw = null;
    let clearFails = true;
    const hLive = await createHarness({
      createdAt: 1000,
      expiresAt: 5000,
      initialTime: 1500,
      storageOverride: {
        read: () => raw,
        write: v => { raw = v; },
        clear: () => {
          if (clearFails) throw new Error('SECRET_CANARY live clear fail');
          raw = null;
        },
      },
    });
    assert.equal(hLive.service.record(sample).ok, true, `${ctxClearEpoch} record`);
    const snapLive = hLive.service.collectDiagnostics().value;
    const prevLive = hLive.service.previewExport(snapLive, [0]).value;
    assertFailure(hLive.service.clearDiagnostics(), 'STORAGE_UNAVAILABLE', `${ctxClearEpoch} clear throws`);
    assert.ok(raw && raw.length > 0, `${ctxClearEpoch} data still in storage`);
    // Release is still live and storage bytes are unchanged, yet epoch++ MUST invalidate snapLive & prevLive with REDACTION_FAILED!
    assertFailure(hLive.service.previewExport(snapLive, [0]), 'REDACTION_FAILED', `${ctxClearEpoch} old snapshot invalidated by epoch++`);
    assertFailure(hLive.service.confirmExport(prevLive), 'REDACTION_FAILED', `${ctxClearEpoch} old preview invalidated by epoch++`);
    clearFails = false;
    assert.equal(hLive.service.clearDiagnostics().ok, true, `${ctxClearEpoch} subsequent clear succeeds`);
  }

  // Release revocation & expiry purge ring on every operation (record, collect, preview, confirm)
  // AND when storage.clear() throws during purge, return STORAGE_UNAVAILABLE.
  for (const trigger of ['revoke', 'expire']) {
    for (const op of ['record', 'collect', 'preview', 'confirm']) {
      for (const clearThrows of [false, true]) {
        const ctx = `seed=0x0d1c0002 tag=diag-purge trigger=${trigger} op=${op} clearThrows=${clearThrows}`;
        let current = true;
        let raw = null;
        let clears = 0;
        const h = await createHarness({
          createdAt: 1000,
          expiresAt: 5000,
          initialTime: 1500,
          isCurrent: () => current,
          storageOverride: {
            read: () => raw,
            write: v => { raw = v; },
            clear: () => {
              clears++;
              if (clearThrows) throw new Error('SECRET_CANARY clear fail');
              raw = null;
            },
          },
        });
        assert.equal(h.service.record(sample).ok, true, `${ctx} seed record`);
        const snap = h.service.collectDiagnostics().value;
        const prev = h.service.previewExport(snap, [0]).value;
        assert.ok(raw && raw.length > 0, `${ctx} populated`);

        if (trigger === 'revoke') current = false;
        else h.setTime(5000);

        const res =
          op === 'record'
            ? h.service.record(sample)
            : op === 'collect'
              ? h.service.collectDiagnostics()
              : op === 'preview'
                ? h.service.previewExport(snap, [0])
                : h.service.confirmExport(prev);

        assert.equal(clears, 1, `${ctx} clearRing attempted once`);
        if (clearThrows) {
          assertFailure(res, 'STORAGE_UNAVAILABLE', `${ctx} clear failure surfaced`);
          assert.ok(raw && raw.length > 0, `${ctx} raw retained on failed clear`);
        } else if (op === 'collect') {
          assert.equal(res.ok, true, `${ctx} collect returns unconfigured`);
          assert.deepEqual(res.value, { configured: false, events: [], warnings: [] }, `${ctx} unconfigured shape`);
          assert.equal(raw, null, `${ctx} purged`);
        } else {
          assertFailure(res, 'RELEASE_UNAVAILABLE', `${ctx} op refused`);
          assert.equal(raw, null, `${ctx} purged`);
        }

        // Release revocation/expiry latches permanently in verifyRelease, so subsequent confirmExport stays refused with exact code.
        if (trigger === 'revoke') current = true;
        else h.setTime(1500);
        const confirmAfter = h.service.confirmExport(prev);
        assertFailure(
          confirmAfter,
          clearThrows ? 'STORAGE_UNAVAILABLE' : 'RELEASE_UNAVAILABLE',
          `${ctx} prior preview refused after latched release failure`,
        );
      }
    }
  }

  // Hostile storage faults (including revoked Proxy) never leak messages.
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  for (const thrown of [new Error('SECRET_CANARY storage'), revoked.proxy, 'SECRET_CANARY string']) {
    const hBadRead = await createHarness({
      storageOverride: {
        read: () => { throw thrown; },
        write: () => { throw thrown; },
        clear: () => { throw thrown; },
      },
    });
    assertFailure(hBadRead.service.record(sample), 'STORAGE_UNAVAILABLE', `${ctxRel} bad storage record`);
    assertFailure(hBadRead.service.collectDiagnostics(), 'STORAGE_UNAVAILABLE', `${ctxRel} bad storage collect`);
    assertFailure(hBadRead.service.clearDiagnostics(), 'STORAGE_UNAVAILABLE', `${ctxRel} bad storage clear`);
  }
});
