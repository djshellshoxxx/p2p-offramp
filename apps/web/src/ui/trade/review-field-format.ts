/**
 * C07-L15-1: Exact money-decision review field formatting.
 *
 * Pure, deterministic, locale-independent formatting for high-stakes trade review screens:
 * - Arbitrary-precision BigInt base-unit decimal formatting (zero IEEE-754 floating-point conversion or rounding loss).
 * - Exact fiat minor-unit formatting with explicit 3-letter ISO-4217 currency codes (never ambiguous symbols).
 * - Unambiguous absolute UTC timestamps (`YYYY-MM-DD HH:MM:SS UTC` / ISO-8601 Z) paired with exact relative durations,
 *   computed via pure BigInt Gregorian calendar arithmetic with zero local-timezone ambiguity.
 * - No DOM, global clock, network, or `locale/en.ts` dependencies; formatting never validates or authorizes trades.
 */

export type ReviewFieldFormatError =
  | 'INVALID_AMOUNT'
  | 'INVALID_DECIMALS'
  | 'INVALID_CURRENCY'
  | 'INVALID_SYMBOL'
  | 'INVALID_TIMESTAMP'
  | 'INVALID_OPTIONS';

export type ReviewFieldFormatResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: ReviewFieldFormatError };

export const REVIEW_FORMAT_LIMITS = Object.freeze({
  /** Maximum decimal digits for arbitrary-precision BigInt base/minor units (well beyond uint256's 78 digits). */
  maxIntegerDigits: 256,
  maxBaseUnitDecimals: 78,
  maxFiatScale: 6,
  maxSymbolLength: 24,
});

const CANONICAL_UNSIGNED = /^(0|[1-9][0-9]*)$/;
const ISO_CURRENCY = /^[A-Z]{3}$/;
const ASSET_SYMBOL = /^[A-Za-z0-9._-]{1,24}$/;
const MAX_BIGINT_AMOUNT = 10n ** BigInt(REVIEW_FORMAT_LIMITS.maxIntegerDigits) - 1n;
const U64_MAX = (1n << 64n) - 1n;

const ok = <T,>(value: T): ReviewFieldFormatResult<T> => Object.freeze({ ok: true, value });
const fail = (code: ReviewFieldFormatError): ReviewFieldFormatResult<never> => Object.freeze({ ok: false, code });

function parseExactUnsignedBigInt(input: unknown, maxValue: bigint, maxDigits: number): bigint | null {
  if (typeof input === 'bigint') {
    if (input < 0n || input > maxValue) return null;
    return input;
  }
  if (typeof input !== 'string' || input.length === 0 || input.length > maxDigits || !CANONICAL_UNSIGNED.test(input)) {
    return null;
  }
  const value = BigInt(input);
  return value > maxValue ? null : value;
}

function groupDigits(integerPart: string): string {
  if (integerPart.length <= 3) return integerPart;
  const out: string[] = [];
  let cursor = integerPart.length % 3;
  if (cursor > 0) out.push(integerPart.slice(0, cursor));
  for (; cursor < integerPart.length; cursor += 3) {
    out.push(integerPart.slice(cursor, cursor + 3));
  }
  return out.join(',');
}

function isPlainOptionsObject(input: unknown, allowedKeys: readonly string[]): input is Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return false;
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) return false;
  const keys = Reflect.ownKeys(input);
  if (keys.some(key => typeof key !== 'string' || !allowedKeys.includes(key))) return false;
  for (const key of keys as string[]) {
    const desc = Object.getOwnPropertyDescriptor(input, key);
    if (!desc || !desc.enumerable || !('value' in desc)) return false;
  }
  return true;
}

export interface FormatBaseUnitsOptions {
  readonly symbol?: string;
  readonly groupIntegerDigits?: boolean;
  /** Default true: trims exact trailing fractional zeros without ever rounding significant digits. */
  readonly trimTrailingZeros?: boolean;
  /** Minimum fractional digits to keep (0..decimals), default 0. */
  readonly minFractionDigits?: number;
}

