/** Read-only EVM boundary. No endpoint, transport, wallet or signing authority is constructed here. */
import { keccak_256 } from '@noble/hashes/sha3.js';
import { createCoreError, createOperationId } from '../../domain/index.ts';
import { parseTradeBinding, type ChainObservation, type CoreErrorCode, type CoreResult, type DeploymentV1, type NetworkV1, type TradeBinding } from '../../schemas/index.ts';

export const MAX_RPC_READS = 4;
/** Most blocks a receipt may lie below the anchor. One header read per block; a deeper receipt is UNAVAILABLE. */
export const MAX_ANCESTOR_WALK = 256;
export const MAX_RUNTIME_CODE_BYTES = 24_576;
export interface EvmReadRpc { request(input: { readonly method: string; readonly params?: readonly unknown[]; readonly signal?: AbortSignal }): Promise<unknown>; }
export interface EvmRegistryView { network(id: string): NetworkV1 | null; deployment(networkId: string, deploymentId: string): DeploymentV1 | null; }
export type EscrowLayout = 'legacy-escrows-v1' | 'canonical-get-trade-v1';
export interface EvmReaderOptions {
  readonly rpc: EvmReadRpc; readonly registry: EvmRegistryView; readonly now?: () => number; readonly timeoutMs?: number;
  /** Trusted bundled policy keyed by registry-authenticated runtime Keccak (64 lowercase hex, no 0x).
   * If supplied, every read requires an explicit mapping. Never accept this policy from UI/RPC input.
   * Omission preserves the existing legacy-only reader; it never probes or guesses a layout. */
  readonly escrowLayouts?: Readonly<Record<string, EscrowLayout>>;
}
export interface LiveAnchor { readonly height: string; readonly hash: string; readonly timestampSeconds: string; readonly codeKeccak256: string; }
export interface EscrowExpectation { readonly seller: string; readonly buyer: string; readonly asset: string; readonly amountBaseUnits: string; readonly expirySeconds: string; }
export interface DecodedEscrow extends EscrowExpectation { readonly state: ChainObservation['state']; }
export interface EvmEscrowSnapshot {
  readonly observation: ChainObservation; readonly escrow: DecodedEscrow;
  /** The same rechecked canonical header used for every state read; its timestamp drives native deadline guidance. */
  readonly anchor: LiveAnchor;
}
export interface EvmReadRequest { readonly generation: number; readonly requestSequence: number; readonly signal: AbortSignal; }
export interface ExpectedEscrowTransaction { readonly hash: string; readonly from: string; readonly to: string; readonly data: string; readonly value: string; readonly nonce?: string; }
export interface ReceiptObservation {
  readonly kind: 'unknown' | 'pending' | 'finalized' | 'reorged';
  readonly transactionHash: string;
  readonly anchor: { readonly height: string; readonly hash: string } | null;
  readonly succeeded: boolean | null;
  readonly nonce: string | null;
  /** The finalized head this one call used to tell `finalized`, `pending` and `reorged` apart. Compare the receipt's height
   * with this height only: a head from an earlier call may be lower, higher or on another backend. */
  readonly classifiedAgainst: { readonly height: string; readonly hash: string };
}
export interface SettlementRequest {
  readonly state: 'released' | 'refunded'; readonly hash: string; readonly observed: LiveAnchor; readonly previous: LiveAnchor;
  /** Built by the trusted wallet ABI facade, never supplied by the document. */
  readonly to: string; readonly data: string; readonly creditData: string;
}
export interface SettlementEvidence {
  readonly transactionHash: string; readonly payer: string; readonly blockHash: string; readonly height: string;
  readonly anchor: LiveAnchor; readonly feeWei: string; readonly aggregateCredit: string;
  readonly logs: readonly {readonly address:string; readonly topics: readonly string[]; readonly data:string}[];
}
/** `pendingWithdrawals[recipient][token]` at the anchor. An aggregate over every trade of this deployment, never one trade's payout. */
export interface RecipientCredit {
  readonly recipient: string; readonly token: string; readonly assetId: string;
  readonly aggregateCredit: string; readonly anchor: LiveAnchor;
}
/** Names a recipient and asset, never a trade: the contract pays out the whole shared credit for that pair. */
export interface WithdrawalRequest {
  readonly networkId: string; readonly deploymentId: string; readonly hash: string;
  readonly recipient: string; /** Zero address for native. */ readonly token: string;
}
export interface WithdrawalEvidence {
  readonly scope: 'recipient-asset-bucket';
  readonly transactionHash: string; readonly caller: string; readonly recipient: string; readonly token: string; readonly amount: string;
  readonly feeWei: string; readonly blockHash: string; readonly height: string; readonly anchor: LiveAnchor;
}
class ReadFailure extends Error { readonly code: CoreErrorCode; constructor(code: CoreErrorCode) { super('EVM read unavailable.'); this.code = code; } }
const fail = (code: CoreErrorCode = 'INTEGRITY_FAILURE'): never => { throw new ReadFailure(code); };
const hex = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
const fromHex = (value: string) => Uint8Array.from(value.match(/../g) ?? [], byte => parseInt(byte, 16));
const LAYOUTS = Object.freeze({
  'legacy-escrows-v1': Object.freeze({ signature: 'escrows(bytes32)', seller: 0, buyer: 1, asset: 2, amount: 3, expiry: 4, state: 5 }),
  'canonical-get-trade-v1': Object.freeze({ signature: 'getTrade(bytes32)', seller: 0, buyer: 3, asset: 4, amount: 5, expiry: 1, state: 2 }),
});
const SELECTORS = Object.freeze(Object.fromEntries(Object.entries(LAYOUTS).map(([name, layout]) =>
  [name, hex(keccak_256(new TextEncoder().encode(layout.signature))).slice(0, 8)])));
