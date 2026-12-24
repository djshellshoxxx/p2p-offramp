/**
 * Explicit-profile local clients only (EVM and Solana localnet). Maps a backup restore refusal to plain text that says
 * whether a profile was saved. An unknown or interrupted outcome is never described as "nothing saved".
 */

/** Restore outcomes after which the destination add may already have committed (G03: reconcile before retry). */
export const UNCERTAIN_LOCAL_RESTORE: ReadonlySet<string> = new Set(['CANCELLED', 'LOCKED', 'STORAGE_UNAVAILABLE', 'UNAVAILABLE', 'TIMEOUT', 'PROTOCOL_ERROR']);

const REFUSED: Readonly<Record<string, string>> = Object.freeze({
  AUTHENTICATION_FAILED: 'The backup passphrase did not open this file, or the file was changed after export. No profile was saved. Check the passphrase and keep the original file.',
  CHECKSUM_MISMATCH: 'This backup file was changed or damaged after export. No profile was saved. Keep the original file and export a new backup from a working profile.',
  INVALID_INPUT: 'This file is not a complete encrypted backup for this app, or a passphrase does not meet the requirements. No profile was saved.',
  UNSUPPORTED_VERSION: 'This backup uses a format this build cannot open. No profile was saved. Keep the original file and use compatible recovery software.',
  LIMIT_EXCEEDED: 'Either this file is larger than the 12 MiB backup limit, or this browser already stores the maximum number of profiles. No profile was saved. A small valid file is refused when no profile slot is free here.',
  QUOTA_EXCEEDED: 'Browser storage is full, so the profile could not be stored. No profile was saved. Free some browser storage space, then try again.',
  ALREADY_EXISTS: 'This browser already stores the profile or key in this backup. No new profile was saved.',
  UNSUPPORTED_ENVIRONMENT: 'This browser cannot perform the required encryption. No profile was saved.',
  RESTORE_INVENTORY_REQUIRED: 'An earlier restore may have saved a profile. Recheck stored profiles before importing again. Nothing was imported this time.',
});

/** Returns text only for a definitive refusal. Uncertain or unknown codes return null so the caller keeps its hold. */
export function localRestoreRefusal(code: string): string | null {
  if (UNCERTAIN_LOCAL_RESTORE.has(code)) return null;
  return Object.hasOwn(REFUSED, code) ? REFUSED[code]! : null;
}

export const LOCAL_RESTORE_UNCERTAIN = 'The restore may have saved a profile. Check the complete list of stored profiles before importing again. A listed ID alone cannot confirm which profile was saved.';
