import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_BACKUP_BYTES, MAX_VAULT_PROFILES } from '../../../packages/schemas/index.ts';
import { MAX_TERMS_REVIEW_BYTES, BUYER_PAYMENT_CUTOFF_SECONDS, deriveTradeStatus } from '../../../packages/domain/index.ts';
import { NATIVE_PAYMENT_PREFLIGHT_LIMITS } from '../../../packages/wallet/localnet.ts';
import {
  contentRule,
  LocalPolicyError,
  localPolicyCode,
  ProfileAttemptAdmission,
  CandidateAttemptAdmission,
  profileAttemptAdmission,
  runBoundedImport,
} from '../src/content-policy/local-policy.ts';
import { paymentLifetimeMs, paymentRemainingMs } from '../src/localnet/payment.ts';
import {
  LOCALNET_FRESHNESS_MS,
  localnetStatusInput,
  localnetTradeStatus,
} from '../src/localnet/trade-status.ts';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const HEX = '0123456789abcdef';
const pick = (rng, list) => list[Math.floor(rng() * list.length)];
const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1));

function randHex(rng, length) {
  let out = '';
  for (let i = 0; i < length; i++) out += HEX[Math.floor(rng() * 16)];
  return out;
}

function assertPolicyThrows(fn, code, ctx, forbiddenSubstring) {
  assert.throws(
    fn,
    err => {
      if (!(err instanceof LocalPolicyError) || err.code !== code || localPolicyCode(err) !== code) return false;
      if (forbiddenSubstring && err.message.includes(forbiddenSubstring)) return false;
      return true;
    },
    ctx,
  );
}

async function assertPolicyRejects(fn, code, ctx, forbiddenSubstring) {
  await assert.rejects(
    fn,
    err => {
      if (!(err instanceof LocalPolicyError) || err.code !== code || localPolicyCode(err) !== code) return false;
      if (forbiddenSubstring && err.message.includes(forbiddenSubstring)) return false;
      return true;
    },
    ctx,
  );
}

