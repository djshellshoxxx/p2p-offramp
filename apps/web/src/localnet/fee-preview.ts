import type { EvmPreparedRequest } from '../../../../packages/domain/localnet.ts';
import type { Eip1193Request } from '../../../../packages/wallet/localnet.ts';
import { fail } from './validation.ts';

interface Options {
  readonly request: Eip1193Request; readonly prepared: EvmPreparedRequest;
  readonly signal: AbortSignal; readonly assertCurrent: () => void;
}
export interface FeePreview {
  readonly gas: string; readonly gasPriceWei: string; readonly feeWei: string;
  readonly totalWei: string; readonly balanceWei: string | null;
}

const NativeBigInt = BigInt;
const NativePromise = Promise;
const NativeAbortSignal = AbortSignal;
const bigIntToString = NativeBigInt.prototype.toString;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectPrototype = Object.prototype;
const arrayIsArray = Array.isArray;
const reflectApply = Reflect.apply;
const stringCharCodeAt = String.prototype.charCodeAt;
const symbolIterator = Symbol.iterator;
const perfTarget = typeof performance === 'object' && performance !== null ? performance : undefined;
const perfNow = perfTarget && typeof perfTarget.now === 'function' ? perfTarget.now : undefined;
const abortSignalAny = typeof NativeAbortSignal.any === 'function' ? NativeAbortSignal.any : undefined;
const abortSignalAbortedGet = objectGetOwnPropertyDescriptor(NativeAbortSignal.prototype, 'aborted')!.get!;
const eventTargetAdd = EventTarget.prototype.addEventListener;
const eventTargetRemove = EventTarget.prototype.removeEventListener;

const ONCE_OPTION: AddEventListenerOptions = (() => {
  const opts = objectCreate(null) as { once: boolean };
  opts.once = true;
  return objectFreeze(opts) as AddEventListenerOptions;
})();

const TIMEOUT_MS = 3_000;
const UINT256_LIMIT = 1n << 256n;
const UINT64_LIMIT = 1n << 64n;
const MAX_DATA_HEX_LEN = 2 + 131_072 * 2;
const MISSING = {};

function defineDataElement(target: unknown[], index: number, value: unknown): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(target, index, desc);
}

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

