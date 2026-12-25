import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  formatExactBaseUnits,
  formatExactFiatMinorUnits,
  formatReviewDeadline,
  formatReviewMoneyFields,
} from '../src/ui/trade/review-field-format.ts';

const U256_MAX = (1n << 256n) - 1n;
const U64_MAX = (1n << 64n) - 1n;

const ok = res => {
  assert.equal(res.ok, true, JSON.stringify(res));
  return res.value;
};

test('formatExactBaseUnits preserves arbitrary BigInt precision with zero floating-point rounding loss', () => {
  // IEEE-754 double cannot distinguish 9007199254740992 vs 9007199254740993 or 10^18 + 1 wei
  const beyondSafeInt = ok(formatExactBaseUnits('9007199254740993', 6, { symbol: 'USDC', groupIntegerDigits: true }));
  assert.equal(beyondSafeInt.exactDecimal, '9007199254.740993');
  assert.equal(beyondSafeInt.groupedDecimal, '9,007,199,254.740993');
  assert.equal(beyondSafeInt.display, '9,007,199,254.740993 USDC');
  assert.equal(beyondSafeInt.lossless, true);
  assert.equal(beyondSafeInt.rounded, false);

  const oneEthPlusOneWei = ok(formatExactBaseUnits(1000000000000000001n, 18, { symbol: 'ETH' }));
  assert.equal(oneEthPlusOneWei.exactDecimal, '1.000000000000000001');
  assert.equal(oneEthPlusOneWei.display, '1.000000000000000001 ETH');

  // Tiny value never uses scientific notation
  assert.equal(ok(formatExactBaseUnits('1', 18)).exactDecimal, '0.000000000000000001');
  assert.equal(ok(formatExactBaseUnits('0', 18)).exactDecimal, '0');
  assert.equal(ok(formatExactBaseUnits('0', 18, { minFractionDigits: 2 })).exactDecimal, '0.00');
  assert.equal(ok(formatExactBaseUnits('1500000', 6, { trimTrailingZeros: false })).exactDecimal, '1.500000');
  assert.equal(ok(formatExactBaseUnits('1500000', 6, { trimTrailingZeros: true })).exactDecimal, '1.5');
  assert.equal(ok(formatExactBaseUnits('1500000', 6, { trimTrailingZeros: true, minFractionDigits: 2 })).exactDecimal, '1.50');

  // Full uint256.max exact decimal
  assert.equal(
    ok(formatExactBaseUnits(U256_MAX, 18)).exactDecimal,
    '115792089237316195423570985008687907853269984665640564039457.584007913129639935',
  );

  // Arbitrary 120-digit BigInt well beyond uint256
  const huge = `${'9'.repeat(90)}${'1'.repeat(29)}7`;
  const hugeRes = ok(formatExactBaseUnits(huge, 30));
  assert.equal(hugeRes.exactDecimal, `${'9'.repeat(90)}.${'1'.repeat(29)}7`);

  // Invalid inputs fail closed
  for (const bad of ['', '01', '-1', -1n, '1.5', '1e18', ' 1', '9'.repeat(257), 100, null]) {
    assert.deepEqual(formatExactBaseUnits(bad, 18), { ok: false, code: 'INVALID_AMOUNT' }, String(bad));
  }
  for (const badDec of [-1, 79, 1.5, NaN, Infinity, '18']) {
    assert.deepEqual(formatExactBaseUnits('1', badDec), { ok: false, code: 'INVALID_DECIMALS' }, String(badDec));
  }
  assert.deepEqual(formatExactBaseUnits('1', 6, { symbol: 'BAD SYMBOL!' }), { ok: false, code: 'INVALID_SYMBOL' });
  assert.deepEqual(formatExactBaseUnits('1', 6, { minFractionDigits: 7 }), { ok: false, code: 'INVALID_OPTIONS' });
});

test('formatExactFiatMinorUnits enforces explicit ISO-4217 currency codes and lossless minor-unit scale', () => {
  assert.equal(ok(formatExactFiatMinorUnits('12345', 2, 'USD')).display, '123.45 USD');
  assert.equal(ok(formatExactFiatMinorUnits('1234500', 2, 'CAD', { groupIntegerDigits: true })).display, '12,345.00 CAD');
  assert.equal(ok(formatExactFiatMinorUnits('5', 2, 'EUR')).display, '0.05 EUR');
  assert.equal(ok(formatExactFiatMinorUnits('0', 2, 'GBP')).display, '0.00 GBP');
  assert.equal(ok(formatExactFiatMinorUnits('700', 0, 'JPY')).display, '700 JPY');
  assert.equal(ok(formatExactFiatMinorUnits(9007199254740993n, 2, 'USD')).display, '90071992547409.93 USD');
  assert.equal(ok(formatExactFiatMinorUnits('1000001', 6, 'BHD')).display, '1.000001 BHD');
  assert.equal(ok(formatExactFiatMinorUnits('100', 2, 'USD')).explicitCurrencyCode, true);

  for (const badCur of ['$', '€', 'usd', 'US', 'USDT', 'US1', '', null]) {
    assert.deepEqual(formatExactFiatMinorUnits('100', 2, badCur), { ok: false, code: 'INVALID_CURRENCY' }, String(badCur));
  }
  assert.deepEqual(formatExactFiatMinorUnits('100', 7, 'USD'), { ok: false, code: 'INVALID_DECIMALS' });
  assert.deepEqual(formatExactFiatMinorUnits('0100', 2, 'USD'), { ok: false, code: 'INVALID_AMOUNT' });
});