export interface FormattedBaseUnits {
  readonly baseUnits: string;
  readonly decimals: number;
  readonly symbol: string | null;
  readonly integerPart: string;
  readonly fractionalPart: string;
  readonly exactDecimal: string;
  readonly groupedDecimal: string;
  readonly display: string;
  readonly lossless: true;
  readonly rounded: false;
}

/**
 * Formats integer base units with arbitrary BigInt precision and zero floating-point rounding loss.
 */
export function formatExactBaseUnits(
  amountBaseUnits: string | bigint,
  decimals: number,
  options?: FormatBaseUnitsOptions,
): ReviewFieldFormatResult<Readonly<FormattedBaseUnits>> {
  const amount = parseExactUnsignedBigInt(amountBaseUnits, MAX_BIGINT_AMOUNT, REVIEW_FORMAT_LIMITS.maxIntegerDigits);
  if (amount === null) return fail('INVALID_AMOUNT');
  if (typeof decimals !== 'number' || !Number.isInteger(decimals) || decimals < 0 || decimals > REVIEW_FORMAT_LIMITS.maxBaseUnitDecimals) {
    return fail('INVALID_DECIMALS');
  }

  let symbol: string | null = null;
  let groupIntegerDigits = false;
  let trimTrailingZeros = true;
  let minFractionDigits = 0;

  if (options !== undefined) {
    if (!isPlainOptionsObject(options, ['symbol', 'groupIntegerDigits', 'trimTrailingZeros', 'minFractionDigits'])) {
      return fail('INVALID_OPTIONS');
    }
    if (options.symbol !== undefined) {
      if (typeof options.symbol !== 'string' || !ASSET_SYMBOL.test(options.symbol)) return fail('INVALID_SYMBOL');
      symbol = options.symbol;
    }
    if (options.groupIntegerDigits !== undefined) {
      if (typeof options.groupIntegerDigits !== 'boolean') return fail('INVALID_OPTIONS');
      groupIntegerDigits = options.groupIntegerDigits;
    }
    if (options.trimTrailingZeros !== undefined) {
      if (typeof options.trimTrailingZeros !== 'boolean') return fail('INVALID_OPTIONS');
      trimTrailingZeros = options.trimTrailingZeros;
    }
    if (options.minFractionDigits !== undefined) {
      if (typeof options.minFractionDigits !== 'number' || !Number.isInteger(options.minFractionDigits) ||
          options.minFractionDigits < 0 || options.minFractionDigits > decimals) {
        return fail('INVALID_OPTIONS');
      }
      minFractionDigits = options.minFractionDigits;
    }
  }

  const baseUnits = amount.toString();
  let integerPart: string;
  let fractionalPart = '';
  if (decimals === 0) {
    integerPart = baseUnits;
  } else {
    const padded = baseUnits.padStart(decimals + 1, '0');
    const split = padded.length - decimals;
    integerPart = padded.slice(0, split);
    const rawFraction = padded.slice(split);
    if (trimTrailingZeros) {
      const trimmed = rawFraction.replace(/0+$/, '');
      fractionalPart = trimmed.length < minFractionDigits ? rawFraction.slice(0, minFractionDigits) : trimmed;
    } else {
      fractionalPart = rawFraction;
    }
  }

  const exactDecimal = fractionalPart === '' ? integerPart : `${integerPart}.${fractionalPart}`;
  const groupedInteger = groupDigits(integerPart);
  const groupedDecimal = fractionalPart === '' ? groupedInteger : `${groupedInteger}.${fractionalPart}`;
  const renderedNumber = groupIntegerDigits ? groupedDecimal : exactDecimal;
  const display = symbol === null ? renderedNumber : `${renderedNumber} ${symbol}`;

  return ok(Object.freeze({
    baseUnits,
    decimals,
    symbol,
    integerPart,
    fractionalPart,
    exactDecimal,
    groupedDecimal,
    display,
    lossless: true as const,
    rounded: false as const,
  }));
}

