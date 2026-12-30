/** Local-only meetup data helpers. A parsed value is never sensor, network or settlement authority. */
export type MeetupErrorCode = 'INVALID_INPUT' | 'UNSUPPORTED_VERSION' | 'UNSUPPORTED_LATITUDE' | 'UNSUPPORTED_RESOLUTION' |
  'INACCURATE' | 'STALE_GENERATION' | 'CONSENT_REVOKED' | 'RNG_UNAVAILABLE' | 'EXHAUSTED' | 'CLOCK_ROLLBACK' |
  'LEDGER_UNAVAILABLE' | 'LOCKED' | 'CONFLICT' | 'CANCELLED' | 'TIMEOUT' | 'CAPACITY_EXCEEDED' | 'INTEGRITY_FAILURE' | 'EXPIRED';
export type MeetupResult<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; error: Readonly<{ code: MeetupErrorCode }> }>;

const nativeObjectPrototype = Object.prototype;
const nativeArrayPrototype = Array.prototype;
const nativeGetPrototypeOf = Object.getPrototypeOf;
const nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const nativeDefineProperty = Object.defineProperty;
const nativeHasOwn = Object.hasOwn;
const nativeObjectIs = Object.is;
const nativeFreeze = Object.freeze;
const nativeCreate = Object.create;
const nativeOwnKeys = Reflect.ownKeys;
const nativeReflectApply = Reflect.apply;
const nativeIsArray = Array.isArray;
const nativeIsSafeInteger = Number.isSafeInteger;
const nativeIsFinite = Number.isFinite;
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
const NativeError = Error;
const NativeWeakMap = WeakMap;
const NativeSet = Set;
const NativeUint8Array = Uint8Array;
const NativeDataView = DataView;

const uncurry = <T, A extends unknown[], R>(fn: (this: T, ...args: A) => R) =>
  (self: T, ...args: A): R => nativeReflectApply(fn, self, args);

const weakMapGet = uncurry(WeakMap.prototype.get);
const weakMapSet = uncurry(WeakMap.prototype.set);
const setHas = uncurry(Set.prototype.has);
const setAdd = uncurry(Set.prototype.add);
const regexpExec = uncurry(RegExp.prototype.exec);
const regexpTest = (re: RegExp, value: string): boolean => regexpExec(re, value) !== null;
const dataViewGetUint8 = uncurry(DataView.prototype.getUint8);
const arrayBufferByteLengthGet = nativeGetOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;
const TypedArrayProto = nativeGetPrototypeOf(Uint8Array.prototype) as object;
const typedArrayByteLengthGet = nativeGetOwnPropertyDescriptor(TypedArrayProto, 'byteLength')!.get!;
const typedArrayByteOffsetGet = nativeGetOwnPropertyDescriptor(TypedArrayProto, 'byteOffset')!.get!;
const typedArrayBufferGet = nativeGetOwnPropertyDescriptor(TypedArrayProto, 'buffer')!.get!;
const typedArrayToStringTagGet = nativeGetOwnPropertyDescriptor(TypedArrayProto, Symbol.toStringTag)!.get!;
const typedArrayFill = uncurry((TypedArrayProto as Uint8Array).fill as (this: Uint8Array, value: number) => Uint8Array);
const MathPI = Math.PI;
const MathSin = Math.sin;
const MathCos = Math.cos;
const MathAsin = Math.asin;
const MathSqrt = Math.sqrt;
const MathMin = Math.min;
const MathMax = Math.max;
const HEX_RE = /^[0-9a-f]+$/;
const HEX_CHARS = '0123456789abcdef';

function dataDescriptor(value: unknown): PropertyDescriptor {
  const desc = nativeCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  return desc;
}

function defineElement<T>(arr: T[], index: number, value: T): void {
  nativeDefineProperty(arr, index, dataDescriptor(value));
}

