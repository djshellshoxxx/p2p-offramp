import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectVaultAccounting } from '../index.ts';

const MAX_U256 = (1n << 256n) - 1n;
const MAKER = '0x1111111111111111111111111111111111111111';

function createPrng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomBigInt(next, maxBits) {
  const bits = Math.floor(next() * (maxBits + 1));
  let value = 0n;
  for (let i = 0; i < bits; i += 30) {
    const chunk = Math.min(30, bits - i);
    const part = BigInt(Math.floor(next() * (1 << chunk)));
    value = (value << BigInt(chunk)) | part;
  }
  return value > MAX_U256 ? MAX_U256 : value;
}

function makeLedger({ deposited, available, reserved, inEscrow, withdrawn, releasedToBuyers }) {
  return {
    assetId: 'usdc-opt',
    maker: MAKER,
    deposited: deposited.toString(),
    available: available.toString(),
    reserved: reserved.toString(),
    inEscrow: inEscrow.toString(),
    withdrawn: withdrawn.toString(),
    releasedToBuyers: releasedToBuyers.toString(),
    version: 1,
  };
}

test('liquidity PBT: conservation, solvency, surplus, safe-withdrawal bounds, and idempotent roundtrip across pinned and seeded u256 domains', () => {
  const SEED = 0x51a7f301;
  const next = createPrng(SEED);

  const pinned = [
    { available: 0n, reserved: 0n, inEscrow: 0n, withdrawn: 0n, releasedToBuyers: 0n, custody: 0n },
    { available: 0n, reserved: 0n, inEscrow: 0n, withdrawn: 0n, releasedToBuyers: 0n, custody: 1n },
    { available: 1n, reserved: 0n, inEscrow: 0n, withdrawn: 0n, releasedToBuyers: 0n, custody: 0n },
    { available: 1n, reserved: 1n, inEscrow: 0n, withdrawn: 0n, releasedToBuyers: 0n, custody: 1n },
    { available: 1n, reserved: 1n, inEscrow: 0n, withdrawn: 0n, releasedToBuyers: 0n, custody: 2n },
    { available: (1n << 64n) - 1n, reserved: 1n, inEscrow: 5n, withdrawn: 7n, releasedToBuyers: 9n, custody: 1n << 64n },
    { available: MAX_U256, reserved: 0n, inEscrow: 0n, withdrawn: 0n, releasedToBuyers: 0n, custody: MAX_U256 },
    { available: 0n, reserved: MAX_U256, inEscrow: 0n, withdrawn: 0n, releasedToBuyers: 0n, custody: MAX_U256 },
  ];

  const cases = [...pinned];
  for (let i = 0; i < 300; i++) {
    // Generate 5 additive parts directly within MAX_U256 so sum never overflows (no vacuous filtering).
    const parts = [0n, 0n, 0n, 0n, 0n];
    let budget = randomBigInt(next, 250);
    for (let k = 0; k < 4; k++) {
      const share = budget === 0n ? 0n : randomBigInt(next, 250) % (budget + 1n);
      parts[k] = share;
      budget -= share;
    }
    parts[4] = budget;
    const [available, reserved, inEscrow, withdrawn, releasedToBuyers] = parts;
    const liabilities = available + reserved;
    const mode = i % 5;
    let custody;
    if (mode === 0) custody = 0n;
    else if (mode === 1) custody = reserved;
    else if (mode === 2) custody = liabilities;
    else if (mode === 3) custody = liabilities > 0n ? liabilities - 1n : 0n;
    else custody = liabilities + randomBigInt(next, 128);
    if (custody > MAX_U256) custody = MAX_U256;
    cases.push({ available, reserved, inEscrow, withdrawn, releasedToBuyers, custody });
  }

  for (let idx = 0; idx < cases.length; idx++) {
    const c = cases[idx];
    const tag = `seed=${SEED} idx=${idx}`;
    const deposited = c.available + c.reserved + c.inEscrow + c.withdrawn + c.releasedToBuyers;
    const ledger = makeLedger({ deposited, ...c });
    const res = inspectVaultAccounting(ledger, c.custody.toString());
    assert.equal(res.ok, true, `${tag}: expected ok, got ${JSON.stringify(res)}`);
    const report = res.value;

    // Authority & immutability invariants
    assert.equal(report.diagnosticOnly, true, tag);
    assert.equal(report.economicAuthority, false, tag);
    assert.equal(Object.isFrozen(report), true, tag);

    // Exact conservation holds for the constructed sum
    assert.equal(report.conservation, true, tag);

    const liabilities = c.available + c.reserved;
    const surplus = BigInt(report.surplus);
    const safeWithdraw = BigInt(report.safeAvailableWithdrawal);

    // Solvency, surplus, and safe-withdrawal algebraic identities
    assert.equal(report.solvent, c.custody >= liabilities, tag);
    assert.ok(safeWithdraw >= 0n && safeWithdraw <= c.available, `${tag}: safeWithdraw within [0, available]`);
    assert.ok(safeWithdraw <= c.custody, `${tag}: safeWithdraw <= custody`);
    if (safeWithdraw > 0n) {
      assert.ok(safeWithdraw + c.reserved <= c.custody, `${tag}: safeWithdraw never consumes reserved custody`);
    }
    if (report.solvent) {
      assert.equal(safeWithdraw, c.available, `${tag}: solvent vault can withdraw full available`);
      assert.equal(liabilities + surplus, c.custody, `${tag}: liabilities + surplus === custody`);
    } else {
      assert.equal(surplus, 0n, `${tag}: insolvent vault has zero surplus`);
      const expectedFree = c.custody > c.reserved ? c.custody - c.reserved : 0n;
      assert.equal(safeWithdraw, expectedFree, `${tag}: insolvent safeWithdraw equals max(0, custody - reserved)`);
    }

    // Idempotent roundtrip: re-inspecting report.ledger produces an identical report
    const again = inspectVaultAccounting(report.ledger, report.custodyBalance);
    assert.equal(again.ok, true, tag);
    assert.deepEqual(again.value, report, `${tag}: roundtrip idempotence`);

    // Single-wei perturbation of deposited breaks conservation
    if (deposited < MAX_U256) {
      const broken = inspectVaultAccounting({ ...ledger, deposited: (deposited + 1n).toString() }, c.custody.toString());
      assert.equal(broken.ok, true, tag);
      assert.equal(broken.value.conservation, false, `${tag}: +1 deposited must break conservation`);
    } else if (deposited > 0n) {
      const broken = inspectVaultAccounting({ ...ledger, deposited: (deposited - 1n).toString() }, c.custody.toString());
      assert.equal(broken.ok, true, tag);
      assert.equal(broken.value.conservation, false, `${tag}: -1 deposited must break conservation`);
    }

    // Monotonicity: raising custody never decreases safeAvailableWithdrawal, surplus, or solvency
    const delta = 1n + randomBigInt(next, 64);
    if (c.custody <= MAX_U256 - delta) {
      const higher = inspectVaultAccounting(ledger, (c.custody + delta).toString());
      assert.equal(higher.ok, true, tag);
      assert.ok(BigInt(higher.value.safeAvailableWithdrawal) >= safeWithdraw, `${tag}: safeWithdraw monotonic in custody`);
      assert.ok(BigInt(higher.value.surplus) >= surplus, `${tag}: surplus monotonic in custody`);
      if (report.solvent) assert.equal(higher.value.solvent, true, `${tag}: solvent monotonic in custody`);
    }
  }
});