export interface FormatFiatMinorUnitsOptions {
  readonly groupIntegerDigits?: boolean;
}

export interface FormattedFiatMinorUnits {
  readonly minorUnits: string;
  readonly scale: number;
  readonly currency: string;
  readonly integerPart: string;
  readonly fractionalPart: string;
  readonly exactDecimal: string;
  readonly groupedDecimal: string;
  readonly display: string;
  readonly explicitCurrencyCode: true;
  readonly lossless: true;
  readonly rounded: false;
}

/**
 * Formats exact fiat minor units at fixed scale (0..6) with an explicit 3-letter ISO-4217 currency code.
 * Trailing minor-unit zeros are preserved so fixed-currency denominations remain unmistakable (e.g. `10.00 USD`).
 */
export function formatExactFiatMinorUnits(
  minorUnits: string | bigint,
  scale: number,
  currency: string,
  options?: FormatFiatMinorUnitsOptions,
): ReviewFieldFormatResult<Readonly<FormattedFiatMinorUnits>> {
  const amount = parseExactUnsignedBigInt(minorUnits, MAX_BIGINT_AMOUNT, REVIEW_FORMAT_LIMITS.maxIntegerDigits);
  if (amount === null) return fail('INVALID_AMOUNT');
  if (typeof scale !== 'number' || !Number.isInteger(scale) || scale < 0 || scale > REVIEW_FORMAT_LIMITS.maxFiatScale) {
    return fail('INVALID_DECIMALS');
  }
  if (typeof currency !== 'string' || !ISO_CURRENCY.test(currency)) return fail('INVALID_CURRENCY');

  let groupIntegerDigits = false;
  if (options !== undefined) {
    if (!isPlainOptionsObject(options, ['groupIntegerDigits'])) return fail('INVALID_OPTIONS');
    if (options.groupIntegerDigits !== undefined) {
      if (typeof options.groupIntegerDigits !== 'boolean') return fail('INVALID_OPTIONS');
      groupIntegerDigits = options.groupIntegerDigits;
    }
  }

  const rawUnits = amount.toString();
  const padded = rawUnits.padStart(scale + 1, '0');
  const integerPart = scale === 0 ? padded : padded.slice(0, padded.length - scale);
  const fractionalPart = scale === 0 ? '' : padded.slice(padded.length - scale);
  const exactDecimal = scale === 0 ? integerPart : `${integerPart}.${fractionalPart}`;
  const groupedInteger = groupDigits(integerPart);
  const groupedDecimal = scale === 0 ? groupedInteger : `${groupedInteger}.${fractionalPart}`;
  const rendered = groupIntegerDigits ? groupedDecimal : exactDecimal;

  return ok(Object.freeze({
    minorUnits: rawUnits,
    scale,
    currency,
    integerPart,
    fractionalPart,
    exactDecimal,
    groupedDecimal,
    display: `${rendered} ${currency}`,
    explicitCurrencyCode: true as const,
    lossless: true as const,
    rounded: false as const,
  }));
}

export interface FormattedReviewDeadline {
  readonly unixSeconds: string;
  readonly nowUnixSeconds: string;
  readonly timezone: 'UTC';
  readonly calendarRepresentable: boolean;
  /** Exact ISO-8601 UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`), or `null` when year exceeds 9999. */
  readonly isoUtc: string | null;
  /** Unambiguous absolute UTC display (`YYYY-MM-DD HH:MM:SS UTC` or `Unix <seconds> s (UTC)`). */
  readonly absoluteUtc: string;
  /** Inclusive expiry semantics matching BasicEscrow (`now >= target` is expired). */
  readonly status: 'remaining' | 'expired';
  /** Unsigned exact seconds between `target` and `now`. */
  readonly deltaSeconds: string;
  /** Signed exact `target - now` in seconds (positive when remaining, `0` at boundary, negative after expiry). */
  readonly signedRemainingSeconds: string;
  readonly relativeText: string;
  readonly combinedDisplay: string;
}

