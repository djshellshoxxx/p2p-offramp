import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCaseSchedule,
  calculateFeeConservation,
  calculateNonRevealPenalty,
  calculateTally,
  checkBondConservation,
  HARD_STOP_SECONDS,
  phaseAt,
  quoteFeeReserve,
} from '../index.ts';

function createPrng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomInt(next, min, maxInclusive) {
  return min + Math.floor(next() * (maxInclusive - min + 1));
}

function randomBigInt(next, maxBits) {
  const bits = randomInt(next, 0, maxBits);
  let value = 0n;
  for (let i = 0; i < bits; i += 30) {
    const chunk = Math.min(30, bits - i);
    value = (value << BigInt(chunk)) | BigInt(Math.floor(next() * (1 << chunk)));
  }
  return value;
}

function shuffle(next, items) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

test('arbitration PBT: calculateTally permutation invariance, partition sum, seller/buyer symmetry, and quorum monotonicity', () => {
  const SEED = 0x42a1b9c3;
  const next = createPrng(SEED);
  const alphabet = [0, 1, 2, null];

  for (const round of [0, 1]) {
    const panelSize = round === 0 ? 5 : 9;
    const quorum = round === 0 ? 4 : 6;
    const directional = round === 0 ? 3 : 5;

    const pinned = [
      Array(panelSize).fill(null),
      Array(panelSize).fill(2),
      Array(panelSize).fill(0),
      Array(panelSize).fill(1),
      [...Array(directional).fill(0), ...Array(panelSize - directional).fill(null)],
      [...Array(directional).fill(0), 2, ...Array(panelSize - directional - 1).fill(null)],
      [...Array(directional - 1).fill(0), ...Array(directional - 1).fill(1), ...Array(panelSize - 2 * (directional - 1)).fill(2)],
    ];

    const samples = [...pinned];
    for (let i = 0; i < 200; i++) {
      samples.push(Array.from({ length: panelSize }, () => alphabet[randomInt(next, 0, 3)]));
    }

    for (let idx = 0; idx < samples.length; idx++) {
      const votes = samples[idx];
      const tag = `seed=${SEED} round=${round} idx=${idx} votes=${JSON.stringify(votes)}`;
      const res = calculateTally(round, votes);
      assert.equal(res.ok, true, tag);
      const t = res.value;

      // Partition invariant
      assert.equal(t.panelSize, panelSize, tag);
      assert.equal(t.quorum, quorum, tag);
      assert.equal(t.seller + t.buyer + t.abstain + t.missing, panelSize, tag);
      assert.equal(t.diagnosticOnly, true, tag);
      assert.equal(t.economicAuthority, false, tag);

      // Quorum guard: sub-quorum participation is ALWAYS inconclusive
      if (t.seller + t.buyer + t.abstain < quorum) {
        assert.equal(t.result, 'inconclusive', `${tag}: sub-quorum must be inconclusive`);
      }

      // Commutativity / Permutation invariance: arbitrary shuffles preserve exact tally & outcome
      const permuted = calculateTally(round, shuffle(next, votes));
      assert.equal(permuted.ok, true, tag);
      assert.deepEqual(permuted.value, t, `${tag}: tally must be permutation-invariant`);

      // Seller/Buyer symmetry: swapping 0 <-> 1 swaps seller <-> buyer counts and outcome
      const swappedVotes = votes.map((v) => (v === 0 ? 1 : v === 1 ? 0 : v));
      const swapped = calculateTally(round, swappedVotes);
      assert.equal(swapped.ok, true, tag);
      assert.equal(swapped.value.seller, t.buyer, `${tag}: symmetry seller count`);
      assert.equal(swapped.value.buyer, t.seller, `${tag}: symmetry buyer count`);
      assert.equal(swapped.value.abstain, t.abstain, `${tag}: symmetry abstain count`);
      assert.equal(swapped.value.missing, t.missing, `${tag}: symmetry missing count`);
      const expectedSwappedResult = t.result === 'seller' ? 'buyer' : t.result === 'buyer' ? 'seller' : 'inconclusive';
      assert.equal(swapped.value.result, expectedSwappedResult, `${tag}: symmetry outcome`);

      // Winner monotonicity: replacing a missing vote with the winning party preserves the winner
      if (t.result === 'seller' || t.result === 'buyer') {
        const nullPos = votes.indexOf(null);
        if (nullPos >= 0) {
          const reinforced = [...votes];
          reinforced[nullPos] = t.result === 'seller' ? 0 : 1;
          const after = calculateTally(round, reinforced);
          assert.equal(after.ok, true, tag);
          assert.equal(after.value.result, t.result, `${tag}: adding vote for winner preserves winner`);
        }
      }
    }
  }
});

