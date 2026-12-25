/**
 * Composition entry point for the Solana escrow client; wallet, read/send RPC and encrypted journal are injected.
 *
 *   const client = createSolanaEscrowClient({
 *     rpc, sendRpc, wallet, journal, registry, clock, margins, walletChain,
 *   });
 *   const trade = client.bind(binding, terms);              // G16 terms bound to one registry deployment
 *   const seller = await client.connect(trade, 'seller');   // explicit, user-triggered wallet connect
 *   const review = await client.prepare(trade, seller, 'release'); // journal exact bytes, no wallet prompt
 *   await client.confirm(review.value, seller);             // explicit review confirmation, one-shot capability
 *   await client.reconcile(trade);                          // poll until the intent is terminal
 *   await client.payout(trade, seller);                     // only after a finalized Released/Refunded read
 *
 * Every action reads a fresh finalized snapshot, plans against it, journals `prepared`, has the wallet sign,
 * journals the signature and the durable marker, then sends once via `sendRpc`. `recover` runs at startup: it
 * cancels this profile's unsigned `prepared` intents and reconciles signed and marked intents from chain state.
 * Nothing ever resends. `margins` are required: the default policy is chosen elsewhere, never here. A host MUST
 * dispose this client synchronously on wallet account/chain/disconnect changes; Wallet Standard sessions cannot
 * observe them here. A pending physical wallet prompt keeps its serial slot until it settles, even after
 * cancellation/disposal.
 */
import { createCoreError, createOperationId, type SolanaTermsInput } from '../../domain/index.ts';
import {
  parseIntentId, type CoreError, type CoreErrorCode, type CoreResult, type TradeBinding,
} from '../../schemas/index.ts';
import { bindSolanaTrade, isBoundSolanaTrade, type BoundSolanaTrade, type SolanaRegistryView } from './bind.ts';
import { canonicalKey, decimalU64, fail, SolanaFailure } from './codec.ts';
import { checkJournalObservation, effectVisible, exactData, isTerminal, type SolanaIntentRecord } from './intent.ts';
import {
  checkMigrationCapacity, checkedProfileId, identityForRecord, loadIntents, migrateIntents, parseReservationIdentity,
  sameReservationIdentity, supportsJournalMigration, UncertainWrite, type LoadedIntents, type SolanaJournalPort,
  type SolanaReservationIdentity,
} from './journal.ts';
import { encodeBase64 } from './message.ts';
import {
  compilePlan, parseMargins, planFund, planPayout, planRefund, planRelease, readNativeRecipient,
  readNativeRecipients, readTrustedSnapshot,
  type FundOptions, type PayoutOptions, type PlanShape, type SolanaAction, type SolanaMargins, type SolanaMessagePlan,
  type SolanaPayoutRecipientBlock,
} from './plan.ts';
import { SolanaChainReader, type SolanaEscrowSnapshot, type SolanaReadRpc } from './reader.ts';
import type { SolanaFreezeAuthorityPermit } from './policy.ts';
import {
  applyObservation, cancelIntent, isSolanaSendRpc, markAndSend, observeIntent, prepareIntent,
  recheckPreparedBlockhash, signIntent,
  type SolanaClockPort, type SolanaMissingHistory, type SolanaSendRpc, type SolanaSubmitContext, type Stored,
} from './submit.ts';
import { connectWalletRole, isWalletSession, type SolanaWalletPort, type SolanaWalletSession } from './wallet.ts';

export interface SolanaEscrowClientOptions {
  readonly rpc: SolanaReadRpc; readonly sendRpc: SolanaSendRpc; readonly wallet: SolanaWalletPort;
  readonly journal: SolanaJournalPort; readonly registry: SolanaRegistryView; readonly clock: SolanaClockPort;
  readonly margins: SolanaMargins;
  /** Wallet Standard chain id of the registry network, e.g. `solana:localnet`. */
  readonly walletChain: string;
  /** Pre-funding admission pairs; absent means no mint freeze authority is accepted for new funding. */
  readonly freezeAuthorityPermits?: readonly SolanaFreezeAuthorityPermit[];
  /** Source of intent ids; defaults to `crypto.getRandomValues`. */
  readonly random?: (length: number) => Uint8Array;
  /** Per RPC request, 1..60000 ms (default 10000). */
  readonly timeoutMs?: number;
}
export interface RebuildOption {
  /** v1 accepts a legacy id; v2 requires the complete identity from a fresh journalState view. */
  readonly rebuildOf?: string | SolanaReservationIdentity;
}
export interface SolanaSubmission {
  readonly intentId: string; readonly signature: string; readonly state: SolanaIntentRecord['state'];
}
export type PreparedSolanaActionKind = 'release' | 'refund' | 'payout';
declare const PREPARED_SOLANA_ACTION: unique symbol;
/**
 * Immutable display data plus a private, per-client capability. A copied/serialized value has no authority.
 * `message` is canonical base64 of the exact bytes to sign, including the original recent blockhash.
 */
