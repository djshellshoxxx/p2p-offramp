import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BUYER_MIN_PAYMENT_WINDOW_SECONDS,
  BUYER_PAYMENT_CUTOFF_SECONDS,
  FUNDING_SUBMISSION_MARGIN_SECONDS,
  MAX_FIAT_SCALE_FOR_RATE,
  MAX_RATE_DECIMALS,
  SELLER_FUNDING_CUTOFF_SECONDS,
  TRADE_STATUSES,
  TRADE_STATUS_MODEL,
  deriveTradeStatus,
  effectiveRate,
  recommendedFundingDeadline,
} from '../index.ts';
import { MAX_ESCROW_SECONDS, MIN_ESCROW_SECONDS } from '../src/trade-terms.ts';

const U64_MAX = (1n << 64n) - 1n;
const U256_MAX = (1n << 256n) - 1n;
const MAX_FIAT_MINOR = 10n ** 40n - 1n;
const ROLES = ['seller', 'buyer'];
const NEGOTIATIONS = ['none', 'taken', 'offered', 'accepted', 'rejected', 'cancelled'];
const ACCEPTANCES = ['absent', 'verified', 'invalid', 'unknown'];
const CHAIN_STATES = ['absent', 'funded', 'released', 'refunded'];
const FINALITIES = ['finalized', 'provisional'];
const FRESHNESS = ['fresh', 'loading', 'stale', 'unavailable', 'reorged'];
const PENDING = ['approve', 'fund', 'release', 'refund', 'other'];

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
  const bigUint = max => {
    const mode = nextInt(0, 8);
    if (mode === 0) return 0n;
    if (mode === 1) return 1n;
    if (mode === 2) return max;
    if (mode === 3) return max > 0n ? max - 1n : 0n;
    if (mode === 4) return BigInt(nextInt(0, 10_000));
    const chunks = Math.ceil(max.toString(2).length / 32);
    let value = 0n;
    for (let i = 0; i < chunks; i++) value = (value << 32n) | BigInt(nextU32());
    return value % (max + 1n);
  };
  return { nextU32, nextInt, pick, bigUint };
}

function assertDeepFrozen(value, ctx, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, `${ctx}: expected frozen`);
  for (const key of Reflect.ownKeys(value)) {
    assertDeepFrozen(value[key], `${ctx}.${String(key)}`, seen);
  }
}

/** Independent decimal string parser into exact rational (scaled, places). */
function parseDecimal(text, ctx) {
  assert.match(text, /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/, `${ctx}: canonical decimal syntax`);
  const dot = text.indexOf('.');
  if (dot < 0) return { scaled: BigInt(text), places: 0 };
  const frac = text.slice(dot + 1);
  return { scaled: BigInt(text.slice(0, dot) + frac), places: frac.length };
}

/** Compare two decimals represented as { scaled, places } exactly via cross-multiplication. */
function compareDecimals(a, b) {
  const maxPlaces = Math.max(a.places, b.places);
  const lhs = a.scaled * 10n ** BigInt(maxPlaces - a.places);
  const rhs = b.scaled * 10n ** BigInt(maxPlaces - b.places);
  return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
}