function hasHexPrefix(value: string): boolean {
  return value.length >= 2 &&
    (reflectApply(stringCharCodeAt, value, [0]) as number) === 48 &&
    (reflectApply(stringCharCodeAt, value, [1]) as number) === 120;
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

function isCanonicalLowerHexData(input: unknown): input is string {
  if (typeof input !== 'string' || input.length < 2 || input.length > MAX_DATA_HEX_LEN ||
      (input.length & 1) !== 0 || !hasHexPrefix(input)) return false;
  for (let i = 2; i < input.length; i++) {
    if (!isLowerHexChar(reflectApply(stringCharCodeAt, input, [i]) as number)) return false;
  }
  return true;
}

function parseCanonicalUint(input: unknown, limit: bigint = UINT256_LIMIT): bigint | null {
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
  return parsed < limit ? parsed : null;
}

function quantity(input: unknown): bigint | null {
  if (typeof input !== 'string' || input.length < 3 || input.length > 66 || !hasHexPrefix(input)) return null;
  const c2 = reflectApply(stringCharCodeAt, input, [2]) as number;
  if (input.length === 3) {
    if (!isLowerHexChar(c2)) return null;
    return NativeBigInt(input);
  }
  // Multi-digit canonical hex must not have a leading zero.
  if (c2 === 48 || !isLowerHexChar(c2)) return null;
  for (let i = 3; i < input.length; i++) {
    if (!isLowerHexChar(reflectApply(stringCharCodeAt, input, [i]) as number)) return null;
  }
  return NativeBigInt(input);
}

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

function nowMs(): number {
  return perfNow && perfTarget ? (reflectApply(perfNow, perfTarget, []) as number) : Date.now();
}

function singleReadString(target: unknown, key: string): string | null {
  if (typeof target !== 'object' || target === null) return null;
  try {
    const val: unknown = (target as Record<string, unknown>)[key];
    return typeof val === 'string' ? val : null;
  } catch {
    return null;
  }
}

/** Keep the full account balance private. A token allowance or transfer never counts as native value. */
export function transactionFeeFields(request: EvmPreparedRequest, quote: FeePreview | null) {
  const reqNonce = singleReadString(request, 'nonce') ?? 'Unknown';
  const reqValue = singleReadString(request, 'value') ?? 'Unknown';
  const hasQuote = typeof quote === 'object' && quote !== null;
  const qGas = hasQuote ? singleReadString(quote, 'gas') : null;
  const qGasPrice = hasQuote ? singleReadString(quote, 'gasPriceWei') : null;
  const qFee = hasQuote ? singleReadString(quote, 'feeWei') : null;
  const qTotal = hasQuote ? singleReadString(quote, 'totalWei') : null;
  const qBalance = hasQuote ? singleReadString(quote, 'balanceWei') : null;

  const fields: { label: string; value: string }[] = [];
  defineDataElement(fields, 0, { label: 'Transaction nonce', value: reqNonce });
  defineDataElement(fields, 1, { label: 'Native value (wei)', value: reqValue });
  defineDataElement(fields, 2, { label: 'Estimated gas units', value: qGas ?? 'Unknown' });
  defineDataElement(fields, 3, { label: 'Gas price (wei per gas)', value: qGasPrice ?? 'Unknown' });
  defineDataElement(fields, 4, { label: 'Estimated network fee (wei)', value: qFee ?? 'Unknown' });
  defineDataElement(fields, 5, { label: 'Estimated native debit (wei)', value: qTotal ?? 'Unknown' });
  defineDataElement(fields, 6, {
    label: 'Network fee',
    value: (hasQuote ? 'This is an estimate.' : 'Estimate unavailable.') +
      ' Check the final fee and total in your wallet before signing. A reverted transaction can still cost gas.',
  });
  if (hasQuote && qBalance !== null) {
    const balance = parseCanonicalUint(qBalance);
    const total = parseCanonicalUint(qTotal);
    const principal = parseCanonicalUint(reqValue);
    if (balance !== null && total !== null && principal !== null && balance < total) {
      defineDataElement(fields, 7, {
        label: 'Balance warning',
        value: balance < principal
          ? 'The native balance is below the transaction value, even before gas.'
          : 'The native balance after the transaction value may not cover the estimated gas fee.',
      });
    }
  }
  return fields;
}

/** Display only. The wallet chooses the actual fees. An unavailable quote must not strand a release or refund. */
export async function readFeePreview(options: Options): Promise<FeePreview | null> {
  if (typeof options !== 'object' || options === null) fail('INVALID_INPUT');
  const request = options.request;
  const prepared = options.prepared;
  const signal = options.signal;
  const assertCurrent = options.assertCurrent;
  if (typeof request !== 'function' || typeof assertCurrent !== 'function' ||
      typeof prepared !== 'object' || prepared === null) {
    fail('INVALID_INPUT');
  }
  if (!isNativeAbortSignal(signal)) fail('CANCELLED');
  const guard = () => { assertCurrent(); if (isSignalAborted(signal)) fail('CANCELLED'); };
  guard();
  if (!isPlainRecord(prepared)) fail('INVALID_INPUT');
  const chainId = ownData(prepared, 'chainId');
  if (chainId !== '31337') fail('WRONG_CHAIN');
  // Snapshot every canonical preparation field once before yielding. Only a new RPC params array goes to the provider.
  const seller = ownData(prepared, 'from');
  const to = ownData(prepared, 'to');
  const data = ownData(prepared, 'data');
  const rawValue = ownData(prepared, 'value');
  const rawNonce = ownData(prepared, 'nonce');
  if (!isNonZeroLowerAddress(seller) || !isNonZeroLowerAddress(to) || !isCanonicalLowerHexData(data)) {
    fail('INVALID_INPUT');
  }
  const value = parseCanonicalUint(rawValue, UINT256_LIMIT);
  const nonce = parseCanonicalUint(rawNonce, UINT64_LIMIT);
  if (value === null || nonce === null) fail('INVALID_INPUT');
  const txParam = {
    from: seller,
    to,
    data,
    value: `0x${reflectApply(bigIntToString, value, [16]) as string}`,
    nonce: `0x${reflectApply(bigIntToString, nonce, [16]) as string}`,
    chainId: '0x7a69',
  };
  const txParams: readonly unknown[] = [txParam];
  const deadline = nowMs() + TIMEOUT_MS;
  let stopped = false;
  let activeStop: (() => void) | null = null;
  const stop = () => {
    stopped = true;
    const notify = activeStop;
    activeStop = null;
    if (notify) notify();
  };
  let listenerAdded = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Keep dynamic setTimeout/clearTimeout so node:test mock timers intercept the 3s budget cleanly.
    timer = setTimeout(stop, TIMEOUT_MS);
    reflectApply(eventTargetAdd, signal, ['abort', stop, ONCE_OPTION]);
    listenerAdded = true;
    const elapsed = () => stopped || nowMs() >= deadline;
    const raceWithStop = (pending: unknown): Promise<unknown> => new NativePromise<unknown>(resolve => {
      let done = false;
      const settle = (val: unknown) => {
        if (done) return;
        done = true;
        if (activeStop === onInterrupt) activeStop = null;
        resolve(val);
      };
      const onInterrupt = () => settle(null);
      if (stopped) {
        done = true;
        resolve(null);
      } else {
        activeStop = onInterrupt;
      }
      void (async () => {
        try { settle(await pending); }
        catch { settle(null); }
      })();
    });
    const read = async (method: string, params: readonly unknown[] = []) => {
      guard();
      if (elapsed()) return null;
      let raw: unknown;
      try {
        const pending = request({ method, params });
        raw = await raceWithStop(pending);
      } catch {
        raw = null;
      }
      guard();
      return elapsed() ? null : quantity(raw);
    };
    const localChain = async () => {
      const chain = await read('eth_chainId');
      if (chain !== null && chain !== 31337n) fail('WRONG_CHAIN');
      return chain !== null;
    };
    if (!await localChain()) return null;
    const gas = await read('eth_estimateGas', txParams);
    const price = gas ? await read('eth_gasPrice') : null;
    const balance = price === null ? null : await read('eth_getBalance', [seller, 'latest']);
    if (!await localChain() || !gas || price === null || elapsed()) return null;
    const fee = gas * price, total = value + fee;
    if (fee >= UINT256_LIMIT || total >= UINT256_LIMIT) return null;
    return objectFreeze({
      gas: reflectApply(bigIntToString, gas, [10]) as string,
      gasPriceWei: reflectApply(bigIntToString, price, [10]) as string,
      feeWei: reflectApply(bigIntToString, fee, [10]) as string,
      totalWei: reflectApply(bigIntToString, total, [10]) as string,
      balanceWei: balance !== null ? (reflectApply(bigIntToString, balance, [10]) as string) : null,
    });
  } finally {
    if (timer !== undefined) { try { clearTimeout(timer); } catch { /* Best-effort timer cleanup. */ } }
    if (listenerAdded) { try { reflectApply(eventTargetRemove, signal, ['abort', stop]); } catch { /* Best-effort listener cleanup. */ } }
    guard();
  }
}
