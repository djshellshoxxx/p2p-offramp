import { BUYER_PAYMENT_CUTOFF_SECONDS } from '../../../../packages/domain/index.ts';
import { NATIVE_PAYMENT_PREFLIGHT_LIMITS } from '../../../../packages/wallet/localnet.ts';
import type { LocalnetPayment } from './protocol.ts';

const fnCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;
const NativeBigInt = BigInt;
const NativeNumber = Number;
const isSafeInteger = Number.isSafeInteger;
const isFiniteNumber = Number.isFinite;
const dateNow = Date.now;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const stringCharCodeAt = String.prototype.charCodeAt;

const perfObj = typeof performance === 'object' && performance !== null ? performance : null;
const perfProto =
  typeof Performance === 'function'
    ? Performance.prototype
    : perfObj !== null
      ? objectGetPrototypeOf(perfObj)
      : null;
const perfNowDesc = perfProto ? objectGetOwnPropertyDescriptor(perfProto, 'now') : undefined;
const perfNow =
  perfNowDesc && objectHasOwn(perfNowDesc, 'value') && typeof perfNowDesc.value === 'function'
    ? (perfNowDesc.value as (this: Performance) => number)
    : null;
const perfTimeOriginDesc = perfProto ? objectGetOwnPropertyDescriptor(perfProto, 'timeOrigin') : undefined;
const perfTimeOriginGet =
  perfTimeOriginDesc && typeof perfTimeOriginDesc.get === 'function'
    ? (perfTimeOriginDesc.get as (this: Performance) => number)
    : null;
const perfTimeOriginSnapshot = (() => {
  if (!perfObj) return NativeNumber.NaN;
  try {
    if (perfTimeOriginGet) return fnCall(perfTimeOriginGet, perfObj);
    const own = objectGetOwnPropertyDescriptor(perfObj, 'timeOrigin');
    return own && objectHasOwn(own, 'value') && typeof own.value === 'number' ? own.value : NativeNumber.NaN;
  } catch {
    return NativeNumber.NaN;
  }
})();

const CUTOFF_SECONDS = NativeBigInt(BUYER_PAYMENT_CUTOFF_SECONDS);
const MAX_FRESHNESS_MS = (() => {
  const desc = objectGetOwnPropertyDescriptor(NATIVE_PAYMENT_PREFLIGHT_LIMITS, 'freshnessMs');
  return desc && objectHasOwn(desc, 'value') && typeof desc.value === 'number' ? desc.value : 0;
})();
const MAX_FRESHNESS_BIG = NativeBigInt(MAX_FRESHNESS_MS);

function currentMonotonicMs(): number {
  if (!perfObj || !perfNow) return NativeNumber.NaN;
  try {
    const origin = perfTimeOriginGet ? fnCall(perfTimeOriginGet, perfObj) : perfTimeOriginSnapshot;
    const now = fnCall(perfNow, perfObj);
    return origin + now;
  } catch {
    return NativeNumber.NaN;
  }
}

function parseCanonicalNonNegativeDecimal(input: unknown): bigint | null {
  if (typeof input !== 'string') return null;
  const len = input.length;
  if (len < 1 || len > 78) return null;
  const first = fnCall(stringCharCodeAt, input, 0);
  if (len === 1) return first >= 48 && first <= 57 ? NativeBigInt(input) : null;
  if (first < 49 || first > 57) return null;
  for (let i = 1; i < len; i++) {
    const code = fnCall(stringCharCodeAt, input, i);
    if (code < 48 || code > 57) return null;
  }
  return NativeBigInt(input);
}

function ownData(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null) return undefined;
  try {
    const desc = objectGetOwnPropertyDescriptor(obj, key);
    return desc && objectHasOwn(desc, 'value') ? desc.value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The native adapter enforces G18's >900 s chain buffer. Local display also needs at least the domain's
 * buyer cutoff on both clocks. Bound the display from the start of all reads, including time spent in transit.
 */
export function paymentLifetimeMs(expiry: string, checkedChainTime: string, startedAtMs: number): number {
  if (typeof startedAtMs !== 'number' || !isSafeInteger(startedAtMs) || startedAtMs < 0) return 0;
  const expirySec = parseCanonicalNonNegativeDecimal(expiry);
  const checkedSec = parseCanonicalNonNegativeDecimal(checkedChainTime);
  if (expirySec === null || checkedSec === null) return 0;
  const lastSafeSecond = expirySec - CUTOFF_SECONDS;
  const untilCutoff = (lastSafeSecond + 1n) * 1000n;
  const chainRemaining = untilCutoff - checkedSec * 1000n;
  const wallRemaining = untilCutoff - NativeBigInt(startedAtMs);
  const minRemaining = chainRemaining < wallRemaining ? chainRemaining : wallRemaining;
  if (minRemaining <= 0n) return 0;
  return minRemaining >= MAX_FRESHNESS_BIG ? MAX_FRESHNESS_MS : NativeNumber(minRemaining);
}

/** A clock reversal or a suspended monotonic timer cannot extend this short, nonrenewable display. */
export function paymentRemainingMs(
  payment: LocalnetPayment,
  nowMs: number = dateNow(),
  monotonicMs: number = currentMonotonicMs(),
): number {
  const lifetimeMs = ownData(payment, 'lifetimeMs');
  const startedAtMs = ownData(payment, 'startedAtMs');
  const monotonicStartedAtMs = ownData(payment, 'monotonicStartedAtMs');
  if (
    typeof lifetimeMs !== 'number' || !isSafeInteger(lifetimeMs) || lifetimeMs < 1 || lifetimeMs > MAX_FRESHNESS_MS ||
    typeof startedAtMs !== 'number' || !isSafeInteger(startedAtMs) || startedAtMs < 0 ||
    typeof monotonicStartedAtMs !== 'number' || !isFiniteNumber(monotonicStartedAtMs) ||
    typeof nowMs !== 'number' || !isSafeInteger(nowMs) || nowMs < 0 ||
    typeof monotonicMs !== 'number' || !isFiniteNumber(monotonicMs)
  ) return 0;
  const wallAge = nowMs - startedAtMs;
  const monotonicAge = monotonicMs - monotonicStartedAtMs;
  if (!isFiniteNumber(wallAge) || !isFiniteNumber(monotonicAge) || wallAge < 0 || monotonicAge < 0) return 0;
  const age = wallAge > monotonicAge ? wallAge : monotonicAge;
  const remaining = lifetimeMs - age;
  return remaining > 0 ? remaining : 0;
}
