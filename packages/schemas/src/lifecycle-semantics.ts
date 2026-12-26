/**
 * L11-3: what the stored lifecycle labels of both chains mean. It classifies one stored record's own labels only. It
 * reads no chain, proves nothing about a transaction and grants no signing, sending, release or retry authority.
 *
 *   open              the label does not settle the record; it still needs an observation or a user decision
 *   mayHaveBroadcast  this record cannot rule out that its transaction reached a network
 *   reversible        the label can later be withdrawn as `reorged` (EVM only; a Solana finalized result cannot)
 *
 * `open: false` never means "not sent": read both flags. Nor does it mean that a successor may be reserved without
 * naming this record: the journals keep their own `replacementOf` rules. 'evm' is the shared Intent vocabulary of EVM
 * records and 'solana' the native Solana record vocabulary. A shared-schema Solana intent is neither and is not
 * classified here.
 */
import { IntentSchemaError, type IntentState } from './intent.ts';
import type { SolanaRecoveryStoredState } from './solana-recovery-reference.ts';

export type LifecycleChain = 'evm' | 'solana';
/**
 * 'none': this profile's own record shows no send marker. 'unknown': a missing marker proves nothing. Even 'none' is a
 * statement about the record, not proof: a storage rollback of the same profile can hide a marker.
 */
export type SendMarker = 'unknown' | 'none' | 'marked';
export interface LifecycleSemantics {
  readonly open: boolean; readonly mayHaveBroadcast: boolean; readonly reversible: boolean;
}
/** `hasReference` is a recorded transaction hash (EVM) or signature (Solana). */
export type LifecycleLabel = { readonly hasReference: boolean; readonly sendMarker: SendMarker } & (
  | { readonly chain: 'evm'; readonly state: IntentState }
  | { readonly chain: 'solana'; readonly state: SolanaRecoveryStoredState });
/** `null` is a combination no record parser produces; it is refused. */
type Markers = Readonly<Record<SendMarker, LifecycleSemantics | null>>;
export interface LifecycleStateSemantics { readonly absent: Markers; readonly present: Markers }

const of = (open: boolean, mayHaveBroadcast: boolean, reversible: boolean): LifecycleSemantics =>
  Object.freeze({ open, mayHaveBroadcast, reversible });
const UNSENT = of(true, false, false), LIVE = of(true, true, false), LIVE_REVERSIBLE = of(true, true, true);
const SETTLED = of(false, true, false), SETTLED_REVERSIBLE = of(false, true, true);
const CLOSED_UNSENT = of(false, false, false), CLOSED_UNSENT_REVERSIBLE = of(false, false, true);
const by = (unknown: LifecycleSemantics | null, none: LifecycleSemantics | null,
  marked: LifecycleSemantics | null): Markers => Object.freeze({ unknown, none, marked });
const any = (value: LifecycleSemantics | null): Markers => by(value, value, value);
const state = (absent: Markers, present: Markers): LifecycleStateSemantics => Object.freeze({ absent, present });
const either = (value: LifecycleSemantics): LifecycleStateSemantics => state(any(value), any(value));
const NEVER = any(null);

const EVM: Readonly<Record<IntentState, LifecycleStateSemantics>> = Object.freeze({
  // Only a legacy (v1) record can carry a hash while still prepared.
  prepared: state(by(LIVE, UNSENT, null), by(LIVE, null, null)),
  'broadcast-unknown': state(by(LIVE, null, LIVE), by(LIVE, null, LIVE)),
  pending: either(LIVE_REVERSIBLE),
  confirmed: either(LIVE_REVERSIBLE),
  finalized: either(SETTLED_REVERSIBLE),
  // Without a hash, 'none' is this profile's cancelled preparation. A restored or legacy preparation ('unknown') is
  // cancelled without never-sent proof, so its original may still be included.
  // 'none' is closed because nothing was sent. After a restart the journal can still hold that value-moving record
  // until native reconciliation, so closed here does not say that the journal has released the trade.
  failed: state(by(LIVE_REVERSIBLE, CLOSED_UNSENT_REVERSIBLE, SETTLED_REVERSIBLE), any(SETTLED_REVERSIBLE)),
  reorged: either(LIVE),
  // The node lost the transaction while its nonce was unused: it can still be included until that nonce is consumed.
  // Unlike Solana 'dropped', this is not proof of non-inclusion.
  expired: either(LIVE_REVERSIBLE),
  replaced: either(SETTLED_REVERSIBLE),
});
const SOLANA: Readonly<Record<SolanaRecoveryStoredState, LifecycleStateSemantics>> = Object.freeze({
  prepared: state(by(LIVE, UNSENT, null), NEVER),
  // Signed bytes can still land even though this client has not sent them.
  signed: state(NEVER, by(LIVE, LIVE, null)),
  sendMarked: state(NEVER, by(null, null, LIVE)),
  sent: state(NEVER, by(null, null, LIVE)),
  unknown: state(NEVER, by(null, null, LIVE)),
  finalized: state(NEVER, any(SETTLED)),
  failed: state(NEVER, any(SETTLED)),
  dropped: state(by(SETTLED, CLOSED_UNSENT, SETTLED), any(SETTLED)),
  // A legacy cancellation that kept its signature is unresolved: that signature can still land.
  cancelled: state(by(SETTLED, CLOSED_UNSENT, null), by(LIVE, LIVE, null)),
});
export const LIFECYCLE_SEMANTICS = Object.freeze({ evm: EVM, solana: SOLANA });

function own<T extends object>(table: T, key: unknown): T[keyof T] {
  if (typeof key !== 'string' || !Object.hasOwn(table, key)) throw new IntentSchemaError();
  return table[key as keyof T];
}

/** Unknown chains, states and combinations throw: they must never read as closed or as never sent. */
export function lifecycleSemantics(label: LifecycleLabel): LifecycleSemantics {
  const input = label as Partial<Record<keyof LifecycleLabel, unknown>> | null | undefined;
  const states: Readonly<Record<string, LifecycleStateSemantics>> = own(LIFECYCLE_SEMANTICS, input?.chain);
  const rows = own(states, input?.state)!;
  if (typeof input?.hasReference !== 'boolean') throw new IntentSchemaError();
  const value = own(input.hasReference ? rows.present : rows.absent, input.sendMarker);
  if (value === null) throw new IntentSchemaError();
  return value;
}

/**
 * The marker key of one stored record. `sendMarkedAt` is undefined for a format without the field. `localOrigin` is
 * true only when the record's origin profile is the open one: a restored or imported copy can predate the send.
 */
export function sendMarkerOf(sendMarkedAt: number | null | undefined, localOrigin: boolean): SendMarker {
  if (typeof localOrigin !== 'boolean') throw new IntentSchemaError();
  if (sendMarkedAt === undefined) return 'unknown';
  if (sendMarkedAt === null) return localOrigin ? 'none' : 'unknown';
  if (!Number.isSafeInteger(sendMarkedAt) || sendMarkedAt < 0) throw new IntentSchemaError();
  return 'marked';
}