test('formatReviewDeadline matches Gregorian UTC calendar exactly across leap years, centuries, Y2038, and u64 boundaries', () => {
  // Cross-check pure BigInt calendar arithmetic against JS Date.toISOString() for representable UTC epochs
  const epochs = [
    0n,                 // 1970-01-01T00:00:00Z
    68256000n,          // 1972-02-29T00:00:00Z (leap year)
    951782400n,         // 2000-02-29T00:00:00Z (400-year leap century)
    1709251199n,        // 2024-02-29T23:59:59Z (leap year)
    1798168809n,        // 2026-12-25T03:20:09Z
    2147483647n,        // 2038-01-19T03:14:07Z (signed 32-bit max)
    2147483648n,        // 2038-01-19T03:14:08Z (post-Y2038)
    4107542399n,        // 2100-02-28T23:59:59Z (non-leap century)
    4107542400n,        // 2100-03-01T00:00:00Z (next second skips Feb 29)
    13574630400n,       // 2400-02-29T00:00:00Z (400-year leap century)
    253402300799n,      // 9999-12-31T23:59:59Z (max 4-digit ISO year)
  ];
  for (const ts of epochs) {
    const formatted = ok(formatReviewDeadline(ts, 0n));
    const expectedIso = new Date(Number(ts) * 1000).toISOString().replace('.000Z', 'Z');
    assert.equal(formatted.isoUtc, expectedIso, `mismatch for ${ts}`);
    assert.equal(formatted.absoluteUtc, `${expectedIso.slice(0, 10)} ${expectedIso.slice(11, 19)} UTC`);
    assert.equal(formatted.timezone, 'UTC');
    assert.equal(formatted.calendarRepresentable, true);
  }

  // Exact remaining / inclusive expiry boundary semantics
  const remaining = ok(formatReviewDeadline('1798258870', '1798168809')); // +90061s = 1d 1h 1m 1s
  assert.equal(remaining.status, 'remaining');
  assert.equal(remaining.deltaSeconds, '90061');
  assert.equal(remaining.signedRemainingSeconds, '90061');
  assert.equal(remaining.relativeText, 'in 1d 1h 1m 1s');
  assert.equal(remaining.combinedDisplay, '2026-12-26 04:21:10 UTC (in 1d 1h 1m 1s)');

  const atBoundary = ok(formatReviewDeadline('1798168809', '1798168809'));
  assert.equal(atBoundary.status, 'expired');
  assert.equal(atBoundary.deltaSeconds, '0');
  assert.equal(atBoundary.signedRemainingSeconds, '0');
  assert.equal(atBoundary.relativeText, 'expired 0s ago');
  assert.equal(atBoundary.combinedDisplay, '2026-12-25 03:20:09 UTC (expired 0s ago)');

  const past = ok(formatReviewDeadline('1798168809', '1798172529')); // 3720s = 1h 2m ago
  assert.equal(past.status, 'expired');
  assert.equal(past.deltaSeconds, '3720');
  assert.equal(past.signedRemainingSeconds, '-3720');
  assert.equal(past.relativeText, 'expired 1h 2m ago');
  assert.equal(past.combinedDisplay, '2026-12-25 03:20:09 UTC (expired 1h 2m ago)');

  // Huge u64 value beyond year 9999 degrades cleanly without Invalid Date
  const u64MaxFormatted = ok(formatReviewDeadline(U64_MAX, '0'));
  assert.equal(u64MaxFormatted.calendarRepresentable, false);
  assert.equal(u64MaxFormatted.isoUtc, null);
  assert.equal(u64MaxFormatted.absoluteUtc, `Unix ${U64_MAX.toString()} s (UTC)`);
  assert.equal(u64MaxFormatted.status, 'remaining');

  // Invalid timestamps rejected
  for (const bad of ['', '01', '-1', -1n, `${1n << 64n}`, '1.5', 123, null]) {
    assert.deepEqual(formatReviewDeadline(bad, '0'), { ok: false, code: 'INVALID_TIMESTAMP' }, String(bad));
    assert.deepEqual(formatReviewDeadline('100', bad), { ok: false, code: 'INVALID_TIMESTAMP' }, String(bad));
  }
});

test('formatReviewMoneyFields formats complete review payload atomically with zero locale/en.ts dependency', async () => {
  const fields = ok(formatReviewMoneyFields({
    amountBaseUnits: '1500000000000000001',
    assetDecimals: 18,
    assetSymbol: 'ETH',
    fiatMinorUnits: '425050',
    fiatScale: 2,
    fiatCurrency: 'USD',
    acceptBeforeSeconds: '1798172409',
    escrowExpirySeconds: '1798176009',
    nowSeconds: '1798168809',
    groupIntegerDigits: true,
  }));
  assert.equal(fields.cryptoAmount.display, '1.500000000000000001 ETH');
  assert.equal(fields.fiatAmount.display, '4,250.50 USD');
  assert.equal(fields.acceptBefore.combinedDisplay, '2026-12-25 04:20:09 UTC (in 1h)');
  assert.equal(fields.escrowExpiry.combinedDisplay, '2026-12-25 05:20:09 UTC (in 2h)');
  assert.equal(Object.isFrozen(fields), true);

  // Rejects unknown fields or invalid subfields
  assert.deepEqual(
    formatReviewMoneyFields({
      amountBaseUnits: '100', assetDecimals: 6, assetSymbol: 'USDC',
      fiatMinorUnits: '100', fiatScale: 2, fiatCurrency: 'usd',
      acceptBeforeSeconds: '1000', escrowExpirySeconds: '3600', nowSeconds: '500',
    }),
    { ok: false, code: 'INVALID_CURRENCY' },
  );

  // Confirm review-field-format.ts stays completely decoupled from locale/en.ts
  const source = await readFile(new URL('../src/ui/trade/review-field-format.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\b(?:import|export)\b[^;\n]*locale\/(?:en|runtime)\.ts/);
});
