/**
 * Exact effective exchange rate implied by already-agreed terms: fiat per one whole crypto unit.
 *
 * Display only. The agreement is the crypto base-unit amount and the fiat minor-unit amount; the rate is derived
 * from them and never feeds back into the agreement. Arithmetic is bigint-only (no floats). The rate is shown with at
 * least the fiat scale; if that is not exact, up to two more places are tried, and a still-inexact value is
 * TRUNCATED (never rounded up, so it cannot overstate what the buyer pays per unit) and flagged `exact: false` so the
 * interface can mark it as approximate.
 *
 * Original work for p2p-offramp; no third-party code. Dependencies: none.
 */
const NativeBigInt = BigInt;
const numberIsInteger = Number.isInteger;
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectPrototype = Object.prototype;
const reflectApply = Reflect.apply;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringSlice = String.prototype.slice;

export const MAX_FIAT_SCALE_FOR_RATE = 6; // G16 private agreement fiat scale bound
export const MAX_RATE_DECIMALS = MAX_FIAT_SCALE_FOR_RATE + 2;
const MAX_ASSET_DECIMALS = 38;
const EXTRA_PLACES = 2;
const U256_MAX = (1n << 256n) - 1n;

export interface RateInput {
  readonly amountBaseUnits: string; readonly decimals: number; readonly fiatMinorUnits: string; readonly fiatScale: number;
}
export interface EffectiveRate {
  /** Plain decimal string, `places` fractional digits, no grouping, sign or exponent. */
  readonly perWholeUnit: string;
  readonly exact: boolean;
  readonly places: number;
}
export type RateResult = { readonly ok: true; readonly value: EffectiveRate } | { readonly ok: false; readonly code: 'INVALID_RATE_INPUT' };
const refused: RateResult = objectFreeze({ ok: false as const, code: 'INVALID_RATE_INPUT' as const });

function isIndex(value: unknown, max: number): value is number {
  return typeof value === 'number' && numberIsInteger(value) && !objectIs(value, -0) && value >= 0 && value <= max;
}

function isCanonicalDecimal(value: unknown, maxDigits: number): value is string {
  if (typeof value !== 'string') return false;
  const len = value.length;
  if (len < 1 || len > maxDigits) return false;
  const first = reflectApply(stringCharCodeAt, value, [0]) as number;
  if (len === 1) return first >= 48 && first <= 57;
  if (first < 49 || first > 57) return false;
  for (let i = 1; i < len; i++) {
    const code = reflectApply(stringCharCodeAt, value, [i]) as number;
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function ownDataField(target: object, key: string): { readonly found: true; readonly value: unknown } | { readonly found: false } {
  const d = objectGetOwnPropertyDescriptor(target, key);
  if (!d || !objectHasOwn(d, 'enumerable') || d.enumerable !== true || !objectHasOwn(d, 'value')) return { found: false };
  return { found: true, value: d.value };
}

function padZeroLeft(digits: string, minLength: number): string {
  let out = digits;
  while (out.length < minLength) out = '0' + out;
  return out;
}

export function effectiveRate(input: RateInput): RateResult {
  if (typeof input !== 'object' || input === null) return refused;
  let amountBaseUnits: unknown;
  let decimals: unknown;
  let fiatMinorUnits: unknown;
  let fiatScale: unknown;
  try {
    const proto = objectGetPrototypeOf(input);
    if (proto !== objectPrototype && proto !== null) return refused;
    const f1 = ownDataField(input, 'amountBaseUnits');
    const f2 = ownDataField(input, 'decimals');
    const f3 = ownDataField(input, 'fiatMinorUnits');
    const f4 = ownDataField(input, 'fiatScale');
    if (!f1.found || !f2.found || !f3.found || !f4.found) return refused;
    amountBaseUnits = f1.value;
    decimals = f2.value;
    fiatMinorUnits = f3.value;
    fiatScale = f4.value;
  } catch {
    return refused;
  }
  if (!isCanonicalDecimal(amountBaseUnits, 78) || !isCanonicalDecimal(fiatMinorUnits, 40) ||
    !isIndex(decimals, MAX_ASSET_DECIMALS) || !isIndex(fiatScale, MAX_FIAT_SCALE_FOR_RATE)) return refused;
  const amount = NativeBigInt(amountBaseUnits);
  if (amount === 0n || amount > U256_MAX) return refused;
  // rate = (fiat / 10^fiatScale) / (amount / 10^decimals) = fiat * 10^decimals / (amount * 10^fiatScale)
  const numerator = NativeBigInt(fiatMinorUnits) * 10n ** NativeBigInt(decimals);
  const denominator = amount * 10n ** NativeBigInt(fiatScale);
  let places = fiatScale, scaled = 0n, exact = false;
  for (; places <= fiatScale + EXTRA_PLACES; places++) {
    const shifted = numerator * 10n ** NativeBigInt(places);
    scaled = shifted / denominator; exact = shifted % denominator === 0n;
    if (exact) break;
  }
  if (!exact) places = fiatScale + EXTRA_PLACES;
  // Primitive BigInt string coercion uses intrinsic BigInt::toString(x, 10) without BigInt.prototype.toString.
  const digits = padZeroLeft('' + scaled, places + 1);
  const perWholeUnit = places === 0
    ? digits
    : `${reflectApply(stringSlice, digits, [0, digits.length - places]) as string}.${reflectApply(stringSlice, digits, [digits.length - places]) as string}`;
  return objectFreeze({ ok: true as const, value: objectFreeze({ perWholeUnit, exact, places }) });
}
