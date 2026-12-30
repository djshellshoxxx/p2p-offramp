/** Preserved restricted local relay boundary. No global network driver, endpoint discovery or privacy assertion. */
import { AdvertisementBook, MAX_EVENT_BYTES, validateAdvertisement, type NostrAdEvent, type OrderAdvertisement, type RelayResult } from './advertisement.ts';

const ObjectPrototype = Object.prototype;
const ArrayPrototype = Array.prototype;
const ObjectGetPrototypeOf = Object.getPrototypeOf;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ObjectDefineProperty = Object.defineProperty;
const ObjectHasOwn = Object.hasOwn;
const ObjectIs = Object.is;
const ObjectFreeze = Object.freeze;
const ObjectCreate = Object.create;
const ReflectOwnKeys = Reflect.ownKeys;
const ReflectApply = Reflect.apply;
const ArrayIsArray = Array.isArray;
const NumberIsSafeInteger = Number.isSafeInteger;
const NumberIsFinite = Number.isFinite;
const BigIntCtor = BigInt;
const StringCtor = String;
const stringFromCharCode = String.fromCharCode;
const ErrorCtor = Error;
const NativeMap = Map;
const NativeSet = Set;
const NativeUint8Array = Uint8Array;
const NativeDataView = DataView;
const NativeAbortController = AbortController;
const NativePromise = Promise;
const MathMin = Math.min;
const MathFloor = Math.floor;
const MathRandom = Math.random;
const NEGATIVE_INFINITY = Number.NEGATIVE_INFINITY;
const SymbolIterator = Symbol.iterator;
const HEX_CHARS = '0123456789abcdef';
const RELAY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const uncurry = <T, A extends unknown[], R>(fn: (this: T, ...args: A) => R) =>
  (self: T, ...args: A): R => ReflectApply(fn, self, args);

const mapGet = uncurry(Map.prototype.get);
const mapSet = uncurry(Map.prototype.set);
const mapHas = uncurry(Map.prototype.has);
const mapDelete = uncurry(Map.prototype.delete);
const mapClear = uncurry(Map.prototype.clear);
const mapForEach = uncurry(Map.prototype.forEach);
const mapSizeGet = ObjectGetOwnPropertyDescriptor(Map.prototype, 'size')!.get!;
const setHas = uncurry(Set.prototype.has);
const setAdd = uncurry(Set.prototype.add);
const setDelete = uncurry(Set.prototype.delete);
const setForEach = uncurry(Set.prototype.forEach);
const setSizeGet = ObjectGetOwnPropertyDescriptor(Set.prototype, 'size')!.get!;
const weakRefDeref = typeof WeakRef === 'function'
  ? uncurry(WeakRef.prototype.deref as (this: WeakRef<object>) => object | undefined)
  : undefined;
const utf8Encoder = new TextEncoder();
const utf8Encode = uncurry(TextEncoder.prototype.encode);
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const utf8Decode = uncurry(TextDecoder.prototype.decode);
const dataViewGetUint8 = uncurry(DataView.prototype.getUint8);
const dataViewSetUint8 = uncurry(DataView.prototype.setUint8);
const arrayBufferByteLengthGet = ObjectGetOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;
const TypedArrayProto = ObjectGetPrototypeOf(Uint8Array.prototype) as object;
const typedArrayByteLengthGet = ObjectGetOwnPropertyDescriptor(TypedArrayProto, 'byteLength')!.get!;
const typedArrayByteOffsetGet = ObjectGetOwnPropertyDescriptor(TypedArrayProto, 'byteOffset')!.get!;
const typedArrayBufferGet = ObjectGetOwnPropertyDescriptor(TypedArrayProto, 'buffer')!.get!;
const typedArrayToStringTagGet = ObjectGetOwnPropertyDescriptor(TypedArrayProto, Symbol.toStringTag)!.get!;
const typedArrayFill = uncurry((TypedArrayProto as Uint8Array).fill as (this: Uint8Array, value: number) => Uint8Array);
const typedArrayIndexOf = uncurry((TypedArrayProto as Uint8Array).indexOf as (this: Uint8Array, searchElement: number, fromIndex?: number) => number);
const regexpExec = uncurry(RegExp.prototype.exec);
const regexpTest = (re: RegExp, value: string): boolean => regexpExec(re, value) !== null;
const stringCharCodeAt = uncurry(String.prototype.charCodeAt);
const stringSlice = uncurry(String.prototype.slice);
const nativePerfNow = typeof performance !== 'undefined' && typeof performance.now === 'function'
  ? performance.now.bind(performance)
  : undefined;

const nativeSignalPrototype = AbortSignal.prototype;
const nativeEventTargetPrototype = EventTarget.prototype;
const abortSignalAborted = ObjectGetOwnPropertyDescriptor(nativeSignalPrototype, 'aborted')!.get!;
const abortControllerAbort = uncurry(AbortController.prototype.abort);
const abortControllerSignalGet = ObjectGetOwnPropertyDescriptor(AbortController.prototype, 'signal')!.get!;
const eventTargetAddListener = ObjectGetOwnPropertyDescriptor(nativeEventTargetPrototype, 'addEventListener')!.value as (
  this: EventTarget,
  type: string,
  listener: EventListenerOrEventListenerObject | null,
  options?: boolean | AddEventListenerOptions,
) => void;
const eventTargetRemoveListener = ObjectGetOwnPropertyDescriptor(nativeEventTargetPrototype, 'removeEventListener')!.value as (
  this: EventTarget,
  type: string,
  listener: EventListenerOrEventListenerObject | null,
  options?: boolean | AddEventListenerOptions,
) => void;
const nativeSignalAny = typeof (AbortSignal as unknown as { any?: (signals: Iterable<AbortSignal>) => AbortSignal }).any === 'function'
  ? (AbortSignal as unknown as { any: (signals: Iterable<AbortSignal>) => AbortSignal }).any.bind(AbortSignal)
  : undefined;
const nativeSignalTimeout = typeof (AbortSignal as unknown as { timeout?: (ms: number) => AbortSignal }).timeout === 'function'
  ? (AbortSignal as unknown as { timeout: (ms: number) => AbortSignal }).timeout.bind(AbortSignal)
  : undefined;
const ONCE_LISTENER_OPTIONS = ObjectFreeze((() => {
  const opts = ObjectCreate(null) as { once: boolean };
  opts.once = true;
  return opts;
})()) as AddEventListenerOptions;

function dataDescriptor(value: unknown): PropertyDescriptor {
  const desc = ObjectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  return desc;
}

function defineElement<T>(arr: T[], index: number, value: T): void {
  ObjectDefineProperty(arr, index, dataDescriptor(value));
}

function singleElementIterable<T>(value: T): Iterable<T> {
  const iterable = ObjectCreate(null) as Record<symbol, () => Iterator<T>>;
  iterable[SymbolIterator] = () => {
    let done = false;
    const iter = ObjectCreate(null) as Iterator<T>;
    iter.next = () => {
      const res = ObjectCreate(null) as { done: boolean; value: T | undefined };
      if (done) { res.done = true; res.value = undefined; }
      else { done = true; res.done = false; res.value = value; }
      return res as IteratorResult<T>;
    };
    return iter;
  };
  return iterable as unknown as Iterable<T>;
}

const nativeIsProxy: ((value: unknown) => boolean) | undefined = (() => {
  try {
    const ownData = (target: unknown, key: string): unknown => {
      if (typeof target !== 'object' || target === null) return undefined;
      const desc = ObjectGetOwnPropertyDescriptor(target, key);
      return desc && ObjectHasOwn(desc, 'value') ? desc.value : undefined;
    };
    const proc = (globalThis as { process?: unknown }).process;
    const getBuiltin = ownData(proc, 'getBuiltinModule');
    if (typeof getBuiltin !== 'function') return undefined;
    const mod = ReflectApply(getBuiltin, proc, ['node:util']);
    const types = ownData(mod, 'types');
    const isProxy = ownData(types, 'isProxy');
    return typeof isProxy === 'function' ? (isProxy as (value: unknown) => boolean).bind(types) : undefined;
  } catch { return undefined; }
})();

type ProtoDescriptorSnapshot = Readonly<{ key: string | symbol; hasValue: boolean; value: unknown; get: unknown; set: unknown; }>;

function snapshotPrototype(proto: object): readonly ProtoDescriptorSnapshot[] {
  const protoKeys = ReflectOwnKeys(proto);
  const snap: ProtoDescriptorSnapshot[] = [];
  for (let i = 0; i < protoKeys.length; i++) {
    const k = protoKeys[i]!;
    const d = ObjectGetOwnPropertyDescriptor(proto, k);
    if (!d) continue;
    const hasValue = ObjectHasOwn(d, 'value');
    defineElement(snap, snap.length, ObjectFreeze({
      key: k, hasValue,
      value: hasValue ? d.value : undefined,
      get: hasValue ? undefined : d.get,
      set: hasValue ? undefined : d.set,
    }));
  }
  return ObjectFreeze(snap);
}

