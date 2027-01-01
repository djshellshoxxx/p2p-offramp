import test from 'node:test';
import assert from 'node:assert/strict';
import {
  REVIEW_FAVORITES_RECORD_ID,
  createSavedReviewFavorites,
  createTradeDraftStore,
} from '../index.ts';
import {
  MAX_SAVED_REVIEWS,
  MAX_TRADE_TEMPLATES,
  TRADE_DRAFT_LIBRARY_FORMAT,
  TRADE_DRAFT_RECORD_ID,
  encodeBase64url,
  encodeSavedReviewPayload,
} from '../../schemas/index.ts';

const utf8 = new TextEncoder();
const U128_MAX = (1n << 128n) - 1n;
const U256_MAX = (1n << 256n) - 1n;
const PREVIEW_LIFETIME_MS = 300_000;

function createPrng(seed) {
  let state = seed >>> 0;
  const nextU32 = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
  const nextInt = (min, max) => min + (nextU32() % (max - min + 1));
  const pick = list => list[nextU32() % list.length];
  const bytes = len => {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) out[i] = nextU32() & 0xff;
    return out;
  };
  const hex = byteLen => Array.from(bytes(byteLen), b => b.toString(16).padStart(2, '0')).join('');
  return { nextU32, nextInt, pick, bytes, hex };
}

function assertDeepFrozen(value, ctx, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, `${ctx}: expected frozen`);
  for (const key of Reflect.ownKeys(value)) {
    assertDeepFrozen(value[key], `${ctx}.${String(key)}`, seen);
  }
}

/** Deterministic in-memory vault implementing FavoriteVault & TradeDraftVault with strict CAS & lease revocation. */
function createMockVault(initialRecords = []) {
  const rows = new Map();
  for (const r of initialRecords) rows.set(r.id, structuredClone(r));
  let revision = 0;
  let locked = false;
  let writes = 0;
  const sessionId = 'sess-pbt-0001';
  const profileId = '11'.repeat(16);
  const revokers = new Set();

  const currentSession = () => (locked ? null : Object.freeze({ sessionId, profileId, revision, keyId: '22'.repeat(16) }));

  const vault = {
    get revision() { return revision; },
    get writes() { return writes; },
    snapshotRow(id) { return structuredClone(rows.get(id)); },
    putExternal(record) {
      rows.set(record.id, structuredClone(record));
      revision++;
      writes++;
    },
    deleteExternal(id) {
      rows.delete(id);
      revision++;
      writes++;
    },
    revokeAll() {
      locked = true;
      for (const fn of [...revokers]) fn();
      revokers.clear();
    },
    captureSession(session, onRevoke) {
      if (locked || !session || session.sessionId !== sessionId) {
        return { ok: false, error: { code: 'LOCKED', retryable: false, message: 'locked' } };
      }
      let active = true;
      const revoke = () => {
        if (!active) return;
        active = false;
        onRevoke();
      };
      revokers.add(revoke);
      return {
        ok: true,
        value: {
          current: () => (active && !locked ? currentSession() : null),
          dispose: () => {
            active = false;
            revokers.delete(revoke);
          },
        },
      };
    },
    async list(sid) {
      if (locked || sid !== sessionId) return { ok: false, error: { code: 'LOCKED', retryable: false, message: 'locked' } };
      return { ok: true, value: [...rows.values()].map(r => structuredClone(r)) };
    },
    async commit(sid, expectedRevision, changes, signal, assertCurrent) {
      if (locked || sid !== sessionId) return { ok: false, error: { code: 'LOCKED', retryable: false, message: 'locked' } };
      if (signal?.aborted) return { ok: false, error: { code: 'CANCELLED', retryable: false, message: 'cancelled' } };
      try { assertCurrent?.(); } catch { return { ok: false, error: { code: 'CANCELLED', retryable: false, message: 'cancelled' } }; }
      if (expectedRevision !== revision) return { ok: false, error: { code: 'CONFLICT', retryable: false, message: 'conflict' } };
      if (changes.length === 0) return { ok: true, value: revision };
      for (const ch of changes) {
        if (ch.op === 'put') rows.set(ch.record.id, structuredClone(ch.record));
        else if (ch.op === 'delete') rows.delete(ch.id);
      }
      revision++;
      writes++;
      return { ok: true, value: revision };
    },
  };
  return { vault, session: currentSession() };
}