const failures = new NativeWeakMap<object, MeetupErrorCode>();
export function stop(code: MeetupErrorCode = 'INVALID_INPUT'): never {
  const error = new NativeError('Local meetup operation unavailable.');
  weakMapSet(failures, error, code);
  throw error;
}
export function codeOf(error: unknown, fallback: MeetupErrorCode = 'INVALID_INPUT'): MeetupErrorCode {
  return typeof error === 'object' && error !== null ? weakMapGet(failures, error) ?? fallback : fallback;
}
/** Native adapters return fixed data; malformed diagnostics cannot execute an accessor or inherit a code. */
export function vaultFailureCode(input: unknown): 'LOCKED' | 'CANCELLED' | 'CONFLICT' | 'LEDGER_UNAVAILABLE' {
  try {
    const wrapper = input && typeof input === 'object' ? nativeGetOwnPropertyDescriptor(input, 'error') : undefined;
    const error = wrapper && nativeHasOwn(wrapper, 'value') ? wrapper.value : undefined;
    const descriptor = error && typeof error === 'object' ? nativeGetOwnPropertyDescriptor(error, 'code') : undefined;
    const code = descriptor && nativeHasOwn(descriptor, 'value') ? descriptor.value : undefined;
    if (code === 'LOCKED' || code === 'CANCELLED' || code === 'CONFLICT') return code;
  } catch { /* Provider diagnostics remain unavailable. */ }
  return 'LEDGER_UNAVAILABLE';
}
export const success = <T>(value: T): MeetupResult<T> => nativeFreeze({ ok: true, value });
export const failure = <T = never>(code: MeetupErrorCode): MeetupResult<T> => nativeFreeze({ ok: false, error: nativeFreeze({ code }) });
export function result<T>(work: () => T): MeetupResult<T> {
  if (typeof work !== 'function') return failure('INVALID_INPUT');
  try { return success(nativeReflectApply(work, undefined, [])); } catch (error) { return failure(codeOf(error)); }
}

function readDenseArrayLength(input: unknown): number {
  let isArr: boolean;
  let proto: unknown;
  let lenDesc: PropertyDescriptor | undefined;
  try { isArr = nativeIsArray(input); } catch { return stop(); }
  if (!isArr) return stop();
  try { proto = nativeGetPrototypeOf(input); } catch { return stop(); }
  if (proto !== nativeArrayPrototype) return stop();
  try { lenDesc = nativeGetOwnPropertyDescriptor(input, 'length'); } catch { return stop(); }
  if (!lenDesc || !nativeHasOwn(lenDesc, 'value')) return stop();
  const length = lenDesc.value;
  if (typeof length !== 'number' || !nativeIsSafeInteger(length) || nativeObjectIs(length, -0) || length < 0) return stop();
  return length;
}

function collectFieldNames(fields: readonly string[], seen: Set<string>, out: Record<number, string>, offset: number): number {
  const count = readDenseArrayLength(fields);
  let ownKeys: (string | symbol)[];
  try { ownKeys = nativeOwnKeys(fields as object); } catch { return stop(); }
  if (ownKeys.length !== count + 1) return stop();
  for (let i = 0; i < count; i++) {
    let d: PropertyDescriptor | undefined;
    try { d = nativeGetOwnPropertyDescriptor(fields, i); } catch { return stop(); }
    if (!d || d.enumerable !== true || !nativeHasOwn(d, 'value') || typeof d.value !== 'string' || setHas(seen, d.value)) {
      return stop();
    }
    setAdd(seen, d.value);
    out[offset + i] = d.value;
  }
  return count;
}

