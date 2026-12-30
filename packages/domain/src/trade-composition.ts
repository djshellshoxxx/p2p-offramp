/** Private diagnostic join of existing G08/G12 services, never economic authority.
 * Ports are configured worker-private services, not imported/UI observations.
 * Own this helper's lifetime alongside its services; dispose does not dispose them.
 */
import { parseTradeBinding, parseIntentAccount, type TradeBinding, type TradeView, type CoreResult, type CoreErrorCode } from '../../schemas/index.ts';
import type { TradeAuthority } from './authority.ts';
import type { IntentJournal } from './intent-journal.ts';
import { createCoreError, createOperationId, normalizeError } from './errors.ts';

export interface TradeCompositionOptions {
  readonly binding: TradeBinding;
  readonly account: string;
  readonly authority: Pick<TradeAuthority, 'currentGeneration' | 'readView'>;
  readonly journal: Pick<IntentJournal, 'unresolved'>;
  readonly now?: () => number;
}
export type TradeDiagnosticView = Readonly<TradeView & { readonly economicPreparationAllowed: false }>;
export interface TradeComposition {
  read(signal?: AbortSignal): Promise<CoreResult<TradeDiagnosticView>>;
  dispose(): void;
}

const nativeGlobal = globalThis;
const NativeArray = Array;
const NativeMap = Map;
const NativeSet = Set;
const NativeWeakRef = typeof WeakRef === 'function' ? WeakRef : undefined;
const NativeString = String;
const NativeTypeError = TypeError;
const NativeAbortController = typeof AbortController === 'function' ? AbortController : undefined;
const NativeAbortSignal = typeof AbortSignal === 'function' ? AbortSignal : undefined;
const NativeEventTarget = typeof EventTarget === 'function' ? EventTarget : undefined;

const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetOwnPropertySymbols = Object.getOwnPropertySymbols;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectPrototype = Object.prototype;
const arrayIsArray = Array.isArray;
const arrayPrototype = Array.prototype;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const numberIsSafeInteger = Number.isSafeInteger;
const numberNaN = Number.NaN;
const defaultNow = Date.now;
const symbolIterator = Symbol.iterator;
const mapGet = NativeMap.prototype.get;
const mapHas = NativeMap.prototype.has;
const mapSet = NativeMap.prototype.set;
const setAdd = NativeSet.prototype.add;
const setHas = NativeSet.prototype.has;
const setValues = NativeSet.prototype.values;
const setSizeGet = objectGetOwnPropertyDescriptor(NativeSet.prototype, 'size')!.get!;
const setIterNext = (objectGetPrototypeOf(new NativeSet().values()) as { next(): IteratorResult<unknown> }).next;
const weakRefDeref = NativeWeakRef ? NativeWeakRef.prototype.deref : undefined;

const nativeSignalPrototype = NativeAbortSignal ? NativeAbortSignal.prototype : undefined;
const nativeEventTargetPrototype = NativeEventTarget ? NativeEventTarget.prototype : undefined;
const nativeAddListener = nativeEventTargetPrototype ? nativeEventTargetPrototype.addEventListener : undefined;
const nativeRemoveListener = nativeEventTargetPrototype ? nativeEventTargetPrototype.removeEventListener : undefined;
const abortControllerAbort = NativeAbortController ? NativeAbortController.prototype.abort : undefined;
const abortControllerSignalGet = NativeAbortController
  ? objectGetOwnPropertyDescriptor(NativeAbortController.prototype, 'signal')?.get
  : undefined;
const abortSignalAbortedGet = nativeSignalPrototype
  ? objectGetOwnPropertyDescriptor(nativeSignalPrototype, 'aborted')?.get
  : undefined;
const abortSignalOnabortSet = nativeSignalPrototype
  ? objectGetOwnPropertyDescriptor(nativeSignalPrototype, 'onabort')?.set
  : undefined;
const nativeSignalAny: ((signals: Iterable<AbortSignal>) => AbortSignal) | undefined =
  NativeAbortSignal && typeof (NativeAbortSignal as unknown as { any?: unknown }).any === 'function'
    ? (NativeAbortSignal as unknown as { any: (signals: Iterable<AbortSignal>) => AbortSignal }).any.bind(NativeAbortSignal)
    : undefined;

const PROTOTYPE_HOOK_SYMBOLS = (() => {
  const syms = new NativeSet<symbol>();
  if (nativeSignalPrototype) {
    const own = objectGetOwnPropertySymbols(nativeSignalPrototype);
    for (let i = 0; i < own.length; i++) reflectApply(setAdd, syms, [own[i]!]);
  }
  if (nativeEventTargetPrototype) {
    const own = objectGetOwnPropertySymbols(nativeEventTargetPrototype);
    for (let i = 0; i < own.length; i++) reflectApply(setAdd, syms, [own[i]!]);
  }
  return syms;
})();

