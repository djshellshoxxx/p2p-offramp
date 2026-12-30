/** G14 bundled-code discipline, not a same-origin JavaScript sandbox or spending authority. */
import { createCoreError, createOperationId } from '../../domain/index.ts';
import type { CoreError, CoreErrorCode, CoreResult, RecoveryAction, TradeBinding, TradeView } from '../../schemas/index.ts';
import {
  array, capabilityName, canonicalIntentId, defineIndex, EXTENSION_LIMITS, hex32, identifier, inputError, invalid,
  manifest, nativeApply, nativeCreate, nativeDefineProperty, nativeFreeze, nativeGetOwnPropertyDescriptor,
  nativeGetPrototypeOf, nativeHasOwn, nativeIsSafeInteger, NativeSet, nonNegSafeInt, parseBindingLocal,
  parseChainObservationLocal, proposalRefId, record, sameBindingLocal, sameSortedStrings, setAdd, setHas,
  snapshotProposal, strings, type ExtensionManifestV1, type NegotiatedCapabilitySet,
} from './manifest.ts';
export type { ExtensionManifestV1, NegotiatedCapabilitySet } from './manifest.ts';
export { EXTENSION_LIMITS } from './manifest.ts';

export interface ExtensionContext {
  readTrade(binding: TradeBinding): Readonly<TradeView> | null;
  /** Core must still perform account/network/state/preflight/journal/consent checks. */
  proposeIntent(binding: TradeBinding, intent: unknown): CoreResult<string>;
}
export interface ExtensionInstance {
  readonly manifest: ExtensionManifestV1;
  initialize(context: Readonly<ExtensionContext>, signal: AbortSignal): Promise<CoreResult<void>>;
  dispose(): Promise<void>;
}
export interface ValidatedExtensionProposal { readonly schemaHash: string; readonly value: unknown; }
export interface ExtensionRegistration {
  readonly instance: ExtensionInstance;
  /** Trusted bundled parser registered before initialization; no parser means proposals are unsupported. */
  readonly validateProposal?: (binding: TradeBinding, input: unknown) => CoreResult<ValidatedExtensionProposal>;
}
export interface ExtensionRegistryOptions {
  readonly entries?: readonly ExtensionRegistration[];
  readonly registeredCapabilities?: readonly string[];
  readonly generation?: number;
  /** Trusted owner hook: revoke this registry when its active generation retires. */
  readonly isCurrent?: (generation: number) => boolean;
}
export interface ExtensionRegistry {
  readonly generation: number;
  resolve(id: string, protocolVersion: number): ExtensionInstance | null;
  negotiate(manifests: unknown): CoreResult<NegotiatedCapabilitySet>;
  disposeAll(): Promise<void>;
}
type Phase = 'idle' | 'initializing' | 'ready' | 'disabled' | 'disposed';
interface Entry {
  readonly manifest: ExtensionManifestV1;
  readonly schemaHashSet: Set<string>;
  readonly start: ExtensionInstance['initialize']; readonly stop: ExtensionInstance['dispose'];
  readonly validate: ExtensionRegistration['validateProposal'];
  phase: Phase; controller: AbortController | undefined; controllerSignal: AbortSignal | undefined;
  pending: SafePromise<CoreResult<void>> | undefined;
  drain: SafePromise<void> | undefined; reason: 'LOCKED' | 'CANCELLED'; facade: ExtensionInstance | undefined;
  detach: (() => void) | undefined;
}

const NativeMap = Map;
const mapGet = Map.prototype.get;
const mapSet = Map.prototype.set;
const mapHas = Map.prototype.has;
const mapForEach = Map.prototype.forEach;
const NativeWeakSet = WeakSet;
const weakSetAdd = WeakSet.prototype.add;
const weakSetHas = WeakSet.prototype.has;
const NativePromise = Promise;
const nativePromiseProto = Promise.prototype;
const promiseThen = Promise.prototype.then;
const NativeAbortController = AbortController;
const NativeAbortSignal = AbortSignal;
const nativeAbortSignalProto = AbortSignal.prototype;
const nativeEventTargetProto = EventTarget.prototype;
const nativeObjectProto = Object.prototype;
const nativeGetOwnPropertySymbols = Object.getOwnPropertySymbols;
const abortControllerAbort = AbortController.prototype.abort;
const abortControllerSignal = nativeGetOwnPropertyDescriptor(AbortController.prototype, 'signal')!.get!;
const abortSignalAborted = nativeGetOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
const abortSignalAny = typeof AbortSignal.any === 'function' ? AbortSignal.any : undefined;
const nativeSymbolIterator = Symbol.iterator;
const nativeSymbolSpecies = Symbol.species;
const eventTargetAddEventListener = EventTarget.prototype.addEventListener;
const eventTargetRemoveEventListener = EventTarget.prototype.removeEventListener;
const nativeSort = Array.prototype.sort;
const nativeBigIntToString = BigInt.prototype.toString;
const nativePadStart = String.prototype.padStart;

