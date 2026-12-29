/**
 * G12 EVM binding for the domain transaction lifecycle (packages/domain/src/tx-lifecycle.ts).
 * Browser trading is confined to the explicit localnet profile.
 *
 * - `createEip1193ChainReader` implements the lifecycle's idempotent reader port over an injected EIP-1193
 *   `request` function (eth_chainId, eth_getBlockByNumber, eth_getTransactionCount, eth_getTransactionByHash,
 *   eth_getTransactionReceipt, eth_call getTrade). It never calls a send/sign method. Provider output is untrusted:
 *   malformed values become INTEGRITY_FAILURE, thrown errors are normalized (no message is copied).
 * - `escrowCallFor` builds the calldata of one lifecycle action from evm-escrow.ts, with the escrow state the
 *   action requires before it is prepared.
 *
 * The reader port shape is structural (the domain package is imported only through its public facade).
 */
import { createCoreError, createOperationId, normalizeError, type CoreErrorCode, type CoreResult } from '../../domain/index.ts';
import type { ChainObservation, TradeBinding } from '../../schemas/index.ts';
import { buildChainObservation, buildErc20Approve, buildFundNative, buildFundToken, buildGetTrade, buildRefund, buildRelease, buildWithdraw, decodeTrade, type EscrowCall, type EscrowState } from './evm-escrow.ts';
import type { EvmDomainInput, EvmTermsInput } from './evm-terms.ts';

export type Eip1193Request = (args: { readonly method: string; readonly params?: readonly unknown[] }) => Promise<unknown>;
export interface ReaderRequest { readonly signal: AbortSignal; readonly generation: number; readonly requestSequence: number }
interface AnchoredBlock { readonly blockHash: string; readonly requireCanonical: true }
const stateAt = (blockHash: string): Readonly<AnchoredBlock> => Object.freeze({ blockHash, requireCanonical: true });