function validatePrototypeSnapshot(proto: object, expectedProto: object | null, snapshot: readonly ProtoDescriptorSnapshot[] | undefined): boolean {
  if (!snapshot || ObjectGetPrototypeOf(proto) !== expectedProto) return false;
  if (ReflectOwnKeys(proto).length !== snapshot.length) return false;
  for (let i = 0; i < snapshot.length; i++) {
    const expected = snapshot[i]!;
    const d = ObjectGetOwnPropertyDescriptor(proto, expected.key);
    if (!d) return false;
    const hasValue = ObjectHasOwn(d, 'value');
    if (hasValue !== expected.hasValue) return false;
    if (hasValue) {
      if (!ObjectIs(d.value, expected.value)) return false;
    } else if (d.get !== expected.get || d.set !== expected.set) {
      return false;
    }
  }
  return true;
}

const abortSignalProtoSnapshot = snapshotPrototype(nativeSignalPrototype);
const eventTargetProtoSnapshot = snapshotPrototype(nativeEventTargetPrototype);

const nodeEventInternals: Readonly<{
  hasNodeSymbols: boolean;
  allowedSignalSymbols?: ReadonlySet<symbol> | undefined;
  protectedProtoSymbols?: ReadonlySet<symbol> | undefined;
  kEvents?: symbol | undefined;
  kHandlers?: symbol | undefined;
  kMaxListeners?: symbol | undefined;
  kMaxListenersWarned?: symbol | undefined;
  kAborted?: symbol | undefined;
  kReason?: symbol | undefined;
  kComposite?: symbol | undefined;
  kFollowing?: symbol | undefined;
  kDependantSignals?: symbol | undefined;
  kSourceSignals?: symbol | undefined;
  kResultSignalWeakRef?: symbol | undefined;
  kTimeout?: symbol | undefined;
  compositeResultWeakRefRequired?: boolean | undefined;
  compositeResultWeakRefAllowed?: boolean | undefined;
  compositeFollowingRequired?: boolean | undefined;
  compositeFollowingAllowed?: boolean | undefined;
  safeMapProto?: object | undefined;
  safeSetProto?: object | undefined;
  safeWeakRefProto?: object | undefined;
  headProto?: object | null | undefined;
  hasHeadProto?: boolean | undefined;
  listenerProto?: object | undefined;
  listenerProtoSnapshot?: readonly ProtoDescriptorSnapshot[] | undefined;
  listenerWeakGet?: ((this: object) => unknown) | undefined;
}> = (() => {
  try {
    const probe = ReflectApply(abortControllerSignalGet, new NativeAbortController(), []) as AbortSignal;
    const allowed = new NativeSet<symbol>();
    const protectedProto = new NativeSet<symbol>();
    let kEvents: symbol | undefined;
    let kHandlers: symbol | undefined;
    let kMaxListeners: symbol | undefined;
    let kMaxListenersWarned: symbol | undefined;
    let kAborted: symbol | undefined;
    let kReason: symbol | undefined;
    let kComposite: symbol | undefined;
    let kFollowing: symbol | undefined;
    let kDependantSignals: symbol | undefined;
    let kSourceSignals: symbol | undefined;
    let kResultSignalWeakRef: symbol | undefined;
    let kTimeout: symbol | undefined;
    const collectSymbols = (target: object): void => {
      const syms = ReflectOwnKeys(target);
      for (let i = 0; i < syms.length; i++) {
        const sym = syms[i];
        if (typeof sym !== 'symbol') continue;
        setAdd(allowed, sym);
        setAdd(protectedProto, sym);
        if (sym.description === 'kEvents') kEvents = sym;
        else if (sym.description === 'kHandlers') kHandlers = sym;
        else if (sym.description === 'events.maxEventTargetListeners') kMaxListeners = sym;
        else if (sym.description === 'events.maxEventTargetListenersWarned') kMaxListenersWarned = sym;
        else if (sym.description === 'kAborted') kAborted = sym;
        else if (sym.description === 'kReason') kReason = sym;
        else if (sym.description === 'kComposite') kComposite = sym;
        else if (sym.description === 'kFollowing') kFollowing = sym;
        else if (sym.description === 'kDependantSignals') kDependantSignals = sym;
        else if (sym.description === 'kSourceSignals') kSourceSignals = sym;
        else if (sym.description === 'kResultSignalWeakRef') kResultSignalWeakRef = sym;
        else if (sym.description === 'kTimeout') kTimeout = sym;
      }
    };
    const collectProtoSymbols = (proto: object): void => {
      const syms = ReflectOwnKeys(proto);
      for (let i = 0; i < syms.length; i++) {
        const sym = syms[i];
        if (typeof sym === 'symbol' && sym !== Symbol.toStringTag) setAdd(protectedProto, sym);
      }
    };
    const ownSymbolValue = (target: object, sym: symbol | undefined): unknown => {
      if (sym === undefined) return undefined;
      const d = ObjectGetOwnPropertyDescriptor(target, sym);
      return d && ObjectHasOwn(d, 'value') ? d.value : undefined;
    };
    collectProtoSymbols(nativeSignalPrototype);
    collectProtoSymbols(nativeEventTargetPrototype);
    collectSymbols(probe);
    let safeSetProto: object | undefined;
    let safeWeakRefProto: object | undefined;
    let compositeResultWeakRefRequired = false;
    let compositeResultWeakRefAllowed = false;
    let compositeFollowingRequired = false;
    let compositeFollowingAllowed = false;
    const extractWeakRefProtoFromSet = (setVal: unknown): object | undefined => {
      if (!setVal || typeof setVal !== 'object' || weakRefDeref === undefined) return undefined;
      let found: object | undefined;
      try {
        setForEach(setVal as Set<unknown>, (entry) => {
          if (found !== undefined || !entry || typeof entry !== 'object') return;
          try {
            weakRefDeref(entry as WeakRef<object>);
            found = ObjectGetPrototypeOf(entry) as object | undefined;
          } catch { /* Not a genuine WeakRef. */ }
        });
      } catch { /* Not a genuine Set. */ }
      return found;
    };
    if (nativeSignalAny) {
      const compositeProbe = nativeSignalAny(singleElementIterable(probe));
      collectSymbols(compositeProbe);
      collectSymbols(probe);
      const preResultWeakRef = ownSymbolValue(compositeProbe, kResultSignalWeakRef) !== undefined;
      const preFollowing = ownSymbolValue(compositeProbe, kFollowing) !== undefined;
      const probeNoop = () => {};
      ReflectApply(eventTargetAddListener, compositeProbe, ['abort', probeNoop, ONCE_LISTENER_OPTIONS]);
      let postResultWeakRef = preResultWeakRef;
      let postFollowing = preFollowing;
      try {
        collectSymbols(compositeProbe);
        collectSymbols(probe);
        postResultWeakRef = ownSymbolValue(compositeProbe, kResultSignalWeakRef) !== undefined;
        postFollowing = ownSymbolValue(compositeProbe, kFollowing) !== undefined;
        const srcVal = ownSymbolValue(compositeProbe, kSourceSignals);
        if (srcVal && typeof srcVal === 'object') safeSetProto = ObjectGetPrototypeOf(srcVal) as object | undefined;
        const depVal = ownSymbolValue(probe, kDependantSignals);
        if (safeSetProto === undefined && depVal && typeof depVal === 'object') {
          safeSetProto = ObjectGetPrototypeOf(depVal) as object | undefined;
        }
        const resVal = ownSymbolValue(compositeProbe, kResultSignalWeakRef);
        if (resVal && typeof resVal === 'object') safeWeakRefProto = ObjectGetPrototypeOf(resVal) as object | undefined;
        if (safeWeakRefProto === undefined) {
          safeWeakRefProto = extractWeakRefProtoFromSet(srcVal) ?? extractWeakRefProtoFromSet(depVal);
        }
      } finally {
        ReflectApply(eventTargetRemoveListener, compositeProbe, ['abort', probeNoop]);
      }
      compositeResultWeakRefRequired = preResultWeakRef && postResultWeakRef;
      compositeResultWeakRefAllowed = preResultWeakRef || postResultWeakRef;
      compositeFollowingRequired = preFollowing && postFollowing;
      compositeFollowingAllowed = preFollowing || postFollowing;
    }
    if (nativeSignalTimeout) {
      const timeoutProbe = nativeSignalTimeout(0);
      collectSymbols(timeoutProbe);
    }
    let safeMapProto: object | undefined;
    let headProto: object | null | undefined;
    let hasHeadProto = false;
    let listenerProto: object | undefined;
    let listenerProtoSnapshot: readonly ProtoDescriptorSnapshot[] | undefined;
    let listenerWeakGet: ((this: object) => unknown) | undefined;
    if (kEvents !== undefined) {
      const noop = () => {};
      ReflectApply(eventTargetAddListener, probe, ['abort', noop, ONCE_LISTENER_OPTIONS]);
      try {
        const desc = ObjectGetOwnPropertyDescriptor(probe, kEvents);
        const map = desc && ObjectHasOwn(desc, 'value') ? desc.value : undefined;
        if (map && typeof map === 'object') {
          safeMapProto = ObjectGetPrototypeOf(map) as object | undefined;
          const head = mapGet(map as Map<unknown, unknown>, 'abort') as Record<string, unknown> | undefined;
          if (head && typeof head === 'object') {
            headProto = ObjectGetPrototypeOf(head) as object | null;
            hasHeadProto = true;
            const nextDesc = ObjectGetOwnPropertyDescriptor(head, 'next');
            const next = nextDesc && ObjectHasOwn(nextDesc, 'value') ? nextDesc.value : undefined;
            if (next && typeof next === 'object') {
              listenerProto = ObjectGetPrototypeOf(next) as object | undefined;
              if (listenerProto) {
                listenerProtoSnapshot = snapshotPrototype(listenerProto);
                const weakDesc = ObjectGetOwnPropertyDescriptor(listenerProto, 'weak');
                if (weakDesc && typeof weakDesc.get === 'function') listenerWeakGet = weakDesc.get as (this: object) => unknown;
              }
            }
          }
        }
      } finally {
        ReflectApply(eventTargetRemoveListener, probe, ['abort', noop]);
      }
    }
    const hasNodeSymbols = kEvents !== undefined && (ReflectApply(setSizeGet, allowed, []) as number) > 0;
    return ObjectFreeze({
      hasNodeSymbols,
      allowedSignalSymbols: hasNodeSymbols ? allowed : undefined,
      protectedProtoSymbols: hasNodeSymbols ? protectedProto : undefined,
      kEvents, kHandlers, kMaxListeners, kMaxListenersWarned, kAborted, kReason, kComposite, kFollowing,
      kDependantSignals, kSourceSignals, kResultSignalWeakRef, kTimeout,
      compositeResultWeakRefRequired, compositeResultWeakRefAllowed,
      compositeFollowingRequired, compositeFollowingAllowed,
      safeMapProto, safeSetProto, safeWeakRefProto, headProto, hasHeadProto, listenerProto, listenerProtoSnapshot, listenerWeakGet,
    });
  } catch { return ObjectFreeze({ hasNodeSymbols: false }); }
})();