test('arbitration PBT: fee reserve/conservation, bond conservation, and non-reveal penalty accounting invariants', () => {
  const SEED = 0x7c90e112;
  const next = createPrng(SEED);

  // 1. quoteFeeReserve -> calculateFeeConservation exact conservation across 200 seeded profiles
  for (let i = 0; i < 200; i++) {
    const tag = `seed=${SEED} feeIdx=${i}`;
    const feePerSeat = i === 0 ? 0n : i === 1 ? 1n : randomBigInt(next, 120);
    const providerRound0 = i === 0 ? 0n : randomBigInt(next, 120);
    const providerRound1 = i === 0 ? 0n : randomBigInt(next, 120);
    const executionCap = i === 0 ? 0n : randomBigInt(next, 120);

    const quoted = quoteFeeReserve({ feePerSeat, providerRound0, providerRound1, executionCap });
    assert.equal(quoted.ok, true, tag);
    const q = quoted.value;
    assert.equal(q.principalContribution, 0n, tag);
    assert.equal(q.seatReserve + q.providerReserve + q.executionCap, q.totalReserve, tag);

    const validReveal0 = randomInt(next, 0, 5);
    const validReveal1 = randomInt(next, 0, 9);
    const providerSpent = q.providerReserve === 0n ? 0n : randomBigInt(next, 120) % (q.providerReserve + 1n);
    const executionSpent = q.executionCap === 0n ? 0n : randomBigInt(next, 120) % (q.executionCap + 1n);
    const expectedCredited = feePerSeat * BigInt(validReveal0 + validReveal1);
    const claimed = expectedCredited === 0n ? 0n : randomBigInt(next, 120) % (expectedCredited + 1n);

    const conserved = calculateFeeConservation({
      reserve: q.totalReserve,
      feePerSeat,
      validReveal0,
      validReveal1,
      providerSpent,
      executionSpent,
      executionCap,
      claimed,
    });
    assert.equal(conserved.ok, true, tag);
    const c = conserved.value;
    assert.equal(c.principalContribution, 0n, tag);
    assert.equal(c.credited, expectedCredited, tag);
    assert.equal(c.claimed + c.unclaimedCredit, c.credited, tag);
    assert.equal(c.providerSpent + c.executionSpent + c.claimed + c.unclaimedCredit + c.refunded, q.totalReserve, tag);
    assert.ok(c.refunded >= 0n && c.unclaimedCredit >= 0n, tag);

    // Tight reserve check: if exact spend equals reserve (refunded === 0n) and reserve > 0n, reserve - 1n MUST fail
    const exactReserve = providerSpent + executionSpent + expectedCredited;
    if (exactReserve > 0n) {
      const short = calculateFeeConservation({
        reserve: exactReserve - 1n,
        feePerSeat,
        validReveal0,
        validReveal1,
        providerSpent,
        executionSpent,
        executionCap,
        claimed,
      });
      assert.equal(short.ok, false, tag);
      assert.equal(short.error.code, 'INSUFFICIENT_RESERVE', tag);
    }
  }

  // 2. checkBondConservation exact sum + single-wei perturbation refusal
  for (let i = 0; i < 150; i++) {
    const tag = `seed=${SEED} bondIdx=${i}`;
    const available = i === 0 ? 0n : randomBigInt(next, 120);
    const reserved = i === 0 ? 0n : randomBigInt(next, 120);
    const withdrawn = i === 0 ? 0n : randomBigInt(next, 120);
    const penalties = i === 0 ? 0n : randomBigInt(next, 120);
    const deposited = available + reserved + withdrawn + penalties;
    const ok = checkBondConservation({ deposited, available, reserved, withdrawn, penalties });
    assert.equal(ok.ok, true, tag);
    assert.equal(ok.value.voteWeightPerSeatedOperator, 1, tag);

    const bad = checkBondConservation({ deposited: deposited + 1n, available, reserved, withdrawn, penalties });
    assert.equal(bad.ok, false, tag);
    assert.equal(bad.error.code, 'RESERVATION_INCONSISTENT', tag);
  }

  // 3. calculateNonRevealPenalty exhaustive truth table × seeded collateral bounds
  const bonds = [0n, 1n, 9n, 10n, 11n, 99n, 100n, ...Array.from({ length: 20 }, () => randomBigInt(next, 100))];
  for (const reservedBond of bonds) {
    const remainings = reservedBond === 0n
      ? [0n]
      : [0n, 1n, reservedBond / 10n, reservedBond / 2n, reservedBond];
    for (const reservedRemaining of remainings) {
      if (reservedRemaining > reservedBond) continue;
      for (const seated of [false, true]) {
        for (const accepted of [false, true]) {
          for (const enteredCommit of [false, true]) {
            for (const validTimelyReveal of [false, true]) {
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
                assert.equal(res.ok, false);
                assert.equal(res.error.code, 'RESERVATION_INCONSISTENT');
                continue;
              }
              assert.equal(res.ok, true);
              const p = res.value;
              assert.equal(p.applied, false);
              assert.equal(p.creditedToFeePayer, p.deduction);
              assert.equal(p.deduction + p.residualBond, reservedRemaining);
              assert.ok(p.deduction >= 0n && p.deduction <= reservedRemaining && p.deduction <= reservedBond / 10n);
              if (!seated || !enteredCommit || validTimelyReveal) {
                assert.equal(p.deduction, 0n);
              }
            }
          }
        }
      }
    }
  }
});