const pad2 = (value: bigint): string => value.toString().padStart(2, '0');
const pad4 = (value: bigint): string => value.toString().padStart(4, '0');

/**
 * Pure BigInt Gregorian civil-from-days conversion (Howard Hinnant's algorithm) for non-negative Unix seconds.
 * Eliminates JS Date overflow and local-timezone ambiguity.
 */
function utcPartsFromUnixSeconds(unixSeconds: bigint): {
  readonly year: bigint;
  readonly month: bigint;
  readonly day: bigint;
  readonly hour: bigint;
  readonly minute: bigint;
  readonly second: bigint;
} {
  const days = unixSeconds / 86_400n;
  const secOfDay = unixSeconds % 86_400n;
  const z = days + 719_468n;
  const era = z / 146_097n;
  const doe = z - era * 146_097n;
  const yoe = (doe - doe / 1460n + doe / 36_524n - doe / 146_096n) / 365n;
  const y = yoe + era * 400n;
  const doy = doe - (365n * yoe + yoe / 4n - yoe / 100n);
  const mp = (5n * doy + 2n) / 153n;
  const day = doy - (153n * mp + 2n) / 5n + 1n;
  const month = mp < 10n ? mp + 3n : mp - 9n;
  const year = y + (month <= 2n ? 1n : 0n);

  const hour = secOfDay / 3600n;
  const minute = (secOfDay % 3600n) / 60n;
  const second = secOfDay % 60n;
  return { year, month, day, hour, minute, second };
}

function formatCompactDuration(totalSeconds: bigint): string {
  if (totalSeconds === 0n) return '0s';
  const units: readonly (readonly [bigint, string])[] = [
    [86_400n, 'd'],
    [3600n, 'h'],
    [60n, 'm'],
    [1n, 's'],
  ];
  let rest = totalSeconds;
  const parts: string[] = [];
  for (const [unitSize, suffix] of units) {
    const count = rest / unitSize;
    rest %= unitSize;
    if (count > 0n) parts.push(`${count.toString()}${suffix}`);
  }
  return parts.join(' ');
}

/**
 * Formats a deadline with BOTH an unambiguous absolute UTC timestamp and an exact relative duration.
 * Expiry boundary is inclusive (`nowSeconds >= targetSeconds` -> `'expired'`), matching BasicEscrow.sol.
 */
export function formatReviewDeadline(
  targetSeconds: string | bigint,
  nowSeconds: string | bigint,
): ReviewFieldFormatResult<Readonly<FormattedReviewDeadline>> {
  const target = parseExactUnsignedBigInt(targetSeconds, U64_MAX, 20);
  const now = parseExactUnsignedBigInt(nowSeconds, U64_MAX, 20);
  if (target === null || now === null) return fail('INVALID_TIMESTAMP');

  const parts = utcPartsFromUnixSeconds(target);
  const calendarRepresentable = parts.year <= 9999n;
  const isoUtc = calendarRepresentable
    ? `${pad4(parts.year)}-${pad2(parts.month)}-${pad2(parts.day)}T${pad2(parts.hour)}:${pad2(parts.minute)}:${pad2(parts.second)}Z`
    : null;
  const absoluteUtc = calendarRepresentable
    ? `${pad4(parts.year)}-${pad2(parts.month)}-${pad2(parts.day)} ${pad2(parts.hour)}:${pad2(parts.minute)}:${pad2(parts.second)} UTC`
    : `Unix ${target.toString()} s (UTC)`;

  const expired = now >= target;
  const delta = expired ? now - target : target - now;
  const signedRemaining = target - now;
  const durationText = formatCompactDuration(delta);
  const relativeText = expired ? `expired ${durationText} ago` : `in ${durationText}`;
  const combinedDisplay = `${absoluteUtc} (${relativeText})`;

  return ok(Object.freeze({
    unixSeconds: target.toString(),
    nowUnixSeconds: now.toString(),
    timezone: 'UTC' as const,
    calendarRepresentable,
    isoUtc,
    absoluteUtc,
    status: expired ? ('expired' as const) : ('remaining' as const),
    deltaSeconds: delta.toString(),
    signedRemainingSeconds: signedRemaining.toString(),
    relativeText,
    combinedDisplay,
  }));
}