const ONCE_LISTENER_OPTIONS: AddEventListenerOptions = (() => {
  const opts = objectCreate(null) as { once: boolean };
  opts.once = true;
  return objectFreeze(opts) as AddEventListenerOptions;
})();

const ABSENT = objectFreeze(objectCreate(null));
const ACCESSOR = objectFreeze(objectCreate(null));
const BRAND_OK_SENTINEL = objectFreeze(objectCreate(null));

type ObjectSlotKind = 'map' | 'set' | 'weakref';
interface SymbolObjectSpec {
  readonly proto: object;
  readonly slot: ObjectSlotKind;
}

// Capture pristine runtime internal AbortSignal own-symbol schemas (empty on browser WebIDL;
// exact SafeMap/SafeSet/SafeWeakRef prototypes + primitive types on Node 24) so plain-object
// own-symbol tampering (kEvents, events.maxEventTargetListeners, kSourceSignals, etc.) is blocked.
const SIGNAL_SYMBOL_SCHEMA = (() => {
  const primitiveTypes = new NativeMap<symbol, 'boolean' | 'number'>();
  const objectSpecs = new NativeMap<symbol, SymbolObjectSpec>();
  let kEventsSym: symbol | undefined;
  let kReasonSym: symbol | undefined;
  let rootProto: object | null | undefined;
  let listenerProto: object | undefined;
  let listenerWeakGet: ((this: unknown) => unknown) | undefined;
  let safeWeakRefProto: object | undefined;

  if (!NativeAbortController || !abortControllerSignalGet || !abortControllerAbort ||
      !nativeAddListener || !nativeRemoveListener) {
    return { primitiveTypes, objectSpecs, kEventsSym, kReasonSym, rootProto, listenerProto, listenerWeakGet, safeWeakRefProto };
  }
  const registerSymbolValue = (sym: symbol, v: unknown): void => {
    if (typeof v === 'boolean' || typeof v === 'number') {
      if (!reflectApply(mapHas, primitiveTypes, [sym])) {
        reflectApply(mapSet, primitiveTypes, [sym, typeof v]);
      }
      return;
    }
    if (typeof v !== 'object' || v === null) return;
    const proto = objectGetPrototypeOf(v) as object | null;
    if (proto === null) return;
    if (reflectApply(mapHas, objectSpecs, [sym])) return;
    try {
      reflectApply(mapHas, v, ['abort']);
      reflectApply(mapSet, objectSpecs, [sym, { proto, slot: 'map' }]);
      return;
    } catch { /* not a Map */ }
    try {
      reflectApply(setHas, v, [undefined]);
      reflectApply(mapSet, objectSpecs, [sym, { proto, slot: 'set' }]);
      return;
    } catch { /* not a Set */ }
    if (weakRefDeref) {
      try {
        reflectApply(weakRefDeref, v, []);
        safeWeakRefProto = proto;
        reflectApply(mapSet, objectSpecs, [sym, { proto, slot: 'weakref' }]);
      } catch { /* not a WeakRef */ }
    }
  };
  try {
    const ac1 = new NativeAbortController();
    const sig1 = reflectApply(abortControllerSignalGet, ac1, []) as AbortSignal;
    const freshSyms = objectGetOwnPropertySymbols(sig1);
    const initiallyUndefined = new NativeSet<symbol>();
    for (let i = 0; i < freshSyms.length; i++) {
      const sym = freshSyms[i]!;
      const d = objectGetOwnPropertyDescriptor(sig1, sym);
      if (!d || !objectHasOwn(d, 'value')) continue;
      if (d.value === undefined) {
        reflectApply(setAdd, initiallyUndefined, [sym]);
      } else {
        registerSymbolValue(sym, d.value);
      }
    }

    const noop = (): void => {};
    reflectApply(nativeAddListener, sig1, ['abort', noop, ONCE_LISTENER_OPTIONS]);
    const afterListenSyms = objectGetOwnPropertySymbols(sig1);
    for (let i = 0; i < afterListenSyms.length; i++) {
      const sym = afterListenSyms[i]!;
      const d = objectGetOwnPropertyDescriptor(sig1, sym);
      if (!d || !objectHasOwn(d, 'value')) continue;
      const v: unknown = d.value;
      if (v !== null && typeof v === 'object') {
        registerSymbolValue(sym, v);
        try {
          if (reflectApply(mapHas, v, ['abort']) === true) {
            const root: unknown = reflectApply(mapGet, v, ['abort']);
            if (typeof root === 'object' && root !== null) {
              const sizeDesc = objectGetOwnPropertyDescriptor(root, 'size');
              const nextDesc = objectGetOwnPropertyDescriptor(root, 'next');
              if (sizeDesc && objectHasOwn(sizeDesc, 'value') && sizeDesc.value === 1 &&
                  nextDesc && objectHasOwn(nextDesc, 'value') && typeof nextDesc.value === 'object' && nextDesc.value !== null) {
                kEventsSym = sym;
                rootProto = objectGetPrototypeOf(root) as object | null;
                const lProto = objectGetPrototypeOf(nextDesc.value) as object | null;
                if (lProto !== null) {
                  listenerProto = lProto;
                  const weakDesc = objectGetOwnPropertyDescriptor(lProto, 'weak');
                  if (weakDesc && typeof weakDesc.get === 'function') {
                    listenerWeakGet = weakDesc.get as (this: unknown) => unknown;
                  }
                }
              }
            }
          }
        } catch { /* not a Map */ }
      }
    }
    reflectApply(nativeRemoveListener, sig1, ['abort', noop]);

    if (abortSignalOnabortSet) {
      try {
        reflectApply(abortSignalOnabortSet, sig1, [noop]);
        const afterOnabortSyms = objectGetOwnPropertySymbols(sig1);
        for (let i = 0; i < afterOnabortSyms.length; i++) {
          const sym = afterOnabortSyms[i]!;
          if (sym === kEventsSym) continue;
          const d = objectGetOwnPropertyDescriptor(sig1, sym);
          if (!d || !objectHasOwn(d, 'value')) continue;
          registerSymbolValue(sym, d.value);
        }
      } finally {
        try { reflectApply(abortSignalOnabortSet, sig1, [null]); } catch { /* ignore cleanup error */ }
      }
    }

    const acAbort = new NativeAbortController();
    const sigAbort = reflectApply(abortControllerSignalGet, acAbort, []) as AbortSignal;
    reflectApply(abortControllerAbort, acAbort, []);
    const abortedSyms = objectGetOwnPropertySymbols(sigAbort);
    for (let i = 0; i < abortedSyms.length; i++) {
      const sym = abortedSyms[i]!;
      if (sym === kEventsSym || reflectApply(mapHas, objectSpecs, [sym]) || reflectApply(mapHas, primitiveTypes, [sym])) continue;
      if (!reflectApply(setHas, initiallyUndefined, [sym])) continue;
      const d = objectGetOwnPropertyDescriptor(sigAbort, sym);
      if (d && objectHasOwn(d, 'value') && d.value !== undefined) {
        kReasonSym = sym;
        break;
      }
    }

    if (nativeSignalAny) {
      const acSrc = new NativeAbortController();
      const sigSrc = reflectApply(abortControllerSignalGet, acSrc, []) as AbortSignal;
      const comp = nativeSignalAny([sigSrc]);
      reflectApply(nativeAddListener, comp, ['abort', noop, ONCE_LISTENER_OPTIONS]);
      const probeObjects = [comp, sigSrc];
      for (let p = 0; p < probeObjects.length; p++) {
        const target = probeObjects[p]!;
        const syms = objectGetOwnPropertySymbols(target);
        for (let i = 0; i < syms.length; i++) {
          const sym = syms[i]!;
          if (sym === kEventsSym || sym === kReasonSym) continue;
          const d = objectGetOwnPropertyDescriptor(target, sym);
          if (!d || !objectHasOwn(d, 'value')) continue;
          registerSymbolValue(sym, d.value);
        }
      }
      reflectApply(nativeRemoveListener, comp, ['abort', noop]);
    }
  } catch { /* best-effort schema discovery; fails closed on unknown object symbols */ }

  return { primitiveTypes, objectSpecs, kEventsSym, kReasonSym, rootProto, listenerProto, listenerWeakGet, safeWeakRefProto };
})();