const HASH = /^0x[0-9a-f]{64}$/, ADDRESS = /^0x[0-9a-f]{40}$/, QUANTITY = /^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/, DATA = /^0x(?:[0-9a-f]{2})*$/;
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`, U256_LIMIT = 1n << 256n, MAX_DATA_HEX_LENGTH = 2 + 2 * 65_536;
class ReaderFailure extends Error { readonly code: CoreErrorCode; constructor(code: CoreErrorCode) { super('EVM read unavailable.'); this.code = code; } }
const corrupt = (): never => { throw new ReaderFailure('INTEGRITY_FAILURE'); };
const invalid = (): never => { throw new ReaderFailure('INVALID_INPUT'); };
const quantity = (input: unknown): string => typeof input === 'string' && input.length <= 66 && QUANTITY.test(input.toLowerCase()) ? BigInt(input).toString() : corrupt();
const hash = (input: unknown): string => typeof input === 'string' && input.length === 66 && HASH.test(input.toLowerCase()) ? input.toLowerCase() : corrupt();
const address = (input: unknown): string => typeof input === 'string' && input.length === 42 && ADDRESS.test(input.toLowerCase()) ? input.toLowerCase() : corrupt();
const data = (input: unknown): string => typeof input === 'string' && input.length <= MAX_DATA_HEX_LENGTH && DATA.test(input.toLowerCase()) ? input.toLowerCase() : corrupt();
const inputHash = (input: unknown): string => typeof input === 'string' && input.length === 66 && HASH.test(input.toLowerCase()) ? input.toLowerCase() : invalid();
const inputAddress = (input: unknown): string => typeof input === 'string' && input.length === 42 && ADDRESS.test(input.toLowerCase()) ? input.toLowerCase() : invalid();
const hex = (decimal: string): string => typeof decimal === 'string' && /^(0|[1-9][0-9]{0,77})$/.test(decimal) && BigInt(decimal) < U256_LIMIT ? `0x${BigInt(decimal).toString(16)}` : invalid();
function safeObject(input: unknown): Record<string, unknown> {
  try {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return corrupt();
    const proto: unknown = Object.getPrototypeOf(input);
    if (proto !== Object.prototype && proto !== null) return corrupt();
    if (Object.getOwnPropertyDescriptor(input, '__proto__') !== undefined) return corrupt();
    return input as Record<string, unknown>;
  } catch { return corrupt(); }
}
function field(input: unknown, key: string): unknown {
  const obj = safeObject(input);
  try {
    const descriptor = Object.getOwnPropertyDescriptor(obj, key);
    return descriptor && 'value' in descriptor ? descriptor.value : corrupt();
  } catch { return corrupt(); }
}
function optionalField(input: unknown, key: string): { readonly present: boolean; readonly value: unknown } {
  const obj = safeObject(input);
  try {
    const descriptor = Object.getOwnPropertyDescriptor(obj, key);
    if (descriptor === undefined) return { present: false, value: undefined };
    if (!('value' in descriptor)) return corrupt();
    return { present: true, value: descriptor.value };
  } catch { return corrupt(); }
}

export interface Eip1193ChainReaderOptions {
  readonly request: Eip1193Request;
  /** Registry-bound escrow deployment address (lowercase). */
  readonly escrow: string;
  readonly now?: () => number;
}
export function createEip1193ChainReader(options: Eip1193ChainReaderOptions) {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) throw new TypeError('options required.');
  const { request } = options, escrow = address(options.escrow), now = options.now ?? Date.now;
  if (typeof request !== 'function' || escrow === ZERO_ADDRESS || typeof now !== 'function') throw new TypeError('valid request, escrow and now required.');
  async function read<T>(signal: AbortSignal, work: () => Promise<T>): Promise<CoreResult<T>> {
    const operationId = createOperationId();
    if (signal.aborted) return { ok: false, error: createCoreError('CANCELLED', { operationId, readOnly: true }) };
    try {
      const value = await work();
      if (signal.aborted) return { ok: false, error: createCoreError('CANCELLED', { operationId, readOnly: true }) };
      return { ok: true, value };
    } catch (error) {
      // The canonical normalizer reads own code descriptors safely, including local ReaderFailure.
      // Foreign thrown proxies must never reach instanceof/prototype reflection here.
      return { ok: false, error: normalizeError(error, { operationId, phase: 'read' }) };
    }
  }
  const call = (method: string, params: readonly unknown[]): Promise<unknown> => request({ method, params });
  const block = async (tag: string): Promise<{ number: string; hash: string } | null> => {
    const raw = await call('eth_getBlockByNumber', [tag, false]);
    if (raw === null) return null;
    return Object.freeze({ number: quantity(field(raw, 'number')), hash: hash(field(raw, 'hash')) });
  };
  const escrowStateAt = async (binding: TradeBinding, anchored: Readonly<AnchoredBlock>): Promise<EscrowState> => {
    if (typeof binding !== 'object' || binding === null || binding.chain !== 'evm') invalid();
    const getTrade = buildGetTrade(escrow, binding.tradeId);
    const returned = data(await call('eth_call', [{ to: getTrade.to, data: getTrade.data }, anchored]));
    // Before the deployment block the escrow has no code, so no trade can exist there; any other empty return is corrupt.
    if (returned === '0x') return data(await call('eth_getCode', [escrow, anchored])) === '0x' ? 'absent' : corrupt();
    return decodeTrade(returned).state;
  };
  return Object.freeze({
    chainId: (signal: AbortSignal) => read(signal, async () => quantity(await call('eth_chainId', []))),
    head: (tag: 'latest' | 'finalized', signal: AbortSignal) => read(signal, () => {
      if (tag !== 'latest' && tag !== 'finalized') invalid();
      return block(tag);
    }),
    blockHashAt: (number: string, signal: AbortSignal) => read(signal, async () => {
      const header = await block(hex(number));
      if (header !== null && header.number !== number) return corrupt();
      return header?.hash ?? null;
    }),
    /** Pool nonce by the `pending` tag, or the consumed nonce at one canonical block (EIP-1898). A refused block hash never falls back to a tag. */
    transactionCount: (account: string, at: 'pending' | { readonly blockHash: string }, signal: AbortSignal) =>
      read(signal, async () => {
        const block = at === 'pending' ? at : typeof at === 'object' && at !== null ? stateAt(inputHash(at.blockHash)) : invalid();
        return quantity(await call('eth_getTransactionCount', [inputAddress(account), block]));
      }),
    transaction: (txHash: string, signal: AbortSignal) => read(signal, async () => {
      const wantedHash = inputHash(txHash);
      const raw = await call('eth_getTransactionByHash', [wantedHash]);
      if (raw === null) return null;
      const txHashRead = hash(field(raw, 'hash'));
      if (txHashRead !== wantedHash) return corrupt();
      const to = field(raw, 'to'), rawBlockNumber = field(raw, 'blockNumber');
      const blockNumber = rawBlockNumber === null ? null : quantity(rawBlockNumber);
      const optBlockHash = optionalField(raw, 'blockHash'), optTxIndex = optionalField(raw, 'transactionIndex');
      const blockHashVal = !optBlockHash.present ? undefined
        : blockNumber === null ? (optBlockHash.value === null ? null : corrupt()) : hash(optBlockHash.value);
      const txIndexVal = !optTxIndex.present ? undefined
        : blockNumber === null ? (optTxIndex.value === null ? null : corrupt()) : quantity(optTxIndex.value);
      return Object.freeze({
        hash: txHashRead, from: address(field(raw, 'from')), to: to === null ? null : address(to), nonce: quantity(field(raw, 'nonce')),
        input: data(field(raw, 'input')), value: quantity(field(raw, 'value')), blockNumber,
        ...(optBlockHash.present ? { blockHash: blockHashVal! } : {}),
        ...(optTxIndex.present ? { transactionIndex: txIndexVal! } : {}),
      });
    }),
    receipt: (txHash: string, signal: AbortSignal) => read(signal, async () => {
      const wantedHash = inputHash(txHash);
      const raw = await call('eth_getTransactionReceipt', [wantedHash]);
      if (raw === null) return null;
      const status = field(raw, 'status');
      if (status !== '0x1' && status !== '0x0') return corrupt();
      const receiptHash = hash(field(raw, 'transactionHash'));
      if (receiptHash !== wantedHash) return corrupt();
      const optTxIndex = optionalField(raw, 'transactionIndex'), optFrom = optionalField(raw, 'from'), optTo = optionalField(raw, 'to');
      return Object.freeze({
        transactionHash: receiptHash, blockNumber: quantity(field(raw, 'blockNumber')), blockHash: hash(field(raw, 'blockHash')),
        status: status === '0x1' ? 'success' as const : 'reverted' as const,
        ...(optTxIndex.present ? { transactionIndex: quantity(optTxIndex.value) } : {}),
        ...(optFrom.present ? { from: address(optFrom.value) } : {}),
        ...(optTo.present ? { to: optTo.value === null ? null : address(optTo.value) } : {}),
      });
    }),
    escrowState: (binding: TradeBinding, blockNumber: string, signal: AbortSignal, expectedBlockHash?: string) => read(signal, async () => {
      const expected = expectedBlockHash === undefined ? undefined : inputHash(expectedBlockHash);
      const tag = hex(blockNumber);
      if (typeof binding !== 'object' || binding === null || binding.chain !== 'evm') invalid();
      const anchor = await block(tag);
      if (anchor === null) throw new ReaderFailure('UNAVAILABLE');
      if (anchor.number !== blockNumber || expected !== undefined && anchor.hash !== expected) return corrupt();
      const result = await escrowStateAt(binding, stateAt(anchor.hash));
      const repeated = await block(tag);
      if (repeated === null || repeated.number !== anchor.number || repeated.hash !== anchor.hash) return corrupt();
      return result;
    }),
    /** Escrow state at the latest block, anchored to that block; finality is reported as 'pending' (the lifecycle applies policy). */
    escrowObservation: (binding: TradeBinding, reconcile: ReaderRequest) => read<ChainObservation>(reconcile.signal, async () => {
      if (typeof binding !== 'object' || binding === null || binding.chain !== 'evm') invalid();
      const head = await block('latest');
      if (head === null) return corrupt();
      const getTrade = buildGetTrade(escrow, binding.tradeId);
      const getTradeReturn = data(await call('eth_call', [{ to: getTrade.to, data: getTrade.data }, stateAt(head.hash)]));
      const checkedHead = await block(hex(head.number));
      if (checkedHead === null || checkedHead.number !== head.number || checkedHead.hash !== head.hash) return corrupt();
      return buildChainObservation(escrow, { binding, generation: reconcile.generation, requestSequence: reconcile.requestSequence, getTradeReturn,
        anchor: { height: head.number, hash: head.hash }, finality: 'pending', observedAt: now() });
    }),
  });
}

export type EscrowAction =
  | { readonly action: 'fund'; readonly domain: EvmDomainInput; readonly terms: EvmTermsInput }
  | { readonly action: 'release' | 'refund'; readonly escrow: string; readonly tradeId: string }
  | { readonly action: 'approve'; readonly token: string; readonly spender: string; readonly amountBaseUnits: string }
  | { readonly action: 'withdraw'; readonly escrow: string; readonly recipient: string; readonly token: string; readonly expectedEscrowState: 'released' | 'refunded' };
/** Calldata for one lifecycle action, all from evm-escrow.ts, plus the escrow state required before preparing it. */
export function escrowCallFor(input: EscrowAction): { readonly call: EscrowCall; readonly expectedEscrowState: 'absent' | 'funded' | 'released' | 'refunded' } {
  try {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return invalid();
    const proto: unknown = Object.getPrototypeOf(input);
    if (proto !== Object.prototype && proto !== null) return invalid();
    const desc = Object.getOwnPropertyDescriptor(input, 'action');
    if (!desc || !('value' in desc)) return invalid();
  } catch { return invalid(); }
  switch (input.action) {
    case 'fund': {
      const built = input.terms.assetKind === 'native' ? buildFundNative(input.domain, input.terms) : buildFundToken(input.domain, input.terms);
      return Object.freeze({ call: Object.freeze({ to: built.to, data: built.data, value: built.value }), expectedEscrowState: 'absent' });
    }
    case 'release': return Object.freeze({ call: buildRelease(input.escrow, input.tradeId), expectedEscrowState: 'funded' });
    case 'refund': return Object.freeze({ call: buildRefund(input.escrow, input.tradeId), expectedEscrowState: 'funded' });
    case 'approve': return Object.freeze({ call: buildErc20Approve(input.token, input.spender, input.amountBaseUnits), expectedEscrowState: 'absent' });
    case 'withdraw': {
      if (input.expectedEscrowState !== 'released' && input.expectedEscrowState !== 'refunded') return invalid();
      return Object.freeze({ call: buildWithdraw(input.escrow, input.recipient, input.token), expectedEscrowState: input.expectedEscrowState });
    }
    default: return invalid();
  }
}
