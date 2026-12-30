/**
 * W17-3: counts-only projection of one already authenticated backup snapshot. No record body, key, account, counterparty,
 * chat or payment text leaves this module. "Readable" means that this version parses the stored structure; it is not
 * chain, signature or wallet authority. "Unchecked" records have a known kind and version whose content this module
 * cannot validate, so they are never presented as proven recoverable.
 */
import { decodeIdentityPayload } from './identity.ts';
import { intentData, type Intent } from './intent.ts';
import { classifyJournalRecord, nativeSolanaJournalRecordId } from './journal-record.ts';
import { lifecycleSemantics, sendMarkerOf } from './lifecycle-semantics.ts';
import { SAVED_REVIEW_FORMAT, MAX_SAVED_REVIEW_BYTES, isSavedReviewSource } from './saved-review.ts';
import { parseSolanaJournalAggregate, type SolanaRecoveryStoredState } from './solana-recovery-reference.ts';
import { TRADE_DRAFT_LIBRARY_FORMAT, decodeTradeDraftLibraryPayload } from './trade-drafts.ts';
import { decodeBase64url, MAX_PAYLOAD_BYTES, MAX_RECORDS, MAX_REVISION, ValidationError,
  type PrivateRecordV1, type PrivateSnapshotV1, type RecordKind } from './vault.ts';

export interface BackupRecordCounts {
  readonly total: number;
  /** Structure parsed completely by this version. */
  readonly readable: number;
  /** Known kind and version, content not validated by the inspection. */
  readonly unchecked: number;
  readonly unsupportedVersion: number;
  readonly damaged: number;
}
export interface BackupChainCounts {
  /** Distinct saved agreements. These can be the same trades as `journalTrades`; the two are never added up. */
  readonly savedTrades: number;
  /** Distinct trades named by readable transaction records. */
  readonly journalTrades: number;
  readonly transactions: number;
  /** Transactions whose stored label does not settle them. */
  readonly unresolved: number;
  /** Unresolved transactions with a durable send marker. A missing marker in a backup never proves "not sent". */
  readonly unresolvedMarked: number;
  /** Distinct original network/deployment references in readable records. */
  readonly deployments: number;
  /** Transactions that keep a public transaction hash or signature. */
  readonly chainReferences: number;
}
/** 'incomplete': at least one record is not recoverable by this version. 'unchecked': none failed, some were not validated. */
export type BackupRecoverability = 'empty' | 'readable' | 'unchecked' | 'incomplete';
/**
 * Comparison with the row stored in this browser only. Even 'same' is no proof that a newer copy does not exist.
 * 'file-older' and 'file-newer' order revision numbers under one key only. A copied or rolled-back browser profile keeps
 * its key and counts on independently, so neither label proves that one side contains the records of the other.
 */
export type BackupStoredCopy = 'absent' | 'same' | 'file-older' | 'file-newer' | 'different' | 'unknown';
export interface BackupInspection {
  readonly scope: 'backup-file-inspection-v1';
  readonly formatVersion: 1;
  readonly sourceProfileId: string;
  readonly revision: number;
  /** Three separate facts: a complete export document, opened intact with this passphrase, and what can be read back. */
  readonly exported: true;
  readonly authenticated: true;
  readonly recoverability: BackupRecoverability;
  readonly externalWalletKeysIncluded: false;
  readonly storedCopy: BackupStoredCopy;
  readonly recordCount: number;
  readonly records: Readonly<Record<RecordKind, BackupRecordCounts>>;
  readonly chains: Readonly<Record<'evm' | 'solana', BackupChainCounts>>;
}
export const BACKUP_RECORD_KINDS: readonly RecordKind[] = Object.freeze(['identity', 'preference', 'trade', 'chat', 'journal'] as const);
const CHAINS = Object.freeze(['evm', 'solana'] as const);
const STORED_COPIES: readonly BackupStoredCopy[] = ['absent', 'same', 'file-older', 'file-newer', 'different', 'unknown'];
/** Highest record version any maintained writer of the kind emits. */
const SUPPORTED: Readonly<Record<RecordKind, number>> = Object.freeze({ identity: 1, preference: 2, trade: 1, chat: 1, journal: 2 });
/** One native Solana aggregate holds at most 32 transactions (parseSolanaJournalAggregate). */
const MAX_TRANSACTIONS = MAX_RECORDS * 32;
/** Private formats of saved agreements, by chain. Their terms stay unchecked here: chain packages own that validation. */
const EVM_TRADE = 'p2p-offramp/localnet-private-trade/v1';
const SOLANA_TRADE = 'p2p-offramp/solana-local-recovery/v1';
const SOLANA_PROPOSAL = 'p2p-offramp/solana-local-funding-proposal-record/v1';