test('PBT: contentRule, CandidateAttemptAdmission, and ProfileAttemptAdmission enforce exact classification, 60s sliding windows, MAX_VAULT_PROFILES cap, and sticky monotonic clocks', () => {
  // 1) Exhaustive contentRule classification + unknown refusal.
  const expectedRules = {
    'restore-backup': { dataClass: 'private', storage: 'encrypted-vault' },
    'verify-backup': { dataClass: 'private', storage: 'encrypted-vault' },
    'terms-review': { dataClass: 'private', storage: 'encrypted-vault' },
    'chat-history': { dataClass: 'private', storage: 'encrypted-vault' },
    'recovery-reference': { dataClass: 'private', storage: 'encrypted-vault' },
    'messaging-key': { dataClass: 'secret', storage: 'encrypted-vault' },
    advertisement: { dataClass: 'public', storage: 'public-discovery' },
  };
  for (const [purpose, expected] of Object.entries(expectedRules)) {
    const actual = contentRule(purpose);
    assert.deepEqual(actual, expected, `seed=0x0 tag=policy-rule purpose=${purpose}`);
    assert.equal(Object.isFrozen(actual), true, `seed=0x0 tag=policy-rule frozen purpose=${purpose}`);
  }
  for (const bad of ['', 'unknown', '__proto__', 'constructor', null, 42]) {
    assertPolicyThrows(() => contentRule(bad), 'INVALID_INPUT', `seed=0x0 tag=policy-rule bad=${String(bad)}`);
  }
  assert.equal(localPolicyCode(new Error('foreign')), undefined, 'seed=0x0 tag=policy-code foreign');
  assert.equal(localPolicyCode(null), undefined, 'seed=0x0 tag=policy-code null');
  assert.equal(new LocalPolicyError('INVALID_CODE').code, 'UNAVAILABLE', 'seed=0x0 tag=policy-code fallback');

  // 2) CandidateAttemptAdmission: 120-step sliding-window oracle (10 per 60_000ms).
  for (const seed of [0xc0010001, 0xc0010002]) {
    const rng = mulberry32(seed);
    let now = 10_000;
    const sut = new CandidateAttemptAdmission(() => now);
    const oracle = [];
    let admittedCount = 0;
    let blockedCount = 0;

    for (let step = 0; step < 120; step++) {
      const ctx = `seed=0x${seed.toString(16)} tag=policy-cand step=${step}`;
      now += rng() < 0.7 ? randInt(rng, 0, 4_000) : randInt(rng, 10_000, 45_000);
      while (oracle.length && now - oracle[0] >= 60_000) oracle.shift();
      if (oracle.length >= 10) {
        assertPolicyThrows(() => sut.admitCandidate(), 'LOCAL_LIMIT_REACHED', `${ctx} 11th in 60s refused`);
        blockedCount++;
      } else {
        sut.admitCandidate();
        oracle.push(now);
        admittedCount++;
      }
    }
    assert.ok(admittedCount >= 30 && blockedCount >= 10, `seed=0x${seed.toString(16)} tag=policy-cand-cov ok=${admittedCount} blocked=${blockedCount}`);
  }

  // Exact CandidateAttemptAdmission boundary: 10 at t=5000, 11th at t=64999 fails, at t=65000 succeeds.
  // Non-shadowed clock guards: test t=-1 and t=0 on FRESH instances (#lastTime === -Infinity), rollback on advancing instance, throwing clock redacts secret.
  {
    const ctx = 'seed=0xc00100ff tag=policy-cand-edges';
    let t = 5_000;
    const cand = new CandidateAttemptAdmission(() => t);
    for (let i = 0; i < 10; i++) cand.admitCandidate();
    t = 64_999;
    assertPolicyThrows(() => cand.admitCandidate(), 'LOCAL_LIMIT_REACHED', `${ctx} +59999ms still blocked`);
    t = 65_000;
    cand.admitCandidate();
    t = 64_999;
    assertPolicyThrows(() => cand.admitCandidate(), 'UNAVAILABLE', `${ctx} clock rollback refused`);
    t = Number.NaN;
    assertPolicyThrows(() => cand.admitCandidate(), 'UNAVAILABLE', `${ctx} NaN clock refused`);
    t = Number.POSITIVE_INFINITY;
    assertPolicyThrows(() => cand.admitCandidate(), 'UNAVAILABLE', `${ctx} +Infinity clock refused`);

    // Fresh instances isolate time < 0 (not shadowed by time < #lastTime) and verify t = 0 is admitted.
    const negCand = new CandidateAttemptAdmission(() => -1);
    assertPolicyThrows(() => negCand.admitCandidate(), 'UNAVAILABLE', `${ctx} fresh negative clock refused`);
    const zeroCand = new CandidateAttemptAdmission(() => 0);
    zeroCand.admitCandidate();
    const throwCand = new CandidateAttemptAdmission(() => { throw new Error('SECRET_CLOCK_LEAK'); });
    assertPolicyThrows(() => throwCand.admitCandidate(), 'UNAVAILABLE', `${ctx} throwing clock redacts secret`, 'SECRET_CLOCK_LEAK');
  }

  // 3) ProfileAttemptAdmission: multi-profile 5/60s cap + MAX_VAULT_PROFILES (16) cap + scope instability + sticky clock failure.
  for (const seed of [0xc0020001, 0xc0020002]) {
    const rng = mulberry32(seed);
    let now = 100_000;
    const profileIds = Array.from({ length: MAX_VAULT_PROFILES + 2 }, (_, idx) => idx.toString(16).padStart(32, '0'));
    let activeId = profileIds[0];
    let state = 'unlocked';
    let scopeVal = 1;
    const port = {
      get current() { return { state }; },
      get profileId() { return activeId; },
      selectionScope() { return scopeVal; },
    };
    const sut = new ProfileAttemptAdmission(port, () => now);
    const oracle = new Map();

    // Verify exact MAX_VAULT_PROFILES (16) distinct profiles admitted in same window, 17th refused!
    for (let p = 0; p < MAX_VAULT_PROFILES; p++) {
      activeId = profileIds[p];
      sut.admitOfferAttempt();
      oracle.set(activeId, [now]);
    }
    activeId = profileIds[MAX_VAULT_PROFILES];
    assertPolicyThrows(
      () => sut.admitOfferAttempt(),
      'LOCAL_LIMIT_REACHED',
      `seed=0x${seed.toString(16)} tag=policy-profile 17th distinct profile refused`,
    );

    // Randomized campaign across profiles + two-phase bursty/sliding time advances to exercise BOTH 5/60s per-profile, 16-profile cap, and 60s expiry recovery.
    let okCount = 0;
    let perProfileLimitCount = 0;
    let profileCapLimitCount = 0;
    let pruneCount = 0;
    for (let step = 0; step < 120; step++) {
      const ctx = `seed=0x${seed.toString(16)} tag=policy-profile step=${step}`;
      now += step < 40 ? randInt(rng, 0, 500) : (rng() < 0.85 ? randInt(rng, 0, 1_500) : randInt(rng, 25_000, 45_000));
      const draw = rng();
      activeId =
        draw < 0.55
          ? profileIds[randInt(rng, 0, 2)]
          : draw < 0.7
            ? profileIds[randInt(rng, MAX_VAULT_PROFILES, profileIds.length - 1)]
            : pick(rng, profileIds);
      for (const [id, list] of oracle) {
        const kept = list.filter(at => now - at < 60_000);
        if (kept.length !== list.length) pruneCount++;
        if (kept.length) oracle.set(id, kept); else oracle.delete(id);
      }
      const list = oracle.get(activeId);
      const isProfileCap = list === undefined && oracle.size >= MAX_VAULT_PROFILES;
      const isPerProfile = list !== undefined && list.length >= 5;
      if (isProfileCap || isPerProfile) {
        assertPolicyThrows(() => sut.admitOfferAttempt(), 'LOCAL_LIMIT_REACHED', `${ctx} limit enforced`);
        if (isProfileCap) profileCapLimitCount++;
        if (isPerProfile) perProfileLimitCount++;
      } else {
        sut.admitOfferAttempt();
        if (list) list.push(now); else oracle.set(activeId, [now]);
        okCount++;
      }
    }
    assert.ok(
      okCount >= 25 && perProfileLimitCount >= 15 && profileCapLimitCount >= 2 && pruneCount >= 5,
      `seed=0x${seed.toString(16)} tag=policy-profile-cov ok=${okCount} perProfile=${perProfileLimitCount} profileCap=${profileCapLimitCount} prune=${pruneCount}`,
    );
  }

  // Exact ProfileAttemptAdmission +59_999/+60_000 sliding window boundary & security guards: locked, null/bad profileId, invalid/unstable selectionScope, sticky #clockFailed latch, WeakMap singleton.
  {
    const ctx = 'seed=0xc00200ff tag=policy-profile-edges';
    let now = 50_000;
    let state = 'unlocked';
    let id = 'a'.repeat(32);
    let unstableScope = false;
    let scopeValue = 7;
    const port = {
      get current() { return { state }; },
      get profileId() { return id; },
      selectionScope() { return unstableScope ? ++scopeValue : scopeValue; },
    };

    // Exact +59_999ms blocked vs +60_000ms unblocked per-profile window.
    const winAdm = new ProfileAttemptAdmission(port, () => now);
    for (let i = 0; i < 5; i++) winAdm.admitOfferAttempt();
    now = 50_000 + 59_999;
    assertPolicyThrows(() => winAdm.admitOfferAttempt(), 'LOCAL_LIMIT_REACHED', `${ctx} profile +59999ms still blocked`);
    now = 50_000 + 60_000;
    winAdm.admitOfferAttempt();

    // Fresh instance for state, profileId, selectionScope, and sticky #clockFailed latch checks.
    now = 50_000;
    state = 'locked';
    const adm = new ProfileAttemptAdmission(port, () => now);
    assertPolicyThrows(() => adm.admitOfferAttempt(), 'ENCRYPTION_REQUIRED', `${ctx} locked refused`);
    state = 'unlocked';
    id = null;
    assertPolicyThrows(() => adm.admitOfferAttempt(), 'ENCRYPTION_REQUIRED', `${ctx} null profileId refused`);
    id = 'not-32-hex';
    assertPolicyThrows(() => adm.admitOfferAttempt(), 'ENCRYPTION_REQUIRED', `${ctx} bad profileId refused`);
    id = 'a'.repeat(32);

    for (const badScope of [-1, Number.NaN, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      scopeValue = badScope;
      assertPolicyThrows(() => adm.admitOfferAttempt(), 'UNAVAILABLE', `${ctx} invalid selectionScope=${String(badScope)} refused`);
    }
    scopeValue = 7;
    unstableScope = true;
    assertPolicyThrows(() => adm.admitOfferAttempt(), 'UNAVAILABLE', `${ctx} unstable selectionScope refused`);
    unstableScope = false;
    adm.admitOfferAttempt();

    // Fresh negative clock (non-shadowed) latches #clockFailed permanently.
    let negNow = -1;
    const negAdm = new ProfileAttemptAdmission(port, () => negNow);
    assertPolicyThrows(() => negAdm.admitOfferAttempt(), 'UNAVAILABLE', `${ctx} fresh negative clock refused`);
    negNow = 10_000;
    assertPolicyThrows(() => negAdm.admitOfferAttempt(), 'UNAVAILABLE', `${ctx} sticky #clockFailed after negative clock`);

    // Rollback latches #clockFailed permanently: even after clock recovers, admission stays UNAVAILABLE!
    now = 49_999;
    assertPolicyThrows(() => adm.admitOfferAttempt(), 'UNAVAILABLE', `${ctx} clock rollback fails`);
    now = 99_999;
    assertPolicyThrows(() => adm.admitOfferAttempt(), 'UNAVAILABLE', `${ctx} sticky #clockFailed persists after recovery`);

    // WeakMap singleton identity per selection port.
    const s1 = profileAttemptAdmission(port);
    const s2 = profileAttemptAdmission(port);
    assert.equal(s1, s2, `${ctx} WeakMap returns identical instance for same port`);
    assert.notEqual(s1, profileAttemptAdmission({ ...port }), `${ctx} distinct port gets distinct instance`);
  }
});

test('PBT: runBoundedImport enforces exclusive concurrency, exact size caps (honest & lying file.size), abort/detachment races, buffer wiping, and secret-free error normalization', async () => {
  const rng = mulberry32(0xc0030001);
  const purposes = ['terms-review', 'restore-backup', 'verify-backup'];
  const capFor = p => (p === 'terms-review' ? MAX_TERMS_REVIEW_BYTES : MAX_BACKUP_BYTES);

  // 1) Randomized multi-trial campaign across all 3 valid ImportPurposes: admitted callback order, exact payload copy, wipe on return/throw.
  for (let i = 0; i < 24; i++) {
    const ctx = `seed=0xc0030001 tag=policy-import iter=${i}`;
    const purpose = purposes[i % purposes.length];
    const len = randInt(rng, 0, 256);
    const payload = new Uint8Array(len);
    for (let k = 0; k < len; k++) payload[k] = randInt(rng, 1, 255);
    const events = [];
    let observedBuf = null;
    const file = {
      get size() {
        events.push('size');
        return payload.byteLength;
      },
      async arrayBuffer() {
        events.push('arrayBuffer');
        return payload.buffer.slice(0);
      },
    };
    const shouldThrow = i % 4 === 3;
    if (shouldThrow) {
      await assertPolicyRejects(
        () => runBoundedImport(
          purpose,
          file,
          new AbortController().signal,
          async bytes => {
            observedBuf = bytes;
            events.push('consume');
            throw new Error(`RAW_SECRET_${i}`);
          },
          () => events.push('admitted'),
        ),
        'UNAVAILABLE',
        `${ctx} raw consumer error normalized without leaking`,
        `RAW_SECRET_${i}`,
      );
    } else {
      const out = await runBoundedImport(
        purpose,
        file,
        i % 3 === 0 ? undefined : new AbortController().signal,
        async bytes => {
          observedBuf = bytes;
          events.push('consume');
          assert.deepEqual(bytes, payload, `${ctx} exact payload delivered`);
          return { purpose, len: bytes.byteLength };
        },
        () => events.push('admitted'),
      );
      assert.deepEqual(out, { purpose, len }, `${ctx} return value preserved`);
    }
    assert.deepEqual(events, ['admitted', 'size', 'arrayBuffer', 'consume'], `${ctx} strict admission-before-size order`);
    assert.equal(observedBuf.every(b => b === 0), true, `${ctx} buffer wiped on exit`);
  }

  // 2) Exact size caps for each ImportPurpose: max allowed, max + 1 refused (both honest & lying file.size), lying ArrayBuffer subclass, non-ArrayBuffer.
  for (const purpose of purposes) {
    const max = capFor(purpose);
    const ctx = `seed=0xc0030001 tag=policy-import-cap purpose=${purpose}`;

    let captured = null;
    const okFile = {
      size: max,
      async arrayBuffer() {
        const b = new Uint8Array(max);
        b[0] = 0xab;
        b[max - 1] = 0xcd;
        return b.buffer;
      },
    };
    const res = await runBoundedImport(purpose, okFile, undefined, async bytes => {
      captured = bytes;
      assert.equal(bytes.byteLength, max, `${ctx} exact max length`);
      assert.equal(bytes[0], 0xab, `${ctx} first byte intact`);
      return 'ok';
    });
    assert.equal(res, 'ok', `${ctx} exact max accepted`);
    assert.equal(captured[0], 0, `${ctx} wiped first byte after exit`);
    assert.equal(captured[max - 1], 0, `${ctx} wiped last byte after exit`);

    // Honest file.size === max + 1 refused BEFORE arrayBuffer() is even called!
    let arrayBufferCalled = false;
    await assertPolicyRejects(
      () => runBoundedImport(purpose, { size: max + 1, async arrayBuffer() { arrayBufferCalled = true; return new ArrayBuffer(max + 1); } }, undefined, async () => 'x'),
      'LIMIT_EXCEEDED',
      `${ctx} honest max+1 refused`,
    );
    assert.equal(arrayBufferCalled, false, `${ctx} arrayBuffer not invoked on honest overflow`);

    // Lying file.size === 16 while actual ArrayBuffer is max + 1 -> refused LIMIT_EXCEEDED and buffer wiped!
    const lyingActual = new Uint8Array(max + 1);
    lyingActual[0] = 0xef;
    lyingActual[max] = 0x77;
    await assertPolicyRejects(
      () => runBoundedImport(purpose, { size: 16, async arrayBuffer() { return lyingActual.buffer; } }, undefined, async () => 'x'),
      'LIMIT_EXCEEDED',
      `${ctx} lying file.size overflow refused`,
    );
    assert.equal(lyingActual[0], 0, `${ctx} lying overflow first byte wiped`);
    assert.equal(lyingActual[max], 0, `${ctx} lying overflow last byte wiped`);

    // Lying ArrayBuffer subclass whose overridden byteLength getter lies (returns 1) while intrinsic byteLength is max + 1!
    class LyingArrayBuffer extends ArrayBuffer {
      get byteLength() { return 1; }
    }
    const lyingAb = new LyingArrayBuffer(max + 1);
    new Uint8Array(lyingAb)[0] = 0x99;
    await assertPolicyRejects(
      () => runBoundedImport(purpose, { size: 1, async arrayBuffer() { return lyingAb; } }, undefined, async () => 'x'),
      'LIMIT_EXCEEDED',
      `${ctx} lying ArrayBuffer subclass refused via intrinsic byteLength`,
    );
    assert.equal(new Uint8Array(lyingAb)[0], 0, `${ctx} lying ArrayBuffer wiped`);
  }

  // 3) Concurrency exclusion + post-abort lock retention while consume() is pending + durable return + detached buffer on abort.
  {
    const ctx = 'seed=0xc0030001 tag=policy-import-races';
    let releaseConsume;
    const consumeGate = new Promise(r => { releaseConsume = r; });
    const ac = new AbortController();
    let seenBytes = null;
    const file = {
      size: 64,
      async arrayBuffer() {
        const b = new Uint8Array(64);
        b.fill(0x5a);
        return b.buffer;
      },
    };
    const first = runBoundedImport('terms-review', file, ac.signal, async bytes => {
      seenBytes = bytes;
      await consumeGate;
      return 'durable-commit-ok';
    });
    await new Promise(r => setTimeout(r, 0));
    assert.equal(seenBytes !== null, true, `${ctx} first entered consume`);

    // Concurrent attempt BEFORE abort -> LOCAL_LIMIT_REACHED.
    await assertPolicyRejects(
      () => runBoundedImport('verify-backup', { size: 4, async arrayBuffer() { return new ArrayBuffer(4); } }, undefined, async () => 'second'),
      'LOCAL_LIMIT_REACHED',
      `${ctx} concurrent import rejected before abort`,
    );

    // Abort while consume() is pending: buffer wipes synchronously, AND lock MUST remain held until consume() actually settles!
    ac.abort();
    assert.equal(seenBytes.every(b => b === 0), true, `${ctx} buffer wiped synchronously on AbortSignal`);
    await assertPolicyRejects(
      () => runBoundedImport('restore-backup', { size: 4, async arrayBuffer() { return new ArrayBuffer(4); } }, undefined, async () => 'third'),
      'LOCAL_LIMIT_REACHED',
      `${ctx} post-abort concurrent import STILL rejected while consume pending`,
    );

    // Durable consumer resolution survives abort and releases lock cleanly.
    releaseConsume();
    assert.equal(await first, 'durable-commit-ok', `${ctx} durable consumer result preserved after abort`);

    // Detached buffer during abort cannot crash cleanup or strand importOwner!
    const detachAc = new AbortController();
    const detachOut = await runBoundedImport(
      'terms-review',
      { size: 16, async arrayBuffer() { const b = new Uint8Array(16).fill(0x33); return b.buffer; } },
      detachAc.signal,
      async bytes => {
        const transferred = structuredClone(bytes.buffer, { transfer: [bytes.buffer] });
        assert.equal(transferred.byteLength, 16, `${ctx} buffer transferred/detached`);
        detachAc.abort();
        return 'detached-ok';
      },
    );
    assert.equal(detachOut, 'detached-ok', `${ctx} detached buffer cleanup succeeds`);

    // Abort during pending file.arrayBuffer(): lock stays held until arrayBuffer settles, resolved buffer wiped, consume NOT called, rejects CANCELLED, then lock released!
    let resolveRead;
    const readGate = new Promise(r => { resolveRead = r; });
    const readAc = new AbortController();
    let consumeCalled = false;
    const pendingBuf = new Uint8Array(32).fill(0x77);
    const readJob = runBoundedImport(
      'verify-backup',
      { size: 32, arrayBuffer: () => readGate },
      readAc.signal,
      async () => { consumeCalled = true; return 'never'; },
    );
    await new Promise(r => setTimeout(r, 0));
    readAc.abort();
    await assertPolicyRejects(
      () => runBoundedImport('terms-review', { size: 4, async arrayBuffer() { return new ArrayBuffer(4); } }, undefined, async () => 'blocked'),
      'LOCAL_LIMIT_REACHED',
      `${ctx} lock held while aborted arrayBuffer still pending`,
    );
    resolveRead(pendingBuf.buffer);
    await assertPolicyRejects(() => readJob, 'CANCELLED', `${ctx} abort during arrayBuffer rejects CANCELLED`);
    assert.equal(consumeCalled, false, `${ctx} consume never called after abort during arrayBuffer`);
    assert.equal(pendingBuf.every(b => b === 0), true, `${ctx} resolved arrayBuffer wiped in finally`);

    // Pre-aborted signal rejects CANCELLED immediately and releases lock.
    const preAborted = new AbortController();
    preAborted.abort();
    await assertPolicyRejects(
      () => runBoundedImport('terms-review', { size: 8, async arrayBuffer() { return new ArrayBuffer(8); } }, preAborted.signal, async () => 'x'),
      'CANCELLED',
      `${ctx} pre-aborted signal rejected`,
    );

    // Invalid inputs: non-import purposes, non-function consume, bad file.size, non-ArrayBuffer (SharedArrayBuffer / plain object), forged AbortSignal.
    for (const badPurpose of ['advertisement', 'messaging-key', 'chat-history', 'unknown']) {
      await assertPolicyRejects(
        () => runBoundedImport(badPurpose, { size: 4, async arrayBuffer() { return new ArrayBuffer(4); } }, undefined, async () => 'x'),
        'INVALID_INPUT',
        `${ctx} non-import purpose=${badPurpose} refused`,
      );
    }
    await assertPolicyRejects(
      () => runBoundedImport('terms-review', { size: 4, async arrayBuffer() { return new ArrayBuffer(4); } }, undefined, null),
      'INVALID_INPUT',
      `${ctx} non-function consume refused`,
    );
    for (const badSize of [-1, Number.NaN, 1.5, Number.MAX_SAFE_INTEGER + 1, '4']) {
      await assertPolicyRejects(
        () => runBoundedImport('terms-review', { size: badSize, async arrayBuffer() { return new ArrayBuffer(4); } }, undefined, async () => 'x'),
        'INVALID_INPUT',
        `${ctx} invalid file.size=${String(badSize)} refused`,
      );
    }
    await assertPolicyRejects(
      () => runBoundedImport('terms-review', { size: 4, arrayBuffer: 'not-fn' }, undefined, async () => 'x'),
      'INVALID_INPUT',
      `${ctx} non-function file.arrayBuffer refused`,
    );
    for (const badBuf of [new SharedArrayBuffer(16), { byteLength: 16 }, null]) {
      await assertPolicyRejects(
        () => runBoundedImport('terms-review', { size: 16, async arrayBuffer() { return badBuf; } }, undefined, async () => 'x'),
        'INVALID_INPUT',
        `${ctx} non-ArrayBuffer result refused`,
      );
    }
    await assertPolicyRejects(
      () => runBoundedImport('terms-review', { size: 4, async arrayBuffer() { return new ArrayBuffer(4); } }, { aborted: false }, async () => 'x'),
      'INVALID_INPUT',
      `${ctx} forged AbortSignal refused`,
    );

    // Confirm lock is completely released after all failures/aborts.
    const afterAll = await runBoundedImport('terms-review', { size: 4, async arrayBuffer() { return new ArrayBuffer(4); } }, undefined, async () => 'free');
    assert.equal(afterAll, 'free', `${ctx} lock released after all failure modes`);
  }
});

test('PBT: paymentLifetimeMs, paymentRemainingMs, localnetStatusInput, and localnetTradeStatus enforce independent domain cutoff/freshness bounds and payment-display gating', () => {
  const rng = mulberry32(0xc0040001);
  const FRESHNESS_MS = NATIVE_PAYMENT_PREFLIGHT_LIMITS.freshnessMs; // 30_000
  const CUTOFF_SEC = BigInt(BUYER_PAYMENT_CUTOFF_SECONDS); // 1_800n

  // Helper: invoke domain deriveTradeStatus for an active funded buyer trade at (chainSec, devSec, expirySec).
  const domainPayableAt = (chainSec, devSec, expirySec, ctx) => {
    const view = deriveTradeStatus({
      role: 'buyer',
      negotiation: 'accepted',
      peerAcceptance: 'verified',
      chain: { state: 'funded', finality: 'finalized', freshness: 'fresh' },
      pendingActions: [],
      chainTimeSeconds: chainSec.toString(),
      deviceTimeSeconds: devSec.toString(),
      acceptBeforeSeconds: null,
      escrowExpirySeconds: expirySec.toString(),
    });
    assert.notEqual(view.reason, 'invalid-input', `${ctx} domainPayableAt must never fall back to invalid-input`);
    return view.paymentGuidance === 'follow-agreed-instructions';
  };

  // 1) Independent domain & algebraic invariants for paymentLifetimeMs + paymentRemainingMs.
  const fixedDeltas = [0, 1799, 1800, 1801, 1829, 1830, 1831, 5000];
  for (let i = 0; i < 80; i++) {
    const ctx = `seed=0xc0040001 tag=localnet-pay iter=${i}`;
    const chainSec = BigInt(1_700_000_000 + randInt(rng, 0, 500_000));
    const deltaSec = i < fixedDeltas.length ? fixedDeltas[i] : randInt(rng, 1790, 1860);
    const expirySec = chainSec + BigInt(deltaSec);
    const subMs = i < fixedDeltas.length ? [0, 1, 500, 999][i % 4] : randInt(rng, -5_000, 35_000);
    const startedAtMs = Number(chainSec * 1000n) + subMs;
    const life = paymentLifetimeMs(expirySec.toString(), chainSec.toString(), startedAtMs);

    // Boundedness: 0 <= life <= FRESHNESS_MS, integer.
    assert.equal(Number.isSafeInteger(life) && life >= 0 && life <= FRESHNESS_MS, true, `${ctx} life=${life} bounded`);

    // Independent domain-cutoff cross-check (NO formula duplication!):
    const startSec = BigInt(Math.floor(startedAtMs / 1000));
    if (life === 0) {
      // Zero lifetime iff already past buyer cutoff on max(chain, start)!
      assert.equal(domainPayableAt(chainSec, startSec, expirySec, ctx), false, `${ctx} life=0 implies domain refuses payment`);
    } else {
      // At startedAtMs + life - 1 (last admissible millisecond), BOTH chain clock and device clock MUST still be payable!
      const lastOkDevSec = BigInt(Math.floor((startedAtMs + life - 1) / 1000));
      assert.equal(domainPayableAt(chainSec, lastOkDevSec, expirySec, ctx), true, `${ctx} payable at startedAtMs+life-1`);
      // Also chain time + life - 1 ms stays payable.
      const lastOkChainSec = BigInt(Math.floor((Number(chainSec * 1000n) + life - 1) / 1000));
      assert.equal(domainPayableAt(lastOkChainSec, startSec, expirySec, ctx), true, `${ctx} payable at chainTime+life-1`);
      // If capped below FRESHNESS_MS, advancing the binding clock by +life ms MUST cross the domain cutoff!
      if (life < FRESHNESS_MS) {
        const bindingBaseMs = Math.max(startedAtMs, Number(chainSec * 1000n));
        const crossedSec = BigInt(Math.floor((bindingBaseMs + life) / 1000));
        assert.equal(domainPayableAt(crossedSec, crossedSec, expirySec, ctx), false, `${ctx} life<max hits exact domain cutoff at +life`);
      }
    }

    // Monotonicity: larger expiry -> >= life; larger chainSec or startedAtMs -> <= life.
    assert.ok(paymentLifetimeMs((expirySec + 1n).toString(), chainSec.toString(), startedAtMs) >= life, `${ctx} monotone in expiry`);
    assert.ok(paymentLifetimeMs(expirySec.toString(), (chainSec + 1n).toString(), startedAtMs) <= life, `${ctx} antitone in chainSec`);
    assert.ok(paymentLifetimeMs(expirySec.toString(), chainSec.toString(), startedAtMs + 1) <= life, `${ctx} antitone in startedAtMs`);

    // Independent algebraic invariants for paymentRemainingMs.
    if (life > 0) {
      const payment = { termsHash: 'a'.repeat(64), lifetimeMs: life, startedAtMs, monotonicStartedAtMs: 50_000 };
      const wallStep = randInt(rng, 0, life + 5_000);
      const monoStep = randInt(rng, 0, life + 5_000);
      const rem = paymentRemainingMs(payment, startedAtMs + wallStep, 50_000 + monoStep);

      assert.equal(rem >= 0 && rem <= life, true, `${ctx} rem bounded`);
      // Exact expiry & boundary transitions:
      assert.equal(paymentRemainingMs(payment, startedAtMs, 50_000), life, `${ctx} zero elapsed -> full life`);
      assert.equal(paymentRemainingMs(payment, startedAtMs + life - 1, 50_000), 1, `${ctx} life-1 wall -> 1ms left`);
      assert.equal(paymentRemainingMs(payment, startedAtMs + life, 50_000), 0, `${ctx} life wall -> expired`);
      assert.equal(paymentRemainingMs(payment, startedAtMs, 50_000 + life - 1), 1, `${ctx} life-1 mono -> 1ms left`);
      assert.equal(paymentRemainingMs(payment, startedAtMs, 50_000 + life), 0, `${ctx} life mono -> expired`);
      // Clamping by the faster clock (advancing either clock never increases remaining):
      assert.ok(paymentRemainingMs(payment, startedAtMs + wallStep + 1, 50_000 + monoStep) <= rem, `${ctx} antitone in wall`);
      assert.ok(paymentRemainingMs(payment, startedAtMs + wallStep, 50_000 + monoStep + 1) <= rem, `${ctx} antitone in mono`);
      assert.equal(rem === 0, wallStep >= life || monoStep >= life, `${ctx} zero iff either clock >= life`);
      // Clock reversals MUST immediately return 0!
      assert.equal(paymentRemainingMs(payment, startedAtMs - 1, 50_000), 0, `${ctx} wall reversal -> 0`);
      assert.equal(paymentRemainingMs(payment, startedAtMs, 49_999.9), 0, `${ctx} mono reversal -> 0`);
    }
  }

  // u64-scale BigInt expiry + invalid-input zero guards for paymentLifetimeMs and paymentRemainingMs.
  {
    const ctx = 'seed=0xc00400ff tag=localnet-pay-edges';
    const u64Max = ((1n << 64n) - 1n).toString();
    assert.equal(paymentLifetimeMs(u64Max, '1700000000', 1_700_000_000_000), FRESHNESS_MS, `${ctx} u64 max expiry clamps cleanly to freshnessMs`);
    for (const badStart of [-1, Number.NaN, 1.5, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal(paymentLifetimeMs('1700010000', '1700000000', badStart), 0, `${ctx} bad startedAtMs=${String(badStart)} -> 0`);
    }
    const basePay = { termsHash: 'a'.repeat(64), lifetimeMs: 10_000, startedAtMs: 100_000, monotonicStartedAtMs: 10_000 };
    for (const badLife of [0, -1, FRESHNESS_MS + 1, 1.5, Number.NaN]) {
      assert.equal(paymentRemainingMs({ ...basePay, lifetimeMs: badLife }, 100_000, 10_000), 0, `${ctx} bad lifetimeMs=${String(badLife)} -> 0`);
    }
    for (const badNow of [Number.NaN, 100_000.5, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal(paymentRemainingMs(basePay, badNow, 10_000), 0, `${ctx} bad nowMs=${String(badNow)} -> 0`);
    }
    for (const badStart of [Number.NaN, 100_000.5, Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal(paymentRemainingMs({ ...basePay, startedAtMs: badStart }, 100_000, 10_000), 0, `${ctx} bad payment.startedAtMs=${String(badStart)} -> 0`);
    }
    for (const badMono of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.equal(paymentRemainingMs(basePay, 100_000, badMono), 0, `${ctx} bad monotonicMs=${String(badMono)} -> 0`);
      assert.equal(paymentRemainingMs({ ...basePay, monotonicStartedAtMs: badMono }, 100_000, 10_000), 0, `${ctx} bad monotonicStartedAtMs=${String(badMono)} -> 0`);
    }
  }

  // 2) Independent specification oracle for localnetStatusInput & localnetTradeStatus.
  const acceptanceSpec = new Map([
    ['both-verified', 'verified'],
    ['invalid', 'invalid'],
    ['none', 'absent'],
    ['seller-verified', 'absent'],
    ['expired', 'absent'],
    ['withdrawn', 'absent'],
    ['recheck-required', 'unknown'],
    ['mystery-status', 'unknown'],
  ]);
  const validNegStates = new Set(['taken', 'offered', 'accepted', 'rejected', 'cancelled']);
  const resolvedIntents = new Set(['finalized', 'failed', 'expired', 'replaced']);
  const knownActions = new Set(['approve', 'fund', 'release', 'refund']);

  const roles = ['buyer', 'seller'];
  const acceptances = [...acceptanceSpec.keys()];
  const chainStates = [null, 'absent', 'funded', 'released', 'refunded'];
  const sessionStates = ['taken', 'offered', 'accepted', 'rejected', 'cancelled', 'unknown-session'];
  const resumptions = ['none', 'required', 'blocked', 'unavailable'];

  let followCount = 0;
  let downgradeCount = 0;
  let expiredPaymentDowngrades = 0;

  for (let i = 0; i < 120; i++) {
    const ctx = `seed=0xc0040001 tag=localnet-status iter=${i}`;
    const tradeId = randHex(rng, 64);
    const sessionId = rng() < 0.75 ? `sess-${i}` : null;
    const sessionState = pick(rng, sessionStates);
    const sessions = sessionId ? [{ id: sessionId, state: sessionState }] : [];
    const chainTimeSec = 1_700_000_000 + i * 10;
    const observedMs = rng() < 0.1 ? null : chainTimeSec * 1000;
    const ageMs = observedMs === null
      ? 0
      : i % 15 === 0
        ? LOCALNET_FRESHNESS_MS - 1 // exact 59_999ms fresh boundary
        : i % 15 === 1
          ? LOCALNET_FRESHNESS_MS // exact 60_000ms stale boundary
          : i % 15 === 2
            ? -1 // clock behind observation -> stale
            : randInt(rng, 0, LOCALNET_FRESHNESS_MS + 20_000);
    const nowMs = observedMs === null ? chainTimeSec * 1000 + randInt(rng, 0, 5_000) : observedMs + ageMs;
    const chainFresh = rng() < 0.8;
    const forcePayable = i < 36;
    const role = forcePayable ? 'buyer' : pick(rng, roles);
    const peerAcceptance = forcePayable ? 'both-verified' : pick(rng, acceptances);
    const chainState = forcePayable ? 'funded' : pick(rng, chainStates);
    const restored = rng() < 0.3;
    const resumption = pick(rng, resumptions);
    // Cover near-cutoff expiry (< 1800s) as well as safe expiry (> 1800s).
    const expiryDelta = forcePayable
      ? (i === 35 ? Number(CUTOFF_SEC) - 10 : 10_000)
      : pick(rng, [100, Number(CUTOFF_SEC) - 1, Number(CUTOFF_SEC) + 100, 10_000]);
    const expirySec = chainTimeSec + expiryDelta;
    const manualRiskAcknowledged = forcePayable ? (i % 6 !== 1) : rng() < 0.6;
    const canCheckPayment = forcePayable ? (i % 6 !== 2) : rng() < 0.6;

    // Deliberately exercise ALL 5 payment failure modes including expired wall, expired mono, reversal, AND fresh-60s-chain with 30s-expired payment!
    const payMode = forcePayable ? (i % 9) : randInt(rng, 0, 8);
    const monoStart = 1_000;
    let payment = null;
    let monoNow = monoStart + 2_000;
    if (payMode === 0 || payMode === 8) {
      // Valid active payment
      payment = { termsHash: tradeId, lifetimeMs: 25_000, startedAtMs: nowMs - 3_000, monotonicStartedAtMs: monoStart };
      monoNow = monoStart + 3_000;
    } else if (payMode === 1) {
      // Wrong termsHash
      payment = { termsHash: randHex(rng, 64), lifetimeMs: 25_000, startedAtMs: nowMs - 1_000, monotonicStartedAtMs: monoStart };
    } else if (payMode === 2) {
      // Wall-clock expired (including fresh 60s chain snapshot with 30s-expired payment!)
      const started = observedMs ?? (nowMs - 40_000);
      payment = { termsHash: tradeId, lifetimeMs: 30_000, startedAtMs: started, monotonicStartedAtMs: monoStart };
      monoNow = monoStart + 5_000;
    } else if (payMode === 3) {
      // Monotonic clock expired even though wall clock is fresh!
      payment = { termsHash: tradeId, lifetimeMs: 10_000, startedAtMs: nowMs - 1_000, monotonicStartedAtMs: monoStart };
      monoNow = monoStart + 10_000;
    } else if (payMode === 4) {
      // Wall clock reversal!
      payment = { termsHash: tradeId, lifetimeMs: 20_000, startedAtMs: nowMs + 1, monotonicStartedAtMs: monoStart };
    } else if (payMode === 5) {
      // Monotonic clock reversal!
      payment = { termsHash: tradeId, lifetimeMs: 20_000, startedAtMs: nowMs - 1_000, monotonicStartedAtMs: monoStart };
      monoNow = monoStart - 1;
    } else if (payMode === 6) {
      // Null payment
      payment = null;
    } else {
      // Wall exact expiry boundary
      payment = { termsHash: tradeId, lifetimeMs: 10_000, startedAtMs: nowMs - 10_000, monotonicStartedAtMs: monoStart };
    }

    const intentCount = forcePayable ? 0 : randInt(rng, 0, 5);
    const intents = Array.from({ length: intentCount }, () => ({
      action: pick(rng, ['approve', 'fund', 'release', 'refund', 'unknown-op']),
      state: pick(rng, ['prepared', 'pending', 'broadcast-unknown', 'finalized', 'failed', 'expired', 'replaced']),
    }));

    const trade = {
      id: tradeId,
      role,
      sessionId: forcePayable ? null : sessionId,
      peerAcceptance,
      restored: forcePayable ? false : restored,
      resumption: forcePayable ? 'none' : resumption,
      chainState,
      chainFresh: forcePayable ? true : chainFresh,
      chainObservedAtMs: forcePayable ? (nowMs - (payMode === 2 ? 45_000 : 5_000)) : observedMs,
      chainTimeSeconds: String(chainTimeSec),
      acceptBeforeSeconds: String(Math.min(chainTimeSec + 600, expirySec - 1)),
      escrowExpirySeconds: String(expirySec),
      intents,
      manualRiskAcknowledged,
      canCheckPayment,
      payment,
    };

    // Independent expected TradeStatusInput specification:
    const matchedSession = trade.sessionId === null ? undefined : sessions.find(s => s.id === trade.sessionId);
    const expectedPeerAcc = acceptanceSpec.get(trade.peerAcceptance);
    const expectedRestoredPending = trade.restored && trade.sessionId === null && (trade.resumption === 'required' || trade.resumption === 'blocked');
    const expectedNeg =
      trade.peerAcceptance === 'withdrawn'
        ? 'cancelled'
        : matchedSession && validNegStates.has(matchedSession.state)
          ? matchedSession.state
          : expectedPeerAcc === 'verified' || expectedRestoredPending
            ? 'accepted'
            : 'none';
    const expectedFresh =
      trade.chainFresh &&
      trade.chainObservedAtMs !== null &&
      Number.isFinite(nowMs) &&
      nowMs >= trade.chainObservedAtMs &&
      nowMs - trade.chainObservedAtMs < LOCALNET_FRESHNESS_MS;
    const expectedPending = trade.intents
      .filter(it => !resolvedIntents.has(it.state))
      .map(it => (knownActions.has(it.action) ? it.action : 'other'))
      .slice(0, 64);
    const expectedInput = {
      role: trade.role,
      negotiation: expectedNeg,
      peerAcceptance: expectedPeerAcc,
      chain: trade.chainState === null ? null : { state: trade.chainState, finality: 'finalized', freshness: expectedFresh ? 'fresh' : 'stale' },
      pendingActions: expectedPending,
      chainTimeSeconds: trade.chainTimeSeconds,
      deviceTimeSeconds: Number.isSafeInteger(Math.floor(nowMs)) && nowMs >= 0 ? String(Math.floor(nowMs / 1000)) : null,
      acceptBeforeSeconds: trade.acceptBeforeSeconds,
      escrowExpirySeconds: trade.escrowExpirySeconds,
    };

    const actualInput = localnetStatusInput(trade, sessions, nowMs);
    assert.deepEqual(actualInput, expectedInput, `${ctx} full localnetStatusInput spec match`);

    // Independent domain status & independent payment-gate check (NO call to SUT paymentRemainingMs!):
    const baseDomainView = deriveTradeStatus(expectedInput);
    const expectedPaymentValid =
      payment !== null &&
      payment.termsHash === trade.id &&
      Number.isSafeInteger(payment.lifetimeMs) &&
      payment.lifetimeMs >= 1 &&
      payment.lifetimeMs <= FRESHNESS_MS &&
      Number.isSafeInteger(payment.startedAtMs) &&
      Number.isSafeInteger(nowMs) &&
      Number.isFinite(monoNow - payment.monotonicStartedAtMs) &&
      nowMs >= payment.startedAtMs &&
      monoNow >= payment.monotonicStartedAtMs &&
      Math.max(nowMs - payment.startedAtMs, monoNow - payment.monotonicStartedAtMs) < payment.lifetimeMs;

    const paymentGateOk =
      trade.manualRiskAcknowledged === true &&
      trade.canCheckPayment === true &&
      expectedPaymentValid;

    const actualView = localnetTradeStatus(trade, sessions, nowMs, monoNow);
    assert.equal(actualView.authorizes, false, `${ctx} display view never authorizes actions`);
    assert.equal(Object.isFrozen(actualView), true, `${ctx} returned view frozen`);

    if (baseDomainView.paymentGuidance === 'follow-agreed-instructions' && !paymentGateOk) {
      assert.deepEqual(
        actualView,
        { ...baseDomainView, nextAction: 'refresh', paymentGuidance: 'do-not-pay', progress: null },
        `${ctx} exact downgraded view preserves all non-overridden domain fields`,
      );
      downgradeCount++;
      if (trade.manualRiskAcknowledged === true && trade.canCheckPayment === true && payment !== null && payment.termsHash === trade.id && !expectedPaymentValid) {
        expiredPaymentDowngrades++;
      }
    } else {
      assert.deepEqual(actualView, baseDomainView, `${ctx} exact non-downgraded view`);
      if (actualView.paymentGuidance === 'follow-agreed-instructions') followCount++;
    }
  }
  assert.ok(
    followCount >= 5 && downgradeCount >= 15 && expiredPaymentDowngrades >= 6,
    `seed=0xc0040001 tag=localnet-status-cov follow=${followCount} downgrade=${downgradeCount} expiredPay=${expiredPaymentDowngrades}`,
  );

  // 3) Explicit localnetStatusInput & localnetTradeStatus edge cases: 65-intent -> 64 cap, invalid nowMs -> deviceTimeSeconds=null, and fresh-60s-chain + expired-30s-payment downgrade.
  {
    const ctx = 'seed=0xc00400fe tag=localnet-status-edges';
    const manyIntents = Array.from({ length: 65 }, (_, idx) => ({
      action: idx % 2 === 0 ? 'fund' : 'weird-action',
      state: 'pending',
    }));
    const edgeTrade = {
      id: 'd'.repeat(64),
      role: 'buyer',
      sessionId: null,
      peerAcceptance: 'both-verified',
      restored: false,
      resumption: 'none',
      chainState: 'funded',
      chainFresh: true,
      chainObservedAtMs: 1_700_000_000_000,
      chainTimeSeconds: '1700000000',
      acceptBeforeSeconds: '1700000600',
      escrowExpirySeconds: '1700010000',
      intents: manyIntents,
      manualRiskAcknowledged: true,
      canCheckPayment: true,
      payment: { termsHash: 'd'.repeat(64), lifetimeMs: 30_000, startedAtMs: 1_700_000_000_000, monotonicStartedAtMs: 1_000 },
    };
    const truncated = localnetStatusInput(edgeTrade, [], 1_700_000_010_000);
    assert.equal(truncated.pendingActions.length, 64, `${ctx} 65 pending intents truncated to 64`);
    assert.equal(truncated.pendingActions[0], 'fund', `${ctx} known action kept`);
    assert.equal(truncated.pendingActions[1], 'other', `${ctx} unknown action mapped to other`);

    // Invalid nowMs -> deviceTimeSeconds: null & freshness: 'stale'.
    for (const badNow of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      const inp = localnetStatusInput({ ...edgeTrade, intents: [] }, [], badNow);
      assert.equal(inp.deviceTimeSeconds, null, `${ctx} bad nowMs=${String(badNow)} -> null deviceTimeSeconds`);
      assert.equal(inp.chain.freshness, 'stale', `${ctx} bad nowMs=${String(badNow)} -> stale chain`);
    }

    // Core invariant: 60s-fresh chain snapshot (at +59_999ms) alone NEVER admits payment details once 30s payment window expired!
    const freshChainExpiredPayTrade = { ...edgeTrade, intents: [] };
    const view59 = localnetTradeStatus(freshChainExpiredPayTrade, [], 1_700_000_000_000 + 59_999, 1_000 + 5_000);
    assert.equal(localnetStatusInput(freshChainExpiredPayTrade, [], 1_700_000_000_000 + 59_999).chain.freshness, 'fresh', `${ctx} chain still fresh at +59999ms`);
    assert.equal(view59.paymentGuidance, 'do-not-pay', `${ctx} 60s chain freshness alone never admits expired 30s payment`);
    assert.equal(view59.nextAction, 'refresh', `${ctx} downgraded nextAction is refresh`);
    assert.equal(view59.progress, null, `${ctx} downgraded progress is null`);
    assert.equal(view59.authorizes, false, `${ctx} authorizes remains false`);
  }
});