// On Node 24.15–24.19, AbortSignal stores state via internal Symbols so AbortSignal.any([proxy])
// and the aborted getter accept Proxy(AbortSignal). Using getBuiltinModule avoids any static node:*
// import (preserving browser/AST boundary rules) while giving exact V8 isProxy/isPromise brand checks.
const nodeUtilTypes: Readonly<{
  readonly isProxy: ((value: unknown) => boolean) | undefined;
  readonly isPromise: ((value: unknown) => boolean) | undefined;
}> | undefined = (() => {
  try {
    const ownData = (target: unknown, key: string): unknown => {
      if (typeof target !== 'object' || target === null) return undefined;
      const desc = nativeGetOwnPropertyDescriptor(target, key);
      return desc && nativeHasOwn(desc, 'value') ? desc.value : undefined;
    };
    const proc = (globalThis as { process?: unknown }).process;
    const getBuiltin = ownData(proc, 'getBuiltinModule');
    if (typeof getBuiltin !== 'function') return undefined;
    const mod = nativeApply(getBuiltin, proc, ['node:util']);
    const types = ownData(mod, 'types');
    const isProxy = ownData(types, 'isProxy');
    const isPromise = ownData(types, 'isPromise');
    return nativeFreeze({
      isProxy: typeof isProxy === 'function'
        ? (v: unknown) => nativeApply(isProxy as (x: unknown) => boolean, types, [v]) === true
        : undefined,
      isPromise: typeof isPromise === 'function'
        ? (v: unknown) => nativeApply(isPromise as (x: unknown) => boolean, types, [v]) === true
        : undefined,
    });
  } catch {
    return undefined;
  }
})();
const nativeIsProxy = nodeUtilTypes?.isProxy;
const nativeIsPromise = nodeUtilTypes?.isPromise;

function hasProxyPrototype(target: object, maxHops = 8): boolean {
  if (!nativeIsProxy) return false;
  let current: object | null = target;
  let hops = 0;
  while (current !== null) {
    if (hops++ > maxHops || nativeIsProxy(current)) return true;
    current = nativeGetPrototypeOf(current);
  }
  return false;
}

function inheritsFromPromiseProto(target: object, maxHops = 8): boolean {
  let current: object | null = nativeGetPrototypeOf(target);
  let hops = 0;
  while (current !== null && hops++ < maxHops) {
    if (current === nativePromiseProto) return true;
    current = nativeGetPrototypeOf(current);
  }
  return false;
}

const ownedSafePromises = new NativeWeakSet<object>();

class SafePromise<T> extends NativePromise<T> {
  constructor(executor: (resolve: (value: T | PromiseLike<T>) => void, reject: (reason?: unknown) => void) => void) {
    super(executor);
    nativeApply(weakSetAdd, ownedSafePromises, [this]);
  }
}
const speciesDesc = nativeCreate(null) as PropertyDescriptor;
speciesDesc.get = () => SafePromise;
speciesDesc.enumerable = false;
speciesDesc.configurable = false;
nativeDefineProperty(SafePromise, nativeSymbolSpecies, speciesDesc);
const ctorDesc = nativeCreate(null) as PropertyDescriptor;
ctorDesc.value = SafePromise;
ctorDesc.writable = false;
ctorDesc.enumerable = false;
ctorDesc.configurable = false;
nativeDefineProperty(SafePromise.prototype, 'constructor', ctorDesc);
const thenDesc = nativeCreate(null) as PropertyDescriptor;
thenDesc.value = promiseThen;
thenDesc.writable = false;
thenDesc.enumerable = false;
thenDesc.configurable = false;
nativeDefineProperty(SafePromise.prototype, 'then', thenDesc);
nativeFreeze(SafePromise.prototype);
nativeFreeze(SafePromise);