export function data(input: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (typeof input !== 'object' || input === null) return stop();
  let isArr: boolean;
  let proto: unknown;
  try { isArr = nativeIsArray(input); } catch { return stop(); }
  if (isArr) return stop();
  try { proto = nativeGetPrototypeOf(input); } catch { return stop(); }
  if (proto !== nativeObjectPrototype && proto !== null) return stop();
  const allowed = new NativeSet<string>();
  const allFields = nativeCreate(null) as Record<number, string>;
  const reqCount = collectFieldNames(required, allowed, allFields, 0);
  const optCount = collectFieldNames(optional, allowed, allFields, reqCount);
  const totalAllowed = reqCount + optCount;
  let keys: (string | symbol)[];
  try { keys = nativeOwnKeys(input); } catch { return stop(); }
  if (keys.length > totalAllowed) return stop();
  for (let i = 0; i < keys.length; i++) {
    const kd = nativeGetOwnPropertyDescriptor(keys, i);
    if (!kd || !nativeHasOwn(kd, 'value') || typeof kd.value !== 'string' || !setHas(allowed, kd.value)) return stop();
  }
  const out = nativeCreate(null) as Record<string, unknown>;
  for (let i = 0; i < totalAllowed; i++) {
    const key = allFields[i]!;
    let descriptor: PropertyDescriptor | undefined;
    try { descriptor = nativeGetOwnPropertyDescriptor(input, key); } catch { return stop(); }
    if (!descriptor) {
      if (i < reqCount) return stop();
      continue;
    }
    if (descriptor.enumerable !== true || !nativeHasOwn(descriptor, 'value')) return stop();
    nativeDefineProperty(out, key, dataDescriptor(descriptor.value));
  }
  return out;
}
export function list(input: unknown, limit: number): unknown[] {
  if (typeof limit !== 'number' || !nativeIsSafeInteger(limit) || nativeObjectIs(limit, -0) || limit < 0) return stop();
  const length = readDenseArrayLength(input);
  if (length > limit) return stop('CAPACITY_EXCEEDED');
  let ownKeys: (string | symbol)[];
  try { ownKeys = nativeOwnKeys(input as object); } catch { return stop(); }
  if (ownKeys.length !== length + 1) return stop();
  const out: unknown[] = [];
  for (let i = 0; i < length; i++) {
    let descriptor: PropertyDescriptor | undefined;
    try { descriptor = nativeGetOwnPropertyDescriptor(input as object, i); } catch { return stop(); }
    if (!descriptor || descriptor.enumerable !== true || !nativeHasOwn(descriptor, 'value')) return stop();
    defineElement(out, i, descriptor.value);
  }
  return out;
}
export const integer = (value: unknown, min = 0, max = MAX_SAFE_INTEGER): number =>
  typeof min === 'number' && nativeIsSafeInteger(min) && !nativeObjectIs(min, -0) &&
  typeof max === 'number' && nativeIsSafeInteger(max) && !nativeObjectIs(max, -0) && min <= max &&
  typeof value === 'number' && !nativeObjectIs(value, -0) && nativeIsSafeInteger(value) && value >= min && value <= max ? value : stop();
export const finite = (value: unknown, min: number, max: number, exclusiveMax = false): number =>
  typeof min === 'number' && nativeIsFinite(min) && typeof max === 'number' && nativeIsFinite(max) &&
  (exclusiveMax ? min < max : min <= max) &&
  typeof value === 'number' && !nativeObjectIs(value, -0) && nativeIsFinite(value) && value >= min && (exclusiveMax ? value < max : value <= max) ? value : stop();
export const hex = (value: unknown, length: number): string =>
  typeof length === 'number' && nativeIsSafeInteger(length) && !nativeObjectIs(length, -0) && length > 0 &&
  typeof value === 'string' && value.length === length && regexpTest(HEX_RE, value) ? value : stop();
export const bool = (value: unknown): boolean => typeof value === 'boolean' ? value : stop();
export const radius = (value: unknown): 500 | 1000 | 2000 => value === 500 || value === 1000 || value === 2000 ? value : stop();
export const EARTH_RADIUS_M = 6_371_008.8;
export const EPOCH_MS = 900_000;
export const DAY_MS = 86_400_000;
export type RandomFill = (bytes: Uint8Array<ArrayBuffer>) => void;

export function webCryptoFill(bytes: Uint8Array<ArrayBuffer>): void {
  if (!bytes || typeof bytes !== 'object') return stop('RNG_UNAVAILABLE');
  let byteLength: number;
  let byteOffset: number;
  let buffer: ArrayBuffer;
  try {
    if (nativeReflectApply(typedArrayToStringTagGet, bytes, []) !== 'Uint8Array') return stop('RNG_UNAVAILABLE');
    byteLength = nativeReflectApply(typedArrayByteLengthGet, bytes, []) as number;
    byteOffset = nativeReflectApply(typedArrayByteOffsetGet, bytes, []) as number;
    buffer = nativeReflectApply(typedArrayBufferGet, bytes, []) as ArrayBuffer;
    nativeReflectApply(arrayBufferByteLengthGet, buffer, []);
    // Zeroes caller-supplied bytes before RNG invocation (preventing stale non-zero bytes
    // from masking a silent no-op getRandomValues) and runs ValidateTypedArray against
    // detached / out-of-bounds resizable buffers.
    typedArrayFill(bytes, 0);
  } catch { return stop('RNG_UNAVAILABLE'); }
  let cryptoObj: unknown;
  let getRandomValues: unknown;
  try {
    cryptoObj = globalThis.crypto;
    getRandomValues = cryptoObj !== null && (typeof cryptoObj === 'object' || typeof cryptoObj === 'function')
      ? (cryptoObj as { getRandomValues?: unknown }).getRandomValues
      : undefined;
  } catch { return stop('RNG_UNAVAILABLE'); }
  if (typeof getRandomValues !== 'function') return stop('RNG_UNAVAILABLE');
  try {
    nativeReflectApply(getRandomValues as (buf: Uint8Array<ArrayBuffer>) => unknown, cryptoObj, [bytes]);
    const afterLength = nativeReflectApply(typedArrayByteLengthGet, bytes, []) as number;
    if (afterLength !== byteLength) return stop('RNG_UNAVAILABLE');
    const afterBuf = nativeReflectApply(typedArrayBufferGet, bytes, []) as ArrayBuffer;
    const view = new NativeDataView(afterBuf, byteOffset, byteLength);
    if (byteLength >= 16) {
      let nonZero = false;
      for (let i = 0; i < byteLength; i++) {
        if (dataViewGetUint8(view, i) !== 0) { nonZero = true; break; }
      }
      if (!nonZero) return stop('RNG_UNAVAILABLE');
    }
  } catch {
    try { typedArrayFill(bytes, 0); } catch { /* Buffer may be detached; preserve RNG_UNAVAILABLE. */ }
    return stop('RNG_UNAVAILABLE');
  }
}

