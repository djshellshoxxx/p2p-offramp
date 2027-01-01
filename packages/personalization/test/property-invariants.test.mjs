import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSavedReviewFavorites,
  REVIEW_FAVORITES_RECORD_ID,
  createTradeDraftStore,
} from '../index.ts';
import {
  encodeBase64url,
  encodeSavedReviewPayload,
  MAX_SAVED_REVIEWS,
  MAX_TRADE_TEMPLATES,
  TRADE_DRAFT_RECORD_ID,
} from '../../schemas/index.ts';

const utf8 = new TextEncoder();
const PREVIEW_LIFETIME_MS = 300_000;
const U256_MAX = (1n << 256n) - 1n;
const U128_MAX = (1n << 128n) - 1n;

function createPrng(seed) {
  let state = seed >>> 0;
  return {
    nextU32() {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0);
    },
    nextInt(min, max) {
      return min + (this.nextU32() % (max - min + 1));
    },
    pick(arr) {
      return arr[this.nextU32() % arr.length];
    },
    hex(bytes) {
      let out = '';
      for (let i = 0; i < bytes; i++) out += this.nextInt(0, 255).toString(16).padStart(2, '0');
      return out;
    },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

function assertDeepFrozen(value, tag, seen = new WeakSet()) {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return;
  if (seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, `${tag}: expected frozen object`);
  for (const key of Reflect.ownKeys(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (desc && 'value' in desc) assertDeepFrozen(desc.value, tag, seen);
  }
}

function makeSavedReviewRow(id, label, legacyV1 = false) {
  const termsBytes = utf8.encode(JSON.stringify({ review: label }));
  const payload = legacyV1
    ? encodeBase64url(utf8.encode(JSON.stringify({ format: 'p2p-offramp/saved-review/v1', bytes: encodeBase64url(termsBytes) })))
    : encodeSavedReviewPayload('file', termsBytes);
  return Object.freeze({ id, kind: 'trade', schemaVersion: 1, payload });
}

/**
 * Deterministic in-memory G02 CAS mock vault with session leases, revision checks,
 * optional async commit/list gates, and fault injection for concurrency & sanitization tests.
 */
function createMockVault(initialRows = [], profileId = '0123456789abcdef0123456789abcdef') {
  const rows = new Map();
  for (const row of initialRows) rows.set(row.id, Object.freeze({ ...row }));
  let revision = 0;
  let locked = false;
  const sessionId = '11223344556677889900aabbccddeeff';
  const listeners = new Set();
  let writes = 0;
  let beforeCommitHook = null;
  let afterCommitHook = null;
  let listFault = null;
  let commitFault = null;
  let commitResultOverride = null;

  const currentSession = () => locked ? null : Object.freeze({ profileId, sessionId, revision });

  const vault = {
    get revision() { return revision; },
    get writes() { return writes; },
    setBeforeCommit(fn) { beforeCommitHook = fn; },
    setAfterCommit(fn) { afterCommitHook = fn; },
    setListFault(fn) { listFault = fn; },
    setCommitFault(fn) { commitFault = fn; },
    setCommitResultOverride(fn) { commitResultOverride = fn; },
    snapshotRow(id) { return rows.get(id); },
    snapshotAll() { return [...rows.values()]; },
    putExternal(row) {
      rows.set(row.id, Object.freeze({ ...row }));
      revision++;
    },
    deleteExternal(id) {
      rows.delete(id);
      revision++;
    },
    revokeAll() {
      locked = true;
      for (const fn of [...listeners]) {
        try { fn(); } catch { /* ignore */ }
      }
      listeners.clear();
    },
    captureSession(session, onRevoked) {
      if (locked || !session || session.sessionId !== sessionId) {
        return Object.freeze({ ok: false, error: Object.freeze({ code: 'LOCKED', retryable: false, message: 'locked' }) });
      }
      let active = true;
      const revoke = () => {
        if (!active) return;
        active = false;
        listeners.delete(revoke);
        onRevoked?.();
      };
      listeners.add(revoke);
      const lease = Object.freeze({
        current: () => (active && !locked ? currentSession() : null),
        dispose: () => { active = false; listeners.delete(revoke); },
      });
      return Object.freeze({ ok: true, value: lease });
    },
    async list(sid) {
      if (listFault) return listFault();
      if (locked || sid !== sessionId) {
        return Object.freeze({ ok: false, error: Object.freeze({ code: 'LOCKED', retryable: false, message: 'locked' }) });
      }
      return Object.freeze({ ok: true, value: Object.freeze([...rows.values()]) });
    },
    async commit(sid, expectedRev, ops, signal, assertCurrent) {
      if (commitFault) return commitFault(ops);
      if (locked || sid !== sessionId) {
        return Object.freeze({ ok: false, error: Object.freeze({ code: 'LOCKED', retryable: false, message: 'locked' }) });
      }
      if (signal?.aborted) {
        return Object.freeze({ ok: false, error: Object.freeze({ code: 'CANCELLED', retryable: false, message: 'cancelled' }) });
      }
      if (beforeCommitHook) await beforeCommitHook(ops);
      if (signal?.aborted) {
        return Object.freeze({ ok: false, error: Object.freeze({ code: 'CANCELLED', retryable: false, message: 'cancelled' }) });
      }
      if (expectedRev !== revision) {
        return Object.freeze({ ok: false, error: Object.freeze({ code: 'CONFLICT', retryable: false, message: 'conflict' }) });
      }
      if (assertCurrent) {
        try {
          assertCurrent();
        } catch {
          return Object.freeze({ ok: false, error: Object.freeze({ code: 'CANCELLED', retryable: false, message: 'guard' }) });
        }
      }
      if (ops.length === 0) {
        return Object.freeze({ ok: true, value: revision });
      }
      for (const op of ops) {
        if (op.op === 'put') rows.set(op.record.id, Object.freeze({ ...op.record }));
        else if (op.op === 'delete') rows.delete(op.id);
      }
      revision++;
      writes++;
      if (afterCommitHook) await afterCommitHook(ops, revision);
      if (commitResultOverride) return commitResultOverride(revision);
      return Object.freeze({ ok: true, value: revision });
    },
  };

  return { vault, session: currentSession() };
}

function makeDefaults(rng) {
  const networkIds = ['evm-mainnet', 'evm-sepolia', 'evm-localnet', 'solana-localnet'];
  const deployments = ['escrow-v1', 'escrow-v2', 'escrow-local'];
  const assets = ['ETH', 'USDC', 'SOL', 'USDT'];
  const currencies = ['USD', 'EUR', 'CAD', 'GBP', 'JPY'];
  const bigAmt = rng.nextInt(0, 4) === 0
    ? String(U256_MAX)
    : String(BigInt(rng.nextInt(1, 9_999_999)) * (10n ** BigInt(rng.nextInt(0, 18))));
  const fiatAmt = rng.nextInt(0, 4) === 0
    ? String(U128_MAX)
    : String(rng.nextInt(1, 999_999));
  return Object.freeze({
    networkId: rng.pick(networkIds),
    deploymentId: rng.pick(deployments),
    assetId: rng.pick(assets),
    amountBaseUnits: bigAmt,
    fiatCurrency: rng.pick(currencies),
    fiatMinorUnits: fiatAmt,
    fiatScale: rng.nextInt(0, 6),
  });
}

function makeDistinctDefaults(rng, prev) {
  for (let i = 0; i < 32; i++) {
    const candidate = makeDefaults(rng);
    if (!prev || JSON.stringify(candidate) !== JSON.stringify(prev)) return candidate;
  }
  return Object.freeze({
    ...(prev ?? makeDefaults(rng)),
    fiatScale: ((prev?.fiatScale ?? 0) + 1) % 7,
  });
}

test('PBT: createSavedReviewFavorites multi-seed PRNG stateful model-checked campaign, concurrency, cancellation, caps, and fail-closed guards', async () => {
  const seeds = [0xfa701001, 0xfa701002, 0xfa701003];
  const seedsLabel = `seeds=[${seeds.map(s => `0x${s.toString(16)}`).join(',')}]`;

  let starNewHits = 0;
  let starIdempotentHits = 0;
  let unstarExistingHits = 0;
  let unstarAbsentHits = 0;
  let unstarDeletedSavedHits = 0;
  let starDeletedRefusedHits = 0;
  let starMissingRefusedHits = 0;
  let starNonReviewTradeRefusedHits = 0;
  let starLegacyV1Hits = 0;
  let limitExceededHits = 0;
  let starIdempotentAtCapHits = 0;
  let staleRevFutureHits = 0;
  let staleRevPastHits = 0;
  let malformedRowRefusedHits = 0;
  let externalRevokeLockedHits = 0;

  for (const seed of seeds) {
    const rng = createPrng(seed);
    const savedIds = [];
    for (let i = 0; i < MAX_SAVED_REVIEWS + 3; i++) {
      let id = rng.hex(16);
      while (savedIds.includes(id) || id === REVIEW_FAVORITES_RECORD_ID) id = rng.hex(16);
      savedIds.push(id);
    }
    const missingIds = [rng.hex(16), rng.hex(16)];
    const foreignRow = {
      id: 'aa'.repeat(16),
      kind: 'preference',
      schemaVersion: 7,
      payload: encodeBase64url(utf8.encode('unrelated-future-preference')),
    };
    const nonReviewTradeRow = {
      id: 'bb'.repeat(16),
      kind: 'trade',
      schemaVersion: 1,
      payload: encodeBase64url(utf8.encode(JSON.stringify({ format: 'unrelated-trade-record', version: 1 }))),
    };
    const legacySavedId = 'cc'.repeat(16);
    const legacySavedRow = makeSavedReviewRow(legacySavedId, 'legacy-v1-review', true);

    const initialRows = [
      ...savedIds.map((id, idx) => makeSavedReviewRow(id, `rev-${idx}`)),
      foreignRow,
      nonReviewTradeRow,
      legacySavedRow,
    ];
    const { vault, session } = createMockVault(initialRows);
    const liveSaved = new Set(savedIds);
    const modelFavs = [];
    let modelRev = 0;

    const mgrRes = createSavedReviewFavorites({ vault, session });
    assert.equal(mgrRes.ok, true, `seed=0x${seed.toString(16)} tag=fav-create`);
    const mgr = mgrRes.value;

    try {
      // Explicitly verify legacy saved-review/v1 row is recognized and non-saved-review kind='trade' row is refused
      const nonReviewWritesBefore = vault.writes;
      const nonReviewRes = await mgr.set(nonReviewTradeRow.id, true, modelRev);
      assert.equal(nonReviewRes.ok, false, `seed=0x${seed.toString(16)} tag=fav-nonreview-trade-refused`);
      assert.equal(nonReviewRes.error.code, 'NOT_FOUND', `seed=0x${seed.toString(16)} tag=fav-nonreview-trade-code`);
      assertDeepFrozen(nonReviewRes, `seed=0x${seed.toString(16)} tag=fav-nonreview-trade-frozen`);
      assert.equal(vault.writes, nonReviewWritesBefore, `seed=0x${seed.toString(16)} tag=fav-nonreview-trade-no-write`);
      starNonReviewTradeRefusedHits++;

      const legacyRes = await mgr.set(legacySavedId, true, modelRev);
      assert.equal(legacyRes.ok, true, `seed=0x${seed.toString(16)} tag=fav-legacy-v1-star`);
      assertDeepFrozen(legacyRes, `seed=0x${seed.toString(16)} tag=fav-legacy-v1-frozen`);
      modelRev++;
      modelFavs.push(legacySavedId);
      const legacyUnstar = await mgr.set(legacySavedId, false, modelRev);
      assert.equal(legacyUnstar.ok, true, `seed=0x${seed.toString(16)} tag=fav-legacy-v1-unstar`);
      modelRev++;
      modelFavs.splice(modelFavs.indexOf(legacySavedId), 1);
      starLegacyV1Hits++;

      for (let step = 0; step < 55; step++) {
        const tag = `seed=0x${seed.toString(16)} tag=fav-step-${step}`;
        const roll = rng.nextInt(0, 99);

        if (roll < 38) {
          const targetId = rng.pick([...liveSaved]);
          const writesBefore = vault.writes;
          const res = await mgr.set(targetId, true, modelRev);
          const already = modelFavs.includes(targetId);
          if (!already && modelFavs.length >= MAX_SAVED_REVIEWS) {
            assert.equal(res.ok, false, `${tag}: starring 9th distinct review must refuse`);
            assert.equal(res.error.code, 'LIMIT_EXCEEDED', `${tag}: LIMIT_EXCEEDED code`);
            assertDeepFrozen(res, tag);
            assert.equal(vault.writes, writesBefore, `${tag}: LIMIT_EXCEEDED writes nothing`);
            limitExceededHits++;
          } else {
            assert.equal(res.ok, true, `${tag}: star live saved review succeeds`);
            assertDeepFrozen(res, tag);
            modelRev++;
            if (!already) {
              modelFavs.push(targetId);
              starNewHits++;
            } else {
              starIdempotentHits++;
              if (modelFavs.length === MAX_SAVED_REVIEWS) starIdempotentAtCapHits++;
            }
            assert.deepEqual(res.value, {
              recordId: targetId,
              favorite: true,
              revision: modelRev,
              persisted: true,
              sessionCurrent: true,
            }, `${tag}: star receipt`);
          }
        } else if (roll < 56) {
          const targetId = rng.nextInt(0, 2) === 0 && modelFavs.length > 0
            ? rng.pick(modelFavs)
            : rng.pick([...liveSaved, ...missingIds]);
          const wasStarred = modelFavs.includes(targetId);
          const res = await mgr.set(targetId, false, modelRev);
          assert.equal(res.ok, true, `${tag}: unstar succeeds`);
          assertDeepFrozen(res, tag);
          modelRev++;
          if (wasStarred) {
            modelFavs.splice(modelFavs.indexOf(targetId), 1);
            unstarExistingHits++;
          } else {
            unstarAbsentHits++;
          }
          assert.deepEqual(res.value, {
            recordId: targetId,
            favorite: false,
            revision: modelRev,
            persisted: true,
            sessionCurrent: true,
          }, `${tag}: unstar receipt`);
        } else if (roll < 68) {
          const targetId = rng.pick([...missingIds, foreignRow.id]);
          const writesBefore = vault.writes;
          const res = await mgr.set(targetId, true, modelRev);
          assert.equal(res.ok, false, `${tag}: starring missing/non-review must refuse`);
          assert.equal(res.error.code, 'NOT_FOUND', `${tag}: NOT_FOUND code`);
          assertDeepFrozen(res, tag);
          assert.equal(vault.writes, writesBefore, `${tag}: NOT_FOUND writes nothing`);
          starMissingRefusedHits++;
        } else if (roll < 78) {
          const usePast = modelRev > 0 && rng.nextInt(0, 1) === 0;
          const staleRev = usePast ? modelRev - 1 : modelRev + 1;
          const targetId = rng.pick([...liveSaved]);
          const writesBefore = vault.writes;
          const res = await mgr.set(targetId, true, staleRev);
          assert.equal(res.ok, false, `${tag}: stale expectedRevision must refuse`);
          assert.equal(res.error.code, 'CONFLICT', `${tag}: CONFLICT code`);
          assertDeepFrozen(res, tag);
          assert.equal(vault.writes, writesBefore, `${tag}: CONFLICT writes nothing`);
          if (usePast) staleRevPastHits++;
          else staleRevFutureHits++;
        } else if (roll < 88 && modelFavs.length > 0 && liveSaved.size > 4) {
          const victim = rng.pick(modelFavs);
          vault.deleteExternal(victim);
          liveSaved.delete(victim);
          modelRev++;
          const writesBefore = vault.writes;
          const reStar = await mgr.set(victim, true, modelRev);
          assert.equal(reStar.ok, false, `${tag}: re-starring deleted review refuses NOT_FOUND`);
          assert.equal(reStar.error.code, 'NOT_FOUND', `${tag}: deleted re-star NOT_FOUND`);
          assertDeepFrozen(reStar, tag);
          assert.equal(vault.writes, writesBefore, `${tag}: deleted re-star writes nothing`);
          starDeletedRefusedHits++;
          const unstar = await mgr.set(victim, false, modelRev);
          assert.equal(unstar.ok, true, `${tag}: unstarring deleted review succeeds`);
          assertDeepFrozen(unstar, tag);
          modelFavs.splice(modelFavs.indexOf(victim), 1);
          modelRev++;
          assert.deepEqual(unstar.value, {
            recordId: victim,
            favorite: false,
            revision: modelRev,
            persisted: true,
            sessionCurrent: true,
          }, `${tag}: unstar deleted receipt`);
          unstarDeletedSavedHits++;
        } else {
          const listed = await mgr.list();
          assert.equal(listed.ok, true, `${tag}: list succeeds`);
          assertDeepFrozen(listed, tag);
          assert.deepEqual(listed.value, { revision: modelRev, recordIds: modelFavs }, `${tag}: list matches model`);
        }

        assert.deepEqual(vault.snapshotRow(foreignRow.id), foreignRow, `${tag}: foreign preference preserved`);
      }

      // Guarantee idempotent re-star at exact MAX_SAVED_REVIEWS cap & LIMIT_EXCEEDED on 9th
      let extraIdx = 0;
      while (liveSaved.size < MAX_SAVED_REVIEWS + 1) {
        const extraId = rng.hex(16);
        if (!liveSaved.has(extraId) && extraId !== REVIEW_FAVORITES_RECORD_ID && extraId !== foreignRow.id && extraId !== nonReviewTradeRow.id) {
          vault.putExternal(makeSavedReviewRow(extraId, `extra-${extraIdx++}`));
          liveSaved.add(extraId);
          modelRev++;
        }
      }
      const liveArr = [...liveSaved];
      for (const id of liveArr) {
        if (modelFavs.length >= MAX_SAVED_REVIEWS) break;
        if (!modelFavs.includes(id)) {
          const r = await mgr.set(id, true, modelRev);
          assert.equal(r.ok, true, `seed=0x${seed.toString(16)} tag=fav-fill-${id}`);
          modelFavs.push(id);
          modelRev++;
        }
      }
      assert.equal(modelFavs.length, MAX_SAVED_REVIEWS, `seed=0x${seed.toString(16)} tag=fav-filled-to-cap`);
      const reStarCap = await mgr.set(modelFavs[0], true, modelRev);
      assert.equal(reStarCap.ok, true, `seed=0x${seed.toString(16)} tag=fav-restar-at-cap`);
      assertDeepFrozen(reStarCap, `seed=0x${seed.toString(16)} tag=fav-restar-at-cap-frozen`);
      modelRev++;
      starIdempotentAtCapHits++;
      const ninth = liveArr.find(id => !modelFavs.includes(id));
      assert.ok(ninth !== undefined, `seed=0x${seed.toString(16)} tag=fav-has-9th`);
      const writesBefore9th = vault.writes;
      const overCap = await mgr.set(ninth, true, modelRev);
      assert.equal(overCap.ok, false, `seed=0x${seed.toString(16)} tag=fav-9th-refused`);
      assert.equal(overCap.error.code, 'LIMIT_EXCEEDED', `seed=0x${seed.toString(16)} tag=fav-9th-code`);
      assertDeepFrozen(overCap, `seed=0x${seed.toString(16)} tag=fav-9th-frozen`);
      assert.equal(vault.writes, writesBefore9th, `seed=0x${seed.toString(16)} tag=fav-9th-no-write`);
      limitExceededHits++;

      // Final list parity
      const finalList = await mgr.list();
      assert.equal(finalList.ok, true, `seed=0x${seed.toString(16)} tag=fav-final-list`);
      assert.deepEqual(finalList.value, { revision: modelRev, recordIds: modelFavs }, `seed=0x${seed.toString(16)} tag=fav-final-parity`);

      // Invalid inputs (uppercase hex, non-boolean favorite, invalid expectedRevision, bad AbortSignals)
      for (const [label, fn] of [
        ['bad-id', () => mgr.set('not-hex-32', true, modelRev)],
        ['upper-hex', () => mgr.set(liveArr[0].toUpperCase(), true, modelRev)],
        ['non-bool-fav', () => mgr.set(liveArr[0], 'yes', modelRev)],
        ['neg-rev', () => mgr.set(liveArr[0], true, -1)],
        ['frac-rev', () => mgr.set(liveArr[0], true, 1.5)],
        ['nan-rev', () => mgr.set(liveArr[0], true, Number.NaN)],
        ['forged-sig', () => mgr.list({ aborted: false, addEventListener() {}, removeEventListener() {} })],
        ['throwing-proxy-sig', () => mgr.list(new Proxy(new AbortController().signal, { get() { throw new Error('SECRET_TRAP'); } }))],
      ]) {
        const res = await fn();
        assert.equal(res.ok, false, `seed=0x${seed.toString(16)} tag=fav-inv-${label}`);
        assert.equal(res.error.code, 'INVALID_INPUT', `seed=0x${seed.toString(16)} tag=fav-inv-${label}-code`);
        assertDeepFrozen(res, `seed=0x${seed.toString(16)} tag=fav-inv-${label}-frozen`);
        assert.equal(res.error.message.includes('SECRET'), false, `seed=0x${seed.toString(16)} tag=fav-inv-${label}-no-leak`);
      }

      const preAborted = new AbortController();
      preAborted.abort();
      const abortRes = await mgr.list(preAborted.signal);
      assert.equal(abortRes.ok, false, `seed=0x${seed.toString(16)} tag=fav-abort`);
      assert.equal(abortRes.error.code, 'CANCELLED', `seed=0x${seed.toString(16)} tag=fav-abort-code`);

      // Malformed favorites rows (all structural failure modes) fail closed with UNSUPPORTED_VERSION and NEVER overwrite
      const dupId = liveArr[0];
      const nineIds = liveArr.slice(0, MAX_SAVED_REVIEWS + 1);
      const malformedRows = [
        ['format-v2', { id: REVIEW_FAVORITES_RECORD_ID, kind: 'preference', schemaVersion: 1, payload: encodeBase64url(utf8.encode(JSON.stringify({ format: 'p2p-offramp/saved-review-favorites/v2', recordIds: [] }))) }],
        ['dup-ids', { id: REVIEW_FAVORITES_RECORD_ID, kind: 'preference', schemaVersion: 1, payload: encodeBase64url(utf8.encode(JSON.stringify({ format: 'p2p-offramp/saved-review-favorites/v1', recordIds: [dupId, dupId] }))) }],
        ['over-cap-9', { id: REVIEW_FAVORITES_RECORD_ID, kind: 'preference', schemaVersion: 1, payload: encodeBase64url(utf8.encode(JSON.stringify({ format: 'p2p-offramp/saved-review-favorites/v1', recordIds: nineIds }))) }],
        ['non-canonical-json', { id: REVIEW_FAVORITES_RECORD_ID, kind: 'preference', schemaVersion: 1, payload: encodeBase64url(utf8.encode('{ "format" : "p2p-offramp/saved-review-favorites/v1", "recordIds": [] }')) }],
        ['wrong-kind', { id: REVIEW_FAVORITES_RECORD_ID, kind: 'trade', schemaVersion: 1, payload: encodeBase64url(utf8.encode(JSON.stringify({ format: 'p2p-offramp/saved-review-favorites/v1', recordIds: [] }))) }],
        ['wrong-schema', { id: REVIEW_FAVORITES_RECORD_ID, kind: 'preference', schemaVersion: 2, payload: encodeBase64url(utf8.encode(JSON.stringify({ format: 'p2p-offramp/saved-review-favorites/v1', recordIds: [] }))) }],
      ];
      for (const [label, corruptRow] of malformedRows) {
        vault.putExternal(corruptRow);
        modelRev++;
        const writesBefore = vault.writes;
        const badRead = await mgr.list();
        assert.equal(badRead.ok, false, `seed=0x${seed.toString(16)} tag=fav-corrupt-${label}-read`);
        assert.equal(badRead.error.code, 'UNSUPPORTED_VERSION', `seed=0x${seed.toString(16)} tag=fav-corrupt-${label}-read-code`);
        const badWrite = await mgr.set(liveArr[0], true, modelRev);
        assert.equal(badWrite.ok, false, `seed=0x${seed.toString(16)} tag=fav-corrupt-${label}-write`);
        assert.equal(badWrite.error.code, 'UNSUPPORTED_VERSION', `seed=0x${seed.toString(16)} tag=fav-corrupt-${label}-write-code`);
        assert.equal(vault.writes, writesBefore, `seed=0x${seed.toString(16)} tag=fav-corrupt-${label}-no-write`);
        assert.deepEqual(vault.snapshotRow(REVIEW_FAVORITES_RECORD_ID), corruptRow, `seed=0x${seed.toString(16)} tag=fav-corrupt-${label}-preserved`);
      }
      malformedRowRefusedHits++;

      // External vault revocation permanently locks manager
      vault.revokeAll();
      const lockedRes = await mgr.list();
      assert.equal(lockedRes.ok, false, `seed=0x${seed.toString(16)} tag=fav-revoked`);
      assert.equal(lockedRes.error.code, 'LOCKED', `seed=0x${seed.toString(16)} tag=fav-revoked-code`);
      externalRevokeLockedHits++;
    } finally {
      mgr.dispose();
    }
  }

  // Concurrency, mid-flight cancel/abort, durable-receipt post-write survival, isCurrent retirement, direct dispose, error sanitization
  {
    const seedTag = 'seed=0xfa701999';
    const r0 = '10'.repeat(16);
    const { vault, session } = createMockVault([makeSavedReviewRow(r0, 'conc-review')]);
    const mgrRes = createSavedReviewFavorites({ vault, session });
    assert.equal(mgrRes.ok, true, `${seedTag} tag=fav-conc-create`);
    const mgr = mgrRes.value;
    try {
      // 1. Overlapping call -> CONFLICT, and mid-flight mgr.cancel() while paused inside commit -> CANCELLED with 0 writes
      const gate = deferred();
      const entered1 = deferred();
      let enterCount1 = 0;
      vault.setBeforeCommit(async ops => {
        if (ops.length > 0) {
          enterCount1++;
          entered1.resolve();
          await gate.promise;
        }
      });
      const writesBefore = vault.writes;
      const inflight = mgr.set(r0, true, 0);
      await entered1.promise;
      assert.equal(enterCount1, 1, `${seedTag} tag=fav-gate1-entered`);
      const overlap = await mgr.list();
      assert.equal(overlap.ok, false, `${seedTag} tag=fav-overlap-refused`);
      assert.equal(overlap.error.code, 'CONFLICT', `${seedTag} tag=fav-overlap-code`);
      mgr.cancel();
      gate.resolve();
      const cancelled = await inflight;
      assert.equal(cancelled.ok, false, `${seedTag} tag=fav-cancel-before-write`);
      assert.equal(cancelled.error.code, 'CANCELLED', `${seedTag} tag=fav-cancel-before-write-code`);
      assert.equal(vault.writes, writesBefore, `${seedTag} tag=fav-cancel-zero-writes`);
      vault.setBeforeCommit(null);

      // 2. Mid-flight AbortSignal abort while paused inside commit -> CANCELLED with 0 writes
      const gate2 = deferred();
      const entered2 = deferred();
      let enterCount2 = 0;
      const ac = new AbortController();
      vault.setBeforeCommit(async ops => {
        if (ops.length > 0) {
          enterCount2++;
          entered2.resolve();
          await gate2.promise;
        }
      });
      const inflight2 = mgr.set(r0, true, 0, ac.signal);
      await entered2.promise;
      assert.equal(enterCount2, 1, `${seedTag} tag=fav-gate2-entered`);
      ac.abort();
      gate2.resolve();
      const sigCancelled = await inflight2;
      assert.equal(sigCancelled.ok, false, `${seedTag} tag=fav-sig-abort-before-write`);
      assert.equal(sigCancelled.error.code, 'CANCELLED', `${seedTag} tag=fav-sig-abort-code`);
      assert.equal(vault.writes, writesBefore, `${seedTag} tag=fav-sig-abort-zero-writes`);
      vault.setBeforeCommit(null);

      // 3. Vault error sanitization (foreign throw, getter-trapped error wrapper, unknown code -> STORAGE_UNAVAILABLE, no SECRET leak)
      for (const [label, fault] of [
        ['foreign-throw', () => { throw new Error('SECRET_VAULT_EXPLOSION'); }],
        ['trapped-error-getter', () => ({ ok: false, get error() { throw new Error('SECRET_GETTER'); } })],
        ['unknown-code', () => ({ ok: false, error: { code: 'SECRET_CUSTOM_CODE', message: 'SECRET_MSG' } })],
      ]) {
        vault.setListFault(fault);
        const res = await mgr.list();
        assert.equal(res.ok, false, `${seedTag} tag=fav-sanitize-${label}`);
        assert.equal(res.error.code, 'STORAGE_UNAVAILABLE', `${seedTag} tag=fav-sanitize-${label}-code`);
        assert.equal(res.error.message.includes('SECRET'), false, `${seedTag} tag=fav-sanitize-${label}-no-leak`);
      }
      vault.setListFault(null);

      // 4. Durable receipt survives post-write revocation with sessionCurrent: false
      vault.setAfterCommit(async () => { vault.revokeAll(); });
      const durable = await mgr.set(r0, true, 0);
      assert.equal(durable.ok, true, `${seedTag} tag=fav-durable-survives-revoke`);
      assert.deepEqual(durable.value, {
        recordId: r0,
        favorite: true,
        revision: 1,
        persisted: true,
        sessionCurrent: false,
      }, `${seedTag} tag=fav-durable-receipt-sessionCurrent-false`);
      vault.setAfterCommit(null);
    } finally {
      mgr.dispose();
    }

    // 5. isCurrent A -> false -> true permanently retires manager to LOCKED, and throwing isCurrent -> LOCKED
    for (const [label, mode] of [['flips-false', 'flip'], ['throws', 'throw']]) {
      const { vault: v2, session: s2 } = createMockVault([makeSavedReviewRow(r0, 'iscurrent')]);
      let flag = true;
      let shouldThrow = false;
      const m2Res = createSavedReviewFavorites({
        vault: v2,
        session: s2,
        isCurrent: () => { if (shouldThrow) throw new Error('SECRET_ISCURRENT'); return flag; },
      });
      assert.equal(m2Res.ok, true, `${seedTag} tag=fav-iscur-${label}-create`);
      const m2 = m2Res.value;
      try {
        if (mode === 'flip') flag = false;
        else shouldThrow = true;
        const locked1 = await m2.list();
        assert.equal(locked1.ok, false, `${seedTag} tag=fav-iscur-${label}-1`);
        assert.equal(locked1.error.code, 'LOCKED', `${seedTag} tag=fav-iscur-${label}-1-code`);
        assert.equal(locked1.error.message.includes('SECRET'), false, `${seedTag} tag=fav-iscur-${label}-no-leak`);
        flag = true;
        shouldThrow = false;
        const locked2 = await m2.list();
        assert.equal(locked2.ok, false, `${seedTag} tag=fav-iscur-${label}-permanent`);
        assert.equal(locked2.error.code, 'LOCKED', `${seedTag} tag=fav-iscur-${label}-permanent-code`);
      } finally {
        m2.dispose();
      }
    }

    // 6. Direct mgr.dispose() permanently locks
    const { vault: v3, session: s3 } = createMockVault([makeSavedReviewRow(r0, 'dispose')]);
    const m3Res = createSavedReviewFavorites({ vault: v3, session: s3 });
    assert.equal(m3Res.ok, true, `${seedTag} tag=fav-direct-dispose-create`);
    m3Res.value.dispose();
    const afterDispose = await m3Res.value.list();
    assert.equal(afterDispose.ok, false, `${seedTag} tag=fav-direct-dispose-locked`);
    assert.equal(afterDispose.error.code, 'LOCKED', `${seedTag} tag=fav-direct-dispose-code`);
  }

  // Strict non-vacuity assertions
  assert.ok(starNewHits >= 15, `${seedsLabel} tag=cov-fav-star-new`);
  assert.ok(starIdempotentHits >= 3, `${seedsLabel} tag=cov-fav-star-idem`);
  assert.ok(unstarExistingHits >= 3, `${seedsLabel} tag=cov-fav-unstar-existing`);
  assert.ok(unstarAbsentHits >= 1, `${seedsLabel} tag=cov-fav-unstar-absent`);
  assert.ok(unstarDeletedSavedHits >= 1, `${seedsLabel} tag=cov-fav-unstar-deleted`);
  assert.ok(starDeletedRefusedHits >= 1, `${seedsLabel} tag=cov-fav-star-deleted-refused`);
  assert.ok(starMissingRefusedHits >= 3, `${seedsLabel} tag=cov-fav-star-missing`);
  assert.equal(starNonReviewTradeRefusedHits, 3, `${seedsLabel} tag=cov-fav-nonreview-trade`);
  assert.equal(starLegacyV1Hits, 3, `${seedsLabel} tag=cov-fav-legacy-v1`);
  assert.ok(limitExceededHits >= 3, `${seedsLabel} tag=cov-fav-limit`);
  assert.ok(starIdempotentAtCapHits >= 3, `${seedsLabel} tag=cov-fav-idem-at-cap`);
  assert.ok(staleRevFutureHits >= 1 && staleRevPastHits >= 1, `${seedsLabel} tag=cov-fav-conflict-both-dirs`);
  assert.equal(malformedRowRefusedHits, 3, `${seedsLabel} tag=cov-fav-malformed`);
  assert.equal(externalRevokeLockedHits, 3, `${seedsLabel} tag=cov-fav-revoke`);
});

test('PBT: createTradeDraftStore multi-seed PRNG stateful campaign, schema bounds, corrupt rows, concurrency, and fail-closed guards', async () => {
  const seeds = [0xd4af2001, 0xd4af2002, 0xd4af2003];
  const seedsLabel = `seeds=[${seeds.map(s => `0x${s.toString(16)}`).join(',')}]`;
  const validConsent = Object.freeze({ reviewed: true, logicalOnly: true, backupAndRemoteLimitsAcknowledged: true });

  let putHits = 0;
  let removeHits = 0;
  let removeClearsRepeatHits = 0;
  let setRepeatHits = 0;
  let clearRepeatHits = 0;
  let noopCommitHits = 0;
  let notFoundPlanHits = 0;
  let previewReplayRefusedHits = 0;
  let previewSupersededRefusedHits = 0;
  let cancelInvalidatesPreviewHits = 0;
  let exactExpiryPassHits = 0;
  let exactExpiryRefuseHits = 0;
  let badConsentConsumesPreviewHits = 0;
  let wrongPreviewIdPreservesHits = 0;
  let externalConflictHits = 0;
  let clockRollbackRefusedHits = 0;
  let getterHits = 0;

  for (const seed of seeds) {
    const rng = createPrng(seed);
    let nowMs = 1_000_000;
    let randSeq = 1;
    const { vault, session } = createMockVault();
    const storeRes = createTradeDraftStore({
      vault,
      session,
      now: () => nowMs,
      randomBytes: n => {
        const out = new Uint8Array(n);
        const seq = randSeq++;
        for (let i = 0; i < n; i++) out[i] = (seq + i * 17 + (seed & 0xff)) & 0xff;
        return out;
      },
    });
    assert.equal(storeRes.ok, true, `seed=0x${seed.toString(16)} tag=draft-create`);
    const store = storeRes.value;

    const slots = new Map();
    let repeatSlot = null;
    let modelRev = 0;
    let pendingPreviewId = null;

    const expectedLibrary = () => ({
      format: 'p2p-offramp/local-trade-drafts/v1',
      version: 1,
      templates: [...slots.entries()].sort((a, b) => a[0] - b[0]).map(([slot, defaults]) => ({ slot, defaults })),
      repeatDefaultSlot: repeatSlot,
    });

    try {
      for (let step = 0; step < 50; step++) {
        const tag = `seed=0x${seed.toString(16)} tag=draft-step-${step}`;
        const roll = rng.nextInt(0, 99);
        nowMs += rng.nextInt(0, 5000);

        if (roll < 36) {
          const slot = rng.nextInt(0, MAX_TRADE_TEMPLATES - 1);
          const reuseSame = slots.has(slot) && rng.nextInt(0, 3) === 0;
          const defaults = reuseSame ? slots.get(slot) : makeDefaults(rng);
          const willChange = !slots.has(slot) || JSON.stringify(slots.get(slot)) !== JSON.stringify(defaults);
          const plan = await store.plan(modelRev, { kind: 'put-template', slot, defaults });
          assert.equal(plan.ok, true, `${tag}: put-template plan succeeds`);
          assertDeepFrozen(plan, tag);
          assert.equal(plan.value.revision, modelRev, `${tag}: put plan revision matches`);
          assert.equal(plan.value.logicalOnly, true, `${tag}: put plan logicalOnly`);
          assert.equal(plan.value.backupAndRemoteCopiesUnaffected, true, `${tag}: put plan backup disclaimer`);

          if (pendingPreviewId !== null) {
            const oldTry = await store.commit(pendingPreviewId, modelRev, validConsent);
            assert.equal(oldTry.ok, false, `${tag}: superseded preview must fail`);
            assert.equal(oldTry.error.code, 'NOT_FOUND', `${tag}: superseded preview NOT_FOUND`);
            previewSupersededRefusedHits++;
          }

          if (rng.nextInt(0, 3) === 0) {
            pendingPreviewId = plan.value.previewId;
            continue;
          }
          pendingPreviewId = null;

          const writesBefore = vault.writes;
          const committed = await store.commit(plan.value.previewId, modelRev, validConsent);
          assert.equal(committed.ok, true, `${tag}: put-template commit succeeds`);
          assertDeepFrozen(committed, tag);
          if (willChange) {
            slots.set(slot, defaults);
            modelRev++;
            assert.equal(vault.writes, writesBefore + 1, `${tag}: changing commit writes vault once`);
            putHits++;
          } else {
            assert.equal(vault.writes, writesBefore, `${tag}: no-op commit writes zero times`);
            noopCommitHits++;
          }
          assert.deepEqual(committed.value, {
            revision: modelRev,
            changed: willChange,
            persisted: true,
            sessionCurrent: true,
          }, `${tag}: put-template receipt`);

          const replay = await store.commit(plan.value.previewId, modelRev, validConsent);
          assert.equal(replay.ok, false, `${tag}: replay of consumed previewId refuses`);
          assert.equal(replay.error.code, 'NOT_FOUND', `${tag}: replay NOT_FOUND`);
          previewReplayRefusedHits++;
        } else if (roll < 56) {
          const slot = repeatSlot !== null && rng.nextInt(0, 1) === 0
            ? repeatSlot
            : rng.nextInt(0, MAX_TRADE_TEMPLATES - 1);
          const existed = slots.has(slot);
          const plan = await store.plan(modelRev, { kind: 'remove-template', slot });
          pendingPreviewId = null; // Every plan() clears any prior pending preview even on NOT_FOUND
          if (!existed) {
            assert.equal(plan.ok, false, `${tag}: remove-template on absent slot refuses NOT_FOUND`);
            assert.equal(plan.error.code, 'NOT_FOUND', `${tag}: remove-template absent NOT_FOUND`);
            assertDeepFrozen(plan, tag);
            notFoundPlanHits++;
          } else {
            assert.equal(plan.ok, true, `${tag}: remove-template plan succeeds`);
            assertDeepFrozen(plan, tag);
            assert.equal(plan.value.clearsRepeatDefault, repeatSlot === slot, `${tag}: remove plan clearsRepeatDefault matches`);
            const writesBefore = vault.writes;
            const committed = await store.commit(plan.value.previewId, modelRev, validConsent);
            assert.equal(committed.ok, true, `${tag}: remove-template commit succeeds`);
            assertDeepFrozen(committed, tag);
            slots.delete(slot);
            if (repeatSlot === slot) {
              repeatSlot = null;
              removeClearsRepeatHits++;
            }
            modelRev++;
            assert.equal(vault.writes, writesBefore + 1, `${tag}: remove writes vault once`);
            removeHits++;
            assert.deepEqual(committed.value, {
              revision: modelRev,
              changed: true,
              persisted: true,
              sessionCurrent: true,
            }, `${tag}: remove-template receipt`);
          }
        } else if (roll < 74) {
          const slot = rng.nextInt(0, MAX_TRADE_TEMPLATES - 1);
          const plan = await store.plan(modelRev, { kind: 'set-repeat-default', slot });
          pendingPreviewId = null; // Every plan() clears any prior pending preview even on NOT_FOUND
          if (!slots.has(slot)) {
            assert.equal(plan.ok, false, `${tag}: set-repeat on missing slot refuses NOT_FOUND`);
            assert.equal(plan.error.code, 'NOT_FOUND', `${tag}: set-repeat NOT_FOUND`);
            assertDeepFrozen(plan, tag);
            notFoundPlanHits++;
          } else {
            assert.equal(plan.ok, true, `${tag}: set-repeat plan succeeds`);
            assertDeepFrozen(plan, tag);
            const willChange = repeatSlot !== slot;
            assert.equal(plan.value.revision, modelRev, `${tag}: set-repeat plan revision`);
            const writesBefore = vault.writes;
            const committed = await store.commit(plan.value.previewId, modelRev, validConsent);
            assert.equal(committed.ok, true, `${tag}: set-repeat commit succeeds`);
            assertDeepFrozen(committed, tag);
            if (willChange) {
              repeatSlot = slot;
              modelRev++;
              assert.equal(vault.writes, writesBefore + 1, `${tag}: set-repeat writes vault once`);
              setRepeatHits++;
            } else {
              assert.equal(vault.writes, writesBefore, `${tag}: set-repeat no-op writes zero times`);
              noopCommitHits++;
            }
            assert.deepEqual(committed.value, {
              revision: modelRev,
              changed: willChange,
              persisted: true,
              sessionCurrent: true,
            }, `${tag}: set-repeat receipt`);
          }
        } else if (roll < 84) {
          const plan = await store.plan(modelRev, { kind: 'set-repeat-default', slot: null });
          pendingPreviewId = null;
          assert.equal(plan.ok, true, `${tag}: clear-repeat plan succeeds`);
          assertDeepFrozen(plan, tag);
          const willChange = repeatSlot !== null;
          assert.equal(plan.value.clearsRepeatDefault, willChange, `${tag}: clear-repeat clearsRepeatDefault matches`);
          const writesBefore = vault.writes;
          const committed = await store.commit(plan.value.previewId, modelRev, validConsent);
          assert.equal(committed.ok, true, `${tag}: clear-repeat commit succeeds`);
          assertDeepFrozen(committed, tag);
          if (willChange) {
            repeatSlot = null;
            modelRev++;
            assert.equal(vault.writes, writesBefore + 1, `${tag}: clear-repeat writes once`);
            clearRepeatHits++;
          } else {
            assert.equal(vault.writes, writesBefore, `${tag}: clear-repeat no-op zero writes`);
            noopCommitHits++;
          }
          assert.deepEqual(committed.value, {
            revision: modelRev,
            changed: willChange,
            persisted: true,
            sessionCurrent: true,
          }, `${tag}: clear-repeat receipt`);
        } else if (roll < 92) {
          if (pendingPreviewId === null) {
            const pLive = await store.plan(modelRev, { kind: 'put-template', slot: rng.nextInt(0, MAX_TRADE_TEMPLATES - 1), defaults: makeDefaults(rng) });
            assert.equal(pLive.ok, true, `${tag}: live plan before cancel succeeds`);
            pendingPreviewId = pLive.value.previewId;
          }
          // pendingPreviewId is guaranteed live right now (no intervening plan() cleared it)
          store.cancel();
          const afterCancel = await store.commit(pendingPreviewId, modelRev, validConsent);
          assert.equal(afterCancel.ok, false, `${tag}: cancel invalidates live pending preview`);
          assert.equal(afterCancel.error.code, 'NOT_FOUND', `${tag}: after cancel NOT_FOUND`);
          pendingPreviewId = null;
          cancelInvalidatesPreviewHits++;
        } else {
          const loaded = await store.load();
          assert.equal(loaded.ok, true, `${tag}: load succeeds`);
          assertDeepFrozen(loaded, tag);
          assert.deepEqual(loaded.value, { revision: modelRev, library: expectedLibrary() }, `${tag}: load matches model`);
        }
      }

      // Exact preview lifetime boundary: +299,999ms succeeds with REAL write (changed === true), +300,000ms refuses CONFLICT
      const d1 = makeDistinctDefaults(rng, slots.get(0));
      const p1 = await store.plan(modelRev, { kind: 'put-template', slot: 0, defaults: d1 });
      assert.equal(p1.ok, true, `seed=0x${seed.toString(16)} tag=draft-exp-p1`);
      assert.equal(p1.value.revision, modelRev, `seed=0x${seed.toString(16)} tag=draft-exp-p1-rev`);

      // Wrong previewId returns NOT_FOUND WITHOUT consuming valid pending preview p1
      const wrongIdRes = await store.commit('ff'.repeat(16), modelRev, validConsent);
      assert.equal(wrongIdRes.ok, false, `seed=0x${seed.toString(16)} tag=draft-wrong-preview-id`);
      assert.equal(wrongIdRes.error.code, 'NOT_FOUND', `seed=0x${seed.toString(16)} tag=draft-wrong-preview-id-code`);
      wrongPreviewIdPreservesHits++;

      nowMs += PREVIEW_LIFETIME_MS - 1;
      const writesBeforeExpPass = vault.writes;
      const cJustBefore = await store.commit(p1.value.previewId, modelRev, validConsent);
      assert.equal(cJustBefore.ok, true, `seed=0x${seed.toString(16)} tag=draft-exp-pass-299999`);
      assert.equal(cJustBefore.value.changed, true, `seed=0x${seed.toString(16)} tag=draft-exp-pass-changed-true`);
      assert.equal(vault.writes, writesBeforeExpPass + 1, `seed=0x${seed.toString(16)} tag=draft-exp-pass-wrote`);
      slots.set(0, d1);
      modelRev++;
      exactExpiryPassHits++;

      const d2 = makeDistinctDefaults(rng, slots.get(1));
      const p2 = await store.plan(modelRev, { kind: 'put-template', slot: 1, defaults: d2 });
      assert.equal(p2.ok, true, `seed=0x${seed.toString(16)} tag=draft-exp-p2`);
      nowMs += PREVIEW_LIFETIME_MS;
      const writesBeforeExpFail = vault.writes;
      const cAtExpiry = await store.commit(p2.value.previewId, modelRev, validConsent);
      assert.equal(cAtExpiry.ok, false, `seed=0x${seed.toString(16)} tag=draft-exp-refuse-300000`);
      assert.equal(cAtExpiry.error.code, 'CONFLICT', `seed=0x${seed.toString(16)} tag=draft-exp-refuse-code`);
      assert.equal(vault.writes, writesBeforeExpFail, `seed=0x${seed.toString(16)} tag=draft-exp-refuse-no-write`);
      exactExpiryRefuseHits++;

      // Trapped consent (getter) & boolean-false/extra-key consents fail INVALID_INPUT AND consume pending preview
      const badConsents = [
        ['trapped-getter', Object.defineProperty({ logicalOnly: true, backupAndRemoteLimitsAcknowledged: true }, 'reviewed', { get() { getterHits++; return true; }, enumerable: true })],
        ['reviewed-false', { reviewed: false, logicalOnly: true, backupAndRemoteLimitsAcknowledged: true }],
        ['logicalOnly-false', { reviewed: true, logicalOnly: false, backupAndRemoteLimitsAcknowledged: true }],
        ['ack-false', { reviewed: true, logicalOnly: true, backupAndRemoteLimitsAcknowledged: false }],
        ['extra-key', { reviewed: true, logicalOnly: true, backupAndRemoteLimitsAcknowledged: true, extra: 1 }],
      ];
      for (const [label, badConsent] of badConsents) {
        const pBad = await store.plan(modelRev, { kind: 'put-template', slot: 1, defaults: makeDistinctDefaults(rng, slots.get(1)) });
        assert.equal(pBad.ok, true, `seed=0x${seed.toString(16)} tag=draft-bad-consent-${label}-plan`);
        const res = await store.commit(pBad.value.previewId, modelRev, badConsent);
        assert.equal(res.ok, false, `seed=0x${seed.toString(16)} tag=draft-bad-consent-${label}-refused`);
        assert.equal(res.error.code, 'INVALID_INPUT', `seed=0x${seed.toString(16)} tag=draft-bad-consent-${label}-code`);
        const retryAfter = await store.commit(pBad.value.previewId, modelRev, validConsent);
        assert.equal(retryAfter.ok, false, `seed=0x${seed.toString(16)} tag=draft-bad-consent-${label}-consumed`);
        assert.equal(retryAfter.error.code, 'NOT_FOUND', `seed=0x${seed.toString(16)} tag=draft-bad-consent-${label}-consumed-code`);
      }
      badConsentConsumesPreviewHits++;

      // Commit with expectedRevision !== preview.revision -> CONFLICT
      const pRevMismatch = await store.plan(modelRev, { kind: 'put-template', slot: 2, defaults: makeDistinctDefaults(rng, slots.get(2)) });
      assert.equal(pRevMismatch.ok, true, `seed=0x${seed.toString(16)} tag=draft-rev-mismatch-plan`);
      const cRevMismatch = await store.commit(pRevMismatch.value.previewId, modelRev + 1, validConsent);
      assert.equal(cRevMismatch.ok, false, `seed=0x${seed.toString(16)} tag=draft-rev-mismatch-commit`);
      assert.equal(cRevMismatch.error.code, 'CONFLICT', `seed=0x${seed.toString(16)} tag=draft-rev-mismatch-code`);

      // Concurrent external vault change between plan & commit -> CONFLICT with 0 writes and preview consumed
      const pConc = await store.plan(modelRev, { kind: 'put-template', slot: 2, defaults: makeDistinctDefaults(rng, slots.get(2)) });
      assert.equal(pConc.ok, true, `seed=0x${seed.toString(16)} tag=draft-conc-plan`);
      vault.putExternal({ id: 'ee'.repeat(16), kind: 'preference', schemaVersion: 1, payload: encodeBase64url(utf8.encode('other')) });
      modelRev++;
      const writesBeforeConc = vault.writes;
      const cConc = await store.commit(pConc.value.previewId, modelRev - 1, validConsent);
      assert.equal(cConc.ok, false, `seed=0x${seed.toString(16)} tag=draft-conc-commit`);
      assert.equal(cConc.error.code, 'CONFLICT', `seed=0x${seed.toString(16)} tag=draft-conc-code`);
      assert.equal(vault.writes, writesBeforeConc, `seed=0x${seed.toString(16)} tag=draft-conc-no-write`);
      const retryAfterConc = await store.commit(pConc.value.previewId, modelRev, validConsent);
      assert.equal(retryAfterConc.ok, false, `seed=0x${seed.toString(16)} tag=draft-conc-consumed`);
      assert.equal(retryAfterConc.error.code, 'NOT_FOUND', `seed=0x${seed.toString(16)} tag=draft-conc-consumed-code`);
      externalConflictHits++;

      // Non-monotonic (backwards) clock refuses UNSUPPORTED_ENVIRONMENT
      nowMs -= 10;
      const pRollback = await store.plan(modelRev, { kind: 'put-template', slot: 3, defaults: makeDefaults(rng) });
      assert.equal(pRollback.ok, false, `seed=0x${seed.toString(16)} tag=draft-clock-rollback`);
      assert.equal(pRollback.error.code, 'UNSUPPORTED_ENVIRONMENT', `seed=0x${seed.toString(16)} tag=draft-clock-rollback-code`);
      clockRollbackRefusedHits++;

      // Verify final load matches model before disposal, then verify dispose() -> LOCKED
      const finalLoad = await store.load();
      assert.equal(finalLoad.ok, true, `seed=0x${seed.toString(16)} tag=draft-final-load`);
      assert.deepEqual(finalLoad.value, { revision: modelRev, library: expectedLibrary() }, `seed=0x${seed.toString(16)} tag=draft-final-parity`);
      assert.ok(vault.snapshotRow(TRADE_DRAFT_RECORD_ID) !== undefined, `seed=0x${seed.toString(16)} tag=draft-row-persisted`);

      store.dispose();
      const lockedAfterDispose = await store.load();
      assert.equal(lockedAfterDispose.ok, false, `seed=0x${seed.toString(16)} tag=draft-disposed-load`);
      assert.equal(lockedAfterDispose.error.code, 'LOCKED', `seed=0x${seed.toString(16)} tag=draft-disposed-load-code`);
    } finally {
      store.dispose();
    }
  }

  // Dedicated schema boundary, corrupt-row preservation, concurrency/BUSY, AbortSignal, RNG, clock-in-guard, isCurrent, error sanitization
  {
    const seedTag = 'seed=0xd4af2999';
    const rng = createPrng(0xd4af2999);
    const baseDef = makeDefaults(rng);

    // 1. All TradeDraftChangeV1 / TradeDraftDefaultsV1 negative schema boundaries + hostile reflection (0 getter hits)
    {
      const { vault, session } = createMockVault();
      let t = 500_000;
      const sRes = createTradeDraftStore({ vault, session, now: () => t });
      assert.equal(sRes.ok, true, `${seedTag} tag=draft-schema-create`);
      const s = sRes.value;
      try {
        const hostileDefGetter = Object.defineProperty({ ...baseDef }, 'assetId', { get() { getterHits++; return 'ETH'; }, enumerable: true });
        const hostileChangeGetter = Object.defineProperty({ kind: 'put-template', slot: 0 }, 'defaults', { get() { getterHits++; return baseDef; }, enumerable: true });
        const protoPolluted = JSON.parse(`{"networkId":"evm-mainnet","deploymentId":"escrow-v1","assetId":"ETH","amountBaseUnits":"1","fiatCurrency":"USD","fiatMinorUnits":"1","fiatScale":2,"__proto__":{"p":1}}`);
        const throwingProxy = new Proxy(baseDef, { get() { throw new Error('SECRET_PROXY'); }, ownKeys() { throw new Error('SECRET_PROXY'); } });

        const invalidChanges = [
          ['slot-neg', { kind: 'put-template', slot: -1, defaults: baseDef }],
          ['slot-at-max', { kind: 'put-template', slot: MAX_TRADE_TEMPLATES, defaults: baseDef }],
          ['slot-frac', { kind: 'put-template', slot: 1.5, defaults: baseDef }],
          ['amt-zero', { kind: 'put-template', slot: 0, defaults: { ...baseDef, amountBaseUnits: '0' } }],
          ['amt-over-u256', { kind: 'put-template', slot: 0, defaults: { ...baseDef, amountBaseUnits: String(U256_MAX + 1n) } }],
          ['amt-leading-zero', { kind: 'put-template', slot: 0, defaults: { ...baseDef, amountBaseUnits: '01' } }],
          ['fiat-zero', { kind: 'put-template', slot: 0, defaults: { ...baseDef, fiatMinorUnits: '0' } }],
          ['fiat-over-u128', { kind: 'put-template', slot: 0, defaults: { ...baseDef, fiatMinorUnits: String(U128_MAX + 1n) } }],
          ['scale-neg', { kind: 'put-template', slot: 0, defaults: { ...baseDef, fiatScale: -1 } }],
          ['scale-7', { kind: 'put-template', slot: 0, defaults: { ...baseDef, fiatScale: 7 } }],
          ['currency-lower', { kind: 'put-template', slot: 0, defaults: { ...baseDef, fiatCurrency: 'usd' } }],
          ['currency-short', { kind: 'put-template', slot: 0, defaults: { ...baseDef, fiatCurrency: 'US' } }],
          ['network-dotdot', { kind: 'put-template', slot: 0, defaults: { ...baseDef, networkId: 'a..b' } }],
          ['network-65', { kind: 'put-template', slot: 0, defaults: { ...baseDef, networkId: 'a'.repeat(65) } }],
          ['deployment-65', { kind: 'put-template', slot: 0, defaults: { ...baseDef, deploymentId: 'a'.repeat(65) } }],
          ['asset-65', { kind: 'put-template', slot: 0, defaults: { ...baseDef, assetId: 'a'.repeat(65) } }],
          ['extra-key-def', { kind: 'put-template', slot: 0, defaults: { ...baseDef, extra: 1 } }],
          ['extra-key-change', { kind: 'put-template', slot: 0, defaults: baseDef, extra: 1 }],
          ['hostile-def-getter', { kind: 'put-template', slot: 0, defaults: hostileDefGetter }],
          ['hostile-change-getter', hostileChangeGetter],
          ['proto-polluted', { kind: 'put-template', slot: 0, defaults: protoPolluted }],
          ['throwing-proxy', { kind: 'put-template', slot: 0, defaults: throwingProxy }],
        ];
        for (const [label, change] of invalidChanges) {
          const r = await s.plan(0, change);
          assert.equal(r.ok, false, `${seedTag} tag=draft-schema-${label}`);
          assert.equal(r.error.code, 'INVALID_INPUT', `${seedTag} tag=draft-schema-${label}-code`);
          assertDeepFrozen(r, `${seedTag} tag=draft-schema-${label}-frozen`);
          assert.equal(r.error.message.includes('SECRET'), false, `${seedTag} tag=draft-schema-${label}-no-leak`);
        }

        // Exact max-length (64-char) identifier & exact U256_MAX / U128_MAX / scale 0 & 6 pass
        const exactMaxDef = Object.freeze({
          networkId: 'a'.repeat(64),
          deploymentId: 'd'.repeat(64),
          assetId: 'b'.repeat(64),
          amountBaseUnits: String(U256_MAX),
          fiatCurrency: 'USD',
          fiatMinorUnits: String(U128_MAX),
          fiatScale: 6,
        });
        const exactOk = await s.plan(0, { kind: 'put-template', slot: MAX_TRADE_TEMPLATES - 1, defaults: exactMaxDef });
        assert.equal(exactOk.ok, true, `${seedTag} tag=draft-schema-exact-max-pass`);

        // AbortSignal validation (pre-aborted -> CANCELLED, forged/throwing -> INVALID_INPUT)
        const preAc = new AbortController();
        preAc.abort();
        const preAbRes = await s.load(preAc.signal);
        assert.equal(preAbRes.ok, false, `${seedTag} tag=draft-pre-abort`);
        assert.equal(preAbRes.error.code, 'CANCELLED', `${seedTag} tag=draft-pre-abort-code`);

        const forgedRes = await s.load({ aborted: false, addEventListener() {}, removeEventListener() {} });
        assert.equal(forgedRes.ok, false, `${seedTag} tag=draft-forged-sig`);
        assert.equal(forgedRes.error.code, 'INVALID_INPUT', `${seedTag} tag=draft-forged-sig-code`);

        const proxySigRes = await s.load(new Proxy(new AbortController().signal, { get() { throw new Error('SECRET_SIG'); } }));
        assert.equal(proxySigRes.ok, false, `${seedTag} tag=draft-proxy-sig`);
        assert.equal(proxySigRes.error.code, 'INVALID_INPUT', `${seedTag} tag=draft-proxy-sig-code`);

        // Corrupt / foreign stored TRADE_DRAFT_RECORD_ID rows fail closed with exact codes & zero overwrites
        const corruptCases = [
          ['wrong-kind', 'CONFLICT', { id: TRADE_DRAFT_RECORD_ID, kind: 'trade', schemaVersion: 1, payload: encodeBase64url(utf8.encode(JSON.stringify({ format: 'p2p-offramp/local-trade-drafts/v1', version: 1, templates: [], repeatDefaultSlot: null }))) }],
          ['wrong-schema', 'UNSUPPORTED_VERSION', { id: TRADE_DRAFT_RECORD_ID, kind: 'preference', schemaVersion: 2, payload: encodeBase64url(utf8.encode(JSON.stringify({ format: 'p2p-offramp/local-trade-drafts/v1', version: 1, templates: [], repeatDefaultSlot: null }))) }],
          ['payload-v2', 'UNSUPPORTED_VERSION', { id: TRADE_DRAFT_RECORD_ID, kind: 'preference', schemaVersion: 1, payload: encodeBase64url(utf8.encode(JSON.stringify({ format: 'p2p-offramp/local-trade-drafts/v1', version: 2, templates: [], repeatDefaultSlot: null }))) }],
          ['non-canonical-json', 'INVALID_INPUT', { id: TRADE_DRAFT_RECORD_ID, kind: 'preference', schemaVersion: 1, payload: encodeBase64url(utf8.encode('{ "format" : "p2p-offramp/local-trade-drafts/v1", "version": 1, "templates": [], "repeatDefaultSlot": null }')) }],
        ];
        let rev = 0;
        for (const [label, expectedCode, row] of corruptCases) {
          vault.putExternal(row);
          rev++;
          const writesBefore = vault.writes;
          const loadRes = await s.load();
          assert.equal(loadRes.ok, false, `${seedTag} tag=draft-corrupt-${label}-load`);
          assert.equal(loadRes.error.code, expectedCode, `${seedTag} tag=draft-corrupt-${label}-load-code`);
          const planRes = await s.plan(rev, { kind: 'put-template', slot: 0, defaults: baseDef });
          assert.equal(planRes.ok, false, `${seedTag} tag=draft-corrupt-${label}-plan`);
          assert.equal(planRes.error.code, expectedCode, `${seedTag} tag=draft-corrupt-${label}-plan-code`);
          assert.equal(vault.writes, writesBefore, `${seedTag} tag=draft-corrupt-${label}-no-write`);
          assert.deepEqual(vault.snapshotRow(TRADE_DRAFT_RECORD_ID), row, `${seedTag} tag=draft-corrupt-${label}-preserved`);
        }

        // External vault revocation -> LOCKED
        vault.revokeAll();
        const revLocked = await s.load();
        assert.equal(revLocked.ok, false, `${seedTag} tag=draft-ext-revoke-locked`);
        assert.equal(revLocked.error.code, 'LOCKED', `${seedTag} tag=draft-ext-revoke-code`);
      } finally {
        s.dispose();
      }
    }

    // 2. Concurrency (BUSY), mid-flight AbortSignal clearing preview, durable post-write receipt, clock-in-guard refusal precedence, error sanitization
    {
      const { vault, session } = createMockVault();
      let t = 1_000_000;
      const sRes = createTradeDraftStore({ vault, session, now: () => t });
      assert.equal(sRes.ok, true, `${seedTag} tag=draft-conc-create`);
      const s = sRes.value;
      try {
        const pInit = await s.plan(0, { kind: 'put-template', slot: 0, defaults: baseDef });
        assert.equal(pInit.ok, true, `${seedTag} tag=draft-conc-plan0`);

        const gate = deferred();
        const entered = deferred();
        let enterCount = 0;
        const ac = new AbortController();
        vault.setBeforeCommit(async ops => {
          if (ops.length > 0) {
            enterCount++;
            entered.resolve();
            await gate.promise;
          }
        });
        const writesBefore = vault.writes;
        const inflight = s.commit(pInit.value.previewId, 0, validConsent, ac.signal);
        await entered.promise;
        assert.equal(enterCount, 1, `${seedTag} tag=draft-gate-entered`);
        const busyRes = await s.load();
        assert.equal(busyRes.ok, false, `${seedTag} tag=draft-overlap-busy`);
        assert.equal(busyRes.error.code, 'BUSY', `${seedTag} tag=draft-overlap-busy-code`);
        ac.abort();
        gate.resolve();
        const abortedCommit = await inflight;
        assert.equal(abortedCommit.ok, false, `${seedTag} tag=draft-midflight-abort`);
        assert.equal(abortedCommit.error.code, 'CANCELLED', `${seedTag} tag=draft-midflight-abort-code`);
        assert.equal(vault.writes, writesBefore, `${seedTag} tag=draft-midflight-abort-zero-writes`);
        vault.setBeforeCommit(null);

        // Expiry inside vault.commit's assertCurrent guard preserves local CONFLICT over G02's CANCELLED
        const pGuardExp = await s.plan(0, { kind: 'put-template', slot: 0, defaults: baseDef });
        assert.equal(pGuardExp.ok, true, `${seedTag} tag=draft-guard-exp-plan`);
        vault.setBeforeCommit(async ops => { if (ops.length > 0) t += PREVIEW_LIFETIME_MS; });
        const cGuardExp = await s.commit(pGuardExp.value.previewId, 0, validConsent);
        assert.equal(cGuardExp.ok, false, `${seedTag} tag=draft-guard-exp-refused`);
        assert.equal(cGuardExp.error.code, 'CONFLICT', `${seedTag} tag=draft-guard-exp-code`);
        vault.setBeforeCommit(null);

        // Clock rollback inside vault.commit's assertCurrent guard preserves UNSUPPORTED_ENVIRONMENT over G02's CANCELLED
        const pGuardBack = await s.plan(0, { kind: 'put-template', slot: 0, defaults: baseDef });
        assert.equal(pGuardBack.ok, true, `${seedTag} tag=draft-guard-back-plan`);
        vault.setBeforeCommit(async ops => { if (ops.length > 0) t -= 5; });
        const cGuardBack = await s.commit(pGuardBack.value.previewId, 0, validConsent);
        assert.equal(cGuardBack.ok, false, `${seedTag} tag=draft-guard-back-refused`);
        assert.equal(cGuardBack.error.code, 'UNSUPPORTED_ENVIRONMENT', `${seedTag} tag=draft-guard-back-code`);
        vault.setBeforeCommit(null);
        t += 100;

        // Vault error sanitization (foreign throw / trapped getter / unknown code -> STORAGE_UNAVAILABLE, no SECRET leak)
        for (const [label, fault] of [
          ['foreign-throw', () => { throw new Error('SECRET_DRAFT_EXPLOSION'); }],
          ['trapped-getter', () => ({ ok: false, get error() { throw new Error('SECRET_DRAFT_GETTER'); } })],
          ['unknown-code', () => ({ ok: false, error: { code: 'SECRET_CODE', message: 'SECRET_MSG' } })],
        ]) {
          vault.setListFault(fault);
          const errRes = await s.load();
          assert.equal(errRes.ok, false, `${seedTag} tag=draft-sanitize-${label}`);
          assert.equal(errRes.error.code, 'STORAGE_UNAVAILABLE', `${seedTag} tag=draft-sanitize-${label}-code`);
          assert.equal(errRes.error.message.includes('SECRET'), false, `${seedTag} tag=draft-sanitize-${label}-no-leak`);
        }
        vault.setListFault(null);

        // Durable post-write receipt survives vault revocation with sessionCurrent: false
        const pDur = await s.plan(0, { kind: 'put-template', slot: 0, defaults: baseDef });
        assert.equal(pDur.ok, true, `${seedTag} tag=draft-dur-plan`);
        vault.setAfterCommit(async () => { vault.revokeAll(); });
        const durCommit = await s.commit(pDur.value.previewId, 0, validConsent);
        assert.equal(durCommit.ok, true, `${seedTag} tag=draft-dur-commit`);
        assert.deepEqual(durCommit.value, {
          revision: 1,
          changed: true,
          persisted: true,
          sessionCurrent: false,
        }, `${seedTag} tag=draft-dur-receipt`);
        vault.setAfterCommit(null);
      } finally {
        s.dispose();
      }
    }

    // 3. Stuck randomBytes duplicate previewId -> CONFLICT, bad randomBytes length -> STORAGE_UNAVAILABLE, invalid clocks -> UNSUPPORTED_ENVIRONMENT, isCurrent retirement
    {
      const { vault, session } = createMockVault();
      const fixedBytes = new Uint8Array(16).fill(0x42);
      const sStuck = createTradeDraftStore({ vault, session, now: () => 10_000, randomBytes: () => fixedBytes });
      assert.equal(sStuck.ok, true, `${seedTag} tag=draft-stuck-rng-create`);
      try {
        const pA = await sStuck.value.plan(0, { kind: 'put-template', slot: 0, defaults: baseDef });
        assert.equal(pA.ok, true, `${seedTag} tag=draft-stuck-rng-p1`);
        const pB = await sStuck.value.plan(0, { kind: 'put-template', slot: 1, defaults: baseDef });
        assert.equal(pB.ok, false, `${seedTag} tag=draft-stuck-rng-dup-refused`);
        assert.equal(pB.error.code, 'CONFLICT', `${seedTag} tag=draft-stuck-rng-dup-code`);
      } finally {
        sStuck.value.dispose();
      }

      const { vault: vLen, session: sLen } = createMockVault();
      const sBadLen = createTradeDraftStore({ vault: vLen, session: sLen, now: () => 10_000, randomBytes: () => new Uint8Array(8) });
      assert.equal(sBadLen.ok, true, `${seedTag} tag=draft-bad-rng-len-create`);
      try {
        const rLen = await sBadLen.value.plan(0, { kind: 'put-template', slot: 0, defaults: baseDef });
        assert.equal(rLen.ok, false, `${seedTag} tag=draft-bad-rng-len-refused`);
        assert.equal(rLen.error.code, 'STORAGE_UNAVAILABLE', `${seedTag} tag=draft-bad-rng-len-code`);
      } finally {
        sBadLen.value.dispose();
      }

      for (const [label, badNow] of [
        ['nan', () => Number.NaN],
        ['inf', () => Number.POSITIVE_INFINITY],
        ['neg', () => -1],
        ['overflow-max-safe', () => Number.MAX_SAFE_INTEGER - PREVIEW_LIFETIME_MS + 1],
      ]) {
        const { vault: vClk, session: sClk } = createMockVault();
        const sClkStore = createTradeDraftStore({ vault: vClk, session: sClk, now: badNow });
        assert.equal(sClkStore.ok, true, `${seedTag} tag=draft-clk-${label}-create`);
        try {
          const rClk = await sClkStore.value.plan(0, { kind: 'put-template', slot: 0, defaults: baseDef });
          assert.equal(rClk.ok, false, `${seedTag} tag=draft-clk-${label}-refused`);
          assert.equal(rClk.error.code, 'UNSUPPORTED_ENVIRONMENT', `${seedTag} tag=draft-clk-${label}-code`);
        } finally {
          sClkStore.value.dispose();
        }
      }

      for (const [label, mode] of [['flips-false', 'flip'], ['throws', 'throw']]) {
        const { vault: vIc, session: sIc } = createMockVault();
        let cur = true;
        let shouldThrow = false;
        const sIcStore = createTradeDraftStore({
          vault: vIc,
          session: sIc,
          now: () => 10_000,
          isCurrent: () => { if (shouldThrow) throw new Error('SECRET_DRAFT_ISCUR'); return cur; },
        });
        assert.equal(sIcStore.ok, true, `${seedTag} tag=draft-iscur-${label}-create`);
        try {
          if (mode === 'flip') cur = false;
          else shouldThrow = true;
          const r1 = await sIcStore.value.load();
          assert.equal(r1.ok, false, `${seedTag} tag=draft-iscur-${label}-1`);
          assert.equal(r1.error.code, 'LOCKED', `${seedTag} tag=draft-iscur-${label}-1-code`);
          cur = true;
          shouldThrow = false;
          const r2 = await sIcStore.value.load();
          assert.equal(r2.ok, false, `${seedTag} tag=draft-iscur-${label}-permanent`);
          assert.equal(r2.error.code, 'LOCKED', `${seedTag} tag=draft-iscur-${label}-permanent-code`);
        } finally {
          sIcStore.value.dispose();
        }
      }
    }
  }

  assert.equal(getterHits, 0, `${seedsLabel} tag=cov-draft-getter-hits`);
  assert.ok(putHits >= 15, `${seedsLabel} tag=cov-draft-put`);
  assert.ok(removeHits >= 5, `${seedsLabel} tag=cov-draft-remove`);
  assert.ok(removeClearsRepeatHits >= 1, `${seedsLabel} tag=cov-draft-remove-clears-repeat`);
  assert.ok(setRepeatHits >= 3, `${seedsLabel} tag=cov-draft-set-repeat`);
  assert.ok(clearRepeatHits >= 1, `${seedsLabel} tag=cov-draft-clear-repeat`);
  assert.ok(noopCommitHits >= 3, `${seedsLabel} tag=cov-draft-noop`);
  assert.ok(notFoundPlanHits >= 3, `${seedsLabel} tag=cov-draft-not-found`);
  assert.ok(previewReplayRefusedHits >= 15, `${seedsLabel} tag=cov-draft-replay`);
  assert.ok(previewSupersededRefusedHits >= 2, `${seedsLabel} tag=cov-draft-superseded`);
  assert.ok(cancelInvalidatesPreviewHits >= 2, `${seedsLabel} tag=cov-draft-cancel`);
  assert.equal(exactExpiryPassHits, 3, `${seedsLabel} tag=cov-draft-exp-pass`);
  assert.equal(exactExpiryRefuseHits, 3, `${seedsLabel} tag=cov-draft-exp-refuse`);
  assert.equal(badConsentConsumesPreviewHits, 3, `${seedsLabel} tag=cov-draft-bad-consent`);
  assert.equal(wrongPreviewIdPreservesHits, 3, `${seedsLabel} tag=cov-draft-wrong-preview-id`);
  assert.equal(externalConflictHits, 3, `${seedsLabel} tag=cov-draft-ext-conflict`);
  assert.equal(clockRollbackRefusedHits, 3, `${seedsLabel} tag=cov-draft-clock-rollback`);
});