function makeSavedReviewRow(id, label) {
  return {
    id,
    kind: 'trade',
    schemaVersion: 1,
    payload: encodeSavedReviewPayload('file', utf8.encode(JSON.stringify({ label }))),
  };
}

function makeDefaults(rng) {
  const amount = (BigInt(rng.nextU32()) + 1n).toString();
  const fiat = (BigInt(rng.nextU32()) + 1n).toString();
  return {
    networkId: `net-${rng.nextInt(1, 5)}`,
    deploymentId: `dep-${rng.nextInt(1, 5)}`,
    assetId: rng.pick(['native', 'usdc', 'weth']),
    amountBaseUnits: rng.nextInt(0, 10) === 0 ? U256_MAX.toString() : amount,
    fiatCurrency: rng.pick(['USD', 'EUR', 'CAD', 'GBP']),
    fiatMinorUnits: rng.nextInt(0, 10) === 0 ? U128_MAX.toString() : fiat,
    fiatScale: rng.nextInt(0, 6),
  };
}

test('PBT: createSavedReviewFavorites multi-seed PRNG stateful model-checked campaign, caps, foreign-row preservation, and fail-closed guards', async () => {
  const seeds = [0xfa701001, 0xfa701002, 0xfa701003];
  let starNewHits = 0;
  let starIdempotentHits = 0;
  let unstarExistingHits = 0;
  let unstarAbsentHits = 0;
  let unstarDeletedSavedHits = 0;
  let starDeletedRefusedHits = 0;
  let starMissingRefusedHits = 0;
  let limitExceededHits = 0;
  let starIdempotentAtCapHits = 0;
  let staleRevConflictHits = 0;
  let externalRevokeLockedHits = 0;
  let malformedRowRefusedHits = 0;

  for (const seed of seeds) {
    const rng = createPrng(seed);
    // Create 11 saved reviews (exceeding MAX_SAVED_REVIEWS = 8) + 1 unrelated foreign preference row
    const savedIds = Array.from({ length: MAX_SAVED_REVIEWS + 3 }, (_, idx) => `${seed.toString(16).padStart(8, '0')}${(idx + 1).toString(16).padStart(24, '0')}`);
    const foreignRow = {
      id: 'ff'.repeat(16),
      kind: 'preference',
      schemaVersion: 7,
      payload: encodeBase64url(utf8.encode('unrelated-future-preference')),
    };
    const initialRows = [...savedIds.map((id, idx) => makeSavedReviewRow(id, `rev-${idx}`)), foreignRow];
    const { vault, session } = createMockVault(initialRows);
    const liveSaved = new Set(savedIds);
    const modelFavs = []; // ordered unique favorite IDs
    let modelRev = 0;

    const mgrRes = createSavedReviewFavorites({ vault, session });
    assert.equal(mgrRes.ok, true, `seed=0x${seed.toString(16)} tag=fav-create`);
    const mgr = mgrRes.value;

    try {
      // PRNG-driven campaign of 55 steps per seed
      for (let step = 0; step < 55; step++) {
        const tag = `seed=0x${seed.toString(16)} tag=fav-step-${step}`;
        const roll = rng.nextInt(0, 99);

        if (roll < 38) {
          // Star a live saved review (including saturation up to and past MAX_SAVED_REVIEWS)
          const targetId = rng.pick([...liveSaved]);
          const res = await mgr.set(targetId, true, modelRev);
          const already = modelFavs.includes(targetId);
          if (!already && modelFavs.length >= MAX_SAVED_REVIEWS) {
            assert.equal(res.ok, false, `${tag}: starring 9th distinct review must refuse`);
            assert.equal(res.error.code, 'LIMIT_EXCEEDED', `${tag}: LIMIT_EXCEEDED code`);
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
            }, `${tag}: exact star receipt`);
          }
        } else if (roll < 56) {
          // Unstar an ID (either currently starred or not)
          const targetId = modelFavs.length > 0 && rng.nextInt(0, 1) === 0 ? rng.pick(modelFavs) : rng.pick(savedIds);
          const wasStarred = modelFavs.includes(targetId);
          const wasDeleted = !liveSaved.has(targetId);
          const res = await mgr.set(targetId, false, modelRev);
          assert.equal(res.ok, true, `${tag}: unstar succeeds even for absent or deleted review`);
          assertDeepFrozen(res, tag);
          modelRev++;
          if (wasStarred) {
            modelFavs.splice(modelFavs.indexOf(targetId), 1);
            if (wasDeleted) unstarDeletedSavedHits++;
            else unstarExistingHits++;
          } else {
            unstarAbsentHits++;
          }
          assert.deepEqual(res.value, {
            recordId: targetId,
            favorite: false,
            revision: modelRev,
            persisted: true,
            sessionCurrent: true,
          }, `${tag}: exact unstar receipt`);
        } else if (roll < 68) {
          // Star a non-existent ID or foreign non-saved-review row -> NOT_FOUND, zero writes
          const missingId = rng.nextInt(0, 1) === 0 ? rng.hex(16) : foreignRow.id;
          const writesBefore = vault.writes;
          const res = await mgr.set(missingId, true, modelRev);
          assert.equal(res.ok, false, `${tag}: star missing/foreign must refuse`);
          assert.equal(res.error.code, 'NOT_FOUND', `${tag}: NOT_FOUND code`);
          assert.equal(vault.writes, writesBefore, `${tag}: zero vault writes on NOT_FOUND`);
          starMissingRefusedHits++;
        } else if (roll < 78) {
          // Stale expectedRevision -> CONFLICT, zero writes
          const staleRev = modelRev + 1;
          const writesBefore = vault.writes;
          const res = await mgr.set(rng.pick(savedIds), true, staleRev);
          assert.equal(res.ok, false, `${tag}: stale expectedRevision must refuse`);
          assert.equal(res.error.code, 'CONFLICT', `${tag}: CONFLICT code`);
          assert.equal(vault.writes, writesBefore, `${tag}: zero vault writes on CONFLICT`);
          staleRevConflictHits++;
        } else if (roll < 86 && liveSaved.size > MAX_SAVED_REVIEWS && modelFavs.some(id => liveSaved.has(id))) {
          // Externally delete one currently-starred saved review: starring it refuses NOT_FOUND, unstarring it succeeds!
          const victim = modelFavs.find(id => liveSaved.has(id));
          vault.deleteExternal(victim);
          liveSaved.delete(victim);
          modelRev++;
          const reStar = await mgr.set(victim, true, modelRev);
          assert.equal(reStar.ok, false, `${tag}: starring deleted saved review refuses`);
          assert.equal(reStar.error.code, 'NOT_FOUND', `${tag}: deleted saved review NOT_FOUND`);
          starDeletedRefusedHits++;
          const unstar = await mgr.set(victim, false, modelRev);
          assert.equal(unstar.ok, true, `${tag}: unstarring deleted saved review succeeds`);
          modelFavs.splice(modelFavs.indexOf(victim), 1);
          modelRev++;
          unstarDeletedSavedHits++;
        } else {
          // Explicit list() parity & foreign row byte-for-byte preservation
          const listed = await mgr.list();
          assert.equal(listed.ok, true, `${tag}: list succeeds`);
          assertDeepFrozen(listed, tag);
          assert.deepEqual(listed.value, { revision: modelRev, recordIds: modelFavs }, `${tag}: list matches model`);
        }

        // Invariant: unrelated foreign preference row is ALWAYS preserved byte-for-byte
        assert.deepEqual(vault.snapshotRow(foreignRow.id), foreignRow, `${tag}: foreign preference preserved`);
      }

      // Guarantee idempotent re-star at exact MAX_SAVED_REVIEWS cap & LIMIT_EXCEEDED on 9th
      let extraIdx = 0;
      while (liveSaved.size < MAX_SAVED_REVIEWS + 1) {
        const extraId = rng.hex(16);
        if (!liveSaved.has(extraId) && extraId !== REVIEW_FAVORITES_RECORD_ID && extraId !== foreignRow.id) {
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
      modelRev++;
      starIdempotentAtCapHits++;
      const ninth = liveArr.find(id => !modelFavs.includes(id));
      assert.ok(ninth !== undefined, `seed=0x${seed.toString(16)} tag=fav-has-9th`);
      const overCap = await mgr.set(ninth, true, modelRev);
      assert.equal(overCap.ok, false, `seed=0x${seed.toString(16)} tag=fav-9th-refused`);
      assert.equal(overCap.error.code, 'LIMIT_EXCEEDED', `seed=0x${seed.toString(16)} tag=fav-9th-code`);
      limitExceededHits++;

      // Final list parity
      const finalList = await mgr.list();
      assert.equal(finalList.ok, true, `seed=0x${seed.toString(16)} tag=fav-final-list`);
      assert.deepEqual(finalList.value, { revision: modelRev, recordIds: modelFavs }, `seed=0x${seed.toString(16)} tag=fav-final-parity`);

      // Invalid input, pre-aborted AbortSignal, Proxy(AbortSignal)
      const badIdRes = await mgr.set('not-hex-32', true, modelRev);
      assert.equal(badIdRes.ok, false, `seed=0x${seed.toString(16)} tag=fav-bad-id`);
      assert.equal(badIdRes.error.code, 'INVALID_INPUT', `seed=0x${seed.toString(16)} tag=fav-bad-id-code`);
      const ac = new AbortController();
      ac.abort();
      const abortRes = await mgr.list(ac.signal);
      assert.equal(abortRes.ok, false, `seed=0x${seed.toString(16)} tag=fav-abort`);
      assert.equal(abortRes.error.code, 'CANCELLED', `seed=0x${seed.toString(16)} tag=fav-abort-code`);
      const forgedSigRes = await mgr.list({ aborted: false, addEventListener() {}, removeEventListener() {} });
      assert.equal(forgedSigRes.ok, false, `seed=0x${seed.toString(16)} tag=fav-forged-sig`);
      assert.equal(forgedSigRes.error.code, 'INVALID_INPUT', `seed=0x${seed.toString(16)} tag=fav-forged-sig-code`);
      const throwingProxySigRes = await mgr.list(new Proxy(new AbortController().signal, {
        get() { throw new Error('hostile-signal-trap'); },
      }));
      assert.equal(throwingProxySigRes.ok, false, `seed=0x${seed.toString(16)} tag=fav-throwing-proxy-sig`);
      assert.equal(throwingProxySigRes.error.code, 'INVALID_INPUT', `seed=0x${seed.toString(16)} tag=fav-throwing-proxy-sig-code`);

      // Malformed favorites record fails closed with UNSUPPORTED_VERSION and NEVER overwrites stored bytes
      const corruptRow = {
        id: REVIEW_FAVORITES_RECORD_ID,
        kind: 'preference',
        schemaVersion: 1,
        payload: encodeBase64url(utf8.encode(JSON.stringify({ format: 'p2p-offramp/saved-review-favorites/v2', recordIds: [] }))),
      };
      vault.putExternal(corruptRow);
      modelRev++;
      const badRead = await mgr.list();
      assert.equal(badRead.ok, false, `seed=0x${seed.toString(16)} tag=fav-corrupt-read`);
      assert.equal(badRead.error.code, 'UNSUPPORTED_VERSION', `seed=0x${seed.toString(16)} tag=fav-corrupt-read-code`);
      const badWrite = await mgr.set(liveArr[0], true, modelRev);
      assert.equal(badWrite.ok, false, `seed=0x${seed.toString(16)} tag=fav-corrupt-write`);
      assert.equal(badWrite.error.code, 'UNSUPPORTED_VERSION', `seed=0x${seed.toString(16)} tag=fav-corrupt-write-code`);
      assert.deepEqual(vault.snapshotRow(REVIEW_FAVORITES_RECORD_ID), corruptRow, `seed=0x${seed.toString(16)} tag=fav-corrupt-preserved`);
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

  // Strict non-vacuity assertions
  assert.ok(starNewHits >= 15, `seed=0xfa701001 tag=cov-fav-star-new`);
  assert.ok(starIdempotentHits >= 3, `seed=0xfa701001 tag=cov-fav-star-idem`);
  assert.ok(unstarExistingHits >= 3, `seed=0xfa701001 tag=cov-fav-unstar-existing`);
  assert.ok(unstarAbsentHits >= 1, `seed=0xfa701001 tag=cov-fav-unstar-absent`);
  assert.ok(unstarDeletedSavedHits >= 1, `seed=0xfa701001 tag=cov-fav-unstar-deleted`);
  assert.ok(starDeletedRefusedHits >= 1, `seed=0xfa701001 tag=cov-fav-star-deleted-refused`);
  assert.ok(starMissingRefusedHits >= 3, `seed=0xfa701001 tag=cov-fav-star-missing`);
  assert.ok(limitExceededHits >= 3, `seed=0xfa701001 tag=cov-fav-limit`);
  assert.ok(starIdempotentAtCapHits >= 3, `seed=0xfa701001 tag=cov-fav-idem-at-cap`);
  assert.ok(staleRevConflictHits >= 3, `seed=0xfa701001 tag=cov-fav-conflict`);
  assert.equal(malformedRowRefusedHits, 3, `seed=0xfa701001 tag=cov-fav-malformed`);
  assert.equal(externalRevokeLockedHits, 3, `seed=0xfa701001 tag=cov-fav-revoke`);
});

test('PBT: createTradeDraftStore multi-seed PRNG stateful campaign (plan/commit, preview expiry/single-use, consent, no-op, concurrency)', async () => {
  const seeds = [0xd4af2001, 0xd4af2002, 0xd4af2003];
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
  let exactExpiryPassHits = 0;
  let exactExpiryRefuseHits = 0;
  let badConsentConsumesPreviewHits = 0;
  let externalConflictHits = 0;
  let cancelInvalidatesPreviewHits = 0;
  let clockRollbackRefusedHits = 0;
  let getterHits = 0;

  for (const seed of seeds) {
    const rng = createPrng(seed);
    let nowMs = 1_000_000;
    const { vault, session } = createMockVault();
    const storeRes = createTradeDraftStore({
      vault,
      session,
      randomBytes: len => rng.bytes(len),
      now: () => nowMs,
    });
    assert.equal(storeRes.ok, true, `seed=0x${seed.toString(16)} tag=draft-create`);
    const store = storeRes.value;

    // Independent reference model
    const slots = new Map(); // slot (0..7) -> TradeDraftDefaultsV1
    let repeatDefaultSlot = null;
    let modelRev = 0;

    const expectedLibrary = () => ({
      format: TRADE_DRAFT_LIBRARY_FORMAT,
      version: 1,
      templates: [...slots.entries()].sort((a, b) => a[0] - b[0]).map(([slot, defaults]) => ({ slot, defaults })),
      repeatDefaultSlot,
    });

    try {
      for (let step = 0; step < 50; step++) {
        const tag = `seed=0x${seed.toString(16)} tag=draft-step-${step}`;
        nowMs += rng.nextInt(1, 500);
        const roll = rng.nextInt(0, 99);

        if (roll < 38) {
          // Put template in slot 0..7 (both new and overwrite, including occasional exact no-op overwrite!)
          const slot = rng.nextInt(0, MAX_TRADE_TEMPLATES - 1);
          const isNoop = slots.has(slot) && rng.nextInt(0, 3) === 0;
          const defaults = isNoop ? structuredClone(slots.get(slot)) : makeDefaults(rng);
          const plan = await store.plan(modelRev, { kind: 'put-template', slot, defaults });
          assert.equal(plan.ok, true, `${tag}: plan put-template succeeds`);
          assertDeepFrozen(plan, `${tag}:plan`);
          assert.equal(plan.value.affectedTemplateCount, 1, `${tag}: put affectedTemplateCount=1`);
          assert.equal(plan.value.clearsRepeatDefault, false, `${tag}: put never clears repeatDefault`);
          assert.equal(plan.value.logicalOnly, true, `${tag}: logicalOnly=true`);
          assert.equal(plan.value.backupAndRemoteCopiesUnaffected, true, `${tag}: backupAndRemoteCopiesUnaffected=true`);

          const writesBefore = vault.writes;
          const committed = await store.commit(plan.value.previewId, modelRev, validConsent);
          assert.equal(committed.ok, true, `${tag}: commit put-template succeeds`);
          assertDeepFrozen(committed, `${tag}:commit`);
          const hadSame = slots.has(slot) && JSON.stringify(slots.get(slot)) === JSON.stringify(defaults);
          assert.equal(committed.value.changed, !hadSame, `${tag}: changed flag matches diff`);
          if (hadSame) {
            assert.equal(committed.value.revision, modelRev, `${tag}: no-op preserves revision`);
            assert.equal(vault.writes, writesBefore, `${tag}: no-op executes zero vault writes`);
            noopCommitHits++;
          } else {
            modelRev++;
            slots.set(slot, defaults);
            assert.equal(committed.value.revision, modelRev, `${tag}: revision increments`);
            putHits++;
          }

          // Replaying the single-use previewId MUST fail with NOT_FOUND
          const replay = await store.commit(plan.value.previewId, modelRev, validConsent);
          assert.equal(replay.ok, false, `${tag}: single-use preview replay refused`);
          assert.equal(replay.error.code, 'NOT_FOUND', `${tag}: replay NOT_FOUND`);
          previewReplayRefusedHits++;
        } else if (roll < 56) {
          // Remove template (existing or missing)
          const slot = slots.size > 0 && rng.nextInt(0, 2) > 0 ? rng.pick([...slots.keys()]) : rng.nextInt(0, MAX_TRADE_TEMPLATES - 1);
          const exists = slots.has(slot);
          const plan = await store.plan(modelRev, { kind: 'remove-template', slot });
          if (!exists) {
            assert.equal(plan.ok, false, `${tag}: remove missing slot refuses`);
            assert.equal(plan.error.code, 'NOT_FOUND', `${tag}: remove missing NOT_FOUND`);
            notFoundPlanHits++;
          } else {
            assert.equal(plan.ok, true, `${tag}: plan remove succeeds`);
            const willClear = repeatDefaultSlot === slot;
            assert.equal(plan.value.affectedTemplateCount, 1, `${tag}: remove affectedTemplateCount=1`);
            assert.equal(plan.value.clearsRepeatDefault, willClear, `${tag}: clearsRepeatDefault exact match`);
            const committed = await store.commit(plan.value.previewId, modelRev, validConsent);
            assert.equal(committed.ok, true, `${tag}: commit remove succeeds`);
            assert.equal(committed.value.changed, true, `${tag}: remove changed=true`);
            modelRev++;
            slots.delete(slot);
            if (willClear) {
              repeatDefaultSlot = null;
              removeClearsRepeatHits++;
            }
            removeHits++;
          }
        } else if (roll < 74) {
          // Set or clear repeat-default slot
          const wantNull = repeatDefaultSlot !== null && rng.nextInt(0, 2) === 0;
          const slot = wantNull ? null : (slots.size > 0 && rng.nextInt(0, 2) > 0 ? rng.pick([...slots.keys()]) : rng.nextInt(0, MAX_TRADE_TEMPLATES - 1));
          const plan = await store.plan(modelRev, { kind: 'set-repeat-default', slot });
          if (slot !== null && !slots.has(slot)) {
            assert.equal(plan.ok, false, `${tag}: set-repeat-default on missing slot refuses`);
            assert.equal(plan.error.code, 'NOT_FOUND', `${tag}: set-repeat-default missing NOT_FOUND`);
            notFoundPlanHits++;
          } else {
            assert.equal(plan.ok, true, `${tag}: plan set-repeat-default succeeds`);
            assert.equal(plan.value.affectedTemplateCount, 0, `${tag}: set-repeat-default affectedTemplateCount=0`);
            assert.equal(plan.value.clearsRepeatDefault, repeatDefaultSlot !== null && slot === null, `${tag}: clearsRepeatDefault exact match`);
            const committed = await store.commit(plan.value.previewId, modelRev, validConsent);
            assert.equal(committed.ok, true, `${tag}: commit set-repeat-default succeeds`);
            const changed = repeatDefaultSlot !== slot;
            assert.equal(committed.value.changed, changed, `${tag}: set-repeat-default changed flag`);
            if (changed) {
              modelRev++;
              repeatDefaultSlot = slot;
              if (slot === null) clearRepeatHits++;
              else setRepeatHits++;
            } else {
              noopCommitHits++;
            }
          }
        } else if (roll < 82 && slots.size > 0) {
          // Plan A, supersede with Plan B: Plan A's previewId MUST fail NOT_FOUND
          const slot = rng.pick([...slots.keys()]);
          const planA = await store.plan(modelRev, { kind: 'set-repeat-default', slot });
          assert.equal(planA.ok, true, `${tag}: planA ok`);
          const planB = await store.plan(modelRev, { kind: 'put-template', slot, defaults: makeDefaults(rng) });
          assert.equal(planB.ok, true, `${tag}: planB ok`);
          assert.notEqual(planA.value.previewId, planB.value.previewId, `${tag}: distinct previewIds`);
          const staleCommit = await store.commit(planA.value.previewId, modelRev, validConsent);
          assert.equal(staleCommit.ok, false, `${tag}: superseded previewA refused`);
          assert.equal(staleCommit.error.code, 'NOT_FOUND', `${tag}: superseded previewA NOT_FOUND`);
          previewSupersededRefusedHits++;
          // cancel() invalidates planB too
          store.cancel();
          const cancelledCommit = await store.commit(planB.value.previewId, modelRev, validConsent);
          assert.equal(cancelledCommit.ok, false, `${tag}: cancel() clears pending preview`);
          assert.equal(cancelledCommit.error.code, 'NOT_FOUND', `${tag}: cancel() NOT_FOUND`);
          cancelInvalidatesPreviewHits++;
        } else {
          // Verify load() matches independent reference model
          const loaded = await store.load();
          assert.equal(loaded.ok, true, `${tag}: load succeeds`);
          assertDeepFrozen(loaded, tag);
          assert.deepEqual(loaded.value, { revision: modelRev, library: expectedLibrary() }, `${tag}: load matches model`);
        }
      }

      // Exact preview lifetime boundary: +299,999 ms SUCCEEDS vs +300,000 ms REFUSES CONFLICT
      const expSlot = 0;
      const d1 = makeDefaults(rng);
      const pJustBefore = await store.plan(modelRev, { kind: 'put-template', slot: expSlot, defaults: d1 });
      assert.equal(pJustBefore.ok, true, `seed=0x${seed.toString(16)} tag=draft-exp-before-plan`);
      nowMs += PREVIEW_LIFETIME_MS - 1;
      const cJustBefore = await store.commit(pJustBefore.value.previewId, modelRev, validConsent);
      assert.equal(cJustBefore.ok, true, `seed=0x${seed.toString(16)} tag=draft-exp-before-commit`);
      if (cJustBefore.value.changed) {
        modelRev++;
        slots.set(expSlot, d1);
      }
      exactExpiryPassHits++;

      const pExactExp = await store.plan(modelRev, { kind: 'put-template', slot: expSlot, defaults: makeDefaults(rng) });
      assert.equal(pExactExp.ok, true, `seed=0x${seed.toString(16)} tag=draft-exp-at-plan`);
      nowMs += PREVIEW_LIFETIME_MS;
      const cExactExp = await store.commit(pExactExp.value.previewId, modelRev, validConsent);
      assert.equal(cExactExp.ok, false, `seed=0x${seed.toString(16)} tag=draft-exp-at-refuse`);
      assert.equal(cExactExp.error.code, 'CONFLICT', `seed=0x${seed.toString(16)} tag=draft-exp-at-code`);
      exactExpiryRefuseHits++;

      // Bad / trapped consent -> INVALID_INPUT (0 getter hits) AND consumes the single-use preview!
      const pBadConsent = await store.plan(modelRev, { kind: 'put-template', slot: 1, defaults: makeDefaults(rng) });
      assert.equal(pBadConsent.ok, true, `seed=0x${seed.toString(16)} tag=draft-bad-consent-plan`);
      const trappedConsent = { reviewed: true, logicalOnly: true };
      Object.defineProperty(trappedConsent, 'backupAndRemoteLimitsAcknowledged', {
        enumerable: true,
        get() {
          getterHits++;
          return true;
        },
      });
      const badConsentRes = await store.commit(pBadConsent.value.previewId, modelRev, trappedConsent);
      assert.equal(badConsentRes.ok, false, `seed=0x${seed.toString(16)} tag=draft-trapped-consent`);
      assert.equal(badConsentRes.error.code, 'INVALID_INPUT', `seed=0x${seed.toString(16)} tag=draft-trapped-consent-code`);
      const retryAfterBadConsent = await store.commit(pBadConsent.value.previewId, modelRev, validConsent);
      assert.equal(retryAfterBadConsent.ok, false, `seed=0x${seed.toString(16)} tag=draft-bad-consent-consumed`);
      assert.equal(retryAfterBadConsent.error.code, 'NOT_FOUND', `seed=0x${seed.toString(16)} tag=draft-bad-consent-consumed-code`);
      badConsentConsumesPreviewHits++;

      // Concurrent external vault change between plan & commit -> CONFLICT
      const pConc = await store.plan(modelRev, { kind: 'put-template', slot: 2, defaults: makeDefaults(rng) });
      assert.equal(pConc.ok, true, `seed=0x${seed.toString(16)} tag=draft-conc-plan`);
      vault.putExternal({ id: 'ee'.repeat(16), kind: 'preference', schemaVersion: 1, payload: encodeBase64url(utf8.encode('other')) });
      modelRev++;
      const cConc = await store.commit(pConc.value.previewId, modelRev - 1, validConsent);
      assert.equal(cConc.ok, false, `seed=0x${seed.toString(16)} tag=draft-conc-commit`);
      assert.equal(cConc.error.code, 'CONFLICT', `seed=0x${seed.toString(16)} tag=draft-conc-code`);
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

  assert.equal(getterHits, 0, `seed=0xd4af2001 tag=cov-draft-getter-hits`);
  assert.ok(putHits >= 15, `seed=0xd4af2001 tag=cov-draft-put`);
  assert.ok(removeHits >= 5, `seed=0xd4af2001 tag=cov-draft-remove`);
  assert.ok(removeClearsRepeatHits >= 1, `seed=0xd4af2001 tag=cov-draft-remove-clears-repeat`);
  assert.ok(setRepeatHits >= 3, `seed=0xd4af2001 tag=cov-draft-set-repeat`);
  assert.ok(clearRepeatHits >= 1, `seed=0xd4af2001 tag=cov-draft-clear-repeat`);
  assert.ok(noopCommitHits >= 3, `seed=0xd4af2001 tag=cov-draft-noop`);
  assert.ok(notFoundPlanHits >= 3, `seed=0xd4af2001 tag=cov-draft-not-found`);
  assert.ok(previewReplayRefusedHits >= 15, `seed=0xd4af2001 tag=cov-draft-replay`);
  assert.ok(previewSupersededRefusedHits >= 2, `seed=0xd4af2001 tag=cov-draft-superseded`);
  assert.ok(cancelInvalidatesPreviewHits >= 2, `seed=0xd4af2001 tag=cov-draft-cancel`);
  assert.equal(exactExpiryPassHits, 3, `seed=0xd4af2001 tag=cov-draft-exp-pass`);
  assert.equal(exactExpiryRefuseHits, 3, `seed=0xd4af2001 tag=cov-draft-exp-refuse`);
  assert.equal(badConsentConsumesPreviewHits, 3, `seed=0xd4af2001 tag=cov-draft-bad-consent`);
  assert.equal(externalConflictHits, 3, `seed=0xd4af2001 tag=cov-draft-ext-conflict`);
  assert.equal(clockRollbackRefusedHits, 3, `seed=0xd4af2001 tag=cov-draft-clock-rollback`);
});