const NODE_ABORT_HEAD_KEYS = new NativeSet<string>(['size', 'next', 'resistStopPropagation']);
const NODE_LISTENER_KEYS = new NativeSet<string>(['next', 'previous', 'listener', 'flags', 'callback']);

function validateExactOwnDataKeys(obj: object, allowed: ReadonlySet<string>, expectedCount: number): boolean {
  const keys = ReflectOwnKeys(obj);
  if (keys.length !== expectedCount) return false;
  for (let i = 0; i < expectedCount; i++) {
    const kd = ObjectGetOwnPropertyDescriptor(keys, i);
    if (!kd || !ObjectHasOwn(kd, 'value') || typeof kd.value !== 'string' || !setHas(allowed as Set<string>, kd.value)) return false;
    const d = ObjectGetOwnPropertyDescriptor(obj, kd.value);
    if (!d || !ObjectHasOwn(d, 'value')) return false;
    if (nativeIsProxy && typeof d.value === 'object' && d.value !== null && nativeIsProxy(d.value)) return false;
  }
  return true;
}

function validateSafeWeakRef(value: unknown): { ok: true; target: object | undefined } | { ok: false } {
  if (typeof value !== 'object' || value === null || weakRefDeref === undefined) return { ok: false };
  if (nativeIsProxy && nativeIsProxy(value)) return { ok: false };
  if (nodeEventInternals.safeWeakRefProto === undefined || ObjectGetPrototypeOf(value) !== nodeEventInternals.safeWeakRefProto) return { ok: false };
  if (ReflectOwnKeys(value).length !== 0) return { ok: false };
  try {
    return { ok: true, target: weakRefDeref(value as WeakRef<object>) };
  } catch { return { ok: false }; }
}

function validateSafeWeakRefSet(
  value: unknown,
  checkSourceSignals: boolean,
  depth: number,
  inStack: Set<object>,
  validated: Set<object>,
): { ok: boolean; count: number } {
  if (value === undefined) return { ok: true, count: 0 };
  if (typeof value !== 'object' || value === null) return { ok: false, count: 0 };
  if (nativeIsProxy && nativeIsProxy(value)) return { ok: false, count: 0 };
  if (nodeEventInternals.safeSetProto === undefined || ObjectGetPrototypeOf(value) !== nodeEventInternals.safeSetProto) return { ok: false, count: 0 };
  if (ReflectOwnKeys(value).length !== 0) return { ok: false, count: 0 };
  const count = ReflectApply(setSizeGet, value, []) as number;
  if (typeof count !== 'number' || !NumberIsSafeInteger(count) || count < 0 || count > 64) return { ok: false, count: 0 };
  let valid = true;
  setForEach(value as Set<unknown>, (entry) => {
    if (!valid) return;
    const ref = validateSafeWeakRef(entry);
    if (!ref.ok) { valid = false; return; }
    if (checkSourceSignals && ref.target !== undefined) {
      const sub = inspectSignalInternal(ref.target as AbortSignal, depth + 1, inStack, validated, false);
      if (!sub.ok) valid = false;
    }
  });
  return { ok: valid, count: valid ? count : 0 };
}

function validateNodeEventMap(value: unknown, checkAbortList: boolean): { ok: boolean; abortCount: number } {
  if (value === undefined) return { ok: true, abortCount: 0 };
  if (typeof value !== 'object' || value === null) return { ok: false, abortCount: 0 };
  if (nativeIsProxy && nativeIsProxy(value)) return { ok: false, abortCount: 0 };
  if (nodeEventInternals.safeMapProto === undefined || ObjectGetPrototypeOf(value) !== nodeEventInternals.safeMapProto) return { ok: false, abortCount: 0 };
  if (ReflectOwnKeys(value).length !== 0) return { ok: false, abortCount: 0 };
  const entry = mapGet(value as Map<unknown, unknown>, 'abort');
  if (!checkAbortList || entry === undefined) return { ok: true, abortCount: 0 };
  if (typeof entry !== 'object' || entry === null) return { ok: false, abortCount: 0 };
  if (nativeIsProxy && nativeIsProxy(entry)) return { ok: false, abortCount: 0 };
  if (!nodeEventInternals.hasHeadProto || ObjectGetPrototypeOf(entry) !== nodeEventInternals.headProto) return { ok: false, abortCount: 0 };
  if (!validateExactOwnDataKeys(entry, NODE_ABORT_HEAD_KEYS, 3)) return { ok: false, abortCount: 0 };
  const sizeDesc = ObjectGetOwnPropertyDescriptor(entry, 'size');
  const resistDesc = ObjectGetOwnPropertyDescriptor(entry, 'resistStopPropagation');
  if (!sizeDesc || !ObjectHasOwn(sizeDesc, 'value') || typeof sizeDesc.value !== 'number' || !NumberIsSafeInteger(sizeDesc.value) || ObjectIs(sizeDesc.value, -0) || sizeDesc.value < 0 ||
      !resistDesc || !ObjectHasOwn(resistDesc, 'value') || typeof resistDesc.value !== 'boolean') return { ok: false, abortCount: 0 };
  const expectedSize = sizeDesc.value;
  const listenerProto = nodeEventInternals.listenerProto;
  if (listenerProto === undefined || !validatePrototypeSnapshot(listenerProto, ObjectPrototype, nodeEventInternals.listenerProtoSnapshot)) {
    return { ok: false, abortCount: 0 };
  }
  const nextHeadDesc = ObjectGetOwnPropertyDescriptor(entry, 'next');
  let prev: object = entry;
  let node: unknown = nextHeadDesc && ObjectHasOwn(nextHeadDesc, 'value') ? nextHeadDesc.value : undefined;
  let hops = 0;
  while (node !== undefined) {
    if (++hops > 1024 || typeof node !== 'object' || node === null) return { ok: false, abortCount: 0 };
    if (nativeIsProxy && nativeIsProxy(node)) return { ok: false, abortCount: 0 };
    if (ObjectGetPrototypeOf(node) !== listenerProto) return { ok: false, abortCount: 0 };
    if (!validateExactOwnDataKeys(node, NODE_LISTENER_KEYS, 5)) return { ok: false, abortCount: 0 };
    const prevDesc = ObjectGetOwnPropertyDescriptor(node, 'previous');
    const flagsDesc = ObjectGetOwnPropertyDescriptor(node, 'flags');
    if (!prevDesc || !ObjectHasOwn(prevDesc, 'value') || prevDesc.value !== prev ||
        !flagsDesc || !ObjectHasOwn(flagsDesc, 'value') || typeof flagsDesc.value !== 'number' || !NumberIsSafeInteger(flagsDesc.value) || ObjectIs(flagsDesc.value, -0)) {
      return { ok: false, abortCount: 0 };
    }
    if (nodeEventInternals.listenerWeakGet && ReflectApply(nodeEventInternals.listenerWeakGet, node, []) === true) {
      return { ok: false, abortCount: 0 };
    }
    prev = node;
    const nextDesc = ObjectGetOwnPropertyDescriptor(node, 'next');
    node = nextDesc && ObjectHasOwn(nextDesc, 'value') ? nextDesc.value : undefined;
  }
  return hops === expectedSize ? { ok: true, abortCount: expectedSize } : { ok: false, abortCount: 0 };
}

function isObjectPrototypeCleanForNodeSymbols(): boolean {
  if (ObjectGetPrototypeOf(ObjectPrototype) !== null) return false;
  const protectedSyms = nodeEventInternals.protectedProtoSymbols;
  if (!protectedSyms) return true;
  let clean = true;
  setForEach(protectedSyms as Set<symbol>, (sym) => {
    if (!clean) return;
    if (ObjectGetOwnPropertyDescriptor(ObjectPrototype, sym) !== undefined) clean = false;
  });
  return clean;
}

