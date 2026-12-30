/**
 * G12 EVM transaction lifecycle: reserve -> prepare -> durable send-started -> one wallet send -> record hash ->
 * reconcile to the registry finality policy. The explicit localnet profile injects the provider.
 * Chain reads arrive through an injected reader port (implemented over EIP-1193 by
 * packages/wallet/src/evm-submit.ts) and are retried only through read-retry.ts; the single send-capable call is
 * an injected EIP-1193 `request` and is never retried.
 *
 * Reconciliation never resends. It classifies an intent from chain state alone: the transaction receipt (checked
 * against the canonical block hash at its height), the transaction body (sender, nonce, destination, calldata,
 * value), the account nonce compared with the recorded nonce, and the escrow trade state read through the G08
 * authority reducer (authority.ts), whose contradiction detection is the reorg signal.
 */
import type { ChainObservation, CoreErrorCode, CoreResult, Intent, NetworkV1, TradeBinding } from '../../schemas/index.ts';
import { encodeBase64url, parseTradeBinding, sameBinding } from '../../schemas/index.ts';
import { createTradeAuthority, type ReconcileRequest, type TradeAuthority } from './authority.ts';
import { createCoreError, createOperationId } from './errors.ts';
import { LIFECYCLE_TRANSITIONS, type LifecycleJournal } from './intent-journal.ts';
import { retryRead, type ReadRetryOptions } from './read-retry.ts';

export type EscrowState = ChainObservation['state'];
export type Eip1193Request = (args: { readonly method: string; readonly params?: readonly unknown[] }) => Promise<unknown>;
/** Decimal block number and 0x-prefixed lowercase 32-byte hash. */
export interface EvmBlockRef { readonly number: string; readonly hash: string }
export interface EvmReceiptView {
  readonly transactionHash: string; readonly blockNumber: string; readonly blockHash: string; readonly status: 'success' | 'reverted';
  readonly transactionIndex?: string; readonly from?: string; readonly to?: string | null;
}
export interface EvmTransactionView {
  readonly hash: string; readonly from: string; readonly to: string | null; readonly nonce: string; readonly input: string; readonly value: string;
  readonly blockNumber: string | null; readonly blockHash?: string | null; readonly transactionIndex?: string | null;
}
/** Idempotent chain reads only. Every method is retried by read-retry.ts; none may send or sign. */
export interface EvmChainReader {
  chainId(signal: AbortSignal): Promise<CoreResult<string>>;
  head(tag: 'latest' | 'finalized', signal: AbortSignal): Promise<CoreResult<EvmBlockRef | null>>;
  blockHashAt(number: string, signal: AbortSignal): Promise<CoreResult<string | null>>;
  /**
   * Pool nonce (`pending`), or the consumed nonce at exactly the given canonical block. A reader that cannot answer
   * for that block must fail with UNAVAILABLE. It must never answer for another block or a tag instead.
   */
  transactionCount(account: string, at: 'pending' | { readonly blockHash: string }, signal: AbortSignal): Promise<CoreResult<string>>;
  transaction(hash: string, signal: AbortSignal): Promise<CoreResult<EvmTransactionView | null>>;
  receipt(hash: string, signal: AbortSignal): Promise<CoreResult<EvmReceiptView | null>>;
  /** Escrow trade state at a decimal block number. When supplied, bind to the already-observed canonical hash. */
  escrowState(binding: TradeBinding, blockNumber: string, signal: AbortSignal, expectedBlockHash?: string): Promise<CoreResult<EscrowState>>;
  /** Native-decoded observation for the authority reducer (G08); `request` is the authority's reconcile request. */
  escrowObservation(binding: TradeBinding, request: ReconcileRequest): Promise<CoreResult<ChainObservation>>;
}
/** Registry finality (`evm-finalized-tag`) plus the confirmation depth that labels an intent `confirmed`. */
export interface EvmFinalityPolicy {
  readonly finality: { readonly kind: 'evm-finalized-tag' };
  /** Blocks including the receipt block: 1 = included in the latest block. */
  readonly confirmations: number;
  /** Blocks after preparation with the nonce unused and nothing pending before an intent may be declared dropped. */
  readonly dropAfterBlocks: number;
}
export function evmFinalityPolicy(network: Pick<NetworkV1, 'chain' | 'finality'>, confirmations: number, dropAfterBlocks: number): EvmFinalityPolicy {
  let chain: unknown, kind: unknown;
  try {
    if (typeof network !== 'object' || network === null || Array.isArray(network)) throw new TypeError();
    const netProto: unknown = Object.getPrototypeOf(network);
    if (netProto !== Object.prototype && netProto !== null) throw new TypeError();
    chain = Object.getOwnPropertyDescriptor(network, 'chain')?.value;
    const fin = Object.getOwnPropertyDescriptor(network, 'finality')?.value;
    if (typeof fin !== 'object' || fin === null || Array.isArray(fin)) throw new TypeError();
    const finProto: unknown = Object.getPrototypeOf(fin);
    if (finProto !== Object.prototype && finProto !== null) throw new TypeError();
    kind = Object.getOwnPropertyDescriptor(fin, 'kind')?.value;
  } catch { throw new TypeError('EVM finalized-tag network required.'); }
  if (chain !== 'evm' || kind !== 'evm-finalized-tag') throw new TypeError('EVM finalized-tag network required.');
  if (!Number.isSafeInteger(confirmations) || confirmations < 1 || confirmations > 10_000) throw new RangeError('confirmations out of range.');
  if (!Number.isSafeInteger(dropAfterBlocks) || dropAfterBlocks < 1 || dropAfterBlocks > 1_000_000) throw new RangeError('dropAfterBlocks out of range.');
  return Object.freeze({ finality: Object.freeze({ kind: 'evm-finalized-tag' as const }), confirmations, dropAfterBlocks });
}
/** The connected wallet as last reported by the adapter; `chainId` is decimal. */
export interface EvmWalletContext { readonly account: string; readonly chainId: string; readonly generation: number }
export interface EvmCall { readonly to: string; readonly data: string; readonly value: string }
/** Canonical, bounded preparedRequest content. No key, signature or raw provider data. */
export interface EvmPreparedRequest {
  readonly v: 1; readonly chainId: string; readonly from: string; readonly to: string; readonly data: string; readonly value: string;
  readonly nonce: string; readonly preparedAtBlock: string;
}
export interface EvmPrepareInput {
  readonly binding: TradeBinding; readonly action: Intent['action']; readonly expectedEscrowState: 'absent' | 'funded' | 'released' | 'refunded'; readonly call: EvmCall;
  /** Explicit user action only: the dropped (expired) or replaced intent this one supersedes. A dropped intent is superseded at its own nonce. */
  readonly supersedes?: string;
}
/** An in-memory prepare result. It is invalidated by any wallet account/chain change and never survives restart. */
export interface PreparedEvmIntent { readonly intentId: string; readonly request: EvmPreparedRequest; readonly generation: number }
export type EvmOutcome = 'prepared' | 'pending' | 'confirmed' | 'finalized' | 'replaced' | 'dropped' | 'reverted' | 'reorged';
export interface EvmReconciliation {
  readonly outcome: EvmOutcome; readonly intent: Intent; readonly escrowState: EscrowState | null;
  readonly evidence: 'none' | 'receipt' | 'nonce' | 'escrow-effect' | 'authority-conflict';
}
export interface EvmSubmission { readonly intent: Intent; readonly hash: string }
type Retrier = <T>(operation: (signal: AbortSignal) => Promise<CoreResult<T>>, options: ReadRetryOptions) => Promise<CoreResult<T>>;
export interface EvmTxLifecycleOptions {
  readonly journal: LifecycleJournal;
  readonly reader: EvmChainReader;
  /** The wallet's EIP-1193 request function. Used for eth_accounts/eth_chainId preflight and one eth_sendTransaction per intent. */
  readonly wallet: Eip1193Request;
  readonly policy: EvmFinalityPolicy;
  readonly now?: () => number;
  /** Test injection of the G13 retrier (fake clocks); defaults to read-retry.ts `retryRead`. */
  readonly retry?: Retrier;
}
export interface EvmTxLifecycle {
  /** Adapter wallet event: a changed or lost account/chain invalidates every prepare result and cancels un-sent intents. */
  walletChanged(next: EvmWalletContext | null): Promise<void>;
  prepare(input: EvmPrepareInput, signal?: AbortSignal): Promise<CoreResult<PreparedEvmIntent>>;
  /**
   * `assertSendable` is the caller's synchronous last check. It runs immediately before the send marker, after any wait in
   * the journal queue, and again immediately before eth_sendTransaction. Anything but `true` refuses: without a marker the
   * preparation is cancelled (CANCELLED); after the marker nothing is sent and the marker stays (BROADCAST_UNKNOWN).
   */
  submit(prepared: PreparedEvmIntent, signal?: AbortSignal, assertSendable?: () => boolean): Promise<CoreResult<EvmSubmission>>;
  reconcile(intentId: string, signal?: AbortSignal): Promise<CoreResult<EvmReconciliation>>;
  /** Resolve a marked approval without a wallet reply. The candidate hash is only a lookup key. */
  recoverApproval(intentId: string, hash: string, signal?: AbortSignal): Promise<CoreResult<EvmReconciliation>>;
  /** Session restart: cancels prepared (never sent) intents and returns those that still need reconciliation. */
  recover(signal?: AbortSignal): Promise<CoreResult<readonly Intent[]>>;
  dispose(): void;
}