type Verdict = 'readable' | 'unchecked' | 'unsupportedVersion' | 'damaged';
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
interface ChainTally { readonly saved: Set<string>; readonly trades: Set<string>; readonly deployments: Set<string>;
  transactions: number; unresolved: number; unresolvedMarked: number; chainReferences: number }
interface Tally { readonly evm: ChainTally; readonly solana: ChainTally; readonly intentIds: Set<string> }

const tally = (): ChainTally => ({ saved: new Set(), trades: new Set(), deployments: new Set(),
  transactions: 0, unresolved: 0, unresolvedMarked: 0, chainReferences: 0 });
const key = (...parts: readonly string[]): string => JSON.stringify(parts);
const invalid = (): never => { throw new ValidationError(); };

function text(payload: string): string {
  let bytes: Uint8Array | undefined;
  try {
    bytes = decodeBase64url(payload, 1, MAX_PAYLOAD_BYTES);
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } finally { bytes?.fill(0); }
}
function bounded(input: unknown, maximum: number): void { const bytes = decodeBase64url(input, 1, maximum); bytes.fill(0); }
function reference(input: unknown): string {
  return typeof input === 'string' && input.length > 0 && input.length <= 128 ? input : invalid();
}
function formatOf(input: unknown): unknown {
  return typeof input === 'object' && input !== null && !Array.isArray(input) ? Object.getOwnPropertyDescriptor(input, 'format')?.value : undefined;
}