function inspectSignalInternal(
  signal: AbortSignal | undefined,
  depth: number,
  inStack: Set<object>,
  validated: Set<object>,
  checkAddCapacity: boolean,
): { ok: true; aborted: boolean } | { ok: false } {
  if (signal === undefined) return { ok: true, aborted: false };
  if (depth > 4 || typeof signal !== 'object' || signal === null) return { ok: false };
  if (setHas(inStack, signal)) return { ok: false };
  if (depth > 0 && !checkAddCapacity && setHas(validated, signal)) {
    try {
      const cachedAborted = ReflectApply(abortSignalAborted, signal, []);
      return typeof cachedAborted === 'boolean' ? { ok: true, aborted: cachedAborted } : { ok: false };
    } catch { return { ok: false }; }
  }
  setAdd(inStack, signal);
  try {
    if (nativeIsProxy) {
      let current: object | null = signal;
      let hops = 0;
      while (current !== null) {
        if (hops++ > 8 || nativeIsProxy(current)) return { ok: false };
        current = ObjectGetPrototypeOf(current);
      }
    }
    if (!validatePrototypeSnapshot(nativeSignalPrototype, nativeEventTargetPrototype, abortSignalProtoSnapshot)) return { ok: false };
    if (!validatePrototypeSnapshot(nativeEventTargetPrototype, ObjectPrototype, eventTargetProtoSnapshot)) return { ok: false };
    if (nodeEventInternals.hasNodeSymbols && !isObjectPrototypeCleanForNodeSymbols()) return { ok: false };
    if (ObjectGetPrototypeOf(signal) !== nativeSignalPrototype) return { ok: false };
    if (!nativeIsProxy) {
      nativeSignalAny?.(singleElementIterable(signal));
    }
    const keys = ReflectOwnKeys(signal);
    let abortCount = 0;
    let eventsUndefinedNonWritable = false;
    let maxListeners: number | undefined;
    let isComposite: boolean | undefined;
    let hasEvents = false;
    let hasHandlers = false;
    let hasMaxListeners = false;
    let hasMaxListenersWarned = false;
    let hasAborted = false;
    let hasReason = false;
    let hasComposite = false;
    let hasSourceSignals = false;
    let sourceSignalCount = 0;
    let hasResultWeakRef = false;
    let hasFollowing = false;
    for (let i = 0; i < keys.length; i++) {
      const kd = ObjectGetOwnPropertyDescriptor(keys, i);
      if (!kd || !ObjectHasOwn(kd, 'value')) return { ok: false };
      const key = kd.value as string | symbol;
      // Reject all own string properties on AbortSignal instances.
      if (typeof key !== 'symbol') return { ok: false };
      if (!nodeEventInternals.hasNodeSymbols || !nodeEventInternals.allowedSignalSymbols || !setHas(nodeEventInternals.allowedSignalSymbols as Set<symbol>, key)) {
        return { ok: false };
      }
      const desc = ObjectGetOwnPropertyDescriptor(signal, key);
      if (!desc || !ObjectHasOwn(desc, 'value')) return { ok: false };
      if (nativeIsProxy && typeof desc.value === 'object' && desc.value !== null && nativeIsProxy(desc.value)) return { ok: false };
      if (key === nodeEventInternals.kEvents) {
        hasEvents = true;
        if (desc.value === undefined && desc.writable !== true) eventsUndefinedNonWritable = true;
        const mapCheck = validateNodeEventMap(desc.value, true);
        if (!mapCheck.ok) return { ok: false };
        abortCount = mapCheck.abortCount;
      } else if (key === nodeEventInternals.kHandlers) {
        hasHandlers = true;
        if (!validateNodeEventMap(desc.value, false).ok) return { ok: false };
      } else if (key === nodeEventInternals.kMaxListeners) {
        hasMaxListeners = true;
        if (typeof desc.value !== 'number' || !NumberIsSafeInteger(desc.value) || ObjectIs(desc.value, -0) || desc.value < 0) return { ok: false };
        maxListeners = desc.value;
      } else if (key === nodeEventInternals.kMaxListenersWarned) {
        hasMaxListenersWarned = true;
        if (typeof desc.value !== 'boolean') return { ok: false };
      } else if (key === nodeEventInternals.kAborted) {
        hasAborted = true;
        if (typeof desc.value !== 'boolean') return { ok: false };
      } else if (key === nodeEventInternals.kComposite) {
        hasComposite = true;
        if (typeof desc.value !== 'boolean') return { ok: false };
        isComposite = desc.value;
      } else if (key === nodeEventInternals.kFollowing) {
        if (typeof desc.value !== 'boolean') return { ok: false };
        hasFollowing = true;
      } else if (key === nodeEventInternals.kTimeout) {
        if (typeof desc.value !== 'boolean') return { ok: false };
      } else if (key === nodeEventInternals.kDependantSignals) {
        if (!validateSafeWeakRefSet(desc.value, false, depth, inStack, validated).ok) return { ok: false };
      } else if (key === nodeEventInternals.kSourceSignals) {
        if (desc.value !== undefined) {
          const srcCheck = validateSafeWeakRefSet(desc.value, true, depth, inStack, validated);
          if (!srcCheck.ok) return { ok: false };
          hasSourceSignals = true;
          sourceSignalCount = srcCheck.count;
        }
      } else if (key === nodeEventInternals.kResultSignalWeakRef) {
        if (desc.value !== undefined) {
          const ref = validateSafeWeakRef(desc.value);
          if (!ref.ok || ref.target !== signal) return { ok: false };
          hasResultWeakRef = true;
        }
      } else if (key === nodeEventInternals.kReason) {
        hasReason = true;
      } else {
        return { ok: false };
      }
    }
    const aborted = ReflectApply(abortSignalAborted, signal, []);
    if (typeof aborted !== 'boolean') return { ok: false };
    if (nodeEventInternals.hasNodeSymbols) {
      if (!hasEvents || !hasHandlers || !hasMaxListeners || !hasMaxListenersWarned || !hasAborted || !hasReason || !hasComposite) {
        return { ok: false };
      }
      if (isComposite === true) {
        const resultWeakRefOk = hasResultWeakRef
          ? nodeEventInternals.compositeResultWeakRefAllowed === true
          : nodeEventInternals.compositeResultWeakRefRequired !== true;
        const followingOk = hasFollowing
          ? nodeEventInternals.compositeFollowingAllowed === true
          : nodeEventInternals.compositeFollowingRequired !== true;
        const matchesLiveNonEmpty = sourceSignalCount > 0 && resultWeakRefOk && followingOk;
        const matchesEmpty = sourceSignalCount === 0 && !hasResultWeakRef && !hasFollowing;
        if (aborted) {
          const validAbortedComposite =
            matchesLiveNonEmpty ||
            (!hasResultWeakRef && !hasFollowing);
          if (!validAbortedComposite) return { ok: false };
        } else {
          const validLiveComposite = matchesLiveNonEmpty || matchesEmpty;
          if (!validLiveComposite) return { ok: false };
        }
      } else if (hasSourceSignals || hasResultWeakRef || hasFollowing) {
        return { ok: false };
      }
    }
    if (depth === 0 && checkAddCapacity && !aborted) {
      if (eventsUndefinedNonWritable || abortCount >= 1024) return { ok: false };
      if (maxListeners !== undefined && maxListeners > 0 && abortCount + 1 > maxListeners) return { ok: false };
    }
    setAdd(validated, signal);
    return { ok: true, aborted };
  } catch { return { ok: false }; }
  finally { setDelete(inStack, signal); }
}

function inspectSignal(signal?: AbortSignal, checkAddCapacity = true): { ok: true; aborted: boolean } | { ok: false } {
  return inspectSignalInternal(signal, 0, new NativeSet<object>(), new NativeSet<object>(), checkAddCapacity);
}

function hexNibble(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x37;
  if (code >= 0x61 && code <= 0x66) return code - 0x57;
  return -1;
}

function copyStrictFrameBytes(bytes: unknown, maxBytes: number): Uint8Array<ArrayBuffer> | null {
  if (!bytes || typeof bytes !== 'object') return null;
  let tag: unknown;
  try { tag = ReflectApply(typedArrayToStringTagGet, bytes, []); } catch { return null; }
  if (tag !== 'Uint8Array') return null;
  let byteLength: number;
  let byteOffset: number;
  let buffer: ArrayBufferLike;
  let backingLen: number;
  try {
    byteLength = ReflectApply(typedArrayByteLengthGet, bytes, []) as number;
    byteOffset = ReflectApply(typedArrayByteOffsetGet, bytes, []) as number;
    buffer = ReflectApply(typedArrayBufferGet, bytes, []) as ArrayBufferLike;
    backingLen = ReflectApply(arrayBufferByteLengthGet, buffer, []) as number;
    typedArrayIndexOf(bytes as Uint8Array, 0, byteLength);
  } catch { return null; }
  if (
    typeof byteLength !== 'number' || !NumberIsSafeInteger(byteLength) || byteLength < 0 || byteLength > maxBytes ||
    typeof byteOffset !== 'number' || !NumberIsSafeInteger(byteOffset) || byteOffset < 0 ||
    typeof backingLen !== 'number' || !NumberIsSafeInteger(backingLen) || byteOffset + byteLength > backingLen
  ) return null;
  let view: DataView;
  try { view = new NativeDataView(buffer, byteOffset, byteLength); } catch { return null; }
  const copy = new NativeUint8Array(byteLength);
  const copyBuf = ReflectApply(typedArrayBufferGet, copy, []) as ArrayBuffer;
  const outView = new NativeDataView(copyBuf, 0, byteLength);
  for (let i = 0; i < byteLength; i++) dataViewSetUint8(outView, i, dataViewGetUint8(view, i));
  return copy;
}