const ONCE_LISTENER_OPTIONS: AddEventListenerOptions = nativeFreeze(
  Object.assign(nativeCreate(null) as Record<string, unknown>, { once: true }),
) as AddEventListenerOptions;

const ALL_ERROR_CODES: readonly CoreErrorCode[] = nativeFreeze([
  'INVALID_INPUT', 'UNSUPPORTED_VERSION', 'UNSUPPORTED_PROVIDER', 'WRONG_CHAIN', 'UNAUTHORIZED',
  'USER_REJECTED', 'LOCKED', 'CONFLICT', 'UNAVAILABLE', 'TIMEOUT', 'CANCELLED', 'LIMIT_EXCEEDED',
  'INTEGRITY_FAILURE', 'BROADCAST_UNKNOWN', 'EXPIRED',
]);
const ERROR_META: Record<string, Readonly<{ action: RecoveryAction; messageKey: string }>> = nativeCreate(null) as Record<string, Readonly<{ action: RecoveryAction; messageKey: string }>>;
for (let i = 0; i < ALL_ERROR_CODES.length; i++) {
  const code = ALL_ERROR_CODES[i]!;
  const sample = createCoreError(code, { operationId: '00000000000000000000000000000000', readOnly: false });
  ERROR_META[code] = nativeFreeze({ action: sample.action, messageKey: sample.messageKey });
}

let fallbackOpSequence = 0n;
function safeOperationId(): string {
  try {
    const id = createOperationId();
    if (hex32(id)) return id;
  } catch { /* Fall back to monotonic correlation ID if CSPRNG/intrinsics fail. */ }
  fallbackOpSequence = (fallbackOpSequence + 1n) & ((1n << 64n) - 1n);
  const tail = nativeApply(nativePadStart, nativeApply(nativeBigIntToString, fallbackOpSequence, [16]), [16, '0']);
  return `0000000000000000${tail}`;
}

function buildFailure(code: CoreErrorCode): CoreResult<never> {
  const validCode: CoreErrorCode = typeof code === 'string' && nativeHasOwn(ERROR_META, code) ? code : 'INVALID_INPUT';
  const meta = ERROR_META[validCode]!;
  const error: CoreError = nativeFreeze({
    code: validCode,
    retryable: false,
    action: meta.action,
    correlationId: safeOperationId(),
    messageKey: meta.messageKey,
  });
  return nativeFreeze({ ok: false, error });
}

const success = <T>(value: T): CoreResult<T> => nativeFreeze({ ok: true, value });
const failure = (code: CoreErrorCode): CoreResult<never> => buildFailure(code);

function sanitizedFailure(error: unknown): CoreResult<never> {
  let code: unknown;
  try {
    if (typeof error === 'object' && error !== null) {
      const descriptor = nativeGetOwnPropertyDescriptor(error, 'code');
      if (descriptor && nativeHasOwn(descriptor, 'value')) code = descriptor.value;
    }
  } catch { /* Hostile foreign objects are treated as unavailable without reading diagnostics. */ }
  const known: CoreErrorCode = code === 4001
    ? 'USER_REJECTED'
    : typeof code === 'string' && nativeHasOwn(ERROR_META, code)
      ? (code as CoreErrorCode)
      : 'UNAVAILABLE';
  return buildFailure(known);
}

interface BoxedValue { readonly value: unknown; }
function boxValue(value: unknown): BoxedValue {
  const box = nativeCreate(null) as { value: unknown };
  box.value = value;
  return box;
}

function safeResolve<T>(value: T): SafePromise<T> {
  return new SafePromise<T>(resolve => resolve(value));
}

function adoptPromise(raw: unknown): SafePromise<BoxedValue> {
  if (typeof raw === 'object' && raw !== null && nativeApply(weakSetHas, ownedSafePromises, [raw])) {
    return new SafePromise<BoxedValue>((resolve, reject) => {
      try {
        nativeApply(promiseThen, raw, [(value: unknown) => resolve(boxValue(value)), reject]);
      } catch (error) {
        reject(error);
      }
    });
  }
  return new SafePromise<BoxedValue>((resolve, reject) => {
    try {
      if (raw !== null && (typeof raw === 'object' || typeof raw === 'function')) {
        if (hasProxyPrototype(raw)) {
          resolve(boxValue(raw));
          return;
        }
        const proto = nativeGetPrototypeOf(raw);
        const isPlainNativePromise =
          proto === nativePromiseProto &&
          nativeGetOwnPropertyDescriptor(raw, 'then') === undefined &&
          nativeGetOwnPropertyDescriptor(raw, 'constructor') === undefined &&
          (nativeIsPromise === undefined || nativeIsPromise(raw));
        if (isPlainNativePromise) {
          void (async () => {
            try {
              resolve(boxValue(await raw));
            } catch (error) {
              reject(error);
            }
          })();
          return;
        }
        const isPromiseSubclass =
          nativeIsPromise !== undefined
            ? nativeIsPromise(raw)
            : inheritsFromPromiseProto(raw);
        if (isPromiseSubclass) {
          nativeApply(promiseThen, raw, [(value: unknown) => resolve(boxValue(value)), reject]);
          return;
        }
      }
      resolve(boxValue(raw));
    } catch (error) {
      reject(error);
    }
  });
}