const CREDIT_SELECTOR = hex(keccak_256(new TextEncoder().encode('pendingWithdrawals(address,address)'))).slice(0, 8);
const ZERO = `0x${'0'.repeat(40)}`;
const WITHDRAW_SELECTOR = hex(keccak_256(new TextEncoder().encode('withdraw(address,address)'))).slice(0, 8);
const WITHDRAWN_TOPIC = `0x${hex(keccak_256(new TextEncoder().encode('Withdrawn(address,address,address,uint256)')))}`;
const addressWord = (value: string) => value.slice(2).padStart(64, '0');
const STATES = ['absent', 'funded', 'released', 'refunded'] as const;
function own(input: unknown, key: string): unknown {
  try {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return fail();
    const field = Object.getOwnPropertyDescriptor(input, key);
    if (!field || !('value' in field)) return fail();
    return field.value;
  } catch { return fail(); }
}
function optionalOwn(input: unknown, key: string): unknown {
  try {
    if (typeof input !== 'object' || input === null) return fail();
    const field = Object.getOwnPropertyDescriptor(input, key);
    if (!field) return undefined;
    if (!('value' in field)) return fail();
    return field.value;
  } catch { return fail(); }
}
function hash(value: unknown): string { if (typeof value !== 'string' || !/^0x[0-9a-f]{64}$/.test(value)) return fail(); return value; }
function address(value: unknown, zero = false): string { if (typeof value !== 'string' || !/^0x[0-9a-f]{40}$/.test(value) || !zero && value === ZERO) return fail(); return value; }
function inputAddress(value: unknown, zero = false): string { try { return address(value, zero); } catch { return fail('INVALID_INPUT'); } }
/** Exactly one ABI word. An empty or malformed answer fails; it is never read as zero credit. */
function creditWord(value: unknown): string { return BigInt(hash(value)).toString(); }
function quantity(value: unknown): bigint {
  if (typeof value !== 'string' || value.length > 66 || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/.test(value)) return fail();
  return BigInt(value);
}
function decimal(value: unknown, bits = 256, nonzero = false): string {
  if (typeof value !== 'string' || value.length > 78 || !/^(?:0|[1-9][0-9]*)$/.test(value)) return fail('INVALID_INPUT');
  const parsed = BigInt(value);
  if (parsed >= 1n << BigInt(bits) || nonzero && parsed === 0n) return fail('INVALID_INPUT');
  return value;
}
function calldata(value: unknown): string { if (typeof value !== 'string' || value.length > 2 + 65_536 * 2 || !/^0x(?:[0-9a-f]{2}){4,}$/.test(value)) return fail('INVALID_INPUT'); return value; }
function counter(value: number): number { if (!Number.isSafeInteger(value) || value < 0) return fail('INVALID_INPUT'); return value; }
function header(input: unknown): { height: bigint; hash: string; timestamp: bigint } {
  return { height: quantity(own(input, 'number')), hash: hash(own(input, 'hash')), timestamp: quantity(own(input, 'timestamp')) };
}
function arraySize(input: unknown, limit: number): number {
  if (!Array.isArray(input)) return fail();
  const length = Object.getOwnPropertyDescriptor(input, 'length')?.value;
  if (!Number.isSafeInteger(length) || length < 1 || length > limit) return fail();
  return length;
}
// Snapshot the transaction-scoped fields before another provider call. Only bounded escrow events leave the reader.
function executionDetail(receipt: unknown, tx: string, block: string, height: bigint, escrow: string) {
  const index = quantity(own(receipt,'transactionIndex')), gasUsed = quantity(own(receipt,'gasUsed'));
  const gasPrice = quantity(own(receipt,'effectiveGasPrice')), raw = own(receipt,'logs');
  const count = arraySize(raw, 64);
  if (!gasUsed || gasUsed * gasPrice >= 1n << 256n) return fail();
  const logs = [];
  let last = -1n;
  for (let i = 0; i < count; i++) {
    const log = Object.getOwnPropertyDescriptor(raw, String(i))?.value;
    const position = quantity(own(log,'logIndex'));
    if (position <= last || own(log,'removed') !== false || hash(own(log,'transactionHash')) !== tx ||
        hash(own(log,'blockHash')) !== block || quantity(own(log,'blockNumber')) !== height ||
        quantity(own(log,'transactionIndex')) !== index) return fail();
    last = position;
    if (address(own(log,'address')) !== escrow) continue;
    const values = own(log,'topics'), data = own(log,'data');
    const topicCount = arraySize(values, 4);
    if (logs.length >= 2 || typeof data !== 'string' || !/^0x[0-9a-f]{128}$/.test(data)) return fail();
    const topics: string[] = [];
    for (let j = 0; j < topicCount; j++) topics.push(hash(Object.getOwnPropertyDescriptor(values,String(j))?.value));
    logs.push(Object.freeze({address:escrow, topics:Object.freeze(topics), data}));
  }
  if (!logs.length) return fail();
  return { index, gasUsed, gasPrice, logs:Object.freeze(logs) };
}
function expectation(input: EscrowExpectation): EscrowExpectation {
  const seller = address(own(input, 'seller')), buyer = address(own(input, 'buyer'));
  if (seller === buyer) return fail('INVALID_INPUT');
  return Object.freeze({seller, buyer, asset: address(own(input, 'asset'), true), amountBaseUnits: decimal(own(input, 'amountBaseUnits'), 256, true), expirySeconds: decimal(own(input, 'expirySeconds'), 64, true)});
}
function decodeEscrow(input: unknown, layout: EscrowLayout): DecodedEscrow {
  if (typeof input !== 'string' || !/^0x[0-9a-f]{384}$/.test(input)) return fail();
  const words = input.slice(2).match(/.{64}/g)!;
  const addr = (index: number) => { const word = words[index]!; if (!/^0{24}/.test(word)) return fail(); return `0x${word.slice(24)}`; };
  const fields = LAYOUTS[layout];
  const state = BigInt(`0x${words[fields.state]!}`), expiry = BigInt(`0x${words[fields.expiry]!}`);
  if (state > 3n || expiry >= 1n << 64n) return fail();
  const result = Object.freeze({ seller: addr(fields.seller), buyer: addr(fields.buyer), asset: addr(fields.asset), amountBaseUnits: BigInt(`0x${words[fields.amount]!}`).toString(), expirySeconds: expiry.toString(), state: STATES[Number(state)]! });
  if (state === 0n) { if (words.some(word => /[1-9a-f]/.test(word))) return fail(); }
  else if (result.seller === ZERO || result.buyer === ZERO || result.seller === result.buyer || result.amountBaseUnits === '0' || expiry === 0n) return fail();
  return result;
}
interface Context { readonly signal: AbortSignal; guard(): void; call(method: string, params?: readonly unknown[]): Promise<unknown>; }
/** EIP-1898 block parameter for state reads: the anchored block by hash, which the node must reject unless it is canonical. */
interface AnchoredBlock { readonly blockHash: string; readonly requireCanonical: true; }
/** `blockTag` is used only for the header recheck; every state read (`eth_getCode`, `eth_call`) carries `stateAt`.
 * A node or proxy that rejects the object form, or no longer has the block canonical, fails the read; there is no
 * fallback to block-number pinning, because a number can resolve to a different block on another backend. */
