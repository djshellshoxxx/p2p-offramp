import test from 'node:test';
import assert from 'node:assert/strict';
import { createLiquidityReference, inspectVaultAccounting } from '../index.ts';

const SEED = 0x71c0a5e1;
const MAX_U256 = (1n << 256n) - 1n;
const MAKER = '0x1111111111111111111111111111111111111111';
const TAKER = '0x2222222222222222222222222222222222222222';
const OTHER = '0x3333333333333333333333333333333333333333';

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

function randomHex32(next) {
  let out = '0x';
  for (let i = 0; i < 8; i++) {
    out += Math.floor(next() * 0x100000000).toString(16).padStart(8, '0');
  }
  return out;
}

function makeLedger(fields) {
  return {
    assetId: 'evm:31337:erc20:0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    maker: MAKER,
    deposited: fields.deposited.toString(),
    available: fields.available.toString(),
    reserved: fields.reserved.toString(),
    inEscrow: fields.inEscrow.toString(),
    withdrawn: fields.withdrawn.toString(),
    releasedToBuyers: fields.releasedToBuyers.toString(),
    version: 1,
  };
}

function assertReportInvariants(report, expected, tag) {
  assert.equal(Object.isFrozen(report), true, `${tag}: report frozen`);
  assert.equal(Object.isFrozen(report.ledger), true, `${tag}: ledger frozen`);
  assert.equal(report.diagnosticOnly, true, `${tag}: diagnosticOnly`);
  assert.equal(report.economicAuthority, false, `${tag}: economicAuthority`);
  assert.equal(report.conservation, expected.conservation, `${tag}: conservation`);

  const custody = BigInt(report.custodyBalance);
  const available = BigInt(report.ledger.available);
  const reserved = BigInt(report.ledger.reserved);
  const liabilities = available + reserved;
  const surplus = BigInt(report.surplus);
  const safeWithdraw = BigInt(report.safeAvailableWithdrawal);

  // Algebraic solvency & surplus specification
  assert.equal(report.solvent, custody >= liabilities, `${tag}: solvent`);
  if (report.solvent) {
    assert.equal(liabilities + surplus, custody, `${tag}: liabilities + surplus === custody`);
  } else {
    assert.equal(surplus, 0n, `${tag}: insolvent surplus === 0n`);
  }

  // Independent algebraic maximality specification for safeAvailableWithdrawal:
  // 1. Bounded by available
  // 2. Leaves reserved covered by custody whenever non-zero
  // 3. Maximal: either hits available, or custody <= reserved (so 0), or exhausts custody - reserved exactly
  assert.ok(safeWithdraw >= 0n && safeWithdraw <= available, `${tag}: 0 <= safeWithdraw <= available`);
  assert.ok(safeWithdraw === 0n || safeWithdraw + reserved <= custody, `${tag}: safeWithdraw preserves reserved coverage`);
  assert.ok(
    safeWithdraw === available || (custody <= reserved && safeWithdraw === 0n) || safeWithdraw + reserved === custody,
    `${tag}: safeWithdraw is maximal`,
  );
  if (report.solvent) {
    assert.equal(safeWithdraw, available, `${tag}: solvent implies safeWithdraw === available`);
  }
}