function settleAll(promises: readonly SafePromise<unknown>[]): SafePromise<void> {
  if (promises.length === 0) return safeResolve(undefined);
  return new SafePromise<void>(resolve => {
    let remaining = promises.length;
    const onOne = (): void => { if (--remaining === 0) resolve(); };
    for (let i = 0; i < promises.length; i++) {
      try {
        nativeApply(promiseThen, promises[i], [onOne, onOne]);
      } catch {
        onOne();
      }
    }
  });
}

function raceTwo<T>(first: SafePromise<T>, second: SafePromise<T>): SafePromise<T> {
  return new SafePromise<T>((resolve, reject) => {
    let done = false;
    const onFulfill = (v: T): void => { if (!done) { done = true; resolve(v); } };
    const onReject = (e: unknown): void => { if (!done) { done = true; reject(e); } };
    nativeApply(promiseThen, first, [onFulfill, onReject]);
    nativeApply(promiseThen, second, [onFulfill, onReject]);
  });
}

function isGenuineAbortSignal(signal: unknown): boolean {
  if (typeof signal !== 'object' || signal === null) return false;
  try {
    if (nativeIsProxy) {
      if (hasProxyPrototype(signal)) return false;
    }
    if (nativeGetPrototypeOf(signal) !== nativeAbortSignalProto) return false;
    if (nativeGetPrototypeOf(nativeAbortSignalProto) !== nativeEventTargetProto) return false;
    if (nativeGetPrototypeOf(nativeEventTargetProto) !== nativeObjectProto) return false;
    if (nativeIsProxy) {
      const symbols = nativeGetOwnPropertySymbols(signal);
      for (let i = 0; i < symbols.length; i++) {
        const desc = nativeGetOwnPropertyDescriptor(signal, symbols[i]!);
        if (!desc || !nativeHasOwn(desc, 'value')) return false;
        const val: unknown = desc.value;
        if ((typeof val === 'object' && val !== null || typeof val === 'function') && hasProxyPrototype(val)) return false;
      }
    }
  } catch {
    return false;
  }
  if (abortSignalAny !== undefined) {
    const iterable = nativeCreate(null) as Record<PropertyKey, unknown>;
    iterable[nativeSymbolIterator] = () => {
      let yielded = false;
      const iter = nativeCreate(null) as Record<string, unknown>;
      iter.next = () => {
        const step = nativeCreate(null) as Record<string, unknown>;
        if (yielded) {
          step.value = undefined;
          step.done = true;
        } else {
          yielded = true;
          step.value = signal;
          step.done = false;
        }
        return step;
      };
      return iter;
    };
    try {
      nativeApply(abortSignalAny, NativeAbortSignal, [iterable]);
      return true;
    } catch {
      return false;
    }
  }
  return true;
}

function readExternalSignalAborted(signal: unknown): boolean | null {
  if (!isGenuineAbortSignal(signal)) return null;
  try {
    const aborted = nativeApply(abortSignalAborted, signal, []);
    return typeof aborted === 'boolean' ? aborted : null;
  } catch {
    return null;
  }
}

function readOwnedSignalAborted(signal: AbortSignal): boolean {
  try {
    return nativeApply(abortSignalAborted, signal, []) !== false;
  } catch {
    return true;
  }
}

function result(input: unknown): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: unknown } {
  const raw = record(input, ['ok'], ['value', 'error']);
  if (raw.ok === true) {
    if (!nativeHasOwn(raw, 'value') || nativeHasOwn(raw, 'error')) invalid();
    return { ok: true, value: raw.value };
  }
  if (raw.ok === false) {
    if (!nativeHasOwn(raw, 'error') || nativeHasOwn(raw, 'value')) invalid();
    return { ok: false, error: raw.error };
  }
  return invalid('INTEGRITY_FAILURE');
}