test('arbitration PBT: buildCaseSchedule & phaseAt monotonicity and hard-stop dominance across boundaries', () => {
  const SEED = 0x19e8c771;
  const next = createPrng(SEED);
  const rank = Object.freeze({
    'not-open': 0,
    randomness: 1,
    acceptance: 2,
    evidence: 3,
    commit: 4,
    reveal: 5,
    appeal: 6,
    'round-closed': 7,
    'hard-stop': 8,
  });

  const openedSamples = [0n, 1n, 1_700_000_000n, ...Array.from({ length: 40 }, () => randomBigInt(next, 40))];
  for (const openedAt of openedSamples) {
    const schedRes = buildCaseSchedule(openedAt);
    assert.equal(schedRes.ok, true);
    const s = schedRes.value;
    assert.equal(s.hardStop, openedAt + HARD_STOP_SECONDS);
    assert.ok(s.maximumScheduledEnd <= s.hardStop);

    for (const round of [0, 1]) {
      const rc = round === 0 ? s.initial : s.appeal;
      const boundaries = [
        openedAt > 0n ? openedAt - 1n : 0n,
        rc.startsAt,
        rc.randomnessEnd,
        rc.acceptanceEnd,
        rc.evidenceEnd,
        rc.commitEnd,
        rc.revealEnd,
        ...(rc.appealEnd !== null ? [rc.appealEnd] : []),
        s.hardStop - 1n,
        s.hardStop,
        s.hardStop + 86400n,
      ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

      let prevRank = -1;
      for (const t of boundaries) {
        const res = phaseAt(openedAt, round, t);
        assert.equal(res.ok, true);
        const r = rank[res.value.phase];
        assert.ok(r >= prevRank, `phase rank must be monotonic: openedAt=${openedAt} round=${round} t=${t}`);
        if (t >= s.hardStop) assert.equal(res.value.phase, 'hard-stop');
        prevRank = r;
      }
    }
  }
});