export function randomId(fill: RandomFill): string {
  if (typeof fill !== 'function') return stop('RNG_UNAVAILABLE');
  const bytes = new NativeUint8Array(16);
  try {
    let view: DataView;
    try {
      nativeReflectApply(fill, undefined, [bytes]);
      if ((nativeReflectApply(typedArrayByteLengthGet, bytes, []) as number) !== 16) return stop('RNG_UNAVAILABLE');
      const buf = nativeReflectApply(typedArrayBufferGet, bytes, []) as ArrayBuffer;
      view = new NativeDataView(buf, 0, 16);
    } catch { return stop('RNG_UNAVAILABLE'); }
    let out = '';
    for (let i = 0; i < 16; i++) {
      const b = dataViewGetUint8(view, i);
      out += HEX_CHARS[b >>> 4]! + HEX_CHARS[b & 0x0f]!;
    }
    return out;
  } finally {
    try { typedArrayFill(bytes, 0); } catch { /* Preserve RNG_UNAVAILABLE if fill detached bytes.buffer. */ }
  }
}

export function distanceM(latA: number, lonA: number, latB: number, lonB: number): number {
  const radians = MathPI / 180, dLat = (latB - latA) * radians, dLon = (lonB - lonA) * radians;
  const a = MathSin(dLat / 2) ** 2 + MathCos(latA * radians) * MathCos(latB * radians) * MathSin(dLon / 2) ** 2;
  return (2 * EARTH_RADIUS_M * MathAsin(MathSqrt(MathMin(1, MathMax(0, a))))) || 0;
}

const SymbolIterator = Symbol.iterator;
const nativeMapGet = uncurry(Map.prototype.get);
const nativeSignalPrototype = AbortSignal.prototype;
const nativeEventTargetPrototype = EventTarget.prototype;
const abortSignalAborted = nativeGetOwnPropertyDescriptor(nativeSignalPrototype, 'aborted')!.get!;
const nativeSignalAny = typeof (AbortSignal as unknown as { any?: (signals: Iterable<AbortSignal>) => AbortSignal }).any === 'function'
  ? (AbortSignal as unknown as { any: (signals: Iterable<AbortSignal>) => AbortSignal }).any.bind(AbortSignal)
  : undefined;
export const eventTargetAddListener = nativeGetOwnPropertyDescriptor(nativeEventTargetPrototype, 'addEventListener')!.value as (
  this: EventTarget,
  type: string,
  listener: EventListenerOrEventListenerObject | null,
  options?: boolean | AddEventListenerOptions,
) => void;
export const eventTargetRemoveListener = nativeGetOwnPropertyDescriptor(nativeEventTargetPrototype, 'removeEventListener')!.value as (
  this: EventTarget,
  type: string,
  listener: EventListenerOrEventListenerObject | null,
  options?: boolean | AddEventListenerOptions,
) => void;
const ONCE_LISTENER_OPTIONS = nativeFreeze((() => {
  const opts = nativeCreate(null) as { once: boolean };
  opts.once = true;
  return opts;
})()) as AddEventListenerOptions;

function singleElementIterable<T>(value: T): Iterable<T> {
  const iterable = nativeCreate(null) as Record<symbol, () => Iterator<T>>;
  iterable[SymbolIterator] = () => {
    let done = false;
    const iter = nativeCreate(null) as Iterator<T>;
    iter.next = () => {
      const res = nativeCreate(null) as { done: boolean; value: T | undefined };
      if (done) {
        res.done = true;
        res.value = undefined;
      } else {
        done = true;
        res.done = false;
        res.value = value;
      }
      return res as IteratorResult<T>;
    };
    return iter;
  };
  return iterable as unknown as Iterable<T>;
}

