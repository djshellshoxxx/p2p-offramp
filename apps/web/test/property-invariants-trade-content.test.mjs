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

function assertPolicyThrows(fn, code, ctx) {
  assert.throws(
    fn,
    err => err instanceof LocalPolicyError && err.code === code && localPolicyCode(err) === code,
    `expected LocalPolicyError(${code}) (${ctx})`,
  );
}

async function assertPolicyRejects(fn, code, ctx) {
  await assert.rejects(
    fn,
    err => err instanceof LocalPolicyError && err.code === code && localPolicyCode(err) === code,
    `expected rejected LocalPolicyError(${code}) (${ctx})`,
  );
}

test('PBT: contentRule, CandidateAttemptAdmission, and ProfileAttemptAdmission enforce exact classification, 60s sliding windows, MAX_VAULT_PROFILES cap, and sticky monotonic clocks', () => {
  // 1) Exhaustive contentRule classification across all 7 valid purposes + unknown rejection.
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
    const rule = contentRule(purpose);
    assert.equal(Object.isFrozen(rule), true, `seed=0x0 tag=policy-rule frozen ${purpose}`);
    assert.deepEqual(rule, expected, `seed=0x0 tag=policy-rule exact ${purpose}`);
  }
  for (const bad of ['', 'public', 'secret', '__proto__', null, undefined]) {
    assertPolicyThrows(() => contentRule(bad), 'INVALID_INPUT', `seed=0x0 tag=policy-rule bad=${String(bad)}`);
  }

  // 2) CandidateAttemptAdmission: 120-step multi-seed sliding-window parity against independent array oracle.
  for (const seed of [0xc0010001, 0xc0010002]) {
    const rng = mulberry32(seed);
    let now = 10_000;
    const sut = new CandidateAttemptAdmission(() => now);
    let oracle = [];
    let admittedCount = 0;
    let blockedCount = 0;

    for (let step = 0; step < 120; step++) {
      const ctx = `seed=0x${seed.toString(16)} tag=policy-candidate step=${step}`;
      now += randInt(rng, 0, 12_000);
      oracle = oracle.filter(t => now - t < 60_000);
      const expectAllow = oracle.length < 10;
      if (expectAllow) {
        sut.admitCandidate();
        oracle.push(now);
        admittedCount++;
      } else {
        assertPolicyThrows(() => sut.admitCandidate(), 'LOCAL_LIMIT_REACHED', `${ctx} blocked at 10/60s`);
        blockedCount++;
      }
    }
    assert.ok(admittedCount >= 30 && blockedCount >= 10, `seed=0x${seed.toString(16)} tag=policy-candidate-cov admitted=${admittedCount} blocked=${blockedCount}`);
  }

  // Exact CandidateAttemptAdmission 60_000ms boundary & clock rollback/NaN/throw guards.
  {
    const ctx = 'seed=0xc00100ff tag=policy-candidate-edges';
    let t = 5_000;
    let doThrow = false;
    const cand = new CandidateAttemptAdmission(() => {
      if (doThrow) throw new Error('SECRET_CLOCK');
      return t;
    });
    for (let i = 0; i < 10; i++) cand.admitCandidate();
    t = 5_000 + 59_999;
    assertPolicyThrows(() => cand.admitCandidate(), 'LOCAL_LIMIT_REACHED', `${ctx} blocked at +59999ms`);
    t = 5_000 + 60_000;
    cand.admitCandidate(); // exact +60_000ms expires all 10 prior attempts!
    t = 5_000 + 59_999; // rollback
    assertPolicyThrows(() => cand.admitCandidate(), 'UNAVAILABLE', `${ctx} clock rollback`);
    t = Number.NaN;
    assertPolicyThrows(() => cand.admitCandidate(), 'UNAVAILABLE', `${ctx} NaN clock`);
    t = -1;
    assertPolicyThrows(() => cand.admitCandidate(), 'UNAVAILABLE', `${ctx} negative clock`);
    doThrow = true;
    assertPolicyThrows(() => cand.admitCandidate(), 'UNAVAILABLE', `${ctx} throwing clock`);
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
      // Mix hot profiles (0..2) for 5/60s cap, overflow profiles (16..17) for MAX_VAULT_PROFILES cap & post-expiry adoption, and uniform picks.
      const draw = rng();
      activeId =
        draw < 0.55
          ? profileIds[randInt(rng, 0, 2)]
          : draw < 0.7
            ? profileIds[randInt(rng, MAX_VAULT_PROFILES, profileIds.length - 1)]
            : pick(rng, profileIds);
      // Mirror SUT pruning.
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

  // Exact ProfileAttemptAdmission security guards: locked, bad profileId, unstable selectionScope, sticky #clockFailed latch, WeakMap singleton.
  {
    const ctx = 'seed=0xc00200ff tag=policy-profile-edges';
    let now = 50_000;
    let state = 'locked';
    let id = 'a'.repeat(32);
    let unstableScope = false;
    let scopeCounter = 1;
    const port = {
      get current() { return { state }; },
      get profileId() { return id; },
      selectionScope() { return unstableScope ? ++scopeCounter : scopeCounter; },
    };
    assert.equal(profileAttemptAdmission(port), profileAttemptAdmission(port), `${ctx} WeakMap singleton`);
    const adm = new ProfileAttemptAdmission(port, () => now);
    assertPolicyThrows(() => adm.admitOfferAttempt(), 'ENCRYPTION_REQUIRED', `${ctx} locked refused`);
    state = 'unlocked';
    id = 'not-32-hex';
    assertPolicyThrows(() => adm.admitOfferAttempt(), 'ENCRYPTION_REQUIRED', `${ctx} bad profileId refused`);
    id = 'a'.repeat(32);
    unstableScope = true;
    assertPolicyThrows(() => adm.admitOfferAttempt(), 'UNAVAILABLE', `${ctx} unstable selectionScope refused`);
    unstableScope = false;
    adm.admitOfferAttempt(); // succeeds while clock valid
    now = 49_999; // rollback latches #clockFailed permanently!
    assertPolicyThrows(() => adm.admitOfferAttempt(), 'UNAVAILABLE', `${ctx} clock rollback`);
    now = 100_000; // advancing forward MUST NOT unlatch #clockFailed!
    assertPolicyThrows(() => adm.admitOfferAttempt(), 'UNAVAILABLE', `${ctx} sticky clock failure stays latched`);
  }
});

