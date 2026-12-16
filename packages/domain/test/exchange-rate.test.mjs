import test from 'node:test';
import assert from 'node:assert/strict';
import { effectiveRate, MAX_RATE_DECIMALS, MAX_FIAT_SCALE_FOR_RATE } from '../index.ts';

const rate = (amountBaseUnits, decimals, fiatMinorUnits, fiatScale) => effectiveRate({ amountBaseUnits, decimals, fiatMinorUnits, fiatScale });

test('exact rates keep the fiat scale and report exactness', () => {
  assert.deepEqual(rate('250000000000000000', 18, '12345', 2), { ok: true, value: { perWholeUnit: '493.80', exact: true, places: 2 } });
  assert.deepEqual(rate('1000000', 6, '100', 2), { ok: true, value: { perWholeUnit: '1.00', exact: true, places: 2 } });
  assert.deepEqual(rate('5', 0, '7', 0), { ok: true, value: { perWholeUnit: '1.4', exact: true, places: 1 } });
});

test('non-terminating rates are truncated (never rounded up), flagged inexact, with bounded extra precision', () => {
  const third = rate('3', 0, '100', 2);
  assert.equal(third.ok, true); assert.equal(third.value.perWholeUnit, '0.3333'); assert.equal(third.value.exact, false); assert.equal(third.value.places, 4);
  const tiny = rate('3', 18, '1', 2); // 0.01 fiat for 3e-18 crypto
  assert.equal(tiny.value.perWholeUnit, '3333333333333333.3333'); assert.equal(tiny.value.exact, false);
});

test('invalid inputs are refused, never coerced', () => {
  for (const args of [
    ['0', 18, '100', 2], ['-1', 18, '100', 2], ['01', 18, '100', 2], ['1e3', 18, '100', 2], [1000, 18, '100', 2],
    ['1', -1, '100', 2], ['1', 39, '100', 2], ['1', 1.5, '100', 2], ['1', 18, '', 2], ['1', 18, '1.5', 2],
    ['1', 18, '100', MAX_FIAT_SCALE_FOR_RATE + 1], ['1', 18, '100', '2'],
    [(1n << 256n).toString(), 18, '100', 2], ['1', 18, '1'.repeat(41), 2],
  ]) assert.equal(rate(...args).ok, false, JSON.stringify(args));
  assert.equal(rate('1', 18, '0', 2).ok, true, 'a zero fiat amount is representable (the terms validator decides acceptability)');
});

test('property: truncated rate times amount never exceeds the agreed fiat, and the shortfall is below one display step', () => {
  let seed = 0x2545f491;
  const next = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed >>> 0; };
  for (let round = 0; round < 3000; round++) {
    const decimals = next() % 25, fiatScale = next() % (MAX_FIAT_SCALE_FOR_RATE + 1);
    const amount = (BigInt(next()) * BigInt(next() % 1000 + 1) + 1n).toString();
    const fiat = (BigInt(next()) % 10_000_000_000n).toString();
    const result = rate(amount, decimals, fiat, fiatScale);
    assert.equal(result.ok, true);
    const { perWholeUnit, exact, places } = result.value;
    assert.ok(places >= fiatScale && places <= MAX_RATE_DECIMALS);
    const [whole, fraction = ''] = perWholeUnit.split('.');
    assert.equal(fraction.length, places);
    const rateScaled = BigInt(whole + fraction); // rate * 10^places
    // Compare in integers: rate * amount / 10^decimals vs fiat / 10^fiatScale, scaled to a common denominator.
    const left = rateScaled * BigInt(amount) * 10n ** BigInt(fiatScale);
    const right = BigInt(fiat) * 10n ** BigInt(places) * 10n ** BigInt(decimals);
    assert.ok(left <= right, 'never overstates');
    const step = BigInt(amount) * 10n ** BigInt(fiatScale);
    assert.ok(right - left < step, 'shortfall below one display step');
    assert.equal(exact, left === right);
  }
});