// On Node 24.19.0 (pinned in .devcontainer/Dockerfile), AbortSignal stores state via internal Symbols
// so AbortSignal.any([proxy]) and the aborted getter invoke Proxy traps instead of failing brand checks.
// In browsers (where globalThis.process is absent) and Node >= 24.22, WebIDL/internal-slot brand checks
// reject Proxy(AbortSignal) with zero trap hits; using getBuiltinModule avoids any static node:* import.
const nativeIsProxy: ((value: unknown) => boolean) | undefined = (() => {
  try {
    const ownData = (target: unknown, key: string): unknown => {
      if (typeof target !== 'object' || target === null) return undefined;
      const desc = nativeGetOwnPropertyDescriptor(target, key);
      return desc && nativeHasOwn(desc, 'value') ? desc.value : undefined;
    };
    const proc = (globalThis as { process?: unknown }).process;
    const getBuiltin = ownData(proc, 'getBuiltinModule');
    if (typeof getBuiltin !== 'function') return undefined;
    const mod = nativeReflectApply(getBuiltin, proc, ['node:util']);
    const types = ownData(mod, 'types');
    const isProxy = ownData(types, 'isProxy');
    return typeof isProxy === 'function' ? (isProxy as (value: unknown) => boolean).bind(types) : undefined;
  } catch { return undefined; }
})();

const NativeWeakRefProto = typeof WeakRef === 'function' ? WeakRef.prototype : undefined;
const nativeWeakRefDerefFn = NativeWeakRefProto
  ? nativeGetOwnPropertyDescriptor(NativeWeakRefProto, 'deref')?.value as ((this: WeakRef<object>) => object | undefined) | undefined
  : undefined;

type ProtoDescriptorSnapshot = Readonly<{
  key: string | symbol;
  hasValue: boolean;
  value: unknown;
  get: unknown;
  set: unknown;
}>;

