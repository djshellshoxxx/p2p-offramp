/** Fresh local G16 preview construction. No signing, messaging, persistence or economic action. */
import { MAX_DRAFT_INSTRUCTIONS_BYTES, ValidationError, type TradeDraftDefaultsV1, type TradeDraftInputV1 } from '../../schemas/index.ts';
import { MAX_PRIVATE_AGREEMENT_BYTES, MAX_ESCROW_SECONDS, MIN_ESCROW_SECONDS } from './trade-terms.ts';
import { MAX_TERMS_REVIEW_BYTES, TERMS_REVIEW_FORMAT, type RegistryLookup, type ReviewedEvmTerms,
  type Sha256, type TermsReviewRejection } from './terms-review.ts';

export interface TradeDraftBuildOptions {
  readonly nowSeconds: () => bigint;
  readonly isCurrent: () => boolean;
  readonly signal?: AbortSignal;
  readonly randomBytes?: (length: number) => Uint8Array;
  readonly sha256?: Sha256;
}
export type TradeDraftBuildResult = { readonly ok: true; readonly bytes: Uint8Array } |
  { readonly ok: false; readonly code: TermsReviewRejection };

const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetOwnPropertySymbols = Object.getOwnPropertySymbols;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectPrototype = Object.prototype;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const arrayIsArray = Array.isArray;
const nativeArrayPrototype = Array.prototype;
const NativeArray = Array;
const NativeSet = Set;
const setHas = Set.prototype.has;
const setAdd = Set.prototype.add;
const setDelete = Set.prototype.delete;
const setForEach = Set.prototype.forEach;
const NativeWeakMap = WeakMap;
const weakMapSet = WeakMap.prototype.set;
const weakMapGet = WeakMap.prototype.get;
const NativeUint8Array = Uint8Array;
const nativeUint8ArrayProto = Uint8Array.prototype;
const nativeTypedArrayProto = objectGetPrototypeOf(nativeUint8ArrayProto);
const typedArrayToStringTagGet = objectGetOwnPropertyDescriptor(nativeTypedArrayProto, Symbol.toStringTag)!.get!;
const typedArrayBufferGet = objectGetOwnPropertyDescriptor(nativeTypedArrayProto, 'buffer')!.get!;
const typedArrayByteOffsetGet = objectGetOwnPropertyDescriptor(nativeTypedArrayProto, 'byteOffset')!.get!;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(nativeTypedArrayProto, 'byteLength')!.get!;
const typedArrayAt = nativeTypedArrayProto.at as (this: Uint8Array, index: number) => number | undefined;
const typedArraySet = nativeTypedArrayProto.set as (this: Uint8Array, src: ArrayLike<number>, offset?: number) => void;
const typedArrayFill = nativeTypedArrayProto.fill as (this: Uint8Array, value: number) => Uint8Array;
const nativeArrayBufferPrototype = ArrayBuffer.prototype;
const arrayBufferByteLengthGet = objectGetOwnPropertyDescriptor(nativeArrayBufferPrototype, 'byteLength')!.get!;
const arrayBufferDetachedGet = objectGetOwnPropertyDescriptor(nativeArrayBufferPrototype, 'detached')?.get;
const NativeDataView = DataView;
const dataViewGetUint8 = DataView.prototype.getUint8;
const dataViewSetUint8 = DataView.prototype.setUint8;
const numberIsInteger = Number.isInteger;
const numberIsSafeInteger = Number.isSafeInteger;
const nativeBigInt = BigInt;
const nativeNumber = Number;
const stringCharCodeAt = String.prototype.charCodeAt;
const NativeTextEncoder = typeof TextEncoder === 'function' ? TextEncoder : undefined;
const textEncoderEncode = NativeTextEncoder ? NativeTextEncoder.prototype.encode : undefined;
const utf8Encoder = NativeTextEncoder ? new NativeTextEncoder() : undefined;
const jsonStringify = JSON.stringify;
const NativeValidationError = ValidationError;
const symbolIterator = Symbol.iterator;
const nativeGlobal = globalThis;
const nativeCrypto: Crypto | undefined = (() => {
  try {
    const c = nativeGlobal.crypto;
    return typeof c === 'object' && c !== null ? c : undefined;
  } catch { return undefined; }
})();
const nativeGetRandomValues: ((array: Uint8Array) => Uint8Array) | undefined = (() => {
  try {
    const fn = nativeCrypto?.getRandomValues;
    return typeof fn === 'function' ? (fn as (array: Uint8Array) => Uint8Array) : undefined;
  } catch { return undefined; }
})();
const nativeSubtle: SubtleCrypto | undefined = (() => {
  try {
    const s = nativeCrypto?.subtle;
    return typeof s === 'object' && s !== null ? s : undefined;
  } catch { return undefined; }
})();
const nativeSubtleDigest: ((algorithm: AlgorithmIdentifier, data: BufferSource) => Promise<ArrayBuffer>) | undefined = (() => {
  try {
    const fn = nativeSubtle?.digest;
    return typeof fn === 'function' ? (fn as (algorithm: AlgorithmIdentifier, data: BufferSource) => Promise<ArrayBuffer>) : undefined;
  } catch { return undefined; }
})();

const nativeAbortController = typeof AbortController === 'function' ? AbortController : undefined;
const nativeAbortSignal = typeof AbortSignal === 'function' ? AbortSignal : undefined;
const nativeEventTarget = typeof EventTarget === 'function' ? EventTarget : undefined;
const nativeSignalPrototype = nativeAbortSignal ? nativeAbortSignal.prototype : undefined;
const nativeEventTargetPrototype = nativeEventTarget ? nativeEventTarget.prototype : undefined;
const abortSignalAbortedGet = nativeSignalPrototype
  ? objectGetOwnPropertyDescriptor(nativeSignalPrototype, 'aborted')?.get
  : undefined;
