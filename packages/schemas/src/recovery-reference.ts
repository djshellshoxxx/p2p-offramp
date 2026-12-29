/** Offline G12 inspection projection. Stored labels and transaction references are never native authority. */
import { parseTradeBinding, type TradeBinding } from './core.ts';
import { decodeIntentPayload, parseIntentAccount, parseIntentId, intentData, type IntentState } from './intent.ts';
import { MAX_RECORDS, MAX_REVISION, type PrivateRecordV1 } from './vault.ts';
import { parseStrictJsonBytes } from './registry.ts';
import { decodeSolanaJournalRecoveryHint, SOLANA_RECOVERY_STATES,
  type SolanaRecoveryStoredState } from './solana-recovery-reference.ts';
export const RECOVERY_REFERENCE_PAGE_SIZE = 64;
export const MAX_RECOVERY_REFERENCE_EXPORT_BYTES = 128 * 1024;
export interface RuntimeRecoveryReference {
  readonly recordId: string; readonly intentId: string; readonly binding: TradeBinding; readonly account: string;
  readonly action: 'approve' | 'fund' | 'release' | 'refund' | 'withdraw' | 'payout';
  readonly storedState: IntentState | SolanaRecoveryStoredState;
  /** Public chain transaction hash / Solana transaction-signature ID, never an acceptance signature or signed transaction. */
  readonly chainReference: string | null; readonly nonce: string | null;
}
export interface RuntimeRecoveryReferences {
  readonly authority: 'unverified-offline-reference'; readonly revision: number; readonly offset: number; readonly nextOffset: number | null;
  readonly totalJournalRecords: number; readonly unsupported: number; readonly items: readonly RuntimeRecoveryReference[];
}
export interface RecoveryReferenceExport {
  readonly format: 'p2p-offramp/offline-recovery-references/v1'; readonly authority: 'unverified-offline-reference';
  readonly localSnapshotRevision: number; readonly items: readonly RuntimeRecoveryReference[];
}
const states = Object.freeze(['prepared', 'broadcast-unknown', 'pending', 'confirmed', 'finalized', 'failed', 'reorged', 'expired', 'replaced'] as const);
const invalid = (): never => { throw new Error('Invalid offline recovery reference.'); };
const count = (value: unknown, max: number): number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max ? value : invalid();
export function parseRecoveryOffset(value: unknown): number { const n = count(value, MAX_RECORDS); return n % RECOVERY_REFERENCE_PAGE_SIZE === 0 ? n : invalid(); }
export function parseRecoveryRevision(value: unknown): number { return count(value, MAX_REVISION); }
function parseReference(value: unknown): RuntimeRecoveryReference {
  const raw = intentData(value, ['recordId', 'intentId', 'binding', 'account', 'action', 'storedState', 'chainReference', 'nonce']);
  if (typeof raw.recordId !== 'string' || !/^[0-9a-f]{32}$/.test(raw.recordId)) return invalid();
  const binding = parseTradeBinding(raw.binding), account = parseIntentAccount(raw.account, binding.chain), intentId = parseIntentId(raw.intentId);
  const native = binding.chain === 'solana';
  if (raw.action !== 'approve' && raw.action !== 'fund' && raw.action !== 'release' && raw.action !== 'refund' &&
      !(!native && raw.action === 'withdraw') && !(native && raw.action === 'payout')) return invalid();
  if (!states.includes(raw.storedState as IntentState) &&
      !(native && SOLANA_RECOVERY_STATES.includes(raw.storedState as SolanaRecoveryStoredState))) return invalid();
  if (raw.action === 'payout' && !SOLANA_RECOVERY_STATES.includes(raw.storedState as SolanaRecoveryStoredState)) return invalid();
  if (raw.chainReference !== null && (typeof raw.chainReference !== 'string' || !(binding.chain === 'evm' ? /^0x[0-9a-f]{64}$/ : /^[1-9A-HJ-NP-Za-km-z]{64,88}$/).test(raw.chainReference))) return invalid();
  if (raw.nonce !== null && (binding.chain !== 'evm' || typeof raw.nonce !== 'string' || !/^(0|[1-9][0-9]{0,77})$/.test(raw.nonce))) return invalid();
  if (native && ['signed', 'sendMarked', 'sent', 'unknown'].includes(raw.storedState as string) &&
      raw.chainReference === null) return invalid();
  return Object.freeze({ recordId: raw.recordId, intentId, binding, account, action: raw.action,
    storedState: raw.storedState as IntentState | SolanaRecoveryStoredState,
    chainReference: raw.chainReference as string | null, nonce: raw.nonce as string | null });
}
/** Reads the existing private UI export. Every value remains a discovery hint, never native authority. */
export function parseRecoveryReferenceExportBytes(bytes: Uint8Array): RecoveryReferenceExport {
  const raw = intentData(parseStrictJsonBytes(bytes, MAX_RECOVERY_REFERENCE_EXPORT_BYTES), ['format', 'authority', 'localSnapshotRevision', 'items']);
  if (raw.format !== 'p2p-offramp/offline-recovery-references/v1' || raw.authority !== 'unverified-offline-reference') return invalid();
  const revision = parseRecoveryRevision(raw.localSnapshotRevision), list = raw.items;
  if (!Array.isArray(list) || Object.getPrototypeOf(list) !== Array.prototype) return invalid();
  const size = Object.getOwnPropertyDescriptor(list, 'length')?.value;
  const length = count(size, RECOVERY_REFERENCE_PAGE_SIZE);
  if (!length || Reflect.ownKeys(list).length !== length + 1) return invalid();
  const items: RuntimeRecoveryReference[] = [];
  for (let index = 0; index < length; index++) {
    const item = Object.getOwnPropertyDescriptor(list, String(index));
    if (!item || !('value' in item)) return invalid();
    items.push(parseReference(item.value));
  }
  if (new Set(items.map(item => item.recordId)).size !== length) return invalid();
  return Object.freeze({ format: raw.format, authority: raw.authority, localSnapshotRevision: revision, items: Object.freeze(items) });
}
export function parseRecoveryReferences(value: unknown): RuntimeRecoveryReferences {
  const raw = intentData(value, ['authority', 'revision', 'offset', 'nextOffset', 'totalJournalRecords', 'unsupported', 'items']);
  if (raw.authority !== 'unverified-offline-reference') return invalid();
  const revision = parseRecoveryRevision(raw.revision), offset = parseRecoveryOffset(raw.offset), total = count(raw.totalJournalRecords, MAX_RECORDS);
  const list = raw.items;
  if (offset > total) return invalid();
  const scanned = Math.min(RECOVERY_REFERENCE_PAGE_SIZE, total - offset), unsupported = count(raw.unsupported, scanned);
  let length: number;
  try {
    if (!Array.isArray(list) || Object.getPrototypeOf(list) !== Array.prototype) return invalid();
    const descriptor = Object.getOwnPropertyDescriptor(list, 'length'); if (!descriptor || !('value' in descriptor)) return invalid();
    length = count(descriptor.value, RECOVERY_REFERENCE_PAGE_SIZE);
    if (Reflect.ownKeys(list).length !== length + 1 || length + unsupported !== scanned) return invalid();
  } catch { return invalid(); }
  const items: RuntimeRecoveryReference[] = [];
  for (let index = 0; index < length; index++) {
    let descriptor: PropertyDescriptor | undefined;
    try { descriptor = Object.getOwnPropertyDescriptor(list, String(index)); } catch { return invalid(); }
    if (!descriptor || !('value' in descriptor)) return invalid();
    items.push(parseReference(descriptor.value));
  }
  if (new Set(items.map(item => item.recordId)).size !== items.length) return invalid();
  const nextOffset = offset + scanned < total ? offset + scanned : null;
  if (raw.nextOffset !== nextOffset) return invalid();
  return Object.freeze({ authority: 'unverified-offline-reference', revision, offset, nextOffset, totalJournalRecords: total, unsupported, items: Object.freeze(items) });
}
/** Only authenticated G02 records enter; failed/future consumer records stay opaque and are counted, never rewritten. */
export function projectRecoveryReferences(records: readonly PrivateRecordV1[], offset: number, revision: number): RuntimeRecoveryReferences {
  if (!Array.isArray(records) || records.length > MAX_RECORDS) return invalid();
  const journal = records.filter(record => record.kind === 'journal');
  const start = parseRecoveryOffset(offset), current = parseRecoveryRevision(revision);
  if (journal.length > MAX_RECORDS || start > journal.length) return invalid();
  const selected = journal.slice(start, start + RECOVERY_REFERENCE_PAGE_SIZE), items: RuntimeRecoveryReference[] = []; let unsupported = 0;
  for (const record of selected) {
    try {
      let reference: unknown;
      if (record.schemaVersion === 2) {
        reference = { recordId: record.id, ...decodeSolanaJournalRecoveryHint(record.payload, 2) };
      } else {
        if (record.schemaVersion !== 1) throw Error();
        try {
          const intent = decodeIntentPayload(record.payload);
          reference = { recordId: record.id, intentId: intent.intentId, binding: intent.binding, account: intent.account,
            action: intent.action, storedState: intent.state,
            chainReference: intent.submission.chain === 'evm' ? intent.submission.hash : intent.submission.signature,
            nonce: intent.submission.chain === 'evm' ? intent.submission.nonce : null };
        } catch {
          reference = { recordId: record.id, ...decodeSolanaJournalRecoveryHint(record.payload, 1) };
        }
      }
      items.push(parseReference(reference));
    } catch { unsupported++; }
  }
  return parseRecoveryReferences({ authority: 'unverified-offline-reference', revision: current, offset: start, nextOffset: start + selected.length < journal.length ? start + selected.length : null,
    totalJournalRecords: journal.length, unsupported, items });
}