function trade(record: PrivateRecordV1, found: Tally): Verdict {
  const source = text(record.payload), raw: unknown = JSON.parse(source);
  switch (formatOf(raw)) {
    case SAVED_REVIEW_FORMAT: {
      const value = intentData(raw, ['format', 'source', 'terms']);
      if (!isSavedReviewSource(value.source)) return 'damaged';
      bounded(value.terms, MAX_SAVED_REVIEW_BYTES);
      return JSON.stringify({ format: value.format, source: value.source, terms: value.terms }) === source ? 'readable' : 'damaged';
    }
    case EVM_TRADE: {
      const value = intentData(raw, ['format', 'terms', 'ownPublicKey', 'counterpartyPublicKey', 'role']);
      bounded(value.terms, MAX_PAYLOAD_BYTES); if (value.role !== 'seller' && value.role !== 'buyer') return 'damaged';
      found.evm.saved.add(value.terms as string); return 'unchecked';
    }
    case SOLANA_TRADE: {
      const document = intentData(raw, ['format', 'document', 'role', 'originProfileId']).document as Record<string, unknown>;
      const network = document.network as Record<string, unknown>;
      const deployment = key(reference(network.networkId), reference(network.deploymentId)), id = reference(document.termsHash);
      found.solana.saved.add(key(deployment, id)); found.solana.deployments.add(deployment); return 'unchecked';
    }
    case SOLANA_PROPOSAL: {
      const binding = intentData(raw, ['format', 'proposal', 'binding', 'role', 'originProfileId', 'configuration']).binding as Record<string, unknown>;
      const deployment = key(reference(binding.networkId), reference(binding.deploymentId)), id = reference(binding.tradeId);
      found.solana.saved.add(key(deployment, id)); found.solana.deployments.add(deployment); return 'unchecked';
    }
    default: return 'unchecked';
  }
}
/** Fail closed: a combination that no parser produces stays unresolved and is never read as settled. */
function open(read: () => boolean): boolean { try { return read(); } catch { return true; } }
function sharedIntent(intent: Intent, chain: ChainTally): void {
  const { submission } = intent, hasReference = (submission.chain === 'evm' ? submission.hash : submission.signature) !== null;
  // Marker origin is never local here: this copy can predate a send, exactly as a restored profile can.
  const marker = sendMarkerOf(intent.version === 2 ? intent.sendMarkedAt : undefined, false);
  chain.transactions++; if (hasReference) chain.chainReferences++;
  // lifecycle-semantics deliberately does not classify shared-schema Solana intents; they stay unresolved.
  if (submission.chain === 'solana' || open(() => lifecycleSemantics({ chain: 'evm', state: intent.state, hasReference, sendMarker: marker }).open)) {
    chain.unresolved++; if (marker === 'marked') chain.unresolvedMarked++;
  }
}
/** Every native state that can still be open fixes its own marker (solana-recovery-reference `valid` table). */
const MARKED: readonly SolanaRecoveryStoredState[] = ['sendMarked', 'sent', 'unknown'];
async function journal(record: PrivateRecordV1, found: Tally): Promise<Verdict> {
  const classified = classifyJournalRecord(record);
  if (classified.kind === 'shared-intent') {
    const { intent } = classified;
    // The transaction journal refuses a profile with a repeated intent ID, so a repeat is not recoverable either.
    if (found.intentIds.has(intent.intentId)) return 'damaged';
    found.intentIds.add(intent.intentId);
    const { binding } = intent, chain = found[binding.chain];
    chain.trades.add(key(binding.networkId, binding.deploymentId, binding.tradeId));
    chain.deployments.add(key(binding.networkId, binding.deploymentId));
    sharedIntent(intent, chain); return 'readable';
  }
  const { binding } = classified, chain = found.solana;
  if (await nativeSolanaJournalRecordId(binding) !== record.id) return 'damaged';
  const { records } = parseSolanaJournalAggregate(record.payload, record.schemaVersion);
  chain.trades.add(key(binding.networkId, binding.deploymentId, binding.tradeId));
  chain.deployments.add(key(binding.networkId, binding.deploymentId));
  for (const { hint } of records) {
    const marked = MARKED.includes(hint.storedState), hasReference = hint.chainReference !== null;
    chain.transactions++; if (hasReference) chain.chainReferences++;
    if (open(() => lifecycleSemantics({ chain: 'solana', state: hint.storedState, hasReference, sendMarker: marked ? 'marked' : 'unknown' }).open)) {
      chain.unresolved++; if (marked) chain.unresolvedMarked++;
    }
  }
  return 'readable';
}
async function classify(record: PrivateRecordV1, found: Tally): Promise<Verdict> {
  if (record.schemaVersion > SUPPORTED[record.kind]) return 'unsupportedVersion';
  try {
    switch (record.kind) {
      case 'identity': return decodeIdentityPayload(record.payload).identityRecordId === record.id ? 'readable' : 'damaged';
      case 'trade': return trade(record, found);
      case 'journal': return await journal(record, found);
      case 'chat': return 'unchecked';
      case 'preference': {
        let drafts = false;
        // Other preference payloads belong to several packages; only the shared drafts format is validated here.
        try { drafts = formatOf(JSON.parse(text(record.payload))) === TRADE_DRAFT_LIBRARY_FORMAT; } catch { return 'unchecked'; }
        if (!drafts) return 'unchecked';
        decodeTradeDraftLibraryPayload(record.payload, record.schemaVersion); return 'readable';
      }
    }
  } catch (error) {
    let code: unknown;
    try { code = Object.getOwnPropertyDescriptor(error, 'code')?.value; } catch { /* Foreign diagnostics stay unread. */ }
    return code === 'UNSUPPORTED_VERSION' ? 'unsupportedVersion' : 'damaged';
  }
}
function recoverabilityOf(records: BackupInspection['records']): BackupRecoverability {
  const rows = BACKUP_RECORD_KINDS.map(kind => records[kind]);
  if (rows.every(row => row.total === 0)) return 'empty';
  if (rows.some(row => row.unsupportedVersion + row.damaged > 0)) return 'incomplete';
  return rows.some(row => row.unchecked > 0) ? 'unchecked' : 'readable';
}
/** `checkpoint` throws when the caller's authority ended; it runs before every record, so a cancelled job stops early. */
export async function projectBackupInspection(snapshot: PrivateSnapshotV1, storedCopy: BackupStoredCopy,
  checkpoint: () => void = () => undefined): Promise<BackupInspection> {
  const found: Tally = { evm: tally(), solana: tally(), intentIds: new Set() };
  const counts = Object.fromEntries(BACKUP_RECORD_KINDS.map(kind => [kind,
    { total: 0, readable: 0, unchecked: 0, unsupportedVersion: 0, damaged: 0 }])) as Record<RecordKind, Mutable<BackupRecordCounts>>;
  for (const record of snapshot.records) {
    checkpoint();
    const verdict = await classify(record, found), row = counts[record.kind];
    row.total++; row[verdict]++;
  }
  checkpoint();
  const chain = (value: ChainTally): BackupChainCounts => ({ savedTrades: value.saved.size, journalTrades: value.trades.size,
    transactions: value.transactions, unresolved: value.unresolved, unresolvedMarked: value.unresolvedMarked,
    deployments: value.deployments.size, chainReferences: value.chainReferences });
  return parseBackupInspection({ scope: 'backup-file-inspection-v1', formatVersion: 1, sourceProfileId: snapshot.profileId,
    revision: snapshot.revision, exported: true, authenticated: true, recoverability: recoverabilityOf(counts),
    externalWalletKeysIncluded: false, storedCopy, recordCount: snapshot.records.length, records: counts,
    chains: { evm: chain(found.evm), solana: chain(found.solana) } });
}