function parseStrictJsonText(source: string): unknown {
  const len = source.length;
  let index = 0;
  let nodes = 0;
  const skipWs = (): void => {
    while (index < len) {
      const c = stringCharCodeAt(source, index);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) index++;
      else break;
    }
  };
  const parseString = (): string => {
    index++;
    let out = '';
    let start = index;
    while (index < len) {
      const c = stringCharCodeAt(source, index++);
      if (c < 0x20) throw new ErrorCtor();
      if (c === 0x22) {
        if (index - 1 > start) out += stringSlice(source, start, index - 1);
        return out;
      }
      if (c === 0x5c) {
        if (index - 1 > start) out += stringSlice(source, start, index - 1);
        if (index >= len) throw new ErrorCtor();
        const esc = stringCharCodeAt(source, index++);
        if (esc === 0x22) out += '"';
        else if (esc === 0x5c) out += '\\';
        else if (esc === 0x2f) out += '/';
        else if (esc === 0x62) out += '\b';
        else if (esc === 0x66) out += '\f';
        else if (esc === 0x6e) out += '\n';
        else if (esc === 0x72) out += '\r';
        else if (esc === 0x74) out += '\t';
        else if (esc === 0x75) {
          if (index + 4 > len) throw new ErrorCtor();
          const h0 = hexNibble(stringCharCodeAt(source, index));
          const h1 = hexNibble(stringCharCodeAt(source, index + 1));
          const h2 = hexNibble(stringCharCodeAt(source, index + 2));
          const h3 = hexNibble(stringCharCodeAt(source, index + 3));
          if (h0 < 0 || h1 < 0 || h2 < 0 || h3 < 0) throw new ErrorCtor();
          index += 4;
          out += stringFromCharCode((h0 << 12) | (h1 << 8) | (h2 << 4) | h3);
        } else throw new ErrorCtor();
        start = index;
      }
    }
    throw new ErrorCtor();
  };
  const expectWord = (word: string): void => {
    const wlen = word.length;
    if (index + wlen > len) throw new ErrorCtor();
    for (let i = 0; i < wlen; i++) if (stringCharCodeAt(source, index + i) !== stringCharCodeAt(word, i)) throw new ErrorCtor();
    index += wlen;
  };
  const parseValue = (depth: number): unknown => {
    if (depth > 6 || ++nodes > 50_000) throw new ErrorCtor();
    skipWs();
    if (index >= len) throw new ErrorCtor();
    const c = stringCharCodeAt(source, index);
    if (c === 0x22) return parseString();
    if (c === 0x74) { expectWord('true'); return true; }
    if (c === 0x66) { expectWord('false'); return false; }
    if (c === 0x6e) { expectWord('null'); return null; }
    if (c === 0x5b) {
      index++; skipWs();
      const items: unknown[] = [];
      if (index < len && stringCharCodeAt(source, index) === 0x5d) { index++; return items; }
      let count = 0;
      for (;;) {
        defineElement(items, count++, parseValue(depth + 1));
        skipWs();
        if (index >= len) throw new ErrorCtor();
        const sep = stringCharCodeAt(source, index++);
        if (sep === 0x5d) return items;
        if (sep !== 0x2c || count >= 256) throw new ErrorCtor();
      }
    }
    if (c === 0x7b) {
      index++; skipWs();
      const obj = ObjectCreate(null) as Record<string, unknown>;
      if (index < len && stringCharCodeAt(source, index) === 0x7d) { index++; return obj; }
      for (let count = 0; ; count++) {
        skipWs();
        if (count >= 32 || index >= len || stringCharCodeAt(source, index) !== 0x22) throw new ErrorCtor();
        const key = parseString();
        if (ObjectHasOwn(obj, key) || key === '__proto__' || key === 'constructor' || key === 'prototype') throw new ErrorCtor();
        skipWs();
        if (index >= len || stringCharCodeAt(source, index++) !== 0x3a) throw new ErrorCtor();
        ObjectDefineProperty(obj, key, dataDescriptor(parseValue(depth + 1)));
        skipWs();
        if (index >= len) throw new ErrorCtor();
        const sep = stringCharCodeAt(source, index++);
        if (sep === 0x7d) return obj;
        if (sep !== 0x2c) throw new ErrorCtor();
      }
    }
    if (c === 0x30) {
      index++;
      if (index < len) {
        const next = stringCharCodeAt(source, index);
        if (next >= 0x30 && next <= 0x39) throw new ErrorCtor();
      }
      return 0;
    }
    if (c >= 0x31 && c <= 0x39) {
      let acc = c - 0x30, digits = 1;
      index++;
      while (index < len) {
        const d = stringCharCodeAt(source, index);
        if (d < 0x30 || d > 0x39) break;
        digits++;
        const digit = d - 0x30;
        if (digits > 16 || acc > 900719925474099 || (acc === 900719925474099 && digit > 1)) throw new ErrorCtor();
        acc = acc * 10 + digit;
        index++;
      }
      if (!NumberIsSafeInteger(acc)) throw new ErrorCtor();
      return acc;
    }
    throw new ErrorCtor();
  };
  const value = parseValue(0);
  skipWs();
  if (index !== len) throw new ErrorCtor();
  return value;
}

function quoteJsonString(value: string): string {
  let out = '"';
  let start = 0;
  const len = value.length;
  for (let i = 0; i < len; i++) {
    const c = stringCharCodeAt(value, i);
    if (c >= 0xd800 && c <= 0xdfff) {
      if (c <= 0xdbff && i + 1 < len) {
        const next = stringCharCodeAt(value, i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          i++;
          continue;
        }
      }
      if (i > start) out += stringSlice(value, start, i);
      out += '\\u' +
        HEX_CHARS[(c >>> 12) & 0x0f]! +
        HEX_CHARS[(c >>> 8) & 0x0f]! +
        HEX_CHARS[(c >>> 4) & 0x0f]! +
        HEX_CHARS[c & 0x0f]!;
      start = i + 1;
    } else if (c === 0x22 || c === 0x5c || c < 0x20) {
      if (i > start) out += stringSlice(value, start, i);
      if (c === 0x22) out += '\\"';
      else if (c === 0x5c) out += '\\\\';
      else if (c === 0x08) out += '\\b';
      else if (c === 0x0c) out += '\\f';
      else if (c === 0x0a) out += '\\n';
      else if (c === 0x0d) out += '\\r';
      else if (c === 0x09) out += '\\t';
      else out += '\\u00' + HEX_CHARS[(c >>> 4) & 0x0f]! + HEX_CHARS[c & 0x0f]!;
      start = i + 1;
    }
  }
  if (start < len) out += stringSlice(value, start, len);
  return out + '"';
}

function serializeStrictJson(value: unknown, depth = 0): string {
  if (depth > 8) throw new ErrorCtor();
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!NumberIsSafeInteger(value) || ObjectIs(value, -0)) throw new ErrorCtor();
    return StringCtor(value);
  }
  if (typeof value === 'string') return quoteJsonString(value);
  if (typeof value !== 'object') throw new ErrorCtor();
  if (ArrayIsArray(value)) {
    if (ObjectGetPrototypeOf(value) !== ArrayPrototype) throw new ErrorCtor();
    let out = '[';
    for (let i = 0; i < value.length; i++) {
      const d = ObjectGetOwnPropertyDescriptor(value, i);
      if (!d || d.enumerable !== true || !ObjectHasOwn(d, 'value')) throw new ErrorCtor();
      if (i > 0) out += ',';
      out += serializeStrictJson(d.value, depth + 1);
    }
    return out + ']';
  }
  const proto = ObjectGetPrototypeOf(value);
  if (proto !== ObjectPrototype && proto !== null) throw new ErrorCtor();
  const keys = ReflectOwnKeys(value);
  let out = '{';
  for (let i = 0; i < keys.length; i++) {
    const kd = ObjectGetOwnPropertyDescriptor(keys, i);
    if (!kd || !ObjectHasOwn(kd, 'value') || typeof kd.value !== 'string') throw new ErrorCtor();
    const k = kd.value;
    const d = ObjectGetOwnPropertyDescriptor(value, k);
    if (!d || d.enumerable !== true || !ObjectHasOwn(d, 'value')) throw new ErrorCtor();
    if (i > 0) out += ',';
    out += quoteJsonString(k) + ':' + serializeStrictJson(d.value, depth + 1);
  }
  return out + '}';
}

function serializeEventFrame(event: NostrAdEvent): string {
  let tags = '[';
  for (let i = 0; i < event.tags.length; i++) {
    if (i > 0) tags += ',';
    const row = event.tags[i]!;
    tags += '[';
    for (let j = 0; j < row.length; j++) {
      if (j > 0) tags += ',';
      tags += quoteJsonString(row[j]!);
    }
    tags += ']';
  }
  tags += ']';
  return '["EVENT",{"id":' + quoteJsonString(event.id) +
    ',"pubkey":' + quoteJsonString(event.pubkey) +
    ',"created_at":' + StringCtor(event.created_at) +
    ',"kind":' + StringCtor(event.kind) +
    ',"tags":' + tags +
    ',"content":' + quoteJsonString(event.content) +
    ',"sig":' + quoteJsonString(event.sig) + '}]';
}