export interface PreparedSolanaAction {
  readonly [PREPARED_SOLANA_ACTION]: true;
  readonly intentId: string; readonly action: PreparedSolanaActionKind; readonly role: SolanaWalletSession['role'];
  readonly feePayer: string; readonly binding: Readonly<TradeBinding>; readonly programId: string;
  readonly escrow: string; readonly expectedEscrowState: SolanaIntentRecord['expectedEscrowState'];
  readonly message: string; readonly blockhash: string; readonly lastValidBlockHeight: string;
  readonly shape: Readonly<PlanShape>;
}
/** Whether the buyer (after a release) and the seller (after a refund) could be credited with the principal now. */
export interface SolanaPayoutRecipients {
  readonly buyer: SolanaPayoutRecipientBlock | null; readonly seller: SolanaPayoutRecipientBlock | null;
}
/** Native funding review; the existing exit-only action type and prepare entry remain unchanged. */
export interface PreparedSolanaFunding extends Omit<PreparedSolanaAction,
  'action' | 'role' | 'expectedEscrowState' | 'shape'> {
  readonly action: 'fund'; readonly role: 'seller'; readonly expectedEscrowState: 'absent';
  readonly shape: Readonly<Extract<PlanShape, { readonly action: 'fund' }>>;
}
export interface SolanaJournalState {
  readonly version: 1 | 2; readonly revision: number; readonly migrationSupported: boolean;
  readonly entries: readonly Readonly<{ readonly record: SolanaIntentRecord;
    readonly identity: SolanaReservationIdentity | null }>[];
}
/**
 * Display-only reason beside an unchanged record. It never establishes an outcome and never permits an action,
 * a cancellation or a replacement; no field may be used as proof.
 */
export interface SolanaIntentDiagnostic {
  readonly intentId: string;
  /**
   * `expired-history-unavailable`: the transaction can no longer land, but the node cannot show whether it did.
   * `dropped-effect-visible`: a record without a signature expired, yet the escrow shows the effect it was for, so
   * another holder of that preparation or another transaction caused it.
   */
  readonly reason: 'expired-history-unavailable' | 'dropped-effect-visible';
  /** The action's effect in a finalized escrow read made after the expiry was proven; `unknown` without such a read. */
  readonly effect: 'visible' | 'absent' | 'unknown';
  /** Finalized slot of that escrow read, or null when `effect` is `unknown`. */
  readonly observedSlot: string | null;
  /** First slot the node still has (null for a dropped record), and the slot its history must reach back to. */
  readonly historyFromSlot: string | null; readonly requiredSlot: string;
}
declare const PREPARED_SOLANA_JOURNAL_MIGRATION: unique symbol;
/** Local, one-shot upgrade review. Copies and serialized data have no migration authority. */
export interface PreparedSolanaJournalMigration {
  readonly [PREPARED_SOLANA_JOURNAL_MIGRATION]: true;
  readonly binding: Readonly<TradeBinding>; readonly revision: number; readonly recordCount: number;
  readonly fromVersion: 1; readonly toVersion: 2; readonly requiresUpgradedReader: true;
}
export interface SolanaEscrowClient {
  bind(binding: TradeBinding, terms: SolanaTermsInput): CoreResult<BoundSolanaTrade>;
  connect(trade: BoundSolanaTrade, role: SolanaWalletSession['role']): Promise<CoreResult<SolanaWalletSession>>;
  read(trade: BoundSolanaTrade): Promise<CoreResult<SolanaEscrowSnapshot>>;
  /**
   * Advice for both parties, also before funding; native trades only. It fails when either wallet cannot be read,
   * and never opens or closes an action: funding, release and refund ignore it, and a payout reads its own stored
   * recipient, never the counterparty.
   */
  payoutRecipients(trade: BoundSolanaTrade): Promise<CoreResult<SolanaPayoutRecipients>>;
  /**
   * Exit actions only. Persists an exact-message review; never signs or sends. A native payout here, in `payout`
   * and at both rechecks of `confirm` is refused with `LIMIT_EXCEEDED` when the stored recipient cannot be
   * credited; `solanaPayoutBlock(result.error)` then gives the reason and exact shortfall.
   */
  prepare(trade: BoundSolanaTrade, session: SolanaWalletSession, action: PreparedSolanaActionKind,
    options?: PayoutOptions & RebuildOption): Promise<CoreResult<PreparedSolanaAction>>;
  /** Explicit native funding review. Persists exact bytes with no wallet prompt or broadcast. */
  prepareFunding(trade: BoundSolanaTrade, session: SolanaWalletSession,
    options?: FundOptions & RebuildOption): Promise<CoreResult<PreparedSolanaFunding>>;
  /** Consumes a review before awaiting anything. Rechecks finalized eligibility and original blockhash. */
  confirm(prepared: PreparedSolanaAction | PreparedSolanaFunding,
    session: SolanaWalletSession): Promise<CoreResult<SolanaSubmission>>;
  /** Revokes this client's review immediately; cancels only its own unsigned `prepared` journal record. */
  cancel(prepared: PreparedSolanaAction | PreparedSolanaFunding): Promise<CoreResult<void>>;
  fund(trade: BoundSolanaTrade, session: SolanaWalletSession, options?: FundOptions & RebuildOption):
    Promise<CoreResult<SolanaSubmission>>;
  release(trade: BoundSolanaTrade, session: SolanaWalletSession, options?: RebuildOption):
    Promise<CoreResult<SolanaSubmission>>;
  refund(trade: BoundSolanaTrade, session: SolanaWalletSession, options?: RebuildOption):
    Promise<CoreResult<SolanaSubmission>>;
  payout(trade: BoundSolanaTrade, session: SolanaWalletSession, options?: PayoutOptions & RebuildOption):
    Promise<CoreResult<SolanaSubmission>>;
  /** Observes every open intent (except unsigned local preparations) from chain state and journals outcomes. */
  reconcile(trade: BoundSolanaTrade): Promise<CoreResult<readonly SolanaIntentRecord[]>>;
  /** Startup: cancels this profile's unsigned `prepared` intents, then reconciles the rest. */
  recover(trade: BoundSolanaTrade): Promise<CoreResult<readonly SolanaIntentRecord[]>>;
  intents(trade: BoundSolanaTrade): Promise<CoreResult<readonly SolanaIntentRecord[]>>;
  /**
   * Explains records the last `reconcile` or `recover` of this client could not settle, plus dropped unsigned
   * records whose effect is visible. Reads the journal, and the escrow only when there is something to explain.
   */
  explainIntents(trade: BoundSolanaTrade): Promise<CoreResult<readonly SolanaIntentDiagnostic[]>>;
  /** Fresh private journal state, including full v2 references; no RPC or wallet operation. */
  journalState(trade: BoundSolanaTrade): Promise<CoreResult<SolanaJournalState>>;
  /** Explicit compatibility review only. Migration is never performed during an action or recovery. */
  prepareJournalMigration(trade: BoundSolanaTrade): Promise<CoreResult<PreparedSolanaJournalMigration>>;
  /** Consumes the exact review and migrates without retirement, wallet access or network requests. */
  confirmJournalMigration(review: PreparedSolanaJournalMigration): Promise<CoreResult<SolanaJournalState>>;
  dispose(): void;
}

