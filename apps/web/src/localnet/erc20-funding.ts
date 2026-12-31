/** Read-only ERC-20 funding guidance. Each state query is bound to a checked canonical block hash. */
import { selectorOf, type Eip1193Request } from '../../../../packages/wallet/localnet.ts';
import type { LiveAnchor } from '../../../../packages/chain-evm/localnet.ts';
import { fail } from './validation.ts';

export interface Erc20FundingState {
  readonly allowanceBaseUnits: string; readonly balanceBaseUnits: string;
  /** Mutable latest state can veto finalized state; it cannot independently authorize a subsequent action. */
  readonly settled: boolean;
}
interface Options {
  readonly request: Eip1193Request; readonly anchor: LiveAnchor; readonly genesisHash: string;
  readonly token: string; readonly seller: string; readonly spender: string;
  readonly signal: AbortSignal; readonly assertCurrent: () => void;
}

const NativeBigInt = BigInt;
const NativePromise = Promise;
const NativeAbortSignal = AbortSignal;
const bigIntToString = NativeBigInt.prototype.toString;
const objectCreate = Object.create;
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectPrototype = Object.prototype;
const arrayIsArray = Array.isArray;
const reflectApply = Reflect.apply;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringSlice = String.prototype.slice;
const symbolIterator = Symbol.iterator;
const abortSignalAny = typeof NativeAbortSignal.any === 'function' ? NativeAbortSignal.any : undefined;
const abortSignalAbortedGet = objectGetOwnPropertyDescriptor(NativeAbortSignal.prototype, 'aborted')!.get!;
const eventTargetAdd = EventTarget.prototype.addEventListener;
const eventTargetRemove = EventTarget.prototype.removeEventListener;

const ALLOWANCE_SELECTOR = selectorOf('allowance(address,address)');
const BALANCE_OF_SELECTOR = selectorOf('balanceOf(address)');
const ZERO_ADDRESS_PADDING = '000000000000000000000000';
const MAX_CODE_HEX_LEN = 2 + 24_576 * 2;
const UINT256_LIMIT = 1n << 256n;
const MISSING = {};

const ONCE_OPTION: AddEventListenerOptions = (() => {
  const opts = objectCreate(null) as { once: boolean };
  opts.once = true;
  return objectFreeze(opts) as AddEventListenerOptions;
})();

function isPlainRecord(input: unknown): input is Record<string, unknown> {
  if (typeof input !== 'object' || input === null || arrayIsArray(input)) return false;
  try {
    const proto: unknown = objectGetPrototypeOf(input);
    return proto === objectPrototype || proto === null;
  } catch {
    return false;
  }
}

function ownData(input: object, key: string): unknown {
  try {
    const desc = objectGetOwnPropertyDescriptor(input, key);
    if (!desc || !objectHasOwn(desc, 'value')) return MISSING;
    return desc.value;
  } catch {
    return MISSING;
  }
}

function isLowerHexChar(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 97 && c <= 102);
}

function isAnyHexChar(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 97 && c <= 102) || (c >= 65 && c <= 70);
}

function hasHexPrefix(value: string): boolean {
  return value.length >= 2 &&
    (reflectApply(stringCharCodeAt, value, [0]) as number) === 48 &&
    (reflectApply(stringCharCodeAt, value, [1]) as number) === 120;
}

function parseCanonicalUint256(input: unknown): bigint | null {
  if (typeof input !== 'string' || input.length < 1 || input.length > 78) return null;
  const first = reflectApply(stringCharCodeAt, input, [0]) as number;
  if (input.length === 1) {
    if (first < 48 || first > 57) return null;
  } else {
    if (first < 49 || first > 57) return null;
    for (let i = 1; i < input.length; i++) {
      const c = reflectApply(stringCharCodeAt, input, [i]) as number;
      if (c < 48 || c > 57) return null;
    }
  }
  const parsed = NativeBigInt(input);
  return parsed < UINT256_LIMIT ? parsed : null;
}

