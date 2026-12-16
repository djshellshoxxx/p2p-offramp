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
export const MAX_FIAT_SCALE_FOR_RATE = 6; // G16 private agreement fiat scale bound
export const MAX_RATE_DECIMALS = MAX_FIAT_SCALE_FOR_RATE + 2;
const MAX_ASSET_DECIMALS = 38;
const EXTRA_PLACES = 2;
const U256_MAX = (1n << 256n) - 1n;
const CANONICAL_WIDE = /^(?:0|[1-9][0-9]{0,77})$/;
const CANONICAL_FIAT = /^(?:0|[1-9][0-9]{0,39})$/;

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
const refused: RateResult = Object.freeze({ ok: false, code: 'INVALID_RATE_INPUT' });
const isIndex = (value: unknown, max: number): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max;

export function effectiveRate(input: RateInput): RateResult {
  const { amountBaseUnits, decimals, fiatMinorUnits, fiatScale } = input ?? ({} as RateInput);
  if (typeof amountBaseUnits !== 'string' || !CANONICAL_WIDE.test(amountBaseUnits) || typeof fiatMinorUnits !== 'string' ||
    !CANONICAL_FIAT.test(fiatMinorUnits) || !isIndex(decimals, MAX_ASSET_DECIMALS) || !isIndex(fiatScale, MAX_FIAT_SCALE_FOR_RATE)) return refused;
  const amount = BigInt(amountBaseUnits);
  if (amount === 0n || amount > U256_MAX) return refused;
  // rate = (fiat / 10^fiatScale) / (amount / 10^decimals) = fiat * 10^decimals / (amount * 10^fiatScale)
  const numerator = BigInt(fiatMinorUnits) * 10n ** BigInt(decimals), denominator = amount * 10n ** BigInt(fiatScale);
  let places = fiatScale, scaled = 0n, exact = false;
  for (; places <= fiatScale + EXTRA_PLACES; places++) {
    const shifted = numerator * 10n ** BigInt(places);
    scaled = shifted / denominator; exact = shifted % denominator === 0n;
    if (exact) break;
  }
  if (!exact) places = fiatScale + EXTRA_PLACES;
  const digits = scaled.toString().padStart(places + 1, '0');
  const perWholeUnit = places === 0 ? digits : `${digits.slice(0, digits.length - places)}.${digits.slice(digits.length - places)}`;
  return Object.freeze({ ok: true, value: Object.freeze({ perWholeUnit, exact, places }) });
}