// Capture Node's internal EventTarget symbol storage shapes and full Listener.prototype snapshot at module init
// so tampered kEvents/kHandlers/symbol primitives, shadowed SafeMap methods, mutated Listener.prototype getters,
// sparse/forged Listener nodes, or fake weak-listener objects fail closed with 0 hits.
const nodeEventTargetInternals: Readonly<{
  kEvents?: symbol;
  kHandlers?: symbol;
  kMaxListeners?: symbol;
  kMaxListenersWarned?: symbol;
  kAborted?: symbol;
  kComposite?: symbol;
  kFollowing?: symbol;
  safeMapProto?: object;
  headProto?: object | null;
  hasHeadProto?: boolean;
  listenerProto?: object;
  listenerProtoSnapshot?: readonly ProtoDescriptorSnapshot[];
  listenerWeakGet?: (this: object) => unknown;
}> = (() => {
  try {
    const probe = new AbortController().signal;
    const syms = nativeOwnKeys(probe);
    let kEvents: symbol | undefined;
    let kHandlers: symbol | undefined;
    let kMaxListeners: symbol | undefined;
    let kMaxListenersWarned: symbol | undefined;
    let kAborted: symbol | undefined;
    let kComposite: symbol | undefined;
    let kFollowing: symbol | undefined;
    for (let i = 0; i < syms.length; i++) {
      const sym = syms[i];
      if (typeof sym !== 'symbol') continue;
      if (sym.description === 'kEvents') kEvents = sym;
      else if (sym.description === 'kHandlers') kHandlers = sym;
      else if (sym.description === 'events.maxEventTargetListeners') kMaxListeners = sym;
      else if (sym.description === 'events.maxEventTargetListenersWarned') kMaxListenersWarned = sym;
      else if (sym.description === 'kAborted') kAborted = sym;
      else if (sym.description === 'kComposite') kComposite = sym;
      else if (sym.description === 'kFollowing') kFollowing = sym;
    }
    let safeMapProto: object | undefined;
    let headProto: object | null | undefined;
    let hasHeadProto = false;
    let listenerProto: object | undefined;
    let listenerProtoSnapshot: readonly ProtoDescriptorSnapshot[] | undefined;
    let listenerWeakGet: ((this: object) => unknown) | undefined;
    if (kEvents !== undefined) {
      const noop = () => {};
      nativeReflectApply(eventTargetAddListener, probe, ['abort', noop, ONCE_LISTENER_OPTIONS]);
      try {
        const desc = nativeGetOwnPropertyDescriptor(probe, kEvents);
        const map = desc && nativeHasOwn(desc, 'value') ? desc.value : undefined;
        if (map && typeof map === 'object') {
          safeMapProto = nativeGetPrototypeOf(map) as object | undefined;
          const head = nativeMapGet(map as Map<unknown, unknown>, 'abort') as Record<string, unknown> | undefined;
          if (head && typeof head === 'object') {
            headProto = nativeGetPrototypeOf(head) as object | null;
            hasHeadProto = true;
            const nextDesc = nativeGetOwnPropertyDescriptor(head, 'next');
            const next = nextDesc && nativeHasOwn(nextDesc, 'value') ? nextDesc.value : undefined;
            if (next && typeof next === 'object') {
              listenerProto = nativeGetPrototypeOf(next) as object | undefined;
              if (listenerProto) {
                const protoKeys = nativeOwnKeys(listenerProto);
                const snap: ProtoDescriptorSnapshot[] = [];
                for (let i = 0; i < protoKeys.length; i++) {
                  const k = protoKeys[i]!;
                  const d = nativeGetOwnPropertyDescriptor(listenerProto, k);
                  if (!d) continue;
                  const hasValue = nativeHasOwn(d, 'value');
                  defineElement(snap, snap.length, nativeFreeze({
                    key: k,
                    hasValue,
                    value: hasValue ? d.value : undefined,
                    get: hasValue ? undefined : d.get,
                    set: hasValue ? undefined : d.set,
                  }));
                  if (k === 'weak' && typeof d.get === 'function') {
                    listenerWeakGet = d.get as (this: object) => unknown;
                  }
                }
                listenerProtoSnapshot = nativeFreeze(snap);
              }
            }
          }
        }
      } finally {
        nativeReflectApply(eventTargetRemoveListener, probe, ['abort', noop]);
      }
    }
    return nativeFreeze({
      kEvents,
      kHandlers,
      kMaxListeners,
      kMaxListenersWarned,
      kAborted,
      kComposite,
      kFollowing,
      safeMapProto,
      headProto,
      hasHeadProto,
      listenerProto,
      listenerProtoSnapshot,
      listenerWeakGet,
    });
  } catch {
    return nativeFreeze({});
  }
})();

function validateExactOwnDataKeys(obj: object, allowed: ReadonlySet<string>, expectedCount: number): boolean {
  const keys = nativeOwnKeys(obj);
  if (keys.length !== expectedCount) return false;
  for (let i = 0; i < expectedCount; i++) {
    const kd = nativeGetOwnPropertyDescriptor(keys, i);
    if (!kd || !nativeHasOwn(kd, 'value')) return false;
    const key = kd.value as string | symbol;
    if (typeof key !== 'string' || !setHas(allowed as Set<string>, key)) return false;
    const d = nativeGetOwnPropertyDescriptor(obj, key);
    if (!d || !nativeHasOwn(d, 'value')) return false;
    if (nativeIsProxy && typeof d.value === 'object' && d.value !== null && nativeIsProxy(d.value)) return false;
  }
  return true;
}

function validateListenerPrototype(listenerProto: object): boolean {
  const snapshot = nodeEventTargetInternals.listenerProtoSnapshot;
  if (!snapshot || nativeGetPrototypeOf(listenerProto) !== nativeObjectPrototype) return false;
  const currentKeys = nativeOwnKeys(listenerProto);
  if (currentKeys.length !== snapshot.length) return false;
  for (let i = 0; i < snapshot.length; i++) {
    const expected = snapshot[i]!;
    const d = nativeGetOwnPropertyDescriptor(listenerProto, expected.key);
    if (!d) return false;
    const hasValue = nativeHasOwn(d, 'value');
    if (hasValue !== expected.hasValue) return false;
    if (hasValue) {
      if (!nativeObjectIs(d.value, expected.value)) return false;
    } else if (d.get !== expected.get || d.set !== expected.set) {
      return false;
    }
  }
  return true;
}

const NODE_ABORT_HEAD_KEYS = new NativeSet<string>(['size', 'next', 'resistStopPropagation']);
const NODE_LISTENER_KEYS = new NativeSet<string>(['next', 'previous', 'listener', 'flags', 'callback']);