function isNonZeroLowerAddress(input: unknown): input is string {
  if (typeof input !== 'string' || input.length !== 42 || !hasHexPrefix(input)) return false;
  let allZero = true;
  for (let i = 2; i < 42; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (!isLowerHexChar(c)) return false;
    if (c !== 48) allZero = false;
  }
  return !allZero;
}

function isLowerHexHash64(input: unknown): input is string {
  if (typeof input !== 'string' || input.length !== 66 || !hasHexPrefix(input)) return false;
  for (let i = 2; i < 66; i++) {
    if (!isLowerHexChar(reflectApply(stringCharCodeAt, input, [i]) as number)) return false;
  }
  return true;
}

function isNonEmptyLowerBytecode(input: unknown): input is string {
  if (typeof input !== 'string' || input.length < 4 || input.length > MAX_CODE_HEX_LEN ||
      (input.length & 1) !== 0 || !hasHexPrefix(input)) return false;
  for (let i = 2; i < input.length; i++) {
    if (!isLowerHexChar(reflectApply(stringCharCodeAt, input, [i]) as number)) return false;
  }
  return true;
}

function word(value: unknown): string {
  if (typeof value !== 'string' || value.length !== 66 || !hasHexPrefix(value)) return fail('INTEGRITY_FAILURE');
  for (let i = 2; i < 66; i++) {
    if (!isAnyHexChar(reflectApply(stringCharCodeAt, value, [i]) as number)) return fail('INTEGRITY_FAILURE');
  }
  return reflectApply(bigIntToString, NativeBigInt(value), [10]) as string;
}

function own(input: unknown, key: string): unknown {
  if (!isPlainRecord(input)) return fail('INTEGRITY_FAILURE');
  const val = ownData(input, key);
  return val === MISSING ? fail('INTEGRITY_FAILURE') : val;
}

function quantity(input: unknown): string {
  if (typeof input !== 'string' || input.length < 3 || input.length > 66 || !hasHexPrefix(input)) return fail('INTEGRITY_FAILURE');
  const c2 = reflectApply(stringCharCodeAt, input, [2]) as number;
  if (input.length === 3) {
    if (!isLowerHexChar(c2)) return fail('INTEGRITY_FAILURE');
    return reflectApply(bigIntToString, NativeBigInt(input), [10]) as string;
  }
  if (c2 === 48 || !isLowerHexChar(c2)) return fail('INTEGRITY_FAILURE');
  for (let i = 3; i < input.length; i++) {
    if (!isLowerHexChar(reflectApply(stringCharCodeAt, input, [i]) as number)) return fail('INTEGRITY_FAILURE');
  }
  return reflectApply(bigIntToString, NativeBigInt(input), [10]) as string;
}

function header(raw: unknown) {
  const hash = own(raw, 'hash');
  if (!isLowerHexHash64(hash)) return fail('INTEGRITY_FAILURE');
  return { height: quantity(own(raw, 'number')), hash, timestampSeconds: quantity(own(raw, 'timestamp')) };
}

function addressHexWord(address: string): string {
  return ZERO_ADDRESS_PADDING + (reflectApply(stringSlice, address, [2]) as string);
}

function tag(height: string): string {
  return `0x${reflectApply(bigIntToString, NativeBigInt(height), [16]) as string}`;
}

const at = (hash: string) => ({ blockHash: hash, requireCanonical: true });
const same = (left: { readonly height: string; readonly hash: string; readonly timestampSeconds: string },
  right: { readonly height: string; readonly hash: string; readonly timestampSeconds: string }): boolean =>
  left.height === right.height && left.hash === right.hash && left.timestampSeconds === right.timestampSeconds;

