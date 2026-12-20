import { BUYER_PAYMENT_CUTOFF_SECONDS } from '../../../../packages/domain/index.ts';
import { NATIVE_PAYMENT_PREFLIGHT_LIMITS } from '../../../../packages/wallet/localnet.ts';
import type { LocalnetPayment } from './protocol.ts';

/**
 * The native adapter enforces G18's >900 s chain buffer. Local display also needs at least the domain's
 * buyer cutoff on both clocks. Bound the display from the start of all reads, including time spent in transit.
 */
export function paymentLifetimeMs(expiry: string, checkedChainTime: string, startedAtMs: number): number {
  if (!Number.isSafeInteger(startedAtMs) || startedAtMs < 0) return 0;
  const lastSafeSecond = BigInt(expiry) - BigInt(BUYER_PAYMENT_CUTOFF_SECONDS);
  const untilCutoff = (lastSafeSecond + 1n) * 1000n;
  return Math.max(0, Math.min(NATIVE_PAYMENT_PREFLIGHT_LIMITS.freshnessMs,
    Number(untilCutoff - BigInt(checkedChainTime) * 1000n), Number(untilCutoff - BigInt(startedAtMs))));
}

/** A clock reversal or a suspended monotonic timer cannot extend this short, nonrenewable display. */
export function paymentRemainingMs(payment: LocalnetPayment, nowMs = Date.now(), monotonicMs = performance.timeOrigin + performance.now()): number {
  const { lifetimeMs, startedAtMs, monotonicStartedAtMs } = payment;
  const wallAge = nowMs - startedAtMs, monotonicAge = monotonicMs - monotonicStartedAtMs;
  if (!Number.isSafeInteger(lifetimeMs) || lifetimeMs < 1 || lifetimeMs > NATIVE_PAYMENT_PREFLIGHT_LIMITS.freshnessMs ||
      !Number.isSafeInteger(startedAtMs) || !Number.isSafeInteger(nowMs) || !Number.isFinite(monotonicAge) || wallAge < 0 || monotonicAge < 0) return 0;
  return Math.max(0, lifetimeMs - Math.max(wallAge, monotonicAge));
}