interface Live { readonly network: NetworkV1; readonly deployment: DeploymentV1; readonly anchor: LiveAnchor; readonly blockTag: string; readonly stateAt: AnchoredBlock;
  /** `parentHash` of the same header response that named the anchor, checked only when a walk starts from it. */
  readonly parentHash: unknown; }
const anchoredBlock = (blockHash: string): AnchoredBlock => Object.freeze({ blockHash, requireCanonical: true as const });

function snapshotLayouts(input: unknown): Readonly<Record<string, EscrowLayout>> | undefined {
  if (input === undefined) return undefined;
  try {
    if (!input || typeof input !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) return fail('INVALID_INPUT');
    const keys = Reflect.ownKeys(input);
    if (keys.length > 128) return fail('INVALID_INPUT');
    const result: Record<string, EscrowLayout> = Object.create(null);
    for (const key of keys) {
      if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) return fail('INVALID_INPUT');
      const value = own(input, key);
      if (value !== 'legacy-escrows-v1' && value !== 'canonical-get-trade-v1') return fail('INVALID_INPUT');
      result[key] = value;
    }
    return Object.freeze(result);
  } catch { throw new Error('Invalid EVM escrow layout policy.'); }
}

export class EvmChainReader {
  readonly #options: EvmReaderOptions;
  readonly #timeoutMs: number;
  readonly #layouts: Readonly<Record<string, EscrowLayout>> | undefined;
  #disposed = false;
  readonly #jobs = new Set<AbortController>();
  constructor(options: EvmReaderOptions) {
    this.#options = options;
    this.#layouts = snapshotLayouts(optionalOwn(options, 'escrowLayouts'));
    this.#timeoutMs = options.timeoutMs ?? 10_000;
    if (!Number.isSafeInteger(this.#timeoutMs) || this.#timeoutMs < 1 || this.#timeoutMs > 60_000) throw new Error('Invalid EVM reader timeout.');
  }
  #run<T>(external: AbortSignal | undefined, work: (context: Context) => Promise<T>): Promise<CoreResult<T>> {
    const operationId = createOperationId();
    const failure = (code: CoreErrorCode): CoreResult<never> => ({ok:false,error:createCoreError(code,{operationId,readOnly:true})});
    if (this.#disposed || external?.aborted) return Promise.resolve(failure('CANCELLED'));
    if (this.#jobs.size >= MAX_RPC_READS) return Promise.resolve(failure('LIMIT_EXCEEDED'));
    const controller = new AbortController(); this.#jobs.add(controller);
    let abortCode: CoreErrorCode = 'CANCELLED';
    const onExternal = () => controller.abort(); external?.addEventListener('abort', onExternal, {once:true});
    const timer = setTimeout(() => { abortCode = 'TIMEOUT'; controller.abort(); }, this.#timeoutMs);
    const guard = () => { if (this.#disposed || controller.signal.aborted) fail(abortCode); };
    const context: Context = {
      signal: controller.signal, guard,
      call: async (method, params = []) => {
        guard();
        const value = await this.#options.rpc.request({method, params, signal:controller.signal});
        guard(); return value;
      },
    };
    let onAbort!: () => void;
    const aborted = new Promise<CoreResult<T>>(resolve => { onAbort = () => resolve(failure(abortCode)); controller.signal.addEventListener('abort', onAbort, {once:true}); });
    const physical = Promise.resolve().then(() => { guard(); return work(context); }).then(value => { guard(); return {ok:true as const,value}; }).catch(error => { let code: CoreErrorCode = 'UNAVAILABLE'; try { if (error instanceof ReadFailure) code = error.code; } catch { /* fixed diagnostic */ } return failure(code); }).finally(() => { this.#jobs.delete(controller); clearTimeout(timer); external?.removeEventListener('abort', onExternal); });
    return Promise.race([physical, aborted]).finally(() => { controller.signal.removeEventListener('abort', onAbort); external?.removeEventListener('abort', onExternal); });
  }
  async #live(networkId: string, deploymentId: string, context: Context): Promise<Live> {
    const network = this.#options.registry.network(networkId), deployment = this.#options.registry.deployment(networkId,deploymentId);
    if (!network || !deployment || network.chain !== 'evm' || network.finality.kind !== 'evm-finalized-tag' || deployment.runtime.kind !== 'evm-code' || deployment.runtime.upgradeable !== false) return fail('UNSUPPORTED_PROVIDER');
    if (quantity(await context.call('eth_chainId')).toString() !== network.chainIdentity) return fail('WRONG_CHAIN');
    const genesis = header(await context.call('eth_getBlockByNumber', ['0x0',false]));
    if (genesis.height !== 0n || genesis.hash !== network.genesisHash) return fail('WRONG_CHAIN');
    const finalized = await context.call('eth_getBlockByNumber',['finalized',false]);
    const block = header(finalized), parentHash = optionalOwn(finalized,'parentHash');
    const blockTag = `0x${block.height.toString(16)}`, stateAt = anchoredBlock(block.hash);
    const code = await context.call('eth_getCode',[deployment.address,stateAt]);
    if (typeof code !== 'string' || code.length > 2 + MAX_RUNTIME_CODE_BYTES * 2 || !/^0x(?:[0-9a-f]{2})+$/.test(code)) return fail();
    const codeKeccak256 = hex(keccak_256(fromHex(code.slice(2))));
    if (codeKeccak256 !== deployment.runtime.keccak256) return fail();
    return { network, deployment, blockTag, stateAt, parentHash, anchor:Object.freeze({height:block.height.toString(),hash:block.hash,timestampSeconds:block.timestamp.toString(),codeKeccak256}) };
  }
  async #recheck(live: Live, context: Context): Promise<void> {
    const block = header(await context.call('eth_getBlockByNumber',[live.blockTag,false]));
    if (block.height.toString() !== live.anchor.height || block.hash !== live.anchor.hash || block.timestamp.toString() !== live.anchor.timestampSeconds) return fail();
  }
  validateLive(networkId: string, deploymentId: string, signal?: AbortSignal): Promise<CoreResult<LiveAnchor>> {
    return this.#run(signal,async context => { const live = await this.#live(networkId,deploymentId,context); await this.#recheck(live,context); return live.anchor; });
  }
  #asset(live: Live, token: string) {
    const asset = live.network.assets.find(value => token === ZERO ? value.kind === 'native' : value.kind === 'erc20' && value.address === token);
    if (!asset || !live.deployment.supportedAssetIds.includes(asset.id)) return fail('UNSUPPORTED_PROVIDER');
    return asset;
  }
  async #escrowAt(binding: TradeBinding, wanted: EscrowExpectation, live: Live, context: Context) {
    this.#asset(live, wanted.asset);
    const layout = this.#layouts === undefined ? 'legacy-escrows-v1' : this.#layouts[live.anchor.codeKeccak256];
    if (layout === undefined) return fail('UNSUPPORTED_PROVIDER');
    const escrow = decodeEscrow(await context.call('eth_call',[{to:live.deployment.address,data:`0x${SELECTORS[layout]}${binding.tradeId}`},live.stateAt]), layout);
    if (escrow.state !== 'absent' && (escrow.seller !== wanted.seller || escrow.buyer !== wanted.buyer || escrow.asset !== wanted.asset || escrow.amountBaseUnits !== wanted.amountBaseUnits || escrow.expirySeconds !== wanted.expirySeconds)) return fail();
    return escrow;
  }
  read(input: TradeBinding, request: EvmReadRequest, expected: EscrowExpectation): Promise<CoreResult<EvmEscrowSnapshot>> {
    return this.#run(request.signal, async context => {
      let binding: TradeBinding;
      try { binding = parseTradeBinding(input); } catch { return fail('INVALID_INPUT'); }
      if (binding.chain !== 'evm' || !/^[0-9a-f]{64}$/.test(binding.tradeId)) return fail('INVALID_INPUT');
      const generation = counter(request.generation), requestSequence = counter(request.requestSequence), wanted = expectation(expected);
      const live = await this.#live(binding.networkId,binding.deploymentId,context);
      const escrow = await this.#escrowAt(binding, wanted, live, context);
      await this.#recheck(live,context);
      const observedAt = counter((this.#options.now ?? Date.now)());
      return Object.freeze({escrow,anchor:live.anchor,observation:Object.freeze({binding,generation,requestSequence,anchor:Object.freeze({height:live.anchor.height,hash:live.anchor.hash}),state:escrow.state,finality:'finalized' as const,observedAt})});
    });
  }
  async readValidated(binding: TradeBinding, request: EvmReadRequest, expected: EscrowExpectation): Promise<CoreResult<ChainObservation>> {
    const result = await this.read(binding,request,expected);
    return result.ok ? {ok:true,value:result.value.observation} : result;
  }
  /** The header at `height` on the chain that ends in the anchor H: every block from H's parent down must carry the
   * hash its child names. Any gap, mismatch or excess depth fails the read; no header is accepted by height alone. */
  async #ancestor(context: Context, live: Live, height: bigint) {
    const head = BigInt(live.anchor.height);
    if (height >= head) return fail();
    if (head - height > BigInt(MAX_ANCESTOR_WALK)) return fail('UNAVAILABLE');
    let expected = hash(live.parentHash);
    for (let number = head - 1n; ; number--) {
      const raw = await context.call('eth_getBlockByNumber',[`0x${number.toString(16)}`,false]), block = header(raw);
      if (block.height !== number || block.hash !== expected) return fail();
      if (number === height) return block;
      expected = hash(own(raw,'parentHash'));
    }
  }
  async #inclusion(context: Context, live: Live, transactionHash: string, from: string | null, to: string,
    expectedData: string, expectedValue: string, nonceExpected: string | undefined, detailed: boolean) {
    const receipt = await context.call('eth_getTransactionReceipt',[transactionHash]);
    if (receipt === null) return null;
    const receiptHash = hash(own(receipt,'transactionHash')), blockHash = hash(own(receipt,'blockHash')), height = quantity(own(receipt,'blockNumber'));
    const status = quantity(own(receipt,'status'));
    const payer = address(own(receipt,'from'));
    if (status > 1n || receiptHash !== transactionHash || (from !== null && payer !== from) || address(own(receipt,'to')) !== to) return fail();
    // A reverted execution has no logs. Its status stays available so callers never mistake it for missing evidence.
    const detail = detailed && status === 1n ? executionDetail(receipt, transactionHash, blockHash, height, to) : null;
    const transaction = await context.call('eth_getTransactionByHash',[transactionHash]);
    if (hash(own(transaction,'hash')) !== transactionHash || address(own(transaction,'from')) !== payer || address(own(transaction,'to')) !== to || hash(own(transaction,'blockHash')) !== blockHash || quantity(own(transaction,'blockNumber')) !== height) return fail();
    if (own(transaction,'input') !== expectedData || quantity(own(transaction,'value')).toString() !== expectedValue) return fail();
    const nonce = quantity(own(transaction,'nonce')).toString();
    if (nonceExpected !== undefined && nonce !== nonceExpected) return fail();
    if (detail && (quantity(own(transaction,'transactionIndex')) !== detail.index ||
        quantity(own(transaction,'chainId')).toString() !== live.network.chainIdentity ||
        quantity(own(transaction,'gas')) < detail.gasUsed || quantity(own(transaction,'gasPrice')) !== detail.gasPrice)) return fail();
    // Below the anchored height the header must be an ancestor of H. At N it must be H itself, as in the recheck.
    // Above N nothing is final yet: the header is matched by height only and can report no more than pending.
    const head = BigInt(live.anchor.height);
    const canonical = height < head ? await this.#ancestor(context,live,height)
      : header(await context.call('eth_getBlockByNumber',[`0x${height.toString(16)}`,false]));
    if (canonical.height !== height || height === head && canonical.hash !== live.anchor.hash) return fail();
    return { payer, blockHash, height, status, nonce, canonical, detail };
  }
  receipt(input: TradeBinding, expected: ExpectedEscrowTransaction, signal?: AbortSignal): Promise<CoreResult<ReceiptObservation>> {
    return this.#run(signal, async context => {
      let binding: TradeBinding;
      try { binding = parseTradeBinding(input); } catch { return fail('INVALID_INPUT'); }
      if (binding.chain !== 'evm' || !/^[0-9a-f]{64}$/.test(binding.tradeId)) return fail('INVALID_INPUT');
      const transactionHash = hash(own(expected,'hash')), from = address(own(expected,'from')), to = address(own(expected,'to'));
      const optionalNonce = optionalOwn(expected,'nonce');
      const nonceExpected = optionalNonce === undefined ? undefined : decimal(optionalNonce);
      const expectedData = calldata(own(expected,'data')), expectedValue = decimal(own(expected,'value'));
      const live = await this.#live(binding.networkId,binding.deploymentId,context);
      if (to !== live.deployment.address) return fail('WRONG_CHAIN');
      const inclusion = await this.#inclusion(context,live,transactionHash,from,to,expectedData,expectedValue,nonceExpected,false);
      await this.#recheck(live,context);
      const classifiedAgainst = Object.freeze({height:live.anchor.height,hash:live.anchor.hash});
      if (!inclusion) return Object.freeze({kind:'unknown' as const,transactionHash,anchor:null,succeeded:null,nonce:null,classifiedAgainst});
      const { blockHash, height, status, nonce, canonical } = inclusion;
      return Object.freeze({kind:canonical.hash !== blockHash ? 'reorged' as const : height <= BigInt(live.anchor.height) ? 'finalized' as const : 'pending' as const,transactionHash,anchor:Object.freeze({height:height.toString(),hash:blockHash}),succeeded:canonical.hash === blockHash ? status === 1n : null,nonce,classifiedAgainst});
    });
  }
  /** Canonical layout only (localnet app and portable recovery tool). No journal mutation. The caller checks decoded events against the same terms. */
  settlement(input: TradeBinding, expected: EscrowExpectation, request: SettlementRequest, signal?: AbortSignal): Promise<CoreResult<SettlementEvidence>> {
    return this.#run(signal, async context => {
      let binding: TradeBinding;
      try { binding = parseTradeBinding(input); } catch { return fail('INVALID_INPUT'); }
      if (binding.chain !== 'evm' || !/^[0-9a-f]{64}$/.test(binding.tradeId)) return fail('INVALID_INPUT');
      const wanted = expectation(expected), transactionHash = hash(own(request,'hash'));
      const state = own(request,'state'), to = address(own(request,'to')), data = calldata(own(request,'data'));
      const creditData = calldata(own(request,'creditData')), observed = own(request,'observed');
      const previous = own(request, 'previous');
      const priorHeight = BigInt(decimal(own(previous, 'height'))), priorHash = hash(own(previous, 'hash'));
      const priorTime = BigInt(decimal(own(previous, 'timestampSeconds')));
      const minimum = BigInt(decimal(own(observed,'height'))), minimumHash = hash(own(observed,'hash'));
      const minimumTime = BigInt(decimal(own(observed,'timestampSeconds')));
      if (state !== 'released' && state !== 'refunded') return fail('INVALID_INPUT');
      const live = await this.#live(binding.networkId,binding.deploymentId,context);
      if (to !== live.deployment.address || this.#layouts?.[live.anchor.codeKeccak256] !== 'canonical-get-trade-v1') return fail('UNSUPPORTED_PROVIDER');
      const head = BigInt(live.anchor.height), headTime = BigInt(live.anchor.timestampSeconds);
      // Both the last trade refresh and last displayed credit must remain canonical.
      const checkAnchor = async (height: bigint, digest: string, timestamp: bigint) => {
        if (head < height || headTime < timestamp) return fail();
        if (head === height) {
          if (live.anchor.hash !== digest || headTime !== timestamp) return fail();
          return;
        }
        const block = header(await context.call('eth_getBlockByNumber', [`0x${height.toString(16)}`,false]));
        if (block.height !== height || block.hash !== digest || block.timestamp !== timestamp) return fail();
      };
      await checkAnchor(minimum, minimumHash, minimumTime);
      if (priorHeight === minimum) {
        if (minimumHash !== priorHash || minimumTime !== priorTime) return fail();
      } else {
        if (priorHeight < minimum ? priorTime > minimumTime : priorTime < minimumTime) return fail();
        await checkAnchor(priorHeight, priorHash, priorTime);
      }
      const escrow = await this.#escrowAt(binding,wanted,live,context);
      if (escrow.state !== state) return fail();
      const included = await this.#inclusion(context,live,transactionHash,state === 'released' ? wanted.seller : null,to,data,'0',undefined,true);
      if (!included || included.height > BigInt(live.anchor.height)) return fail('UNAVAILABLE');
      const { payer, blockHash, height, status, canonical, detail } = included;
      // Each earlier observation already showed the terminal state. An inclusion at that
      // same height must name the very same block, even across different RPC backends.
      const predates = (number: bigint, digest: string, time: bigint) => height < number
        ? canonical.timestamp <= time
        : height === number && blockHash === digest && canonical.timestamp === time;
      if (status !== 1n || canonical.hash !== blockHash || !detail ||
          !predates(minimum, minimumHash, minimumTime) || !predates(priorHeight, priorHash, priorTime) ||
          (canonical.timestamp < BigInt(wanted.expirySeconds)) !== (state === 'released')) return fail();
      const aggregateCredit = creditWord(await context.call('eth_call', [{to,data:creditData},live.stateAt]));
      await this.#recheck(live,context);
      return Object.freeze({transactionHash, payer, blockHash, height:height.toString(), anchor:live.anchor,
        feeWei:(detail.gasUsed * detail.gasPrice).toString(), aggregateCredit, logs:detail.logs});
    });
  }
  /** Read-only credit left by failed payouts, for canonical deployments. Needs no transaction hash. The binding selects
   * the network and deployment; the trade's own state and parties are not read, so callers take `recipient` and `token`
   * from validated terms. A failure means the credit is unknown, not zero. */
  credit(input: TradeBinding, recipient: string, token: string, signal?: AbortSignal): Promise<CoreResult<RecipientCredit>> {
    return this.#run(signal, async context => {
      let binding: TradeBinding;
      try { binding = parseTradeBinding(input); } catch { return fail('INVALID_INPUT'); }
      if (binding.chain !== 'evm' || !/^[0-9a-f]{64}$/.test(binding.tradeId)) return fail('INVALID_INPUT');
      const holder = inputAddress(recipient), asset = inputAddress(token, true);
      const live = await this.#live(binding.networkId,binding.deploymentId,context);
      if (this.#layouts?.[live.anchor.codeKeccak256] !== 'canonical-get-trade-v1') return fail('UNSUPPORTED_PROVIDER');
      const assetId = this.#asset(live, asset).id;
      const data = `0x${CREDIT_SELECTOR}${[holder, asset].map(value => value.slice(2).padStart(64, '0')).join('')}`;
      const aggregateCredit = creditWord(await context.call('eth_call', [{to:live.deployment.address,data},live.stateAt]));
      await this.#recheck(live,context);
      return Object.freeze({recipient:holder, token:asset, assetId, aggregateCredit, anchor:live.anchor});
    });
  }
  /** One finalized direct `withdraw(recipient, token)` call, proven by its own receipt and event. No credit or balance is
   * read: neither can prove a withdrawal. The amount is the whole bucket and is never attributed to a trade. */
  withdrawal(request: WithdrawalRequest, signal?: AbortSignal): Promise<CoreResult<WithdrawalEvidence>> {
    return this.#run(signal, async context => {
      let networkId: unknown, deploymentId: unknown, transactionHash: string, recipient: string, token: string;
      try {
        networkId = own(request,'networkId'); deploymentId = own(request,'deploymentId'); transactionHash = hash(own(request,'hash'));
        recipient = address(own(request,'recipient')); token = address(own(request,'token'), true);
      } catch { return fail('INVALID_INPUT'); }
      if (typeof networkId !== 'string' || typeof deploymentId !== 'string') return fail('INVALID_INPUT');
      const live = await this.#live(networkId,deploymentId,context);
      if (this.#layouts?.[live.anchor.codeKeccak256] !== 'canonical-get-trade-v1') return fail('UNSUPPORTED_PROVIDER');
      this.#asset(live, token);
      const data = `0x${WITHDRAW_SELECTOR}${addressWord(recipient)}${addressWord(token)}`;
      const included = await this.#inclusion(context,live,transactionHash,null,live.deployment.address,data,'0',undefined,true);
      if (!included || included.height > BigInt(live.anchor.height)) return fail('UNAVAILABLE');
      const { payer, blockHash, height, status, canonical, detail } = included;
      if (canonical.hash !== blockHash) return fail();
      await this.#recheck(live,context);
      if (status !== 1n) return fail('CONFLICT');
      const [log, ...extra] = detail?.logs ?? [];
      if (!log || extra.length || log.topics.length !== 3 || log.topics[0] !== WITHDRAWN_TOPIC ||
          log.topics[1] !== `0x${addressWord(recipient)}` || log.topics[2] !== `0x${addressWord(payer)}` ||
          log.data.slice(2,66) !== addressWord(token)) return fail();
      const amount = BigInt(`0x${log.data.slice(66)}`);
      if (!amount) return fail();
      return Object.freeze({scope:'recipient-asset-bucket' as const, transactionHash, caller:payer, recipient, token, amount:amount.toString(),
        feeWei:(detail!.gasUsed * detail!.gasPrice).toString(), blockHash, height:height.toString(), anchor:live.anchor});
    });
  }
  dispose(): void { if (this.#disposed) return; this.#disposed = true; for (const controller of this.#jobs) controller.abort(); }
}