function isNativeAbortSignal(candidate: unknown): candidate is AbortSignal {
  if (typeof candidate !== 'object' || candidate === null) return false;
  if (abortSignalAny === undefined) {
    try { reflectApply(abortSignalAbortedGet, candidate, []); return true; }
    catch { return false; }
  }
  try {
    let yielded = false;
    const iter = objectCreate(null) as { next: () => { done: boolean; value: unknown } };
    iter.next = () => {
      const res = objectCreate(null) as { done: boolean; value: unknown };
      if (yielded) { res.done = true; res.value = undefined; return res; }
      yielded = true;
      res.done = false;
      res.value = candidate;
      return res;
    };
    const iterable = objectCreate(null) as Record<symbol, () => unknown>;
    iterable[symbolIterator] = () => iter;
    reflectApply(abortSignalAny, NativeAbortSignal, [iterable]);
    return true;
  } catch {
    return false;
  }
}

function isSignalAborted(signal: AbortSignal): boolean {
  try {
    return reflectApply(abortSignalAbortedGet, signal, []) as boolean;
  } catch {
    return true;
  }
}

function readFundingStateFields(state: unknown): { readonly allowance: bigint; readonly balance: bigint } | null {
  try {
    if (!isPlainRecord(state)) return null;
    if (ownData(state, 'settled') !== true) return null;
    const rawBalance = ownData(state, 'balanceBaseUnits');
    const rawAllowance = ownData(state, 'allowanceBaseUnits');
    const balance = parseCanonicalUint256(rawBalance);
    const allowance = parseCanonicalUint256(rawAllowance);
    if (balance === null || allowance === null) return null;
    return { allowance, balance };
  } catch {
    return null;
  }
}

/** Only the approved principal or zero can be proposed. Existing non-exact allowance is reset before replacement. */
export function nextErc20Approval(amountBaseUnits: string, state: Erc20FundingState): string | null {
  const amount = parseCanonicalUint256(amountBaseUnits);
  if (amount === null) return null;
  const fields = readFundingStateFields(state);
  if (fields === null) return null;
  if (fields.balance < amount || fields.allowance === amount) return null;
  return fields.allowance === 0n ? amountBaseUnits : '0';
}

export function erc20FundingReady(amountBaseUnits: string, state: Erc20FundingState): boolean {
  const amount = parseCanonicalUint256(amountBaseUnits);
  if (amount === null) return false;
  const fields = readFundingStateFields(state);
  if (fields === null) return false;
  return fields.allowance === amount && fields.balance >= amount;
}