const nativeSignalAny: ((signals: Iterable<AbortSignal>) => AbortSignal) | undefined =
  nativeAbortSignal && typeof nativeAbortSignal.any === 'function'
    ? (nativeAbortSignal.any.bind(nativeAbortSignal) as (signals: Iterable<AbortSignal>) => AbortSignal)
    : undefined;

const PROTOTYPE_HOOK_SYMBOLS: ReadonlySet<symbol> = (() => {
  const s = new NativeSet<symbol>();
  if (nativeSignalPrototype) {
    const protoSyms1 = objectGetOwnPropertySymbols(nativeSignalPrototype);
    for (let i = 0; i < protoSyms1.length; i++) reflectApply(setAdd, s, [protoSyms1[i]!]);
  }
  if (nativeEventTargetPrototype) {
    const protoSyms2 = objectGetOwnPropertySymbols(nativeEventTargetPrototype);
    for (let i = 0; i < protoSyms2.length; i++) reflectApply(setAdd, s, [protoSyms2[i]!]);
  }
  return s;
})();

const nativeIsProxy: ((value: unknown) => boolean) | undefined = (() => {
  try {
    const ownData = (obj: unknown, key: string): unknown => {
      if (typeof obj !== 'object' || obj === null) return undefined;
      const d = objectGetOwnPropertyDescriptor(obj, key);
      return d && objectHasOwn(d, 'value') ? d.value : undefined;
    };
    const proc = (nativeGlobal as { process?: unknown }).process;
    const getBuiltin = ownData(proc, 'getBuiltinModule');
    if (typeof getBuiltin !== 'function') return undefined;
    const mod = reflectApply(getBuiltin, proc, ['node:util']);
    const types = ownData(mod, 'types');
    const isProxy = ownData(types, 'isProxy');
    return typeof isProxy === 'function' ? (isProxy as (value: unknown) => boolean).bind(types) : undefined;
  } catch { return undefined; }
})();

const BRAND_OK_SENTINEL = objectFreeze(objectCreate(null));
const refusalCodes = new NativeWeakMap<object, TermsReviewRejection>();

const ZERO = '0x0000000000000000000000000000000000000000';
const U64 = (1n << 64n) - 1n;
const U128 = (1n << 128n) - 1n;
const U256 = (1n << 256n) - 1n;
const MIN_ESCROW_BIG = nativeBigInt(MIN_ESCROW_SECONDS);
const MAX_ESCROW_BIG = nativeBigInt(MAX_ESCROW_SECONDS);
const HEX = '0123456789abcdef';
const PRIVATE_PREFIX_LABEL = 'p2p-offramp/private-agreement/v1';
const PRIVATE_PREFIX_LEN = PRIVATE_PREFIX_LABEL.length + 1;
const PRIVATE_PREFIX_BYTES = (() => {
  const out = new NativeUint8Array(PRIVATE_PREFIX_LEN);
  const view = new NativeDataView(reflectApply(typedArrayBufferGet, out, []) as ArrayBuffer, 0, PRIVATE_PREFIX_LEN);
  for (let i = 0; i < PRIVATE_PREFIX_LABEL.length; i++) {
    reflectApply(dataViewSetUint8, view, [i, reflectApply(stringCharCodeAt, PRIVATE_PREFIX_LABEL, [i]) as number]);
  }
  reflectApply(dataViewSetUint8, view, [PRIVATE_PREFIX_LABEL.length, 0]);
  return out;
})();

function defineOwnData<T>(target: object, key: PropertyKey, value: T): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(target, key, desc);
}

function makeFrozenKeys(items: readonly string[]): readonly string[] {
  const arr = new NativeArray<string>();
  for (let i = 0; i < items.length; i++) defineOwnData(arr, i, items[i]!);
  return objectFreeze(arr);
}

const INPUT_KEYS = makeFrozenKeys([
  'networkId', 'deploymentId', 'assetId', 'amountBaseUnits',
  'fiatCurrency', 'fiatMinorUnits', 'fiatScale',
  'seller', 'buyer', 'paymentInstructions', 'acceptBeforeSeconds', 'escrowExpirySeconds',
]);

function stop(code: TermsReviewRejection): never {
  const token = objectCreate(null) as object;
  reflectApply(weakMapSet, refusalCodes, [token, code]);
  throw token;
}

function safeWipe(buf: Uint8Array | undefined): void {
  if (!buf) return;
  try { reflectApply(typedArrayFill, buf, [0]); } catch { /* Best-effort wipe. */ }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  if (nativeIsProxy && nativeIsProxy(value)) return false;
  if (arrayIsArray(value)) return false;
  const proto: unknown = objectGetPrototypeOf(value);
  return proto === objectPrototype || proto === null;
}

function ownEnumerableData(obj: object, key: string): { readonly ok: boolean; readonly present: boolean; readonly value: unknown } {
  const desc = objectGetOwnPropertyDescriptor(obj, key);
  if (desc === undefined) return { ok: true, present: false, value: undefined };
  if (!objectHasOwn(desc, 'value') || !objectHasOwn(desc, 'enumerable') || desc.enumerable !== true) {
    return { ok: false, present: true, value: undefined };
  }
  return { ok: true, present: true, value: desc.value };
}

function requireOwnField(obj: unknown, key: string): unknown {
  if (!isPlainObject(obj)) throw new NativeValidationError('INVALID_INPUT');
  const field = ownEnumerableData(obj, key);
  if (!field.ok || !field.present) throw new NativeValidationError('INVALID_INPUT');
  return field.value;
}

