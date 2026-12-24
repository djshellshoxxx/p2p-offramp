/**
 * Seller-chosen offer timing, checked in the browser before any review exists.
 *
 * The seller types whole minutes to accept and whole hours until the refund deadline. They become `acceptForSeconds` and
 * `escrowForSeconds`, which the command parser (validation.ts) bounds to 180..1800 and 2100..604800 and the controller
 * turns into signed absolute deadlines from its own clock. Nothing here signs, sends or widens a bound: the same G16
 * funding rule the controller applies (`checkFundingWindow`) runs here first so an invalid choice fails with a sentence
 * instead of a refused command. The Worker and the wallet review stay the authority for what is signed.
 */
import { checkFundingWindow } from '../../../../packages/domain/index.ts';

/** Minutes the buyer has to accept, and the seller to fund, counted from the review. 15 matches the controller default (900 s). */
export const ACCEPT_MINUTES = Object.freeze({ min: 3, max: 30, default: 15 });
/**
 * Hours until the refund deadline, counted from the review. 1 matches the controller default (3600 s). The parser takes up to 168 h
 * (604800 s), but funding is judged against observed chain time with that upper bound included, so a chain clock that lags the
 * wall clock would refuse a trade offered at exactly 168 h. The form stops one hour short; no bound elsewhere moves.
 */
export const ESCROW_HOURS = Object.freeze({ min: 1, max: 167, default: 1 });

export interface OfferTiming {
  readonly acceptForSeconds: number; readonly escrowForSeconds: number;
  /** When the acceptance deadline falls if the review starts at the given clock. Display only. */
  readonly acceptAtMs: number;
  /** When the refund deadline falls if the review starts at the given clock. Display only. */
  readonly refundAtMs: number;
}
export type OfferTimingResult = { readonly ok: true; readonly timing: OfferTiming } | { readonly ok: false; readonly error: string };

const ACCEPT_RANGE = `${ACCEPT_MINUTES.min} to ${ACCEPT_MINUTES.max} minutes`, ESCROW_RANGE = `${ESCROW_HOURS.min} to ${ESCROW_HOURS.max} hours`;
const whole = (text: string, min: number, max: number): number | null => {
  if (!/^[0-9]{1,6}$/.test(text)) return null;
  const value = Number(text);
  return value >= min && value <= max ? value : null;
};

/** Plain ASCII digits only: no sign, decimal point, exponent, space or other digit reaches the command. */
export function parseOfferTiming(minutesText: string, hoursText: string, nowMs: number): OfferTimingResult {
  const plain = /^[0-9]*$/;
  if (!plain.test(minutesText)) return { ok: false, error: `Time to accept must be a whole number of minutes, ${ACCEPT_RANGE}.` };
  if (!plain.test(hoursText)) return { ok: false, error: `Time until refund must be a whole number of hours, ${ESCROW_RANGE}.` };
  const minutes = whole(minutesText, ACCEPT_MINUTES.min, ACCEPT_MINUTES.max), hours = whole(hoursText, ESCROW_HOURS.min, ESCROW_HOURS.max);
  if (minutes === null) return { ok: false, error: `Time to accept must be ${ACCEPT_RANGE}.` };
  if (hours === null) return { ok: false, error: `Time until refund must be ${ESCROW_RANGE}.` };
  const acceptForSeconds = minutes * 60, escrowForSeconds = hours * 3600, now = Math.floor(nowMs / 1000);
  try { checkFundingWindow(String(now + acceptForSeconds), String(now + escrowForSeconds), String(now)); }
  catch { return { ok: false, error: 'These times leave no valid window to fund the escrow. Choose a longer refund time or a later acceptance time.' }; }
  return { ok: true, timing: { acceptForSeconds, escrowForSeconds, acceptAtMs: nowMs + acceptForSeconds * 1000, refundAtMs: nowMs + escrowForSeconds * 1000 } };
}
