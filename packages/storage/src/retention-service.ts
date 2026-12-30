/** DATA01 Worker-private retention. No network or native proof provider is installed by default. */
import {
  decodeBase64url, decodeIntentPayload, MAX_PAYLOAD_BYTES, MAX_RECORDS,
  MAX_SNAPSHOT_JSON_BYTES, parseSavedReviewPayload, parseStrictJsonBytes,
  type PrivateRecordV1, type Result, type VaultService, type VaultSession, type Intent, type CoreResult,
  type VaultSessionAuthority, type VaultSessionLease,
} from '../../schemas/index.ts';
import type { EncryptedVaultService } from './vault-service.ts';

export const RETENTION_REVIEW_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_RETENTION_DELETES = 256;
export type RetentionPurpose = 'terminal-intent' | 'saved-terms-review' | 'chat-history';
export type RetentionErrorCode = 'INVALID_INPUT' | 'LOCKED' | 'CANCELLED' | 'CONFLICT' |
  'LIMIT_EXCEEDED' | 'NOT_FOUND' | 'NATIVE_PROOF_REQUIRED' | 'UNAVAILABLE';
export type RetentionResult<T> = { readonly ok:true; readonly value:T } |
  { readonly ok:false; readonly error:Readonly<{code:RetentionErrorCode; message:string}> };
export interface RetentionCandidate {
  readonly record:Readonly<PrivateRecordV1>; readonly purpose:RetentionPurpose;
  /** Local timestamp for a review suggestion only. Never native finality or deletion authority. */
  readonly reviewTimestamp:number|null;
  readonly conversationId:string|null;
  /** Durable chat-history sequence (1..N per conversation); null for non-chat purposes. */
  readonly receivedSequence:number|null;
}
export interface RetentionScope {
  readonly profileId:string; readonly revision:number;
  readonly records:readonly Readonly<PrivateRecordV1>[];
  readonly candidates:readonly RetentionCandidate[];
}
/** A maintained local capability, never imported JSON or a persisted state label.
 * reviewNative must authenticate exact candidate bytes and establish closed local dependency scope
 * using fresh trusted native observations. safeRecordIds is ONE closed deletion set, not independent
 * permissions whose arbitrary subsets remain safe. current must invalidate on native/scope changes.
 * Saved terms need trusted canonical trade/party resolution; chat needs native conversation authentication.
 * No implementation of this cross-domain native adapter is silently supplied here.
 */
export interface NativeRetentionLease {
  readonly scope:RetentionScope; readonly safeRecordIds:readonly string[];
  current():boolean; dispose():void;
}
export interface NativeRetentionAuthority {
  reviewNative(scope:RetentionScope, signal:AbortSignal):Promise<NativeRetentionLease>;
}
/** Opaque identity-bound capability. Serializing these counts cannot transfer deletion permission. */
export interface RetentionPlan {
  readonly version:1; readonly revision:number; readonly archiveReviewCount:number;
  readonly reviewedDeleteCount:number; readonly protectedCount:number;
  readonly logicalOnly:true; readonly backupAndRemoteCopiesUnaffected:true;
}
export interface RetentionConsent {
  readonly version:1; readonly expectedRevision:number; readonly consentRevision:number;
  readonly reviewed:true; readonly logicalOnly:true; readonly backupAndRemoteLimitsAcknowledged:true;
}
export interface RetentionDeleteReceipt {
  readonly revision:number; readonly deletedCount:number;
  readonly logicalOnly:true; readonly backupAndRemoteCopiesUnaffected:true;
}
type RetentionVault = Pick<VaultService,'list'|'commit'> & VaultSessionAuthority & Pick<EncryptedVaultService,'assertFresh'>;
interface PlanState { readonly revision:number; readonly selected:readonly string[]; }
interface Job { readonly revision:number; readonly controller:AbortController; readonly signal:AbortSignal; }

const nativeGlobal = globalThis;
const NativeError = Error;
const NativeSet = Set;
const NativeMap = Map;
const NativeWeakMap = WeakMap;
const NativeWeakRef = typeof WeakRef === 'function' ? WeakRef : undefined;
const NativeUint8Array = Uint8Array;
const NativeString = String;
const NativeAbortController = typeof AbortController === 'function' ? AbortController : undefined;
const NativeAbortSignal = typeof AbortSignal === 'function' ? AbortSignal : undefined;
const NativeEventTarget = typeof EventTarget === 'function' ? EventTarget : undefined;
const nativePerformance = nativeGlobal.performance;
const nativePerformanceNow = nativePerformance && typeof nativePerformance.now === 'function' ? nativePerformance.now : undefined;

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
const numberIsFinite = Number.isFinite;
const numberNaN = Number.NaN;
const numberToString = Number.prototype.toString;
const stringCharCodeAt = String.prototype.charCodeAt;
const symbolIterator = Symbol.iterator;
const setAdd = NativeSet.prototype.add;
const setHas = NativeSet.prototype.has;
const setValues = NativeSet.prototype.values;
const setSizeGet = objectGetOwnPropertyDescriptor(NativeSet.prototype, 'size')!.get!;
const setIterNext = (objectGetPrototypeOf(new NativeSet().values()) as { next(): IteratorResult<unknown> }).next;
const mapGet = NativeMap.prototype.get;
const mapHas = NativeMap.prototype.has;
const mapSet = NativeMap.prototype.set;
const weakMapGet = NativeWeakMap.prototype.get;
const weakMapSet = NativeWeakMap.prototype.set;
const weakMapDelete = NativeWeakMap.prototype.delete;
const weakRefDeref = NativeWeakRef ? NativeWeakRef.prototype.deref : undefined;
const typedArrayFill = (objectGetPrototypeOf(NativeUint8Array.prototype) as { fill: (value: number, start?: number, end?: number) => Uint8Array }).fill;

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
const MAX_ENCODED_PAYLOAD_CHARS = Math.ceil((MAX_PAYLOAD_BYTES * 4) / 3);