function strictRecord(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!isPlainObject(input)) return stop('INVALID_TERMS');
  const ownKeys = reflectOwnKeys(input);
  if (ownKeys.length !== keys.length) return stop('INVALID_TERMS');
  const out = objectCreate(null) as Record<string, unknown>;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const desc = objectGetOwnPropertyDescriptor(input, key);
    if (!desc || !objectHasOwn(desc, 'value') || !objectHasOwn(desc, 'enumerable') || desc.enumerable !== true) {
      return stop('INVALID_TERMS');
    }
    out[key] = desc.value;
  }
  return out;
}

function isStrictIdentifier(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 64) return false;
  let prevDot = false;
  for (let i = 0; i < value.length; i++) {
    const c = reflectApply(stringCharCodeAt, value, [i]) as number;
    const alnum = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
    if (i === 0) {
      if (!alnum) return false;
    } else if (!alnum && c !== 46 && c !== 95 && c !== 45) {
      return false;
    }
    if (c === 46) {
      if (prevDot) return false;
      prevDot = true;
    } else {
      prevDot = false;
    }
  }
  return true;
}

function isStrictFiatCurrency(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 3) return false;
  for (let i = 0; i < 3; i++) {
    const c = reflectApply(stringCharCodeAt, value, [i]) as number;
    if (c < 65 || c > 90) return false;
  }
  return true;
}

function isStrictFiatScale(value: unknown): value is number {
  return typeof value === 'number' && !objectIs(value, -0) && numberIsInteger(value) && value >= 0 && value <= 6;
}

function parseStrictUint(value: unknown, max: bigint, maxDigits: number, min = 1n): string | null {
  if (typeof value !== 'string' || value.length < 1 || value.length > maxDigits) return null;
  const first = reflectApply(stringCharCodeAt, value, [0]) as number;
  if (value.length === 1) {
    if (first < 48 || first > 57) return null;
  } else {
    if (first < 49 || first > 57) return null;
    for (let i = 1; i < value.length; i++) {
      const c = reflectApply(stringCharCodeAt, value, [i]) as number;
      if (c < 48 || c > 57) return null;
    }
  }
  const parsed = nativeBigInt(value);
  if (parsed < min || parsed > max) return null;
  return value;
}

function isNonZeroLowerEvmAddress(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 42) return false;
  if ((reflectApply(stringCharCodeAt, value, [0]) as number) !== 48) return false;
  if ((reflectApply(stringCharCodeAt, value, [1]) as number) !== 120) return false;
  let allZero = true;
  for (let i = 2; i < 42; i++) {
    const c = reflectApply(stringCharCodeAt, value, [i]) as number;
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
    if (c !== 48) allZero = false;
  }
  return !allZero;
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = reflectApply(stringCharCodeAt, text, [i]) as number;
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= text.length) return true;
      const next = reflectApply(stringCharCodeAt, text, [++i]) as number;
      if (next < 0xdc00 || next > 0xdfff) return true;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function encodeUtf8(value: string): Uint8Array {
  if (!textEncoderEncode || !utf8Encoder) return stop('UNAVAILABLE');
  return reflectApply(textEncoderEncode, utf8Encoder, [value]) as Uint8Array;
}

function parseStrictDraftInput(input: unknown): TradeDraftInputV1 {
  const raw = strictRecord(input, INPUT_KEYS);
  if (
    !isStrictIdentifier(raw.networkId) ||
    !isStrictIdentifier(raw.deploymentId) ||
    !isStrictIdentifier(raw.assetId) ||
    !isStrictFiatCurrency(raw.fiatCurrency) ||
    !isStrictFiatScale(raw.fiatScale)
  ) {
    return stop('INVALID_TERMS');
  }
  const amountBaseUnits = parseStrictUint(raw.amountBaseUnits, U256, 78, 1n);
  const fiatMinorUnits = parseStrictUint(raw.fiatMinorUnits, U128, 39, 1n);
  const acceptBeforeSeconds = parseStrictUint(raw.acceptBeforeSeconds, U64, 20, 0n);
  const escrowExpirySeconds = parseStrictUint(raw.escrowExpirySeconds, U64, 20, 0n);
  if (!amountBaseUnits || !fiatMinorUnits || !acceptBeforeSeconds || !escrowExpirySeconds) {
    return stop('INVALID_TERMS');
  }
  if (!isNonZeroLowerEvmAddress(raw.seller) || !isNonZeroLowerEvmAddress(raw.buyer) || raw.seller === raw.buyer) {
    return stop('INVALID_TERMS');
  }
  if (typeof raw.paymentInstructions !== 'string') return stop('INVALID_TERMS');
  const text = raw.paymentInstructions;
  if (text.length > MAX_DRAFT_INSTRUCTIONS_BYTES) return stop('TOO_LARGE');
  if (hasLoneSurrogate(text)) return stop('INVALID_TERMS');
  const encoded = encodeUtf8(text);
  try {
    if ((reflectApply(typedArrayByteLengthGet, encoded, []) as number) > MAX_DRAFT_INSTRUCTIONS_BYTES) {
      return stop('TOO_LARGE');
    }
  } finally {
    safeWipe(encoded);
  }
  return objectFreeze({
    networkId: raw.networkId,
    deploymentId: raw.deploymentId,
    assetId: raw.assetId,
    amountBaseUnits,
    fiatCurrency: raw.fiatCurrency,
    fiatMinorUnits,
    fiatScale: raw.fiatScale,
    seller: raw.seller,
    buyer: raw.buyer,
    paymentInstructions: text,
    acceptBeforeSeconds,
    escrowExpirySeconds,
  });
}