const HASH = /^0x[0-9a-f]{64}$/, ADDRESS = /^0x[0-9a-f]{40}$/, DECIMAL = /^(0|[1-9][0-9]{0,77})$/, DATA = /^0x(?:[0-9a-f]{2})*$/;
const U256_LIMIT = 1n << 256n, MAX_DATA_HEX_LENGTH = 2 + 2 * 65_536;
const EFFECTS: Readonly<Record<Intent['action'], readonly EscrowState[] | null>> = Object.freeze({
  fund: Object.freeze(['funded', 'released', 'refunded'] as const), release: Object.freeze(['released'] as const), refund: Object.freeze(['refunded'] as const), approve: null, withdraw: null,
});
const LATCHED: readonly Intent['state'][] = ['confirmed', 'finalized'];
const TERMINAL: readonly Intent['state'][] = ['failed', 'expired', 'replaced'];
const OUTCOME_OF: Readonly<Partial<Record<Intent['state'], EvmOutcome>>> = Object.freeze({ failed: 'reverted', expired: 'dropped', replaced: 'replaced', prepared: 'prepared' });

class LifecycleFailure extends Error {
  readonly code: CoreErrorCode;
  readonly readOnly: boolean;
  constructor(code: CoreErrorCode, readOnly = false) { super('EVM transaction lifecycle step unavailable.'); this.code = code; this.readOnly = readOnly; }
}
const stop = (code: CoreErrorCode): never => { throw new LifecycleFailure(code); };
function unwrap<T>(result: CoreResult<T>): T { if (result.ok) return result.value; return stop(result.error.code); }
const lower = (value: string): string => value.toLowerCase();
const isUint256Decimal = (value: unknown): value is string => typeof value === 'string' && DECIMAL.test(value) && BigInt(value) < U256_LIMIT;
function safeObject(input: unknown, code: CoreErrorCode = 'INTEGRITY_FAILURE'): Record<string, unknown> {
  try {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return stop(code);
    const proto: unknown = Object.getPrototypeOf(input);
    if (proto !== Object.prototype && proto !== null) return stop(code);
    if (Object.getOwnPropertyDescriptor(input, '__proto__') !== undefined) return stop(code);
    return input as Record<string, unknown>;
  } catch { return stop(code); }
}
function ownData(obj: Record<string, unknown>, key: string, code: CoreErrorCode = 'INTEGRITY_FAILURE'): unknown {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(obj, key);
    if (!descriptor || !('value' in descriptor)) return stop(code);
    return descriptor.value;
  } catch { return stop(code); }
}
function optionalOwnData(obj: Record<string, unknown>, key: string, code: CoreErrorCode = 'INTEGRITY_FAILURE'): { readonly present: boolean; readonly value: unknown } {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(obj, key);
    if (descriptor === undefined) return { present: false, value: undefined };
    if (!('value' in descriptor)) return stop(code);
    return { present: true, value: descriptor.value };
  } catch { return stop(code); }
}

function canonicalRequest(request: EvmPreparedRequest): string {
  return JSON.stringify({ v: 1, chainId: request.chainId, from: request.from, to: request.to, data: request.data, value: request.value, nonce: request.nonce, preparedAtBlock: request.preparedAtBlock });
}
function parsePreparedRequest(text: string): EvmPreparedRequest {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return stop('INTEGRITY_FAILURE'); }
  const value = safeObject(raw, 'INTEGRITY_FAILURE');
  const fields = ['chainId', 'from', 'to', 'data', 'value', 'nonce', 'preparedAtBlock'] as const;
  if (ownData(value, 'v') !== 1 || Object.keys(value).length !== 8 || fields.some(key => typeof ownData(value, key) !== 'string')) return stop('INTEGRITY_FAILURE');
  const request = Object.freeze({ v: 1 as const, chainId: value.chainId as string, from: value.from as string, to: value.to as string, data: value.data as string,
    value: value.value as string, nonce: value.nonce as string, preparedAtBlock: value.preparedAtBlock as string });
  if (!isUint256Decimal(request.chainId) || !ADDRESS.test(request.from) || !ADDRESS.test(request.to) || request.data.length > MAX_DATA_HEX_LENGTH ||
    !DATA.test(request.data) || !isUint256Decimal(request.value) || !isUint256Decimal(request.nonce) || !isUint256Decimal(request.preparedAtBlock) ||
    canonicalRequest(request) !== text) return stop('INTEGRITY_FAILURE');
  return request;
}
const checked = <T>(value: T, valid: (value: T) => boolean): T => valid(value) ? value : stop('INTEGRITY_FAILURE');
function readBlock(raw: unknown): EvmBlockRef | null {
  if (raw === null) return null;
  const obj = safeObject(raw);
  const number = ownData(obj, 'number'), hash = ownData(obj, 'hash');
  if (!isUint256Decimal(number) || typeof hash !== 'string' || hash.length !== 66 || !HASH.test(hash)) return stop('INTEGRITY_FAILURE');
  return Object.freeze({ number, hash });
}
function readReceipt(raw: unknown): EvmReceiptView {
  const obj = safeObject(raw);
  const transactionHash = ownData(obj, 'transactionHash'), blockNumber = ownData(obj, 'blockNumber'), blockHash = ownData(obj, 'blockHash'), status = ownData(obj, 'status');
  if (typeof transactionHash !== 'string' || transactionHash.length !== 66 || !HASH.test(transactionHash) ||
    !isUint256Decimal(blockNumber) || typeof blockHash !== 'string' || blockHash.length !== 66 || !HASH.test(blockHash) ||
    (status !== 'success' && status !== 'reverted')) return stop('INTEGRITY_FAILURE');
  const optTxIndex = optionalOwnData(obj, 'transactionIndex'), optFrom = optionalOwnData(obj, 'from'), optTo = optionalOwnData(obj, 'to');
  if (optTxIndex.present && !isUint256Decimal(optTxIndex.value)) return stop('INTEGRITY_FAILURE');
  if (optFrom.present && (typeof optFrom.value !== 'string' || optFrom.value.length !== 42 || !ADDRESS.test(lower(optFrom.value)))) return stop('INTEGRITY_FAILURE');
  if (optTo.present && optTo.value !== null && (typeof optTo.value !== 'string' || optTo.value.length !== 42 || !ADDRESS.test(lower(optTo.value)))) return stop('INTEGRITY_FAILURE');
  return Object.freeze({
    transactionHash, blockNumber, blockHash, status,
    ...(optTxIndex.present ? { transactionIndex: optTxIndex.value as string } : {}),
    ...(optFrom.present ? { from: optFrom.value as string } : {}),
    ...(optTo.present ? { to: optTo.value as string | null } : {}),
  });
}
function readTransaction(raw: unknown): EvmTransactionView {
  const obj = safeObject(raw);
  const hash = ownData(obj, 'hash'), from = ownData(obj, 'from'), to = ownData(obj, 'to'), nonce = ownData(obj, 'nonce'),
    input = ownData(obj, 'input'), value = ownData(obj, 'value'), blockNumber = ownData(obj, 'blockNumber');
  if (typeof hash !== 'string' || hash.length !== 66 || !HASH.test(hash) ||
    typeof from !== 'string' || from.length !== 42 || !ADDRESS.test(lower(from)) ||
    (to !== null && (typeof to !== 'string' || to.length !== 42 || !ADDRESS.test(lower(to)))) ||
    !isUint256Decimal(nonce) ||
    typeof input !== 'string' || input.length > MAX_DATA_HEX_LENGTH || !DATA.test(lower(input)) ||
    !isUint256Decimal(value) ||
    (blockNumber !== null && !isUint256Decimal(blockNumber))) return stop('INTEGRITY_FAILURE');
  const optBlockHash = optionalOwnData(obj, 'blockHash'), optTxIndex = optionalOwnData(obj, 'transactionIndex');
  if (optBlockHash.present) {
    if (blockNumber === null) { if (optBlockHash.value !== null) return stop('INTEGRITY_FAILURE'); }
    else if (typeof optBlockHash.value !== 'string' || optBlockHash.value.length !== 66 || !HASH.test(lower(optBlockHash.value))) return stop('INTEGRITY_FAILURE');
  }
  if (optTxIndex.present) {
    if (blockNumber === null) { if (optTxIndex.value !== null) return stop('INTEGRITY_FAILURE'); }
    else if (!isUint256Decimal(optTxIndex.value)) return stop('INTEGRITY_FAILURE');
  }
  return Object.freeze({
    hash, from, to, nonce, input, value, blockNumber,
    ...(optBlockHash.present ? { blockHash: optBlockHash.value as string | null } : {}),
    ...(optTxIndex.present ? { transactionIndex: optTxIndex.value as string | null } : {}),
  });
}