export const MAX_RELAYS = 4, MAX_SUBSCRIPTIONS_PER_RELAY = 4, MAX_OUTBOUND_QUEUED_EVENTS = 32;
export interface RelaySocket { send(frame: string): void; close(): void | Promise<void>; }
export interface RelayHandlers { message(bytes: Uint8Array): void; closed(): void; }
export interface RelayConnector {
  /** The caller provides approved relay IDs. Implementations must honor transport policy and never fall back. */
  connect(relayId: string, handlers: RelayHandlers, signal: AbortSignal): Promise<RelaySocket>;
}
export interface RelayPoolOptions {
  readonly relayIds: readonly string[]; readonly connector: RelayConnector;
  readonly nowSeconds: () => bigint | null; readonly nowMs?: () => number; readonly random?: () => number;
  readonly ackTimeoutMs?: number;
}
export interface OrderFilter {readonly since: number; readonly limit: number;}
export interface RelayPublishOutcome {readonly relayId: string; readonly eventId: string; readonly status: 'accepted' | 'rejected' | 'unknown';}
interface Subscription {readonly id:string; readonly filter:OrderFilter; readonly listener:(orders:readonly OrderAdvertisement[])=>void;}
interface PendingAck {readonly finish:(status:RelayPublishOutcome['status'])=>void;}
interface CapturedSocket {
  readonly raw: RelaySocket;
  readonly send: RelaySocket['send'];
  readonly close: RelaySocket['close'];
}
interface Connection {
  readonly id:string; controller:AbortController; socket:CapturedSocket|undefined;
  pending:Promise<void>|undefined; stopped:boolean; unsafe:boolean; draining:boolean; attempts:number; stableAt:number|null;
  drain:Promise<void>|undefined;
  retry:ReturnType<typeof setTimeout>|undefined; tokens:number; tokenAt:number; overloadWindow:number; overloads:number;
  connectTimer:ReturnType<typeof setTimeout>|undefined;
  readonly acks:Map<string,PendingAck>;
}
interface CapturedOptions {
  readonly connector: RelayConnector;
  readonly connectFn: RelayConnector['connect'];
  readonly nowSeconds: () => bigint | null;
  readonly nowMs: () => number;
  readonly random: () => number;
  readonly ackTimeoutMs: number;
}
const failure = (code:'INVALID_INPUT'|'LIMIT_EXCEEDED'|'CANCELLED'|'UNAVAILABLE'):RelayResult<never> => ObjectFreeze({ok:false,code});
const OPTION_ALLOWED = new NativeSet<string>(['relayIds', 'connector', 'nowSeconds', 'nowMs', 'random', 'ackTimeoutMs']);