test('PBT: effectiveRate satisfies exact rational truncation bounds, minimality of places, scale invariance, and monotonicity', () => {
  const seed = 0xd0a1e001;
  const rng = createPrng(seed);
  let exactAtBase = 0;
  let exactAtPlus1 = 0;
  let exactAtPlus2 = 0;
  let truncatedCount = 0;
  let zeroFiatCount = 0;
  let scaleChecked = 0;

  assert.equal(MAX_RATE_DECIMALS, MAX_FIAT_SCALE_FOR_RATE + 2, `seed=0x${seed.toString(16)} tag=rate-const`);

  // Include adversarial denominators (2, 5, 3, 7, 10, 40, 200, powers of 10, and full u256)
  for (let i = 0; i < 400; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=rate-${i}`;
    let amount;
    let fiat;
    let decimals;
    let fiatScale;

    if (i < 40) {
      // Craft inputs that hit exact at base, +1, +2, and inexact truncation deterministically
      decimals = rng.nextInt(0, 6);
      fiatScale = rng.nextInt(0, MAX_FIAT_SCALE_FOR_RATE);
      const denomPool = [1n, 2n, 3n, 4n, 5n, 7n, 8n, 10n, 20n, 25n, 40n, 100n, 200n, 300n];
      amount = rng.pick(denomPool) * 10n ** BigInt(decimals);
      fiat = BigInt(rng.nextInt(0, 1000)) * 10n ** BigInt(fiatScale);
    } else if (i < 50) {
      // Extreme u256 and 38-decimal boundaries
      decimals = rng.pick([0, 1, 18, 38]);
      fiatScale = rng.pick([0, 2, MAX_FIAT_SCALE_FOR_RATE]);
      amount = rng.pick([1n, 2n, 3n, U256_MAX - 1n, U256_MAX]);
      fiat = rng.pick([0n, 1n, MAX_FIAT_MINOR - 1n, MAX_FIAT_MINOR]);
    } else if (i < 220) {
      // Wide medium-range values guaranteeing multiplicative scaling stays well inside u256 & 10^40
      decimals = rng.nextInt(0, 38);
      fiatScale = rng.nextInt(0, MAX_FIAT_SCALE_FOR_RATE);
      amount = rng.bigUint(10n ** 24n - 1n) + 1n;
      fiat = rng.bigUint(10n ** 20n - 1n);
    } else {
      decimals = rng.nextInt(0, 38);
      fiatScale = rng.nextInt(0, MAX_FIAT_SCALE_FOR_RATE);
      amount = rng.bigUint(U256_MAX - 1n) + 1n;
      fiat = rng.bigUint(MAX_FIAT_MINOR);
    }

    const res = effectiveRate({
      amountBaseUnits: amount.toString(),
      decimals,
      fiatMinorUnits: fiat.toString(),
      fiatScale,
    });
    assert.equal(res.ok, true, `${tag}: valid input must succeed`);
    assertDeepFrozen(res, tag);

    const { perWholeUnit, exact, places } = res.value;
    const parsed = parseDecimal(perWholeUnit, tag);
    assert.equal(parsed.places, places, `${tag}: parsed fractional digits must equal places`);
    assert.ok(places >= fiatScale && places <= fiatScale + 2, `${tag}: places in [fiatScale, fiatScale + 2]`);

    // Exact rational truncation oracle:
    // true rate = (fiat * 10^decimals) / (amount * 10^fiatScale)
    const num = fiat * 10n ** BigInt(decimals);
    const den = amount * 10n ** BigInt(fiatScale);
    const shifted = num * 10n ** BigInt(places);
    assert.ok(parsed.scaled * den <= shifted, `${tag}: must never round up (overstate)`);
    assert.ok(shifted < (parsed.scaled + 1n) * den, `${tag}: must be floor (within 1 ulp)`);
    assert.equal(parsed.scaled * den === shifted, exact, `${tag}: exact flag must match zero remainder`);

    if (exact) {
      if (places === fiatScale) exactAtBase++;
      else if (places === fiatScale + 1) exactAtPlus1++;
      else if (places === fiatScale + 2) exactAtPlus2++;
      // Minimality: if places > fiatScale, smaller precision must NOT have been exact
      if (places > fiatScale) {
        assert.notEqual((num * 10n ** BigInt(places - 1)) % den, 0n, `${tag}: must choose smallest exact places`);
      }
    } else {
      truncatedCount++;
      assert.equal(places, fiatScale + 2, `${tag}: inexact rate must use fiatScale + 2 places`);
      assert.notEqual(shifted % den, 0n, `${tag}: inexact flag requires non-zero remainder`);
    }
    if (fiat === 0n) {
      zeroFiatCount++;
      assert.equal(exact, true, `${tag}: zero fiat is always exact`);
      assert.equal(places, fiatScale, `${tag}: zero fiat uses base fiatScale`);
      assert.equal(parsed.scaled, 0n, `${tag}: zero fiat yields 0`);
    }

    // Multiplicative scale invariance: (k * amount, k * fiat) gives identical EffectiveRate
    const k = BigInt(rng.nextInt(2, 97));
    if (amount <= U256_MAX / k && fiat <= MAX_FIAT_MINOR / k) {
      scaleChecked++;
      const scaledRes = effectiveRate({
        amountBaseUnits: (amount * k).toString(),
        decimals,
        fiatMinorUnits: (fiat * k).toString(),
        fiatScale,
      });
      assert.equal(scaledRes.ok, true, `${tag}: scaled call must succeed`);
      assert.deepEqual(scaledRes.value, res.value, `${tag}: (k*amount, k*fiat) must yield identical rate`);
    }

    // Monotonicity in fiat (increasing fiat never lowers reported rate) & anti-monotonicity in amount
    if (fiat < MAX_FIAT_MINOR) {
      const deltaFiat = BigInt(rng.nextInt(1, 10_000));
      const fiatHi = fiat + deltaFiat <= MAX_FIAT_MINOR ? fiat + deltaFiat : MAX_FIAT_MINOR;
      const hiRes = effectiveRate({
        amountBaseUnits: amount.toString(),
        decimals,
        fiatMinorUnits: fiatHi.toString(),
        fiatScale,
      });
      assert.equal(hiRes.ok, true, `${tag}: higher fiat must succeed`);
      assert.ok(
        compareDecimals(parseDecimal(res.value.perWholeUnit, tag), parseDecimal(hiRes.value.perWholeUnit, tag)) <= 0,
        `${tag}: rate must be non-decreasing in fiatMinorUnits`,
      );
    }
    if (amount < U256_MAX) {
      const deltaAmt = BigInt(rng.nextInt(1, 10_000));
      const amtHi = amount + deltaAmt <= U256_MAX ? amount + deltaAmt : U256_MAX;
      const loRes = effectiveRate({
        amountBaseUnits: amtHi.toString(),
        decimals,
        fiatMinorUnits: fiat.toString(),
        fiatScale,
      });
      assert.equal(loRes.ok, true, `${tag}: higher amount must succeed`);
      assert.ok(
        compareDecimals(parseDecimal(loRes.value.perWholeUnit, tag), parseDecimal(res.value.perWholeUnit, tag)) <= 0,
        `${tag}: rate must be non-increasing in amountBaseUnits`,
      );
    }
  }

  assert.ok(exactAtBase > 0, `seed=0x${seed.toString(16)} tag=rate-cov-exact-base`);
  assert.ok(exactAtPlus1 > 0, `seed=0x${seed.toString(16)} tag=rate-cov-exact-plus1`);
  assert.ok(exactAtPlus2 > 0, `seed=0x${seed.toString(16)} tag=rate-cov-exact-plus2`);
  assert.ok(truncatedCount > 0, `seed=0x${seed.toString(16)} tag=rate-cov-truncated`);
  assert.ok(zeroFiatCount > 0, `seed=0x${seed.toString(16)} tag=rate-cov-zero`);
  assert.ok(scaleChecked > 100, `seed=0x${seed.toString(16)} tag=rate-cov-scale`);

  // Exact refusal boundaries
  const validBase = { amountBaseUnits: '100', decimals: 6, fiatMinorUnits: '250', fiatScale: 2 };
  const badInputs = [
    ['zero-amount', { ...validBase, amountBaseUnits: '0' }],
    ['u256-overflow', { ...validBase, amountBaseUnits: (U256_MAX + 1n).toString() }],
    ['fiat-overflow', { ...validBase, fiatMinorUnits: (MAX_FIAT_MINOR + 1n).toString() }],
    ['lead-zero-amt', { ...validBase, amountBaseUnits: '0100' }],
    ['lead-zero-fiat', { ...validBase, fiatMinorUnits: '00' }],
    ['neg-amt', { ...validBase, amountBaseUnits: '-1' }],
    ['neg-fiat', { ...validBase, fiatMinorUnits: '-1' }],
    ['decimals-neg', { ...validBase, decimals: -1 }],
    ['decimals-39', { ...validBase, decimals: 39 }],
    ['decimals-float', { ...validBase, decimals: 1.5 }],
    ['scale-neg', { ...validBase, fiatScale: -1 }],
    ['scale-7', { ...validBase, fiatScale: MAX_FIAT_SCALE_FOR_RATE + 1 }],
    ['null-input', null],
    ['undef-input', undefined],
  ];
  for (const [label, bad] of badInputs) {
    const res = effectiveRate(bad);
    assert.deepEqual(res, { ok: false, code: 'INVALID_RATE_INPUT' }, `seed=0x${seed.toString(16)} tag=rate-bad-${label}`);
    assert.equal(Object.isFrozen(res), true, `seed=0x${seed.toString(16)} tag=rate-bad-frozen-${label}`);
  }
});

test('PBT: deriveTradeStatus & recommendedFundingDeadline preserve safety, freshness/pending vetoes, device-clock caution, and totality', () => {
  const seed = 0xd0a1e002;
  const rng = createPrng(seed);
  const statusHits = new Map(TRADE_STATUSES.map(s => [s, 0]));
  let buyerPayableHits = 0;
  let buyerTooLateToPayHits = 0;
  let sellerTooLateToFundHits = 0;
  let sellerWaitToFundHits = 0;
  let sellerFundEscrowHits = 0;
  let deviceClockCautioned = 0;
  let unknownChainTimeHits = 0;
  let deadlineNonNullHits = 0;
  let deadlineNullHits = 0;

  assert.equal(
    SELLER_FUNDING_CUTOFF_SECONDS,
    BUYER_PAYMENT_CUTOFF_SECONDS + BUYER_MIN_PAYMENT_WINDOW_SECONDS,
    `seed=0x${seed.toString(16)} tag=status-cutoff-const`,
  );

  // 1. Algebraic oracle for recommendedFundingDeadline across full u64 domain
  for (let i = 0; i < 200; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=deadline-${i}`;
    const accept = i < 10
      ? rng.pick([0n, BigInt(FUNDING_SUBMISSION_MARGIN_SECONDS) - 1n, BigInt(FUNDING_SUBMISSION_MARGIN_SECONDS), U64_MAX])
      : rng.bigUint(U64_MAX);
    const expiry = i < 10
      ? rng.pick([0n, BigInt(SELLER_FUNDING_CUTOFF_SECONDS) - 1n, BigInt(SELLER_FUNDING_CUTOFF_SECONDS), U64_MAX])
      : rng.bigUint(U64_MAX);

    const actual = recommendedFundingDeadline(accept.toString(), expiry.toString());
    const cutoff = BigInt(SELLER_FUNDING_CUTOFF_SECONDS);
    const margin = BigInt(FUNDING_SUBMISSION_MARGIN_SECONDS);
    if (accept < margin || expiry < cutoff) {
      deadlineNullHits++;
      assert.equal(actual, null, `${tag}: underflow must return null`);
    } else {
      deadlineNonNullHits++;
      const expected = (accept - margin < expiry - cutoff ? accept - margin : expiry - cutoff).toString();
      assert.equal(actual, expected, `${tag}: exact min(accept-margin, expiry-cutoff)`);
    }
  }
  assert.ok(deadlineNonNullHits > 0 && deadlineNullHits > 0, `seed=0x${seed.toString(16)} tag=deadline-coverage`);
  assert.equal(recommendedFundingDeadline(null, '5000'), null, `seed=0x${seed.toString(16)} tag=deadline-null-accept`);
  assert.equal(recommendedFundingDeadline('5000', null), null, `seed=0x${seed.toString(16)} tag=deadline-null-expiry`);
  assert.equal(recommendedFundingDeadline((U64_MAX + 1n).toString(), '5000'), null, `seed=0x${seed.toString(16)} tag=deadline-u64-overflow`);

  // 2. Comprehensive randomized state-space sweep for deriveTradeStatus
  for (let i = 0; i < 800; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=status-${i}`;
    const preFundingRegime = i % 10 === 0;
    const role = rng.pick(ROLES);
    const negotiation = preFundingRegime ? 'accepted' : rng.pick(NEGOTIATIONS);
    const peerAcceptance = preFundingRegime ? 'verified' : rng.pick(ACCEPTANCES);

    // Bias freshness toward 'fresh' (65%) so non-indeterminate states get deep coverage
    const chain = preFundingRegime
      ? { state: 'absent', finality: 'finalized', freshness: 'fresh' }
      : rng.nextInt(0, 9) === 0
      ? null
      : {
          state: rng.pick(CHAIN_STATES),
          finality: rng.nextInt(0, 3) === 0 ? 'provisional' : 'finalized',
          freshness: rng.nextInt(0, 9) < 7 ? 'fresh' : rng.pick(FRESHNESS.slice(1)),
        };

    // Bias pendingActions toward empty (80%) so settled/in-escrow/accepted paths get deep coverage
    const pendingCount = preFundingRegime ? 0 : (rng.nextInt(0, 4) === 0 ? rng.nextInt(1, 3) : 0);
    const pendingActions = Array.from({ length: pendingCount }, () => rng.pick(PENDING));

    // Generate valid deadlines (acceptBefore < expiry when both non-null) and interesting clock offsets
    const baseTime = BigInt(rng.nextInt(1_000_000, 10_000_000));
    const hasTerms = preFundingRegime || rng.nextInt(0, 9) > 0;
    const acceptBefore = hasTerms ? baseTime + BigInt(rng.pick([50, 120, 600, 3000, 10_000])) : null;
    const escrowDuration = BigInt(rng.pick([MIN_ESCROW_SECONDS - 1, MIN_ESCROW_SECONDS, SELLER_FUNDING_CUTOFF_SECONDS, 5000, MAX_ESCROW_SECONDS, MAX_ESCROW_SECONDS + 5000]));
    let expiry = hasTerms ? baseTime + escrowDuration : null;
    if (acceptBefore !== null && expiry !== null && acceptBefore >= expiry) {
      expiry = acceptBefore + BigInt(rng.pick([1, MIN_ESCROW_SECONDS, SELLER_FUNDING_CUTOFF_SECONDS + 100]));
    }

    const chainTimeOffset = preFundingRegime ? rng.pick([-500, 0, 50]) : rng.pick([null, -500, 0, 50, 500, 2000, 5000, 100_000]);
    let chainTime = chainTimeOffset === null ? null : baseTime + BigInt(chainTimeOffset);
    // Also probe exact boundary points relative to acceptBefore and expiry
    if (expiry !== null && !preFundingRegime && i % 5 === 0) {
      const boundaryOffsets = [
        -BigInt(MAX_ESCROW_SECONDS) - 1n,
        -BigInt(MAX_ESCROW_SECONDS),
        -BigInt(SELLER_FUNDING_CUTOFF_SECONDS) - 1n,
        -BigInt(SELLER_FUNDING_CUTOFF_SECONDS),
        -BigInt(BUYER_PAYMENT_CUTOFF_SECONDS) - 1n,
        -BigInt(BUYER_PAYMENT_CUTOFF_SECONDS),
        -BigInt(BUYER_PAYMENT_CUTOFF_SECONDS) + 1n,
        -1n,
        0n,
        1n,
      ];
      const probe = expiry + rng.pick(boundaryOffsets);
      if (probe >= 0n && probe <= U64_MAX) chainTime = probe;
    }

    const deviceDelta = rng.pick([null, -120n, 0n, 60n, 500n, 2000n]);
    const deviceTime = deviceDelta === null || chainTime === null
      ? (deviceDelta === null ? null : baseTime)
      : (chainTime + deviceDelta >= 0n ? chainTime + deviceDelta : 0n);

    const input = {
      role,
      negotiation,
      peerAcceptance,
      chain,
      pendingActions,
      chainTimeSeconds: chainTime === null ? null : chainTime.toString(),
      deviceTimeSeconds: deviceTime === null ? null : deviceTime.toString(),
      acceptBeforeSeconds: acceptBefore === null ? null : acceptBefore.toString(),
      escrowExpirySeconds: expiry === null ? null : expiry.toString(),
    };

    const out = deriveTradeStatus(input);
    assertDeepFrozen(out, tag);
    statusHits.set(out.status, (statusHits.get(out.status) ?? 0) + 1);

    // Invariant 1: Never authorizes; terminal matches TRADE_STATUS_MODEL
    assert.equal(out.authorizes, false, `${tag}: authorizes must always be false`);
    assert.equal(out.terminal, TRADE_STATUS_MODEL.statuses[out.status].terminal, `${tag}: terminal must match model`);
    if (role === 'seller') {
      assert.equal(out.paymentGuidance, 'not-applicable', `${tag}: seller paymentGuidance always not-applicable`);
    } else {
      assert.ok(out.paymentGuidance === 'do-not-pay' || out.paymentGuidance === 'follow-agreed-instructions', `${tag}: buyer paymentGuidance domain`);
    }

    // Invariant 2: G08 Freshness veto overrides EVERYTHING
    if (chain !== null && chain.freshness !== 'fresh') {
      assert.equal(out.status, 'indeterminate', `${tag}: stale/unhealthy chain must yield indeterminate`);
      assert.equal(out.reason, `chain-${chain.freshness}`, `${tag}: chain freshness reason`);
      assert.equal(out.evidence, 'none', `${tag}: unhealthy chain evidence must be none`);
      assert.equal(out.nextAction, 'refresh', `${tag}: unhealthy chain nextAction must be refresh`);
      assert.notEqual(out.paymentGuidance, 'follow-agreed-instructions', `${tag}: never advise pay on unhealthy chain`);
    }

    // Invariant 3: G12 Unresolved pending actions block settled/in-escrow labels
    if ((chain === null || chain.freshness === 'fresh') && pendingActions.length > 0) {
      assert.equal(out.status, 'awaiting-confirmation', `${tag}: pending actions must yield awaiting-confirmation`);
      assert.equal(out.nextAction, 'reconcile-pending', `${tag}: pending actions nextAction`);
      assert.notEqual(out.paymentGuidance, 'follow-agreed-instructions', `${tag}: never advise pay with pending tx`);
      if (out.releaseRequirements.length > 0) {
        const req = out.releaseRequirements.find(r => r.id === 'no-pending-transactions');
        assert.equal(req?.state, 'unmet', `${tag}: no-pending-transactions must be unmet`);
      }
    }

    // Invariant 4: Finalized settlement authority
    if (['completed', 'refunded', 'in-escrow', 'refund-available'].includes(out.status)) {
      assert.equal(chain?.freshness, 'fresh', `${tag}: settled/escrow status requires fresh chain`);
      assert.equal(chain?.finality, 'finalized', `${tag}: settled/escrow status requires finalized chain`);
      assert.equal(pendingActions.length, 0, `${tag}: settled/escrow status requires 0 pending`);
    }

    // Invariant 5: Unknown chain time never opens payment, expiry, or refund-available
    if (chainTime === null) {
      unknownChainTimeHits++;
      assert.notEqual(out.paymentGuidance, 'follow-agreed-instructions', `${tag}: unknown chainTime must never tell buyer to pay`);
      assert.notEqual(out.status, 'expired', `${tag}: unknown chainTime cannot declare expired`);
      assert.notEqual(out.status, 'refund-available', `${tag}: unknown chainTime cannot declare refund-available`);
      const beforeReq = out.releaseRequirements.find(r => r.id === 'before-refund-deadline');
      assert.notEqual(beforeReq?.state, 'met', `${tag}: unknown chainTime cannot mark before-refund-deadline met`);
    }

    // Invariant 6: Buyer payment cutoff exactness under finalized funded escrow
    if (
      chain?.freshness === 'fresh' &&
      chain.finality === 'finalized' &&
      chain.state === 'funded' &&
      pendingActions.length === 0 &&
      role === 'buyer' &&
      chainTime !== null &&
      expiry !== null
    ) {
      const adviceTime = deviceTime !== null && deviceTime > chainTime ? deviceTime : chainTime;
      const shouldPay = chainTime < expiry && expiry - adviceTime >= BigInt(BUYER_PAYMENT_CUTOFF_SECONDS);
      assert.equal(
        out.paymentGuidance === 'follow-agreed-instructions',
        shouldPay,
        `${tag}: buyer paymentGuidance must match exact BUYER_PAYMENT_CUTOFF_SECONDS rule`,
      );
      if (shouldPay) buyerPayableHits++;
      else if (chainTime < expiry) buyerTooLateToPayHits++;
    }

    // Invariant 7: Release requirements structure & manual bank receipt
    if (out.terminal || out.status === 'refund-available') {
      assert.equal(out.releaseRequirements.length, 0, `${tag}: terminal/refund-available must have empty releaseRequirements`);
    } else if (out.releaseRequirements.length > 0) {
      const manualReq = out.releaseRequirements.find(r => r.id === 'seller-confirmed-bank-receipt');
      assert.equal(manualReq?.state, 'manual', `${tag}: bank receipt check must always be manual`);
    }

    // Track action coverage
    if (out.nextAction === 'too-late-to-fund') sellerTooLateToFundHits++;
    if (out.nextAction === 'wait-to-fund') sellerWaitToFundHits++;
    if (out.nextAction === 'fund-escrow') sellerFundEscrowHits++;

    // Invariant 8: Device clock caution-only monotonicity (raising deviceTime NEVER changes status/evidence and NEVER loosens caution)
    if (chainTime !== null) {
      const laterDevice = (deviceTime !== null && deviceTime > chainTime ? deviceTime : chainTime) + BigInt(rng.pick([1, 600, 3600]));
      if (laterDevice <= U64_MAX) {
        const cautious = deriveTradeStatus({ ...input, deviceTimeSeconds: laterDevice.toString() });
        assert.equal(cautious.status, out.status, `${tag}: advancing deviceTime must never change status`);
        assert.equal(cautious.evidence, out.evidence, `${tag}: advancing deviceTime must never change evidence`);
        if (out.paymentGuidance === 'do-not-pay') {
          assert.equal(cautious.paymentGuidance, 'do-not-pay', `${tag}: advancing deviceTime must never upgrade do-not-pay`);
        }
        if (out.nextAction === 'too-late-to-fund') {
          assert.equal(cautious.nextAction, 'too-late-to-fund', `${tag}: advancing deviceTime must never undo too-late-to-fund`);
        }
        if (out.paymentGuidance === 'follow-agreed-instructions' && cautious.paymentGuidance === 'do-not-pay') {
          deviceClockCautioned++;
        }
        if (out.nextAction === 'fund-escrow' && cautious.nextAction === 'too-late-to-fund') {
          deviceClockCautioned++;
        }
      }
    }

    // Invariant 9: Consistency between recommendedFundingDeadline and too-late-to-fund on accepted fresh-absent trade
    if (
      chain?.freshness === 'fresh' &&
      chain.state === 'absent' &&
      pendingActions.length === 0 &&
      peerAcceptance === 'verified' &&
      negotiation !== 'rejected' &&
      negotiation !== 'cancelled' &&
      chainTime !== null &&
      acceptBefore !== null &&
      expiry !== null &&
      chainTime < acceptBefore &&
      expiry - chainTime >= BigInt(MIN_ESCROW_SECONDS)
    ) {
      const rec = recommendedFundingDeadline(acceptBefore.toString(), expiry.toString());
      const adviceTime = deviceTime !== null && deviceTime > chainTime ? deviceTime : chainTime;
      const shouldBeTooLate = rec === null || adviceTime >= BigInt(rec);
      assert.equal(
        out.nextAction === 'too-late-to-fund',
        shouldBeTooLate,
        `${tag}: too-late-to-fund must agree with recommendedFundingDeadline=${rec}`,
      );
    }
  }

  // Non-vacuity: EVERY single one of the 10 TRADE_STATUSES & critical branches must have been hit!
  for (const status of TRADE_STATUSES) {
    assert.ok((statusHits.get(status) ?? 0) > 0, `seed=0x${seed.toString(16)} tag=status-hit-${status}: must exercise ${status}`);
  }
  assert.ok(buyerPayableHits > 0, `seed=0x${seed.toString(16)} tag=cov-buyer-payable`);
  assert.ok(buyerTooLateToPayHits > 0, `seed=0x${seed.toString(16)} tag=cov-buyer-too-late`);
  assert.ok(sellerTooLateToFundHits > 0, `seed=0x${seed.toString(16)} tag=cov-too-late-to-fund`);
  assert.ok(sellerWaitToFundHits > 0, `seed=0x${seed.toString(16)} tag=cov-wait-to-fund`);
  assert.ok(sellerFundEscrowHits > 0, `seed=0x${seed.toString(16)} tag=cov-fund-escrow`);
  assert.ok(deviceClockCautioned > 0, `seed=0x${seed.toString(16)} tag=cov-device-clock-cautioned`);
  assert.ok(unknownChainTimeHits > 0, `seed=0x${seed.toString(16)} tag=cov-unknown-chain-time`);

  // 3. Totality & hostile reflection: never throws, 0 getter hits, yields indeterminate/invalid-input
  let getterHits = 0;
  const validSample = {
    role: 'buyer',
    negotiation: 'accepted',
    peerAcceptance: 'verified',
    chain: { state: 'absent', finality: 'finalized', freshness: 'fresh' },
    pendingActions: [],
    chainTimeSeconds: '1000',
    deviceTimeSeconds: '1000',
    acceptBeforeSeconds: '2000',
    escrowExpirySeconds: '6000',
  };
  const hostileCases = [
    ['null', null],
    ['primitive', 42],
    ['array', []],
    ['accept-ge-expiry', { ...validSample, acceptBeforeSeconds: '6000', escrowExpirySeconds: '6000' }],
    ['pending-65', { ...validSample, pendingActions: Array.from({ length: 65 }, () => 'fund') }],
    ['custom-proto', Object.assign(Object.create({ extra: 1 }), validSample)],
    ['sparse-pending', { ...validSample, pendingActions: new Array(2) }],
    ['decorated-pending', { ...validSample, pendingActions: Object.assign(['fund'], { extra: 'x' }) }],
    ['getter-top', Object.defineProperty({ ...validSample }, 'role', { enumerable: true, get() { getterHits++; return 'buyer'; } })],
    ['getter-chain', { ...validSample, chain: Object.defineProperty({ ...validSample.chain }, 'state', { enumerable: true, get() { getterHits++; return 'absent'; } }) }],
    ['non-enum', Object.defineProperty({ ...validSample }, 'role', { enumerable: false, value: 'buyer' })],
    ['proxy-accessor-desc', new Proxy(validSample, {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === 'role') return { enumerable: true, configurable: true, get() { getterHits++; return 'buyer'; } };
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    })],
    ['proxy-nonplain-proto', new Proxy(validSample, {
      getPrototypeOf() { return Map.prototype; },
      get() { getterHits++; return 'buyer'; },
    })],
  ];
  for (const [label, hostile] of hostileCases) {
    const res = deriveTradeStatus(hostile);
    assert.equal(res.status, 'indeterminate', `seed=0x${seed.toString(16)} tag=hostile-${label}: status`);
    assert.equal(res.reason, 'invalid-input', `seed=0x${seed.toString(16)} tag=hostile-${label}: reason`);
    assert.equal(res.authorizes, false, `seed=0x${seed.toString(16)} tag=hostile-${label}: authorizes`);
    assertDeepFrozen(res, `seed=0x${seed.toString(16)} tag=hostile-${label}`);
  }
  assert.equal(getterHits, 0, `seed=0x${seed.toString(16)} tag=hostile-getter-hits`);
});