test('PBT: runBoundedImport enforces exclusive concurrency, exact size caps (honest & lying file.size), buffer wiping on exit/error/abort, and secret-free error normalization', async () => {
  const rng = mulberry32(0xc0030001);
  const purposes = [
    ['terms-review', MAX_TERMS_REVIEW_BYTES],
    ['restore-backup', MAX_BACKUP_BYTES],
    ['verify-backup', MAX_BACKUP_BYTES],
  ];

  // 1) Exact boundary acceptance (maximum bytes) & refusal (maximum + 1) for both file.size and lying arrayBuffer()!
  for (const [purpose, maxBytes] of purposes) {
    const ctx = `seed=0xc0030001 tag=policy-import purpose=${purpose}`;
    // Valid exact maxBytes import + verify consumer buffer is wiped after resolution!
    let capturedBytes;
    const validFile = {
      size: maxBytes,
      async arrayBuffer() {
        const buf = new ArrayBuffer(maxBytes);
        new Uint8Array(buf).fill(0x5a);
        return buf;
      },
    };
    const res = await runBoundedImport(purpose, validFile, undefined, async bytes => {
      capturedBytes = bytes;
      assert.equal(bytes.byteLength, maxBytes, `${ctx} exact maxBytes received`);
      assert.equal(bytes[0], 0x5a, `${ctx} payload readable inside consumer`);
      return `ok-${purpose}`;
    });
    assert.equal(res, `ok-${purpose}`, `${ctx} consumer return preserved`);
    assert.equal(capturedBytes.every(b => b === 0), true, `${ctx} owned buffer wiped to zeros on exit`);

    // Honest file.size === maxBytes + 1 refused BEFORE arrayBuffer() is called!
    let abCalled = 0;
    await assertPolicyRejects(
      () => runBoundedImport(purpose, { size: maxBytes + 1, async arrayBuffer() { abCalled++; return new ArrayBuffer(0); } }, undefined, async () => 'nope'),
      'LIMIT_EXCEEDED',
      `${ctx} honest size > max refused`,
    );
    assert.equal(abCalled, 0, `${ctx} arrayBuffer not invoked when file.size exceeds cap`);

    // Lying file.size === 1 whose arrayBuffer() returns maxBytes + 1 -> LIMIT_EXCEEDED AND wiped!
    let rawOverBuf;
    await assertPolicyRejects(
      () => runBoundedImport(purpose, {
        size: 1,
        async arrayBuffer() {
          rawOverBuf = new ArrayBuffer(maxBytes + 1);
          new Uint8Array(rawOverBuf).fill(0x77);
          return rawOverBuf;
        },
      }, undefined, async () => 'nope'),
      'LIMIT_EXCEEDED',
      `${ctx} lying file.size caught by actual byteLength`,
    );
    assert.equal(new Uint8Array(rawOverBuf).every(b => b === 0), true, `${ctx} oversize buffer wiped`);
  }

  // 2) Exclusive concurrency lock, synchronous wipe on AbortSignal, and hostile secret error normalization!
  {
    const ctx = 'seed=0xc0030002 tag=policy-import-concurrency';
    let enterConsume;
    let releaseConsume;
    const entered = new Promise(r => { enterConsume = r; });
    const gate = new Promise(r => { releaseConsume = r; });
    let observedDuringConsume;
    const ac = new AbortController();

    const firstP = runBoundedImport(
      'terms-review',
      {
        size: 64,
        async arrayBuffer() {
          const b = new ArrayBuffer(64);
          new Uint8Array(b).fill(0x33);
          return b;
        },
      },
      ac.signal,
      async bytes => {
        observedDuringConsume = bytes;
        enterConsume();
        await gate;
        throw new Error('SECRET_CONSUMER_DETAIL https://leak.invalid');
      },
    );
    await entered;

    // Concurrent 2nd import MUST immediately fail LOCAL_LIMIT_REACHED without touching file.size!
    let secondSizeRead = 0;
    const secondFile = {
      get size() { secondSizeRead++; return 1; },
      async arrayBuffer() { return new ArrayBuffer(1); },
    };
    await assertPolicyRejects(() => runBoundedImport('terms-review', secondFile, undefined, async () => 'nope'), 'LOCAL_LIMIT_REACHED', `${ctx} concurrent import refused`);
    assert.equal(secondSizeRead, 0, `${ctx} 2nd file.size never touched while locked`);

    // Aborting signal synchronously wipes owned bytes even while consumer is suspended!
    ac.abort();
    assert.equal(observedDuringConsume.every(b => b === 0), true, `${ctx} abort listener wiped bytes synchronously`);
    releaseConsume();

    // Consumer secret exception is normalized to UNAVAILABLE without leaking raw message!
    await assert.rejects(
      () => firstP,
      err => err instanceof LocalPolicyError && err.code === 'UNAVAILABLE' && !/SECRET_CONSUMER_DETAIL|leak\.invalid/.test(err.message),
      `${ctx} hostile error normalized cleanly`,
    );

    // After settlement, lock is released and a fresh import succeeds!
    const len = randInt(rng, 1, 128);
    const nextRes = await runBoundedImport(
      'terms-review',
      { size: len, async arrayBuffer() { return new ArrayBuffer(len); } },
      undefined,
      async bytes => bytes.byteLength,
    );
    assert.equal(nextRes, len, `${ctx} lock released after failure`);

    // Pre-aborted signal -> CANCELLED.
    const preAc = new AbortController();
    preAc.abort();
    await assertPolicyRejects(
      () => runBoundedImport('terms-review', { size: 1, async arrayBuffer() { return new ArrayBuffer(1); } }, preAc.signal, async () => 1),
      'CANCELLED',
      `${ctx} pre-aborted signal`,
    );
  }
});

