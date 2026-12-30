/**
 * Plain English copy for the read-only backup inspection. Kept outside the monitored locale catalog; nothing here is a
 * translation or a reviewed recovery claim. Counts arrive from the Worker; no file text is ever interpolated.
 */
import type { BackupChainCounts, BackupInspection, BackupRecordCounts, RecordKind } from '../../../../packages/schemas/index.ts';

const kinds: Readonly<Record<RecordKind, string>> = Object.freeze({ identity: 'Messaging identities', preference: 'Preferences and trade history',
  trade: 'Saved trades and reviews', chat: 'Chat histories', journal: 'Transaction records' });
const recoverable: Readonly<Record<BackupInspection['recoverability'], string>> = Object.freeze({
  empty: 'This backup holds no records. There is nothing in it to recover except an empty profile.',
  readable: 'This version can read every record in this backup. A restore has not been tried.',
  unchecked: 'No record failed, but this check could not validate the content of some of them. They are listed as not checked and are not proven recoverable.',
  incomplete: 'Some records are not recoverable by this version. A restore would copy them unchanged, but this version cannot use them. Keep the original file.',
});
/** The same key does not prove one history: a copied or rolled-back browser profile continues with its own revisions. */
const diverged = 'If browser data was ever copied or rolled back, each copy can hold records that the other lacks. Keep both.';
const stored: Readonly<Record<BackupInspection['storedCopy'], string>> = Object.freeze({
  absent: 'This browser does not store this profile, so there is nothing to compare. A newer copy may exist elsewhere.',
  same: 'This file matches the copy stored in this browser now. A newer copy may still exist elsewhere.',
  'file-older': `This is probably an older backup. Its revision number is lower than the one stored in this browser, so later trades or transactions can be missing from it. ${diverged}`,
  'file-newer': `The copy stored in this browser is probably older, because its revision number is lower than the one in this file. Do not assume that either copy is the latest. ${diverged}`,
  different: 'This browser stores a different version of this profile that this file cannot be ordered against. Do not assume that this file is the latest.',
  unknown: 'The copy stored in this browser could not be read, so this file could not be compared with it.',
});
export const backupInspectionCopy = Object.freeze({
  title: 'See what is in a backup file',
  help: 'Open a backup file with its passphrase and see counts of what it holds. Nothing is restored, saved or unlocked, and an open profile stays open.',
  file: 'Backup file to inspect', fileHelp: 'An encrypted backup exported by this app, up to 12 MiB. The file is read only on this device.',
  passphrase: 'Passphrase for the inspected file', passphraseHelp: 'Use the passphrase that protected the profile when the file was exported.',
  submit: 'Inspect this backup file', cancel: 'Cancel inspection', busy: 'Opening the backup file…', cancelled: 'Inspection cancelled. Nothing was saved.',
  fileRequired: 'Choose a backup file to inspect.',
  refused: 'A wrong passphrase and a changed file look the same here. Nothing in this file has been shown to be recoverable.',
  resultTitle: 'Inspection result',
  exportedTitle: 'Exported', authenticTitle: 'Authentic', recoverableTitle: 'Recoverable',
  exported: (value: BackupInspection) => `Yes. This is a complete export file (format version ${value.formatVersion}) of profile revision ${value.revision}.`,
  authentic: 'Yes. The content was encrypted under this passphrase and is intact. This does not prove who made the file or that it is recent.',
  recoverable: (value: BackupInspection) => recoverable[value.recoverability],
  stored: (value: BackupInspection) => stored[value.storedCopy],
  walletKeys: 'Your external wallet’s private keys are not in this backup. Back up your wallet separately, because you need it to release, refund or withdraw funds.',
  sourceProfile: 'Source profile',
  recordsTitle: (total: number) => `Records in this file: ${total}`,
  /** Every record is accounted for; "not recoverable" is stated even when it is zero. */
  recordRow: (row: BackupRecordCounts) => row.total === 0 ? 'None' : `${row.total} in total: ${row.readable} readable, ${row.unchecked} not checked, ` +
    `${row.unsupportedVersion + row.damaged} not recoverable by this version (${row.unsupportedVersion} unsupported version, ${row.damaged} damaged)`,
  kind: (kind: RecordKind) => kinds[kind],
  journalBlocked: 'At least one transaction record is not recoverable by this version. The app then refuses the whole transaction journal of this profile, so the transactions counted below may also be unusable here.',
  chainTitle: (chain: 'evm' | 'solana') => `Trades and transactions on ${chain === 'evm' ? 'EVM' : 'Solana'}`,
  chainRows: (row: BackupChainCounts): readonly string[] => [
    `Saved trades: ${row.savedTrades}`, `Trades with transaction records: ${row.journalTrades}`,
    `Transactions: ${row.transactions}, of which ${row.chainReferences} keep a transaction hash or signature`,
    `Pending or unresolved transactions: ${row.unresolved}, of which ${row.unresolvedMarked} have a stored send marker`,
    `Original deployments referenced: ${row.deployments}`,
  ],
  chainsHelp: 'A trade can appear both as a saved trade and with transaction records, so do not add these counts together. Records that could not be read are not included. Saved EVM trades are not checked for a deployment reference.',
  limits: 'These counts describe this file only, not the blockchain. Transactions sent after the export and records that could not be read are not counted. A zero here does not prove that nothing was sent or that funds are safe.',
  unresolved: 'Some transactions are unresolved. A missing send marker does not prove that a transaction was not sent. Check the chain before you act, and do not send again from a restored copy.',
  noReferences: 'No original deployment reference was found in the records that could be read.',
});