function probeSentinelBrand(input: unknown): boolean {
  if (!nativeSignalAny) return false;
  let yielded = false;
  let brandPassed = false;
  const iterable = objectCreate(null) as Record<symbol, () => Iterator<AbortSignal>>;
  iterable[symbolIterator] = () => {
    const iter = objectCreate(null) as { next(): IteratorResult<AbortSignal> };
    iter.next = () => {
      if (!yielded) {
        yielded = true;
        const step = objectCreate(null) as { done: boolean; value: AbortSignal };
        step.done = false;
        step.value = input as AbortSignal;
        return step as IteratorResult<AbortSignal>;
      }
      brandPassed = true;
      throw BRAND_OK_SENTINEL;
    };
    return iter;
  };
  try {
    nativeSignalAny(iterable as unknown as Iterable<AbortSignal>);
    return false;
  } catch (err) {
    return brandPassed && err === BRAND_OK_SENTINEL;
  }
}

function makeSingleSignalIterable(input: unknown): Iterable<AbortSignal> {
  let yielded = false;
  const iterable = objectCreate(null) as Record<symbol, () => Iterator<AbortSignal>>;
  iterable[symbolIterator] = () => {
    const iter = objectCreate(null) as { next(): IteratorResult<AbortSignal> };
    iter.next = () => {
      const step = objectCreate(null) as { done: boolean; value: AbortSignal | undefined };
      if (!yielded) {
        yielded = true;
        step.done = false;
        step.value = input as AbortSignal;
      } else {
        step.done = true;
        step.value = undefined;
      }
      return step as IteratorResult<AbortSignal>;
    };
    return iter;
  };
  return iterable as unknown as Iterable<AbortSignal>;
}

// Verify at module load whether AbortSignal.any validates signals[0] before calling next() a second time
// (true on Chromium/WebKit/Firefox and Node >= 24.16; false on Node <= 24.15 which collects the iterable first).
const sentinelBrandCheckSupported: boolean = (() => {
  if (!nativeSignalAny || !nativeSignalPrototype || !nativeAbortController) return false;
  try {
    const real = new nativeAbortController().signal;
    const forged = objectCreate(nativeSignalPrototype);
    const syms = objectGetOwnPropertySymbols(real);
    for (let i = 0; i < syms.length; i++) {
      const d = objectGetOwnPropertyDescriptor(real, syms[i]!);
      if (d) objectDefineProperty(forged, syms[i]!, d);
    }
    return !probeSentinelBrand(forged) && probeSentinelBrand(real);
  } catch {
    return false;
  }
})();

function hasAbortSignalBrand(input: unknown): boolean {
  if (!nativeSignalAny) return true;
  if (sentinelBrandCheckSupported) return probeSentinelBrand(input);
  try {
    nativeSignalAny(makeSingleSignalIterable(input));
    return true;
  } catch {
    return false;
  }
}

function isValidAbortSignal(input: unknown): input is AbortSignal {
  if (typeof input !== 'object' || input === null) return false;
  if (!nativeSignalPrototype || !nativeEventTargetPrototype || !abortSignalAbortedGet) return false;
  try {
    if (nativeIsProxy) {
      let cur: object | null = input;
      let hops = 0;
      while (cur !== null) {
        if (hops++ > 8 || nativeIsProxy(cur)) return false;
        cur = objectGetPrototypeOf(cur);
      }
    } else if (!hasAbortSignalBrand(input)) {
      return false;
    }
    if (objectGetPrototypeOf(input) !== nativeSignalPrototype) return false;
    if (objectGetPrototypeOf(nativeSignalPrototype) !== nativeEventTargetPrototype) return false;
    if (objectGetPrototypeOf(nativeEventTargetPrototype) !== objectPrototype) return false;
    // Reject any own property shadowing AbortSignal's state accessors ('aborted' / 'reason') so
    // tampered signals fail closed across all runtimes and Node <= 24.15 AbortSignal.any never
    // invokes an attacker's own getter.
    if (objectGetOwnPropertyDescriptor(input, 'aborted') !== undefined) return false;
    if (objectGetOwnPropertyDescriptor(input, 'reason') !== undefined) return false;
    const ownSymbols = objectGetOwnPropertySymbols(input);
    for (let i = 0; i < ownSymbols.length; i++) {
      const sym = ownSymbols[i]!;
      if (reflectApply(setHas, PROTOTYPE_HOOK_SYMBOLS, [sym])) return false;
      const d = objectGetOwnPropertyDescriptor(input, sym);
      if (!d || !objectHasOwn(d, 'value')) return false;
    }
    if (nativeIsProxy && !hasAbortSignalBrand(input)) return false;
    const aborted = reflectApply(abortSignalAbortedGet, input, []);
    return typeof aborted === 'boolean';
  } catch {
    return false;
  }
}

function signalAborted(sig: AbortSignal): boolean {
  if (!abortSignalAbortedGet) return true;
  return reflectApply(abortSignalAbortedGet, sig, []) === true;
}