export interface FormatReviewMoneyFieldsInput {
  readonly amountBaseUnits: string | bigint;
  readonly assetDecimals: number;
  readonly assetSymbol: string;
  readonly fiatMinorUnits: string | bigint;
  readonly fiatScale: number;
  readonly fiatCurrency: string;
  readonly acceptBeforeSeconds: string | bigint;
  readonly escrowExpirySeconds: string | bigint;
  readonly nowSeconds: string | bigint;
  readonly groupIntegerDigits?: boolean;
}

export interface FormattedReviewMoneyFields {
  readonly cryptoAmount: Readonly<FormattedBaseUnits>;
  readonly fiatAmount: Readonly<FormattedFiatMinorUnits>;
  readonly acceptBefore: Readonly<FormattedReviewDeadline>;
  readonly escrowExpiry: Readonly<FormattedReviewDeadline>;
}

/**
 * Formats all four money-decision review fields (crypto principal, fiat consideration,
 * acceptance deadline, escrow expiry) atomically with lossless BigInt arithmetic and explicit UTC/ISO labels.
 */
export function formatReviewMoneyFields(
  input: FormatReviewMoneyFieldsInput,
): ReviewFieldFormatResult<Readonly<FormattedReviewMoneyFields>> {
  if (!isPlainOptionsObject(input, [
    'amountBaseUnits', 'assetDecimals', 'assetSymbol',
    'fiatMinorUnits', 'fiatScale', 'fiatCurrency',
    'acceptBeforeSeconds', 'escrowExpirySeconds', 'nowSeconds',
    'groupIntegerDigits',
  ])) {
    return fail('INVALID_OPTIONS');
  }
  const group = input.groupIntegerDigits;
  if (group !== undefined && typeof group !== 'boolean') return fail('INVALID_OPTIONS');

  const cryptoOpts: FormatBaseUnitsOptions = {
    symbol: input.assetSymbol as string,
    ...(group !== undefined ? { groupIntegerDigits: group } : {}),
  };
  const cryptoRes = formatExactBaseUnits(
    input.amountBaseUnits as string | bigint,
    input.assetDecimals as number,
    cryptoOpts,
  );
  if (!cryptoRes.ok) return cryptoRes;

  const fiatOpts: FormatFiatMinorUnitsOptions = group !== undefined ? { groupIntegerDigits: group } : {};
  const fiatRes = formatExactFiatMinorUnits(
    input.fiatMinorUnits as string | bigint,
    input.fiatScale as number,
    input.fiatCurrency as string,
    fiatOpts,
  );
  if (!fiatRes.ok) return fiatRes;

  const acceptRes = formatReviewDeadline(
    input.acceptBeforeSeconds as string | bigint,
    input.nowSeconds as string | bigint,
  );
  if (!acceptRes.ok) return acceptRes;

  const expiryRes = formatReviewDeadline(
    input.escrowExpirySeconds as string | bigint,
    input.nowSeconds as string | bigint,
  );
  if (!expiryRes.ok) return expiryRes;

  return ok(Object.freeze({
    cryptoAmount: cryptoRes.value,
    fiatAmount: fiatRes.value,
    acceptBefore: acceptRes.value,
    escrowExpiry: expiryRes.value,
  }));
}