const RECORD_KEYS = objectFreeze(['id', 'kind', 'schemaVersion', 'payload'] as const);
const CANDIDATE_KEYS = objectFreeze(['record', 'purpose', 'reviewTimestamp', 'conversationId', 'receivedSequence'] as const);
const CHAT_KEYS = objectFreeze(['format', 'version', 'conversationId', 'receivedSequence', 'receivedAt', 'wrap'] as const);
const PROOF_KEYS = objectFreeze(['scope', 'safeRecordIds', 'current', 'dispose'] as const);
const CONSENT_KEYS = objectFreeze(['version', 'expectedRevision', 'consentRevision', 'reviewed', 'logicalOnly', 'backupAndRemoteLimitsAcknowledged'] as const);
const PAYOUT_KEYS = objectFreeze(['scope', 'intents', 'current', 'dispose'] as const);
const RECONCILE_VALUE_KEYS = objectFreeze(['outcome', 'intent', 'evidence', 'escrowState'] as const);
const BINDING_KEYS = objectFreeze(['chain', 'networkId', 'deploymentId', 'tradeId'] as const);
const EVM_SUBMISSION_KEYS = objectFreeze(['chain', 'hash', 'nonce'] as const);
const SOLANA_SUBMISSION_KEYS = objectFreeze(['chain', 'signature', 'blockhash', 'lastValidBlockHeight'] as const);
const INTENT_V1_KEYS = objectFreeze([
  'version', 'intentId', 'binding', 'account', 'action', 'state',
  'walletGeneration', 'expectedEscrowState', 'preparedRequest', 'submission',
  'replacementOf', 'createdAt', 'updatedAt',
] as const);
const INTENT_V2_KEYS = objectFreeze([
  'version', 'intentId', 'binding', 'account', 'action', 'state',
  'walletGeneration', 'expectedEscrowState', 'preparedRequest', 'submission',
  'replacementOf', 'createdAt', 'updatedAt', 'sendMarkedAt', 'originProfileId',
] as const);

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
  if (!nativeSignalAny || !nativeSignalPrototype || !NativeAbortController) return false;
  try {
    const real = reflectApply(abortControllerSignalGet!, new NativeAbortController(), []) as AbortSignal;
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

function isLowerHex(value: unknown, expectedLength: number): value is string {
  if (typeof value !== 'string' || value.length !== expectedLength) return false;
  for (let i = 0; i < expectedLength; i++) {
    const c = reflectApply(stringCharCodeAt, value, [i]) as number;
    if (!((c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x66))) return false;
  }
  return true;
}

type ObjectSlotKind = 'map' | 'set' | 'weakref';
interface SymbolObjectSpec {
  readonly proto: object;
  readonly slot: ObjectSlotKind;
}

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
  if (!integer(sizeVal) || sizeVal > 1024) return false;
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
      if (!integer(setSize) || setSize > 1024) return false;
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
const defaultMonotonicNow: (() => number) | undefined =
  nativePerformance && nativePerformanceNow
    ? () => reflectApply(nativePerformanceNow, nativePerformance, []) as number
    : undefined;

const failureCodes = new NativeWeakMap<object, RetentionErrorCode>();
class Failure extends NativeError {
  readonly code: RetentionErrorCode;
  constructor(code: RetentionErrorCode) {
    super('Local retention operation unavailable.');
    this.code = code;
    reflectApply(weakMapSet, failureCodes, [this, code]);
  }
}
const fail = (code: RetentionErrorCode): never => { throw new Failure(code); };
function getFailureCode(thrown: unknown): RetentionErrorCode | undefined {
  if (typeof thrown !== 'object' || thrown === null) return undefined;
  return reflectApply(weakMapGet, failureCodes, [thrown]) as RetentionErrorCode | undefined;
}
function error<T>(code: RetentionErrorCode): RetentionResult<T> {
  return { ok: false, error: objectFreeze({ code, message: 'Local retention operation unavailable.' }) };
}
function readOwnData(target: object, key: string): unknown {
  const d = objectGetOwnPropertyDescriptor(target, key);
  if (d === undefined) return ABSENT;
  if (!objectHasOwn(d, 'value')) return ACCESSOR;
  return d.value;
}
function exactOwnData(input: unknown, keys: readonly string[]): Record<string, unknown> | null {
  try {
    if (typeof input !== 'object' || input === null || arrayIsArray(input)) return null;
    const proto: unknown = objectGetPrototypeOf(input);
    if (proto !== objectPrototype && proto !== null) return null;
    const actual = reflectOwnKeys(input);
    if (actual.length !== keys.length) return null;
    const out: Record<string, unknown> = objectCreate(null) as Record<string, unknown>;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const d = objectGetOwnPropertyDescriptor(input, key);
      if (!d || !objectHasOwn(d, 'value')) return null;
      out[key] = d.value;
    }
    return out;
  } catch {
    return null;
  }
}
function unwrap<T>(result: Result<T>): T {
  try {
    if (typeof result !== 'object' || result === null) return fail('UNAVAILABLE');
    const ok = readOwnData(result, 'ok');
    if (ok === true) {
      const value = readOwnData(result, 'value');
      if (value === ABSENT || value === ACCESSOR) return fail('UNAVAILABLE');
      return value as T;
    }
    if (ok === false) {
      const err = readOwnData(result, 'error');
      if (typeof err === 'object' && err !== null) {
        const code = readOwnData(err, 'code');
        if (code === 'LOCKED' || code === 'CANCELLED' || code === 'CONFLICT' ||
            code === 'INVALID_INPUT' || code === 'LIMIT_EXCEEDED' || code === 'NOT_FOUND') {
          return fail(code);
        }
      }
    }
  } catch (thrown) {
    const code = getFailureCode(thrown);
    if (code !== undefined) throw thrown;
  }
  return fail('UNAVAILABLE');
}
function integer(value: unknown): value is number {
  return typeof value === 'number' && numberIsSafeInteger(value) && value >= 0 && !objectIs(value, -0);
}
function array(input: unknown, max: number): unknown[] {
  try {
    if (!arrayIsArray(input) || objectGetPrototypeOf(input) !== arrayPrototype) return fail('INVALID_INPUT');
    const descriptor = objectGetOwnPropertyDescriptor(input, 'length');
    const length: unknown = descriptor && objectHasOwn(descriptor, 'value') ? descriptor.value : undefined;
    if (!integer(length) || length > max || reflectOwnKeys(input).length !== length + 1) return fail('INVALID_INPUT');
    const values: unknown[] = [];
    for (let i = 0; i < length; i++) {
      const d = objectGetOwnPropertyDescriptor(input, NativeString(i));
      if (!d || !objectHasOwn(d, 'value')) return fail('INVALID_INPUT');
      values[i] = d.value;
    }
    return values;
  } catch (thrown) {
    if (getFailureCode(thrown) !== undefined) throw thrown;
    return fail('INVALID_INPUT');
  }
}
function jsonStringLength(value: string): number {
  let len = 2;
  const total = value.length;
  for (let i = 0; i < total; i++) {
    const c = reflectApply(stringCharCodeAt, value, [i]) as number;
    if (c === 0x22 || c === 0x5c || c === 0x08 || c === 0x0c || c === 0x0a || c === 0x0d || c === 0x09) {
      len += 2;
    } else if (c < 0x20) {
      len += 6;
    } else if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 < total) {
        const next = reflectApply(stringCharCodeAt, value, [i + 1]) as number;
        if (next >= 0xdc00 && next <= 0xdfff) {
          len += 2;
          i++;
          continue;
        }
      }
      len += 6;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      len += 6;
    } else {
      len += 1;
    }
  }
  return len;
}
function recordJsonLength(kind: string, schemaVersion: number, payload: string): number {
  const versionText = reflectApply(numberToString, schemaVersion, [10]) as string;
  return 79 + kind.length + versionText.length + jsonStringLength(payload);
}
function mergeSortStrings(source: readonly string[]): string[] {
  const n = source.length;
  const out: string[] = [];
  for (let i = 0; i < n; i++) out[i] = source[i]!;
  if (n <= 1) return out;
  const tmp: string[] = [];
  for (let width = 1; width < n; width *= 2) {
    for (let left = 0; left < n; left += 2 * width) {
      const mid = left + width < n ? left + width : n;
      const right = left + 2 * width < n ? left + 2 * width : n;
      let i = left, j = mid, k = left;
      while (i < mid && j < right) {
        const a = out[i]!, b = out[j]!;
        if (a <= b) { tmp[k++] = a; i++; } else { tmp[k++] = b; j++; }
      }
      while (i < mid) tmp[k++] = out[i++]!;
      while (j < right) tmp[k++] = out[j++]!;
      for (let p = left; p < right; p++) out[p] = tmp[p]!;
    }
  }
  return out;
}
function mergeSortNumbers(source: readonly number[]): number[] {
  const n = source.length;
  const out: number[] = [];
  for (let i = 0; i < n; i++) out[i] = source[i]!;
  if (n <= 1) return out;
  const tmp: number[] = [];
  for (let width = 1; width < n; width *= 2) {
    for (let left = 0; left < n; left += 2 * width) {
      const mid = left + width < n ? left + width : n;
      const right = left + 2 * width < n ? left + 2 * width : n;
      let i = left, j = mid, k = left;
      while (i < mid && j < right) {
        const a = out[i]!, b = out[j]!;
        if (a <= b) { tmp[k++] = a; i++; } else { tmp[k++] = b; j++; }
      }
      while (i < mid) tmp[k++] = out[i++]!;
      while (j < right) tmp[k++] = out[j++]!;
      for (let p = left; p < right; p++) out[p] = tmp[p]!;
    }
  }
  return out;
}
function sameIntent(actual: unknown, expected: Intent): boolean {
  const keys = expected.version === 2 ? INTENT_V2_KEYS : INTENT_V1_KEYS;
  const a = exactOwnData(actual, keys);
  if (!a) return false;
  if (!objectIs(a.version, expected.version) ||
      a.intentId !== expected.intentId ||
      a.account !== expected.account ||
      a.action !== expected.action ||
      a.state !== expected.state ||
      !objectIs(a.walletGeneration, expected.walletGeneration) ||
      a.expectedEscrowState !== expected.expectedEscrowState ||
      a.preparedRequest !== expected.preparedRequest ||
      a.replacementOf !== expected.replacementOf ||
      !objectIs(a.createdAt, expected.createdAt) ||
      !objectIs(a.updatedAt, expected.updatedAt)) {
    return false;
  }
  const b = exactOwnData(a.binding, BINDING_KEYS);
  if (!b ||
      b.chain !== expected.binding.chain ||
      b.networkId !== expected.binding.networkId ||
      b.deploymentId !== expected.binding.deploymentId ||
      b.tradeId !== expected.binding.tradeId) {
    return false;
  }
  if (expected.submission.chain === 'evm') {
    const s = exactOwnData(a.submission, EVM_SUBMISSION_KEYS);
    if (!s || s.chain !== 'evm' || s.hash !== expected.submission.hash || s.nonce !== expected.submission.nonce) {
      return false;
    }
  } else {
    const s = exactOwnData(a.submission, SOLANA_SUBMISSION_KEYS);
    if (!s || s.chain !== 'solana' ||
        s.signature !== expected.submission.signature ||
        s.blockhash !== expected.submission.blockhash ||
        s.lastValidBlockHeight !== expected.submission.lastValidBlockHeight) {
      return false;
    }
  }
  if (expected.version === 2) {
    if (expected.sendMarkedAt === null) {
      if (a.sendMarkedAt !== null) return false;
    } else if (!objectIs(a.sendMarkedAt, expected.sendMarkedAt)) {
      return false;
    }
    if (a.originProfileId !== expected.originProfileId) return false;
  }
  return true;
}
function isRecordKind(kind: unknown): kind is PrivateRecordV1['kind'] {
  return kind === 'identity' || kind === 'preference' || kind === 'trade' || kind === 'chat' || kind === 'journal';
}
function snapshot(input: unknown): readonly Readonly<PrivateRecordV1>[] {
  const ids = new NativeSet<string>();
  let size = 2;
  const items = array(input, MAX_RECORDS);
  const result: Readonly<PrivateRecordV1>[] = [];
  for (let i = 0; i < items.length; i++) {
    const r = exactOwnData(items[i], RECORD_KEYS);
    if (!r) return fail('INVALID_INPUT');
    if (!isLowerHex(r.id, 32) ||
        reflectApply(setHas, ids, [r.id]) || !isRecordKind(r.kind) ||
        !integer(r.schemaVersion) || r.schemaVersion < 1 ||
        typeof r.payload !== 'string' || r.payload.length > MAX_ENCODED_PAYLOAD_CHARS) {
      return fail('INVALID_INPUT');
    }
    reflectApply(setAdd, ids, [r.id]);
    size += recordJsonLength(r.kind, r.schemaVersion, r.payload) + 1;
    if (size > MAX_SNAPSHOT_JSON_BYTES) return fail('LIMIT_EXCEEDED');
    result[i] = objectFreeze(r) as unknown as Readonly<PrivateRecordV1>;
  }
  return objectFreeze(result);
}
function classify(record: Readonly<PrivateRecordV1>): RetentionCandidate | null {
  if (!objectIs(record.schemaVersion, 1)) return null;
  try {
    if (record.kind === 'trade') {
      const saved = parseSavedReviewPayload(record.payload, record.schemaVersion);
      if (!saved) return null;
      reflectApply(typedArrayFill, saved.terms, [0]);
      // Saved review v1 contains no collection timestamp. Never invent an age from its file or terms.
      return objectFreeze({ record, purpose: 'saved-terms-review', reviewTimestamp: null, conversationId: null, receivedSequence: null });
    }
    if (record.kind === 'journal') {
      const intent = decodeIntentPayload(record.payload);
      if ((intent.state !== 'finalized' && intent.state !== 'failed') || !integer(intent.updatedAt)) return null;
      return objectFreeze({ record, purpose: 'terminal-intent', reviewTimestamp: intent.updatedAt, conversationId: null, receivedSequence: null });
    }
    if (record.kind === 'chat') {
      const bytes = decodeBase64url(record.payload, 1, MAX_PAYLOAD_BYTES);
      try {
        const r = exactOwnData(parseStrictJsonBytes(bytes, MAX_PAYLOAD_BYTES), CHAT_KEYS);
        if (!r || r.format !== 'p2p-offramp-chat-history' || !objectIs(r.version, 1) ||
            !isLowerHex(r.conversationId, 64) ||
            !integer(r.receivedSequence) || r.receivedSequence < 1 || !integer(r.receivedAt) ||
            !r.wrap || typeof r.wrap !== 'object') {
          return null;
        }
        return objectFreeze({ record, purpose: 'chat-history', reviewTimestamp: r.receivedAt, conversationId: r.conversationId, receivedSequence: r.receivedSequence });
      } finally {
        reflectApply(typedArrayFill, bytes, [0]);
      }
    }
  } catch {/* Unknown, damaged, future or opaque namespaces are retained. */}
  return null;
}