function copyExact32Uint8Array(input: unknown): Uint8Array | null {
  if (typeof input !== 'object' || input === null) return null;
  if (nativeIsProxy && nativeIsProxy(input)) return null;
  try {
    // Check TypedArray brand BEFORE getPrototypeOf (rejects prototype-spoofed Int8Array/Uint8ClampedArray/DataView).
    if (reflectApply(typedArrayToStringTagGet, input, []) !== 'Uint8Array') return null;
    if (objectGetPrototypeOf(input) !== nativeUint8ArrayProto) return null;
    const backing = reflectApply(typedArrayBufferGet, input, []) as unknown;
    if (typeof backing !== 'object' || backing === null) return null;
    if (nativeIsProxy && nativeIsProxy(backing)) return null;
    if (objectGetPrototypeOf(backing) !== nativeArrayBufferPrototype) return null;
    // Universal ArrayBuffer brand check (rejects prototype-spoofed SharedArrayBuffer).
    const abLen = reflectApply(arrayBufferByteLengthGet, backing, []) as number;
    if (arrayBufferDetachedGet && reflectApply(arrayBufferDetachedGet, backing, []) === true) return null;
    // ValidateTypedArray rejects shrunk ES2024 Resizable ArrayBuffer out-of-bounds views.
    if (typedArrayAt && reflectApply(typedArrayAt, input as Uint8Array, [0]) === undefined) return null;
    const byteLen = reflectApply(typedArrayByteLengthGet, input, []) as number;
    const byteOffset = reflectApply(typedArrayByteOffsetGet, input, []) as number;
    if (byteLen !== 32 || byteOffset < 0 || byteOffset + 32 > abLen) return null;
    const copy = new NativeUint8Array(32);
    reflectApply(typedArraySet, copy, [input as Uint8Array, 0]);
    return copy;
  } catch {
    return null;
  }
}

function copyExact32ArrayBuffer(input: unknown): Uint8Array | null {
  if (typeof input !== 'object' || input === null) return null;
  if (nativeIsProxy && nativeIsProxy(input)) return null;
  try {
    // Run ArrayBuffer internal-slot brand check BEFORE getPrototypeOf (0 Proxy traps in Chromium).
    const abLen = reflectApply(arrayBufferByteLengthGet, input, []) as number;
    if (objectGetPrototypeOf(input) !== nativeArrayBufferPrototype) return null;
    if (arrayBufferDetachedGet && reflectApply(arrayBufferDetachedGet, input, []) === true) return null;
    if (abLen !== 32) return null;
    const view = new NativeDataView(input as ArrayBuffer, 0, 32);
    const out = new NativeUint8Array(32);
    const outView = new NativeDataView(reflectApply(typedArrayBufferGet, out, []) as ArrayBuffer, 0, 32);
    for (let i = 0; i < 32; i++) {
      reflectApply(dataViewSetUint8, outView, [i, reflectApply(dataViewGetUint8, view, [i]) as number]);
    }
    return out;
  } catch {
    return null;
  }
}

function bytesToHex(buf: Uint8Array, length: number): string {
  const view = new NativeDataView(
    reflectApply(typedArrayBufferGet, buf, []) as ArrayBuffer,
    reflectApply(typedArrayByteOffsetGet, buf, []) as number,
    length,
  );
  let out = '';
  for (let i = 0; i < length; i++) {
    const b = reflectApply(dataViewGetUint8, view, [i]) as number;
    out += HEX[(b >>> 4) & 0xf]! + HEX[b & 0xf]!;
  }
  return out;
}

function hexNibble(c: number): number {
  if (c >= 48 && c <= 57) return c - 48;
  return c - 87;
}

function encodePrivateAgreementBytes(
  orderId: string,
  fiatCurrency: string,
  fiatMinorUnits: string,
  fiatScale: number,
  paymentInstructions: string,
  agreementSalt: string,
): Uint8Array<ArrayBuffer> {
  const instrBytes = encodeUtf8(paymentInstructions);
  try {
    const instrLen = reflectApply(typedArrayByteLengthGet, instrBytes, []) as number;
    const total = PRIVATE_PREFIX_LEN + 1 + 4 + 64 + 8 + 4 + 3 + 16 + 1 + 4 + instrLen + 1 + 32;
    if (total > MAX_PRIVATE_AGREEMENT_BYTES) return stop('TOO_LARGE');
    const out = new NativeUint8Array(total);
    const view = new NativeDataView(reflectApply(typedArrayBufferGet, out, []) as ArrayBuffer, 0, total);
    let offset = 0;
    const writeU8 = (v: number): void => { reflectApply(dataViewSetUint8, view, [offset++, v & 0xff]); };
    const writeBe32 = (v: number): void => {
      writeU8((v >>> 24) & 0xff);
      writeU8((v >>> 16) & 0xff);
      writeU8((v >>> 8) & 0xff);
      writeU8(v & 0xff);
    };
    const writeBeBig = (v: bigint, size: number): void => {
      for (let i = size - 1; i >= 0; i--) {
        reflectApply(dataViewSetUint8, view, [offset + i, nativeNumber(v & 0xffn)]);
        v >>= 8n;
      }
      offset += size;
    };
    const writeAscii = (s: string): void => {
      for (let i = 0; i < s.length; i++) writeU8(reflectApply(stringCharCodeAt, s, [i]) as number);
    };

    reflectApply(typedArraySet, out, [PRIVATE_PREFIX_BYTES, offset]);
    offset += PRIVATE_PREFIX_LEN;
    writeU8(1); // v = 1
    writeBe32(64);
    writeAscii(orderId);
    writeBeBig(1n, 8); // revision = '1'
    writeBe32(3);
    writeAscii(fiatCurrency);
    writeBeBig(nativeBigInt(fiatMinorUnits), 16);
    writeU8(fiatScale);
    writeBe32(instrLen);
    reflectApply(typedArraySet, out, [instrBytes, offset]);
    offset += instrLen;
    writeU8(0); // capabilities count = 0
    for (let i = 0; i < 64; i += 2) {
      const hi = hexNibble(reflectApply(stringCharCodeAt, agreementSalt, [i]) as number);
      const lo = hexNibble(reflectApply(stringCharCodeAt, agreementSalt, [i + 1]) as number);
      writeU8((hi << 4) | lo);
    }
    return out;
  } finally {
    safeWipe(instrBytes);
  }
}

