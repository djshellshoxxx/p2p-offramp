/** Closed classification of authenticated private journal records. Positive validation only: a record is either one
 * canonical shared intent or one complete native Solana aggregate; everything else throws. Nothing is migrated, rewritten
 * or granted chain, signature or wallet authority. Native signatures are checked by the Solana journal, not here.
 */
import type { TradeBinding } from './core.ts';
import { decodeIntentPayload, intentData, IntentSchemaError, type Intent } from './intent.ts';
import { parseSolanaJournalAggregate } from './solana-recovery-reference.ts';

export type JournalRecordClass =
  | { readonly kind: 'shared-intent'; readonly intent: Intent }
  /** Structure only. The caller must also match the record ID to nativeSolanaJournalRecordId(binding). */
  | { readonly kind: 'native-solana'; readonly binding: TradeBinding };

/** Refusals keep the shared decoder's code, so an unrecognised record blocks exactly as it did before classification. */
export function classifyJournalRecord(input: unknown): JournalRecordClass {
  const raw = intentData(input, ['id', 'kind', 'schemaVersion', 'payload']);
  if (raw.kind !== 'journal' || typeof raw.id !== 'string' || !/^[0-9a-f]{32}$/.test(raw.id)) throw new IntentSchemaError();
  if (raw.schemaVersion !== 1 && raw.schemaVersion !== 2) throw new IntentSchemaError('UNSUPPORTED_VERSION');
  let refusal = new IntentSchemaError('UNSUPPORTED_VERSION');
  if (raw.schemaVersion === 1) {
    try { return Object.freeze({ kind: 'shared-intent', intent: decodeIntentPayload(raw.payload) }); }
    catch (error) { refusal = error as IntentSchemaError; }
  }
  // The exact key sets are disjoint (`version` versus `format`), so no payload can satisfy both decoders.
  try { return Object.freeze({ kind: 'native-solana', binding: parseSolanaJournalAggregate(raw.payload, raw.schemaVersion).binding }); }
  catch { throw refusal; }
}
/** Locator the Solana vault journal derives from the full binding. V2 records deliberately keep the v1 namespace. */
export async function nativeSolanaJournalRecordId(binding: TradeBinding): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(['p2p-offramp/solana/vault-journal/v1', binding.chain,
    binding.networkId, binding.deploymentId, binding.tradeId]));
  try {
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
    return Array.from(digest.subarray(0, 16), byte => byte.toString(16).padStart(2, '0')).join('');
  } finally { bytes.fill(0); }
}