function count(input: unknown, maximum: number): number {
  return typeof input === 'number' && Number.isSafeInteger(input) && !Object.is(input, -0) && input >= 0 && input <= maximum ? input : invalid();
}
/** Exact scalar wire shape. Inconsistent totals are refused, so a damaged reply can never read as a complete backup. */
export function parseBackupInspection(input: unknown): BackupInspection {
  try {
    const raw = intentData(input, ['scope', 'formatVersion', 'sourceProfileId', 'revision', 'exported', 'authenticated', 'recoverability',
      'externalWalletKeysIncluded', 'storedCopy', 'recordCount', 'records', 'chains']);
    if (raw.scope !== 'backup-file-inspection-v1' || raw.formatVersion !== 1 || raw.exported !== true || raw.authenticated !== true ||
        raw.externalWalletKeysIncluded !== false || !STORED_COPIES.includes(raw.storedCopy as BackupStoredCopy) ||
        typeof raw.sourceProfileId !== 'string' || !/^[0-9a-f]{32}$/.test(raw.sourceProfileId)) return invalid();
    const recordCount = count(raw.recordCount, MAX_RECORDS), rows = intentData(raw.records, BACKUP_RECORD_KINDS);
    let sum = 0;
    const records = Object.freeze(Object.fromEntries(BACKUP_RECORD_KINDS.map(kind => {
      const row = intentData(rows[kind], ['total', 'readable', 'unchecked', 'unsupportedVersion', 'damaged']);
      const value = Object.freeze({ total: count(row.total, MAX_RECORDS), readable: count(row.readable, MAX_RECORDS), unchecked: count(row.unchecked, MAX_RECORDS),
        unsupportedVersion: count(row.unsupportedVersion, MAX_RECORDS), damaged: count(row.damaged, MAX_RECORDS) });
      if (value.readable + value.unchecked + value.unsupportedVersion + value.damaged !== value.total) return invalid();
      sum += value.total; return [kind, value];
    }))) as BackupInspection['records'];
    if (sum !== recordCount || raw.recoverability !== recoverabilityOf(records)) return invalid();
    const pairs = intentData(raw.chains, CHAINS);
    const chains = Object.freeze(Object.fromEntries(CHAINS.map(name => {
      const row = intentData(pairs[name], ['savedTrades', 'journalTrades', 'transactions', 'unresolved', 'unresolvedMarked', 'deployments', 'chainReferences']);
      const value = Object.freeze({ savedTrades: count(row.savedTrades, records.trade.total), journalTrades: count(row.journalTrades, records.journal.readable),
        transactions: count(row.transactions, MAX_TRANSACTIONS), unresolved: count(row.unresolved, MAX_TRANSACTIONS),
        unresolvedMarked: count(row.unresolvedMarked, MAX_TRANSACTIONS), deployments: count(row.deployments, MAX_RECORDS),
        chainReferences: count(row.chainReferences, MAX_TRANSACTIONS) });
      if (value.unresolved > value.transactions || value.unresolvedMarked > value.unresolved || value.chainReferences > value.transactions ||
          value.deployments > value.savedTrades + value.journalTrades) return invalid();
      return [name, value];
    }))) as BackupInspection['chains'];
    return Object.freeze({ scope: raw.scope, formatVersion: 1, sourceProfileId: raw.sourceProfileId, revision: count(raw.revision, MAX_REVISION),
      exported: true, authenticated: true, recoverability: raw.recoverability as BackupRecoverability, externalWalletKeysIncluded: false,
      storedCopy: raw.storedCopy as BackupStoredCopy, recordCount, records, chains });
  } catch { return invalid(); }
}