const failure = (code: CoreErrorCode): CoreResult<never> =>
  ({ ok: false, error: createCoreError(code, { operationId: createOperationId(), readOnly: false }) });
const value = <T>(result: CoreResult<T>): T => result.ok ? result.value : fail(result.error.code);
const codeOf = (error: unknown): CoreErrorCode => error instanceof UncertainWrite ? 'UNAVAILABLE'
  : error instanceof SolanaFailure ? error.code : 'UNAVAILABLE';
/** Kept beside the fixed public error, whose shape stays unchanged. */
const PAYOUT_BLOCKS = new WeakMap<object, SolanaPayoutRecipientBlock>();
class PayoutRecipientRefusal extends SolanaFailure {
  readonly block: SolanaPayoutRecipientBlock;
  constructor(block: SolanaPayoutRecipientBlock) { super('LIMIT_EXCEEDED'); this.block = block; }
}
/** The recipient reason of a payout this module refused, or null for every other error (copies included). */
export const solanaPayoutBlock = (error: CoreError): SolanaPayoutRecipientBlock | null =>
  PAYOUT_BLOCKS.get(error) ?? null;
function failed(error: unknown): CoreResult<never> {
  const result = failure(codeOf(error));
  if (!result.ok && error instanceof PayoutRecipientRefusal) PAYOUT_BLOCKS.set(result.error, error.block);
  return result;
}
const isLocalPreMarker = (record: SolanaIntentRecord, profile: string) =>
  (record.state === 'prepared' || record.state === 'signed') && record.sendMarkedAt === null &&
  record.originProfileId === profile;
const isLocalUnsigned = (record: SolanaIntentRecord, profile: string) =>
  record.state === 'prepared' && record.signature === null && record.sendMarkedAt === null &&
  record.originProfileId === profile;

interface Planner {
  readonly action: SolanaAction;
  readonly plan: (snapshot: SolanaEscrowSnapshot) => CoreResult<SolanaMessagePlan>;
}
interface Preparation {
  readonly trade: BoundSolanaTrade; readonly session: SolanaWalletSession; readonly stored: Stored;
  readonly plan: Planner; readonly context: SolanaSubmitContext; readonly epoch: number;
  status: 'prepared' | 'confirming' | 'consumed'; revoked: boolean;
}
interface MigrationPreparation {
  readonly trade: BoundSolanaTrade; readonly revision: number; readonly profileId: string;
  readonly epoch: number; consumed: boolean;
}

function captureRebuild(input: unknown): string | SolanaReservationIdentity {
  if (typeof input === 'string') {
    try { return parseIntentId(input); } catch { return fail('INVALID_INPUT'); }
  }
  return parseReservationIdentity(input);
}

function snapshotOptions(input: unknown, allowed: readonly string[]): Record<string, unknown> {
  try {
    const keys = Reflect.ownKeys(input as object);
    if (keys.some(key => typeof key !== 'string' || !allowed.includes(key))) return fail('INVALID_INPUT');
    return exactData(input, keys as string[]);
  } catch { return fail('INVALID_INPUT'); }
}

function captureRebuildOption(input: RebuildOption): Readonly<RebuildOption> {
  const raw = snapshotOptions(input, ['rebuildOf']);
  const copy: { rebuildOf?: string | SolanaReservationIdentity } = {};
  if (raw.rebuildOf !== undefined) copy.rebuildOf = captureRebuild(raw.rebuildOf);
  return Object.freeze(copy);
}

function fundingOptions(input: FundOptions & RebuildOption): Readonly<FundOptions & RebuildOption> {
  const raw = snapshotOptions(input, ['sellerTokenAccount', 'rebuildOf']);
  const copy: { sellerTokenAccount?: string; rebuildOf?: string | SolanaReservationIdentity } = {};
  if (raw.sellerTokenAccount !== undefined) {
    copy.sellerTokenAccount = canonicalKey(raw.sellerTokenAccount, 'INVALID_INPUT');
  }
  if (raw.rebuildOf !== undefined) copy.rebuildOf = captureRebuild(raw.rebuildOf);
  return Object.freeze(copy);
}