test('liquidity PBT: conservation, two-sided perturbations, full u256 bounds, overflow-sum non-wrap, and negative refusals', () => {
  const next = mulberry32(SEED);

  const pinned = [
    { deposited: 0n, available: 0n, reserved: 0n, inEscrow: 0n, withdrawn: 0n, releasedToBuyers: 0n, custody: 0n, conservation: true },
    { deposited: 0n, available: 0n, reserved: 0n, inEscrow: 0n, withdrawn: 0n, releasedToBuyers: 0n, custody: MAX_U256, conservation: true },
    { deposited: MAX_U256, available: MAX_U256, reserved: 0n, inEscrow: 0n, withdrawn: 0n, releasedToBuyers: 0n, custody: MAX_U256, conservation: true },
    { deposited: MAX_U256, available: 0n, reserved: MAX_U256, inEscrow: 0n, withdrawn: 0n, releasedToBuyers: 0n, custody: MAX_U256 - 1n, conservation: true },
    { deposited: 10n, available: 4n, reserved: 6n, inEscrow: 0n, withdrawn: 0n, releasedToBuyers: 0n, custody: 7n, conservation: true },
    { deposited: 10n, available: 4n, reserved: 6n, inEscrow: 0n, withdrawn: 0n, releasedToBuyers: 0n, custody: 6n, conservation: true },
    { deposited: 10n, available: 4n, reserved: 6n, inEscrow: 0n, withdrawn: 0n, releasedToBuyers: 0n, custody: 5n, conservation: true },
    // Non-wrapping overflow-sum ledger (available + reserved = 2 * MAX_U256 > MAX_U256)
    { deposited: MAX_U256, available: MAX_U256, reserved: MAX_U256, inEscrow: 0n, withdrawn: 0n, releasedToBuyers: 0n, custody: MAX_U256, conservation: false },
    { deposited: MAX_U256, available: MAX_U256, reserved: MAX_U256, inEscrow: MAX_U256, withdrawn: MAX_U256, releasedToBuyers: MAX_U256, custody: 0n, conservation: false },
  ];

  const cases = [...pinned];
  for (let i = 0; i < 300; i++) {
    const budget = i % 15 === 0 ? MAX_U256 : randomBigIntBits(next, 256);
    const split = [];
    let rem = budget;
    for (let k = 0; k < 4; k++) {
      const part = rem === 0n ? 0n : randomBigIntBits(next, 256) % (rem + 1n);
      split.push(part);
      rem -= part;
    }
    split.push(rem);
    const [available, reserved, inEscrow, withdrawn, releasedToBuyers] = split;
    const liabilities = available + reserved;
    const mode = randomInt(next, 5);
    let custody;
    if (mode === 0) custody = 0n;
    else if (mode === 1) custody = reserved;
    else if (mode === 2) custody = liabilities > MAX_U256 ? MAX_U256 : liabilities;
    else if (mode === 3 && reserved > 0n) custody = reserved - 1n;
    else if (mode === 4 && liabilities < MAX_U256) custody = liabilities + 1n;
    else custody = randomBigIntBits(next, 256);
    cases.push({ deposited: budget, available, reserved, inEscrow, withdrawn, releasedToBuyers, custody, conservation: true });
  }

  let depositedDownHits = 0;
  let depositedUpHits = 0;

  for (let i = 0; i < cases.length; i++) {
    const c = cases[i];
    const tag = `seed=${SEED} case=${i}`;
    const input = makeLedger(c);
    const res = inspectVaultAccounting(input, c.custody.toString());
    assert.equal(res.ok, true, `${tag}: inspectVaultAccounting ok`);
    const report = res.value;
    assertReportInvariants(report, { conservation: c.conservation }, tag);

    // Idempotent roundtrip
    const roundtrip = inspectVaultAccounting(report.ledger, report.custodyBalance);
    assert.equal(roundtrip.ok, true, `${tag}: roundtrip ok`);
    assert.deepEqual(roundtrip.value, report, `${tag}: roundtrip exact`);

    // Custody monotonicity: increasing custody cannot decrease solvency, surplus, or safeAvailableWithdrawal
    if (c.custody < MAX_U256) {
      const delta = randomBigIntBits(next, 64) + 1n;
      const higher = c.custody + delta > MAX_U256 ? MAX_U256 : c.custody + delta;
      const higherRes = inspectVaultAccounting(input, higher.toString());
      assert.equal(higherRes.ok, true, `${tag}: higher custody ok`);
      if (report.solvent) assert.equal(higherRes.value.solvent, true, `${tag}: solvency monotone`);
      assert.ok(BigInt(higherRes.value.surplus) >= BigInt(report.surplus), `${tag}: surplus monotone`);
      assert.ok(BigInt(higherRes.value.safeAvailableWithdrawal) >= BigInt(report.safeAvailableWithdrawal), `${tag}: safeWithdraw monotone`);
    }

    // Two-sided conservation perturbations on conserved cases
    if (c.conservation) {
      if (c.deposited < MAX_U256) {
        depositedUpHits++;
        const up = inspectVaultAccounting(makeLedger({ ...c, deposited: c.deposited + 1n }), c.custody.toString());
        assert.equal(up.ok, true, `${tag}: deposited+1 ok`);
        assert.equal(up.value.conservation, false, `${tag}: deposited+1 breaks conservation`);
      }
      if (c.deposited > 0n) {
        depositedDownHits++;
        const down = inspectVaultAccounting(makeLedger({ ...c, deposited: c.deposited - 1n }), c.custody.toString());
        assert.equal(down.ok, true, `${tag}: deposited-1 ok`);
        assert.equal(down.value.conservation, false, `${tag}: deposited-1 breaks conservation`);
      }
      const buckets = ['available', 'reserved', 'inEscrow', 'withdrawn', 'releasedToBuyers'];
      const bucket = buckets[i % buckets.length];
      if (c[bucket] < MAX_U256) {
        const upBucket = inspectVaultAccounting(makeLedger({ ...c, [bucket]: c[bucket] + 1n }), c.custody.toString());
        assert.equal(upBucket.ok, true, `${tag} ${bucket}+1: ok`);
        assert.equal(upBucket.value.conservation, false, `${tag} ${bucket}+1: breaks conservation`);
      }
      if (c[bucket] > 0n) {
        const downBucket = inspectVaultAccounting(makeLedger({ ...c, [bucket]: c[bucket] - 1n }), c.custody.toString());
        assert.equal(downBucket.ok, true, `${tag} ${bucket}-1: ok`);
        assert.equal(downBucket.value.conservation, false, `${tag} ${bucket}-1: breaks conservation`);
      }
    }
  }
  assert.ok(depositedUpHits > 100 && depositedDownHits > 100, `seed=${SEED}: perturbation coverage up=${depositedUpHits} down=${depositedDownHits}`);

  // Negative & boundary error-code refusal checks
  const validLedger = makeLedger({ deposited: 10n, available: 10n, reserved: 0n, inEscrow: 0n, withdrawn: 0n, releasedToBuyers: 0n });
  const badCases = [
    ['u256+1', { ...validLedger, deposited: (MAX_U256 + 1n).toString() }, '10', 'INVALID_INPUT'],
    ['custody-u256+1', validLedger, (MAX_U256 + 1n).toString(), 'INVALID_INPUT'],
    ['79-digits', { ...validLedger, deposited: '1' + '0'.repeat(78) }, '10', 'LIMIT_EXCEEDED'],
    ['leading-zero', { ...validLedger, deposited: '01' }, '10', 'INVALID_INPUT'],
    ['negative', { ...validLedger, available: '-1' }, '10', 'INVALID_INPUT'],
    ['version-2', { ...validLedger, version: 2 }, '10', 'UNSUPPORTED_VERSION'],
    ['zero-maker', { ...validLedger, maker: '0x' + '0'.repeat(40) }, '10', 'INVALID_INPUT'],
  ];
  for (const [label, ledger, custody, code] of badCases) {
    const res = inspectVaultAccounting(ledger, custody);
    assert.equal(res.ok, false, `seed=${SEED} bad=${label}: fails`);
    assert.equal(res.error.code, code, `seed=${SEED} bad=${label}: expected ${code}`);
  }
});