function snapshotView(input: unknown, binding: TradeBinding): Readonly<TradeView> {
  const raw = record(input, ['binding', 'chain', 'chainHealth', 'pendingIntentIds', 'fiatClaim', 'walletGeneration']);
  const parsedBinding = parseBindingLocal(raw.binding);
  if (!sameBindingLocal(binding, parsedBinding)) invalid('WRONG_CHAIN');
  const chain = raw.chain === null ? null : parseChainObservationLocal(raw.chain);
  if (chain && !sameBindingLocal(binding, chain.binding)) invalid('WRONG_CHAIN');
  if (raw.chainHealth !== 'loading' && raw.chainHealth !== 'fresh' && raw.chainHealth !== 'stale' && raw.chainHealth !== 'unavailable' && raw.chainHealth !== 'reorged') invalid();
  if (raw.fiatClaim !== 'none' && raw.fiatClaim !== 'buyer-claims-paid' && raw.fiatClaim !== 'seller-attests-received') invalid();
  const walletGeneration = nonNegSafeInt(raw.walletGeneration);
  const rawIds = array(raw.pendingIntentIds, 1024);
  const pendingIntentIds: string[] = [];
  const seenIds = new NativeSet<string>();
  for (let i = 0; i < rawIds.length; i++) {
    const id = canonicalIntentId(rawIds[i]);
    if (nativeApply(setHas, seenIds, [id])) invalid();
    nativeApply(setAdd, seenIds, [id]);
    defineIndex(pendingIntentIds, i, id);
  }
  return nativeFreeze({
    binding: parsedBinding,
    chain,
    chainHealth: raw.chainHealth,
    pendingIntentIds: nativeFreeze(pendingIntentIds),
    fiatClaim: raw.fiatClaim,
    walletGeneration,
  });
}

export function parseExtensionManifest(input: unknown): CoreResult<ExtensionManifestV1> {
  try { return success(manifest(input)); } catch (error) { return failure(inputError(error)); }
}

