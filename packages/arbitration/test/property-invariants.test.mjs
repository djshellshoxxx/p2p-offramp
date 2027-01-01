import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACCOUNTING_GRACE_SECONDS,
  HARD_STOP_SECONDS,
  buildCaseSchedule,
  calculateFeeConservation,
  calculateNonRevealPenalty,
  calculateTally,
  checkBondConservation,
  phaseAt,
  quoteFeeReserve,
} from '../index.ts';

const SEED = 0x51a97b17;
const MAX_U256 = (1n << 256n) - 1n;

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  };
}

function randomInt(next, maxInclusive) {
  return Math.floor(next() * (maxInclusive + 1));
}

function randomBigIntBits(next, maxBits) {
  if (maxBits <= 0) return 0n;
  const bits = randomInt(next, maxBits);
  if (bits === 0) return 0n;
  let value = 0n;
  let remaining = bits;
  while (remaining > 0) {
    const chunk = Math.min(30, remaining);
    const part = BigInt(Math.floor(next() * (1 << chunk)));
    value = (value << BigInt(chunk)) | part;
    remaining -= chunk;
  }
  return value > MAX_U256 ? MAX_U256 : value;
}

function shuffle(next, items) {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = randomInt(next, i);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function assertDiagnosticFrozen(value, tag) {
  assert.equal(Object.isFrozen(value), true, `${tag}: frozen`);
  assert.equal(value.diagnosticOnly, true, `${tag}: diagnosticOnly`);
  assert.equal(value.economicAuthority, false, `${tag}: economicAuthority`);
}

test('arbitration PBT: calculateTally exact specification, permutation invariance, symmetry, monotonicity, and refusals', () => {
  const next = mulberry32(SEED);
  const choices = [0, 1, 2, null];
  const counts = { seller: 0, buyer: 0, inconclusive: 0, monotonicityHits: 0 };

  for (const round of [0, 1]) {
    const panelSize = round === 0 ? 5 : 9;
    const quorum = round === 0 ? 4 : 6;
    const directional = round === 0 ? 3 : 5;

    const pinned = [
      Array(panelSize).fill(null),
      Array(panelSize).fill(0),
      Array(panelSize).fill(1),
      Array(panelSize).fill(2),
      // Sub-quorum even when directional threshold is met (e.g. 3 seller + 2 missing in N=5)
      [...Array(directional).fill(0), ...Array(panelSize - directional).fill(null)],
      [...Array(directional).fill(1), ...Array(panelSize - directional).fill(null)],
      // Exact quorum with directional - 1 (must be inconclusive)
      [...Array(directional - 1).fill(0), ...Array(quorum - (directional - 1)).fill(2), ...Array(panelSize - quorum).fill(null)],
      [...Array(directional - 1).fill(1), ...Array(quorum - (directional - 1)).fill(2), ...Array(panelSize - quorum).fill(null)],
      // Exact quorum with directional (must win)
      [...Array(directional).fill(0), ...Array(quorum - directional).fill(1), ...Array(panelSize - quorum).fill(null)],
      [...Array(directional).fill(1), ...Array(quorum - directional).fill(0), ...Array(panelSize - quorum).fill(null)],
      // Plurality without supermajority at full participation (must be inconclusive)
      [...Array(directional - 1).fill(0), 1, ...Array(panelSize - directional).fill(2)],
      [...Array(directional - 1).fill(1), 0, ...Array(panelSize - directional).fill(2)],
    ];

    const samples = [...pinned];
    for (let i = 0; i < 160; i++) {
      samples.push(Array.from({ length: panelSize }, () => choices[randomInt(next, choices.length - 1)]));
    }

    for (let i = 0; i < samples.length; i++) {
      const votes = samples[i];
      const tag = `seed=${SEED} round=${round} case=${i} votes=${JSON.stringify(votes)}`;
      const res = calculateTally(round, votes);
      assert.equal(res.ok, true, `${tag}: calculateTally ok`);
      const t = res.value;
      assertDiagnosticFrozen(t, tag);
      assert.equal(t.closed, false, `${tag}: closed false`);
      assert.equal(t.round, round, `${tag}: round`);
      assert.equal(t.panelSize, panelSize, `${tag}: panelSize`);
      assert.equal(t.quorum, quorum, `${tag}: quorum`);

      const expSeller = votes.filter(v => v === 0).length;
      const expBuyer = votes.filter(v => v === 1).length;
      const expAbstain = votes.filter(v => v === 2).length;
      const expMissing = votes.filter(v => v === null).length;
      assert.equal(t.seller, expSeller, `${tag}: seller count`);
      assert.equal(t.buyer, expBuyer, `${tag}: buyer count`);
      assert.equal(t.abstain, expAbstain, `${tag}: abstain count`);
      assert.equal(t.missing, expMissing, `${tag}: missing count`);
      assert.equal(t.seller + t.buyer + t.abstain + t.missing, panelSize, `${tag}: partition sum`);

      // Exact biconditional specification (prevents constant-inconclusive, inverted-winner, and plurality bugs)
      const participating = expSeller + expBuyer + expAbstain;
      const expectedOutcome = participating >= quorum
        ? (expSeller >= directional ? 'seller' : expBuyer >= directional ? 'buyer' : 'inconclusive')
        : 'inconclusive';
      assert.equal(t.result, expectedOutcome, `${tag}: exact outcome`);
      counts[t.result]++;

      // Permutation invariance (commutativity)
      for (let p = 0; p < 3; p++) {
        const perm = calculateTally(round, shuffle(next, votes));
        assert.equal(perm.ok, true, `${tag} perm=${p}: ok`);
        assert.equal(perm.value.seller, t.seller, `${tag} perm=${p}: seller`);
        assert.equal(perm.value.buyer, t.buyer, `${tag} perm=${p}: buyer`);
        assert.equal(perm.value.abstain, t.abstain, `${tag} perm=${p}: abstain`);
        assert.equal(perm.value.missing, t.missing, `${tag} perm=${p}: missing`);
        assert.equal(perm.value.result, t.result, `${tag} perm=${p}: result`);
      }

      // Seller <-> Buyer symmetry under 0 <-> 1 flip
      const flipped = votes.map(v => (v === 0 ? 1 : v === 1 ? 0 : v));
      const fRes = calculateTally(round, flipped);
      assert.equal(fRes.ok, true, `${tag}: flipped ok`);
      const expectedFlip = t.result === 'seller' ? 'buyer' : t.result === 'buyer' ? 'seller' : 'inconclusive';
      assert.equal(fRes.value.result, expectedFlip, `${tag}: symmetry`);
      assert.equal(fRes.value.seller, t.buyer, `${tag}: flipped seller`);
      assert.equal(fRes.value.buyer, t.seller, `${tag}: flipped buyer`);

      // Winner monotonicity: replacing a missing vote with the winning side preserves the winner
      if (t.result === 'seller' || t.result === 'buyer') {
        const missingIdx = votes.indexOf(null);
        if (missingIdx !== -1) {
          counts.monotonicityHits++;
          const boosted = [...votes];
          boosted[missingIdx] = t.result === 'seller' ? 0 : 1;
          const bRes = calculateTally(round, boosted);
          assert.equal(bRes.ok, true, `${tag}: boosted ok`);
          assert.equal(bRes.value.result, t.result, `${tag}: winner monotonicity`);
        }
      }
    }

    // Negative input refusals per round
    const shortRes = calculateTally(round, Array(panelSize - 1).fill(0));
    assert.equal(shortRes.ok, false, `seed=${SEED} round=${round}: short panel fails`);
    assert.equal(shortRes.error.code, 'INVALID_INPUT', `seed=${SEED} round=${round}: short panel code`);
    const longRes = calculateTally(round, Array(panelSize + 1).fill(0));
    assert.equal(longRes.ok, false, `seed=${SEED} round=${round}: long panel fails`);
    const expectedLongCode = panelSize + 1 > 9 ? 'LIMIT_EXCEEDED' : 'INVALID_INPUT';
    assert.equal(longRes.error.code, expectedLongCode, `seed=${SEED} round=${round}: long panel code`);
    for (const badChoice of [3, -1, -0, '0', 1.5]) {
      const badVotes = [badChoice, ...Array(panelSize - 1).fill(0)];
      const badRes = calculateTally(round, badVotes);
      assert.equal(badRes.ok, false, `seed=${SEED} round=${round}: bad choice ${String(badChoice)} fails`);
      assert.equal(badRes.error.code, 'INVALID_INPUT', `seed=${SEED} round=${round}: bad choice code`);
    }
  }

  for (const badRound of [-1, -0, 2, '0']) {
    const res = calculateTally(badRound, [0, 0, 0, 0, 0]);
    assert.equal(res.ok, false, `seed=${SEED}: bad round ${String(badRound)} fails`);
    assert.equal(res.error.code, 'INVALID_INPUT', `seed=${SEED}: bad round code`);
  }

  assert.ok(counts.seller > 0 && counts.buyer > 0 && counts.inconclusive > 0 && counts.monotonicityHits > 0,
    `seed=${SEED}: non-vacuous coverage ${JSON.stringify(counts)}`);
});

test('arbitration PBT: fee reserve tightness & conservation, two-sided bond conservation, and non-reveal penalty invariants', () => {
  const next = mulberry32(SEED ^ 0x22222222);

  // Pinned uint256 & OVERFLOW boundaries for quoteFeeReserve
  const maxSeatFee = MAX_U256 / 14n;
  const maxSeatRes = quoteFeeReserve({ feePerSeat: maxSeatFee, providerRound0: 0n, providerRound1: 0n, executionCap: 0n });
  assert.equal(maxSeatRes.ok, true, `seed=${SEED}: maxSeatFee ok`);
  assert.equal(maxSeatRes.value.seatReserve, maxSeatFee * 14n, `seed=${SEED}: maxSeatFee exact`);
  assert.equal(maxSeatRes.value.totalReserve, maxSeatFee * 14n, `seed=${SEED}: maxSeatFee total`);

  const overflowCases = [
    ['seat-mul-overflow', { feePerSeat: maxSeatFee + 1n, providerRound0: 0n, providerRound1: 0n, executionCap: 0n }],
    ['provider-add-overflow', { feePerSeat: 0n, providerRound0: MAX_U256, providerRound1: 1n, executionCap: 0n }],
    ['total-add-overflow', { feePerSeat: 1n, providerRound0: 0n, providerRound1: 0n, executionCap: MAX_U256 }],
  ];
  for (const [label, input] of overflowCases) {
    const res = quoteFeeReserve(input);
    assert.equal(res.ok, false, `seed=${SEED} ${label}: fails`);
    assert.equal(res.error.code, 'OVERFLOW', `seed=${SEED} ${label}: OVERFLOW`);
  }

  let nonZeroTightReserveHits = 0;
  for (let i = 0; i < 200; i++) {
    const tag = `seed=${SEED} fee-case=${i}`;
    const feePerSeat = i === 0 ? 0n : i === 1 ? 1n : i === 2 ? maxSeatFee / 4n : randomBigIntBits(next, 240);
    const providerRound0 = i === 0 ? 0n : i === 2 ? maxSeatFee : randomBigIntBits(next, 240);
    const providerRound1 = i === 0 ? 0n : i === 2 ? maxSeatFee : randomBigIntBits(next, 240);
    const executionCap = i === 0 ? 0n : i === 2 ? maxSeatFee : randomBigIntBits(next, 240);

    const quoteRes = quoteFeeReserve({ feePerSeat, providerRound0, providerRound1, executionCap });
    assert.equal(quoteRes.ok, true, `${tag}: quoteFeeReserve ok`);
    const q = quoteRes.value;
    assertDiagnosticFrozen(q, `${tag} quote`);
    assert.equal(q.principalContribution, 0n, `${tag}: quote principalContribution`);
    assert.equal(q.seatReserve, feePerSeat * 14n, `${tag}: seatReserve = 14 * feePerSeat`);
    assert.equal(q.providerReserve, providerRound0 + providerRound1, `${tag}: providerReserve exact`);
    assert.equal(q.executionCap, executionCap, `${tag}: executionCap exact`);
    assert.equal(q.seatReserve + q.providerReserve + q.executionCap, q.totalReserve, `${tag}: totalReserve partition`);

    // Direct tightness proof: max 14 seats + full provider + full executionCap uses totalReserve with refunded === 0n
    const fullUse = calculateFeeConservation({
      reserve: q.totalReserve,
      feePerSeat,
      validReveal0: 5,
      validReveal1: 9,
      providerSpent: providerRound0 + providerRound1,
      executionSpent: executionCap,
      executionCap,
      claimed: 0n,
    });
    assert.equal(fullUse.ok, true, `${tag}: fullUse ok`);
    assertDiagnosticFrozen(fullUse.value, `${tag} fullUse`);
    assert.equal(fullUse.value.refunded, 0n, `${tag}: quote totalReserve is tight (0 refund at max usage)`);
    assert.equal(fullUse.value.credited, 14n * feePerSeat, `${tag}: fullUse credited`);
    assert.equal(fullUse.value.principalContribution, 0n, `${tag}: fullUse principalContribution`);
    if (q.totalReserve > 0n) {
      const underFull = calculateFeeConservation({
        reserve: q.totalReserve - 1n,
        feePerSeat,
        validReveal0: 5,
        validReveal1: 9,
        providerSpent: providerRound0 + providerRound1,
        executionSpent: executionCap,
        executionCap,
        claimed: 0n,
      });
      assert.equal(underFull.ok, false, `${tag}: totalReserve - 1 fails at max usage`);
      assert.equal(underFull.error.code, 'INSUFFICIENT_RESERVE', `${tag}: totalReserve - 1 INSUFFICIENT_RESERVE`);
    }

    const r0 = i === 0 ? 0 : randomInt(next, 5);
    const r1 = i === 0 ? 0 : randomInt(next, 9);
    const providerSpent = q.providerReserve === 0n ? 0n : randomBigIntBits(next, 240) % (q.providerReserve + 1n);
    const executionSpent = executionCap === 0n ? 0n : randomBigIntBits(next, 240) % (executionCap + 1n);
    const expectedCredited = feePerSeat * BigInt(r0 + r1);
    const claimed = expectedCredited === 0n ? 0n : randomBigIntBits(next, 240) % (expectedCredited + 1n);

    const consRes = calculateFeeConservation({
      reserve: q.totalReserve,
      feePerSeat,
      validReveal0: r0,
      validReveal1: r1,
      providerSpent,
      executionSpent,
      executionCap,
      claimed,
    });
    assert.equal(consRes.ok, true, `${tag}: calculateFeeConservation ok`);
    const c = consRes.value;
    assertDiagnosticFrozen(c, `${tag} cons`);
    assert.equal(c.principalContribution, 0n, `${tag}: principalContribution 0`);
    assert.equal(c.credited, expectedCredited, `${tag}: credited exact`);
    assert.equal(c.claimed + c.unclaimedCredit, c.credited, `${tag}: claim conservation`);
    assert.equal(c.providerSpent + c.executionSpent + c.credited + c.refunded, c.reserve, `${tag}: reserve conservation`);

    // Exact tight reserve vs exactUsed - 1n
    const exactUsed = providerSpent + executionSpent + expectedCredited;
    const tightRes = calculateFeeConservation({
      reserve: exactUsed,
      feePerSeat,
      validReveal0: r0,
      validReveal1: r1,
      providerSpent,
      executionSpent,
      executionCap,
      claimed,
    });
    assert.equal(tightRes.ok, true, `${tag}: exactUsed reserve ok`);
    assert.equal(tightRes.value.refunded, 0n, `${tag}: exactUsed refunded 0`);
    if (exactUsed > 0n) {
      nonZeroTightReserveHits++;
      const shortRes = calculateFeeConservation({
        reserve: exactUsed - 1n,
        feePerSeat,
        validReveal0: r0,
        validReveal1: r1,
        providerSpent,
        executionSpent,
        executionCap,
        claimed,
      });
      assert.equal(shortRes.ok, false, `${tag}: exactUsed - 1 fails`);
      assert.equal(shortRes.error.code, 'INSUFFICIENT_RESERVE', `${tag}: INSUFFICIENT_RESERVE`);
    }

    // Negative failure paths: executionSpent > executionCap, claimed > credited
    if (executionCap < MAX_U256) {
      const overCap = calculateFeeConservation({
        reserve: MAX_U256,
        feePerSeat,
        validReveal0: r0,
        validReveal1: r1,
        providerSpent: 0n,
        executionSpent: executionCap + 1n,
        executionCap,
        claimed: 0n,
      });
      assert.equal(overCap.ok, false, `${tag}: executionSpent > cap fails`);
      assert.equal(overCap.error.code, 'RESERVATION_INCONSISTENT', `${tag}: executionSpent > cap code`);
    }
    if (expectedCredited < MAX_U256) {
      const overClaim = calculateFeeConservation({
        reserve: q.totalReserve,
        feePerSeat,
        validReveal0: r0,
        validReveal1: r1,
        providerSpent,
        executionSpent,
        executionCap,
        claimed: expectedCredited + 1n,
      });
      assert.equal(overClaim.ok, false, `${tag}: claimed > credited fails`);
      assert.equal(overClaim.error.code, 'RESERVATION_INCONSISTENT', `${tag}: claimed > credited code`);
    }
  }
  assert.ok(nonZeroTightReserveHits > 100, `seed=${SEED}: non-zero tight reserve hits=${nonZeroTightReserveHits}`);

  // Invalid reveal counts
  for (const [label, r0, r1] of [['r0=6', 6, 0], ['r1=10', 0, 10], ['r0=-1', -1, 0], ['r1=-0', 0, -0]]) {
    const res = calculateFeeConservation({
      reserve: 100n, feePerSeat: 1n, validReveal0: r0, validReveal1: r1,
      providerSpent: 0n, executionSpent: 0n, executionCap: 10n, claimed: 0n,
    });
    assert.equal(res.ok, false, `seed=${SEED} ${label}: invalid reveal count fails`);
    assert.equal(res.error.code, 'INVALID_INPUT', `seed=${SEED} ${label}: INVALID_INPUT`);
  }

  // checkBondConservation: pinned 0n, MAX_U256, OVERFLOW, plus 150 seeded cases with two-sided perturbations
  const bondOverflow = checkBondConservation({
    deposited: MAX_U256, available: MAX_U256, reserved: 1n, withdrawn: 0n, penalties: 0n,
  });
  assert.equal(bondOverflow.ok, false, `seed=${SEED}: bond sum overflow fails`);
  assert.equal(bondOverflow.error.code, 'OVERFLOW', `seed=${SEED}: bond sum OVERFLOW`);

  const pinnedBonds = [
    { available: 0n, reserved: 0n, withdrawn: 0n, penalties: 0n },
    { available: MAX_U256, reserved: 0n, withdrawn: 0n, penalties: 0n },
    { available: MAX_U256 / 4n, reserved: MAX_U256 / 4n, withdrawn: MAX_U256 / 4n, penalties: MAX_U256 - 3n * (MAX_U256 / 4n) },
  ];
  for (let i = 0; i < 150; i++) {
    const tag = `seed=${SEED} bond-case=${i}`;
    let available, reserved, withdrawn, penalties;
    if (i < pinnedBonds.length) {
      ({ available, reserved, withdrawn, penalties } = pinnedBonds[i]);
    } else {
      const budget = randomBigIntBits(next, 256);
      const a = budget === 0n ? 0n : randomBigIntBits(next, 256) % (budget + 1n);
      const rem1 = budget - a;
      const r = rem1 === 0n ? 0n : randomBigIntBits(next, 256) % (rem1 + 1n);
      const rem2 = rem1 - r;
      const w = rem2 === 0n ? 0n : randomBigIntBits(next, 256) % (rem2 + 1n);
      available = a;
      reserved = r;
      withdrawn = w;
      penalties = rem2 - w;
    }
    const deposited = available + reserved + withdrawn + penalties;
    const okRes = checkBondConservation({ deposited, available, reserved, withdrawn, penalties });
    assert.equal(okRes.ok, true, `${tag}: valid bond conservation`);
    assertDiagnosticFrozen(okRes.value, `${tag} ok`);
    assert.equal(okRes.value.voteWeightPerSeatedOperator, 1, `${tag}: vote weight 1`);

    // Perturb deposited UP (sum < deposited)
    if (deposited < MAX_U256) {
      const up = checkBondConservation({ deposited: deposited + 1n, available, reserved, withdrawn, penalties });
      assert.equal(up.ok, false, `${tag}: deposited + 1 fails`);
      assert.equal(up.error.code, 'RESERVATION_INCONSISTENT', `${tag}: deposited + 1 RESERVATION_INCONSISTENT`);
    }
    // Perturb deposited DOWN (sum > deposited)
    if (deposited > 0n) {
      const down = checkBondConservation({ deposited: deposited - 1n, available, reserved, withdrawn, penalties });
      assert.equal(down.ok, false, `${tag}: deposited - 1 fails`);
      assert.equal(down.error.code, 'RESERVATION_INCONSISTENT', `${tag}: deposited - 1 RESERVATION_INCONSISTENT`);
    }
    // Perturb each bucket UP by 1n (catches sum > deposited inflation)
    if (deposited < MAX_U256) {
      for (const field of ['available', 'reserved', 'withdrawn', 'penalties']) {
        const bumped = { deposited, available, reserved, withdrawn, penalties, [field]: ({ available, reserved, withdrawn, penalties })[field] + 1n };
        const bad = checkBondConservation(bumped);
        assert.equal(bad.ok, false, `${tag} ${field}+1: fails`);
        assert.equal(bad.error.code, 'RESERVATION_INCONSISTENT', `${tag} ${field}+1: RESERVATION_INCONSISTENT`);
      }
    }
  }

  // calculateNonRevealPenalty: pinned MAX_U256 + exact boundaries + 60 seeded u256 bonds x all 16 boolean combos
  const pinnedPenaltyBonds = [0n, 1n, 9n, 10n, 11n, 19n, 20n, MAX_U256 - 1n, MAX_U256];
  const penaltyBonds = [...pinnedPenaltyBonds, ...Array.from({ length: 60 }, () => randomBigIntBits(next, 256))];
  let positivePenaltyHits = 0;

  for (let i = 0; i < penaltyBonds.length; i++) {
    const reservedBond = penaltyBonds[i];
    const nominal = reservedBond / 10n;
    const remainingSet = new Set([0n, reservedBond, nominal]);
    if (nominal > 0n) remainingSet.add(nominal - 1n);
    if (nominal < reservedBond) remainingSet.add(nominal + 1n);

    // Negative refusal: roundClosed === false -> ROUND_NOT_CLOSED
    const unclosed = calculateNonRevealPenalty({
      reservedBond, reservedRemaining: reservedBond,
      seated: true, accepted: true, enteredCommit: true, validTimelyReveal: false, roundClosed: false,
    });
    assert.equal(unclosed.ok, false, `seed=${SEED} penalty-case=${i}: roundClosed=false fails`);
    assert.equal(unclosed.error.code, 'ROUND_NOT_CLOSED', `seed=${SEED} penalty-case=${i}: ROUND_NOT_CLOSED`);

    // Negative refusal: reservedRemaining > reservedBond -> RESERVATION_INCONSISTENT
    if (reservedBond < MAX_U256) {
      const overRemaining = calculateNonRevealPenalty({
        reservedBond, reservedRemaining: reservedBond + 1n,
        seated: true, accepted: true, enteredCommit: true, validTimelyReveal: false, roundClosed: true,
      });
      assert.equal(overRemaining.ok, false, `seed=${SEED} penalty-case=${i}: remaining > bond fails`);
      assert.equal(overRemaining.error.code, 'RESERVATION_INCONSISTENT', `seed=${SEED} penalty-case=${i}: remaining > bond RESERVATION_INCONSISTENT`);
    }

    for (const reservedRemaining of remainingSet) {
      for (const seated of [false, true]) {
        for (const accepted of [false, true]) {
          for (const enteredCommit of [false, true]) {
            for (const validTimelyReveal of [false, true]) {
              const tag = `seed=${SEED} penalty-case=${i} bond=${reservedBond} rem=${reservedRemaining} flags=${Number(seated)}${Number(accepted)}${Number(enteredCommit)}${Number(validTimelyReveal)}`;
              const res = calculateNonRevealPenalty({
                reservedBond,
                reservedRemaining,
                seated,
                accepted,
                enteredCommit,
                validTimelyReveal,
                roundClosed: true,
              });
              if (seated && !accepted) {
                assert.equal(res.ok, false, `${tag}: seated without accepted fails`);
                assert.equal(res.error.code, 'RESERVATION_INCONSISTENT', `${tag}: RESERVATION_INCONSISTENT`);
                continue;
              }
              assert.equal(res.ok, true, `${tag}: valid penalty calculation`);
              const p = res.value;
              assertDiagnosticFrozen(p, tag);
              assert.equal(p.applied, false, `${tag}: applied false`);
              assert.equal(p.basis, 'accepted-no-reveal', `${tag}: basis`);
              assert.equal(p.creditedToFeePayer, p.deduction, `${tag}: creditedToFeePayer === deduction`);
              assert.equal(p.deduction + p.residualBond, reservedRemaining, `${tag}: deduction + residual === remaining`);

              if (!seated || !enteredCommit || validTimelyReveal) {
                assert.equal(p.deduction, 0n, `${tag}: non-penalized deduction === 0n`);
                assert.equal(p.residualBond, reservedRemaining, `${tag}: non-penalized residual === remaining`);
              } else {
                // Penalized branch: exact floor(bond / 10) capped by reservedRemaining
                const expectedDeduction = nominal < reservedRemaining ? nominal : reservedRemaining;
                assert.equal(p.deduction, expectedDeduction, `${tag}: penalized exact deduction`);
                if (p.residualBond === 0n) {
                  assert.equal(p.deduction, reservedRemaining, `${tag}: drained remaining`);
                  assert.ok(reservedRemaining * 10n <= reservedBond, `${tag}: remaining <= 10% bond`);
                } else {
                  assert.ok(p.deduction * 10n <= reservedBond && (p.deduction + 1n) * 10n > reservedBond,
                    `${tag}: algebraic floor(bond/10) bounds`);
                }
                if (p.deduction > 0n) positivePenaltyHits++;
              }
            }
          }
        }
      }
    }
  }
  assert.ok(positivePenaltyHits > 100, `seed=${SEED}: positivePenaltyHits=${positivePenaltyHits}`);
});

test('arbitration PBT: buildCaseSchedule & phaseAt exact boundary transitions, translation invariance, and MAX_U256 overflow', () => {
  const next = mulberry32(SEED ^ 0x33333333);

  const MAX_OPENED = MAX_U256 - HARD_STOP_SECONDS - ACCOUNTING_GRACE_SECONDS;
  const maxScheduleRes = buildCaseSchedule(MAX_OPENED);
  assert.equal(maxScheduleRes.ok, true, `seed=${SEED}: MAX_OPENED ok`);
  assert.equal(maxScheduleRes.value.accountingAfter, MAX_U256, `seed=${SEED}: MAX_OPENED hits exact MAX_U256`);

  const overflowScheduleRes = buildCaseSchedule(MAX_OPENED + 1n);
  assert.equal(overflowScheduleRes.ok, false, `seed=${SEED}: MAX_OPENED + 1 fails`);
  assert.equal(overflowScheduleRes.error.code, 'OVERFLOW', `seed=${SEED}: MAX_OPENED + 1 OVERFLOW`);

  for (const [badTime, code] of [[-1n, 'OVERFLOW'], [MAX_U256 + 1n, 'OVERFLOW'], ['0', 'INVALID_INPUT']]) {
    const res = buildCaseSchedule(badTime);
    assert.equal(res.ok, false, `seed=${SEED}: bad openedAt ${String(badTime)} fails`);
    assert.equal(res.error.code, code, `seed=${SEED}: bad openedAt ${code}`);
  }
  for (const badRound of [-1, -0, 2]) {
    const res = phaseAt(0n, badRound, 0n);
    assert.equal(res.ok, false, `seed=${SEED}: bad phaseAt round ${String(badRound)} fails`);
    assert.equal(res.error.code, 'INVALID_INPUT', `seed=${SEED}: bad phaseAt round INVALID_INPUT`);
  }
  const badNow = phaseAt(0n, 0, -1n);
  assert.equal(badNow.ok, false, `seed=${SEED}: negative chainTime fails`);
  assert.equal(badNow.error.code, 'OVERFLOW', `seed=${SEED}: negative chainTime OVERFLOW`);

  const phaseOrder = [
    'not-open',
    'randomness',
    'acceptance',
    'evidence',
    'commit',
    'reveal',
    'appeal',
    'round-closed',
    'hard-stop',
  ];
  const rank = phase => phaseOrder.indexOf(phase);

  const pinnedOpened = [0n, 1n, 1_700_000_000n, MAX_OPENED - 1_000_000n, MAX_OPENED];
  const openedCases = [...pinnedOpened, ...Array.from({ length: 100 }, () => randomBigIntBits(next, 250) % (MAX_OPENED + 1n))];

  for (let i = 0; i < openedCases.length; i++) {
    const openedAt = openedCases[i];
    const tag = `seed=${SEED} schedule-case=${i} openedAt=${openedAt}`;
    const scheduleRes = buildCaseSchedule(openedAt);
    assert.equal(scheduleRes.ok, true, `${tag}: buildCaseSchedule ok`);
    const s = scheduleRes.value;
    assertDiagnosticFrozen(s, tag);
    assert.equal(s.openedAt, openedAt, `${tag}: openedAt`);
    assert.equal(s.hardStop, openedAt + HARD_STOP_SECONDS, `${tag}: hardStop`);
    assert.equal(s.accountingAfter, s.hardStop + ACCOUNTING_GRACE_SECONDS, `${tag}: accountingAfter`);
    assert.equal(s.maximumScheduledEnd, s.appeal.revealEnd, `${tag}: maximumScheduledEnd`);
    assert.equal(s.appeal.startsAt, s.initial.appealEnd, `${tag}: appeal starts at initial appealEnd`);
    assert.equal(s.appeal.appealEnd, null, `${tag}: appeal.appealEnd null`);
    assert.ok(s.maximumScheduledEnd < s.hardStop, `${tag}: maxScheduledEnd < hardStop`);

    const delta = openedAt <= MAX_OPENED - 500n ? 500n : 0n;

    for (const round of [0, 1]) {
      const r = round === 0 ? s.initial : s.appeal;
      // Ordered exact transitions: each [boundary, phaseBefore, phaseAtBoundary]
      const transitions = [
        [r.startsAt, 'not-open', 'randomness'],
        [r.randomnessEnd, 'randomness', 'acceptance'],
        [r.acceptanceEnd, 'acceptance', 'evidence'],
        [r.evidenceEnd, 'evidence', 'commit'],
        [r.commitEnd, 'commit', 'reveal'],
        ...(round === 0
          ? [
              [r.revealEnd, 'reveal', 'appeal'],
              [r.appealEnd, 'appeal', 'round-closed'],
            ]
          : [[r.revealEnd, 'reveal', 'round-closed']]),
        [s.hardStop, 'round-closed', 'hard-stop'],
      ];

      let prevRank = -1;
      for (const [boundary, beforePhase, atPhase] of transitions) {
        if (boundary > 0n) {
          const beforeRes = phaseAt(openedAt, round, boundary - 1n);
          assert.equal(beforeRes.ok, true, `${tag} round=${round} t=${boundary - 1n}: ok`);
          assertDiagnosticFrozen(beforeRes.value, `${tag} round=${round} before=${boundary}`);
          assert.equal(beforeRes.value.phase, beforePhase, `${tag} round=${round} t=${boundary - 1n}: exact phase before boundary`);
        }
        const atRes = phaseAt(openedAt, round, boundary);
        assert.equal(atRes.ok, true, `${tag} round=${round} t=${boundary}: ok`);
        assertDiagnosticFrozen(atRes.value, `${tag} round=${round} at=${boundary}`);
        assert.equal(atRes.value.phase, atPhase, `${tag} round=${round} t=${boundary}: exact phase at boundary`);
        const curRank = rank(atRes.value.phase);
        assert.ok(curRank > prevRank, `${tag} round=${round} t=${boundary}: strict phase progression ${prevRank} -> ${curRank}`);
        prevRank = curRank;

        // Translation invariance: shifting openedAt and chainTime by +delta preserves exact phase
        if (delta > 0n && boundary <= MAX_U256 - delta) {
          const shifted = phaseAt(openedAt + delta, round, boundary + delta);
          assert.equal(shifted.ok, true, `${tag} round=${round} shifted t=${boundary + delta}: ok`);
          assert.equal(shifted.value.phase, atPhase, `${tag} round=${round} translation invariance at=${boundary}`);
        }
      }

      // Past hardStop remains hard-stop
      const postRes = phaseAt(openedAt, round, s.accountingAfter);
      assert.equal(postRes.ok, true, `${tag} round=${round} accountingAfter: ok`);
      assert.equal(postRes.value.phase, 'hard-stop', `${tag} round=${round}: hard-stop dominance past hardStop`);
    }
  }
});