interface ResolvedDraftBinding {
  readonly chainId: string;
  readonly environment: string;
  readonly deploymentAddress: string;
  readonly kind: 'native' | 'erc20';
  readonly address: string | null;
  readonly decimals: number;
}

function sameResolved(a: ResolvedDraftBinding, b: ResolvedDraftBinding): boolean {
  return (
    a.chainId === b.chainId &&
    a.environment === b.environment &&
    a.deploymentAddress === b.deploymentAddress &&
    a.kind === b.kind &&
    a.address === b.address &&
    objectIs(a.decimals, b.decimals)
  );
}

function isPlainDenseArray(value: unknown): value is readonly unknown[] {
  if (typeof value !== 'object' || value === null) return false;
  if (nativeIsProxy && nativeIsProxy(value)) return false;
  return arrayIsArray(value) && objectGetPrototypeOf(value) === nativeArrayPrototype;
}

/** Deliberately names only seven primitives; never copies the source document/party/private bytes. */
export function draftDefaultsFromReviewed(review: ReviewedEvmTerms): TradeDraftDefaultsV1 {
  const network = requireOwnField(review, 'network');
  const deployment = requireOwnField(review, 'deployment');
  const asset = requireOwnField(review, 'asset');
  const amountBaseUnits = requireOwnField(review, 'amountBaseUnits');
  const agreement = requireOwnField(review, 'agreement');

  const networkId = requireOwnField(network, 'id');
  const deploymentId = requireOwnField(deployment, 'id');
  const assetId = requireOwnField(asset, 'id');
  const fiatCurrency = requireOwnField(agreement, 'fiatCurrency');
  const fiatMinorUnits = requireOwnField(agreement, 'fiatMinorUnits');
  const fiatScale = requireOwnField(agreement, 'fiatScale');

  const validAmount = parseStrictUint(amountBaseUnits, U256, 78, 1n);
  const validFiat = parseStrictUint(fiatMinorUnits, U128, 39, 1n);
  if (
    !isStrictIdentifier(networkId) ||
    !isStrictIdentifier(deploymentId) ||
    !isStrictIdentifier(assetId) ||
    !validAmount ||
    !isStrictFiatCurrency(fiatCurrency) ||
    !validFiat ||
    !isStrictFiatScale(fiatScale)
  ) {
    throw new NativeValidationError('INVALID_INPUT');
  }

  return objectFreeze({
    networkId,
    deploymentId,
    assetId,
    amountBaseUnits: validAmount,
    fiatCurrency,
    fiatMinorUnits: validFiat,
    fiatScale,
  });
}