/** One registry owns one generation. Dispose it and supply fresh bundled instances for the next generation. */
export function createExtensionRegistry(options: ExtensionRegistryOptions = {}): CoreResult<ExtensionRegistry> {
  let generation: number, check: ExtensionRegistryOptions['isCurrent'];
  const entries = new NativeMap<string, Entry>();
  let closed = false, allDrain: SafePromise<void> | undefined;
  const key = (id: string, version: number): string => `${id}:${version}`;
  try {
    const raw = record(options, [], ['entries', 'registeredCapabilities', 'generation', 'isCurrent']);
    generation = raw.generation === undefined ? 0 : nonNegSafeInt(raw.generation);
    if (raw.isCurrent !== undefined && typeof raw.isCurrent !== 'function') invalid();
    check = raw.isCurrent as ExtensionRegistryOptions['isCurrent'];
    const registeredList = strings(raw.registeredCapabilities === undefined ? [] : raw.registeredCapabilities, 256, capabilityName);
    const registered = new NativeSet<string>();
    for (let i = 0; i < registeredList.length; i++) nativeApply(setAdd, registered, [registeredList[i]]);
    const seenInstances = new NativeSet<object>();
    const rawEntries = array(raw.entries === undefined ? [] : raw.entries, EXTENSION_LIMITS.registrations);
    for (let i = 0; i < rawEntries.length; i++) {
      const registration = record(rawEntries[i], ['instance'], ['validateProposal']);
      const rawInstance = registration.instance as object;
      const instance = record(rawInstance, ['manifest', 'initialize', 'dispose']);
      const declared = manifest(instance.manifest);
      for (let c = 0; c < declared.capabilities.length; c++) {
        if (!nativeApply(setHas, registered, [declared.capabilities[c]])) invalid('UNSUPPORTED_PROVIDER');
      }
      const initFn = instance.initialize;
      const disposeFn = instance.dispose;
      if (typeof initFn !== 'function' || typeof disposeFn !== 'function' ||
          (registration.validateProposal !== undefined && typeof registration.validateProposal !== 'function')) invalid();
      const entryKey = key(declared.id, declared.protocolVersion);
      if (nativeApply(setHas, seenInstances, [rawInstance]) || nativeApply(mapHas, entries, [entryKey])) invalid('CONFLICT');
      nativeApply(setAdd, seenInstances, [rawInstance]);
      const schemaHashSet = new NativeSet<string>();
      for (let s = 0; s < declared.schemaHashes.length; s++) nativeApply(setAdd, schemaHashSet, [declared.schemaHashes[s]]);
      const entry: Entry = {
        manifest: declared,
        schemaHashSet,
        start: (ctx, sig) => nativeApply(initFn as ExtensionInstance['initialize'], rawInstance, [ctx, sig]),
        stop: () => nativeApply(disposeFn as ExtensionInstance['dispose'], rawInstance, []),
        validate: registration.validateProposal as Entry['validate'],
        phase: 'idle',
        controller: undefined,
        controllerSignal: undefined,
        pending: undefined,
        drain: undefined,
        reason: 'LOCKED',
        facade: undefined,
        detach: undefined,
      };
      nativeApply(mapSet, entries, [entryKey, entry]);
    }
  } catch (error) { return failure(inputError(error)); }

  const detachEntry = (entry: Entry): void => {
    const detach = entry.detach;
    entry.detach = undefined;
    if (detach) { try { detach(); } catch { /* Never let signal cleanup block revocation. */ } }
  };

  const current = (): boolean => {
    if (closed) return false;
    try { if (check === undefined || (check(generation) === true && !closed)) return true; } catch { /* Retire a failing owner hook, without exposing it. */ }
    void closeAll(); return false;
  };
  const live = (entry: Entry): boolean => {
    if (!current() || (entry.phase !== 'initializing' && entry.phase !== 'ready') || !entry.controllerSignal) return false;
    return !readOwnedSignalAborted(entry.controllerSignal);
  };
  const dispose = (entry: Entry, reason: Entry['reason'] = 'LOCKED'): SafePromise<void> => {
    if (entry.drain) return entry.drain;
    let finish: () => void = () => {};
    entry.drain = new SafePromise<void>(resolve => { finish = resolve; });
    entry.reason = reason;
    entry.phase = 'disposed';
    detachEntry(entry);
    if (entry.controller) { try { nativeApply(abortControllerAbort, entry.controller, []); } catch { /* ignore */ } }
    // Revoke first, then invoke module cleanup. Drain initialization too: no reused physical instance after disposal.
    let stopped: SafePromise<unknown>;
    try { stopped = adoptPromise(entry.stop()); } catch { stopped = safeResolve(undefined); }
    const waits: SafePromise<unknown>[] = [];
    defineIndex(waits, 0, stopped);
    if (entry.pending) defineIndex(waits, 1, entry.pending);
    nativeApply(promiseThen, settleAll(waits), [finish, finish]);
    return entry.drain;
  };
  function closeAll(): SafePromise<void> {
    if (allDrain) return allDrain;
    let finish: () => void = () => {};
    allDrain = new SafePromise<void>(resolve => { finish = resolve; });
    closed = true;
    const drains: SafePromise<void>[] = [];
    let drainIndex = 0;
    nativeApply(mapForEach, entries, [(entry: Entry) => {
      try {
        const d = dispose(entry);
        defineIndex(drains, drainIndex++, d);
      } catch { /* Keep revoking remaining entries. */ }
    }]);
    nativeApply(promiseThen, settleAll(drains), [finish, finish]);
    return allDrain;
  }

  nativeApply(mapForEach, entries, [(entry: Entry) => {
    entry.facade = nativeFreeze({
      manifest: entry.manifest,
      initialize(context: Readonly<ExtensionContext>, signal: AbortSignal): Promise<CoreResult<void>> {
        const checkInitPreconditions = (): CoreResult<void> | null => {
          if (!current()) return failure('LOCKED');
          const phase: Phase = entry.phase;
          if (phase === 'disposed') return failure('LOCKED');
          if (phase === 'disabled') return failure('UNSUPPORTED_PROVIDER');
          const signalAborted = readExternalSignalAborted(signal);
          if (signalAborted === null) return failure('INVALID_INPUT');
          if (signalAborted) return failure('CANCELLED');
          if (phase === 'ready') return success(undefined);
          if (phase === 'initializing') return failure('CONFLICT');
          return null;
        };
        const preCheck = checkInitPreconditions();
        if (preCheck !== null) return safeResolve(preCheck);
        let read: ExtensionContext['readTrade'], propose: ExtensionContext['proposeIntent'];
        try {
          const ports = record(context, ['readTrade', 'proposeIntent']);
          const readFn = ports.readTrade;
          const proposeFn = ports.proposeIntent;
          if (typeof readFn !== 'function' || typeof proposeFn !== 'function') invalid();
          read = (b: TradeBinding) => nativeApply(readFn as ExtensionContext['readTrade'], context, [b]);
          propose = (b: TradeBinding, i: unknown) => nativeApply(proposeFn as ExtensionContext['proposeIntent'], context, [b, i]);
        } catch (error) { return safeResolve(failure(inputError(error))); }

        // Re-check all lifecycle preconditions after untrusted record(context) inspection (blocks Proxy trap TOCTOU/reentrancy).
        const postCheck = checkInitPreconditions();
        if (postCheck !== null) return safeResolve(postCheck);

        const controller = new NativeAbortController();
        const controllerSignal = nativeApply(abortControllerSignal, controller, []) as AbortSignal;
        let abortResolve: (result: CoreResult<void>) => void = () => {};
        let settled = false;
        const cancelled = new SafePromise<CoreResult<void>>(resolve => { abortResolve = resolve; });
        const abort = (): void => {
          void dispose(entry, 'CANCELLED');
          if (!settled) { settled = true; abortResolve(failure('CANCELLED')); }
        };
        try {
          nativeApply(eventTargetAddEventListener, signal, ['abort', abort, ONCE_LISTENER_OPTIONS]);
        } catch {
          return safeResolve(failure('INVALID_INPUT'));
        }
        entry.phase = 'initializing';
        entry.controller = controller;
        entry.controllerSignal = controllerSignal;
        entry.detach = () => {
          try { nativeApply(eventTargetRemoveEventListener, signal, ['abort', abort]); } catch { /* ignore */ }
        };
        const scoped: Readonly<ExtensionContext> = nativeFreeze({
          readTrade(binding: TradeBinding): Readonly<TradeView> | null {
            if (!live(entry)) return null;
            try {
              const parsed = parseBindingLocal(binding);
              if (!live(entry)) return null;
              const value = read(parsed);
              if (!live(entry) || value === null) return null;
              return snapshotView(value, parsed);
            } catch { return null; }
          },
          proposeIntent(binding: TradeBinding, input: unknown): CoreResult<string> {
            if (!live(entry) || entry.phase !== 'ready') return failure('LOCKED');
            if (!entry.validate) return failure('UNSUPPORTED_PROVIDER');
            try {
              const parsed = parseBindingLocal(binding), payload = snapshotProposal(input);
              if (!live(entry) || entry.phase !== 'ready') return failure('LOCKED');
              const checked = result(entry.validate(parsed, payload));
              if (!live(entry)) return failure('LOCKED');
              if (!checked.ok) return sanitizedFailure(checked.error);
              const validated = record(checked.value, ['schemaHash', 'value']);
              if (typeof validated.schemaHash !== 'string' || !nativeApply(setHas, entry.schemaHashSet, [validated.schemaHash])) return failure('UNSUPPORTED_PROVIDER');
              const detached = snapshotProposal(validated.value);
              if (!live(entry)) return failure('LOCKED');
              const submitted = result(propose(parsed, nativeFreeze({ schemaHash: validated.schemaHash, value: detached })));
              if (!live(entry)) return failure('LOCKED');
              if (!submitted.ok) return sanitizedFailure(submitted.error);
              if (!proposalRefId(submitted.value)) return failure('INTEGRITY_FAILURE');
              return success(submitted.value as string);
            } catch (error) { return failure(inputError(error)); }
          },
        });
        const failInit = (error: unknown): CoreResult<void> => {
          if (!live(entry)) return failure(current() ? entry.reason : 'LOCKED');
          entry.phase = 'disabled';
          void dispose(entry);
          return failure(inputError(error) === 'INVALID_INPUT' ? 'UNAVAILABLE' : inputError(error));
        };
        const runInit = (): SafePromise<CoreResult<void>> => {
          if (!live(entry)) {
            detachEntry(entry);
            return safeResolve(failure(entry.reason));
          }
          let started: unknown;
          try {
            started = entry.start(scoped, controllerSignal);
          } catch (error) {
            try { return safeResolve(failInit(error)); } finally { if (entry.phase !== 'ready') detachEntry(entry); }
          }
          return new SafePromise<CoreResult<void>>(resolve => {
            const onFulfill = (boxed: BoxedValue): void => {
              try {
                if (!live(entry)) { resolve(failure(current() ? entry.reason : 'LOCKED')); return; }
                const initialized = result(boxed.value);
                if (!live(entry)) { resolve(failure(current() ? entry.reason : 'LOCKED')); return; }
                if (!initialized.ok) {
                  entry.phase = 'disabled';
                  void dispose(entry);
                  resolve(sanitizedFailure(initialized.error));
                  return;
                }
                if (initialized.value !== undefined) invalid('INTEGRITY_FAILURE');
                entry.phase = 'ready';
                settled = true;
                resolve(success(undefined));
              } catch (error) {
                resolve(failInit(error));
              } finally {
                if (entry.phase !== 'ready') detachEntry(entry);
              }
            };
            const onReject = (error: unknown): void => {
              try { resolve(failInit(error)); } finally { if (entry.phase !== 'ready') detachEntry(entry); }
            };
            try {
              nativeApply(promiseThen, adoptPromise(started), [onFulfill, onReject]);
            } catch (error) {
              onReject(error);
            }
          });
        };
        // A microtask ensures pending is assigned before trusted code can synchronously re-enter disposal.
        entry.pending = nativeApply(promiseThen, safeResolve(undefined), [runInit]) as SafePromise<CoreResult<void>>;
        if (readExternalSignalAborted(signal) === true) abort();
        return raceTwo(entry.pending, cancelled);
      },
      dispose(): Promise<void> { return dispose(entry); },
    });
  }]);

  return success(nativeFreeze({
    generation,
    resolve(id: string, protocolVersion: number): ExtensionInstance | null {
      try {
        if (!current() || identifier(id) !== id || !nativeIsSafeInteger(protocolVersion) || protocolVersion < 1 || protocolVersion > 65535) return null;
        const entry = nativeApply(mapGet, entries, [key(id, protocolVersion)]) as Entry | undefined;
        return entry && entry.phase !== 'disabled' && entry.phase !== 'disposed' ? entry.facade ?? null : null;
      } catch { return null; }
    },
    negotiate(input: unknown): CoreResult<NegotiatedCapabilitySet> {
      if (!current()) return failure('LOCKED');
      try {
        const rawRequested = array(input, EXTENSION_LIMITS.modules);
        const requested: ExtensionManifestV1[] = [];
        const seenIds = new NativeSet<string>();
        for (let i = 0; i < rawRequested.length; i++) {
          const item = manifest(rawRequested[i]);
          if (nativeApply(setHas, seenIds, [item.id])) invalid('CONFLICT');
          nativeApply(setAdd, seenIds, [item.id]);
          defineIndex(requested, i, item);
        }
        for (let i = 0; i < requested.length; i++) {
          const item = requested[i]!;
          const entry = nativeApply(mapGet, entries, [key(item.id, item.protocolVersion)]) as Entry | undefined;
          if (!entry) {
            let hasOtherVersion = false;
            nativeApply(mapForEach, entries, [(other: Entry) => { if (other.manifest.id === item.id) hasOtherVersion = true; }]);
            if (hasOtherVersion) invalid('UNSUPPORTED_VERSION');
            invalid('UNSUPPORTED_PROVIDER');
          }
          if (entry.phase === 'disabled' || entry.phase === 'disposed') invalid('UNSUPPORTED_PROVIDER');
          if (!sameSortedStrings(item.capabilities, entry.manifest.capabilities) || !sameSortedStrings(item.schemaHashes, entry.manifest.schemaHashes)) invalid('UNSUPPORTED_PROVIDER');
        }
        if (!current()) return failure('LOCKED');
        nativeApply(nativeSort, requested, [(a: ExtensionManifestV1, b: ExtensionManifestV1) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)]);
        const out: Readonly<Pick<ExtensionManifestV1, 'id' | 'protocolVersion' | 'capabilities' | 'schemaHashes'>>[] = [];
        for (let i = 0; i < requested.length; i++) {
          const item = requested[i]!;
          defineIndex(out, i, nativeFreeze({
            id: item.id,
            protocolVersion: item.protocolVersion,
            capabilities: item.capabilities,
            schemaHashes: item.schemaHashes,
          }));
        }
        return success(nativeFreeze(out));
      } catch (error) { return failure(inputError(error)); }
    },
    disposeAll: closeAll,
  }));
}


