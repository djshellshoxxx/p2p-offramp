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

function createPrng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomHex32(next) {
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) bytes[i] = Math.floor(next() * 256);
  return Buffer.from(bytes).toString('hex');
}

function flipHexNibble(hex, index) {
  const chars = hex.split('');
  chars[index] = chars[index] === '0' ? '1' : '0';
  return chars.join('');
}

test('courier PBT: container commitment oracle parity, determinism, and single-nibble binding across seeded openings', async () => {
  const SEED = 0xc0071e01;
  const next = createPrng(SEED);
  const domainPrefix = Buffer.from('p2p-offramp/container/v1\0', 'utf8');

  for (let i = 0; i < 80; i++) {
    const tag = `seed=${SEED} i=${i}`;
    const opening = {
      shipmentId: randomHex32(next),
      containerId: randomHex32(next),
      generation: i === 0 ? 0 : i === 1 ? 1 : Math.floor(next() * 1_000_000),
      secret: randomHex32(next),
    };

    const bytesRes = containerCommitmentBytes(opening);
    assert.equal(bytesRes.ok, true, tag);
    let oracleDigest;
    try {
      assert.deepEqual(Buffer.from(bytesRes.value.subarray(0, domainPrefix.length)), domainPrefix, `${tag}: domain prefix`);
      oracleDigest = createHash('sha256').update(bytesRes.value).digest('hex');
    } finally {
      bytesRes.value.fill(0);
    }

    const committed = await commitContainerOpening(opening);
    assert.equal(committed.ok, true, tag);
    assert.equal(committed.value, oracleDigest, `${tag}: independent sha256 oracle parity`);

    const matched = await verifyContainerOpening(opening, {
      shipmentId: opening.shipmentId,
      containerId: opening.containerId,
      generation: opening.generation,
      commitment: committed.value,
    });
    assert.equal(matched.ok, true, tag);
    assert.equal(matched.value, 'match', `${tag}: exact opening matches`);

    // Single-nibble mutation in secret, shipmentId, containerId, commitment, or generation + 1 MUST mismatch
    const nibblePos = i % 64;
    const tamperedCases = [
      [{ ...opening, secret: flipHexNibble(opening.secret, nibblePos) }, { shipmentId: opening.shipmentId, containerId: opening.containerId, generation: opening.generation, commitment: committed.value }],
      [{ ...opening, shipmentId: flipHexNibble(opening.shipmentId, nibblePos) }, { shipmentId: opening.shipmentId, containerId: opening.containerId, generation: opening.generation, commitment: committed.value }],
      [{ ...opening, containerId: flipHexNibble(opening.containerId, nibblePos) }, { shipmentId: opening.shipmentId, containerId: opening.containerId, generation: opening.generation, commitment: committed.value }],
      [{ ...opening, generation: opening.generation + 1 }, { shipmentId: opening.shipmentId, containerId: opening.containerId, generation: opening.generation, commitment: committed.value }],
      [opening, { shipmentId: opening.shipmentId, containerId: opening.containerId, generation: opening.generation, commitment: flipHexNibble(committed.value, nibblePos) }],
    ];
    for (let tIdx = 0; tIdx < tamperedCases.length; tIdx++) {
      const [badOpening, badExpect] = tamperedCases[tIdx];
      const ver = await verifyContainerOpening(badOpening, badExpect);
      assert.equal(ver.ok, true, `${tag} tamper=${tIdx}`);
      assert.equal(ver.value, 'mismatch', `${tag} tamper=${tIdx} must mismatch`);
    }
  }
});