/** Capture user review options before the first await; no provider getter or later mutation can change them. */
function reviewOptions(input: PayoutOptions & RebuildOption): Readonly<PayoutOptions & RebuildOption> {
  const raw = snapshotOptions(input, ['createAta', 'maxRentTopUpLamports', 'rebuildOf']);
  const copy: { createAta?: boolean; maxRentTopUpLamports?: string;
    rebuildOf?: string | SolanaReservationIdentity } = {};
  if (raw.createAta !== undefined) {
    if (typeof raw.createAta !== 'boolean') return fail('INVALID_INPUT');
    copy.createAta = raw.createAta;
  }
  if (raw.maxRentTopUpLamports !== undefined) {
    decimalU64(raw.maxRentTopUpLamports);
    copy.maxRentTopUpLamports = raw.maxRentTopUpLamports as string;
  }
  if (raw.rebuildOf !== undefined) {
    copy.rebuildOf = captureRebuild(raw.rebuildOf);
  }
  return Object.freeze(copy);
}

/** Ignore only fields a legitimate intent transition can change; all reviewed identity/bytes stay exact. */
function samePreparation(first: SolanaIntentRecord, second: SolanaIntentRecord): boolean {
  const original = (record: SolanaIntentRecord) => ({ ...record, state: 'prepared', signature: null,
    sendMarkedAt: null, outcome: null, updatedAt: record.createdAt });
  return JSON.stringify(original(first)) === JSON.stringify(original(second));
}

