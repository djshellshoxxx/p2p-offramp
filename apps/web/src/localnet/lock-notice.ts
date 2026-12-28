/**
 * Display-only disclosure of the localnet session limits, and the state behind the "Locked automatically" notice.
 * Nothing here locks, extends or shortens a session: the controller owns IDLE_MS and REVIEW_MS and the document owns the
 * visibility lock. Inline English on purpose: this screen is localnet-only and its copy is outside the locale catalog.
 */
import type { LocalnetSnapshot } from './protocol.ts';

/**
 * Copy mirrors of controller.ts `IDLE_MS` and `REVIEW_MS` and wallet `NATIVE_PAYMENT_PREFLIGHT_LIMITS.freshnessMs`.
 * They are never used to schedule or decide anything; localnet-auto-lock-notice.test.mjs fails if a limit drifts.
 */
export const IDLE_LOCK_MINUTES = 5;
export const REVIEW_SECONDS = 30;
export const PAYMENT_DISPLAY_SECONDS = 30;

/** Always visible while a profile is unlocked, beside the profile and wallet status. */
export const SESSION_LOCK_NOTE =
  `This profile locks by itself when this tab is hidden and after ${IDLE_LOCK_MINUTES} minutes of inactivity. ` +
  'Refresh chain and messages does not reset that timer. ' +
  `A wallet review in progress is discarded when the profile locks, and every review expires after ${REVIEW_SECONDS} seconds. ` +
  `Payment instructions shown to a buyer disappear after ${PAYMENT_DISPLAY_SECONDS} seconds and when the tab is hidden, ` +
  'so copy what you need before switching tabs or windows. ' +
  'After a lock, unlock the profile, reconnect your wallet, and refresh.';

export const AUTO_LOCK_TITLE = 'Locked automatically';
export const AUTO_LOCK_NOTICE =
  'This profile locked without you pressing Lock profile. The tab was hidden, the session sat idle for ' +
  `${IDLE_LOCK_MINUTES} minutes, or a step ended it. Any wallet review in progress was discarded. ` +
  'To continue, unlock the profile, reconnect your wallet, and refresh.';

/**
 * Whole seconds left on a wallet review, rounded up, or null once it has expired or the inputs are not finite.
 * A review never outlives REVIEW_SECONDS, so a clock that has not ticked since the review appeared cannot overstate it.
 */
export function reviewSecondsLeft(expiresAtMs: number, nowMs: number): number | null {
  if (!Number.isFinite(expiresAtMs) || !Number.isFinite(nowMs) || nowMs >= expiresAtMs) return null;
  return Math.min(REVIEW_SECONDS, Math.ceil((expiresAtMs - nowMs) / 1000));
}
export function reviewCountdown(expiresAtMs: number, nowMs: number): string | null {
  const seconds = reviewSecondsLeft(expiresAtMs, nowMs);
  return seconds === null ? null
    : `${seconds} ${seconds === 1 ? 'second' : 'seconds'} left to confirm this review. After that it is discarded and you must prepare a new one.`;
}

export type LockView = Pick<LocalnetSnapshot, 'profileId' | 'phase'>;
/** Same test the screen uses for its unlocked layout. */
export const isUnlocked = (view: LockView): boolean => view.profileId !== null && view.phase !== 'locked';

export interface LockWatch {
  /** The last snapshot that showed an unlocked profile has not yet been followed by a locked one. */
  readonly unlocked: boolean;
  /** The person pressed Lock profile and no snapshot has answered yet. */
  readonly userLock: boolean;
  /** Show "Locked automatically". */
  readonly notice: boolean;
}
export type LockEvent =
  | { readonly type: 'user-lock' }
  /** `null` is the screen's own redaction while a lock request is in flight: it says nothing about the session. */
  | { readonly type: 'snapshot'; readonly snapshot: LockView | null };
const START: LockWatch = Object.freeze({ unlocked: false, userLock: false, notice: false });

/**
 * A locked snapshot that follows an unlocked one, with no Lock profile press in between, is an automatic lock: tab
 * hidden, idle expiry, or a step that ended the session. A profile that never opened (a failed unlock) is not.
 */
export function observeLock(watch: LockWatch | null, event: LockEvent): LockWatch {
  const state = watch ?? START;
  if (event.type === 'user-lock') return { ...state, userLock: true };
  if (event.snapshot === null) return state;
  // Opening a profile retires an old notice; a lock press that left the profile open no longer excuses a later lock.
  if (isUnlocked(event.snapshot)) return { unlocked: true, userLock: false, notice: false };
  return state.unlocked ? { unlocked: false, userLock: false, notice: !state.userLock } : state;
}