export class RetentionService {
  readonly #vault: RetentionVault;
  readonly #lease: VaultSessionLease;
  readonly #authority: NativeRetentionAuthority | undefined;
  #closed = false;
  #active: Job | undefined;
  #plans = new NativeWeakMap<object, PlanState>();
  constructor(vault: RetentionVault, session: VaultSession, authority?: NativeRetentionAuthority) {
    this.#vault = vault;
    this.#authority = authority;
    this.#lease = unwrap(vault.captureSession(session, () => this.dispose()));
  }
  dispose(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#active) abortController(this.#active.controller);
    this.#plans = new NativeWeakMap();
    this.#lease?.dispose();
  }
  #guard(job: Job): Readonly<VaultSession> {
    const session = this.#lease.current();
    if (this.#closed || !session) return fail('LOCKED');
    if (isAborted(job.signal)) return fail('CANCELLED');
    if (!objectIs(session.revision, job.revision)) return fail('CONFLICT');
    return session;
  }
  async #run<T>(signal: AbortSignal | undefined, operation: (job: Job) => Promise<T>): Promise<RetentionResult<T>> {
    if (signal !== undefined && !isValidAbortSignal(signal)) return error('INVALID_INPUT');
    if (signal) {
      const preAborted = tryIsAborted(signal);
      if (preAborted === null) return error('INVALID_INPUT');
      if (preAborted) return error('CANCELLED');
    }
    if (this.#active) return error('CONFLICT');
    if (!NativeAbortController || !abortControllerAbort || !abortControllerSignalGet || !abortSignalAbortedGet) {
      return error('UNAVAILABLE');
    }
    let job: Job | undefined;
    let listenerAttached = false;
    const abort = (): void => { if (job) abortController(job.controller); };
    try {
      const session = this.#lease.current();
      if (this.#closed || !session) return error('LOCKED');
      const controller = new NativeAbortController();
      const jobSignal = controllerSignal(controller);
      job = { revision: session.revision, controller, signal: jobSignal };
      this.#active = job;
      if (signal) {
        try {
          listen(signal, abort);
          listenerAttached = true;
        } catch {
          return error('INVALID_INPUT');
        }
        const postAborted = tryIsAborted(signal);
        if (postAborted === null) return error('INVALID_INPUT');
        if (postAborted) abort();
      }
      return { ok: true, value: await operation(job) };
    } catch (thrown) {
      const code = getFailureCode(thrown);
      if (code !== undefined) return error(code);
      return error('UNAVAILABLE');
    } finally {
      if (listenerAttached && signal) {
        try { unlisten(signal, abort); } catch {/* invalid foreign signal has no authority */}
      }
      if (this.#active === job) this.#active = undefined;
    }
  }
  async #scan(job: Job): Promise<RetentionScope> {
    const session = this.#guard(job);
    const fresh = unwrap(await this.#vault.assertFresh(session.sessionId, job.signal));
    this.#guard(job);
    if (!objectIs(fresh, job.revision)) return fail('CONFLICT');
    const records = snapshot(unwrap(await this.#vault.list(session.sessionId)));
    this.#guard(job);
    const candidates: RetentionCandidate[] = [];
    let count = 0;
    for (let i = 0; i < records.length; i++) {
      const classified = classify(records[i]!);
      if (classified !== null) candidates[count++] = classified;
    }
    return objectFreeze({ profileId: session.profileId, revision: job.revision, records, candidates: objectFreeze(candidates) });
  }
  async #review(scope: RetentionScope, job: Job): Promise<NativeRetentionLease | undefined> {
    if (!this.#authority) return undefined;
    const received = await this.#authority.reviewNative(scope, job.signal);
    let dispose: (() => void) | undefined;
    try {
      const raw = exactOwnData(received, PROOF_KEYS);
      if (!raw) throw new NativeError('Invalid proof.');
      if (typeof raw.dispose !== 'function' || typeof raw.current !== 'function') return fail('NATIVE_PROOF_REQUIRED');
      const disposeMethod = raw.dispose as (this: unknown) => void;
      const currentMethod = raw.current as (this: unknown) => unknown;
      let disposed = false;
      dispose = () => {
        if (disposed) return;
        disposed = true;
        reflectApply(disposeMethod, received, []);
      };
      this.#guard(job);
      if (raw.scope !== scope || reflectApply(currentMethod, received, []) !== true) return fail('NATIVE_PROOF_REQUIRED');
      const ids = array(raw.safeRecordIds, MAX_RECORDS);
      const allowed = new NativeMap<string, RetentionCandidate>();
      for (let i = 0; i < scope.candidates.length; i++) {
        const c = scope.candidates[i]!;
        reflectApply(mapSet, allowed, [c.record.id, c]);
      }
      const selected = new NativeSet<string>();
      const selectedList: string[] = [];
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i];
        if (typeof id !== 'string' || reflectApply(setHas, selected, [id]) ||
            reflectApply(mapGet, allowed, [id]) === undefined) {
          return fail('NATIVE_PROOF_REQUIRED');
        }
        reflectApply(setAdd, selected, [id]);
        selectedList[selectedList.length] = id;
      }
      // Existing durable history requires sequences 1..N. No partial-conversation deletion is allowed.
      const conversations = new NativeMap<string, { total: number; selected: number; sequences: number[] }>();
      const conversationKeys: string[] = [];
      let classifiedChat = 0;
      for (let i = 0; i < scope.candidates.length; i++) {
        const c = scope.candidates[i]!;
        if (c.conversationId !== null) {
          classifiedChat++;
          let group = reflectApply(mapGet, conversations, [c.conversationId]) as
            { total: number; selected: number; sequences: number[] } | undefined;
          if (!group) {
            group = { total: 0, selected: 0, sequences: [] };
            reflectApply(mapSet, conversations, [c.conversationId, group]);
            conversationKeys[conversationKeys.length] = c.conversationId;
          }
          group.total++;
          group.sequences[group.sequences.length] = c.receivedSequence ?? 0;
          if (reflectApply(setHas, selected, [c.record.id])) group.selected++;
        }
      }
      const chosen: { total: number; selected: number; sequences: number[] }[] = [];
      for (let i = 0; i < conversationKeys.length; i++) {
        const group = reflectApply(mapGet, conversations, [conversationKeys[i]!]) as
          { total: number; selected: number; sequences: number[] };
        if (group.selected > 0) chosen[chosen.length] = group;
      }
      // Fail closed: an unclassifiable (malformed/future/opaque) chat record cannot be excluded from any selected conversation.
      if (chosen.length > 0) {
        let totalChatRecords = 0;
        for (let i = 0; i < scope.records.length; i++) {
          if (scope.records[i]!.kind === 'chat') totalChatRecords++;
        }
        if (totalChatRecords !== classifiedChat) return fail('NATIVE_PROOF_REQUIRED');
      }
      for (let i = 0; i < chosen.length; i++) {
        const group = chosen[i]!;
        if (group.selected !== group.total) return fail('NATIVE_PROOF_REQUIRED');
        const sequences = mergeSortNumbers(group.sequences);
        for (let j = 0; j < sequences.length; j++) {
          if (sequences[j] !== j + 1) return fail('NATIVE_PROOF_REQUIRED');
        }
      }
      this.#guard(job);
      if (reflectApply(currentMethod, received, []) !== true) return fail('NATIVE_PROOF_REQUIRED');
      this.#guard(job);
      const current = (): boolean => {
        if (disposed) return false;
        const value = reflectApply(currentMethod, received, []);
        this.#guard(job);
        return value === true && !disposed;
      };
      return objectFreeze({ scope, safeRecordIds: objectFreeze(selectedList), current, dispose });
    } catch (thrown) {
      try { dispose?.(); } catch {/* do not expose callback failures */}
      throw thrown;
    }
  }

  /** Local classification only. This never invokes the native authority or performs network work. */
  planRetention(nowMs: number, signal?: AbortSignal): Promise<RetentionResult<RetentionPlan>> {
    return this.#plan(nowMs, false, signal);
  }
  /** Explicit native dependency review, separate from the offline age/count preview. */
  reviewRetention(nowMs: number, signal?: AbortSignal): Promise<RetentionResult<RetentionPlan>> {
    return this.#plan(nowMs, true, signal);
  }
  #plan(nowMs: number, nativeReview: boolean, signal?: AbortSignal): Promise<RetentionResult<RetentionPlan>> {
    return this.#run(signal, async job => {
      if (!integer(nowMs)) return fail('INVALID_INPUT');
      const scope = await this.#scan(job);
      const proof = nativeReview ? await this.#review(scope, job) : undefined;
      let plan: RetentionPlan;
      let selected: readonly string[];
      try {
        this.#guard(job);
        selected = proof ? objectFreeze(mergeSortStrings(proof.safeRecordIds)) : objectFreeze([] as string[]);
        if (proof && proof.current() !== true) return fail('NATIVE_PROOF_REQUIRED');
        let archiveReviewCount = 0;
        for (let i = 0; i < scope.candidates.length; i++) {
          const c = scope.candidates[i]!;
          if (c.reviewTimestamp !== null && c.reviewTimestamp <= nowMs && nowMs - c.reviewTimestamp >= RETENTION_REVIEW_AGE_MS) {
            archiveReviewCount++;
          }
        }
        plan = objectFreeze({
          version: 1,
          revision: job.revision,
          archiveReviewCount,
          reviewedDeleteCount: selected.length,
          protectedCount: scope.records.length - selected.length,
          logicalOnly: true,
          backupAndRemoteCopiesUnaffected: true,
        });
      } finally {
        proof?.dispose();
      }
      // Cleanup is an external callback too: it must finish before the final owned session check.
      this.#guard(job);
      reflectApply(weakMapSet, this.#plans, [plan, { revision: job.revision, selected }]);
      return plan;
    });
  }
  /** The caller's explicit consent revision is the reviewed plan's revision, not persisted approval metadata. */
  deleteReviewedRecords(plan: RetentionPlan, consent: RetentionConsent, signal?: AbortSignal): Promise<RetentionResult<RetentionDeleteReceipt>> {
    return this.#run(signal, async job => {
      const stored = (typeof plan === 'object' && plan !== null)
        ? (reflectApply(weakMapGet, this.#plans, [plan]) as PlanState | undefined)
        : undefined;
      if (!stored) return fail('INVALID_INPUT');
      const c = exactOwnData(consent, CONSENT_KEYS);
      if (!c || !objectIs(c.version, 1) || !objectIs(c.expectedRevision, stored.revision) ||
          !objectIs(c.consentRevision, stored.revision) || c.reviewed !== true ||
          c.logicalOnly !== true || c.backupAndRemoteLimitsAcknowledged !== true) {
        return fail('INVALID_INPUT');
      }
      if (!objectIs(stored.revision, job.revision)) return fail('CONFLICT');
      if (stored.selected.length === 0) return fail('NATIVE_PROOF_REQUIRED');
      if (stored.selected.length > MAX_RETENTION_DELETES) return fail('LIMIT_EXCEEDED');
      const scope = await this.#scan(job);
      const proof = await this.#review(scope, job);
      try {
        if (!proof) return fail('NATIVE_PROOF_REQUIRED');
        const selected = mergeSortStrings(proof.safeRecordIds);
        if (selected.length !== stored.selected.length) return fail('CONFLICT');
        for (let i = 0; i < selected.length; i++) {
          if (selected[i] !== stored.selected[i]) return fail('CONFLICT');
        }
        const guard = (): void => {
          this.#guard(job);
          if (proof.current() !== true) return fail('NATIVE_PROOF_REQUIRED');
          this.#guard(job);
        };
        guard();
        const ops: { op: 'delete'; id: string }[] = [];
        for (let i = 0; i < selected.length; i++) {
          ops[i] = { op: 'delete', id: selected[i]! };
        }
        const revision = unwrap(await this.#vault.commit(this.#guard(job).sessionId, job.revision, ops, job.signal, guard));
        // G02 success is durable. A subsequent lock/cancel cannot turn it into a false failure.
        reflectApply(weakMapDelete, this.#plans, [plan]);
        return objectFreeze({ revision, deletedCount: selected.length, logicalOnly: true, backupAndRemoteCopiesUnaffected: true });
      } finally {
        try { proof?.dispose(); } catch {/* cleanup cannot reverse a durable commit */}
      }
    });
  }
}

/** Structural ports of the EXISTING G12 lifecycle journal/coordinator; this module owns no chain decoder. */
export interface RetentionJournalPort {
  list(signal?:AbortSignal):Promise<CoreResult<readonly Intent[]>>;
  currentRevision():number|null;
  isTerminalVerified(intentId:string):boolean;
}
export interface RetentionReconcilerPort {
  reconcile(intentId:string,signal?:AbortSignal):Promise<CoreResult<{
    readonly outcome:string; readonly intent:Intent; readonly evidence:string; readonly escrowState:string|null;
  }>>;
}
/** Worker-private live capability minted only after actual finalized native payout/credit checks.
 * Imported receipts or a terminal status are not a payout closure. The producer must read the
 * correct asset/recipient at coherent canonical anchors and revoke on scope/source/freshness changes.
 */
export interface NativePayoutClosureLease {
  readonly scope:RetentionScope; readonly intents:readonly Intent[];
  current():boolean; dispose():void;
}
export interface NativePayoutClosureAuthority {
  reviewPayoutClosure(scope:RetentionScope,intents:readonly Intent[],signal:AbortSignal):Promise<NativePayoutClosureLease>;
}
export interface JournalRetentionOptions {
  readonly vault:RetentionVault; readonly session:VaultSession;
  /** Reconciliation must use a read-only vault; needed transitions require ordinary reconciliation first. */
  readonly journal:RetentionJournalPort; readonly reconciler:RetentionReconcilerPort;
  readonly payoutClosure?:NativePayoutClosureAuthority;
  /** Maintained source/lifecycle capability, never imported freshness metadata. Invalidate on native source changes. */
  readonly currentScope:()=>boolean;
  readonly now?:()=>number; readonly maxAgeMs?:number;
}
/** Narrow real adapter: journal-only profiles, EVM finalized/failed records AND released/refunded escrow, current native reconciliation and a live exact-scope native payout-closure lease.
 * Saved terms, chat, identities, opaque payloads and nonterminal profiles remain unsupported by THIS adapter.
 * An actual reconciliation that changes the G02 revision requires a new explicit review; no hidden retry/write.
 */
export class JournalNativeRetentionAuthority implements NativeRetentionAuthority {
  readonly #lease: VaultSessionLease;
  readonly #journal: RetentionJournalPort;
  readonly #reconciler: RetentionReconcilerPort;
  readonly #payoutClosure: NativePayoutClosureAuthority | undefined;
  readonly #currentScope: () => boolean;
  readonly #now: () => number;
  readonly #maxAge: number;
  #disposed = false;
  #epoch = 0;
  #active: AbortController | undefined;
  constructor(options: JournalRetentionOptions) {
    if (typeof options !== 'object' || options === null || arrayIsArray(options)) throw new Failure('INVALID_INPUT');
    let proto: unknown;
    let vaultVal: unknown, sessionVal: unknown, journalVal: unknown, reconcilerVal: unknown;
    let payoutVal: unknown, currentScopeVal: unknown, nowVal: unknown, maxAgeVal: unknown;
    try {
      proto = objectGetPrototypeOf(options);
      if (proto !== objectPrototype && proto !== null) throw new Failure('INVALID_INPUT');
      vaultVal = readOwnData(options, 'vault');
      sessionVal = readOwnData(options, 'session');
      journalVal = readOwnData(options, 'journal');
      reconcilerVal = readOwnData(options, 'reconciler');
      payoutVal = readOwnData(options, 'payoutClosure');
      currentScopeVal = readOwnData(options, 'currentScope');
      nowVal = readOwnData(options, 'now');
      maxAgeVal = readOwnData(options, 'maxAgeMs');
    } catch {
      throw new Failure('INVALID_INPUT');
    }
    if (vaultVal === ABSENT || vaultVal === ACCESSOR || typeof vaultVal !== 'object' || vaultVal === null ||
        sessionVal === ABSENT || sessionVal === ACCESSOR ||
        journalVal === ABSENT || journalVal === ACCESSOR || typeof journalVal !== 'object' || journalVal === null ||
        reconcilerVal === ABSENT || reconcilerVal === ACCESSOR || typeof reconcilerVal !== 'object' || reconcilerVal === null ||
        payoutVal === ACCESSOR || currentScopeVal === ACCESSOR || nowVal === ACCESSOR || maxAgeVal === ACCESSOR) {
      throw new Failure('INVALID_INPUT');
    }
    const maxAge = maxAgeVal === ABSENT || maxAgeVal === undefined ? 5000 : maxAgeVal;
    const nowFn = nowVal === ABSENT || nowVal === undefined ? defaultMonotonicNow : nowVal;
    const payoutClosure = payoutVal === ABSENT || payoutVal === undefined ? undefined : payoutVal;
    if (payoutClosure !== undefined && (typeof payoutClosure !== 'object' || payoutClosure === null)) {
      throw new Failure('INVALID_INPUT');
    }
    if (typeof currentScopeVal !== 'function' || typeof nowFn !== 'function' ||
        !integer(maxAge) || maxAge < 1 || maxAge > 30_000) {
      throw new Failure('INVALID_INPUT');
    }
    this.#journal = journalVal as RetentionJournalPort;
    this.#reconciler = reconcilerVal as RetentionReconcilerPort;
    this.#payoutClosure = payoutClosure as NativePayoutClosureAuthority | undefined;
    this.#currentScope = currentScopeVal as () => boolean;
    this.#now = nowFn as () => number;
    this.#maxAge = maxAge;
    this.#lease = unwrap((vaultVal as RetentionVault).captureSession(sessionVal as VaultSession, () => this.dispose()));
  }
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#epoch++;
    if (this.#active) abortController(this.#active);
    this.#lease?.dispose();
  }
  async reviewNative(scope: RetentionScope, external: AbortSignal): Promise<NativeRetentionLease> {
    if (!isValidAbortSignal(external)) return fail('INVALID_INPUT');
    const preAborted = tryIsAborted(external);
    if (preAborted === null) return fail('INVALID_INPUT');
    if (preAborted) return fail('NATIVE_PROOF_REQUIRED');
    if (!NativeAbortController || !abortControllerAbort || !abortControllerSignalGet || !abortSignalAbortedGet) {
      return fail('UNAVAILABLE');
    }
    const controller = new NativeAbortController();
    const signal = controllerSignal(controller);
    const abort = (): void => abortController(controller);
    let listenerAttached = false;
    try {
      listen(external, abort);
      listenerAttached = true;
    } catch {
      return fail('INVALID_INPUT');
    }
    const postAborted = tryIsAborted(external);
    if (postAborted === null) {
      try { unlisten(external, abort); } catch {/* invalid foreign signal has no authority */}
      return fail('INVALID_INPUT');
    }
    if (postAborted) {
      try { unlisten(external, abort); } catch {/* invalid foreign signal has no authority */}
      return fail('NATIVE_PROOF_REQUIRED');
    }
    const epoch = ++this.#epoch;
    if (this.#active) abortController(this.#active);
    this.#active = controller;
    let payoutDispose: (() => void) | undefined;
    let payoutCurrent: (() => boolean) | undefined;
    let proofDisposed = false;
    let handedOff = false;
    let last = numberNaN;
    let started = numberNaN;
    // No injected callback may run after this final owned lifecycle predicate.
    const ownedCurrent = (): boolean =>
      !this.#disposed && !proofDisposed && this.#epoch === epoch && !isAborted(signal) && tryIsAborted(external) === false;
    const dispose = (): void => {
      if (proofDisposed) return;
      proofDisposed = true;
      try {
        if (listenerAttached) {
          try { unlisten(external, abort); } catch {/* invalid foreign signal has no authority */}
        }
      } finally {
        abortController(controller);
        try { payoutDispose?.(); } catch {/* Cleanup cannot alter a durable outcome. */}
        if (this.#active === controller) this.#active = undefined;
      }
    };
    try {
      if (typeof scope !== 'object' || scope === null) return fail('NATIVE_PROOF_REQUIRED');
      let scopeProfileId: unknown, scopeRevision: unknown, scopeRecordsVal: unknown, scopeCandidatesVal: unknown;
      try {
        scopeProfileId = readOwnData(scope, 'profileId');
        scopeRevision = readOwnData(scope, 'revision');
        scopeRecordsVal = readOwnData(scope, 'records');
        scopeCandidatesVal = readOwnData(scope, 'candidates');
      } catch {
        return fail('NATIVE_PROOF_REQUIRED');
      }
      if (typeof scopeProfileId !== 'string' || !integer(scopeRevision)) {
        return fail('NATIVE_PROOF_REQUIRED');
      }
      const current = (): boolean => {
        try {
          if (!ownedCurrent()) return false;
          const time = this.#now();
          const sourceCurrent = this.#currentScope();
          const revision = this.#journal.currentRevision();
          const session = this.#lease.current();
          if (sourceCurrent !== true || !session || session.profileId !== scopeProfileId ||
              !objectIs(session.revision, scopeRevision) || !objectIs(revision, scopeRevision) ||
              typeof time !== 'number' || !numberIsFinite(time) || objectIs(time, -0) ||
              time < last || time < started || time - started >= this.#maxAge) {
            return false;
          }
          last = time;
          return ownedCurrent();
        } catch {
          return false;
        }
      };
      const guard = (): void => { if (!current()) return fail('NATIVE_PROOF_REQUIRED'); };
      const reviewPayout = this.#payoutClosure ? this.#payoutClosure.reviewPayoutClosure : undefined;
      if (typeof reviewPayout !== 'function') return fail('NATIVE_PROOF_REQUIRED');
      started = last = this.#now();
      if (typeof started !== 'number' || !numberIsFinite(started) || started < 0 || objectIs(started, -0)) {
        return fail('NATIVE_PROOF_REQUIRED');
      }
      guard();
      let rawRecords: unknown[];
      let rawCandidates: unknown[];
      try {
        rawRecords = array(scopeRecordsVal, MAX_RETENTION_DELETES);
        rawCandidates = array(scopeCandidatesVal, MAX_RETENTION_DELETES);
      } catch {
        return fail('NATIVE_PROOF_REQUIRED');
      }
      if (rawRecords.length < 1 || rawRecords.length > MAX_RETENTION_DELETES ||
          rawCandidates.length !== rawRecords.length) {
        return fail('NATIVE_PROOF_REQUIRED');
      }
      const snappedIds: string[] = [];
      const snappedPayloads: string[] = [];
      for (let i = 0; i < rawRecords.length; i++) {
        const rec = exactOwnData(rawRecords[i], RECORD_KEYS);
        const cand = exactOwnData(rawCandidates[i], CANDIDATE_KEYS);
        if (!rec || !cand || rec.kind !== 'journal' || !objectIs(rec.schemaVersion, 1) ||
            typeof rec.id !== 'string' || typeof rec.payload !== 'string' ||
            cand.purpose !== 'terminal-intent') {
          return fail('NATIVE_PROOF_REQUIRED');
        }
        snappedIds[i] = rec.id;
        snappedPayloads[i] = rec.payload;
      }
      const expectedList: Intent[] = [];
      const seenIntentIds = new NativeSet<string>();
      for (let i = 0; i < snappedPayloads.length; i++) {
        const intent = decodeIntentPayload(snappedPayloads[i]!);
        if (intent.binding.chain !== 'evm' || (intent.state !== 'finalized' && intent.state !== 'failed')) {
          return fail('NATIVE_PROOF_REQUIRED');
        }
        reflectApply(setAdd, seenIntentIds, [intent.intentId]);
        expectedList[i] = intent;
      }
      if ((reflectApply(setSizeGet, seenIntentIds, []) as number) !== expectedList.length) {
        return fail('NATIVE_PROOF_REQUIRED');
      }
      const expected = objectFreeze(expectedList);
      const listed = await this.#journal.list(signal);
      guard();
      if (typeof listed !== 'object' || listed === null || readOwnData(listed, 'ok') !== true) {
        return fail('NATIVE_PROOF_REQUIRED');
      }
      const listedValue = readOwnData(listed, 'value');
      if (listedValue === ABSENT || listedValue === ACCESSOR) return fail('NATIVE_PROOF_REQUIRED');
      const actual = array(listedValue, MAX_RETENTION_DELETES);
      if (actual.length !== expected.length) return fail('NATIVE_PROOF_REQUIRED');
      for (let i = 0; i < actual.length; i++) {
        if (!sameIntent(actual[i], expected[i]!)) return fail('NATIVE_PROOF_REQUIRED');
      }
      const verified: string[] = [];
      for (let i = 0; i < expected.length; i++) {
        const intent = expected[i]!;
        guard();
        const result = await this.#reconciler.reconcile(intent.intentId, signal);
        guard();
        if (typeof result !== 'object' || result === null || readOwnData(result, 'ok') !== true) {
          return fail('NATIVE_PROOF_REQUIRED');
        }
        const recVal = exactOwnData(readOwnData(result, 'value'), RECONCILE_VALUE_KEYS);
        if (!recVal || !sameIntent(recVal.intent, intent) ||
            (recVal.outcome !== 'finalized' && recVal.outcome !== 'reverted') ||
            (recVal.escrowState !== 'released' && recVal.escrowState !== 'refunded') ||
            typeof recVal.evidence !== 'string' || recVal.evidence === 'none' ||
            this.#journal.isTerminalVerified(intent.intentId) !== true) {
          return fail('NATIVE_PROOF_REQUIRED');
        }
        verified[verified.length] = intent.intentId;
      }
      let received: NativePayoutClosureLease;
      try {
        received = await reflectApply(reviewPayout, this.#payoutClosure, [scope, expected, signal]) as NativePayoutClosureLease;
      } catch {
        return fail('NATIVE_PROOF_REQUIRED');
      }
      const payout = exactOwnData(received, PAYOUT_KEYS);
      if (!payout || typeof payout.current !== 'function' || typeof payout.dispose !== 'function') {
        return fail('NATIVE_PROOF_REQUIRED');
      }
      const payoutCurrentMethod = payout.current as (this: unknown) => unknown;
      const payoutDisposeMethod = payout.dispose as (this: unknown) => void;
      let payoutDisposed = false;
      payoutDispose = () => {
        if (payoutDisposed) return;
        payoutDisposed = true;
        reflectApply(payoutDisposeMethod, received, []);
      };
      payoutCurrent = () => {
        if (payoutDisposed) return false;
        const result = reflectApply(payoutCurrentMethod, received, []);
        return result === true && !payoutDisposed;
      };
      guard();
      // These are live original object identities, not a cloneable receipt or imported paid flag.
      if (payout.scope !== scope || payout.intents !== expected || !payoutCurrent()) {
        return fail('NATIVE_PROOF_REQUIRED');
      }
      guard();
      const proofCurrent = (): boolean => {
        if (!current() || !payoutCurrent?.()) return false;
        for (let i = 0; i < verified.length; i++) {
          if (this.#journal.isTerminalVerified(verified[i]!) !== true) return false;
        }
        // Source/terminal callbacks may retire the payout lease while returning true. End with both payout and owned lifecycle checks.
        return current() && payoutCurrent?.() === true && ownedCurrent();
      };
      if (!proofCurrent()) return fail('NATIVE_PROOF_REQUIRED');
      const proof = objectFreeze({ scope, safeRecordIds: objectFreeze(snappedIds), current: proofCurrent, dispose });
      handedOff = true;
      return proof;
    } finally {
      if (!handedOff) dispose();
    }
  }
}