export class RelayPool {
  readonly #options:CapturedOptions;
  readonly #connections=new NativeMap<string,Connection>();
  readonly #subscriptions=new NativeMap<string,Subscription>();
  readonly #book=new AdvertisementBook();
  readonly #publications=new NativeSet<object>();
  #sequence=0; #disposed=false; #lastTime=NEGATIVE_INFINITY;
  #disposal:Promise<void>|undefined;
  constructor(options:RelayPoolOptions) {
    if (typeof options !== 'object' || options === null || ArrayIsArray(options)) throw new ErrorCtor('Invalid local relay configuration.');
    const proto = ObjectGetPrototypeOf(options);
    if (proto !== ObjectPrototype && proto !== null) throw new ErrorCtor('Invalid local relay configuration.');
    const optKeys = ReflectOwnKeys(options);
    for (let i = 0; i < optKeys.length; i++) {
      const kd = ObjectGetOwnPropertyDescriptor(optKeys, i);
      if (!kd || !ObjectHasOwn(kd, 'value') || typeof kd.value !== 'string' || !setHas(OPTION_ALLOWED, kd.value)) {
        throw new ErrorCtor('Invalid local relay configuration.');
      }
    }
    const readOpt = (key: string): { present: boolean; value: unknown } => {
      const d = ObjectGetOwnPropertyDescriptor(options, key);
      if (d === undefined) return { present: false, value: undefined };
      if (d.enumerable !== true || !ObjectHasOwn(d, 'value')) throw new ErrorCtor('Invalid local relay configuration.');
      return { present: true, value: d.value };
    };
    const relayIdsOpt = readOpt('relayIds');
    const connectorOpt = readOpt('connector');
    const nowSecondsOpt = readOpt('nowSeconds');
    const nowMsOpt = readOpt('nowMs');
    const randomOpt = readOpt('random');
    const ackTimeoutOpt = readOpt('ackTimeoutMs');
    const relayIds = relayIdsOpt.value;
    if (!relayIdsOpt.present || !ArrayIsArray(relayIds) || ObjectGetPrototypeOf(relayIds) !== ArrayPrototype) {
      throw new ErrorCtor('Invalid local relay configuration.');
    }
    const lenDesc = ObjectGetOwnPropertyDescriptor(relayIds, 'length');
    if (!lenDesc || !ObjectHasOwn(lenDesc, 'value') || typeof lenDesc.value !== 'number' || !NumberIsSafeInteger(lenDesc.value) || ObjectIs(lenDesc.value, -0) || lenDesc.value < 0 || lenDesc.value > MAX_RELAYS) {
      throw new ErrorCtor('Invalid local relay configuration.');
    }
    const relayCount = lenDesc.value;
    if (ReflectOwnKeys(relayIds).length !== relayCount + 1) throw new ErrorCtor('Invalid local relay configuration.');
    const seenIds = new NativeSet<string>();
    const copiedIds = ObjectCreate(null) as Record<number, string>;
    for (let i = 0; i < relayCount; i++) {
      const d = ObjectGetOwnPropertyDescriptor(relayIds, i);
      if (!d || d.enumerable !== true || !ObjectHasOwn(d, 'value') || typeof d.value !== 'string' || !regexpTest(RELAY_ID_RE, d.value) || setHas(seenIds, d.value)) {
        throw new ErrorCtor('Invalid local relay configuration.');
      }
      setAdd(seenIds, d.value);
      copiedIds[i] = d.value;
    }
    const connector = connectorOpt.value;
    if (!connectorOpt.present || typeof connector !== 'object' || connector === null) {
      throw new ErrorCtor('Invalid local relay configuration.');
    }
    let connectFn: unknown;
    try { connectFn = (connector as RelayConnector).connect; } catch { throw new ErrorCtor('Invalid local relay configuration.'); }
    if (typeof connectFn !== 'function') {
      throw new ErrorCtor('Invalid local relay configuration.');
    }
    if (!nowSecondsOpt.present || typeof nowSecondsOpt.value !== 'function') {
      throw new ErrorCtor('Invalid local relay configuration.');
    }
    if (nowMsOpt.present && nowMsOpt.value !== undefined && typeof nowMsOpt.value !== 'function') {
      throw new ErrorCtor('Invalid local relay configuration.');
    }
    if (randomOpt.present && randomOpt.value !== undefined && typeof randomOpt.value !== 'function') {
      throw new ErrorCtor('Invalid local relay configuration.');
    }
    const ackTimeoutRaw = ackTimeoutOpt.present ? ackTimeoutOpt.value : undefined;
    if (ackTimeoutRaw !== undefined && (typeof ackTimeoutRaw !== 'number' || !NumberIsSafeInteger(ackTimeoutRaw) || ObjectIs(ackTimeoutRaw, -0) || ackTimeoutRaw < 1 || ackTimeoutRaw > 30000)) {
      throw new ErrorCtor('Invalid local relay configuration.');
    }
    this.#options = ObjectFreeze({
      connector: connector as RelayConnector,
      connectFn: connectFn as RelayConnector['connect'],
      nowSeconds: nowSecondsOpt.value as () => bigint | null,
      nowMs: (nowMsOpt.value as (() => number) | undefined) ?? (() => {
        if (!nativePerfNow) throw new ErrorCtor('Clock unavailable.');
        return nativePerfNow();
      }),
      random: (randomOpt.value as (() => number) | undefined) ?? MathRandom,
      ackTimeoutMs: (ackTimeoutRaw as number | undefined) ?? 10000,
    });
    for (let i = 0; i < relayCount; i++) {
      const id = copiedIds[i]!;
      mapSet(this.#connections, id, {
        id, controller: new NativeAbortController(), socket: undefined, pending: undefined,
        stopped: false, unsafe: false, draining: false, drain: undefined, attempts: 0, stableAt: null,
        retry: undefined, connectTimer: undefined, tokens: 20, tokenAt: 0, overloadWindow: -1, overloads: 0,
        acks: new NativeMap(),
      });
    }
  }
  #time():number {
    const time=ReflectApply(this.#options.nowMs, undefined, []);
    if(typeof time!=='number'||!NumberIsFinite(time)||ObjectIs(time,-0)||time<0||time<this.#lastTime) throw new ErrorCtor('Clock unavailable.');
    this.#lastTime=time;return time;
  }
  #nowSeconds(): bigint | null {
    const now = ReflectApply(this.#options.nowSeconds, undefined, []);
    if (now === null) return null;
    if (typeof now !== 'bigint' || now < 0n) throw new ErrorCtor('Clock unavailable.');
    return now;
  }
  #wanted():boolean {return !this.#disposed&&(ReflectApply(mapSizeGet,this.#subscriptions,[]) as number)>0;}
  #req(subscription:Subscription):string {
    return '["REQ",' + quoteJsonString(subscription.id) + ',{"kinds":[30078],"since":' + StringCtor(subscription.filter.since) + ',"limit":' + StringCtor(subscription.filter.limit) + '}]';
  }
  #send(connection:Connection,frame:string):boolean {
    const sock = connection.socket;
    if(!sock||connection.draining||connection.stopped||this.#disposed)return false;
    try{ReflectApply(sock.send, sock.raw, [frame]);return true;}catch{void this.#stop(connection,true);return false;}
  }
  #open(connection:Connection):void {
    if(!this.#wanted()||connection.pending||connection.draining||connection.socket||connection.stopped||connection.unsafe)return;
    connection.controller=new NativeAbortController();
    connection.stableAt=null;
    const controller=connection.controller;
    const signal = ReflectApply(abortControllerSignalGet, controller, []) as AbortSignal;
    connection.connectTimer=setTimeout(()=>{if(connection.controller===controller)void this.#stop(connection,true);},30000);
    let resolveWork!: () => void;
    const work = new NativePromise<void>((resolve) => { resolveWork = resolve; });
    connection.pending = work;
    void (async () => {
      try {
        let rawSocket: unknown;
        try{
          rawSocket=await ReflectApply(this.#options.connectFn, this.#options.connector, [connection.id,{message:(bytes:Uint8Array)=>{
            if(controller!==connection.controller||(ReflectApply(abortSignalAborted, signal, []) as boolean)||!connection.socket)return;
            this.#receive(connection,bytes);
          },closed:()=>{if(controller===connection.controller)void this.#stop(connection,true);}},signal]);
        }catch{
          if(connection.pending===work)connection.pending=undefined;
          if(!(ReflectApply(abortSignalAborted, signal, []) as boolean))this.#retry(connection);
          return;
        }
        let sendFn: unknown;
        let closeFn: unknown;
        let socketValid = false;
        if (typeof rawSocket === 'object' && rawSocket !== null) {
          try { closeFn = (rawSocket as RelaySocket).close; } catch { closeFn = undefined; }
          try { sendFn = (rawSocket as RelaySocket).send; } catch { sendFn = undefined; }
          socketValid = typeof sendFn === 'function' && typeof closeFn === 'function';
        }
        if (!socketValid) {
          if (typeof closeFn === 'function' && typeof rawSocket === 'object' && rawSocket !== null) {
            try { await ReflectApply(closeFn as RelaySocket['close'], rawSocket as RelaySocket, []); }
            catch { connection.unsafe = true; connection.stopped = true; return; }
          }
          if (connection.pending === work) connection.pending = undefined;
          if (!(ReflectApply(abortSignalAborted, signal, []) as boolean) && !connection.draining) this.#retry(connection);
          return;
        }
        const captured: CapturedSocket = ObjectFreeze({
          raw: rawSocket as RelaySocket,
          send: sendFn as RelaySocket['send'],
          close: closeFn as RelaySocket['close'],
        });
        if((ReflectApply(abortSignalAborted, signal, []) as boolean)||!this.#wanted()||connection.draining){
          // A connector ignoring abort remains physically owned until its eventual socket drains.
          try{await ReflectApply(captured.close, captured.raw, []);}catch{connection.unsafe=true;connection.stopped=true;}
          return;
        }
        connection.socket=captured;connection.stableAt=this.#time();connection.tokenAt=connection.stableAt;connection.tokens=20;
        mapForEach(this.#subscriptions, (subscription) => { this.#send(connection,this.#req(subscription)); });
      } catch {
        connection.stopped = true;
        void this.#stop(connection, false);
      } finally {
        if(connection.controller===controller&&connection.connectTimer!==undefined){
          clearTimeout(connection.connectTimer);
          connection.connectTimer=undefined;
        }
        if(connection.pending===work)connection.pending=undefined;
        resolveWork();
      }
    })();
  }
  #retry(connection:Connection):void {
    if(!this.#wanted()||connection.stopped||connection.unsafe||connection.retry!==undefined||connection.attempts>=6)return;
    let sample:number;
    try{sample=ReflectApply(this.#options.random, undefined, []);if(typeof sample!=='number'||!NumberIsFinite(sample)||sample<0||sample>=1)throw new ErrorCtor();}catch{connection.stopped=true;return;}
    const delay=MathFloor(MathMin(30000,1000*2**connection.attempts)*sample);connection.attempts++;
    connection.retry=setTimeout(()=>{connection.retry=undefined;this.#open(connection);},delay);
  }
  #stop(connection:Connection,reconnect:boolean):Promise<void> {
    if(connection.draining)return connection.drain??new NativePromise<void>((resolve)=>resolve());
    connection.draining=true;
    let resolveDrain!: () => void;
    const draining = new NativePromise<void>((resolve) => { resolveDrain = resolve; });
    connection.drain = draining;
    try { abortControllerAbort(connection.controller); } catch { /* Best-effort abort. */ }
    if(connection.connectTimer!==undefined)clearTimeout(connection.connectTimer);connection.connectTimer=undefined;
    if(connection.retry!==undefined)clearTimeout(connection.retry);connection.retry=undefined;
    const pendingAcks = ObjectCreate(null) as Record<number, PendingAck>;
    let pendingAckCount = 0;
    mapForEach(connection.acks, (ack) => { pendingAcks[pendingAckCount++] = ack; });
    for(let i=0;i<pendingAckCount;i++) pendingAcks[i]!.finish('unknown');
    const pending=connection.pending,socket=connection.socket,establishedAt=connection.stableAt;
    connection.socket=undefined;connection.stableAt=null;
    // Only actual, continuously established socket uptime can replenish the reconnect budget.
    // Waiting for a connection (including a timed-out one) is not a stable connection.
    if(reconnect&&socket&&establishedAt!==null){try{if(this.#time()-establishedAt>=60000)connection.attempts=0;}catch{connection.stopped=true;}}
    void (async () => {
      try{if(socket)await ReflectApply(socket.close, socket.raw, []);if(pending)await pending;}
      catch{connection.stopped=true;connection.unsafe=true;}
      finally{
        connection.draining=false;connection.drain=undefined;
        if(reconnect)this.#retry(connection);else if(this.#wanted())this.#open(connection);
        resolveDrain();
      }
    })();
    return draining;
  }
  #admit(connection:Connection):boolean {
    const now=this.#time();
    connection.tokens=MathMin(20,connection.tokens+(now-connection.tokenAt)*.002);connection.tokenAt=now;
    if(connection.tokens>=1){connection.tokens--;return true;}
    const window=MathFloor(now/10000);
    if(window!==connection.overloadWindow){connection.overloads=window===connection.overloadWindow+1?connection.overloads+1:1;connection.overloadWindow=window;}
    if(connection.overloads>=3)void this.#stop(connection,true);
    return false;
  }
  #receive(connection:Connection,bytes:Uint8Array):void {
    if(this.#disposed||connection.draining||connection.stopped)return;
    const copy = copyStrictFrameBytes(bytes, MAX_EVENT_BYTES);
    if (copy === null) { void this.#stop(connection,true); return; }
    try{
      if(!this.#admit(connection))return;
      const decodedText = utf8Decode(utf8Decoder, copy);
      if (decodedText.length > 0 && stringCharCodeAt(decodedText, 0) === 0xfeff) return;
      const frame = parseStrictJsonText(decodedText);
      if(!ArrayIsArray(frame))return;
      if(frame[0]==='OK'&&frame.length===4&&typeof frame[1]==='string'&&typeof frame[2]==='boolean'&&typeof frame[3]==='string'){
        mapGet(connection.acks, frame[1])?.finish(frame[2]?'accepted':'rejected');return;
      }
      if(frame[0]!=='EVENT'||frame.length!==3||typeof frame[1]!=='string'||!mapHas(this.#subscriptions, frame[1]))return;
      const subId = frame[1];
      const eventBytes = utf8Encode(utf8Encoder, serializeStrictJson(frame[2]));
      let result: RelayResult<unknown>;
      try {
        const ingestNow = this.#nowSeconds();
        if (this.#disposed || connection.draining || connection.stopped || !mapHas(this.#subscriptions, subId)) return;
        result = this.#book.ingest(eventBytes, ingestNow);
      } finally {
        try { typedArrayFill(eventBytes, 0); } catch { /* Best-effort cleanup. */ }
      }
      if(!result.ok||result.value==='duplicate'||result.value==='stale')return;
      const snapNow = this.#nowSeconds();
      if(this.#disposed)return;
      const snapshot=this.#book.snapshot(snapNow);
      const subs = ObjectCreate(null) as Record<number, Subscription>;
      let subCount = 0;
      mapForEach(this.#subscriptions, (subscription) => { subs[subCount++] = subscription; });
      for(let i=0;i<subCount;i++){
        const subscription = subs[i]!;
        if(this.#disposed)break;
        if(!mapHas(this.#subscriptions, subscription.id))continue;
        const matched: OrderAdvertisement[] = [];
        for (let j = 0; j < snapshot.length; j++) {
          const item = snapshot[j]!;
          if (item.value.event.created_at >= subscription.filter.since) defineElement(matched, matched.length, item);
        }
        const start = matched.length > subscription.filter.limit ? matched.length - subscription.filter.limit : 0;
        const sliced: OrderAdvertisement[] = [];
        for (let j = start; j < matched.length; j++) defineElement(sliced, sliced.length, matched[j]!);
        try{ReflectApply(subscription.listener, undefined, [ObjectFreeze(sliced)]);}catch{/* observers cannot disrupt other subscriptions */}
      }
    }catch{/* fixed rejection; never forward frame contents or parser exceptions */}
    finally {
      try { typedArrayFill(copy, 0); } catch { /* Best-effort cleanup. */ }
    }
  }
  subscribe(filter:OrderFilter,listener:(orders:readonly OrderAdvertisement[])=>void):RelayResult<()=>void> {
    if(this.#disposed)return failure('CANCELLED');
    if((ReflectApply(mapSizeGet,this.#subscriptions,[]) as number)>=MAX_SUBSCRIPTIONS_PER_RELAY)return failure('LIMIT_EXCEEDED');
    let now:bigint|null;try{now=this.#nowSeconds();}catch{return failure('UNAVAILABLE');}
    if(this.#disposed)return failure('CANCELLED');
    if((ReflectApply(mapSizeGet,this.#subscriptions,[]) as number)>=MAX_SUBSCRIPTIONS_PER_RELAY)return failure('LIMIT_EXCEEDED');
    let copy:OrderFilter;
    try{
      if(typeof filter!=='object'||filter===null||ArrayIsArray(filter))throw new ErrorCtor();
      const proto = ObjectGetPrototypeOf(filter);
      if(proto!==ObjectPrototype&&proto!==null)throw new ErrorCtor();
      const own = ReflectOwnKeys(filter);
      if(own.length!==2)throw new ErrorCtor();
      const since=ObjectGetOwnPropertyDescriptor(filter,'since'),limit=ObjectGetOwnPropertyDescriptor(filter,'limit');
      if(!since||since.enumerable!==true||!ObjectHasOwn(since,'value')||!limit||limit.enumerable!==true||!ObjectHasOwn(limit,'value'))throw new ErrorCtor();
      copy={since:since.value as number,limit:limit.value as number};
      if(now===null||typeof copy.since!=='number'||!NumberIsSafeInteger(copy.since)||ObjectIs(copy.since,-0)||copy.since<0||BigIntCtor(copy.since)>now||now-BigIntCtor(copy.since)>86400n||
        typeof copy.limit!=='number'||!NumberIsSafeInteger(copy.limit)||ObjectIs(copy.limit,-0)||copy.limit<1||copy.limit>100||typeof listener!=='function')throw new ErrorCtor();
    }catch{return failure('INVALID_INPUT');}
    const id=`orders-${++this.#sequence}`,subscription={id,filter:ObjectFreeze(copy),listener};
    mapSet(this.#subscriptions, id, subscription);
    mapForEach(this.#connections, (connection) => {
      if(connection.socket)this.#send(connection,this.#req(subscription));else this.#open(connection);
    });
    let active=true;
    return ObjectFreeze({ok:true,value:()=>{
      if(!active)return;active=false;mapDelete(this.#subscriptions, id);
      const closeFrame = '["CLOSE",' + quoteJsonString(id) + ']';
      mapForEach(this.#connections, (connection) => { this.#send(connection, closeFrame); });
      if((ReflectApply(mapSizeGet,this.#subscriptions,[]) as number)===0){
        this.#book.clear();
        mapForEach(this.#connections, (connection) => { void this.#stop(connection,false); });
      }
    }});
  }
  async publish(bytes:Uint8Array,signal?:AbortSignal):Promise<RelayResult<readonly RelayPublishOutcome[]>> {
    const sigState = inspectSignal(signal);
    if (!sigState.ok) return failure('INVALID_INPUT');
    if (this.#disposed || sigState.aborted) return failure('CANCELLED');
    if ((ReflectApply(setSizeGet, this.#publications, []) as number) >= MAX_OUTBOUND_QUEUED_EVENTS) return failure('LIMIT_EXCEEDED');
    let now:bigint|null;try{now=this.#nowSeconds();}catch{return failure('UNAVAILABLE');}
    const postClockSig = inspectSignal(signal);
    if (!postClockSig.ok) return failure('INVALID_INPUT');
    if (this.#disposed || postClockSig.aborted) return failure('CANCELLED');
    if ((ReflectApply(setSizeGet, this.#publications, []) as number) >= MAX_OUTBOUND_QUEUED_EVENTS) return failure('LIMIT_EXCEEDED');
    const checked=validateAdvertisement(bytes,now);if(!checked.ok)return checked;
    const event=checked.value.event,job={};setAdd(this.#publications, job);
    let sharedAbort: (() => void) | undefined;
    try{
      const frame = serializeEventFrame(event);
      const conns = ObjectCreate(null) as Record<number, Connection>;
      let connCount = 0;
      mapForEach(this.#connections, (connection) => { conns[connCount++] = connection; });
      const outcomeBox = await new NativePromise<{ value: readonly RelayPublishOutcome[] }>((resolveAll) => {
        const resolveFrozen = (list: readonly RelayPublishOutcome[]): void => {
          const box = ObjectCreate(null) as { value: readonly RelayPublishOutcome[] };
          box.value = list;
          resolveAll(box);
        };
        if (connCount === 0) { resolveFrozen(ObjectFreeze([])); return; }
        const results = ObjectCreate(null) as Record<number, RelayPublishOutcome>;
        const activeFinishers = ObjectCreate(null) as Record<number, (status: RelayPublishOutcome['status']) => void>;
        let activeCount = 0;
        let remaining = connCount;
        let abortedInPublish = false;
        const detachSignal = (): void => {
          if (signal && sharedAbort) {
            const cb = sharedAbort;
            sharedAbort = undefined;
            try { ReflectApply(eventTargetRemoveListener, signal, ['abort', cb]); } catch { /* non-throwing cleanup */ }
          }
        };
        const recordOutcome = (slot: number, connectionId: string, status: RelayPublishOutcome['status']): void => {
          results[slot] = ObjectFreeze({ relayId: connectionId, eventId: event.id, status });
          if (--remaining === 0) {
            detachSignal();
            const frozen: RelayPublishOutcome[] = [];
            for (let i = 0; i < connCount; i++) defineElement(frozen, i, results[i]!);
            resolveFrozen(ObjectFreeze(frozen));
          }
        };
        if (signal) {
          sharedAbort = () => {
            abortedInPublish = true;
            for (let i = 0; i < activeCount; i++) activeFinishers[i]!('unknown');
          };
          try {
            ReflectApply(eventTargetAddListener, signal, ['abort', sharedAbort, ONCE_LISTENER_OPTIONS]);
          } catch {
            sharedAbort = undefined;
            abortedInPublish = true;
          }
          if (!abortedInPublish) {
            const recheck = inspectSignal(signal, false);
            if (!recheck.ok || recheck.aborted) {
              detachSignal();
              abortedInPublish = true;
            }
          }
        }
        for (let i = 0; i < connCount; i++) {
          const connection = conns[i]!;
          if (abortedInPublish || !connection.socket || connection.draining || mapHas(connection.acks, event.id)) {
            recordOutcome(i, connection.id, 'unknown');
            continue;
          }
          let finished = false;
          const timer = setTimeout(() => finish('unknown'), this.#options.ackTimeoutMs);
          const finish = (status: RelayPublishOutcome['status']): void => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            mapDelete(connection.acks, event.id);
            recordOutcome(i, connection.id, status);
          };
          activeFinishers[activeCount++] = finish;
          mapSet(connection.acks, event.id, { finish });
          if (!this.#send(connection, frame)) finish('unknown');
        }
      });
      return ObjectFreeze({ok:true,value:outcomeBox.value});
    }finally{
      if (signal && sharedAbort) {
        try { ReflectApply(eventTargetRemoveListener, signal, ['abort', sharedAbort]); } catch { /* non-throwing cleanup */ }
      }
      setDelete(this.#publications, job);
    }
  }
  snapshot():readonly OrderAdvertisement[] {
    if (this.#disposed) return ObjectFreeze([]);
    try {
      const now = this.#nowSeconds();
      if (this.#disposed) return ObjectFreeze([]);
      return this.#book.snapshot(now);
    } catch { return ObjectFreeze([]); }
  }
  /** Explicit retry only after automatic attempts exhaust; never picks a new relay. */
  retry():void {if(this.#disposed)return;mapForEach(this.#connections, (connection)=>{if(connection.unsafe)return;connection.attempts=0;connection.stopped=false;this.#open(connection);});}
  dispose():Promise<void> {
    if(this.#disposal)return this.#disposal;
    this.#disposed=true;mapClear(this.#subscriptions);this.#book.clear();
    const stops = ObjectCreate(null) as Record<number, Promise<void>>;
    let stopCount = 0;
    mapForEach(this.#connections, (connection) => { stops[stopCount++] = this.#stop(connection,false); });
    const disposal = (async () => {
      for (let i = 0; i < stopCount; i++) {
        await stops[i];
      }
    })();
    this.#disposal = disposal;
    return disposal;
  }
  get retainedOrders():number {return this.#book.retainedOrders;}
  get dedupIds():number {return this.#book.dedupIds;}
  /** Failed native close remains uncertain, rather than claiming resource cleanup. */
  get unsettledSlots():number {
    let count = 0;
    mapForEach(this.#connections, (connection) => {
      if(connection.pending!==undefined||connection.draining||connection.socket!==undefined||connection.unsafe) count++;
    });
    return count;
  }
}