function validateNodeEventMap(value: unknown, checkAbortList: boolean): boolean {
  if (value === undefined) return true;
  if (typeof value !== 'object' || value === null) return false;
  if (nativeIsProxy && nativeIsProxy(value)) return false;
  if (nodeEventTargetInternals.safeMapProto === undefined || nativeGetPrototypeOf(value) !== nodeEventTargetInternals.safeMapProto) {
    return false;
  }
  if (nativeOwnKeys(value).length !== 0) return false;
  // Intrinsic Map.prototype.get verifies the [[MapData]] internal slot without invoking SafeMap.get.
  const entry = nativeMapGet(value as Map<unknown, unknown>, 'abort');
  if (!checkAbortList || entry === undefined) return true;
  if (typeof entry !== 'object' || entry === null) return false;
  if (nativeIsProxy && nativeIsProxy(entry)) return false;
  if (!nodeEventTargetInternals.hasHeadProto || nativeGetPrototypeOf(entry) !== nodeEventTargetInternals.headProto) {
    return false;
  }
  if (!validateExactOwnDataKeys(entry, NODE_ABORT_HEAD_KEYS, 3)) return false;
  const sizeDesc = nativeGetOwnPropertyDescriptor(entry, 'size');
  const resistDesc = nativeGetOwnPropertyDescriptor(entry, 'resistStopPropagation');
  if (
    !sizeDesc || !nativeHasOwn(sizeDesc, 'value') || typeof sizeDesc.value !== 'number' || !nativeIsSafeInteger(sizeDesc.value) || sizeDesc.value < 0 ||
    !resistDesc || !nativeHasOwn(resistDesc, 'value') || typeof resistDesc.value !== 'boolean'
  ) {
    return false;
  }
  const expectedSize = sizeDesc.value;
  const listenerProto = nodeEventTargetInternals.listenerProto;
  if (listenerProto === undefined || !validateListenerPrototype(listenerProto)) return false;
  const nextHeadDesc = nativeGetOwnPropertyDescriptor(entry, 'next');
  let prev: object = entry;
  let node: unknown = nextHeadDesc && nativeHasOwn(nextHeadDesc, 'value') ? nextHeadDesc.value : undefined;
  let hops = 0;
  while (node !== undefined) {
    if (++hops > 1024 || typeof node !== 'object' || node === null) return false;
    if (nativeIsProxy && nativeIsProxy(node)) return false;
    if (nativeGetPrototypeOf(node) !== listenerProto) return false;
    if (!validateExactOwnDataKeys(node, NODE_LISTENER_KEYS, 5)) return false;
    const prevDesc = nativeGetOwnPropertyDescriptor(node, 'previous');
    const flagsDesc = nativeGetOwnPropertyDescriptor(node, 'flags');
    const listenerDesc = nativeGetOwnPropertyDescriptor(node, 'listener');
    if (
      !prevDesc || !nativeHasOwn(prevDesc, 'value') || prevDesc.value !== prev ||
      !flagsDesc || !nativeHasOwn(flagsDesc, 'value') || typeof flagsDesc.value !== 'number' || !nativeIsSafeInteger(flagsDesc.value) ||
      !listenerDesc || !nativeHasOwn(listenerDesc, 'value')
    ) {
      return false;
    }
    if (nodeEventTargetInternals.listenerWeakGet && nativeReflectApply(nodeEventTargetInternals.listenerWeakGet, node, []) === true) {
      const target = listenerDesc.value;
      if (
        !NativeWeakRefProto || !nativeWeakRefDerefFn ||
        typeof target !== 'object' || target === null ||
        nativeGetPrototypeOf(target) !== NativeWeakRefProto ||
        nativeOwnKeys(target).length !== 0
      ) {
        return false;
      }
      const derefDesc = nativeGetOwnPropertyDescriptor(NativeWeakRefProto, 'deref');
      if (!derefDesc || !nativeHasOwn(derefDesc, 'value') || derefDesc.value !== nativeWeakRefDerefFn) return false;
      // Intrinsic [[WeakRefTarget]] slot check rejects forged objects inheriting WeakRef.prototype.
      nativeReflectApply(nativeWeakRefDerefFn, target as WeakRef<object>, []);
    }
    prev = node;
    const nextDesc = nativeGetOwnPropertyDescriptor(node, 'next');
    node = nextDesc && nativeHasOwn(nextDesc, 'value') ? nextDesc.value : undefined;
  }
  return hops === expectedSize;
}