test('liquidity PBT: createLiquidityReference stateful campaign conservation, solvency, revision atomicity, and terminal gates', () => {
  const next = mulberry32(SEED ^ 0x55aa55aa);
  const baseOptions = {
    domainId: 'p2p-liquidity-pbt-v1',
    maker: MAKER,
    assetId: 'evm:31337:erc20:0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    networkId: '31337',
    deploymentId: 'escrow-v1',
  };

  const stats = {
    depositOk: 0,
    reserveOk: 0,
    reserveOverdrawPos: 0,
    consumeOk: 0,
    cancelOk: 0,
    expireOk: 0,
    refundOk: 0,
    releaseOk: 0,
    shortRefundRefused: 0,
    dupSettleRefused: 0,
    withdrawOk: 0,
    withdrawOver: 0,
    withdrawZeroSafe: 0,
    revertedOk: 0,
  };

  for (let campaign = 0; campaign < 15; campaign++) {
    let active = true;
    let chainTime = 1_700_000_000n;
    const refRes = createLiquidityReference(baseOptions, {
      readContext: () => ({ active, chainTimeSeconds: chainTime.toString() }),
    });
    assert.equal(refRes.ok, true, `seed=${SEED} campaign=${campaign}: create ok`);
    const ref = refRes.value;

    // Independent shadow accounting model
    let revision = 0;
    let deposited = 0n;
    let available = 0n;
    let reserved = 0n;
    let inEscrow = 0n;
    let withdrawn = 0n;
    let releasedToBuyers = 0n;
    let custody = 0n;
    let quoteSeq = 0;
    const quotes = new Map(); // quoteId -> { quote, state, settlement }

    const verifyView = (view, tag) => {
      assert.equal(Object.isFrozen(view), true, `${tag}: view frozen`);
      assert.equal(Object.isFrozen(view.ledger), true, `${tag}: ledger frozen`);
      assert.equal(view.diagnosticOnly, true, `${tag}: diagnosticOnly`);
      assert.equal(view.economicAuthority, false, `${tag}: economicAuthority`);
      assert.equal(view.nativeReservationStatus, 'unavailable', `${tag}: nativeReservationStatus`);
      assert.equal(view.revision, revision, `${tag}: revision`);
      assert.equal(view.ledger.deposited, deposited.toString(), `${tag}: deposited`);
      assert.equal(view.ledger.available, available.toString(), `${tag}: available`);
      assert.equal(view.ledger.reserved, reserved.toString(), `${tag}: reserved`);
      assert.equal(view.ledger.inEscrow, inEscrow.toString(), `${tag}: inEscrow`);
      assert.equal(view.ledger.withdrawn, withdrawn.toString(), `${tag}: withdrawn`);
      assert.equal(view.ledger.releasedToBuyers, releasedToBuyers.toString(), `${tag}: releasedToBuyers`);
      assert.equal(view.accounting.custodyBalance, custody.toString(), `${tag}: custody`);
      assert.equal(view.accounting.conservation, true, `${tag}: conservation true`);
      assert.equal(available + reserved + inEscrow + withdrawn + releasedToBuyers, deposited, `${tag}: shadow conservation`);

      const expectedSolvent = custody >= available + reserved;
      assert.equal(view.accounting.solvent, expectedSolvent, `${tag}: solvent`);
      assert.equal(view.health, expectedSolvent ? 'consistent' : 'insolvent', `${tag}: health`);

      let reservedSum = 0n;
      let escrowSum = 0n;
      for (const entry of quotes.values()) {
        const p = BigInt(entry.quote.principal);
        if (entry.state === 'reserved') reservedSum += p;
        if (entry.state === 'consumed' && entry.settlement === 'none') escrowSum += p;
      }
      assert.equal(reservedSum, reserved, `${tag}: reserved sum`);
      assert.equal(escrowSum, inEscrow, `${tag}: inEscrow sum`);
      assert.equal(view.reservations.length, quotes.size, `${tag}: reservations count`);
    };

    const makeQuote = (principal, ttlSeconds) => {
      quoteSeq++;
      return {
        quoteId: `q-${campaign}-${quoteSeq}`,
        maker: MAKER,
        taker: TAKER,
        binding: {
          chain: 'evm',
          networkId: baseOptions.networkId,
          deploymentId: baseOptions.deploymentId,
          tradeId: randomHex32(next),
        },
        termsHash: randomHex32(next),
        assetId: baseOptions.assetId,
        principal: principal.toString(),
        fee: '0',
        nonce: `n-${campaign}-${quoteSeq}`,
        expiresAtSeconds: (chainTime + BigInt(ttlSeconds)).toString(),
      };
    };

    verifyView(ref.view(), `seed=${SEED} campaign=${campaign} init`);

    for (let step = 0; step < 35; step++) {
      const tag = `seed=${SEED} campaign=${campaign} step=${step}`;
      chainTime += BigInt(randomInt(next, 25));
      const solvent = custody >= available + reserved;
      const op = step === 0 ? 0 : randomInt(next, 10);

      if (op === 0) {
        // Deposit (step === 0 always funds the campaign cleanly)
        const amount = randomBigIntBits(next, 64) + 2n;
        if (step > 0 && step % 7 === 0) {
          // Unauthorized deposit actor
          const bad = ref.apply({ kind: 'deposit', actor: OTHER, amount: amount.toString(), received: amount.toString() });
          assert.equal(bad.ok, false, `${tag}: non-maker deposit refused`);
          assert.equal(bad.error.code, solvent ? 'UNAUTHORIZED' : 'INTEGRITY_FAILURE', `${tag}: non-maker deposit code`);
        } else if (step > 0 && step % 11 === 0) {
          // Fee-on-transfer / short receipt refused
          const bad = ref.apply({ kind: 'deposit', actor: MAKER, amount: amount.toString(), received: (amount - 1n).toString() });
          assert.equal(bad.ok, false, `${tag}: short receipt deposit refused`);
          assert.equal(bad.error.code, 'INTEGRITY_FAILURE', `${tag}: short receipt INTEGRITY_FAILURE`);
        } else {
          const res = ref.apply({ kind: 'deposit', actor: MAKER, amount: amount.toString(), received: amount.toString() });
          if (solvent) {
            assert.equal(res.ok, true, `${tag}: deposit ok`);
            stats.depositOk++;
            revision++;
            deposited += amount;
            available += amount;
            custody += amount;
            verifyView(res.value, `${tag} deposit`);
          } else {
            assert.equal(res.ok, false, `${tag}: insolvent deposit refused`);
            assert.equal(res.error.code, 'INTEGRITY_FAILURE', `${tag}: insolvent deposit code`);
          }
        }
      } else if (op === 1) {
        // Donation increases custody without changing deposited
        const amount = randomBigIntBits(next, 48) + 1n;
        const res = ref.apply({ kind: 'donation', amount: amount.toString() });
        assert.equal(res.ok, true, `${tag}: donation ok`);
        revision++;
        custody += amount;
        verifyView(res.value, `${tag} donation`);
      } else if (op === 2 || op === 3) {
        // Reserve (valid or positive-balance overdraw available + 1n)
        const wantPosOverdraw = available > 0n && available < MAX_U256 && randomInt(next, 4) === 0;
        const principal = wantPosOverdraw
          ? available + 1n
          : available > 1n
            ? (randomBigIntBits(next, 64) % (available - 1n)) + 2n
            : available === 1n
              ? 1n
              : 100n;
        const quote = makeQuote(principal, 10 + randomInt(next, 100));
        const obs = ref.observeQuote(quote);
        assert.equal(obs.ok, true, `${tag}: observeQuote ok`);
        assert.equal(obs.value.simulatedState, 'unreserved', `${tag}: observeQuote state`);
        const res = ref.apply({ kind: 'reserve', actor: TAKER, quote, outcome: 'applied' });
        if (!solvent) {
          assert.equal(res.ok, false, `${tag}: insolvent reserve refused`);
          assert.equal(res.error.code, 'INTEGRITY_FAILURE', `${tag}: insolvent reserve code`);
        } else if (principal <= available) {
          assert.equal(res.ok, true, `${tag}: reserve ok`);
          stats.reserveOk++;
          revision++;
          available -= principal;
          reserved += principal;
          quotes.set(quote.quoteId, { quote, state: 'reserved', settlement: 'none' });
          verifyView(res.value, `${tag} reserve`);
          // Duplicate quoteId refusal
          const dup = ref.apply({ kind: 'reserve', actor: TAKER, quote, outcome: 'applied' });
          assert.equal(dup.ok, false, `${tag}: duplicate reserve refused`);
          assert.equal(dup.error.code, 'CONFLICT', `${tag}: duplicate reserve CONFLICT`);
        } else {
          if (wantPosOverdraw) stats.reserveOverdrawPos++;
          assert.equal(res.ok, false, `${tag}: overdraw reserve refused`);
          assert.equal(res.error.code, 'CONFLICT', `${tag}: overdraw reserve CONFLICT`);
        }
      } else if (op === 4) {
        // Consume a reserved quote
        const reservedEntries = [...quotes.values()].filter(e => e.state === 'reserved');
        if (reservedEntries.length > 0) {
          const entry = reservedEntries[randomInt(next, reservedEntries.length - 1)];
          const principal = BigInt(entry.quote.principal);
          const expired = chainTime >= BigInt(entry.quote.expiresAtSeconds);
          const res = ref.apply({
            kind: 'consume',
            actor: TAKER,
            quoteId: entry.quote.quoteId,
            termsHash: entry.quote.termsHash,
            amount: entry.quote.principal,
            outcome: 'applied',
          });
          if (!solvent) {
            assert.equal(res.ok, false, `${tag}: insolvent consume refused`);
            assert.equal(res.error.code, 'INTEGRITY_FAILURE', `${tag}: insolvent consume code`);
          } else if (expired) {
            assert.equal(res.ok, false, `${tag}: expired consume refused`);
            assert.equal(res.error.code, 'EXPIRED', `${tag}: expired consume EXPIRED`);
          } else {
            assert.equal(res.ok, true, `${tag}: consume ok`);
            stats.consumeOk++;
            revision++;
            reserved -= principal;
            inEscrow += principal;
            custody -= principal;
            entry.state = 'consumed';
            verifyView(res.value, `${tag} consume`);
          }
        }
      } else if (op === 5) {
        // Cancel a reserved quote
        const reservedEntries = [...quotes.values()].filter(e => e.state === 'reserved');
        if (reservedEntries.length > 0) {
          const entry = reservedEntries[randomInt(next, reservedEntries.length - 1)];
          const principal = BigInt(entry.quote.principal);
          const res = ref.apply({ kind: 'cancel', actor: MAKER, quoteId: entry.quote.quoteId });
          assert.equal(res.ok, true, `${tag}: cancel ok`);
          stats.cancelOk++;
          revision++;
          reserved -= principal;
          available += principal;
          entry.state = 'cancelled';
          verifyView(res.value, `${tag} cancel`);
        }
      } else if (op === 6) {
        // Expire a reserved quote (or test premature expiry refusal)
        const reservedEntries = [...quotes.values()].filter(e => e.state === 'reserved');
        if (reservedEntries.length > 0) {
          const entry = reservedEntries[randomInt(next, reservedEntries.length - 1)];
          const principal = BigInt(entry.quote.principal);
          const res = ref.apply({ kind: 'expire', quoteId: entry.quote.quoteId });
          if (chainTime >= BigInt(entry.quote.expiresAtSeconds)) {
            assert.equal(res.ok, true, `${tag}: expire ok`);
            stats.expireOk++;
            revision++;
            reserved -= principal;
            available += principal;
            entry.state = 'expired';
            verifyView(res.value, `${tag} expire`);
          } else {
            assert.equal(res.ok, false, `${tag}: premature expire refused`);
            assert.equal(res.error.code, 'CONFLICT', `${tag}: premature expire CONFLICT`);
          }
        }
      } else if (op === 7) {
        // Refund or release a consumed unsettled quote (+ short refund & duplicate settlement refusals)
        const consumedEntries = [...quotes.values()].filter(e => e.state === 'consumed' && e.settlement === 'none');
        if (consumedEntries.length > 0) {
          const entry = consumedEntries[randomInt(next, consumedEntries.length - 1)];
          const principal = BigInt(entry.quote.principal);
          if (randomInt(next, 1) === 0) {
            if (principal > 1n) {
              const shortRef = ref.apply({ kind: 'refund', quoteId: entry.quote.quoteId, returned: (principal - 1n).toString() });
              assert.equal(shortRef.ok, false, `${tag}: short refund refused`);
              assert.equal(shortRef.error.code, 'INTEGRITY_FAILURE', `${tag}: short refund INTEGRITY_FAILURE`);
              stats.shortRefundRefused++;
            }
            const res = ref.apply({ kind: 'refund', quoteId: entry.quote.quoteId, returned: entry.quote.principal });
            assert.equal(res.ok, true, `${tag}: refund ok`);
            stats.refundOk++;
            revision++;
            inEscrow -= principal;
            available += principal;
            custody += principal;
            entry.settlement = 'refunded';
            verifyView(res.value, `${tag} refund`);
          } else {
            const res = ref.apply({ kind: 'release', quoteId: entry.quote.quoteId });
            assert.equal(res.ok, true, `${tag}: release ok`);
            stats.releaseOk++;
            revision++;
            inEscrow -= principal;
            releasedToBuyers += principal;
            entry.settlement = 'released';
            verifyView(res.value, `${tag} release`);
          }
          // Duplicate settlement refusal (both refund and release must fail CONFLICT)
          const dupRefund = ref.apply({ kind: 'refund', quoteId: entry.quote.quoteId, returned: entry.quote.principal });
          assert.equal(dupRefund.ok, false, `${tag}: duplicate refund refused`);
          assert.equal(dupRefund.error.code, 'CONFLICT', `${tag}: duplicate refund CONFLICT`);
          const dupRelease = ref.apply({ kind: 'release', quoteId: entry.quote.quoteId });
          assert.equal(dupRelease.ok, false, `${tag}: duplicate release refused`);
          assert.equal(dupRelease.error.code, 'CONFLICT', `${tag}: duplicate release CONFLICT`);
          stats.dupSettleRefused++;
        }
      } else if (op === 8) {
        // Withdraw within safeAvailableWithdrawal, over safeAvailableWithdrawal, or when safe === 0n
        const free = custody > reserved ? custody - reserved : 0n;
        const safe = free < available ? free : available;
        if (safe === 0n) {
          const zeroSafe = ref.apply({ kind: 'withdraw', actor: MAKER, amount: '1', outcome: 'applied' });
          assert.equal(zeroSafe.ok, false, `${tag}: withdraw when safe=0 refused`);
          assert.equal(zeroSafe.error.code, 'CONFLICT', `${tag}: withdraw when safe=0 CONFLICT`);
          stats.withdrawZeroSafe++;
        } else {
          const over = randomInt(next, 3) === 0;
          const amount = over ? safe + 1n : (randomBigIntBits(next, 64) % safe) + 1n;
          const res = ref.apply({ kind: 'withdraw', actor: MAKER, amount: amount.toString(), outcome: 'applied' });
          if (over) {
            stats.withdrawOver++;
            assert.equal(res.ok, false, `${tag}: over-safe withdraw refused`);
            assert.equal(res.error.code, 'CONFLICT', `${tag}: over-safe withdraw CONFLICT`);
          } else {
            stats.withdrawOk++;
            assert.equal(res.ok, true, `${tag}: safe withdraw ok`);
            revision++;
            available -= amount;
            withdrawn += amount;
            custody -= amount;
            verifyView(res.value, `${tag} withdraw`);
          }
        }
      } else if (op === 9) {
        // Observe custody drop/recovery (exercises insolvent health + zero-safe withdraw + recovery)
        const nextCustody = randomInt(next, 1) === 0
          ? (available + reserved)
          : (reserved > 0n ? reserved : 0n);
        const res = ref.apply({ kind: 'observe-custody', balance: nextCustody.toString() });
        assert.equal(res.ok, true, `${tag}: observe-custody ok`);
        revision++;
        custody = nextCustody;
        verifyView(res.value, `${tag} observe-custody`);
      } else {
        // Reverted withdraw leaves state & revision completely unchanged
        if (available > 0n && custody >= available + reserved) {
          const res = ref.apply({ kind: 'withdraw', actor: MAKER, amount: '1', outcome: 'reverted' });
          assert.equal(res.ok, false, `${tag}: reverted withdraw fails`);
          assert.equal(res.error.code, 'UNAVAILABLE', `${tag}: reverted withdraw UNAVAILABLE`);
          stats.revertedOk++;
        }
      }

      verifyView(ref.view(), `${tag} post`);
    }

    // Ambiguous outcome / reorg records pendingSimulationAction & increments revision, then locks further mutation
    const reorg = ref.apply({ kind: 'reorg' });
    assert.equal(reorg.ok, false, `seed=${SEED} campaign=${campaign}: reorg returns BROADCAST_UNKNOWN`);
    assert.equal(reorg.error.code, 'BROADCAST_UNKNOWN', `seed=${SEED} campaign=${campaign}: reorg code`);
    const reorgView = ref.view();
    assert.equal(reorgView.health, 'reconciliation-required', `seed=${SEED} campaign=${campaign}: reconciliation-required`);
    assert.equal(reorgView.pendingSimulationAction, 'reorg', `seed=${SEED} campaign=${campaign}: pendingSimulationAction === reorg`);
    assert.equal(reorgView.revision, revision + 1, `seed=${SEED} campaign=${campaign}: reorg increments revision`);

    const blocked = ref.apply({ kind: 'donation', amount: '1' });
    assert.equal(blocked.ok, false, `seed=${SEED} campaign=${campaign}: blocked during reconciliation`);
    assert.equal(blocked.error.code, 'BROADCAST_UNKNOWN', `seed=${SEED} campaign=${campaign}: blocked BROADCAST_UNKNOWN`);
    assert.equal(ref.view().revision, revision + 1, `seed=${SEED} campaign=${campaign}: blocked leaves revision unchanged`);

    ref.close();
    assert.equal(ref.view().health, 'closed', `seed=${SEED} campaign=${campaign}: closed health`);
    const afterClose = ref.apply({ kind: 'donation', amount: '1' });
    assert.equal(afterClose.ok, false, `seed=${SEED} campaign=${campaign}: after close refused`);
    assert.equal(afterClose.error.code, 'LOCKED', `seed=${SEED} campaign=${campaign}: after close LOCKED`);
  }

  // Non-vacuity coverage assertions across all 15 stateful campaigns
  for (const [metric, count] of Object.entries(stats)) {
    assert.ok(count > 0, `seed=${SEED}: non-vacuous stateful transition ${metric}=${count} must be > 0`);
  }
});
