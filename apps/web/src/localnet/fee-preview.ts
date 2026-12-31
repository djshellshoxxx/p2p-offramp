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
const promiseRace = NativePromise.race;
const bigIntToString = NativeBigInt.prototype.toString;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const reflectApply = Reflect.apply;
const stringCharCodeAt = String.prototype.charCodeAt;
const perfTarget = typeof performance === 'object' && performance !== null ? performance : undefined;
const perfNow = perfTarget && typeof perfTarget.now === 'function' ? perfTarget.now : undefined;
const abortSignalAbortedGet = objectGetOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
const eventTargetAdd = EventTarget.prototype.addEventListener;
const eventTargetRemove = EventTarget.prototype.removeEventListener;

const ONCE_OPTION: AddEventListenerOptions = (() => {
  const opts = objectCreate(null) as { once: boolean };
  opts.once = true;
  return objectFreeze(opts) as AddEventListenerOptions;
})();

const TIMEOUT_MS = 3_000, UINT256_LIMIT = 1n << 256n;

function defineDataElement(target: unknown[], index: number, value: unknown): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(target, index, desc);
}

function isLowerHexChar(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 97 && c <= 102);
}

function isCanonicalUintDecimal(input: unknown): input is string {
  if (typeof input !== 'string' || input.length < 1 || input.length > 78) return false;
  const first = reflectApply(stringCharCodeAt, input, [0]) as number;
  if (input.length === 1) return first >= 48 && first <= 57;
  if (first < 49 || first > 57) return false;
  for (let i = 1; i < input.length; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (c < 48 || c > 57) return false;
  }
  return true;
}

function quantity(input: unknown): bigint | null {
  if (typeof input !== 'string' || input.length < 3 || input.length > 66) return null;
  if ((reflectApply(stringCharCodeAt, input, [0]) as number) !== 48 ||
      (reflectApply(stringCharCodeAt, input, [1]) as number) !== 120) return null; // '0x'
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

/** Keep the full account balance private. A token allowance or transfer never counts as native value. */
export function transactionFeeFields(request: EvmPreparedRequest, quote: FeePreview | null) {
  const fields: { label: string; value: string }[] = [];
  defineDataElement(fields, 0, { label: 'Transaction nonce', value: request.nonce });
  defineDataElement(fields, 1, { label: 'Native value (wei)', value: request.value });
  defineDataElement(fields, 2, { label: 'Estimated gas units', value: quote?.gas ?? 'Unknown' });
  defineDataElement(fields, 3, { label: 'Gas price (wei per gas)', value: quote?.gasPriceWei ?? 'Unknown' });
  defineDataElement(fields, 4, { label: 'Estimated network fee (wei)', value: quote?.feeWei ?? 'Unknown' });
  defineDataElement(fields, 5, { label: 'Estimated native debit (wei)', value: quote?.totalWei ?? 'Unknown' });
  defineDataElement(fields, 6, {
    label: 'Network fee',
    value: (quote ? 'This is an estimate.' : 'Estimate unavailable.') +
      ' Check the final fee and total in your wallet before signing. A reverted transaction can still cost gas.',
  });
  if (quote && quote.balanceWei !== null &&
      isCanonicalUintDecimal(quote.balanceWei) && isCanonicalUintDecimal(quote.totalWei) && isCanonicalUintDecimal(request.value)) {
    const balance = NativeBigInt(quote.balanceWei);
    const total = NativeBigInt(quote.totalWei);
    if (balance < total) {
      defineDataElement(fields, 7, {
        label: 'Balance warning',
        value: balance < NativeBigInt(request.value)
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
  const { request, prepared, signal, assertCurrent } = options;
  if (typeof request !== 'function' || typeof assertCurrent !== 'function' ||
      typeof prepared !== 'object' || prepared === null || typeof signal !== 'object' || signal === null) {
    fail('INVALID_INPUT');
  }
  const guard = () => { assertCurrent(); if (isSignalAborted(signal)) fail('CANCELLED'); };
  guard();
  const chainId = prepared.chainId;
  if (chainId !== '31337') fail('WRONG_CHAIN');
  // Snapshot the canonical preparation before yielding. Only a new RPC params array goes to the provider.
  const seller = prepared.from;
  const to = prepared.to;
  const data = prepared.data;
  if (!isCanonicalUintDecimal(prepared.value) || !isCanonicalUintDecimal(prepared.nonce)) fail('INVALID_INPUT');
  const value = NativeBigInt(prepared.value);
  const nonce = NativeBigInt(prepared.nonce);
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
  let stopped = false, stop!: () => void;
  const interruption = new NativePromise<null>(resolve => { stop = () => { stopped = true; resolve(null); }; });
  let listenerAdded = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Keep dynamic setTimeout/clearTimeout so node:test mock timers intercept the 3s budget cleanly.
    timer = setTimeout(stop, TIMEOUT_MS);
    reflectApply(eventTargetAdd, signal, ['abort', stop, ONCE_OPTION]);
    listenerAdded = true;
    const elapsed = () => stopped || nowMs() >= deadline;
    const read = async (method: string, params: readonly unknown[] = []) => {
      guard();
      if (elapsed()) return null;
      let raw: unknown;
      try { raw = await (reflectApply(promiseRace, NativePromise, [[request({ method, params }), interruption]]) as Promise<unknown>); }
      catch { raw = null; }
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