const nativeIsProxy: ((value: unknown) => boolean) | undefined = (() => {
  try {
    const readOwn = (target: unknown, key: string): unknown => {
      if (typeof target !== 'object' || target === null) return undefined;
      const d = objectGetOwnPropertyDescriptor(target, key);
      return d && objectHasOwn(d, 'value') ? d.value : undefined;
    };
    const proc = (nativeGlobal as { process?: unknown }).process;
    const getBuiltin = readOwn(proc, 'getBuiltinModule');
    if (typeof getBuiltin !== 'function') return undefined;
    const mod = reflectApply(getBuiltin, proc, ['node:util']);
    const types = readOwn(mod, 'types');
    const isProxy = readOwn(types, 'isProxy');
    return typeof isProxy === 'function' ? (isProxy as (value: unknown) => boolean).bind(types) : undefined;
  } catch { return undefined; }
})();

function hasProxyChain(value: unknown): boolean {
  if (!nativeIsProxy || (typeof value !== 'object' && typeof value !== 'function') || value === null) return false;
  let cur: object | null = value as object;
  let hops = 0;
  while (cur !== null) {
    if (hops++ > 8 || nativeIsProxy(cur)) return true;
    cur = objectGetPrototypeOf(cur);
  }
  return false;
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

const sentinelBrandCheckSupported: boolean = (() => {
  if (!nativeSignalAny || !nativeSignalPrototype || !NativeAbortController || !abortControllerSignalGet) return false;
  try {
    const real = reflectApply(abortControllerSignalGet, new NativeAbortController(), []) as AbortSignal;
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

function readGenuineWeakRef(value: unknown, expectedProto?: object): { readonly ok: boolean; readonly target: unknown } {
  if (!weakRefDeref || typeof value !== 'object' || value === null || hasProxyChain(value)) {
    return { ok: false, target: undefined };
  }
  const proto = expectedProto ?? SIGNAL_SYMBOL_SCHEMA.safeWeakRefProto;
  if (proto !== undefined && objectGetPrototypeOf(value) !== proto) {
    return { ok: false, target: undefined };
  }
  if (reflectOwnKeys(value).length !== 0) {
    return { ok: false, target: undefined };
  }
  try {
    return { ok: true, target: reflectApply(weakRefDeref, value, []) };
  } catch {
    return { ok: false, target: undefined };
  }
}

function isAllowedRootKey(key: PropertyKey): boolean {
  return key === 'size' || key === 'next' || key === 'resistStopPropagation';
}

function isAllowedListenerKey(key: PropertyKey): boolean {
  return key === 'next' || key === 'previous' || key === 'listener' ||
    key === 'flags' || key === 'callback' || key === 'weakKeyRef';
}

function isValidEventMap(value: object): boolean {
  if (!reflectApply(mapHas, value, ['abort'])) return true;
  const root: unknown = reflectApply(mapGet, value, ['abort']);
  if (root === undefined) return true;
  if (typeof root !== 'object' || root === null || hasProxyChain(root)) return false;
  if (SIGNAL_SYMBOL_SCHEMA.rootProto !== undefined &&
      objectGetPrototypeOf(root) !== SIGNAL_SYMBOL_SCHEMA.rootProto) {
    return false;
  }
  const rootKeys = reflectOwnKeys(root);
  if (rootKeys.length > 3) return false;
  for (let i = 0; i < rootKeys.length; i++) {
    const key = rootKeys[i]!;
    if (!isAllowedRootKey(key)) return false;
    const d = objectGetOwnPropertyDescriptor(root, key);
    if (!d || !objectHasOwn(d, 'value') || d.writable !== true) return false;
  }
  const sizeVal = readOwnData(root, 'size');
  if (!isNonNegSafeInt(sizeVal) || sizeVal > 1024) return false;
  const resistVal = readOwnData(root, 'resistStopPropagation');
  if (resistVal !== ABSENT && typeof resistVal !== 'boolean') return false;
  let prevNode: object = root;
  let node = readOwnData(root, 'next');
  let steps = 0;
  while (node !== undefined && node !== null && node !== ABSENT) {
    if (++steps > 1024) return false;
    if (typeof node !== 'object' || hasProxyChain(node)) return false;
    if (SIGNAL_SYMBOL_SCHEMA.listenerProto !== undefined &&
        objectGetPrototypeOf(node) !== SIGNAL_SYMBOL_SCHEMA.listenerProto) {
      return false;
    }
    const nodeKeys = reflectOwnKeys(node);
    if (nodeKeys.length > 6) return false;
    for (let i = 0; i < nodeKeys.length; i++) {
      const key = nodeKeys[i]!;
      if (!isAllowedListenerKey(key)) return false;
      const d = objectGetOwnPropertyDescriptor(node, key);
      if (!d || !objectHasOwn(d, 'value')) return false;
    }
    if (readOwnData(node, 'previous') !== prevNode) return false;
    const flagsVal = readOwnData(node, 'flags');
    if (typeof flagsVal !== 'number' || !numberIsSafeInteger(flagsVal)) return false;
    const listenerVal = readOwnData(node, 'listener');
    const weakKeyRefVal = readOwnData(node, 'weakKeyRef');
    const isWeak = weakKeyRefVal !== ABSENT ||
      (SIGNAL_SYMBOL_SCHEMA.listenerWeakGet !== undefined
        ? reflectApply(SIGNAL_SYMBOL_SCHEMA.listenerWeakGet, node, []) === true
        : (flagsVal & 16) !== 0);
    if (isWeak) {
      const listenerRef = readGenuineWeakRef(listenerVal);
      if (!listenerRef.ok || hasProxyChain(listenerRef.target)) return false;
      const callbackVal = readOwnData(node, 'callback');
      if (callbackVal !== ABSENT && callbackVal !== undefined && typeof callbackVal !== 'function') {
        const cbRef = readGenuineWeakRef(callbackVal);
        if (!cbRef.ok || hasProxyChain(cbRef.target)) return false;
      }
      if (weakKeyRefVal !== ABSENT && weakKeyRefVal !== undefined) {
        const keyRef = readGenuineWeakRef(weakKeyRefVal);
        if (!keyRef.ok || hasProxyChain(keyRef.target)) return false;
      }
    }
    prevNode = node;
    node = readOwnData(node, 'next');
  }
  return (node === undefined || node === null) && (steps === sizeVal || steps === sizeVal + 1);
}

function isValidOwnSymbolValue(owner: object, sym: symbol, val: unknown, visited: Set<object>, depth: number): boolean {
  if (hasProxyChain(val)) return false;
  if (sym === SIGNAL_SYMBOL_SCHEMA.kReasonSym) return true;
  const expectedPrim = reflectApply(mapGet, SIGNAL_SYMBOL_SCHEMA.primitiveTypes, [sym]) as 'boolean' | 'number' | undefined;
  if (expectedPrim !== undefined) {
    return typeof val === expectedPrim;
  }
  const objSpec = reflectApply(mapGet, SIGNAL_SYMBOL_SCHEMA.objectSpecs, [sym]) as SymbolObjectSpec | undefined;
  if (objSpec !== undefined) {
    if (val === undefined) return true;
    if (typeof val !== 'object' || val === null) return false;
    if (objectGetPrototypeOf(val) !== objSpec.proto) return false;
    if (reflectOwnKeys(val).length !== 0) return false;
    if (objSpec.slot === 'map') {
      reflectApply(mapHas, val, ['abort']);
      if (sym === SIGNAL_SYMBOL_SCHEMA.kEventsSym && !isValidEventMap(val)) return false;
      return true;
    }
    if (objSpec.slot === 'set') {
      reflectApply(setHas, val, [undefined]);
      const setSize = reflectApply(setSizeGet, val, []) as number;
      if (!isNonNegSafeInt(setSize) || setSize > 1024) return false;
      const iter = reflectApply(setValues, val, []) as Iterator<unknown>;
      for (let i = 0; i < setSize; i++) {
        const step = reflectApply(setIterNext, iter, []) as IteratorResult<unknown>;
        if (typeof step !== 'object' || step === null) return false;
        if (readOwnData(step, 'done') === true) break;
        const ref = readGenuineWeakRef(readOwnData(step, 'value'));
        if (!ref.ok) return false;
        if (ref.target !== undefined && !isValidAbortSignalInternal(ref.target, visited, depth + 1)) {
          return false;
        }
      }
      return true;
    }
    if (objSpec.slot === 'weakref') {
      const ref = readGenuineWeakRef(val, objSpec.proto);
      return ref.ok && (ref.target === undefined || ref.target === owner);
    }
    return false;
  }
  return val === undefined || typeof val === 'boolean' || typeof val === 'number' || typeof val === 'string';
}

function isValidAbortSignalInternal(input: unknown, visited: Set<object>, depth: number): input is AbortSignal {
  if (typeof input !== 'object' || input === null) return false;
  if (!nativeSignalPrototype || !nativeEventTargetPrototype || !abortSignalAbortedGet ||
      !nativeAddListener || !nativeRemoveListener) {
    return false;
  }
  try {
    if (reflectApply(setHas, visited, [input])) return true;
    if (depth > 8 || (reflectApply(setSizeGet, visited, []) as number) >= 64) return false;
    if (nativeIsProxy) {
      if (hasProxyChain(input)) return false;
    } else if (!hasAbortSignalBrand(input)) {
      return false;
    }
    if (objectGetPrototypeOf(input) !== nativeSignalPrototype) return false;
    if (objectGetPrototypeOf(nativeSignalPrototype) !== nativeEventTargetPrototype) return false;
    if (objectGetPrototypeOf(nativeEventTargetPrototype) !== objectPrototype) return false;
    if (objectGetOwnPropertyDescriptor(input, 'aborted') !== undefined) return false;
    if (objectGetOwnPropertyDescriptor(input, 'reason') !== undefined) return false;
    if (objectGetOwnPropertyDescriptor(input, 'constructor') !== undefined) return false;
    reflectApply(setAdd, visited, [input]);
    const ownSymbols = objectGetOwnPropertySymbols(input);
    for (let i = 0; i < ownSymbols.length; i++) {
      const sym = ownSymbols[i]!;
      if (reflectApply(setHas, PROTOTYPE_HOOK_SYMBOLS, [sym])) return false;
      const d = objectGetOwnPropertyDescriptor(input, sym);
      if (!d || !objectHasOwn(d, 'value')) return false;
      if (!isValidOwnSymbolValue(input, sym, d.value, visited, depth)) return false;
    }
    if (nativeIsProxy && !hasAbortSignalBrand(input)) return false;
    const aborted = reflectApply(abortSignalAbortedGet, input, []);
    return typeof aborted === 'boolean';
  } catch {
    return false;
  }
}

function isValidAbortSignal(input: unknown): input is AbortSignal {
  return isValidAbortSignalInternal(input, new NativeSet<object>(), 0);
}

const isAborted = (signal: AbortSignal): boolean =>
  reflectApply(abortSignalAbortedGet!, signal, []) as boolean;
function tryIsAborted(signal: AbortSignal): boolean | null {
  try {
    const val: unknown = reflectApply(abortSignalAbortedGet!, signal, []);
    return typeof val === 'boolean' ? val : null;
  } catch {
    return null;
  }
}
const listen = (signal: AbortSignal, callback: () => void): void => {
  reflectApply(nativeAddListener!, signal, ['abort', callback, ONCE_LISTENER_OPTIONS]);
};
const unlisten = (signal: AbortSignal, callback: () => void): void => {
  reflectApply(nativeRemoveListener!, signal, ['abort', callback]);
};
const abortController = (controller: AbortController): void => {
  reflectApply(abortControllerAbort!, controller, []);
};
const controllerSignal = (controller: AbortController): AbortSignal =>
  reflectApply(abortControllerSignalGet!, controller, []) as AbortSignal;

function isNonNegSafeInt(value: unknown): value is number {
  return typeof value === 'number' && numberIsSafeInteger(value) && value >= 0 && !objectIs(value, -0);
}

function defineOwnData<T>(target: object, key: PropertyKey, value: T): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(target, key, desc);
}

function readOwnData(target: object, key: PropertyKey): unknown {
  const d = objectGetOwnPropertyDescriptor(target, key);
  if (d === undefined) return ABSENT;
  if (!objectHasOwn(d, 'value')) return ACCESSOR;
  return d.value;
}

function readPortMethod(port: object, key: string): unknown {
  let cur: object | null = port;
  let hops = 0;
  while (cur !== null && cur !== objectPrototype) {
    if (hops++ > 8) return ACCESSOR;
    const d = objectGetOwnPropertyDescriptor(cur, key);
    if (d !== undefined) {
      return objectHasOwn(d, 'value') ? d.value : ACCESSOR;
    }
    cur = objectGetPrototypeOf(cur);
  }
  return ABSENT;
}

function compareOwnBinding(expected: TradeBinding, actual: unknown): 'match' | 'mismatch' | 'invalid' {
  try {
    if (typeof actual !== 'object' || actual === null || arrayIsArray(actual)) return 'invalid';
    const proto: unknown = objectGetPrototypeOf(actual);
    if (proto !== objectPrototype && proto !== null) return 'invalid';
    const chain = readOwnData(actual, 'chain');
    const networkId = readOwnData(actual, 'networkId');
    const deploymentId = readOwnData(actual, 'deploymentId');
    const tradeId = readOwnData(actual, 'tradeId');
    if (typeof chain !== 'string' || typeof networkId !== 'string' ||
        typeof deploymentId !== 'string' || typeof tradeId !== 'string') {
      return 'invalid';
    }
    return chain === expected.chain && networkId === expected.networkId &&
      deploymentId === expected.deploymentId && tradeId === expected.tradeId
      ? 'match'
      : 'mismatch';
  } catch {
    return 'invalid';
  }
}

function readIntentIds(input: unknown): readonly string[] | null {
  try {
    if (!arrayIsArray(input) || objectGetPrototypeOf(input) !== arrayPrototype) return null;
    const lenDesc = objectGetOwnPropertyDescriptor(input, 'length');
    if (!lenDesc || !objectHasOwn(lenDesc, 'value')) return null;
    const length: unknown = lenDesc.value;
    if (!isNonNegSafeInt(length)) return null;
    if (reflectOwnKeys(input).length !== length + 1) return null;
    const ids = new NativeArray<string>();
    for (let i = 0; i < length; i++) {
      const elDesc = objectGetOwnPropertyDescriptor(input, NativeString(i));
      if (!elDesc || !objectHasOwn(elDesc, 'value')) return null;
      const item: unknown = elDesc.value;
      if (typeof item !== 'object' || item === null || arrayIsArray(item)) return null;
      const intentId = readOwnData(item, 'intentId');
      if (typeof intentId !== 'string') return null;
      defineOwnData(ids, i, intentId);
    }
    return objectFreeze(ids);
  } catch {
    return null;
  }
}

function buildDiagnosticView(view: unknown, pendingIntentIds: readonly string[]): TradeDiagnosticView | null {
  try {
    if (typeof view !== 'object' || view === null || arrayIsArray(view)) return null;
    const proto: unknown = objectGetPrototypeOf(view);
    if (proto !== objectPrototype && proto !== null) return null;
    const keys = reflectOwnKeys(view);
    const out: Record<PropertyKey, unknown> = {};
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const d = objectGetOwnPropertyDescriptor(view, key);
      if (!d || !objectHasOwn(d, 'value')) return null;
      if (objectHasOwn(d, 'enumerable') && d.enumerable === true) {
        defineOwnData(out, key, d.value);
      }
    }
    defineOwnData(out, 'pendingIntentIds', pendingIntentIds);
    defineOwnData(out, 'economicPreparationAllowed', false);
    return objectFreeze(out) as unknown as TradeDiagnosticView;
  } catch {
    return null;
  }
}

/** No cached view/intent payloads, reducer, retry, reservation mutation or wallet surface. */
export function createTradeComposition(options: TradeCompositionOptions): TradeComposition {
  let bindingVal: unknown, accountVal: unknown, authorityVal: unknown, journalVal: unknown, nowVal: unknown;
  try {
    if (typeof options !== 'object' || options === null || arrayIsArray(options)) {
      throw new NativeTypeError('Invalid trade composition options.');
    }
    const proto: unknown = objectGetPrototypeOf(options);
    if (proto !== objectPrototype && proto !== null) {
      throw new NativeTypeError('Invalid trade composition options.');
    }
    bindingVal = readOwnData(options, 'binding');
    accountVal = readOwnData(options, 'account');
    authorityVal = readOwnData(options, 'authority');
    journalVal = readOwnData(options, 'journal');
    nowVal = readOwnData(options, 'now');
  } catch {
    throw new NativeTypeError('Invalid trade composition options.');
  }
  if (bindingVal === ABSENT || bindingVal === ACCESSOR ||
      accountVal === ABSENT || accountVal === ACCESSOR ||
      authorityVal === ABSENT || authorityVal === ACCESSOR || typeof authorityVal !== 'object' || authorityVal === null ||
      journalVal === ABSENT || journalVal === ACCESSOR || typeof journalVal !== 'object' || journalVal === null ||
      nowVal === ACCESSOR) {
    throw new NativeTypeError('Invalid trade composition options.');
  }
  const nowFn: unknown = nowVal === ABSENT || nowVal === undefined ? defaultNow : nowVal;
  if (typeof nowFn !== 'function') {
    throw new NativeTypeError('Invalid trade composition options.');
  }
  try {
    if (typeof readPortMethod(authorityVal, 'readView') !== 'function' ||
        typeof readPortMethod(journalVal, 'unresolved') !== 'function') {
      throw new NativeTypeError('Invalid trade composition options.');
    }
  } catch {
    throw new NativeTypeError('Invalid trade composition options.');
  }
  const authority = authorityVal as Pick<TradeAuthority, 'currentGeneration' | 'readView'>;
  const journal = journalVal as Pick<IntentJournal, 'unresolved'>;
  const binding = parseTradeBinding(bindingVal);
  const account = parseIntentAccount(accountVal, binding.chain);
  const now = nowFn as () => number;
  const readNow = (): number => {
    const t = now();
    return isNonNegSafeInt(t) ? t : numberNaN;
  };
  let active: AbortController | undefined;
  let disposed = false;
  return objectFreeze({
    async read(external?: AbortSignal): Promise<CoreResult<TradeDiagnosticView>> {
      const operationId = createOperationId();
      const failure = (code: CoreErrorCode): CoreResult<never> => ({ ok: false, error: createCoreError(code, { operationId, readOnly: true }) });
      if (external !== undefined && !isValidAbortSignal(external)) return failure('INVALID_INPUT');
      if (disposed) return failure('CANCELLED');
      if (external) {
        const preAborted = tryIsAborted(external);
        if (preAborted === null) return failure('INVALID_INPUT');
        if (preAborted) return failure('CANCELLED');
      }
      if (!NativeAbortController || !abortControllerAbort || !abortControllerSignalGet || !abortSignalAbortedGet) {
        return failure('UNAVAILABLE');
      }
      const controller = new NativeAbortController();
      const signal = controllerSignal(controller);
      const abort = (): void => abortController(controller);
      let listenerAttached = false;
      if (external) {
        try {
          listen(external, abort);
          listenerAttached = true;
        } catch {
          return failure('INVALID_INPUT');
        }
        const postAborted = tryIsAborted(external);
        if (postAborted === null) {
          try { unlisten(external, abort); } catch {/* invalid foreign signal has no authority */}
          return failure('INVALID_INPUT');
        }
        if (postAborted) {
          try { unlisten(external, abort); } catch {/* invalid foreign signal has no authority */}
          return failure('CANCELLED');
        }
      }
      const previous = active;
      active = controller;
      try {
        // Abort callbacks may cancel this request or start a newer read synchronously.
        if (previous) abortController(previous);
        if (disposed || active !== controller || isAborted(signal) || (external !== undefined && tryIsAborted(external) !== false)) {
          return failure('CANCELLED');
        }
        const generation: unknown = authority.currentGeneration;
        if (!isNonNegSafeInt(generation)) {
          return { ok: false, error: normalizeError(undefined, { operationId, phase: 'read' }) };
        }
        const initial = authority.readView(readNow());
        if (typeof initial !== 'object' || initial === null) {
          return { ok: false, error: normalizeError(undefined, { operationId, phase: 'read' }) };
        }
        const initialBinding = readOwnData(initial, 'binding');
        const initialWalletGen = readOwnData(initial, 'walletGeneration');
        if (initialBinding === ABSENT || initialBinding === ACCESSOR || !isNonNegSafeInt(initialWalletGen)) {
          return { ok: false, error: normalizeError(undefined, { operationId, phase: 'read' }) };
        }
        const initialBindingStatus = compareOwnBinding(binding, initialBinding);
        if (initialBindingStatus === 'invalid') {
          return { ok: false, error: normalizeError(undefined, { operationId, phase: 'read' }) };
        }
        if (initialBindingStatus === 'mismatch') return failure('WRONG_CHAIN');
        const current = (): boolean =>
          !disposed &&
          active === controller &&
          !isAborted(signal) &&
          (external === undefined || tryIsAborted(external) === false) &&
          objectIs(authority.currentGeneration, generation);
        const result = await journal.unresolved(binding, account, signal);
        if (!current()) return failure('CANCELLED');
        if (typeof result !== 'object' || result === null) {
          return { ok: false, error: normalizeError(undefined, { operationId, phase: 'read' }) };
        }
        const resultOk = readOwnData(result, 'ok');
        if (resultOk === false) {
          const resultError = readOwnData(result, 'error');
          return {
            ok: false,
            error: normalizeError(resultError === ABSENT || resultError === ACCESSOR ? undefined : resultError, { operationId, phase: 'read' }),
          };
        }
        if (resultOk !== true) {
          return { ok: false, error: normalizeError(undefined, { operationId, phase: 'read' }) };
        }
        const pendingIntentIds = readIntentIds(readOwnData(result, 'value'));
        if (pendingIntentIds === null) {
          return { ok: false, error: normalizeError(undefined, { operationId, phase: 'read' }) };
        }
        const view = authority.readView(readNow());
        if (typeof view !== 'object' || view === null) {
          return { ok: false, error: normalizeError(undefined, { operationId, phase: 'read' }) };
        }
        const viewBinding = readOwnData(view, 'binding');
        const viewWalletGen = readOwnData(view, 'walletGeneration');
        if (viewBinding === ABSENT || viewBinding === ACCESSOR ||
            viewWalletGen === ABSENT || viewWalletGen === ACCESSOR) {
          return { ok: false, error: normalizeError(undefined, { operationId, phase: 'read' }) };
        }
        if (!current() || !objectIs(viewWalletGen, initialWalletGen)) return failure('CANCELLED');
        const viewBindingStatus = compareOwnBinding(binding, viewBinding);
        if (viewBindingStatus === 'invalid') {
          return { ok: false, error: normalizeError(undefined, { operationId, phase: 'read' }) };
        }
        if (viewBindingStatus === 'mismatch') return failure('WRONG_CHAIN');
        const diagnostic = buildDiagnosticView(view, pendingIntentIds);
        if (diagnostic === null) {
          return { ok: false, error: normalizeError(undefined, { operationId, phase: 'read' }) };
        }
        return { ok: true, value: diagnostic };
      } catch (error) {
        return disposed || active !== controller || isAborted(signal) ? failure('CANCELLED') :
          { ok: false, error: normalizeError(error, { operationId, phase: 'read' }) };
      } finally {
        if (listenerAttached && external) {
          try { unlisten(external, abort); } catch {/* invalid foreign signal has no authority */}
        }
        if (active === controller) active = undefined;
      }
    },
    dispose(): void {
      disposed = true;
      if (active) abortController(active);
      active = undefined;
    },
  });
}
