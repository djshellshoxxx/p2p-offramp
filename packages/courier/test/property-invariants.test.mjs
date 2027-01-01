import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  commitContainerOpening,
  containerCommitmentBytes,
  createStakeModel,
  verifyContainerOpening,
} from '../index.ts';
import { context, profile } from './support/fixtures.mjs';

const SEED = 0xc0021e21;
const MAX_78 = 10n ** 78n - 1n;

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

function randomBigIntBelow(next, maxInclusive) {
  if (maxInclusive <= 0n) return 0n;
  const maxBits = maxInclusive.toString(2).length;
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
  return value % (maxInclusive + 1n);
}

function randomHex32(next) {
  let out = '';
  for (let i = 0; i < 8; i++) {
    out += Math.floor(next() * 0x100000000).toString(16).padStart(8, '0');
  }
  return out;
}

function flipHexNibble(hex, index) {
  const cur = hex[index];
  const rep = cur === '0' ? '1' : '0';
  return hex.slice(0, index) + rep + hex.slice(index + 1);
}

test('courier PBT: independent RFC8785 container commitment oracle, determinism, non-short-circuited domain binding, and refusals', async () => {
  const next = mulberry32(SEED);
  const domainPrefix = Buffer.from('p2p-offramp/container/v1\0', 'utf8');
  const pinnedGenerations = [0, 1, Number.MAX_SAFE_INTEGER];

  for (let i = 0; i < 80; i++) {
    const opening = {
      shipmentId: randomHex32(next),
      containerId: randomHex32(next),
      generation: i < pinnedGenerations.length ? pinnedGenerations[i] : randomInt(next, 1_000_000),
      secret: randomHex32(next),
    };
    const tag = `seed=${SEED} opening-case=${i} gen=${opening.generation}`;

    // Independent RFC8785 canonical JSON preimage oracle (lexical keys: containerId, generation, secret, shipmentId)
    const canonicalBody = Buffer.from(
      JSON.stringify({
        containerId: opening.containerId,
        generation: opening.generation,
        secret: opening.secret,
        shipmentId: opening.shipmentId,
      }),
      'utf8',
    );
    const expectedPreimage = Buffer.concat([domainPrefix, canonicalBody]);
    const expectedDigest = createHash('sha256').update(expectedPreimage).digest('hex');

    const rawBytes = containerCommitmentBytes(opening);
    assert.equal(rawBytes.ok, true, `${tag}: containerCommitmentBytes ok`);
    try {
      assert.equal(Buffer.compare(Buffer.from(rawBytes.value), expectedPreimage), 0, `${tag}: exact independent RFC8785 preimage parity`);
    } finally {
      rawBytes.value.fill(0);
    }

    const committed = await commitContainerOpening(opening);
    assert.equal(committed.ok, true, `${tag}: commitContainerOpening ok`);
    assert.equal(committed.value, expectedDigest, `${tag}: SHA-256 parity with independent oracle`);

    // Determinism across repeated invocation and permuted JS property insertion order
    const committedRepeat = await commitContainerOpening(opening);
    assert.equal(committedRepeat.ok, true, `${tag}: repeated commit ok`);
    assert.equal(committedRepeat.value, committed.value, `${tag}: deterministic across repeated calls`);
    const reordered = await commitContainerOpening({
      secret: opening.secret,
      generation: opening.generation,
      containerId: opening.containerId,
      shipmentId: opening.shipmentId,
    });
    assert.equal(reordered.ok, true, `${tag}: reordered keys commit ok`);
    assert.equal(reordered.value, committed.value, `${tag}: canonical across key insertion order`);

    const expectation = {
      shipmentId: opening.shipmentId,
      containerId: opening.containerId,
      generation: opening.generation,
      commitment: committed.value,
    };
    const verified = await verifyContainerOpening(opening, expectation);
    assert.equal(verified.ok, true, `${tag}: verify ok`);
    assert.equal(verified.value, 'match', `${tag}: valid opening matches`);

    // Non-short-circuited cryptographic domain binding: mutate BOTH opening and expectation
    // while keeping commitment fixed, proving the commitment hash itself binds every metadata field.
    const nextGen = opening.generation === Number.MAX_SAFE_INTEGER ? opening.generation - 1 : opening.generation + 1;
    const altShipment = flipHexNibble(opening.shipmentId, i % 64);
    const altContainer = flipHexNibble(opening.containerId, (i * 3) % 64);
    const altSecret = flipHexNibble(opening.secret, (i * 7) % 64);
    const boundMutations = [
      ['secret', { ...opening, secret: altSecret }, expectation],
      ['shipmentId-both', { ...opening, shipmentId: altShipment }, { ...expectation, shipmentId: altShipment }],
      ['containerId-both', { ...opening, containerId: altContainer }, { ...expectation, containerId: altContainer }],
      ['generation-both', { ...opening, generation: nextGen }, { ...expectation, generation: nextGen }],
      ['commitment-nibble', opening, { ...expectation, commitment: flipHexNibble(committed.value, (i * 11) % 64) }],
    ];
    for (const [label, badOpening, badExpect] of boundMutations) {
      if (label !== 'commitment-nibble') {
        const altCommit = await commitContainerOpening(badOpening);
        assert.equal(altCommit.ok, true, `${tag} ${label}: altCommit ok`);
        assert.notEqual(altCommit.value, committed.value, `${tag} ${label}: commitment digest changes`);
      }
      const res = await verifyContainerOpening(badOpening, badExpect);
      assert.equal(res.ok, true, `${tag} ${label}: verify ok`);
      assert.equal(res.value, 'mismatch', `${tag} ${label}: mismatch`);
    }
  }

  // Malformed opening refusals (including MAX_SAFE_INTEGER + 1, -1, -0, uppercase/short hex)
  const validOpening = { shipmentId: 'a'.repeat(64), containerId: 'b'.repeat(64), generation: 0, secret: 'c'.repeat(64) };
  const badOpenings = [
    ['gen-overflow', { ...validOpening, generation: Number.MAX_SAFE_INTEGER + 1 }],
    ['gen-negative', { ...validOpening, generation: -1 }],
    ['gen-neg0', { ...validOpening, generation: -0 }],
    ['shipment-upper', { ...validOpening, shipmentId: 'A'.repeat(64) }],
    ['secret-short', { ...validOpening, secret: 'c'.repeat(63) }],
  ];
  for (const [label, bad] of badOpenings) {
    const cRes = await commitContainerOpening(bad);
    assert.equal(cRes.ok, false, `seed=${SEED} badOpening=${label}: fails`);
    assert.equal(cRes.code, 'MALFORMED', `seed=${SEED} badOpening=${label}: MALFORMED`);
    assert.equal(cRes.retryable, false, `seed=${SEED} badOpening=${label}: retryable false`);
  }
});