test('courier PBT: StakeModel stateful operation-sequence conservation, active-reservation accounting, and revision atomicity', () => {
  const SEED = 0xc0075a02;
  const next = createPrng(SEED);

  for (let campaign = 0; campaign < 20; campaign++) {
    const deposited = BigInt(100 + Math.floor(next() * 100_000));
    const initRes = createStakeModel({
      vaultId: `pbt-vault-${campaign}`,
      courier: 'key-courier',
      assetId: 'test',
      deposited: deposited.toString(),
      reserved: '0',
      unbonding: '0',
      withdrawable: deposited.toString(),
    }, profile);
    assert.equal(initRes.ok, true);
    const model = initRes.value;

    // Independent reference state tracking expected values
    let expectedRevision = 0;
    let expectedUnbonding = 0n;
    const active = new Map(); // id -> { amount, resolveBy }
    const seenIds = new Set();

    const checkInvariants = (stepLabel) => {
      const snap = model.inspect();
      assert.equal(snap.ok, true, stepLabel);
      const v = snap.value;
      const reserved = BigInt(v.reserved);
      const unbonding = BigInt(v.unbonding);
      const withdrawable = BigInt(v.withdrawable);
      const activeSum = [...active.values()].reduce((acc, r) => acc + r.amount, 0n);

      assert.equal(v.revision, expectedRevision, `${stepLabel}: revision`);
      assert.equal(reserved + unbonding + withdrawable, deposited, `${stepLabel}: total conservation`);
      assert.equal(reserved, activeSum, `${stepLabel}: reserved equals sum of active reservations`);
      assert.equal(unbonding, expectedUnbonding, `${stepLabel}: unbonding`);
      assert.equal(v.activeReservations, active.size, `${stepLabel}: active count`);
      assert.equal(v.localModelOnly, true, `${stepLabel}: localModelOnly`);
      assert.equal(v.physicalContentsVerified, false, `${stepLabel}: physicalContentsVerified`);
      assert.equal(v.economicAuthority, false, `${stepLabel}: economicAuthority`);
    };

    checkInvariants(`campaign=${campaign} init`);

    for (let step = 0; step < 40; step++) {
      const tag = `seed=${SEED} campaign=${campaign} step=${step}`;
      const op = Math.floor(next() * 5);

      if (op === 0 || op === 1) {
        // Reserve (valid or overdraw)
        const id = randomHex32(next);
        const amount = BigInt(1 + Math.floor(next() * Number(deposited / 2n + 50n)));
        const resolveBy = 1000 + step * 10;
        const withdrawableBefore = deposited - expectedUnbonding - [...active.values()].reduce((a, r) => a + r.amount, 0n);
        const res = model.reserve(expectedRevision, {
          reservationId: id,
          shipmentId: context.shipmentId,
          amount: amount.toString(),
          policyHash: '44'.repeat(32),
          resolveBy,
          state: 'active',
        });
        if (amount <= withdrawableBefore && !seenIds.has(id) && seenIds.size < 128 && active.size < 64) {
          assert.equal(res.ok, true, `${tag}: expected valid reserve to succeed`);
          expectedRevision++;
          active.set(id, { amount, resolveBy });
          seenIds.add(id);
        } else {
          assert.equal(res.ok, false, `${tag}: expected overdraw/limit reserve to fail`);
        }
      } else if (op === 2 && active.size > 0) {
        // Release an active reservation (either before resolveBy -> EXPIRED, or at/after -> ok)
        const ids = [...active.keys()];
        const id = ids[Math.floor(next() * ids.length)];
        const entry = active.get(id);
        const beforeDeadline = next() < 0.35;
        const nowSeconds = beforeDeadline ? entry.resolveBy - 1 : entry.resolveBy + Math.floor(next() * 100);
        const res = model.release(expectedRevision, id, nowSeconds);
        if (beforeDeadline) {
          assert.equal(res.ok, false, `${tag}: premature release must fail`);
          assert.equal(res.code, 'EXPIRED', tag);
        } else {
          assert.equal(res.ok, true, `${tag}: timely release must succeed`);
          expectedRevision++;
          active.delete(id);
          // Duplicate release must fail without mutating state
          const dup = model.release(expectedRevision, id, nowSeconds);
          assert.equal(dup.ok, false, `${tag}: duplicate release must fail`);
          assert.equal(dup.code, 'CONFLICT', tag);
        }
      } else if (op === 3) {
        // beginUnbond (valid or overdraw)
        const amount = BigInt(1 + Math.floor(next() * Number(deposited / 4n + 20n)));
        const withdrawableBefore = deposited - expectedUnbonding - [...active.values()].reduce((a, r) => a + r.amount, 0n);
        const res = model.beginUnbond(expectedRevision, amount.toString());
        if (amount <= withdrawableBefore) {
          assert.equal(res.ok, true, `${tag}: valid unbond must succeed`);
          expectedRevision++;
          expectedUnbonding += amount;
        } else {
          assert.equal(res.ok, false, `${tag}: overdraw unbond must fail`);
          assert.equal(res.code, 'CONFLICT', tag);
        }
      } else {
        // Stale-revision attempt MUST fail with STALE_REVISION and mutate nothing
        const staleRev = expectedRevision === 0 ? 1 : expectedRevision - 1;
        const res = model.beginUnbond(staleRev, '1');
        assert.equal(res.ok, false, `${tag}: stale revision must fail`);
        assert.equal(res.code, 'STALE_REVISION', tag);
      }

      checkInvariants(tag);
    }
  }
});