test('PBT: paymentLifetimeMs, paymentRemainingMs, localnetStatusInput, and localnetTradeStatus enforce exact algebraic cutoff/freshness bounds and payment-display gating', () => {
  const seeds = [0xc0040001, 0xc0040002];

  // 1) Independent algebraic parity for paymentLifetimeMs & paymentRemainingMs across 80 trials.
  for (const seed of seeds) {
    const rng = mulberry32(seed);
    for (let i = 0; i < 40; i++) {
      const ctx = `seed=0x${seed.toString(16)} tag=web-payment-timing iter=${i}`;
      const chainSec = BigInt(randInt(rng, 100_000, 2_000_000));
      const expirySec = chainSec + BigInt(randInt(rng, 0, 10_000));
      const startedAtMs = Number(chainSec) * 1000 + randInt(rng, -5_000, 5_000);
      const lastSafe = expirySec - BigInt(BUYER_PAYMENT_CUTOFF_SECONDS);
      const untilCutoff = (lastSafe + 1n) * 1000n;
      const expectedLife = Math.max(
        0,
        Math.min(
          NATIVE_PAYMENT_PREFLIGHT_LIMITS.freshnessMs,
          Number(untilCutoff - chainSec * 1000n),
          Number(untilCutoff - BigInt(startedAtMs)),
        ),
      );
      assert.equal(paymentLifetimeMs(expirySec.toString(), chainSec.toString(), startedAtMs), expectedLife, `${ctx} paymentLifetimeMs oracle`);

      const life = randInt(rng, 1, NATIVE_PAYMENT_PREFLIGHT_LIMITS.freshnessMs);
      const monoStart = 50_000;
      const wallDelta = randInt(rng, -500, life + 5000);
      const monoDelta = randInt(rng, -500, life + 5000);
      const payment = { termsHash: 'a'.repeat(64), lifetimeMs: life, startedAtMs, monotonicStartedAtMs: monoStart };
      const expectedRem = wallDelta < 0 || monoDelta < 0 ? 0 : Math.max(0, life - Math.max(wallDelta, monoDelta));
      assert.equal(
        paymentRemainingMs(payment, startedAtMs + wallDelta, monoStart + monoDelta),
        expectedRem,
        `${ctx} paymentRemainingMs max(wall, mono) & reversal=0`,
      );
    }
  }

  // 2) Randomized localnetStatusInput & localnetTradeStatus parity + payment-guidance downgrade gate across 80 trials!
  const rng = mulberry32(0xc00400ff);
  const acceptances = ['none', 'seller-verified', 'both-verified', 'expired', 'withdrawn', 'invalid', 'recheck-required', 'unrecognised-future-value'];
  const chainStates = [null, 'absent', 'funded', 'released', 'refunded'];
  let allowedPaymentHits = 0;
  let downgradedPaymentHits = 0;

  for (let i = 0; i < 80; i++) {
    const ctx = `seed=0xc00400ff tag=web-trade-status iter=${i}`;
    const tradeId = randHex(rng, 64);
    const role = i % 2 === 0 ? 'buyer' : 'seller';
    const observedMs = 1_700_000_000_000;
    const nowOffset = pick(rng, [-1, 0, LOCALNET_FRESHNESS_MS - 1, LOCALNET_FRESHNESS_MS, LOCALNET_FRESHNESS_MS + 5000]);
    const nowMs = observedMs + nowOffset;
    const chainFreshFlag = rng() < 0.8;
    const peerAcc = i < 20 ? 'both-verified' : pick(rng, acceptances);
    const chainState = i < 20 ? 'funded' : pick(rng, chainStates);
    const chainTimeSec = 1_700_000_000;
    const expirySec = chainTimeSec + 10_000;
    const sessId = rng() < 0.7 ? `sess-${i}` : null;
    const sessState = pick(rng, ['taken', 'offered', 'accepted', 'rejected', 'cancelled']);
    const sessions = sessId ? [{ id: sessId, state: sessState }] : [];
    const manualRiskAcknowledged = i < 10 ? true : rng() < 0.5;
    const canCheckPayment = i < 10 ? true : rng() < 0.5;
    const hasValidPayment = i < 10 ? true : rng() < 0.5;
    const payment = hasValidPayment
      ? {
          termsHash: rng() < 0.85 ? tradeId : '0'.repeat(64),
          lifetimeMs: 10_000,
          startedAtMs: nowMs - randInt(rng, 0, 5_000),
          monotonicStartedAtMs: 1_000,
        }
      : null;
    const monoNow = 1_000 + randInt(rng, 0, 4_000);
    const intents = i < 20 ? [] : [
      { action: 'fund', state: pick(rng, ['finalized', 'failed', 'expired', 'replaced', 'sending', 'submitted']) },
      { action: 'unknown-op', state: pick(rng, ['finalized', 'pending']) },
    ];

    const trade = {
      id: tradeId,
      role,
      sessionId: sessId,
      peerAcceptance: peerAcc,
      restored: sessId === null && rng() < 0.5,
      resumption: pick(rng, ['none', 'required', 'blocked', 'unavailable']),
      chainFresh: chainFreshFlag,
      chainObservedAtMs: observedMs,
      chainState,
      chainTimeSeconds: String(chainTimeSec),
      acceptBeforeSeconds: String(chainTimeSec + 3600),
      escrowExpirySeconds: String(expirySec),
      intents,
      manualRiskAcknowledged,
      canCheckPayment,
      payment,
    };

    const input = localnetStatusInput(trade, sessions, nowMs);
    // Independent verification of freshness exact < 60_000ms rule & withdrawn tombstone override!
    const expectedFresh = chainFreshFlag && nowMs >= observedMs && nowMs - observedMs < LOCALNET_FRESHNESS_MS;
    if (chainState !== null) {
      assert.equal(input.chain.freshness, expectedFresh ? 'fresh' : 'stale', `${ctx} exact 60s freshness boundary`);
    }
    if (peerAcc === 'withdrawn') {
      assert.equal(input.negotiation, 'cancelled', `${ctx} withdrawn tombstone forces cancelled negotiation`);
      assert.equal(input.peerAcceptance, 'absent', `${ctx} withdrawn maps to absent`);
    }
    if (peerAcc === 'recheck-required' || peerAcc === 'unrecognised-future-value') {
      assert.equal(input.peerAcceptance, 'unknown', `${ctx} unrecognized/recheck acceptance never verified`);
    }

    const baseDomainView = deriveTradeStatus(input);
    const actualView = localnetTradeStatus(trade, sessions, nowMs, monoNow);
    const paymentGateOk =
      manualRiskAcknowledged === true &&
      canCheckPayment === true &&
      payment !== null &&
      payment.termsHash === tradeId &&
      paymentRemainingMs(payment, nowMs, monoNow) > 0;

    if (baseDomainView.paymentGuidance === 'follow-agreed-instructions' && !paymentGateOk) {
      assert.equal(actualView.paymentGuidance, 'do-not-pay', `${ctx} missing payment gate forces do-not-pay`);
      assert.equal(actualView.nextAction, 'refresh', `${ctx} missing payment gate forces refresh`);
      assert.equal(actualView.progress, null, `${ctx} missing payment gate clears progress`);
      assert.equal(Object.isFrozen(actualView), true, `${ctx} downgraded view frozen`);
      downgradedPaymentHits++;
    } else {
      assert.deepEqual(actualView, baseDomainView, `${ctx} view matches domain oracle`);
      if (actualView.paymentGuidance === 'follow-agreed-instructions') allowedPaymentHits++;
    }
  }
  assert.ok(allowedPaymentHits >= 2 && downgradedPaymentHits >= 2, `seed=0xc00400ff tag=web-trade-status-cov allowed=${allowedPaymentHits} downgraded=${downgradedPaymentHits}`);
});
