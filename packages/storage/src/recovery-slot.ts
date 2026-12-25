/**
 * G03 §4.7: at most one recovery job runs per loaded document module, across independently constructed
 * services. Backup export/restore, current-backup verification and the storage-internal migration reseal share this slot. A cancelled
 * Web Crypto job keeps it until its actual work settles; cancellation cannot stop the native primitive.
 */
export interface RecoverySlotLease {
  readonly epoch: number;
  isCurrent(): boolean;
  release(): void;
}

let holder: object | undefined;
let epoch = 0;

/** Claims a fenced lease for the single-flight recovery slot, or returns undefined if another job holds it. */
export function claimRecoverySlotLease(): RecoverySlotLease | undefined {
  if (holder !== undefined || epoch >= Number.MAX_SAFE_INTEGER) return undefined;
  const token = {};
  holder = token;
  const claimedEpoch = ++epoch;
  return Object.freeze({
    epoch: claimedEpoch,
    isCurrent: (): boolean => holder === token,
    release: (): void => {
      if (holder === token) holder = undefined;
    },
  });
}

/** Returns the release function, or undefined when another recovery job holds the slot. */
export function claimRecoverySlot(): (() => void) | undefined {
  const lease = claimRecoverySlotLease();
  return lease?.release;
}

/** Read-only check indicating whether a recovery job currently holds the module slot. */
export function isRecoverySlotHeld(): boolean {
  return holder !== undefined;
}

/** Read-only monotonic claim epoch for CAS fencing across recovery operations. */
export function currentRecoverySlotEpoch(): number {
  return epoch;
}