function signalAborted(signal?: AbortSignal): boolean {
  if (signal === undefined) return false;
  if (typeof signal !== 'object' || signal === null) return stop();
  try {
    if (nativeIsProxy) {
      let current: object | null = signal;
      let hops = 0;
      while (current !== null) {
        if (hops++ > 8 || nativeIsProxy(current)) return stop();
        current = nativeGetPrototypeOf(current);
      }
    } else {
      nativeSignalAny?.(singleElementIterable(signal));
    }
    if (nativeGetPrototypeOf(signal) !== nativeSignalPrototype) return stop();
    if (nativeGetPrototypeOf(nativeSignalPrototype) !== nativeEventTargetPrototype) return stop();
    if (nativeGetPrototypeOf(nativeEventTargetPrototype) !== nativeObjectPrototype) return stop();
    if (
      nativeGetOwnPropertyDescriptor(signal, 'aborted') !== undefined ||
      nativeGetOwnPropertyDescriptor(signal, 'reason') !== undefined ||
      nativeGetOwnPropertyDescriptor(signal, 'constructor') !== undefined
    ) return stop();
    const keys = nativeOwnKeys(signal);
    for (let i = 0; i < keys.length; i++) {
      const kd = nativeGetOwnPropertyDescriptor(keys, i);
      if (!kd || !nativeHasOwn(kd, 'value')) return stop();
      const key = kd.value as string | symbol;
      if (typeof key !== 'symbol') continue;
      const desc = nativeGetOwnPropertyDescriptor(signal, key);
      if (!desc) continue;
      if (!nativeHasOwn(desc, 'value') || (nativeIsProxy && typeof desc.value === 'object' && desc.value !== null && nativeIsProxy(desc.value))) {
        return stop();
      }
      if (nodeEventTargetInternals.kEvents !== undefined && key === nodeEventTargetInternals.kEvents) {
        if (!validateNodeEventMap(desc.value, true)) return stop();
      } else if (nodeEventTargetInternals.kHandlers !== undefined && key === nodeEventTargetInternals.kHandlers) {
        if (!validateNodeEventMap(desc.value, false)) return stop();
      } else if (nodeEventTargetInternals.kMaxListeners !== undefined && key === nodeEventTargetInternals.kMaxListeners) {
        if (typeof desc.value !== 'number' || !nativeIsSafeInteger(desc.value) || desc.value < 0) return stop();
      } else if (
        (nodeEventTargetInternals.kMaxListenersWarned !== undefined && key === nodeEventTargetInternals.kMaxListenersWarned) ||
        (nodeEventTargetInternals.kAborted !== undefined && key === nodeEventTargetInternals.kAborted) ||
        (nodeEventTargetInternals.kComposite !== undefined && key === nodeEventTargetInternals.kComposite) ||
        (nodeEventTargetInternals.kFollowing !== undefined && key === nodeEventTargetInternals.kFollowing)
      ) {
        if (typeof desc.value !== 'boolean') return stop();
      }
    }
    const aborted = nativeReflectApply(abortSignalAborted, signal, []);
    return typeof aborted === 'boolean' ? aborted : stop();
  } catch { return stop(); }
}
export function checkSignal(signal?: AbortSignal): void {
  if (signalAborted(signal)) return stop('CANCELLED');
}
export function listenSignal(signal: AbortSignal | undefined, listener: () => void): () => void {
  if (typeof listener !== 'function') return stop();
  if (signal === undefined) return () => {};
  let attached = false;
  try {
    if (signalAborted(signal)) {
      nativeReflectApply(listener, undefined, []);
      return () => {};
    }
    nativeReflectApply(eventTargetAddListener, signal, ['abort', listener, ONCE_LISTENER_OPTIONS]);
    attached = true;
    if (signalAborted(signal)) {
      try { nativeReflectApply(eventTargetRemoveListener, signal, ['abort', listener]); } catch { /* Cleanup stays non-throwing. */ }
      attached = false;
      nativeReflectApply(listener, undefined, []);
      return () => {};
    }
  } catch (error) {
    if (attached) {
      try { nativeReflectApply(eventTargetRemoveListener, signal, ['abort', listener]); } catch { /* Cleanup stays non-throwing. */ }
    }
    return stop(codeOf(error));
  }
  return () => {
    try { nativeReflectApply(eventTargetRemoveListener, signal, ['abort', listener]); } catch { /* Cleanup stays non-throwing. */ }
  };
}