/** The caller first validates the registry's chain/genesis/escrow runtime with EvmChainReader.validateLive. */
export async function readErc20FundingState(options: Options): Promise<Erc20FundingState> {
  if (typeof options !== 'object' || options === null) fail('INVALID_INPUT');
  const request = options.request;
  const signal = options.signal;
  const assertCurrent = options.assertCurrent;
  const token = options.token;
  const seller = options.seller;
  const spender = options.spender;
  const genesisHash = options.genesisHash;
  const rawAnchor = options.anchor;
  if (typeof request !== 'function' || typeof assertCurrent !== 'function' ||
      !isNonZeroLowerAddress(token) || !isNonZeroLowerAddress(seller) || !isNonZeroLowerAddress(spender) ||
      !isLowerHexHash64(genesisHash)) {
    fail('INVALID_INPUT');
  }
  if (!isNativeAbortSignal(signal)) fail('CANCELLED');
  if (!isPlainRecord(rawAnchor)) fail('INVALID_INPUT');
  const anchorHeight = ownData(rawAnchor, 'height');
  const anchorHash = ownData(rawAnchor, 'hash');
  const anchorTimestampSeconds = ownData(rawAnchor, 'timestampSeconds');
  if (parseCanonicalUint256(anchorHeight) === null || !isLowerHexHash64(anchorHash) || parseCanonicalUint256(anchorTimestampSeconds) === null) {
    fail('INVALID_INPUT');
  }
  const anchor = { height: anchorHeight as string, hash: anchorHash, timestampSeconds: anchorTimestampSeconds as string };
  const allowanceData = `0x${ALLOWANCE_SELECTOR}${addressHexWord(seller)}${addressHexWord(spender)}`;
  const balanceData = `0x${BALANCE_OF_SELECTOR}${addressHexWord(seller)}`;
  let active = true;
  let activeStop: ((err: unknown) => void) | null = null;
  const guard = (): void => { if (!active || isSignalAborted(signal)) fail('CANCELLED'); assertCurrent(); };
  const stop = () => {
    active = false;
    let err: unknown;
    try { fail(isSignalAborted(signal) ? 'CANCELLED' : 'TIMEOUT'); } catch (e) { err = e; }
    const notify = activeStop;
    activeStop = null;
    if (notify) notify(err);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let listenerAdded = false;
  try {
    guard();
    timer = setTimeout(stop, 10_000);
    reflectApply(eventTargetAdd, signal, ['abort', stop, ONCE_OPTION]);
    listenerAdded = true;
    const call = async (method: string, params: readonly unknown[]) => {
      guard();
      const result = await request({ method, params });
      guard();
      return result;
    };
    const read = async (): Promise<Erc20FundingState> => {
      guard();
      const latest = header(await call('eth_getBlockByNumber', ['latest', false]));
      if (NativeBigInt(latest.height) < NativeBigInt(anchor.height) || NativeBigInt(latest.timestampSeconds) < NativeBigInt(anchor.timestampSeconds) ||
          (latest.height === anchor.height && !same(latest, anchor))) fail('INTEGRITY_FAILURE');
      const state = async (blockHash: string) => {
        const code = await call('eth_getCode', [token, at(blockHash)]);
        if (!isNonEmptyLowerBytecode(code)) fail('INTEGRITY_FAILURE');
        const allowanceBaseUnits = word(await call('eth_call', [{ to: token, data: allowanceData }, at(blockHash)]));
        const balanceBaseUnits = word(await call('eth_call', [{ to: token, data: balanceData }, at(blockHash)]));
        return { allowanceBaseUnits, balanceBaseUnits, code };
      };
      const finalized = await state(anchor.hash), current = latest.hash === anchor.hash ? finalized : await state(latest.hash);
      if (!same(anchor, header(await call('eth_getBlockByNumber', [tag(anchor.height), false]))) ||
          !same(latest, header(await call('eth_getBlockByNumber', [tag(latest.height), false])))) fail('INTEGRITY_FAILURE');
      if (quantity(await call('eth_chainId', [])) !== '31337') fail('WRONG_CHAIN');
      const genesis = header(await call('eth_getBlockByNumber', ['0x0', false]));
      if (genesis.height !== '0' || genesis.hash !== genesisHash) fail('WRONG_CHAIN');
      guard();
      return objectFreeze({
        allowanceBaseUnits: finalized.allowanceBaseUnits,
        balanceBaseUnits: (NativeBigInt(finalized.balanceBaseUnits) < NativeBigInt(current.balanceBaseUnits) ? finalized : current).balanceBaseUnits,
        settled: finalized.allowanceBaseUnits === current.allowanceBaseUnits && finalized.code === current.code,
      });
    };
    return await new NativePromise<Erc20FundingState>((resolve, reject) => {
      let settled = false;
      const onOk = (value: Erc20FundingState) => { if (!settled) { settled = true; activeStop = null; resolve(value); } };
      const onErr = (err: unknown) => { if (!settled) { settled = true; activeStop = null; reject(err); } };
      activeStop = onErr;
      if (!active) { stop(); return; }
      void (async () => {
        try { onOk(await read()); }
        catch (err) { onErr(err); }
      })();
    });
  } finally {
    active = false;
    activeStop = null;
    if (timer !== undefined) { try { clearTimeout(timer); } catch { /* Best-effort timer cleanup. */ } }
    if (listenerAdded) { try { reflectApply(eventTargetRemove, signal, ['abort', stop]); } catch { /* Best-effort listener cleanup. */ } }
  }
}