test('courier PBT: StakeModel full 78-digit BigInt conservation, duplicates, 64/128 capacity limits, exact deadlines, and stale revisions', () => {
  const next = mulberry32(SEED ^ 0x77777777);
  const courierProfile = profile;
  const baseStake = {
    vaultId: 'pbt-vault-base',
    courier: 'key-courier',
    assetId: 'test',
    deposited: '100',
    reserved: '0',
    unbonding: '0',
    withdrawable: '100',
  };

  // Invalid initialization refusals
  const badInitCases = [
    ['reserved-nonzero', { ...baseStake, deposited: '100', reserved: '10', unbonding: '0', withdrawable: '90' }, 'MISSING_DEPENDENCY'],
    ['sum-mismatch', { ...baseStake, deposited: '100', reserved: '0', unbonding: '10', withdrawable: '80' }, 'CONFLICT'],
    ['79-digits', { ...baseStake, deposited: '1' + '0'.repeat(78), reserved: '0', unbonding: '0', withdrawable: '1' + '0'.repeat(78) }, 'MALFORMED'],
  ];
  for (const [label, initStake, code] of badInitCases) {
    const bad = createStakeModel(initStake, courierProfile);
    assert.equal(bad.ok, false, `seed=${SEED} badInit=${label}: fails`);
    assert.equal(bad.code, code, `seed=${SEED} badInit=${label}: ${code}`);
    assert.equal(bad.retryable, false, `seed=${SEED} badInit=${label}: retryable false`);
  }

  const makeReservation = (reservationId, amountStr, resolveBy) => ({
    reservationId,
    shipmentId: context.shipmentId,
    amount: amountStr,
    policyHash: '44'.repeat(32),
    resolveBy,
    state: 'active',
  });

  // Pinned edge campaigns (0n, 1n, MAX_78, non-zero initial unbonding) + 16 seeded BigInt campaigns
  const campaignInits = [
    { deposited: 0n, unbonding: 0n },
    { deposited: 1n, unbonding: 0n },
    { deposited: MAX_78, unbonding: 0n },
    { deposited: MAX_78, unbonding: MAX_78 / 3n },
    { deposited: 1000n, unbonding: 300n },
  ];
  for (let i = 0; i < 16; i++) {
    const dep = randomBigIntBelow(next, i % 2 === 0 ? MAX_78 : 10n ** 18n);
    const unb = dep === 0n ? 0n : randomBigIntBelow(next, dep / 4n);
    campaignInits.push({ deposited: dep, unbonding: unb });
  }

  for (let campaign = 0; campaign < campaignInits.length; campaign++) {
    const { deposited, unbonding: initUnbonding } = campaignInits[campaign];
    const initWithdrawable = deposited - initUnbonding;
    const initTag = `seed=${SEED} campaign=${campaign} dep=${deposited}`;
    const modelRes = createStakeModel(
      {
        ...baseStake,
        deposited: deposited.toString(),
        reserved: '0',
        unbonding: initUnbonding.toString(),
        withdrawable: initWithdrawable.toString(),
      },
      courierProfile,
    );
    assert.equal(modelRes.ok, true, `${initTag}: createStakeModel ok`);
    const model = modelRes.value;

    let expectedRevision = 0;
    let shadowReserved = 0n;
    let shadowUnbonding = initUnbonding;
    let shadowWithdrawable = initWithdrawable;
    const active = new Map();
    const releasedIds = [];
    let doubleReleaseHits = 0;

    const assertState = (tag, returnedView = null) => {
      const inspected = model.inspect();
      assert.equal(inspected.ok, true, `${tag}: inspect ok`);
      const v = inspected.value;
      assert.equal(Object.isFrozen(v), true, `${tag}: projection frozen`);
      if (returnedView !== null) {
        assert.deepEqual(returnedView, v, `${tag}: mutator return matches inspect`);
      }
      assert.equal(v.revision, expectedRevision, `${tag}: revision`);
      assert.equal(v.deposited, deposited.toString(), `${tag}: deposited invariant`);
      assert.equal(BigInt(v.reserved), shadowReserved, `${tag}: reserved exact`);
      assert.equal(BigInt(v.unbonding), shadowUnbonding, `${tag}: unbonding exact`);
      assert.equal(BigInt(v.withdrawable), shadowWithdrawable, `${tag}: withdrawable exact`);
      assert.equal(BigInt(v.reserved) + BigInt(v.unbonding) + BigInt(v.withdrawable), deposited, `${tag}: conservation`);
      assert.equal(v.activeReservations, active.size, `${tag}: activeReservations count`);
      assert.equal(v.localModelOnly, true, `${tag}: localModelOnly`);
      assert.equal(v.physicalContentsVerified, false, `${tag}: physicalContentsVerified`);
      assert.equal(v.economicAuthority, false, `${tag}: economicAuthority`);
      let activeSum = 0n;
      for (const entry of active.values()) activeSum += entry.amount;
      assert.equal(activeSum, shadowReserved, `${tag}: active sum === reserved`);
    };

    assertState(`${initTag} init`);

    // Zero-amount refusals on reserve and beginUnbond
    const zeroReserve = model.reserve(expectedRevision, makeReservation(randomHex32(next), '0', 100));
    assert.equal(zeroReserve.ok, false, `${initTag}: reserve 0 refused`);
    assert.equal(zeroReserve.code, 'MALFORMED', `${initTag}: reserve 0 MALFORMED`);
    assert.equal(zeroReserve.retryable, false, `${initTag}: reserve 0 retryable false`);

    const zeroUnbond = model.beginUnbond(expectedRevision, '0');
    assert.equal(zeroUnbond.ok, false, `${initTag}: unbond 0 refused`);
    assert.equal(zeroUnbond.code, 'MALFORMED', `${initTag}: unbond 0 MALFORMED`);
    assert.equal(zeroUnbond.retryable, false, `${initTag}: unbond 0 retryable false`);

    // Unknown-ID release refusal
    const unknownRelease = model.release(expectedRevision, randomHex32(next), 9_999_999);
    assert.equal(unknownRelease.ok, false, `${initTag}: unknown release refused`);
    assert.equal(unknownRelease.code, 'CONFLICT', `${initTag}: unknown release CONFLICT`);
    assert.equal(unknownRelease.retryable, false, `${initTag}: unknown release retryable false`);

    for (let step = 0; step < 30; step++) {
      const tag = `seed=${SEED} campaign=${campaign} step=${step}`;
      const op = randomInt(next, 4);

      if (op === 0 || op === 1) {
        // Reserve (valid, overdraw, or duplicate active/released ID)
        let id = randomHex32(next);
        let duplicate = false;
        if (step % 6 === 0 && active.size > 0) {
          id = [...active.keys()][0];
          duplicate = true;
        } else if (step % 6 === 3 && releasedIds.length > 0) {
          id = releasedIds[0];
          duplicate = true;
        }
        const resolveBy = 1_700_000_000 + randomInt(next, 1000);
        const wantOverdraw = shadowWithdrawable === 0n || randomInt(next, 4) === 0;
        const amount = wantOverdraw
          ? (shadowWithdrawable < MAX_78 ? shadowWithdrawable + 1n : MAX_78)
          : (randomBigIntBelow(next, shadowWithdrawable - 1n) + 1n);
        const res = model.reserve(expectedRevision, makeReservation(id, amount.toString(), resolveBy));
        if (duplicate) {
          assert.equal(res.ok, false, `${tag}: duplicate reserve refused`);
          assert.equal(res.code, 'CONFLICT', `${tag}: duplicate reserve CONFLICT`);
          assert.equal(res.retryable, false, `${tag}: duplicate retryable false`);
        } else if (amount > shadowWithdrawable) {
          assert.equal(res.ok, false, `${tag}: overdraw reserve refused`);
          assert.equal(res.code, 'CONFLICT', `${tag}: overdraw reserve CONFLICT`);
          assert.equal(res.retryable, false, `${tag}: overdraw retryable false`);
        } else {
          assert.equal(res.ok, true, `${tag}: valid reserve ok`);
          expectedRevision++;
          shadowWithdrawable -= amount;
          shadowReserved += amount;
          active.set(id, { amount, resolveBy });
          assertState(`${tag} reserve`, res.value);
        }
      } else if (op === 2 && active.size > 0) {
        // Exact deadline boundary: resolveBy - 1 fails EXPIRED, exact resolveBy succeeds, immediate duplicate release fails CONFLICT
        const ids = [...active.keys()];
        const id = ids[randomInt(next, ids.length - 1)];
        const entry = active.get(id);
        const before = model.release(expectedRevision, id, entry.resolveBy - 1);
        assert.equal(before.ok, false, `${tag}: release at resolveBy-1 fails`);
        assert.equal(before.code, 'EXPIRED', `${tag}: release at resolveBy-1 EXPIRED`);
        assert.equal(before.retryable, false, `${tag}: early release retryable false`);

        const atBoundary = model.release(expectedRevision, id, entry.resolveBy);
        assert.equal(atBoundary.ok, true, `${tag}: release at exact resolveBy ok`);
        expectedRevision++;
        shadowReserved -= entry.amount;
        shadowWithdrawable += entry.amount;
        active.delete(id);
        releasedIds.push(id);
        assertState(`${tag} release`, atBoundary.value);

        const doubleRelease = model.release(expectedRevision, id, entry.resolveBy);
        assert.equal(doubleRelease.ok, false, `${tag}: double release refused`);
        assert.equal(doubleRelease.code, 'CONFLICT', `${tag}: double release CONFLICT`);
        assert.equal(doubleRelease.retryable, false, `${tag}: double release retryable false`);
        doubleReleaseHits++;
        assertState(`${tag} post-double-release`);
      } else if (op === 3) {
        // beginUnbond
        const wantOverdraw = shadowWithdrawable === 0n || randomInt(next, 3) === 0;
        const amount = wantOverdraw
          ? (shadowWithdrawable < MAX_78 ? shadowWithdrawable + 1n : MAX_78)
          : (randomBigIntBelow(next, shadowWithdrawable - 1n) + 1n);
        const res = model.beginUnbond(expectedRevision, amount.toString());
        if (amount > shadowWithdrawable) {
          assert.equal(res.ok, false, `${tag}: overdraw unbond refused`);
          assert.equal(res.code, 'CONFLICT', `${tag}: overdraw unbond CONFLICT`);
          assert.equal(res.retryable, false, `${tag}: overdraw unbond retryable false`);
        } else {
          assert.equal(res.ok, true, `${tag}: valid unbond ok`);
          expectedRevision++;
          shadowWithdrawable -= amount;
          shadowUnbonding += amount;
          assertState(`${tag} unbond`, res.value);
        }
      } else {
        // Stale revision probes (both rev - 1 and rev + 1) rotated across ALL THREE mutators
        const badRevs = expectedRevision > 0 ? [expectedRevision - 1, expectedRevision + 1] : [expectedRevision + 1];
        const targetId = active.size > 0 ? [...active.keys()][0] : randomHex32(next);
        for (const staleRev of badRevs) {
          const r1 = model.reserve(staleRev, makeReservation(randomHex32(next), '1', 1_700_000_000));
          assert.equal(r1.ok, false, `${tag}: stale reserve(${staleRev}) refused`);
          assert.equal(r1.code, 'STALE_REVISION', `${tag}: stale reserve STALE_REVISION`);
          assert.equal(r1.retryable, false, `${tag}: stale reserve retryable false`);

          const r2 = model.release(staleRev, targetId, 1_900_000_000);
          assert.equal(r2.ok, false, `${tag}: stale release(${staleRev}) refused`);
          assert.equal(r2.code, 'STALE_REVISION', `${tag}: stale release STALE_REVISION`);
          assert.equal(r2.retryable, false, `${tag}: stale release retryable false`);

          const r3 = model.beginUnbond(staleRev, '1');
          assert.equal(r3.ok, false, `${tag}: stale unbond(${staleRev}) refused`);
          assert.equal(r3.code, 'STALE_REVISION', `${tag}: stale unbond STALE_REVISION`);
          assert.equal(r3.retryable, false, `${tag}: stale unbond retryable false`);
        }
      }

      assertState(`${tag} post`);
    }
    if (releasedIds.length > 0) {
      assert.ok(doubleReleaseHits > 0, `${initTag}: exercised double-release refusal`);
    }
  }

  // Dedicated capacity campaign: 64 active reservation cap + 128 total records cap -> LIMIT_EXCEEDED
  const capModelRes = createStakeModel(
    { ...baseStake, deposited: '200', reserved: '0', unbonding: '0', withdrawable: '200' },
    courierProfile,
  );
  assert.equal(capModelRes.ok, true, `seed=${SEED} capacity: create ok`);
  const capModel = capModelRes.value;
  let rev = 0;
  const wave1 = [];
  for (let i = 0; i < 64; i++) {
    const id = randomHex32(next);
    const res = capModel.reserve(rev, makeReservation(id, '1', 100));
    assert.equal(res.ok, true, `seed=${SEED} capacity wave1[${i}]: ok`);
    rev++;
    wave1.push(id);
  }
  const activeCap = capModel.reserve(rev, makeReservation(randomHex32(next), '1', 100));
  assert.equal(activeCap.ok, false, `seed=${SEED} capacity: 65th active refused`);
  assert.equal(activeCap.code, 'LIMIT_EXCEEDED', `seed=${SEED} capacity: 65th active LIMIT_EXCEEDED`);
  assert.equal(activeCap.retryable, false, `seed=${SEED} capacity: 65th active retryable false`);

  for (const id of wave1) {
    const rel = capModel.release(rev, id, 100);
    assert.equal(rel.ok, true, `seed=${SEED} capacity wave1 release: ok`);
    rev++;
  }
  for (let i = 0; i < 64; i++) {
    const id = randomHex32(next);
    const res = capModel.reserve(rev, makeReservation(id, '1', 100));
    assert.equal(res.ok, true, `seed=${SEED} capacity wave2[${i}]: ok`);
    rev++;
    const rel = capModel.release(rev, id, 100);
    assert.equal(rel.ok, true, `seed=${SEED} capacity wave2 release[${i}]: ok`);
    rev++;
  }
  const totalCap = capModel.reserve(rev, makeReservation(randomHex32(next), '1', 100));
  assert.equal(totalCap.ok, false, `seed=${SEED} capacity: 129th total record refused`);
  assert.equal(totalCap.code, 'LIMIT_EXCEEDED', `seed=${SEED} capacity: 129th total LIMIT_EXCEEDED`);
  assert.equal(totalCap.retryable, false, `seed=${SEED} capacity: 129th total retryable false`);
});
