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

test('PBT: effectiveRate satisfies exact rational truncation bounds, half-ULP ties, decimal-shift & scale invariance, and monotonicity', () => {
  const seed = 0xd0a1e001;
  const rng = createPrng(seed);
  let exactAtBase = 0;
  let exactAtPlus1 = 0;
  let exactAtPlus2 = 0;
  let truncatedCount = 0;
  let exactHalfTie = 0;
  let wouldRoundUpStrict = 0;
  let zeroFiatCount = 0;
  let scaleChecked = 0;
  let decimalShiftChecked = 0;
  let fiatShiftChecked = 0;
  let hitU256Max = 0;
  let hitMaxFiat = 0;
  let hitDec38 = 0;
  let hitMaxScale = 0;

  assert.equal(MAX_RATE_DECIMALS, MAX_FIAT_SCALE_FOR_RATE + 2, `seed=0x${seed.toString(16)} tag=rate-const`);

  for (let i = 0; i < 440; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=rate-${i}`;
    let amount;
    let fiat;
    let decimals;
    let fiatScale;

    if (i < 24) {
      // Explicit half-ULP ties (exact 0.5 ulp at fiatScale + 2) & strict > 0.5 ulp truncation witnesses
      decimals = rng.nextInt(0, 6);
      fiatScale = rng.nextInt(0, MAX_FIAT_SCALE_FOR_RATE);
      if (i % 2 === 0) {
        // rate = (2k+1) / (2 * 10^(fiatScale+2)) => exact half-ULP tie at places = fiatScale + 2!
        amount = 200n * 10n ** BigInt(decimals + 1);
        fiat = BigInt(2 * rng.nextInt(0, 50) + 1) * 10n;
      } else {
        // rate = 2 / 3 * 10^(-fiatScale) => 0.6666... strict > half-ULP remainder
        amount = 3n * 10n ** BigInt(decimals);
        fiat = BigInt(3 * rng.nextInt(0, 100) + 2);
      }
    } else if (i < 64) {
      // Craft inputs that hit exact at base, +1, +2, and inexact truncation deterministically
      decimals = rng.nextInt(0, 6);
      fiatScale = rng.nextInt(0, MAX_FIAT_SCALE_FOR_RATE);
      const denomPool = [1n, 2n, 3n, 4n, 5n, 7n, 8n, 10n, 20n, 25n, 40n, 100n, 200n, 300n];
      amount = rng.pick(denomPool) * 10n ** BigInt(decimals);
      fiat = BigInt(rng.nextInt(0, 1000)) * 10n ** BigInt(fiatScale);
    } else if (i < 84) {
      // Extreme u256 and 38-decimal boundaries
      decimals = rng.pick([0, 1, 18, 38]);
      fiatScale = rng.pick([0, 2, MAX_FIAT_SCALE_FOR_RATE]);
      amount = rng.pick([1n, 2n, 3n, U256_MAX - 1n, U256_MAX]);
      fiat = rng.pick([0n, 1n, MAX_FIAT_MINOR - 1n, MAX_FIAT_MINOR]);
    } else if (i < 260) {
      // Wide medium-range values guaranteeing multiplicative scaling & decimal shifts stay well inside bounds
      decimals = rng.nextInt(0, 37);
      fiatScale = rng.nextInt(0, MAX_FIAT_SCALE_FOR_RATE);
      amount = rng.bigUint(10n ** 24n - 1n) + 1n;
      fiat = rng.bigUint(10n ** 20n - 1n);
    } else {
      decimals = rng.nextInt(0, 38);
      fiatScale = rng.nextInt(0, MAX_FIAT_SCALE_FOR_RATE);
      amount = rng.bigUint(U256_MAX - 1n) + 1n;
      fiat = rng.bigUint(MAX_FIAT_MINOR);
    }

    if (amount === U256_MAX) hitU256Max++;
    if (fiat === MAX_FIAT_MINOR) hitMaxFiat++;
    if (decimals === 38) hitDec38++;
    if (fiatScale === MAX_FIAT_SCALE_FOR_RATE) hitMaxScale++;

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
    const num = fiat * 10n ** BigInt(decimals);
    const den = amount * 10n ** BigInt(fiatScale);
    const shifted = num * 10n ** BigInt(places);
    const rem = shifted % den;
    assert.ok(parsed.scaled * den <= shifted, `${tag}: must never round up (overstate)`);
    assert.ok(shifted < (parsed.scaled + 1n) * den, `${tag}: must be floor (within 1 ulp)`);
    assert.equal(rem === 0n, exact, `${tag}: exact flag must match zero remainder`);

    if (exact) {
      if (places === fiatScale) exactAtBase++;
      else if (places === fiatScale + 1) exactAtPlus1++;
      else if (places === fiatScale + 2) exactAtPlus2++;
      if (places > fiatScale) {
        assert.notEqual((num * 10n ** BigInt(places - 1)) % den, 0n, `${tag}: must choose smallest exact places`);
      }
    } else {
      truncatedCount++;
      assert.equal(places, fiatScale + 2, `${tag}: inexact rate must use fiatScale + 2 places`);
      assert.notEqual(rem, 0n, `${tag}: inexact flag requires non-zero remainder`);
      if (2n * rem === den) exactHalfTie++;
      if (2n * rem > den) wouldRoundUpStrict++;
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

    // Metamorphic decimal-shift invariance: (amount * 10, decimals + 1) gives identical EffectiveRate
    if (decimals < 38 && amount <= U256_MAX / 10n) {
      decimalShiftChecked++;
      const decShiftRes = effectiveRate({
        amountBaseUnits: (amount * 10n).toString(),
        decimals: decimals + 1,
        fiatMinorUnits: fiat.toString(),
        fiatScale,
      });
      assert.equal(decShiftRes.ok, true, `${tag}: decimal shift must succeed`);
      assert.deepEqual(decShiftRes.value, res.value, `${tag}: (amount*10, decimals+1) must yield identical rate`);
    }

    // Metamorphic fiat-scale shift: (fiat * 10, fiatScale + 1) preserves exact values and refines truncated floor monotonically
    if (fiatScale < MAX_FIAT_SCALE_FOR_RATE && fiat <= MAX_FIAT_MINOR / 10n) {
      fiatShiftChecked++;
      const fiatShiftRes = effectiveRate({
        amountBaseUnits: amount.toString(),
        decimals,
        fiatMinorUnits: (fiat * 10n).toString(),
        fiatScale: fiatScale + 1,
      });
      assert.equal(fiatShiftRes.ok, true, `${tag}: fiatScale shift must succeed`);
      const shiftedParsed = parseDecimal(fiatShiftRes.value.perWholeUnit, `${tag}:fiat-shift`);
      if (exact) {
        assert.equal(fiatShiftRes.value.exact, true, `${tag}: exact rate stays exact under fiatScale + 1`);
        assert.equal(compareDecimals(parsed, shiftedParsed), 0, `${tag}: exact value preserved under fiatScale + 1`);
      } else {
        assert.ok(compareDecimals(parsed, shiftedParsed) <= 0, `${tag}: higher precision floor >= lower precision floor`);
        assert.ok(
          compareDecimals(shiftedParsed, { scaled: parsed.scaled + 1n, places }) < 0,
          `${tag}: refined floor stays strictly below prev + 1 ulp`,
        );
      }
    }

    // Monotonicity in fiat & anti-monotonicity in amount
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
        compareDecimals(parsed, parseDecimal(hiRes.value.perWholeUnit, tag)) <= 0,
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
        compareDecimals(parseDecimal(loRes.value.perWholeUnit, tag), parsed) <= 0,
        `${tag}: rate must be non-increasing in amountBaseUnits`,
      );
    }
  }

  assert.ok(exactAtBase > 0, `seed=0x${seed.toString(16)} tag=rate-cov-exact-base`);
  assert.ok(exactAtPlus1 > 0, `seed=0x${seed.toString(16)} tag=rate-cov-exact-plus1`);
  assert.ok(exactAtPlus2 > 0, `seed=0x${seed.toString(16)} tag=rate-cov-exact-plus2`);
  assert.ok(truncatedCount > 0, `seed=0x${seed.toString(16)} tag=rate-cov-truncated`);
  assert.ok(exactHalfTie > 0, `seed=0x${seed.toString(16)} tag=rate-cov-half-ulp-tie`);
  assert.ok(wouldRoundUpStrict > 0, `seed=0x${seed.toString(16)} tag=rate-cov-strict-round-up`);
  assert.ok(zeroFiatCount > 0, `seed=0x${seed.toString(16)} tag=rate-cov-zero`);
  assert.ok(scaleChecked > 150, `seed=0x${seed.toString(16)} tag=rate-cov-scale`);
  assert.ok(decimalShiftChecked > 150, `seed=0x${seed.toString(16)} tag=rate-cov-decimal-shift`);
  assert.ok(fiatShiftChecked > 150, `seed=0x${seed.toString(16)} tag=rate-cov-fiat-shift`);
  assert.ok(hitU256Max > 0 && hitMaxFiat > 0 && hitDec38 > 0 && hitMaxScale > 0, `seed=0x${seed.toString(16)} tag=rate-cov-extreme-predicates`);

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

test('PBT: deriveTradeStatus & recommendedFundingDeadline preserve branch semantics, role symmetry, caution-only clock, and totality', () => {
  const seed = 0xd0a1e002;
  const rng = createPrng(seed);
  const statusHits = new Map(TRADE_STATUSES.map(s => [s, 0]));
  const nonFreshHits = new Map(FRESHNESS.slice(1).map(f => [f, 0]));
  let buyerPayableHits = 0;
  let buyerTooLateToPayHits = 0;
  let sellerTooLateToFundHits = 0;
  let sellerWaitToFundHits = 0;
  let sellerFundEscrowHits = 0;
  let devicePayCautionHits = 0;
  let deviceFundCautionHits = 0;
  let unknownChainTimeHits = 0;
  let provisionalHits = 0;
  let acceptanceInvalidHits = 0;
  let conflictingRecordsHits = 0;
  let cancelledHits = 0;
  let expiredHits = 0;
  let completedHits = 0;
  let refundedHits = 0;
  let refundAvailableHits = 0;
  let pendingStepHits = 0;
  let inv9TrueHits = 0;
  let inv9FalseHits = 0;
  let laggingClockChecked = 0;
  let deadlineNonNullHits = 0;
  let deadlineNullHits = 0;
  let deadlineTranslatedHits = 0;
  let deadlineSemanticByAcceptHits = 0;
  let deadlineSemanticByExpiryHits = 0;

  const cutoff = BigInt(SELLER_FUNDING_CUTOFF_SECONDS);
  const margin = BigInt(FUNDING_SUBMISSION_MARGIN_SECONDS);
  assert.equal(
    SELLER_FUNDING_CUTOFF_SECONDS,
    BUYER_PAYMENT_CUTOFF_SECONDS + BUYER_MIN_PAYMENT_WINDOW_SECONDS,
    `seed=0x${seed.toString(16)} tag=status-cutoff-const`,
  );

  // 1. Algebraic & semantic laws for recommendedFundingDeadline (no reimplementation copy!)
  for (let i = 0; i < 200; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=deadline-${i}`;
    let accept;
    let expiry;
    if (i < 12) {
      accept = rng.pick([0n, margin - 1n, margin, margin + 500n, U64_MAX]);
      expiry = rng.pick([0n, cutoff - 1n, cutoff, cutoff + 500n, U64_MAX]);
    } else if (i < 36) {
      // Paired-window regime explicitly covering BOTH strict accept-governed and strict expiry-governed bounds
      const base = BigInt(rng.nextInt(10_000, 10_000_000));
      if (i % 2 === 0) {
        // accept - margin < expiry - cutoff (strictly accept-governed)
        accept = base + margin + BigInt(rng.nextInt(200, 2000));
        expiry = accept + BigInt(rng.nextInt(SELLER_FUNDING_CUTOFF_SECONDS + 500, 20_000));
      } else {
        // expiry - cutoff < accept - margin (strictly expiry-governed)
        expiry = base + cutoff + BigInt(rng.nextInt(500, 10_000));
        accept = expiry - BigInt(rng.nextInt(100, SELLER_FUNDING_CUTOFF_SECONDS - FUNDING_SUBMISSION_MARGIN_SECONDS - 100));
      }
    } else {
      accept = rng.bigUint(U64_MAX);
      expiry = rng.bigUint(U64_MAX);
    }

    const actual = recommendedFundingDeadline(accept.toString(), expiry.toString());
    if (accept < margin || expiry < cutoff) {
      deadlineNullHits++;
      assert.equal(actual, null, `${tag}: underflow must return null`);
    } else {
      deadlineNonNullHits++;
      assert.ok(typeof actual === 'string' && /^(?:0|[1-9][0-9]*)$/.test(actual), `${tag}: canonical decimal string`);
      const rec = BigInt(actual);
      assert.ok(rec + margin <= accept, `${tag}: respects submission margin`);
      assert.ok(rec + cutoff <= expiry, `${tag}: respects seller funding cutoff`);
      assert.ok(rec + margin === accept || rec + cutoff === expiry, `${tag}: must be tight max satisfying both bounds`);

      const delta = BigInt(rng.nextInt(1, 50_000));
      if (accept <= U64_MAX - delta && expiry <= U64_MAX - delta) {
        deadlineTranslatedHits++;
        assert.equal(
          recommendedFundingDeadline((accept + delta).toString(), (expiry + delta).toString()),
          (rec + delta).toString(),
          `${tag}: translation equivariance`,
        );
      }

      if (accept < U64_MAX) {
        const raisedAccept = recommendedFundingDeadline((accept + 1n).toString(), expiry.toString());
        assert.ok(BigInt(raisedAccept) >= rec, `${tag}: monotonic in acceptBefore`);
      }
      if (expiry < U64_MAX) {
        const raisedExpiry = recommendedFundingDeadline(accept.toString(), (expiry + 1n).toString());
        assert.ok(BigInt(raisedExpiry) >= rec, `${tag}: monotonic in escrowExpiry`);
      }

      // Semantic boundary witness against deriveTradeStatus at rec - 1 vs rec
      if (
        rec > 0n &&
        accept < expiry &&
        rec < accept &&
        expiry - rec >= BigInt(MIN_ESCROW_SECONDS) &&
        expiry - (rec - 1n) <= BigInt(MAX_ESCROW_SECONDS)
      ) {
        const base = {
          role: 'seller',
          negotiation: 'accepted',
          peerAcceptance: 'verified',
          chain: { state: 'absent', finality: 'finalized', freshness: 'fresh' },
          pendingActions: [],
          deviceTimeSeconds: null,
          acceptBeforeSeconds: accept.toString(),
          escrowExpirySeconds: expiry.toString(),
        };
        const justBefore = deriveTradeStatus({ ...base, chainTimeSeconds: (rec - 1n).toString() });
        const exactAt = deriveTradeStatus({ ...base, chainTimeSeconds: rec.toString() });
        assert.equal(justBefore.nextAction, 'fund-escrow', `${tag}: rec - 1 must still recommend fund-escrow`);
        assert.equal(exactAt.nextAction, 'too-late-to-fund', `${tag}: exact rec must transition to too-late-to-fund`);
        if (accept - margin < expiry - cutoff) deadlineSemanticByAcceptHits++;
        else if (expiry - cutoff < accept - margin) deadlineSemanticByExpiryHits++;
      }
    }
  }
  assert.ok(deadlineNonNullHits > 0 && deadlineNullHits > 0 && deadlineTranslatedHits > 50, `seed=0x${seed.toString(16)} tag=deadline-coverage`);
  assert.ok(
    deadlineSemanticByAcceptHits >= 3 && deadlineSemanticByExpiryHits >= 3,
    `seed=0x${seed.toString(16)} tag=deadline-semantic-both-sides`,
  );

  // Invalid format refusals on recommendedFundingDeadline
  for (const [label, a, e] of [
    ['null-accept', null, '5000'],
    ['null-expiry', '5000', null],
    ['u64-overflow', (U64_MAX + 1n).toString(), '5000'],
    ['leading-zero', '05000', '10000'],
    ['negative', '-1', '10000'],
    ['empty', '', '10000'],
    ['float', '5000.5', '10000'],
    ['number', 5000, '10000'],
    ['undefined', undefined, '10000'],
    ['object', {}, '10000'],
  ]) {
    assert.equal(recommendedFundingDeadline(a, e), null, `seed=0x${seed.toString(16)} tag=deadline-bad-${label}`);
  }

  // 2. Comprehensive randomized state-space sweep for deriveTradeStatus
  for (let i = 0; i < 900; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=status-${i}`;
    const preFundingRegime = i % 10 === 0;
    const fundedBuyerRegime = i % 10 === 1;
    const role = fundedBuyerRegime ? 'buyer' : rng.pick(ROLES);
    const negotiation = preFundingRegime ? 'accepted' : rng.pick(NEGOTIATIONS);
    const peerAcceptance = preFundingRegime ? 'verified' : rng.pick(ACCEPTANCES);

    const chain = preFundingRegime
      ? { state: 'absent', finality: 'finalized', freshness: 'fresh' }
      : fundedBuyerRegime
      ? { state: 'funded', finality: 'finalized', freshness: 'fresh' }
      : rng.nextInt(0, 9) === 0
      ? null
      : {
          state: rng.pick(CHAIN_STATES),
          finality: rng.nextInt(0, 3) === 0 ? 'provisional' : 'finalized',
          freshness: rng.nextInt(0, 9) < 7 ? 'fresh' : rng.pick(FRESHNESS.slice(1)),
        };

    const pendingCount = (preFundingRegime || fundedBuyerRegime) ? 0 : (rng.nextInt(0, 4) === 0 ? rng.nextInt(1, 3) : 0);
    const pendingActions = Array.from({ length: pendingCount }, () => rng.pick(PENDING));

    const baseTime = BigInt(rng.nextInt(1_000_000, 10_000_000));
    const hasTerms = preFundingRegime || fundedBuyerRegime || rng.nextInt(0, 9) > 0;
    const acceptBefore = hasTerms ? baseTime + BigInt(rng.pick([50, 120, 600, 3000, 10_000])) : null;
    const escrowDuration = BigInt(rng.pick([MIN_ESCROW_SECONDS - 1, MIN_ESCROW_SECONDS, SELLER_FUNDING_CUTOFF_SECONDS, 5000, MAX_ESCROW_SECONDS, MAX_ESCROW_SECONDS + 5000]));
    let expiry = hasTerms ? baseTime + escrowDuration : null;
    if (acceptBefore !== null && expiry !== null && acceptBefore >= expiry) {
      expiry = acceptBefore + BigInt(rng.pick([1, MIN_ESCROW_SECONDS, SELLER_FUNDING_CUTOFF_SECONDS + 100]));
    }

    const chainTimeOffset = (preFundingRegime || fundedBuyerRegime) ? rng.pick([-500, 0, 50]) : rng.pick([null, -500, 0, 50, 500, 2000, 5000, 100_000]);
    let chainTime = chainTimeOffset === null ? null : baseTime + BigInt(chainTimeOffset);
    if (expiry !== null && !preFundingRegime && !fundedBuyerRegime && i % 5 === 0) {
      const boundaryOffsets = [
        -BigInt(MAX_ESCROW_SECONDS) - 1n,
        -BigInt(MAX_ESCROW_SECONDS),
        -cutoff - 1n,
        -cutoff,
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

    // Universal invariants
    assert.equal(out.authorizes, false, `${tag}: authorizes must always be false`);
    assert.equal(out.terminal, TRADE_STATUS_MODEL.statuses[out.status].terminal, `${tag}: terminal must match model`);
    if (role === 'seller') {
      assert.equal(out.paymentGuidance, 'not-applicable', `${tag}: seller paymentGuidance always not-applicable`);
    } else {
      assert.ok(out.paymentGuidance === 'do-not-pay' || out.paymentGuidance === 'follow-agreed-instructions', `${tag}: buyer paymentGuidance domain`);
    }
    if (out.terminal || out.status === 'refund-available') {
      assert.equal(out.releaseRequirements.length, 0, `${tag}: terminal/refund-available must have empty releaseRequirements`);
    } else if (out.releaseRequirements.length > 0) {
      const manualReq = out.releaseRequirements.find(r => r.id === 'seller-confirmed-bank-receipt');
      assert.equal(manualReq?.state, 'manual', `${tag}: bank receipt check must always be manual`);
    }

    // Metamorphic role symmetry: flipping seller <-> buyer must preserve status, reason, evidence, terminal, releaseRequirements
    const flipped = deriveTradeStatus({ ...input, role: role === 'seller' ? 'buyer' : 'seller' });
    assert.equal(flipped.status, out.status, `${tag}: role symmetry status`);
    assert.equal(flipped.reason, out.reason, `${tag}: role symmetry reason`);
    assert.equal(flipped.evidence, out.evidence, `${tag}: role symmetry evidence`);
    assert.equal(flipped.terminal, out.terminal, `${tag}: role symmetry terminal`);
    assert.deepEqual(flipped.releaseRequirements, out.releaseRequirements, `${tag}: role symmetry releaseRequirements`);

    // Lagging device clock invariance: deviceTime < chainTime must match deviceTime === null
    if (chainTime !== null && chainTime > 0n) {
      laggingClockChecked++;
      const lagView = deriveTradeStatus({ ...input, deviceTimeSeconds: (chainTime - 1n).toString() });
      const nullDevView = deriveTradeStatus({ ...input, deviceTimeSeconds: null });
      assert.deepEqual(lagView, nullDevView, `${tag}: lagging deviceTime must equal null deviceTime`);
    }

    // Unknown chain time safety
    if (chainTime === null) {
      unknownChainTimeHits++;
      assert.notEqual(out.paymentGuidance, 'follow-agreed-instructions', `${tag}: unknown chainTime must never tell buyer to pay`);
      assert.notEqual(out.status, 'expired', `${tag}: unknown chainTime cannot declare expired`);
      assert.notEqual(out.status, 'refund-available', `${tag}: unknown chainTime cannot declare refund-available`);
      const beforeReq = out.releaseRequirements.find(r => r.id === 'before-refund-deadline');
      assert.notEqual(beforeReq?.state, 'met', `${tag}: unknown chainTime cannot mark before-refund-deadline met`);
    }

    // Branch-complete transition semantics (precedence 1 -> 5)
    const adviceTime = chainTime === null ? null : (deviceTime !== null && deviceTime > chainTime ? deviceTime : chainTime);
    if (chain !== null && chain.freshness !== 'fresh') {
      nonFreshHits.set(chain.freshness, (nonFreshHits.get(chain.freshness) ?? 0) + 1);
      assert.equal(out.status, 'indeterminate', `${tag}: unhealthy chain -> indeterminate`);
      assert.equal(out.reason, `chain-${chain.freshness}`, `${tag}: unhealthy chain reason`);
      assert.equal(out.evidence, 'none', `${tag}: unhealthy chain evidence`);
      assert.equal(out.nextAction, 'refresh', `${tag}: unhealthy chain nextAction`);
      assert.notEqual(out.paymentGuidance, 'follow-agreed-instructions', `${tag}: never advise pay on unhealthy chain`);
    } else if (pendingActions.length > 0) {
      pendingStepHits++;
      assert.equal(out.status, 'awaiting-confirmation', `${tag}: pending -> awaiting-confirmation`);
      assert.equal(out.nextAction, 'reconcile-pending', `${tag}: pending nextAction`);
      assert.notEqual(out.paymentGuidance, 'follow-agreed-instructions', `${tag}: never advise pay with pending tx`);
      const kinds = new Set(pendingActions);
      const expectedProg = [...kinds].every(k => k === 'approve' || k === 'fund')
        ? { current: 'fund', path: 'release' }
        : kinds.size === 1 && kinds.has('release')
        ? { current: 'release', path: 'release' }
        : kinds.size === 1 && kinds.has('refund')
        ? { current: 'release', path: 'refund' }
        : null;
      assert.deepEqual(out.progress, expectedProg, `${tag}: pending progress mapping`);
      if (out.releaseRequirements.length > 0) {
        const req = out.releaseRequirements.find(r => r.id === 'no-pending-transactions');
        assert.equal(req?.state, 'unmet', `${tag}: no-pending-transactions must be unmet`);
      }
    } else if (chain !== null && chain.state !== 'absent' && chain.finality !== 'finalized') {
      provisionalHits++;
      assert.equal(out.status, 'awaiting-confirmation', `${tag}: provisional chain -> awaiting-confirmation`);
      assert.equal(out.evidence, 'chain-provisional', `${tag}: provisional chain evidence`);
      assert.equal(out.nextAction, 'wait-for-confirmation', `${tag}: provisional nextAction`);
      const expectedProg = chain.state === 'funded'
        ? { current: 'fund', path: 'release' }
        : { current: 'release', path: chain.state === 'refunded' ? 'refund' : 'release' };
      assert.deepEqual(out.progress, expectedProg, `${tag}: provisional progress`);
    } else if (chain?.state === 'released') {
      completedHits++;
      assert.equal(out.status, 'completed', `${tag}: finalized released -> completed`);
      assert.equal(out.evidence, 'chain-finalized', `${tag}: completed evidence`);
      assert.equal(out.nextAction, role === 'buyer' ? 'check-wallet-keep-receipt' : 'keep-receipt', `${tag}: completed nextAction`);
      assert.deepEqual(out.progress, { current: 'done', path: 'release' }, `${tag}: completed progress`);
    } else if (chain?.state === 'refunded') {
      refundedHits++;
      assert.equal(out.status, 'refunded', `${tag}: finalized refunded -> refunded`);
      assert.equal(out.evidence, 'chain-finalized', `${tag}: refunded evidence`);
      assert.equal(out.nextAction, role === 'buyer' ? 'if-paid-contact-seller' : 'check-refund-return-payment', `${tag}: refunded nextAction`);
      assert.deepEqual(out.progress, { current: 'done', path: 'refund' }, `${tag}: refunded progress`);
    } else if (chain?.state === 'funded') {
      assert.equal(out.evidence, 'chain-finalized', `${tag}: funded evidence`);
      if (chainTime === null || expiry === null) {
        assert.equal(out.status, 'in-escrow', `${tag}: funded unknown time -> in-escrow`);
        assert.equal(out.nextAction, 'refresh', `${tag}: funded unknown time -> refresh`);
        assert.deepEqual(out.progress, { current: 'pay', path: 'release' }, `${tag}: funded unknown time progress`);
      } else if (chainTime >= expiry) {
        refundAvailableHits++;
        assert.equal(out.status, 'refund-available', `${tag}: funded at/after expiry -> refund-available`);
        assert.equal(out.nextAction, role === 'seller' ? 'refund-escrow' : 'do-not-pay-contact-seller', `${tag}: refund-available nextAction`);
        assert.deepEqual(out.progress, { current: 'release', path: 'refund' }, `${tag}: refund-available progress`);
      } else {
        assert.equal(out.status, 'in-escrow', `${tag}: funded before expiry -> in-escrow`);
        if (role === 'seller') {
          assert.equal(out.nextAction, 'check-bank-then-release', `${tag}: seller in-escrow nextAction`);
          assert.deepEqual(out.progress, { current: 'pay', path: 'release' }, `${tag}: seller in-escrow progress`);
        } else {
          const shouldPay = expiry - adviceTime >= BigInt(BUYER_PAYMENT_CUTOFF_SECONDS);
          assert.equal(out.paymentGuidance === 'follow-agreed-instructions', shouldPay, `${tag}: buyer paymentGuidance cutoff`);
          assert.equal(out.nextAction, shouldPay ? 'pay-with-agreed-instructions' : 'too-late-to-pay', `${tag}: buyer in-escrow nextAction`);
          assert.deepEqual(out.progress, { current: shouldPay ? 'pay' : 'release', path: 'release' }, `${tag}: buyer in-escrow progress`);
          if (shouldPay) buyerPayableHits++;
          else buyerTooLateToPayHits++;
        }
      }
    } else {
      // Chain absent or null, 0 pending
      const known = chain !== null && chainTime !== null;
      const fundingClosed = known && ((acceptBefore !== null && chainTime >= acceptBefore) ||
        (expiry !== null && expiry - chainTime < BigInt(MIN_ESCROW_SECONDS)));
      const fundingNotOpen = known && expiry !== null && expiry - chainTime > BigInt(MAX_ESCROW_SECONDS);
      const fundingTooLate = known && ((expiry !== null && expiry - adviceTime <= cutoff) ||
        (acceptBefore !== null && acceptBefore - adviceTime <= margin));

      if (peerAcceptance === 'invalid') {
        acceptanceInvalidHits++;
        assert.equal(out.status, 'indeterminate', `${tag}: invalid acceptance -> indeterminate`);
        assert.equal(out.reason, 'acceptance-invalid', `${tag}: acceptance-invalid reason`);
        assert.equal(out.nextAction, 'start-new-negotiation', `${tag}: acceptance-invalid nextAction`);
      } else if (negotiation === 'rejected' || negotiation === 'cancelled') {
        if (peerAcceptance === 'verified') {
          conflictingRecordsHits++;
          assert.equal(out.status, 'indeterminate', `${tag}: cancelled+verified -> indeterminate`);
          assert.equal(out.reason, 'conflicting-records', `${tag}: conflicting-records reason`);
          assert.equal(out.nextAction, 'refresh', `${tag}: conflicting-records nextAction`);
        } else {
          cancelledHits++;
          assert.equal(out.status, 'cancelled', `${tag}: rejected/cancelled -> cancelled`);
          assert.equal(out.evidence, 'local', `${tag}: cancelled evidence`);
          assert.equal(out.nextAction, 'start-new-negotiation', `${tag}: cancelled nextAction`);
        }
      } else if (fundingClosed) {
        expiredHits++;
        assert.equal(out.status, 'expired', `${tag}: closed funding window -> expired`);
        assert.equal(out.evidence, chain.finality === 'finalized' ? 'chain-finalized' : 'chain-provisional', `${tag}: expired evidence`);
        assert.equal(out.nextAction, 'start-new-negotiation', `${tag}: expired nextAction`);
      } else if (peerAcceptance === 'verified') {
        assert.equal(out.status, 'accepted', `${tag}: verified acceptance -> accepted`);
        assert.equal(out.evidence, 'peer-signed', `${tag}: accepted evidence`);
        if (fundingTooLate) {
          assert.equal(out.nextAction, 'too-late-to-fund', `${tag}: accepted too-late-to-fund`);
          assert.equal(out.progress, null, `${tag}: accepted too-late-to-fund progress null`);
        } else {
          const wantAction = !known ? 'refresh' : role === 'buyer' ? 'wait-for-funding' : fundingNotOpen ? 'wait-to-fund' : 'fund-escrow';
          assert.equal(out.nextAction, wantAction, `${tag}: accepted nextAction`);
        }
        // Consistency between recommendedFundingDeadline and too-late-to-fund
        if (known && acceptBefore !== null && expiry !== null) {
          const rec = recommendedFundingDeadline(acceptBefore.toString(), expiry.toString());
          const shouldBeTooLate = rec === null || adviceTime >= BigInt(rec);
          assert.equal(out.nextAction === 'too-late-to-fund', shouldBeTooLate, `${tag}: too-late-to-fund agrees with rec=${rec}`);
          if (shouldBeTooLate) inv9TrueHits++;
          else inv9FalseHits++;
        }
      } else if (negotiation === 'none') {
        assert.equal(out.status, 'indeterminate', `${tag}: none -> indeterminate`);
        assert.equal(out.reason, 'acceptance-unverified', `${tag}: none reason`);
      } else if (negotiation === 'accepted' && peerAcceptance === 'unknown') {
        assert.equal(out.status, 'indeterminate', `${tag}: accepted+unknown -> indeterminate`);
        assert.equal(out.reason, 'acceptance-unverified', `${tag}: accepted+unknown reason`);
        assert.equal(out.nextAction, 'refresh', `${tag}: accepted+unknown nextAction`);
      } else {
        assert.equal(out.status, 'proposed', `${tag}: open negotiation -> proposed`);
        assert.equal(out.evidence, 'local', `${tag}: proposed evidence`);
        if (fundingTooLate) {
          assert.equal(out.nextAction, 'too-late-to-fund', `${tag}: proposed too-late-to-fund`);
        }
      }
    }

    if (out.nextAction === 'too-late-to-fund') sellerTooLateToFundHits++;
    if (out.nextAction === 'wait-to-fund') sellerWaitToFundHits++;
    if (out.nextAction === 'fund-escrow') sellerFundEscrowHits++;

    // Device clock caution-only monotonicity
    if (chainTime !== null) {
      const laterDevice = adviceTime + BigInt(rng.pick([1, 600, 3600]));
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
          devicePayCautionHits++;
        }
        if (out.nextAction === 'fund-escrow' && cautious.nextAction === 'too-late-to-fund') {
          deviceFundCautionHits++;
        }
      }
    }
  }

  // Non-vacuity checks across EVERY status, freshness veto, branch, and metamorphic counter
  for (const status of TRADE_STATUSES) {
    assert.ok((statusHits.get(status) ?? 0) > 0, `seed=0x${seed.toString(16)} tag=status-hit-${status}`);
  }
  for (const f of FRESHNESS.slice(1)) {
    assert.ok((nonFreshHits.get(f) ?? 0) > 0, `seed=0x${seed.toString(16)} tag=nonfresh-hit-${f}`);
  }
  assert.ok(buyerPayableHits > 0, `seed=0x${seed.toString(16)} tag=cov-buyer-payable`);
  assert.ok(buyerTooLateToPayHits > 0, `seed=0x${seed.toString(16)} tag=cov-buyer-too-late`);
  assert.ok(sellerTooLateToFundHits > 0, `seed=0x${seed.toString(16)} tag=cov-too-late-to-fund`);
  assert.ok(sellerWaitToFundHits > 0, `seed=0x${seed.toString(16)} tag=cov-wait-to-fund`);
  assert.ok(sellerFundEscrowHits > 0, `seed=0x${seed.toString(16)} tag=cov-fund-escrow`);
  assert.ok(devicePayCautionHits > 0, `seed=0x${seed.toString(16)} tag=cov-device-pay-caution`);
  assert.ok(deviceFundCautionHits > 0, `seed=0x${seed.toString(16)} tag=cov-device-fund-caution`);
  assert.ok(unknownChainTimeHits > 0, `seed=0x${seed.toString(16)} tag=cov-unknown-chain-time`);
  assert.ok(provisionalHits > 0, `seed=0x${seed.toString(16)} tag=cov-provisional`);
  assert.ok(acceptanceInvalidHits > 0, `seed=0x${seed.toString(16)} tag=cov-acceptance-invalid`);
  assert.ok(conflictingRecordsHits > 0, `seed=0x${seed.toString(16)} tag=cov-conflicting-records`);
  assert.ok(cancelledHits > 0, `seed=0x${seed.toString(16)} tag=cov-cancelled`);
  assert.ok(expiredHits > 0, `seed=0x${seed.toString(16)} tag=cov-expired`);
  assert.ok(completedHits > 0 && refundedHits > 0 && refundAvailableHits > 0, `seed=0x${seed.toString(16)} tag=cov-settled`);
  assert.ok(pendingStepHits > 0, `seed=0x${seed.toString(16)} tag=cov-pending-step`);
  assert.ok(inv9TrueHits > 0 && inv9FalseHits > 0, `seed=0x${seed.toString(16)} tag=cov-inv9-both`);
  assert.ok(laggingClockChecked > 200, `seed=0x${seed.toString(16)} tag=cov-lagging-clock`);

  // 3. Totality & hostile reflection (non-throwing Proxy descriptors & prototypes, 0 getter hits)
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