function sameCall(left: EvmPreparedRequest, right: EvmPreparedRequest): boolean {
  return left.chainId === right.chainId && left.from === right.from && left.to === right.to &&
    left.data === right.data && left.value === right.value;
}

/** Explicit retries can themselves drop or be replaced. Follow only the unique, validated journal
 * path for this binding. The last attempt still requires native proof before it can explain an effect. */
function successorPath(records: readonly Intent[], original: Intent, request: EvmPreparedRequest):
  { readonly last: Intent; readonly reusesNonce: boolean } | undefined {
  const links = new Map<string, Intent | null>();
  for (const record of records) {
    const parent = record.replacementOf;
    if (parent !== null) links.set(parent, links.has(parent) ? null : record);
  }
  const seen = new Set<string>();
  const known = new Map<string, { action: Intent['action']; request: EvmPreparedRequest }>();
  let current = original, call = request, reusesNonce = false;
  for (;;) {
    if (seen.has(current.intentId) || current.submission.chain !== 'evm' ||
        !sameBinding(current.binding, original.binding) || lower(current.account) !== request.from ||
        call.chainId !== request.chainId || call.from !== request.from || call.nonce !== current.submission.nonce) {
      return stop('INTEGRITY_FAILURE');
    }
    seen.add(current.intentId);
    const hash = current.submission.hash;
    if (hash !== null) {
      // A wallet can return the exact same hash when resubmitting identical bytes after a drop.
      const prior = known.get(hash);
      if (prior && (current.action !== prior.action || prior.request.nonce !== call.nonce || !sameCall(prior.request, call))) {
        return stop('INTEGRITY_FAILURE');
      }
      known.set(hash, { action: current.action, request: call });
    }
    const next = links.get(current.intentId);
    if (next === undefined) return current === original ? undefined : { last: current, reusesNonce };
    if (next === null) return stop('INTEGRITY_FAILURE');
    const nextCall = parsePreparedRequest(next.preparedRequest);
    if (BigInt(nextCall.nonce) < BigInt(call.nonce) ||
        (current.state === 'expired' && nextCall.nonce !== call.nonce) ||
        (current.state === 'replaced' && nextCall.nonce === call.nonce)) return stop('INTEGRITY_FAILURE');
    if (current === original) reusesNonce = nextCall.nonce === call.nonce;
    current = next;
    call = nextCall;
  }
}