export function createSolanaEscrowClient(options: SolanaEscrowClientOptions): SolanaEscrowClient {
  if (!options || typeof options !== 'object') fail('INVALID_INPUT');
  const { rpc, sendRpc, wallet, journal, registry, clock, walletChain } = options;
  if (!rpc || typeof rpc !== 'object' || !isSolanaSendRpc(sendRpc) ||
      (sendRpc as unknown) === (rpc as unknown)) fail('INVALID_INPUT');
  const margins = parseMargins(options.margins);
  const timeoutMs = options.timeoutMs ?? 10_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) fail('INVALID_INPUT');
  const random = options.random ?? ((length: number) => crypto.getRandomValues(new Uint8Array(length)));
  const reader = new SolanaChainReader({ rpc, registry, timeoutMs,
    now: () => clock.now(), freezeAuthorityPermits: options.freezeAuthorityPermits ?? [] });
  let disposed = false, sequence = 0;
  const assertActive = () => {
    if (disposed) fail('CANCELLED');
    // A vault-backed journal revokes this capability synchronously on lock, including after a marker CAS.
    checkedProfileId(journal);
  };
  const context: SolanaSubmitContext = {
    rpc, sendRpc, journal, clock, random, timeoutMs, floors: new Map(), assertActive,
  };
  const locks = new Map<string, Promise<unknown>>();
  const sessions = new WeakMap<object, { readonly binding: TradeBinding; readonly profileId: string }>();
  const preparations = new WeakMap<object, Preparation>();
  const migrations = new WeakMap<object, MigrationPreparation>();
  /** Per trade, what the last reconciliation could not prove. In memory only: explanation, never evidence. */
  const unproven = new Map<string, ReadonlyMap<string, SolanaMissingHistory>>();
  const authorityEpochs = new Map<string, number>();
  const tradeKey = (trade: BoundSolanaTrade) =>
    `${trade.binding.networkId}:${trade.binding.deploymentId}:${trade.binding.tradeId}`;
  const authorityEpoch = (trade: BoundSolanaTrade) => authorityEpochs.get(tradeKey(trade)) ?? 0;
  const revokeTradeReviews = (trade: BoundSolanaTrade) =>
    authorityEpochs.set(tradeKey(trade), authorityEpoch(trade) + 1);

  /** One operation per trade at a time in this instance; other tabs are fenced by the journal CAS. */
  function serialized<T>(trade: BoundSolanaTrade, work: () => Promise<T>): Promise<CoreResult<T>> {
    if (disposed) return Promise.resolve(failure('CANCELLED'));
    if (!isBoundSolanaTrade(trade)) return Promise.resolve(failure('INVALID_INPUT'));
    const key = tradeKey(trade);
    const run = (locks.get(key) ?? Promise.resolve()).then(async (): Promise<CoreResult<T>> => {
      if (disposed) return failure('CANCELLED');
      try { return { ok: true, value: await work() }; } catch (error) { return failed(error); }
    });
    locks.set(key, run.then(() => undefined));
    return run;
  }
  const request = () => ({ generation: 0, requestSequence: ++sequence, signal: new AbortController().signal });
  const checkRecords = (records: readonly SolanaIntentRecord[], snapshot: SolanaEscrowSnapshot) =>
    checkJournalObservation(records, snapshot.live.height, snapshot.escrow?.state ?? 'absent',
      snapshot.escrow?.paidOut ?? false);
  const read = async (trade: BoundSolanaTrade, records?: readonly SolanaIntentRecord[]) => {
    const snapshot = value(await readTrustedSnapshot(reader, trade, request()));
    if (records) checkRecords(records, snapshot);
    return snapshot;
  };
  /** A plan against a fresh read. Only a native payout also reads its recipient; no other action depends on it. */
  const planFresh = async (trade: BoundSolanaTrade, planner: Planner, records?: readonly SolanaIntentRecord[]) => {
    const snapshot = await read(trade, records), planned = value(planner.plan(snapshot));
    if (planner.action !== 'payout' || trade.terms.assetKind !== 'native') return planned;
    const recipient = planned.expectedEscrowState === 'released' ? 'buyer' : 'seller';
    const block = await readNativeRecipient(reader, trade, snapshot, recipient, request());
    if (block !== null) throw new PayoutRecipientRefusal(block);
    return planned;
  };

  function storedFrom(loaded: LoadedIntents, record: SolanaIntentRecord, revision = loaded.revision): Stored {
    return { record, revision, identity: identityForRecord(loaded, record) };
  }
  function sameStoredIdentity(first: Stored, second: Stored): boolean {
    if (first.identity === null || second.identity === null) return first.identity === second.identity;
    return sameReservationIdentity(first.identity, second.identity);
  }
  function journalView(loaded: LoadedIntents): SolanaJournalState {
    return Object.freeze({ version: loaded.version, revision: loaded.revision,
      migrationSupported: loaded.version === 1 && supportsJournalMigration(journal),
      entries: Object.freeze(loaded.records.map(record => Object.freeze({ record,
        identity: identityForRecord(loaded, record) }))) });
  }

  async function cancelLocal(trade: BoundSolanaTrade, original: Stored): Promise<void> {
    try {
      if (checkedProfileId(journal) !== original.record.originProfileId) return;
      const loaded = await loadIntents(journal, trade);
      const record = loaded.records.find(entry => entry.intentId === original.record.intentId);
      if (record && sameStoredIdentity(storedFrom(loaded, record), original) &&
          samePreparation(record, original.record) && isLocalUnsigned(record, checkedProfileId(journal))) {
        await cancelIntent(context, trade, { record, revision: loaded.revision, identity: original.identity });
      }
    } catch { /* recover() cancels unsigned records later; signed records reconcile. */ }
  }

  function checkSession(trade: BoundSolanaTrade, session: SolanaWalletSession): void {
    if (!isWalletSession(session) || session.tradeId !== trade.binding.tradeId) return fail('UNAUTHORIZED');
    if (session.chain !== walletChain) return fail('WRONG_CHAIN');
    const connected = sessions.get(session);
    if (!connected || connected.binding.networkId !== trade.binding.networkId ||
        connected.binding.deploymentId !== trade.binding.deploymentId ||
        connected.binding.tradeId !== trade.binding.tradeId) return fail('UNAUTHORIZED');
    if (connected.profileId !== checkedProfileId(journal)) return fail('LOCKED');
  }

  async function submitPrepared(
    trade: BoundSolanaTrade, session: SolanaWalletSession, original: Stored, active: SolanaSubmitContext,
    revalidate: (stored: Stored) => Promise<Stored>,
  ): Promise<SolanaSubmission> {
    let stored = original, signed;
    try {
      active.assertActive?.();
      stored = await revalidate(stored);
      active.assertActive?.();
      const result = await signIntent(active, trade, stored, session);
      stored = result; signed = result.signed;
      active.assertActive?.();
      // The wallet may remain open past expiry or a chain-state change. Never send that late approval.
      stored = await revalidate(stored);
      active.assertActive?.();
    } catch (error) {
      await cancelLocal(trade, original);
      throw error;
    }
    stored = await markAndSend(active, trade, stored, signed);
    return Object.freeze({ intentId: stored.record.intentId, signature: signed.signature, state: stored.record.state });
  }

  async function act(
    trade: BoundSolanaTrade, session: SolanaWalletSession,
    rebuildOf: string | SolanaReservationIdentity | undefined, plan: Planner,
  ): Promise<SolanaSubmission> {
    checkSession(trade, session);
    const replacement = rebuildOf === undefined ? null : captureRebuild(rebuildOf), epoch = authorityEpoch(trade);
    const active = { ...context, assertActive: () => {
      assertActive();
      if (authorityEpoch(trade) !== epoch) fail('CANCELLED');
      checkSession(trade, session);
    } };
    const planned = await planFresh(trade, plan);
    active.assertActive();
    if (planned.role !== session.role || planned.feePayer !== session.address) return fail('UNAUTHORIZED');
    const stored = await prepareIntent(active, trade, planned, replacement);
    return submitPrepared(trade, session, stored, active,
      current => revalidatePrepared({ trade, stored, plan, context: active }, current));
  }

  function directAction<T extends RebuildOption>(
    trade: BoundSolanaTrade, session: SolanaWalletSession, extra: T, capture: (input: T) => Readonly<T>,
    action: SolanaAction,
    plan: (snapshot: SolanaEscrowSnapshot, options: Readonly<T>) => CoreResult<SolanaMessagePlan>,
  ): Promise<CoreResult<SolanaSubmission>> {
    try {
      const captured = capture(extra);
      return serialized(trade, () => act(trade, session, captured.rebuildOf,
        { action, plan: snapshot => plan(snapshot, captured) }));
    } catch (error) { return Promise.resolve(failure(codeOf(error))); }
  }

  function prepareReview(
    trade: BoundSolanaTrade, session: SolanaWalletSession, action: PreparedSolanaActionKind,
    extra: Readonly<PayoutOptions & RebuildOption>,
  ): Promise<PreparedSolanaAction>;
  function prepareReview(
    trade: BoundSolanaTrade, session: SolanaWalletSession, action: 'fund',
    extra: Readonly<FundOptions & RebuildOption>,
  ): Promise<PreparedSolanaFunding>;
  async function prepareReview(
    trade: BoundSolanaTrade, session: SolanaWalletSession, action: PreparedSolanaActionKind | 'fund',
    extra: Readonly<FundOptions & PayoutOptions & RebuildOption>,
  ): Promise<PreparedSolanaAction | PreparedSolanaFunding> {
    assertActive(); checkSession(trade, session);
    const profile = checkedProfileId(journal), epoch = authorityEpoch(trade);
    let preparation: Preparation | undefined;
    const active: SolanaSubmitContext = { ...context, assertActive: () => {
      assertActive();
      if (authorityEpoch(trade) !== epoch) fail('CANCELLED');
      if (checkedProfileId(journal) !== profile) fail('LOCKED');
      if (preparation?.revoked) fail('CANCELLED');
      checkSession(trade, session);
    } };
    const plan: Planner = { action, plan: snapshot => action === 'fund'
      ? planFund(trade, snapshot, session.role, margins, extra)
      : action === 'release' ? planRelease(trade, snapshot, session.role, margins)
      : action === 'refund' ? planRefund(trade, snapshot, session.role, margins)
        : planPayout(trade, snapshot, session.role, extra) };
    const planned = await planFresh(trade, plan);
    active.assertActive?.();
    if (planned.role !== session.role || planned.feePayer !== session.address) return fail('UNAUTHORIZED');
    const stored = await prepareIntent(active, trade, planned, extra.rebuildOf ?? null);
    try { active.assertActive?.(); } catch (error) { await cancelLocal(trade, stored); throw error; }
    preparation = { trade, session, stored, plan, context: active, epoch, status: 'prepared', revoked: false };
    const record = stored.record;
    const view = Object.freeze({ intentId: record.intentId, action, role: record.role, feePayer: record.feePayer,
      binding: Object.freeze({ ...record.binding }), programId: record.programId, escrow: record.escrow,
      expectedEscrowState: record.expectedEscrowState, message: record.message, blockhash: record.blockhash,
      lastValidBlockHeight: record.lastValidBlockHeight, shape: Object.freeze({ ...planned.shape }),
    }) as PreparedSolanaAction | PreparedSolanaFunding;
    preparations.set(view, preparation);
    return view;
  }

  async function revalidatePrepared(
    preparation: Pick<Preparation, 'trade' | 'context' | 'stored' | 'plan'>, stored: Stored,
  ): Promise<Stored> {
    const { trade, context: active } = preparation;
    active.assertActive?.();
    const loaded = await loadIntents(journal, trade);
    active.assertActive?.();
    const record = loaded.records.find(entry => entry.intentId === stored.record.intentId);
    if (!record || !sameStoredIdentity(storedFrom(loaded, record), preparation.stored) ||
        !samePreparation(record, preparation.stored.record)) return fail('INTEGRITY_FAILURE');
    if (record.state !== stored.record.state || record.signature !== stored.record.signature ||
        !isLocalPreMarker(record, preparation.stored.record.originProfileId)) return fail('CONFLICT');
    const planned = await planFresh(trade, preparation.plan, loaded.records);
    active.assertActive?.();
    if (planned.role !== record.role || planned.feePayer !== record.feePayer ||
        planned.action !== record.action || planned.expectedEscrowState !== record.expectedEscrowState ||
        encodeBase64(compilePlan(planned, record.blockhash)) !== record.message) return fail('CONFLICT');
    await recheckPreparedBlockhash(active, trade, record, planned);
    active.assertActive?.();
    return { record, revision: loaded.revision, identity: preparation.stored.identity };
  }

  function confirm(
    prepared: PreparedSolanaAction | PreparedSolanaFunding, session: SolanaWalletSession,
  ): Promise<CoreResult<SolanaSubmission>> {
    const preparation = preparations.get(prepared);
    if (!preparation) return Promise.resolve(failure('UNAUTHORIZED'));
    if (preparation.status !== 'prepared' || preparation.revoked) return Promise.resolve(failure('CONFLICT'));
    // Consume before enqueueing: duplicate calls can never enter the wallet, even across pending reads.
    preparation.status = 'confirming';
    return serialized(preparation.trade, async () => {
      try {
        return await submitPrepared(preparation.trade, preparation.session, preparation.stored, preparation.context,
          stored => {
            if (session !== preparation.session) return Promise.reject(new SolanaFailure('UNAUTHORIZED'));
            return revalidatePrepared(preparation, stored);
          });
      } finally { preparation.status = 'consumed'; }
    });
  }

  function cancel(prepared: PreparedSolanaAction | PreparedSolanaFunding): Promise<CoreResult<void>> {
    const preparation = preparations.get(prepared);
    if (!preparation) return Promise.resolve(failure('UNAUTHORIZED'));
    if (preparation.status === 'consumed' || preparation.revoked) return Promise.resolve(failure('CONFLICT'));
    // Revocation is synchronous. Cleanup queues behind a physical signing call, rather than freeing its slot.
    preparation.revoked = true;
    return serialized(preparation.trade, async () => {
      try {
        assertActive();
        if (authorityEpoch(preparation.trade) !== preparation.epoch) return fail('CANCELLED');
        const original = preparation.stored.record;
        if (checkedProfileId(journal) !== original.originProfileId) return fail('LOCKED');
        const loaded = await loadIntents(journal, preparation.trade);
        const record = loaded.records.find(entry => entry.intentId === original.intentId);
        if (!record || !sameStoredIdentity(storedFrom(loaded, record), preparation.stored) ||
            !samePreparation(record, original)) return fail('INTEGRITY_FAILURE');
        if (checkedProfileId(journal) !== original.originProfileId) return fail('LOCKED');
        if (record.state === 'cancelled') return;
        if (!isLocalUnsigned(record, original.originProfileId)) return fail('CONFLICT');
        await cancelIntent(context, preparation.trade, { record, revision: loaded.revision,
          identity: preparation.stored.identity });
      } finally { preparation.status = 'consumed'; }
    });
  }

  async function reconcileAll(trade: BoundSolanaTrade): Promise<readonly SolanaIntentRecord[]> {
    const profile = checkedProfileId(journal), missing = new Map<string, SolanaMissingHistory>();
    unproven.delete(tradeKey(trade));
    let loaded = await loadIntents(journal, trade), revision = loaded.revision;
    // A legacy journal may contain several unobserved signatures. Each earlier CAS in this
    // pass also constrains the next read, even before the final full journal reload.
    const observed = [...loaded.records];
    for (const [index, record] of loaded.records.entries()) {
      if (isTerminal(record) || isLocalUnsigned(record, profile)) continue;
      const observation = await observeIntent(context, trade, record);
      if (observation.kind === 'open' && observation.missingHistory) {
        missing.set(record.intentId, observation.missingHistory);
      }
      if (observation.kind === 'landed' && observation.err === null) {
        const snapshot = await read(trade, observed);
        // Not yet visible to this finalized read: try again later. Visible but absent: the status was false.
        if (BigInt(snapshot.live.height) < BigInt(observation.slot)) continue;
        if (!snapshot.escrow || !effectVisible(record, snapshot.escrow.state, snapshot.escrow.paidOut))
          return fail('INTEGRITY_FAILURE');
      }
      const applied = await applyObservation(context, trade, storedFrom(loaded, record, revision), observation);
      observed[index] = applied.record;
      revision = applied.revision;
    }
    loaded = await loadIntents(journal, trade);
    if (missing.size > 0) unproven.set(tradeKey(trade), missing);
    return loaded.records;
  }

  async function explainAll(trade: BoundSolanaTrade): Promise<readonly SolanaIntentDiagnostic[]> {
    assertActive();
    const { records } = await loadIntents(journal, trade), missing = unproven.get(tradeKey(trade));
    assertActive();
    const open = records.filter(record => !isTerminal(record) && missing?.has(record.intentId));
    // Without a signature the drop proof covers only the expiry. A finalized one of this action names the sender.
    const dropped = records.filter(record => record.state === 'dropped' && record.signature === null &&
      !records.some(other => other.action === record.action && other.state === 'finalized'));
    if (open.length + dropped.length === 0) return [];
    let snapshot: SolanaEscrowSnapshot | null = null;
    try { snapshot = await read(trade, records); } catch { /* The effect stays unknown. */ }
    assertActive();
    const visible = (record: SolanaIntentRecord) => snapshot !== null &&
      effectVisible(record, snapshot.escrow?.state ?? 'absent', snapshot.escrow?.paidOut ?? false);
    const slot = snapshot?.live.height ?? null;
    return Object.freeze([...open.map((record): SolanaIntentDiagnostic => {
      const history = missing!.get(record.intentId)!;
      // An older read may precede a landing, so it can show the effect but never its absence.
      const effect = visible(record) ? 'visible'
        : slot !== null && BigInt(slot) >= BigInt(history.expiredAtSlot) ? 'absent' : 'unknown';
      return Object.freeze({ intentId: record.intentId, reason: 'expired-history-unavailable', effect,
        observedSlot: effect === 'unknown' ? null : slot, historyFromSlot: history.firstAvailableSlot,
        requiredSlot: history.requiredSlot });
    }), ...dropped.filter(visible).map((record): SolanaIntentDiagnostic => Object.freeze({
      intentId: record.intentId, reason: 'dropped-effect-visible', effect: 'visible', observedSlot: slot,
      historyFromSlot: null, requiredSlot: record.blockhashSlot }))]);
  }

  async function prepareJournalMigration(trade: BoundSolanaTrade): Promise<PreparedSolanaJournalMigration> {
    assertActive();
    if (!supportsJournalMigration(journal)) return fail('UNSUPPORTED_VERSION');
    const profileId = checkedProfileId(journal), epoch = authorityEpoch(trade);
    const loaded = await loadIntents(journal, trade);
    assertActive();
    if (checkedProfileId(journal) !== profileId) return fail('LOCKED');
    if (!supportsJournalMigration(journal)) return fail('UNSUPPORTED_VERSION');
    if (loaded.version !== 1) return fail('CONFLICT');
    checkMigrationCapacity(loaded.revision, loaded.records);
    const view = Object.freeze({ binding: Object.freeze({ ...trade.binding }), revision: loaded.revision,
      recordCount: loaded.records.length, fromVersion: 1, toVersion: 2, requiresUpgradedReader: true,
    }) as PreparedSolanaJournalMigration;
    migrations.set(view, { trade, revision: loaded.revision, profileId, epoch, consumed: false });
    return view;
  }

  function confirmJournalMigration(review: PreparedSolanaJournalMigration): Promise<CoreResult<SolanaJournalState>> {
    const migration = migrations.get(review);
    if (!migration) return Promise.resolve(failure('UNAUTHORIZED'));
    if (migration.consumed) return Promise.resolve(failure('CONFLICT'));
    migration.consumed = true;
    return serialized(migration.trade, async () => {
      assertActive();
      if (!supportsJournalMigration(journal)) return fail('UNSUPPORTED_VERSION');
      if (checkedProfileId(journal) !== migration.profileId) return fail('LOCKED');
      if (authorityEpoch(migration.trade) !== migration.epoch) return fail('CONFLICT');
      let loaded: LoadedIntents;
      try { loaded = await migrateIntents(journal, migration.trade, migration.revision); }
      catch (error) {
        if (error instanceof UncertainWrite ||
            ['UNAVAILABLE', 'TIMEOUT', 'CANCELLED', 'BROADCAST_UNKNOWN'].includes(codeOf(error))) {
          revokeTradeReviews(migration.trade);
        }
        throw error;
      }
      revokeTradeReviews(migration.trade);
      assertActive();
      if (checkedProfileId(journal) !== migration.profileId) return fail('LOCKED');
      return journalView(loaded);
    });
  }

  return Object.freeze({
    bind: (binding: TradeBinding, terms: SolanaTermsInput) => bindSolanaTrade(registry, binding, terms),
    connect: async (trade: BoundSolanaTrade, role: SolanaWalletSession['role']) => {
      try {
        assertActive();
        const profileId = checkedProfileId(journal);
        const result = await connectWalletRole(wallet, trade, role, walletChain);
        assertActive();
        if (checkedProfileId(journal) !== profileId) return failure('LOCKED');
        if (result.ok) sessions.set(result.value, { binding: trade.binding, profileId });
        return result;
      } catch (error) { return failure(codeOf(error)); }
    },
    read: (trade: BoundSolanaTrade) => serialized(trade, async () =>
      read(trade, (await loadIntents(journal, trade)).records)),
    payoutRecipients: (trade: BoundSolanaTrade) => serialized(trade, () =>
      readNativeRecipients(reader, trade, request)),
    prepare: (trade: BoundSolanaTrade, session: SolanaWalletSession, action: PreparedSolanaActionKind,
      extra: PayoutOptions & RebuildOption = {}) => {
      try {
        if (action !== 'release' && action !== 'refund' && action !== 'payout') {
          return Promise.resolve(failure('INVALID_INPUT'));
        }
        const captured = reviewOptions(extra);
        return serialized(trade, () => prepareReview(trade, session, action, captured));
      } catch (error) { return Promise.resolve(failure(codeOf(error))); }
    },
    prepareFunding: (trade: BoundSolanaTrade, session: SolanaWalletSession,
      extra: FundOptions & RebuildOption = {}) => {
      try {
        const captured = fundingOptions(extra);
        return serialized(trade, () => prepareReview(trade, session, 'fund', captured));
      } catch (error) { return Promise.resolve(failure(codeOf(error))); }
    },
    confirm, cancel,
    fund: (trade: BoundSolanaTrade, session: SolanaWalletSession, extra: FundOptions & RebuildOption = {}) =>
      directAction(trade, session, extra, fundingOptions, 'fund',
        (snapshot, captured) => planFund(trade, snapshot, session.role, margins, captured)),
    release: (trade: BoundSolanaTrade, session: SolanaWalletSession, extra: RebuildOption = {}) =>
      directAction(trade, session, extra, captureRebuildOption, 'release',
        snapshot => planRelease(trade, snapshot, session.role, margins)),
    refund: (trade: BoundSolanaTrade, session: SolanaWalletSession, extra: RebuildOption = {}) =>
      directAction(trade, session, extra, captureRebuildOption, 'refund',
        snapshot => planRefund(trade, snapshot, session.role, margins)),
    payout: (trade: BoundSolanaTrade, session: SolanaWalletSession, extra: PayoutOptions & RebuildOption = {}) =>
      directAction(trade, session, extra, reviewOptions, 'payout',
        (snapshot, captured) => planPayout(trade, snapshot, session.role, captured)),
    reconcile: (trade: BoundSolanaTrade) => serialized(trade, () => reconcileAll(trade)),
    recover: (trade: BoundSolanaTrade) => serialized(trade, async () => {
      const profile = checkedProfileId(journal), loaded = await loadIntents(journal, trade);
      let revision = loaded.revision;
      for (const record of loaded.records) {
        if (!isLocalUnsigned(record, profile)) continue;
        revision = (await cancelIntent(context, trade, storedFrom(loaded, record, revision))).revision;
      }
      return reconcileAll(trade);
    }),
    intents: (trade: BoundSolanaTrade) => serialized(trade, async () => (await loadIntents(journal, trade))
      .records),
    explainIntents: (trade: BoundSolanaTrade) => serialized(trade, () => explainAll(trade)),
    journalState: (trade: BoundSolanaTrade) => serialized(trade, async () => {
      assertActive(); const loaded = await loadIntents(journal, trade); assertActive(); return journalView(loaded);
    }),
    prepareJournalMigration: (trade: BoundSolanaTrade) => serialized(trade, () => prepareJournalMigration(trade)),
    confirmJournalMigration,
    dispose: () => { if (!disposed) { disposed = true; reader.dispose(); } },
  });
}