export async function buildTradeDraftDocument(
  registry: RegistryLookup,
  input: unknown,
  options: TradeDraftBuildOptions,
): Promise<TradeDraftBuildResult> {
  const owned = new NativeSet<Uint8Array>();
  let output: Uint8Array | undefined;
  try {
    const draft = parseStrictDraftInput(input);
    const acceptBeforeBig = nativeBigInt(draft.acceptBeforeSeconds);
    const escrowExpiryBig = nativeBigInt(draft.escrowExpirySeconds);

    if (!isPlainObject(options)) return stop('UNAVAILABLE');
    const nowField = ownEnumerableData(options, 'nowSeconds');
    const currentField = ownEnumerableData(options, 'isCurrent');
    const signalField = ownEnumerableData(options, 'signal');
    const randomField = ownEnumerableData(options, 'randomBytes');
    const shaField = ownEnumerableData(options, 'sha256');
    if (!nowField.ok || !currentField.ok || !signalField.ok || !randomField.ok || !shaField.ok) {
      return stop('UNAVAILABLE');
    }
    if (!nowField.present || typeof nowField.value !== 'function') return stop('UNAVAILABLE');
    if (!currentField.present || typeof currentField.value !== 'function') return stop('UNAVAILABLE');
    const nowSecondsFn = nowField.value as () => bigint;
    const isCurrentFn = currentField.value as () => boolean;

    let signal: AbortSignal | undefined;
    if (signalField.present && signalField.value !== undefined) {
      if (!isValidAbortSignal(signalField.value)) return stop('UNAVAILABLE');
      signal = signalField.value;
    }

    let customRandomBytes: ((length: number) => Uint8Array) | undefined;
    if (randomField.present && randomField.value !== undefined) {
      if (typeof randomField.value !== 'function') return stop('UNAVAILABLE');
      customRandomBytes = randomField.value as (length: number) => Uint8Array;
    }

    let customSha256: Sha256 | undefined;
    if (shaField.present && shaField.value !== undefined) {
      if (typeof shaField.value !== 'function') return stop('UNAVAILABLE');
      customSha256 = shaField.value as Sha256;
    }

    if (typeof registry !== 'object' || registry === null) return stop('UNAVAILABLE');
    const networkFn: unknown = registry.network;
    const deploymentFn: unknown = registry.deployment;
    if (typeof networkFn !== 'function' || typeof deploymentFn !== 'function') return stop('UNAVAILABLE');

    const guard = (): void => {
      try {
        if ((signal && signalAborted(signal)) || reflectApply(isCurrentFn, undefined, []) !== true || (signal && signalAborted(signal))) {
          return stop('UNAVAILABLE');
        }
      } catch {
        return stop('UNAVAILABLE');
      }
    };

    const checkWindow = (): void => {
      guard();
      let now: unknown;
      try {
        now = reflectApply(nowSecondsFn, undefined, []);
      } catch {
        return stop('UNAVAILABLE');
      }
      if (typeof now !== 'bigint' || now < 0n || now > U64) return stop('UNAVAILABLE');
      guard();
      if (now >= acceptBeforeBig || escrowExpiryBig < now + MIN_ESCROW_BIG || escrowExpiryBig - now > MAX_ESCROW_BIG) {
        return stop('UNFUNDABLE_WINDOW');
      }
    };

    const resolve = (): ResolvedDraftBinding => {
      guard();
      const network: unknown = reflectApply(networkFn, registry, [draft.networkId]);
      guard();
      if (network === null || network === undefined) return stop('UNKNOWN_NETWORK');
      if (!isPlainObject(network)) return stop('UNAVAILABLE');
      const netIdField = ownEnumerableData(network, 'id');
      const netChainField = ownEnumerableData(network, 'chain');
      const netChainIdField = ownEnumerableData(network, 'chainIdentity');
      const netEnvField = ownEnumerableData(network, 'environment');
      const netAssetsField = ownEnumerableData(network, 'assets');
      if (!netIdField.ok || !netChainField.ok || !netChainIdField.ok || !netEnvField.ok || !netAssetsField.ok) {
        return stop('UNAVAILABLE');
      }
      if (!netIdField.present || netIdField.value !== draft.networkId) return stop('UNKNOWN_NETWORK');
      if (!netChainField.present || netChainField.value !== 'evm') return stop('NOT_EVM_NETWORK');
      if (
        !netChainIdField.present || typeof netChainIdField.value !== 'string' ||
        !netEnvField.present || typeof netEnvField.value !== 'string' ||
        !netAssetsField.present || !isPlainDenseArray(netAssetsField.value)
      ) {
        return stop('UNAVAILABLE');
      }

      const deployment: unknown = reflectApply(deploymentFn, registry, [draft.networkId, draft.deploymentId]);
      guard();
      if (deployment === null || deployment === undefined) return stop('UNKNOWN_DEPLOYMENT');
      if (!isPlainObject(deployment)) return stop('UNAVAILABLE');
      const depIdField = ownEnumerableData(deployment, 'id');
      const depAddrField = ownEnumerableData(deployment, 'address');
      const depSupField = ownEnumerableData(deployment, 'supportedAssetIds');
      if (!depIdField.ok || !depAddrField.ok || !depSupField.ok) return stop('UNAVAILABLE');
      if (!depIdField.present || depIdField.value !== draft.deploymentId) return stop('UNKNOWN_DEPLOYMENT');
      if (
        !depAddrField.present || typeof depAddrField.value !== 'string' ||
        !depSupField.present || !isPlainDenseArray(depSupField.value)
      ) {
        return stop('UNAVAILABLE');
      }

      const assets = netAssetsField.value;
      const assetsLenDesc = objectGetOwnPropertyDescriptor(assets, 'length');
      if (!assetsLenDesc || !objectHasOwn(assetsLenDesc, 'value') || typeof assetsLenDesc.value !== 'number' || !numberIsSafeInteger(assetsLenDesc.value)) {
        return stop('UNAVAILABLE');
      }
      let matchedAsset: Record<string, unknown> | undefined;
      for (let i = 0; i < assetsLenDesc.value; i++) {
        const elemDesc = objectGetOwnPropertyDescriptor(assets, '' + i);
        if (!elemDesc || !objectHasOwn(elemDesc, 'value') || !isPlainObject(elemDesc.value)) return stop('UNAVAILABLE');
        const idField = ownEnumerableData(elemDesc.value, 'id');
        if (!idField.ok) return stop('UNAVAILABLE');
        if (idField.present && idField.value === draft.assetId) {
          matchedAsset = elemDesc.value;
          break;
        }
      }
      if (!matchedAsset) return stop('UNSUPPORTED_ASSET');

      const kindField = ownEnumerableData(matchedAsset, 'kind');
      const policyField = ownEnumerableData(matchedAsset, 'transferPolicy');
      const addrField = ownEnumerableData(matchedAsset, 'address');
      const decField = ownEnumerableData(matchedAsset, 'decimals');
      if (!kindField.ok || !policyField.ok || !addrField.ok || !decField.ok) return stop('UNAVAILABLE');
      if (
        (kindField.value !== 'native' && kindField.value !== 'erc20') ||
        policyField.value !== 'exact-transfer' ||
        typeof decField.value !== 'number' ||
        objectIs(decField.value, -0) ||
        !numberIsSafeInteger(decField.value) ||
        decField.value < 0
      ) {
        return stop('UNSUPPORTED_ASSET');
      }
      const assetAddress = addrField.present && addrField.value !== undefined ? addrField.value : null;
      if (assetAddress !== null && typeof assetAddress !== 'string') return stop('UNSUPPORTED_ASSET');

      const supported = depSupField.value;
      const supLenDesc = objectGetOwnPropertyDescriptor(supported, 'length');
      if (!supLenDesc || !objectHasOwn(supLenDesc, 'value') || typeof supLenDesc.value !== 'number' || !numberIsSafeInteger(supLenDesc.value)) {
        return stop('UNAVAILABLE');
      }
      let isSupported = false;
      for (let i = 0; i < supLenDesc.value; i++) {
        const elemDesc = objectGetOwnPropertyDescriptor(supported, '' + i);
        if (!elemDesc || !objectHasOwn(elemDesc, 'value')) return stop('UNAVAILABLE');
        if (elemDesc.value === draft.assetId) {
          isSupported = true;
          break;
        }
      }
      if (!isSupported) return stop('UNSUPPORTED_ASSET');

      return objectFreeze({
        chainId: netChainIdField.value,
        environment: netEnvField.value,
        deploymentAddress: depAddrField.value,
        kind: kindField.value,
        address: assetAddress,
        decimals: decField.value,
      });
    };

    checkWindow();
    const initial = resolve();
    const current = (): void => {
      checkWindow();
      if (!sameResolved(resolve(), initial)) return stop('UNAVAILABLE');
      guard();
    };

    const randomHex32 = (): string => {
      guard();
      let ownRngBuf: Uint8Array | undefined;
      let copy: Uint8Array | null;
      try {
        let raw: unknown;
        if (customRandomBytes) {
          raw = reflectApply(customRandomBytes, undefined, [32]);
        } else {
          const buf = new NativeUint8Array(32);
          ownRngBuf = buf;
          if (!nativeCrypto || !nativeGetRandomValues) return stop('UNAVAILABLE');
          const out = reflectApply(nativeGetRandomValues, nativeCrypto, [buf]);
          if (out !== buf) return stop('UNAVAILABLE');
          raw = buf;
        }
        guard();
        copy = copyExact32Uint8Array(raw);
      } finally {
        safeWipe(ownRngBuf);
      }
      if (!copy) return stop('UNAVAILABLE');
      reflectApply(setAdd, owned, [copy]);
      try {
        return bytesToHex(copy, 32);
      } finally {
        safeWipe(copy);
        reflectApply(setDelete, owned, [copy]);
      }
    };

    const orderId = randomHex32();
    const sellerNonce = randomHex32();
    const agreementSalt = randomHex32();
    if (orderId === sellerNonce || orderId === agreementSalt || sellerNonce === agreementSalt) {
      return stop('UNAVAILABLE');
    }

    const hashBytes = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> => {
      reflectApply(setAdd, owned, [bytes]);
      try {
        guard();
        let rawDigest: unknown;
        if (customSha256) {
          rawDigest = await reflectApply(customSha256, undefined, [bytes]);
        } else {
          if (!nativeSubtle || !nativeSubtleDigest) return stop('UNAVAILABLE');
          rawDigest = await reflectApply(nativeSubtleDigest, nativeSubtle, ['SHA-256', bytes]);
        }
        current();
        const digestCopy = copyExact32ArrayBuffer(rawDigest);
        if (!digestCopy) return stop('UNAVAILABLE');
        try {
          return bytesToHex(digestCopy, 32);
        } finally {
          safeWipe(digestCopy);
        }
      } finally {
        safeWipe(bytes);
        reflectApply(setDelete, owned, [bytes]);
      }
    };

    const privateAgreementHash = await hashBytes(
      encodePrivateAgreementBytes(
        orderId,
        draft.fiatCurrency,
        draft.fiatMinorUnits,
        draft.fiatScale,
        draft.paymentInstructions,
        agreementSalt,
      ),
    );
    current();
    const capabilitiesHash = await hashBytes(new NativeUint8Array(1));
    current();

    // Serialize exact canonical draft JSON directly from validated primitives (immune to Object/Array.prototype.toJSON & JSON.stringify tampering).
    const q = (s: string): string => reflectApply(jsonStringify, null, [s]) as string;
    const assetAddress = initial.address ?? ZERO;
    const serialized =
      '{"format":' + q(TERMS_REVIEW_FORMAT) +
      ',"terms":{"orderId":' + q(orderId) +
      ',"revision":"1","networkId":' + q(draft.networkId) +
      ',"deploymentId":' + q(draft.deploymentId) +
      ',"seller":' + q(draft.seller) +
      ',"buyer":' + q(draft.buyer) +
      ',"assetKind":' + q(initial.kind) +
      ',"asset":' + q(assetAddress) +
      ',"amountBaseUnits":' + q(draft.amountBaseUnits) +
      ',"privateAgreementHash":' + q(privateAgreementHash) +
      ',"capabilitiesHash":' + q(capabilitiesHash) +
      ',"sellerNonce":' + q(sellerNonce) +
      ',"acceptBeforeSeconds":' + q(draft.acceptBeforeSeconds) +
      ',"escrowExpirySeconds":' + q(draft.escrowExpirySeconds) +
      '},"privateAgreement":{"v":1,"orderId":' + q(orderId) +
      ',"revision":"1","fiatCurrency":' + q(draft.fiatCurrency) +
      ',"fiatMinorUnits":' + q(draft.fiatMinorUnits) +
      ',"fiatScale":' + draft.fiatScale +
      ',"paymentInstructions":' + q(draft.paymentInstructions) +
      ',"capabilities":[],"agreementSalt":' + q(agreementSalt) +
      '}}';

    output = encodeUtf8(serialized);
    if ((reflectApply(typedArrayByteLengthGet, output, []) as number) > MAX_TERMS_REVIEW_BYTES) {
      return stop('TOO_LARGE');
    }
    current();
    const bytes = output;
    output = undefined;
    return objectFreeze({ ok: true as const, bytes });
  } catch (error) {
    let code: TermsReviewRejection = 'UNAVAILABLE';
    try {
      if ((typeof error === 'object' && error !== null) || typeof error === 'function') {
        const known = reflectApply(weakMapGet, refusalCodes, [error]) as TermsReviewRejection | undefined;
        if (known !== undefined) code = known;
      }
    } catch { /* Foreign rejection reflection has no authority. */ }
    return objectFreeze({ ok: false as const, code });
  } finally {
    safeWipe(output);
    reflectApply(setForEach, owned, [(bytes: Uint8Array) => { safeWipe(bytes); }]);
  }
}