class EvmLifecycle implements EvmTxLifecycle {
  readonly #journal: LifecycleJournal;
  readonly #reader: EvmChainReader;
  readonly #wallet: Eip1193Request;
  readonly #policy: EvmFinalityPolicy;
  readonly #now: () => number;
  readonly #retry: Retrier;
  readonly #authorities = new Map<string, TradeAuthority>();
  readonly #prepared = new Map<string, { readonly generation: number; readonly intent: Intent }>();
  readonly #sending = new Set<string>();
  #approvalRecovery = new AbortController();
  #context: EvmWalletContext | null = null;
  #generation = 0;
  #disposed = false;
  #queue: Promise<unknown> = Promise.resolve();
  constructor(options: EvmTxLifecycleOptions) {
    if (typeof options !== 'object' || options === null || Array.isArray(options) || typeof options.wallet !== 'function' ||
      typeof options.reader !== 'object' || options.reader === null || typeof options.journal !== 'object' || options.journal === null) {
      throw new TypeError('reader, journal and wallet required.');
    }
    this.#journal = options.journal; this.#reader = options.reader; this.#wallet = options.wallet;
    this.#policy = evmFinalityPolicy({ chain: 'evm', finality: options.policy.finality }, options.policy.confirmations, options.policy.dropAfterBlocks);
    this.#now = options.now ?? Date.now; this.#retry = options.retry ?? retryRead;
  }
  /** The journal admits one operation at a time; lifecycle steps queue rather than racing into CONFLICT. */
  #serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(work, work);
    this.#queue = run.then(() => undefined, () => undefined);
    return run;
  }
  #fail(code: CoreErrorCode, readOnly = false): CoreResult<never> { return { ok: false, error: createCoreError(code, { operationId: createOperationId(), readOnly }) }; }
  async #guarded<T>(work: () => Promise<T>, fallback: CoreErrorCode): Promise<CoreResult<T>> {
    if (this.#disposed) return this.#fail('LOCKED');
    try { return { ok: true, value: await work() }; }
    catch (error) {
      try { if (error instanceof LifecycleFailure) return this.#fail(error.code, error.readOnly); } catch { /* fall through */ }
      return this.#fail(fallback);
    }
  }
  #read<T>(signal: AbortSignal, read: (signal: AbortSignal) => Promise<CoreResult<T>>, isCurrent?: () => boolean): Promise<T> {
    const options: ReadRetryOptions = isCurrent === undefined ? { signal, operationId: createOperationId() } : { signal, operationId: createOperationId(), isCurrent };
    return this.#retry(read, options).then(unwrap);
  }
  #authority(binding: TradeBinding): TradeAuthority {
    const key = JSON.stringify([binding.networkId, binding.deploymentId, binding.tradeId]);
    let authority = this.#authorities.get(key);
    if (authority === undefined) {
      authority = createTradeAuthority({ binding, generation: 0, walletGeneration: 0,
        readValidated: (target, request) => this.#retry(signal => this.#reader.escrowObservation(target, { ...request, signal }), { signal: request.signal, operationId: createOperationId() }) });
      this.#authorities.set(key, authority);
    }
    return authority;
  }
  async #cancelPrepared(intentIds: readonly string[]): Promise<void> {
    for (const intentId of intentIds) {
      this.#prepared.delete(intentId);
      // Durable cancel before any send-capable call; a conflict means another step already moved it.
      await this.#serial(() => this.#journal.observe(intentId, { state: 'failed', hash: null, from: 'prepared' }));
      // No caller sends after this. If the cancel was not stored, recover() and the block lease must be able to retry it.
      this.#sending.delete(intentId);
    }
  }
  /** Synchronous invalidation first (no prepare result survives it), then durable cancellation of un-sent intents. */
  #invalidate(next: EvmWalletContext | null, extra: readonly string[] = []): Promise<void> {
    this.#generation++;
    this.#context = next === null ? null : Object.freeze({ account: lower(next.account), chainId: next.chainId, generation: next.generation });
    const previous = this.#approvalRecovery;
    this.#approvalRecovery = new AbortController();
    previous.abort();
    return this.#cancelPrepared([...new Set([...this.#prepared.keys(), ...extra])]);
  }
  async walletChanged(next: EvmWalletContext | null): Promise<void> {
    if (next === null) {
      if (this.#context === null) return;
      await this.#invalidate(null);
      return;
    }
    let validated: EvmWalletContext;
    try {
      const obj = safeObject(next, 'INVALID_INPUT');
      const account = ownData(obj, 'account', 'INVALID_INPUT'), chainId = ownData(obj, 'chainId', 'INVALID_INPUT'), generation = ownData(obj, 'generation', 'INVALID_INPUT');
      if (typeof account !== 'string' || account.length !== 42 || !ADDRESS.test(lower(account)) || !isUint256Decimal(chainId) ||
        typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0) {
        throw new TypeError('Invalid wallet context.');
      }
      validated = { account: lower(account), chainId, generation };
    } catch {
      await this.#invalidate(null);
      throw new TypeError('Invalid wallet context.');
    }
    const previous = this.#context;
    const same = previous !== null && previous.account === validated.account && previous.chainId === validated.chainId && previous.generation === validated.generation;
    if (same) return;
    await this.#invalidate(validated);
  }
  prepare(input: EvmPrepareInput, external?: AbortSignal): Promise<CoreResult<PreparedEvmIntent>> {
    return this.#guarded(async () => {
      const context = this.#context, generation = this.#generation;
      if (context === null) return stop('LOCKED');
      if (external?.aborted) return stop('CANCELLED');
      const signal = external ?? new AbortController().signal;
      const current = (): boolean => !this.#disposed && this.#generation === generation;
      const inputObj = safeObject(input, 'INVALID_INPUT');
      const rawBinding = ownData(inputObj, 'binding', 'INVALID_INPUT'), action = ownData(inputObj, 'action', 'INVALID_INPUT'),
        expectedEscrowState = ownData(inputObj, 'expectedEscrowState', 'INVALID_INPUT'), rawCall = ownData(inputObj, 'call', 'INVALID_INPUT'),
        optSupersedes = optionalOwnData(inputObj, 'supersedes', 'INVALID_INPUT');
      if (optSupersedes.present && optSupersedes.value !== undefined && typeof optSupersedes.value !== 'string') return stop('INVALID_INPUT');
      const supersedes = optSupersedes.present ? optSupersedes.value as string | undefined : undefined;
      let binding: TradeBinding;
      try { binding = parseTradeBinding(rawBinding); } catch { return stop('INVALID_INPUT'); }
      const callObj = safeObject(rawCall, 'INVALID_INPUT');
      const callTo = ownData(callObj, 'to', 'INVALID_INPUT'), callData = ownData(callObj, 'data', 'INVALID_INPUT'), callValue = ownData(callObj, 'value', 'INVALID_INPUT');
      if (binding.chain !== 'evm' || typeof callTo !== 'string' || callTo.length !== 42 || !ADDRESS.test(lower(callTo)) ||
        typeof callData !== 'string' || callData.length > MAX_DATA_HEX_LENGTH || !DATA.test(lower(callData)) || !isUint256Decimal(callValue) ||
        (action !== 'approve' && action !== 'fund' && action !== 'release' && action !== 'refund' && action !== 'withdraw') ||
        (expectedEscrowState !== 'absent' && expectedEscrowState !== 'funded' && expectedEscrowState !== 'released' && expectedEscrowState !== 'refunded') ||
        (action === 'withdraw' ? (expectedEscrowState !== 'released' && expectedEscrowState !== 'refunded') : (expectedEscrowState !== 'absent' && expectedEscrowState !== 'funded'))) return stop('INVALID_INPUT');
      // Fresh reconciliation of chain identity and escrow state before anything is reserved.
      const chainId = checked(await this.#read(signal, s => this.#reader.chainId(s), current), isUint256Decimal);
      if (chainId !== context.chainId) return stop('WRONG_CHAIN');
      const observation = await this.#authority(binding).refresh(binding, signal);
      if (!observation.ok) return stop(observation.error.code);
      if (observation.value.state !== expectedEscrowState) return stop('CONFLICT');
      const head = readBlock(await this.#read(signal, s => this.#reader.head('latest', s), current));
      if (head === null) return stop('UNAVAILABLE');
      const anchorHeight = BigInt(observation.value.anchor.height), headHeight = BigInt(head.number);
      if (headHeight < anchorHeight || (headHeight === anchorHeight && head.hash !== observation.value.anchor.hash)) return stop('INTEGRITY_FAILURE');
      let nonce: string;
      if (supersedes !== undefined) {
        const records = unwrap(await this.#serial(() => this.#journal.unresolved(binding, context.account, signal)));
        const original = records.find(record => record.intentId === supersedes);
        if (!original || original.submission.chain !== 'evm' || (original.state !== 'expired' && original.state !== 'replaced')) return stop('CONFLICT');
        const latest = checked(await this.#read(signal, s => this.#reader.transactionCount(context.account, { blockHash: head.hash }, s), current), isUint256Decimal);
        if (original.state === 'expired') {
          // Same-nonce successor: if the dropped transaction ever reappears, at most one of the two can be included.
          if (original.submission.nonce === null || BigInt(latest) !== BigInt(original.submission.nonce)) return stop('CONFLICT');
          nonce = original.submission.nonce;
        } else {
          nonce = checked(await this.#read(signal, s => this.#reader.transactionCount(context.account, 'pending', s), current), isUint256Decimal);
          if (original.submission.nonce === null || BigInt(latest) <= BigInt(original.submission.nonce) || BigInt(nonce) < BigInt(latest)) {
            return stop('CONFLICT');
          }
        }
      } else nonce = checked(await this.#read(signal, s => this.#reader.transactionCount(context.account, 'pending', s), current), isUint256Decimal);
      const previousRecords = unwrap(await this.#serial(() => this.#journal.list(signal)));
      for (const previous of previousRecords) {
        if (previous.binding.chain !== 'evm' || previous.binding.networkId !== binding.networkId || lower(previous.account) !== context.account ||
            !(['finalized', ...TERMINAL].includes(previous.state) || this.#abandonedCandidate(previous)) ||
            !(previous.binding.deploymentId === binding.deploymentId && previous.binding.tradeId === binding.tradeId || previous.submission.chain === 'evm' && previous.submission.nonce === nonce)) continue;
        // Live cancellations and profile-bound never-marked approvals have proof. Imported/marked records must be re-read.
        if (previous.state === 'failed' && previous.submission.chain === 'evm' && previous.submission.hash === null &&
            this.#journal.isTerminalVerified(previous.intentId) && this.#journal.hasLocalPreparation(previous)) continue;
        unwrap(await this.reconcile(previous.intentId, signal));
      }
      if (!current()) return stop('CANCELLED');
      const request: EvmPreparedRequest = Object.freeze({ v: 1, chainId, from: context.account, to: lower(callTo), data: lower(callData), value: callValue, nonce, preparedAtBlock: head.number });
      const random = crypto.getRandomValues(new Uint8Array(32));
      let intentId: string;
      try { intentId = encodeBase64url(random); } finally { random.fill(0); }
      const now = this.#now();
      if (!Number.isSafeInteger(now) || now < 0) return stop('INVALID_INPUT');
      const originProfileId = this.#journal.currentProfileId();
      if (originProfileId === null) return stop('LOCKED');
      const intent: Intent = { version: 2, sendMarkedAt: null, originProfileId, intentId, binding, account: context.account, action, state: 'prepared', walletGeneration: context.generation,
        expectedEscrowState, preparedRequest: canonicalRequest(request), submission: { chain: 'evm', hash: null, nonce },
        replacementOf: supersedes ?? null, createdAt: now, updatedAt: now };
      const reserved = await this.#serial(() => {
        const revision = this.#journal.currentRevision();
        return revision === null ? Promise.resolve(this.#fail('LOCKED')) : this.#journal.reserve(intent, revision, signal);
      });
      unwrap(reserved);
      if (!current()) { await this.#cancelPrepared([intentId]); return stop('CANCELLED'); }
      this.#prepared.set(intentId, Object.freeze({ generation, intent }));
      return Object.freeze({ intentId, request, generation });
    }, 'UNAVAILABLE');
  }
  submit(prepared: PreparedEvmIntent, external?: AbortSignal, assertSendable?: () => boolean): Promise<CoreResult<EvmSubmission>> {
    let sendStarted = false;
    // Strictly `true`: a throw, a non-function or a promise from an untyped caller refuses.
    const sendable = (): boolean => {
      if (assertSendable === undefined) return true;
      try { return assertSendable() === true; } catch { return false; }
    };
    return this.#guarded(async () => {
      let intentId: unknown, preparedGen: unknown;
      try {
        const obj = safeObject(prepared, 'CONFLICT');
        intentId = ownData(obj, 'intentId', 'CONFLICT');
        preparedGen = ownData(obj, 'generation', 'CONFLICT');
      } catch { return stop('CONFLICT'); }
      const entry = typeof intentId === 'string' ? this.#prepared.get(intentId) : undefined;
      // Only a live prepare result of the current wallet generation may submit, and only once.
      if (typeof intentId !== 'string' || entry === undefined || entry.generation !== this.#generation || preparedGen !== entry.generation || this.#sending.has(intentId)) return stop('CONFLICT');
      if (external?.aborted) return stop('CANCELLED');
      this.#prepared.delete(intentId); this.#sending.add(intentId);
      const request = parsePreparedRequest(entry.intent.preparedRequest), generation = this.#generation, context = this.#context;
      if (context === null || context.account !== request.from || context.chainId !== request.chainId) { await this.#cancelPrepared([intentId]); return stop('LOCKED'); }
      // Preflight the wallet immediately before the marker: a changed account/chain never reaches eth_sendTransaction.
      let accounts: unknown, chain: unknown;
      try { accounts = await this.#wallet({ method: 'eth_accounts' }); chain = await this.#wallet({ method: 'eth_chainId' }); }
      catch { await this.#cancelPrepared([intentId]); return stop('UNAVAILABLE'); }
      const walletAccount = Array.isArray(accounts) && typeof accounts[0] === 'string' && accounts[0].length === 42 && ADDRESS.test(lower(accounts[0])) ? lower(accounts[0]) : null;
      const walletChain = typeof chain === 'string' && chain.length <= 66 && /^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/i.test(chain) ? BigInt(chain).toString() : null;
      if (walletAccount !== request.from || walletChain !== request.chainId || this.#generation !== generation) {
        // The wallet moved without (or before) its adapter event: treat it as an account/chain change.
        if (this.#generation === generation) await this.#invalidate(null, [intentId]); else await this.#cancelPrepared([intentId]);
        return stop(walletChain !== request.chainId ? 'WRONG_CHAIN' : 'LOCKED');
      }
      if (external?.aborted) { await this.#cancelPrepared([intentId]); return stop('CANCELLED'); }
      // Durable send-started marker (prepared -> broadcast-unknown CAS). Its failure means the wallet is never called.
      // The caller's check runs inside the queue, so time spent waiting behind other journal work counts.
      let refused = false;
      const marked = await this.#serial(() => {
        if (sendable()) return this.#journal.markSending(intentId);
        refused = true;
        return Promise.resolve(this.#fail('CANCELLED'));
      });
      if (refused) { await this.#cancelPrepared([intentId]); return stop('CANCELLED'); }
      if (!marked.ok) {
        // Nothing was sent. Release the in-memory send slot so the record is not wedged in this instance. Any code but
        // BROADCAST_UNKNOWN means no marker was written: the preparation is still this instance's and may be submitted
        // again by an explicit user action (nothing is resent automatically); if the wallet generation moved, it is
        // cancelled instead. After BROADCAST_UNKNOWN a marker may exist, so the record is left to reconcile().
        this.#sending.delete(intentId);
        if (marked.error.code !== 'BROADCAST_UNKNOWN') {
          if (this.#generation === generation && !this.#disposed) this.#prepared.set(intentId, entry);
          else await this.#cancelPrepared([intentId]);
        }
        return stop(marked.error.code);
      }
      // The marker is conservative: cancellation or a changed wallet during its durable write must
      // stop before the send-capable call and leave reconciliation to classify the recorded marker. The caller's check goes
      // first: it may itself abort, dispose or move the wallet. Nothing is awaited between here and the send.
      if (!sendable()) return stop('BROADCAST_UNKNOWN');
      if (external?.aborted || this.#generation !== generation || this.#disposed) return stop('BROADCAST_UNKNOWN');
      sendStarted = true;
      let result: unknown;
      try {
        result = await this.#wallet({ method: 'eth_sendTransaction', params: [{ from: request.from, to: request.to, data: request.data,
          value: `0x${BigInt(request.value).toString(16)}`, nonce: `0x${BigInt(request.nonce).toString(16)}`, chainId: `0x${BigInt(request.chainId).toString(16)}` }] });
      } catch {
        // Even a 4001 response cannot prove nothing was broadcast after this send-capable call began.
        // Retain the durable marker and require native reconciliation before any fresh explicit attempt.
        return stop('BROADCAST_UNKNOWN');
      }
      if (typeof result !== 'string' || result.length !== 66 || !/^0x[0-9a-fA-F]{64}$/.test(result)) return stop('BROADCAST_UNKNOWN');
      const hash = lower(result);
      const recorded = await this.#serial(() => this.#journal.observe(intentId, { state: 'pending', hash, from: 'broadcast-unknown' }));
      if (!recorded.ok) return stop('BROADCAST_UNKNOWN');
      return Object.freeze({ intent: recorded.value, hash });
    }, 'UNAVAILABLE').then(result => {
      if (!result.ok && sendStarted && result.error.code !== 'BROADCAST_UNKNOWN') return this.#fail('BROADCAST_UNKNOWN');
      return result;
    });
  }
  async #find(intentId: string, signal: AbortSignal): Promise<Intent> {
    const records = unwrap(await this.#serial(() => this.#journal.list(signal)));
    return records.find(record => record.intentId === intentId) ?? stop('CONFLICT');
  }
  /** Shared G08 observation and native chain anchors. No journal or wallet side effects. */
  async #readAnchors(intent: Intent, request: EvmPreparedRequest, signal: AbortSignal) {
    const read = <T>(work: (signal: AbortSignal) => Promise<CoreResult<T>>): Promise<T> => this.#read(signal, work);
    const chainId = checked(await read(s => this.#reader.chainId(s)), isUint256Decimal);
    if (chainId !== request.chainId) return stop('WRONG_CHAIN');
    const authority = this.#authority(intent.binding);
    const observed = await authority.refresh(intent.binding, signal);
    const conflict = !observed.ok && authority.readConflict() !== null;
    if (!observed.ok && !conflict) return stop(observed.error.code);
    const escrowState = observed.ok ? observed.value.state : null;
    const finalizedHead = readBlock(await read(s => this.#reader.head('finalized', s)));
    const latest = readBlock(await read(s => this.#reader.head('latest', s))) ?? stop('UNAVAILABLE');
    const latestNumber = BigInt(latest.number), finalizedNumber = finalizedHead === null ? -1n : BigInt(finalizedHead.number);
    if (finalizedNumber > latestNumber) return stop('INTEGRITY_FAILURE');
    // Tags, escrow anchors and numbered lookups must agree at shared heights, including when a
    // provider swaps its canonical answer between a finality check and a receipt check.
    const hashes = new Map([[latest.number, latest.hash]]);
    const remember = (number: string, hash: string): void => {
      if (hashes.has(number) && hashes.get(number) !== hash) stop('INTEGRITY_FAILURE');
      hashes.set(number, hash);
    };
    const canonicalAt = async (number: string): Promise<string | null> => {
      const hash = await read(s => this.#reader.blockHashAt(number, s));
      if (hash !== null) remember(number, hash);
      else if (hashes.has(number)) stop('INTEGRITY_FAILURE');
      return hash;
    };
    /** The provider may not support the anchored read, or the block may have left the chain. Neither is nonce evidence. */
    const consumedNonce = async (account: string, readOnly: boolean): Promise<bigint> => {
      const count = await this.#retry(s => this.#reader.transactionCount(account, { blockHash: latest.hash }, s), { signal, operationId: createOperationId() });
      if (!count.ok) throw new LifecycleFailure(count.error.code, readOnly);
      return BigInt(checked(count.value, isUint256Decimal));
    };
    if (observed.ok) {
      const { height, hash } = observed.value.anchor;
      if (latestNumber < BigInt(height)) return stop('INTEGRITY_FAILURE');
      remember(height, hash);
      if (latestNumber > BigInt(height)) await canonicalAt(height);
    }
    if (finalizedHead !== null) {
      remember(finalizedHead.number, finalizedHead.hash);
      await canonicalAt(finalizedHead.number);
    }
    return { authority, read, observed, conflict, escrowState, finalizedHead, latest, latestNumber, finalizedNumber, remember, canonicalAt, consumedNonce };
  }
  recoverApproval(intentId: string, hash: string, external?: AbortSignal): Promise<CoreResult<EvmReconciliation>> {
    return this.#guarded(async () => {
      if (typeof intentId !== 'string' || typeof hash !== 'string' || hash.length !== 66 || !HASH.test(hash)) return stop('INVALID_INPUT');
      const context = this.#context, generation = this.#generation;
      if (!context) return stop('LOCKED');
      const signal = external ? AbortSignal.any([external, this.#approvalRecovery.signal]) : this.#approvalRecovery.signal;
      const guard = () => {
        if (this.#disposed) stop('LOCKED');
        if (signal.aborted || this.#generation !== generation || this.#context !== context) stop('CANCELLED');
      };
      guard();
      const revision = this.#journal.currentRevision();
      if (revision === null) return stop('LOCKED');
      const records = unwrap(await this.#serial(() => this.#journal.list(signal)));
      guard();
      const intent = records.find(record => record.intentId === intentId);
      if (!intent || intent.version !== 2 || intent.sendMarkedAt === null || intent.state !== 'broadcast-unknown' ||
          intent.binding.chain !== 'evm' || intent.action !== 'approve' || intent.expectedEscrowState !== 'absent' ||
          intent.submission.chain !== 'evm' || intent.submission.hash !== null || intent.submission.nonce === null) return stop('INVALID_INPUT');
      const request = parsePreparedRequest(intent.preparedRequest);
      if (request.value !== '0' || request.from !== lower(intent.account) || request.nonce !== intent.submission.nonce) return stop('INTEGRITY_FAILURE');
      if (request.from !== context.account) return stop('UNAUTHORIZED');
      if (request.chainId !== context.chainId) return stop('WRONG_CHAIN');
      for (const other of records) {
        if (other.intentId === intentId || other.submission.chain !== 'evm') continue;
        if (other.submission.hash === hash) return stop('INTEGRITY_FAILURE');
        // Registry aliases may point to the same native nonce space. Only a distinct parsed chain or
        // consistent, distinct sender can rule out an older record without a trustworthy nonce.
        const competing = parsePreparedRequest(other.preparedRequest);
        const sameSender = competing.from === lower(other.account);
        if (competing.chainId !== request.chainId || (sameSender && competing.from !== request.from)) continue;
        if (!sameSender || competing.nonce !== other.submission.nonce) return stop('INTEGRITY_FAILURE');
        if (competing.nonce !== request.nonce) continue;
        // A cancelled, unmarked preparation cannot own these bytes locally. A restored unmarked record
        // with different calldata is excluded by the exact native transaction at this nonce.
        if (other.version === 2 && other.sendMarkedAt === null && other.submission.hash === null &&
            (other.state === 'failed' && this.#journal.hasLocalPreparation(other) ||
             !sameCall(competing, request))) continue;
        return stop('INTEGRITY_FAILURE');
      }
      const { authority, observed, finalizedHead, latest, latestNumber, finalizedNumber, read, canonicalAt, consumedNonce } =
        await this.#readAnchors(intent, request, signal);
      if (!observed.ok) return stop(observed.error.code);
      if (!finalizedHead) return stop('UNAVAILABLE');
      // Never let this tentative hash reach regular reconciliation's pending, replacement or drop paths.
      const candidate = { ...intent, submission: { ...intent.submission, hash } };
      const proof = await this.#otherInclusion(candidate, request.from, request.chainId, finalizedNumber, read, canonicalAt);
      if (!proof || proof.receipt.from === undefined || proof.receipt.to === undefined || proof.receipt.transactionIndex === undefined ||
          proof.transaction.blockHash === undefined || proof.transaction.transactionIndex === undefined) return stop('INTEGRITY_FAILURE');
      const block = BigInt(proof.receipt.blockNumber), reverted = proof.receipt.status === 'reverted';
      if (block <= BigInt(request.preparedAtBlock)) return stop('INTEGRITY_FAILURE');
      if (reverted && latestNumber - block + 1n < BigInt(this.#policy.confirmations)) return stop('UNAVAILABLE');
      if (await consumedNonce(request.from, true) <= BigInt(request.nonce)) return stop('INTEGRITY_FAILURE');
      for (const height of new Set([proof.receipt.blockNumber, finalizedHead.number, observed.value.anchor.height, latest.number])) {
        await canonicalAt(height);
      }
      if (await read(s => this.#reader.chainId(s)) !== request.chainId) return stop('WRONG_CHAIN');
      const state = reverted ? 'failed' : 'finalized';
      return this.#serial(async () => {
        guard();
        if (authority.readConflict()) return stop('INTEGRITY_FAILURE');
        if (this.#journal.currentRevision() !== revision) return stop('CONFLICT');
        // observe validates the canonical journal request before the sole state/hash CAS. Nothing
        // here establishes a current token allowance or authorizes another wallet call.
        const written = unwrap(await this.#journal.observe(intentId, { state, hash, from: 'broadcast-unknown' }, signal));
        guard();
        unwrap(await this.#journal.authorizeTerminal(intentId, { state, hash }, signal));
        guard();
        return Object.freeze({ outcome: reverted ? 'reverted' as const : 'finalized' as const, intent: written,
          escrowState: observed.value.state, evidence: 'receipt' as const });
      });
    }, 'UNAVAILABLE');
  }
  reconcile(intentId: string, external?: AbortSignal): Promise<CoreResult<EvmReconciliation>> {
    return this.#guarded(async () => {
      if (typeof intentId !== 'string') return stop('INVALID_INPUT');
      const signal = external ?? new AbortController().signal;
      let intent = await this.#find(intentId, signal);
      // Expiring a preparation can already commit a journal write. Only pure observations may
      // request a retry. A surrounding prepare also unwraps the error at its own boundary.
      const abandoned = this.#abandonedCandidate(intent);
      if (abandoned) intent = await this.#expirePrepared(intent, signal) ?? intent;
      const movingTip = (): never => { throw new LifecycleFailure('UNAVAILABLE', !abandoned); };
      const done = (outcome: EvmOutcome, value: Intent, escrowState: EscrowState | null, evidence: EvmReconciliation['evidence']): EvmReconciliation =>
        Object.freeze({ outcome, intent: value, escrowState, evidence });
      const settledOutcome = OUTCOME_OF[intent.state];
      if (intent.state === 'prepared' || intent.state === 'failed' && intent.submission.chain === 'evm' && intent.submission.hash === null &&
          this.#journal.isTerminalVerified(intentId) && this.#journal.hasLocalPreparation(intent)) return done(settledOutcome!, intent, null, 'none');
      this.#journal.revokeTerminalVerification(intentId);
      if (intent.submission.chain !== 'evm' || intent.submission.nonce === null || !isUint256Decimal(intent.submission.nonce)) return stop('UNSUPPORTED_PROVIDER');
      const request = parsePreparedRequest(intent.preparedRequest), nonce = BigInt(intent.submission.nonce), account = request.from;
      if (request.nonce !== intent.submission.nonce || account !== lower(intent.account)) return stop('INTEGRITY_FAILURE');
      const { read, observed, conflict, escrowState, finalizedHead, latest, latestNumber, finalizedNumber, remember, canonicalAt, consumedNonce } =
        await this.#readAnchors(intent, request, signal);
      const effects = EFFECTS[intent.action];
      const latched = LATCHED.includes(intent.state);
      let outcome: EvmOutcome, evidence: EvmReconciliation['evidence'];
      let nonceTakenElsewhere = false;
      let noncanonicalReceipt = false;
      let nonceConsumed = false;
      let successor: Intent | undefined;
      const hash = intent.submission.hash;

      let receipt: EvmReceiptView | null = null;
      if (hash !== null) {
        const knownHash = hash;
        const rawReceipt = await read(s => this.#reader.receipt(knownHash, s));
        if (rawReceipt !== null) {
          const parsedReceipt = readReceipt(rawReceipt);
          if (parsedReceipt.transactionHash !== knownHash ||
            (parsedReceipt.from !== undefined && lower(parsedReceipt.from) !== account) ||
            (parsedReceipt.to !== undefined && (parsedReceipt.to === null || lower(parsedReceipt.to) !== request.to))) {
            return stop('INTEGRITY_FAILURE');
          }
          const receiptBlock = parsedReceipt.blockNumber;
          // A receipt is only evidence while its block is still canonical at that height.
          const canonical = await canonicalAt(receiptBlock);
          if (canonical !== parsedReceipt.blockHash) {
            // Above the observed head neither a missing nor a different header proves this receipt stale.
            if (BigInt(receiptBlock) > latestNumber) return movingTip();
            noncanonicalReceipt = true;
          } else {
            const rawTx = await read(s => this.#reader.transaction(knownHash, s));
            // Lagging transaction index: the block is newer than the observed head, so the missing body proves nothing yet.
            if (rawTx === null && BigInt(receiptBlock) > latestNumber) return movingTip();
            const tx = rawTx === null ? null : readTransaction(rawTx);
            // The receipt and body must describe the same inclusion, not a pending or differently mined view.
            if (tx === null || tx.blockNumber !== receiptBlock || tx.hash !== knownHash || lower(tx.from) !== account ||
              tx.to === null || lower(tx.to) !== request.to || BigInt(tx.nonce) !== nonce || lower(tx.input) !== request.data || tx.value !== request.value ||
              (tx.blockHash !== undefined && (tx.blockHash === null || lower(tx.blockHash) !== parsedReceipt.blockHash)) ||
              (tx.transactionIndex !== undefined && (tx.transactionIndex === null || (parsedReceipt.transactionIndex !== undefined && tx.transactionIndex !== parsedReceipt.transactionIndex)))) {
              return stop('INTEGRITY_FAILURE');
            }
            receipt = parsedReceipt;
          }
        }
      }
      if (receipt !== null) {
        const block = BigInt(receipt.blockNumber);
        // Mined after the head was read. Only a new read of one stable tip can classify it.
        if (block > latestNumber) return movingTip();
        const deep = latestNumber - block + 1n >= BigInt(this.#policy.confirmations);
        evidence = 'receipt';
        if (receipt.status === 'reverted') outcome = deep ? 'reverted' : 'pending';
        else {
          // A successful receipt must agree with the escrow's own state; a contradiction is never latched.
          if (effects !== null && escrowState !== null && !effects.includes(escrowState)) return stop('INTEGRITY_FAILURE');
          outcome = finalizedNumber >= block ? 'finalized' : deep ? 'confirmed' : 'pending';
        }
      } else if ((latched || noncanonicalReceipt) && hash !== null) {
        // The anchor of an earlier confirmation disappeared or the node served a non-canonical receipt for this hash.
        // Never retire to replaced/dropped from a stale/non-canonical receipt.
        outcome = intent.state === 'broadcast-unknown' ? 'pending' : 'reorged';
        evidence = 'receipt';
      } else {
        const records = unwrap(await this.#serial(() => this.#journal.list(signal)));
        const path = successorPath(records, intent, request);
        successor = path?.last;
        const identicalHash = hash !== null && successor?.submission.chain === 'evm' && successor.submission.hash === hash;
        const visibleEffect = effects !== null && escrowState !== null && effects.includes(escrowState);
        nonceConsumed = await consumedNonce(account, !abandoned) > nonce;
        if (nonceConsumed) {
          evidence = 'nonce';
          const proof = successor === undefined || identicalHash ? null :
            await this.#otherInclusion(successor, account, request.chainId, latestNumber, read, canonicalAt);
          // A dropped intent's successor must reuse its nonce. A replaced intent's successor can use the
          // next nonce. Only a successful execution of the same single-use escrow call explains its effect.
          const explained = proof !== null && proof.receipt.status === 'success' && successor?.action === intent.action &&
            sameCall(proof.request, request);
          if (conflict) {
            outcome = latched ? 'reorged' : 'pending';
            evidence = 'authority-conflict';
          } else if (path?.reusesNonce &&
              (explained || !visibleEffect && (hash !== null || effects !== null || proof?.request.nonce === request.nonce))) {
            // The immediate link preserves the original drop across a reorg, even if its retry was
            // replaced in turn. A hashless approval still needs exact-nonce evidence.
            outcome = 'dropped';
          } else if (path !== undefined && !path.reusesNonce && hash === null && proof?.receipt.status === 'success' && (!visibleEffect || explained)) {
            outcome = 'replaced';
          } else {
            // A different finalized journal transaction at this exact account/chain/nonce rules out every
            // hashless action, including restored cancelled releases/refunds. Keeping those as separate
            // successor-required replacements can otherwise make a funded exit permanently conflict.
            nonceTakenElsewhere = hash === null && await this.#nonceFinalizedElsewhere(records, intent, account, nonce, request.chainId, finalizedNumber, read, canonicalAt);
            if (hash !== null) {
              // Never infer replacement from a missing receipt and an unexplained escrow effect.
              // An approval or withdrawal has no escrow effect to see, so a body served as mined holds it as well.
              outcome = visibleEffect && !explained || effects === null && await this.#servedAsMined(hash, latestNumber, read, movingTip) ? 'pending' : 'replaced';
            // A successor at the same nonce only follows a drop. `replaced` beside it would make the journal path unreadable for good.
            } else if (nonceTakenElsewhere) outcome = path?.reusesNonce ? 'dropped' : 'replaced';
            // An approval without that proof or a recorded hash has no escrow effect to observe.
            else if (effects === null) outcome = 'pending';
            else if (escrowState !== null && effects.includes(escrowState)) {
              // Unknown hash: the nonce was consumed and the escrow shows this intent's effect. Depth is measured on the escrow itself.
              evidence = 'escrow-effect';
              const depthBlock = latestNumber - BigInt(this.#policy.confirmations) + 1n;
              const atFinalized = finalizedHead === null ? null : await read(s => this.#reader.escrowState(intent.binding, finalizedHead.number, s, finalizedHead.hash));
              const atDepth = depthBlock < 0n ? null : await read(s => this.#reader.escrowState(intent.binding, depthBlock.toString(), s,
                finalizedHead !== null && depthBlock === finalizedNumber ? finalizedHead.hash : undefined));
              if (finalizedNumber >= depthBlock && depthBlock >= 0n && atFinalized !== null && !effects.includes(atFinalized) && atDepth !== null && effects.includes(atDepth)) {
                return stop('INTEGRITY_FAILURE');
              }
              outcome = atFinalized !== null && effects.includes(atFinalized) ? 'finalized' : atDepth !== null && effects.includes(atDepth) ? 'confirmed' : 'pending';
            } else outcome = latched ? 'reorged' : 'replaced';
          }
        } else if (latched) {
          // Confirmed by escrow effect earlier, but the nonce is unused again: the inclusion was reorganized away.
          outcome = 'reorged'; evidence = 'nonce';
        } else {
          evidence = 'nonce';
          const knownHash = hash;
          const rawInPool = knownHash === null ? null : await read(s => this.#reader.transaction(knownHash, s));
          const inPool = rawInPool === null ? null : readTransaction(rawInPool);
          if (inPool !== null && knownHash !== null) {
            if (inPool.hash !== knownHash || lower(inPool.from) !== account || inPool.to === null || lower(inPool.to) !== request.to ||
              BigInt(inPool.nonce) !== nonce || lower(inPool.input) !== request.data || inPool.value !== request.value) {
              return stop('INTEGRITY_FAILURE');
            }
            // Mined at or below the observed block contradicts its nonce; mined above it means the tip moved.
            if (inPool.blockNumber !== null) return BigInt(inPool.blockNumber) <= latestNumber ? stop('INTEGRITY_FAILURE') : movingTip();
          }
          const pendingCount = BigInt(checked(await read(s => this.#reader.transactionCount(account, 'pending', s)), isUint256Decimal));
          const expired = latestNumber >= BigInt(request.preparedAtBlock) + BigInt(this.#policy.dropAfterBlocks);
          if (path?.reusesNonce && expired && pendingCount > nonce && successor !== undefined &&
              successor.submission.chain === 'evm' && successor.submission.nonce === intent.submission.nonce &&
              (identicalHash ? inPool?.blockNumber === null :
                inPool === null && await this.#pendingSuccessorInPool(successor, account, nonce, latestNumber, read, movingTip))) {
            outcome = 'dropped';
          } else {
            outcome = inPool === null && pendingCount <= nonce && expired ? 'dropped' : 'pending';
          }
          // Check the pool evidence first. An apparently unused nonce cannot explain a visible effect.
          if (hash !== null && visibleEffect) outcome = 'pending';
          // A successor at a later nonce only follows a replacement. If that replacement rolled back, `expired` beside it would make
          // the journal path unreadable for good. It stays unresolved until something uses the nonce again.
          if (path !== undefined && !path.reusesNonce) outcome = 'pending';
        }
      }
      if (conflict && (outcome === 'confirmed' || outcome === 'finalized' || latched)) { outcome = 'reorged'; evidence = 'authority-conflict'; }
      if (outcome === 'replaced' || outcome === 'dropped') {
        // The nonce is anchored to `latest`, but the receipt, pool and successor reads are not. Preserve
        // the reservation until every observation comes from one stable tip.
        if (!observed.ok) return stop(observed.error.code);
        if (observed.value.anchor.height !== latest.number) return movingTip();
        const tip = readBlock(await read(s => this.#reader.head('latest', s))) ?? stop('UNAVAILABLE');
        if (BigInt(tip.number) < latestNumber) return stop('INTEGRITY_FAILURE');
        if (tip.number !== latest.number) return movingTip();
        remember(tip.number, tip.hash);
      }

      let target: Intent['state'] | null = outcome === 'pending' ? (hash !== null ? 'pending' : null) : outcome === 'confirmed' ? 'confirmed' : outcome === 'finalized' ? 'finalized' :
        outcome === 'replaced' ? 'replaced' : outcome === 'dropped' ? 'expired' : outcome === 'reverted' ? 'failed' : outcome === 'reorged' ? 'reorged' : null;
      // Proven never included and never able to be: a settled, released state rather than a successor-awaiting one.
      if (nonceTakenElsewhere && !conflict && !(successor !== undefined && (intent.state === 'expired' || intent.state === 'replaced'))) target = 'failed';
      // The recorded terminal label is not proof after restoration (or a later native contradiction).
      // Only a contradiction makes it `reorged`. Without a recorded hash, no reading of the bare nonce is a reorganization.
      const relabel = TERMINAL.includes(intent.state) && target !== intent.state;
      const refined = relabel && evidence === 'nonce' && !conflict && target !== null && this.#refinesTerminal(intent, target);
      if (relabel && !refined) {
        // Ambiguous: keep the label but grant no authority (it was revoked above), so every reservation stays held.
        // Something pending at an expired send's unused nonce may be that send: it must not keep a label that reads settled.
        if (target === null && evidence === 'nonce' && !conflict && ((intent.state === 'expired' || intent.state === 'replaced') && nonceConsumed ||
            intent.state === 'failed' && this.#journal.hasLocalPreparation(intent))) return done(outcome, intent, escrowState, evidence);
        target = 'reorged'; outcome = 'reorged';
      }
      const authorize = async (value: Intent): Promise<void> => {
        const finalizedReceipt = receipt !== null && BigInt(receipt.blockNumber) <= finalizedNumber;
        if (outcome === 'finalized' || outcome === 'reverted' && finalizedReceipt || outcome === 'replaced' || outcome === 'dropped')
          unwrap(await this.#serial(() => this.#journal.authorizeTerminal(intentId, { state: value.state, hash }, signal)));
      };
      if (target === null || target === intent.state || (target === 'reorged' && !['pending', 'confirmed', 'finalized', ...TERMINAL].includes(intent.state))) {
        await authorize(intent); return done(outcome, intent, escrowState, evidence);
      }
      if (refined) {
        // The journal leaves a terminal label only through `reorged`. A stop between the two writes leaves that unresolved state.
        intent = unwrap(await this.#serial(() => this.#journal.observe(intentId, { state: 'reorged', hash, from: intent.state })));
      }
      // An observation that would move a latched label backwards is itself a contradiction: unlatch instead.
      let next = target;
      if (!LIFECYCLE_TRANSITIONS[intent.state].includes(next)) {
        if (!latched) return done(outcome, intent, escrowState, evidence);
        next = 'reorged'; outcome = 'reorged';
      }
      const written = unwrap(await this.#serial(() => this.#journal.observe(intentId, { state: next, hash, from: intent.state })));
      // A refined label earns no authority from the pass that replaced a possibly proven one: the next explicit read must
      // reach it again. A preparation that this same call cancelled had no earlier proof to lose.
      if (!refined || abandoned) await authorize(written);
      return done(outcome, written, escrowState, evidence);
    }, 'UNAVAILABLE');
  }
  /**
   * True when both labels say "never included" and the nonce reading only made the reason more precise: a dropped transaction
   * whose nonce something else then used, or a cancelled preparation classified natively. A label that already relied on a
   * consumed nonce never returns to `expired`: an unused nonce contradicts it.
   */
  #refinesTerminal(intent: Intent, target: Intent['state']): boolean {
    if (intent.submission.chain !== 'evm') return false;
    if (intent.state === 'expired') return target === 'replaced' || target === 'failed';
    if (intent.submission.hash !== null) return false;
    if (intent.state === 'replaced') return target === 'failed';
    return intent.state === 'failed' && (target === 'replaced' || target === 'expired' && intent.version === 2 && intent.sendMarkedAt === null);
  }
  /** Proof used for successor and restored-record checks. A journal link alone is not native evidence. */
  async #otherInclusion(other: Intent, account: string, chainId: string, maxHeight: bigint,
    read: <T>(work: (signal: AbortSignal) => Promise<CoreResult<T>>) => Promise<T>, canonicalAt: (number: string) => Promise<string | null>):
    Promise<{ readonly request: EvmPreparedRequest; readonly receipt: EvmReceiptView; readonly transaction: EvmTransactionView } | null> {
    if (other.submission.chain !== 'evm' || other.submission.hash === null || lower(other.account) !== account) return null;
    const hash = other.submission.hash;
    const request = parsePreparedRequest(other.preparedRequest);
    if (request.nonce !== other.submission.nonce || request.from !== account || request.chainId !== chainId) return null;
    const rawReceipt = await read(s => this.#reader.receipt(hash, s));
    if (rawReceipt === null) return null;
    const receipt = readReceipt(rawReceipt);
    if (receipt.transactionHash !== hash || BigInt(receipt.blockNumber) > maxHeight ||
        (receipt.from !== undefined && lower(receipt.from) !== account) ||
        (receipt.to !== undefined && (receipt.to === null || lower(receipt.to) !== request.to))) return null;
    if (await canonicalAt(receipt.blockNumber) !== receipt.blockHash) return null;
    const rawTx = await read(s => this.#reader.transaction(hash, s));
    if (rawTx === null) return null;
    const tx = readTransaction(rawTx);
    if (tx.blockNumber !== receipt.blockNumber || tx.hash !== hash || lower(tx.from) !== account || tx.nonce !== request.nonce ||
        tx.to === null || lower(tx.to) !== request.to || lower(tx.input) !== request.data || tx.value !== request.value ||
        (tx.blockHash !== undefined && (tx.blockHash === null || lower(tx.blockHash) !== receipt.blockHash)) ||
        (tx.transactionIndex !== undefined && (tx.transactionIndex === null ||
          (receipt.transactionIndex !== undefined && tx.transactionIndex !== receipt.transactionIndex)))) return null;
    return { request, receipt, transaction: tx };
  }
  /** The provider has no receipt but still reports the transaction inside a block. That is never evidence of replacement. */
  async #servedAsMined(hash: string, latestNumber: bigint, read: <T>(work: (signal: AbortSignal) => Promise<CoreResult<T>>) => Promise<T>,
    movingTip: () => never): Promise<boolean> {
    const rawTx = await read(s => this.#reader.transaction(hash, s));
    if (rawTx === null) return false;
    const tx = readTransaction(rawTx);
    if (tx.hash !== hash) return stop('INTEGRITY_FAILURE');
    return tx.blockNumber !== null && (BigInt(tx.blockNumber) <= latestNumber || movingTip());
  }
  async #pendingSuccessorInPool(successor: Intent, account: string, nonce: bigint, latestNumber: bigint,
    read: <T>(work: (signal: AbortSignal) => Promise<CoreResult<T>>) => Promise<T>, movingTip: () => never): Promise<boolean> {
    if (successor.submission.chain !== 'evm' || successor.submission.nonce === null || !isUint256Decimal(successor.submission.nonce) ||
      BigInt(successor.submission.nonce) !== nonce) return false;
    let req: EvmPreparedRequest;
    try { req = parsePreparedRequest(successor.preparedRequest); } catch { return false; }
    if (lower(req.from) !== account) return false;
    if (successor.submission.hash === null) return successor.state === 'broadcast-unknown';
    const succHash = successor.submission.hash;
    const rawTx = await read(s => this.#reader.transaction(succHash, s));
    if (rawTx === null) return false;
    const succTx = readTransaction(rawTx);
    if (succTx.blockNumber !== null) return BigInt(succTx.blockNumber) <= latestNumber ? stop('INTEGRITY_FAILURE') : movingTip();
    return succTx.hash === succHash && lower(succTx.from) === account && succTx.to !== null && lower(succTx.to) === req.to &&
      BigInt(succTx.nonce) === nonce && lower(succTx.input) === req.data && succTx.value === req.value;
  }
  /**
   * True when another journal intent of the same account and chain recorded a hash at `nonce` whose transaction is
   * canonical and at or below the finalized head. One nonce is one transaction, so `intent` can never be included.
   * Restored records lose never-sent proof (new profile ID); this native check keeps them from vetoing later exits.
   */
  async #nonceFinalizedElsewhere(records: readonly Intent[], intent: Intent, account: string, nonce: bigint, chainId: string, finalizedNumber: bigint,
    read: <T>(work: (signal: AbortSignal) => Promise<CoreResult<T>>) => Promise<T>, canonicalAt: (number: string) => Promise<string | null>): Promise<boolean> {
    if (finalizedNumber < 0n) return false;
    for (const other of records) {
      if (other.intentId === intent.intentId || other.binding.chain !== 'evm' || other.binding.networkId !== intent.binding.networkId ||
        other.submission.chain !== 'evm' || other.submission.hash === null || other.submission.nonce === null ||
        !isUint256Decimal(other.submission.nonce) || BigInt(other.submission.nonce) !== nonce) continue;
      const proof = await this.#otherInclusion(other, account, chainId, finalizedNumber, read, canonicalAt);
      if (!proof) continue;
      // The same call at the same nonce may be this intent's own transaction under another record. Only a preparation without
      // a send marker is still ruled out: the journal admits a second record at its nonce only after cancelling it.
      if (sameCall(proof.request, parsePreparedRequest(intent.preparedRequest)) && !(intent.version === 2 && intent.sendMarkedAt === null)) continue;
      return true;
    }
    return false;
  }
  /** Prepared in the journal but not a live prepare result or send of this instance (it may be another tab's). */
  #abandonedCandidate(record: Intent): boolean {
    return record.state === 'prepared' && !this.#prepared.has(record.intentId) && !this.#sending.has(record.intentId);
  }
  /**
   * Block lease for a non-live prepared intent: within dropAfterBlocks of its preparedAtBlock it may still be live in
   * another tab and is left alone. After that it is cancelled (prepared -> failed CAS). Cancellation is not never-sent
   * authority: value-moving, legacy and imported records keep their nonce hold and are classified natively.
   */
  async #expirePrepared(intent: Intent, signal: AbortSignal): Promise<Intent | null> {
    const request = parsePreparedRequest(intent.preparedRequest);
    const chainId = checked(await this.#read(signal, s => this.#reader.chainId(s)), isUint256Decimal);
    if (chainId !== request.chainId) return stop('WRONG_CHAIN');
    const latest = readBlock(await this.#read(signal, s => this.#reader.head('latest', s))) ?? stop('UNAVAILABLE');
    if (BigInt(latest.number) < BigInt(request.preparedAtBlock) + BigInt(this.#policy.dropAfterBlocks)) return null;
    const cancelled = await this.#serial(() => this.#journal.observe(intent.intentId, { state: 'failed', hash: null, from: 'prepared' }));
    if (!cancelled.ok && cancelled.error.code !== 'CONFLICT') return stop(cancelled.error.code);
    return this.#find(intent.intentId, signal);
  }
  recover(external?: AbortSignal): Promise<CoreResult<readonly Intent[]>> {
    return this.#guarded(async () => {
      const signal = external ?? new AbortController().signal;
      const records = unwrap(await this.#serial(() => this.#journal.list(signal)));
      // A prepared intent not live in THIS instance may still be live in another tab of the same profile, so only
      // locally originated never-marked approvals (durable never-sent proof once failed) are cancelled at once.
      // Every other non-live preparation (value-moving, legacy or imported) is returned for reconcile(), which
      // cancels it only after its block lease (preparedAtBlock + dropAfterBlocks) has passed; see #expirePrepared.
      // Cancels are a CAS from 'prepared': a send marker written by another tab after this list() wins (CONFLICT).
      let current: readonly Intent[] = records, stale = false;
      for (const record of records) {
        // Another chain's record is never moved here. It stays listed and unresolved, and must not fail the whole unlock.
        if (record.binding.chain !== 'evm' || record.submission.chain !== 'evm') continue;
        if (!this.#abandonedCandidate(record) || record.action !== 'approve' || !this.#journal.hasLocalPreparation(record)) continue;
        const cancelled = await this.#serial(() => this.#journal.observe(record.intentId, { state: 'failed', hash: null, from: 'prepared' }));
        if (!cancelled.ok && cancelled.error.code !== 'CONFLICT') return stop(cancelled.error.code);
        stale = true;
      }
      if (stale) current = unwrap(await this.#serial(() => this.#journal.list(signal)));
      return Object.freeze(current.filter(record => record.state === 'prepared' ? this.#abandonedCandidate(record) :
        !['finalized', ...TERMINAL].includes(record.state) || !this.#journal.isTerminalVerified(record.intentId)));
    }, 'UNAVAILABLE');
  }
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true; this.#generation++; this.#prepared.clear(); this.#approvalRecovery.abort();
    for (const authority of this.#authorities.values()) authority.dispose();
    this.#authorities.clear();
  }
}
export function createEvmTxLifecycle(options: EvmTxLifecycleOptions): EvmTxLifecycle { return new EvmLifecycle(options); }
