/** Offline G12 inspection projection. Stored labels and transaction references are never native authority. */
import { parseTradeBinding, type TradeBinding } from './core.ts';
import { decodeIntentPayload, parseIntentAccount, parseIntentId, intentData, type Intent, type IntentState } from './intent.ts';
import { lifecycleSemantics, sendMarkerOf } from './lifecycle-semantics.ts';
import { MAX_RECORDS, MAX_REVISION, type PrivateRecordV1 } from './vault.ts';
import { parseStrictJsonBytes } from './registry.ts';
import { decodeSolanaJournalRecoveryHint, parseSolanaJournalAggregate, SOLANA_RECOVERY_STATES,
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
/** One journal record can hold up to 32 native Solana intents, so a page can list more submissions than items. */
export const MAX_UNRESOLVED_SUBMISSIONS = RECOVERY_REFERENCE_PAGE_SIZE * 32;
/**
 * One stored intent that may have reached its network and has no settled outcome in the journal. It names an item of the
 * same document by `recordId`. It is a warning for the reader, never permission or a reason to send anything.
 */
export interface UnresolvedSubmission {
  readonly recordId: string; readonly intentId: string; readonly chain: TradeBinding['chain'];
  readonly action: RuntimeRecoveryReference['action']; readonly storedState: RuntimeRecoveryReference['storedState'];
  /** Transaction hash or signature when the journal knows one. null does not mean that nothing was sent. */
  readonly chainReference: string | null;
  /** 'recorded': the journal marked the send. 'not-recorded': it did not, and this record cannot prove it was never sent. */
  readonly sendMarker: 'recorded' | 'not-recorded';
  readonly mayHaveBeenSent: true; readonly resend: 'never';
}
export interface RuntimeRecoveryReferences {
  readonly authority: 'unverified-offline-reference'; readonly revision: number; readonly offset: number; readonly nextOffset: number | null;
  readonly totalJournalRecords: number; readonly unsupported: number; readonly items: readonly RuntimeRecoveryReference[];
  /** Absent: not recorded. It never means that nothing is pending. An empty list covers the listed items only. */
  readonly unresolvedSubmissions?: readonly UnresolvedSubmission[];
}
interface RecoveryReferenceExportBase {
  readonly authority: 'unverified-offline-reference';
  readonly localSnapshotRevision: number; readonly items: readonly RuntimeRecoveryReference[];
}
/** Unchanged. A v1 file has no submission evidence: unresolved submissions are not recorded, not absent. */
export interface RecoveryReferenceExportV1 extends RecoveryReferenceExportBase {
  readonly format: 'p2p-offramp/offline-recovery-references/v1'; readonly unresolvedSubmissions?: never;
}
/** v1 plus submission evidence. Readers of v1 refuse the format name, so they cannot drop the warnings silently. */
export interface RecoveryReferenceExportV2 extends RecoveryReferenceExportBase {
  readonly format: 'p2p-offramp/offline-recovery-references/v2';
  /** The evidence says nothing about journal records that were not selected for this file. */
  readonly evidenceScope: 'listed-items-only';
  readonly unresolvedSubmissions: readonly UnresolvedSubmission[];
}
export type RecoveryReferenceExport = RecoveryReferenceExportV1 | RecoveryReferenceExportV2;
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
/** States whose transaction always stays open, whatever marker the record has. */
const UNSETTLED: readonly string[] = ['broadcast-unknown', 'pending', 'confirmed', 'reorged', 'expired', 'signed', 'sendMarked', 'sent', 'unknown'];
/** Only a shared-schema Solana intent can store a settled label without a signature. Nothing then shows that it is settled. */
const unprovenSolana = (chain: TradeBinding['chain'], state: string, reference: string | null): boolean => chain === 'solana' &&
  reference === null && ['finalized', 'failed', 'replaced'].includes(state);
const needsEvidence = (item: RuntimeRecoveryReference): boolean => UNSETTLED.includes(item.storedState) ||
  item.storedState === 'cancelled' && item.chainReference !== null || unprovenSolana(item.binding.chain, item.storedState, item.chainReference);
/** Any other settled label is never listed. Without a reference, `failed` can be a cancellation that proves nothing was sent. */
const canBeUnresolved = (chain: TradeBinding['chain'], state: string, reference: string | null, marker: string): boolean =>
  UNSETTLED.includes(state) || unprovenSolana(chain, state, reference) ||
  marker === 'not-recorded' && (state === 'prepared' || state === 'failed' && reference === null || state === 'cancelled' && reference !== null);
const hasOwnField = (value: unknown, key: string): boolean => {
  try { return typeof value === 'object' && value !== null && Object.getOwnPropertyDescriptor(value, key) !== undefined; } catch { return false; }
};
/**
 * Every entry must belong to a listed item and agree with it, and an item whose own label is unsettled must have its
 * entry: a document that dropped a warning is refused instead of reading as "nothing pending".
 */
function parseUnresolved(value: unknown, items: readonly RuntimeRecoveryReference[]): readonly UnresolvedSubmission[] {
  const list: unknown[] = [];
  try {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return invalid();
    const length = count(Object.getOwnPropertyDescriptor(value, 'length')?.value, MAX_UNRESOLVED_SUBMISSIONS);
    if (Reflect.ownKeys(value).length !== length + 1) return invalid();
    for (let index = 0; index < length; index++) {
      const entry = Object.getOwnPropertyDescriptor(value, String(index));
      if (!entry || !('value' in entry)) return invalid();
      list.push(entry.value);
    }
  } catch { return invalid(); }
  const byRecord = new Map(items.map(item => [item.recordId, item])), seen = new Set<string>();
  const entries = list.map((entry): UnresolvedSubmission => {
    const raw = intentData(entry, ['recordId', 'intentId', 'chain', 'action', 'storedState', 'chainReference', 'sendMarker', 'mayHaveBeenSent', 'resend']);
    const item = typeof raw.recordId === 'string' ? byRecord.get(raw.recordId) : undefined;
    if (!item || raw.chain !== item.binding.chain || raw.mayHaveBeenSent !== true || raw.resend !== 'never' ||
        raw.sendMarker !== 'recorded' && raw.sendMarker !== 'not-recorded') return invalid();
    // The item's own rules check the identifier, action, state and reference for this chain.
    const checked = parseReference({ ...item, intentId: raw.intentId, action: raw.action, storedState: raw.storedState,
      chainReference: raw.chainReference, nonce: null });
    if (!canBeUnresolved(item.binding.chain, checked.storedState, checked.chainReference, raw.sendMarker)) return invalid();
    const own = checked.intentId === item.intentId;
    // Only a native Solana aggregate holds more intents than the one its item shows.
    if (own ? checked.action !== item.action || checked.storedState !== item.storedState || checked.chainReference !== item.chainReference
      : item.binding.chain !== 'solana') return invalid();
    const key = `${item.recordId}|${checked.intentId}`;
    if (seen.has(key)) return invalid();
    seen.add(key);
    return Object.freeze({ recordId: item.recordId, intentId: checked.intentId, chain: item.binding.chain, action: checked.action,
      storedState: checked.storedState, chainReference: checked.chainReference, sendMarker: raw.sendMarker,
      mayHaveBeenSent: true, resend: 'never' });
  });
  if (items.some(item => needsEvidence(item) && !seen.has(`${item.recordId}|${item.intentId}`))) return invalid();
  return Object.freeze(entries);
}
/** Reads the existing private UI export. Every value remains a discovery hint, never native authority. */
export function parseRecoveryReferenceExportBytes(bytes: Uint8Array): RecoveryReferenceExport {
  const parsed = parseStrictJsonBytes(bytes, MAX_RECOVERY_REFERENCE_EXPORT_BYTES);
  const base = ['format', 'authority', 'localSnapshotRevision', 'items'], extended = hasOwnField(parsed, 'unresolvedSubmissions');
  const raw = intentData(parsed, extended ? [...base, 'evidenceScope', 'unresolvedSubmissions'] : base);
  if (raw.format !== `p2p-offramp/offline-recovery-references/v${extended ? 2 : 1}` || raw.authority !== 'unverified-offline-reference' ||
      extended && raw.evidenceScope !== 'listed-items-only') return invalid();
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
  const common = { authority: raw.authority, localSnapshotRevision: revision, items: Object.freeze(items) } as const;
  return extended ? Object.freeze({ format: 'p2p-offramp/offline-recovery-references/v2', ...common, evidenceScope: 'listed-items-only',
    unresolvedSubmissions: parseUnresolved(raw.unresolvedSubmissions, items) })
    : Object.freeze({ format: 'p2p-offramp/offline-recovery-references/v1', ...common });
}
export function parseRecoveryReferences(value: unknown): RuntimeRecoveryReferences {
  const keys = ['authority', 'revision', 'offset', 'nextOffset', 'totalJournalRecords', 'unsupported', 'items'];
  const extended = hasOwnField(value, 'unresolvedSubmissions');
  const raw = intentData(value, extended ? [...keys, 'unresolvedSubmissions'] : keys);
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
  return Object.freeze({ authority: 'unverified-offline-reference', revision, offset, nextOffset, totalJournalRecords: total, unsupported, items: Object.freeze(items),
    ...(extended ? { unresolvedSubmissions: parseUnresolved(raw.unresolvedSubmissions, items) } : {}) });
}
type Marker = UnresolvedSubmission['sendMarker'];
/** The marker to report for a shared intent that may have been sent and is not settled; null when it is not one. */
function sharedMarker(intent: Intent, localProfileId: string | null): Marker | null {
  const reference = intent.submission.chain === 'evm' ? intent.submission.hash : intent.submission.signature;
  const sendMarkedAt = intent.version === 2 ? intent.sendMarkedAt : undefined;
  // A v1 record has no marker field, but only the durable marker write can produce these states.
  const marked = sendMarkedAt === undefined ? ['broadcast-unknown', 'pending', 'confirmed', 'expired'].includes(intent.state) : sendMarkedAt !== null;
  let unresolved = true;
  if (intent.submission.chain === 'evm') {
    try {
      const label = lifecycleSemantics({ chain: 'evm', state: intent.state, hasReference: reference !== null,
        sendMarker: sendMarkerOf(sendMarkedAt, intent.version === 2 && intent.originProfileId === localProfileId) });
      unresolved = label.open && label.mayHaveBroadcast;
    } catch { /* A combination the contract does not classify stays unresolved. */ }
    // The lifecycle contract does not cover a shared-schema Solana intent: only a settled label with its signature is settled.
  } else unresolved = !(['finalized', 'failed', 'replaced'].includes(intent.state) && reference !== null);
  return unresolved ? marked ? 'recorded' : 'not-recorded' : null;
}
/**
 * Only authenticated G02 records enter; failed/future consumer records stay opaque and are counted, never rewritten.
 * `localProfileId` is the open profile. Only with it can a record that this profile never marked be told from a restored
 * copy that may predate the send; without it both are listed as 'not-recorded'.
 */
export function projectRecoveryReferences(records: readonly PrivateRecordV1[], offset: number, revision: number,
  localProfileId: string | null = null): RuntimeRecoveryReferences {
  if (!Array.isArray(records) || records.length > MAX_RECORDS) return invalid();
  const journal = records.filter(record => record.kind === 'journal');
  const start = parseRecoveryOffset(offset), current = parseRecoveryRevision(revision);
  if (journal.length > MAX_RECORDS || start > journal.length) return invalid();
  const selected = journal.slice(start, start + RECOVERY_REFERENCE_PAGE_SIZE), items: RuntimeRecoveryReference[] = [];
  const unresolved: UnresolvedSubmission[] = []; let unsupported = 0;
  for (const record of selected) {
    try {
      const found: UnresolvedSubmission[] = [];
      const add = (source: Pick<UnresolvedSubmission, 'intentId' | 'action' | 'storedState' | 'chainReference'>, chain: TradeBinding['chain'], sendMarker: Marker): void => {
        found.push({ recordId: record.id, intentId: source.intentId, chain, action: source.action, storedState: source.storedState,
          chainReference: source.chainReference, sendMarker, mayHaveBeenSent: true, resend: 'never' });
      };
      const native = (schemaVersion: 1 | 2): RuntimeRecoveryReference => {
        for (const { hint, sendMarkedAt, originProfileId } of parseSolanaJournalAggregate(record.payload, schemaVersion).records) {
          const label = lifecycleSemantics({ chain: 'solana', state: hint.storedState, hasReference: hint.chainReference !== null,
            sendMarker: sendMarkerOf(sendMarkedAt, originProfileId === localProfileId) });
          if (label.open && label.mayHaveBroadcast) add(hint, 'solana', sendMarkedAt === null ? 'not-recorded' : 'recorded');
        }
        return { recordId: record.id, ...decodeSolanaJournalRecoveryHint(record.payload, schemaVersion) };
      };
      let reference: RuntimeRecoveryReference;
      if (record.schemaVersion === 2) reference = native(2);
      else {
        if (record.schemaVersion !== 1) throw Error();
        let intent: Intent | undefined;
        try { intent = decodeIntentPayload(record.payload); } catch { /* Not a shared intent: read it as a native aggregate. */ }
        if (intent === undefined) reference = native(1);
        else {
          reference = { recordId: record.id, intentId: intent.intentId, binding: intent.binding, account: intent.account,
            action: intent.action, storedState: intent.state,
            chainReference: intent.submission.chain === 'evm' ? intent.submission.hash : intent.submission.signature,
            nonce: intent.submission.chain === 'evm' ? intent.submission.nonce : null };
          const marker = sharedMarker(intent, localProfileId);
          if (marker !== null) add(reference, intent.binding.chain, marker);
        }
      }
      items.push(parseReference(reference)); unresolved.push(...found);
    } catch { unsupported++; }
  }
  return parseRecoveryReferences({ authority: 'unverified-offline-reference', revision: current, offset: start, nextOffset: start + selected.length < journal.length ? start + selected.length : null,
    totalJournalRecords: journal.length, unsupported, items, unresolvedSubmissions: unresolved });
}
