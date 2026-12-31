/** Read-only startup API presence. Existing AppRuntime and storage services still perform their own
 * initialization, request/time bounds, storage transactions and fail-closed runtime checks.
 * This does not construct a second worker, open a database, test private mode, request a permission,
 * connect a wallet or contact a network. Optional APIs remain independent and may still be denied.
 */
import { CompatibilityError, REQUIRED_CAPABILITIES, OPTIONAL_CAPABILITIES } from './model.ts';

export type RequiredStartupApi = typeof REQUIRED_CAPABILITIES[number];
export type OptionalStartupApi = typeof OPTIONAL_CAPABILITIES[number];
export type StartupApiState = 'present' | 'missing' | 'unavailable';
export type StorageAccessObservation = 'unverified' | 'available' | 'unavailable';
/** Trusted local reads only. Injection is for composition/tests, never imported data or provider methods. */
export type StartupProbePorts = Readonly<Record<RequiredStartupApi | OptionalStartupApi, () => unknown>>;
export type StartupLimitation = 'api-presence-is-not-device-qualification' | 'worker-execution-not-tested' |
  'file-import-export-not-tested' | 'storage-access-not-tested' | 'storage-may-be-evicted' |
  'private-browsing-may-limit-storage' | 'optional-permissions-not-requested';
export interface StartupCapabilitySnapshot {
  readonly mode: 'read-only' | 'runtime-candidate'; readonly evidence: 'local-api-presence';
  readonly required: Readonly<Record<RequiredStartupApi, StartupApiState>>;
  readonly optional: Readonly<Record<OptionalStartupApi, StartupApiState>>;
  readonly storageAccess: StorageAccessObservation; readonly compatibilityStatus: 'untested';
  readonly limitations: readonly StartupLimitation[]; readonly certified: false; readonly economicActionsAllowed: false;
}
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectPrototype = Object.prototype;
const functionPrototype = Function.prototype;
const arrayIsArray = Array.isArray;
const reflectOwnKeys = Reflect.ownKeys;

const REQUIRED_LIST: readonly RequiredStartupApi[] = (() => {
  const out: RequiredStartupApi[] = [];
  for (let i = 0; i < REQUIRED_CAPABILITIES.length; i++) defineDataElement(out, i, REQUIRED_CAPABILITIES[i]!);
  return objectFreeze(out);
})();
const OPTIONAL_LIST: readonly OptionalStartupApi[] = (() => {
  const out: OptionalStartupApi[] = [];
  for (let i = 0; i < OPTIONAL_CAPABILITIES.length; i++) defineDataElement(out, i, OPTIONAL_CAPABILITIES[i]!);
  return objectFreeze(out);
})();
const ALL_KEYS: readonly (RequiredStartupApi | OptionalStartupApi)[] = (() => {
  const out: (RequiredStartupApi | OptionalStartupApi)[] = [];
  let idx = 0;
  for (let i = 0; i < REQUIRED_LIST.length; i++) defineDataElement(out, idx++, REQUIRED_LIST[i]!);
  for (let i = 0; i < OPTIONAL_LIST.length; i++) defineDataElement(out, idx++, OPTIONAL_LIST[i]!);
  return objectFreeze(out);
})();
const SUBTLE_METHODS = objectFreeze(['digest', 'importKey', 'deriveKey', 'encrypt', 'decrypt'] as const);
const MAX_PROTO_DEPTH = 32;

function defineDataElement(target: unknown[], index: number, value: unknown): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(target, index, desc);
}

function isKnownPortKey(candidate: unknown): candidate is RequiredStartupApi | OptionalStartupApi {
  if (typeof candidate !== 'string') return false;
  for (let i = 0; i < ALL_KEYS.length; i++) {
    if (ALL_KEYS[i] === candidate) return true;
  }
  return false;
}

function hasProtoProp(target: unknown, prop: string): boolean {
  if (target === null || (typeof target !== 'object' && typeof target !== 'function')) return false;
  let cur: object | null = target;
  for (let depth = 0; cur !== null && cur !== objectPrototype && cur !== functionPrototype; depth++) {
    if (depth >= MAX_PROTO_DEPTH) throw new CompatibilityError('UNAVAILABLE');
    if (objectHasOwn(cur, prop)) return true;
    cur = objectGetPrototypeOf(cur) as object | null;
  }
  return false;
}
function readProp(target: unknown, prop: string): unknown {
  return hasProtoProp(target, prop) ? (target as Record<string, unknown>)[prop] : undefined;
}
const browserPorts: StartupProbePorts = objectFreeze({
  'secure-context': () => readProp(globalThis, 'isSecureContext') === true,
  webcrypto: () => {
    const crypto = readProp(globalThis, 'crypto');
    if (typeof readProp(crypto, 'getRandomValues') !== 'function') return false;
    const subtle = readProp(crypto, 'subtle');
    for (let i = 0; i < SUBTLE_METHODS.length; i++) {
      if (typeof readProp(subtle, SUBTLE_METHODS[i]!) !== 'function') return false;
    }
    return true;
  },
  // Presence of postMessage/terminate permits the existing runtime to bound an owned local worker.
  // Its actual construction/execution remains untested here and is never represented as device support.
  'bounded-worker': () => {
    const worker = readProp(globalThis, 'Worker');
    if (typeof worker !== 'function') return false;
    const proto = readProp(worker, 'prototype');
    return typeof readProp(proto, 'postMessage') === 'function' && typeof readProp(proto, 'terminate') === 'function';
  },
  indexeddb: () => typeof readProp(readProp(globalThis, 'indexedDB'), 'open') === 'function',
  'file-import': () => {
    if (typeof readProp(globalThis, 'File') !== 'function') return false;
    const blob = readProp(globalThis, 'Blob');
    return typeof blob === 'function' && typeof readProp(readProp(blob, 'prototype'), 'arrayBuffer') === 'function';
  },
  'file-export': () => {
    if (typeof readProp(globalThis, 'Blob') !== 'function') return false;
    const url = readProp(globalThis, 'URL');
    if (typeof readProp(url, 'createObjectURL') !== 'function' || typeof readProp(url, 'revokeObjectURL') !== 'function') return false;
    const anchor = readProp(globalThis, 'HTMLAnchorElement');
    return typeof anchor === 'function' && hasProtoProp(readProp(anchor, 'prototype'), 'download');
  },
  camera: () => typeof readProp(readProp(readProp(globalThis, 'navigator'), 'mediaDevices'), 'getUserMedia') === 'function',
  share: () => typeof readProp(readProp(globalThis, 'navigator'), 'share') === 'function',
  clipboard: () => typeof readProp(readProp(readProp(globalThis, 'navigator'), 'clipboard'), 'writeText') === 'function',
});
function ports(input: unknown): StartupProbePorts {
  try {
    if (!input || typeof input !== 'object' || arrayIsArray(input)) throw new CompatibilityError('INVALID_INPUT');
    const proto: unknown = objectGetPrototypeOf(input);
    if (proto !== objectPrototype && proto !== null) throw new CompatibilityError('INVALID_INPUT');
    const own = reflectOwnKeys(input);
    if (own.length !== ALL_KEYS.length) throw new CompatibilityError('INVALID_INPUT');
    for (let i = 0; i < own.length; i++) {
      if (!isKnownPortKey(own[i])) throw new CompatibilityError('INVALID_INPUT');
    }
    const copy = objectCreate(null) as Record<RequiredStartupApi | OptionalStartupApi, () => unknown>;
    for (let i = 0; i < ALL_KEYS.length; i++) {
      const key = ALL_KEYS[i]!;
      const descriptor = objectGetOwnPropertyDescriptor(input, key);
      if (!descriptor || descriptor.enumerable !== true || !objectHasOwn(descriptor, 'value') || typeof descriptor.value !== 'function') {
        throw new CompatibilityError('INVALID_INPUT');
      }
      copy[key] = descriptor.value as () => unknown;
    }
    return copy;
  } catch { throw new CompatibilityError('INVALID_INPUT'); }
}
function inspect(read: () => unknown): StartupApiState {
  try { const present = read(); return present === true ? 'present' : present === false ? 'missing' : 'unavailable'; }
  catch { return 'unavailable'; }
}
/** Synchronous, bounded local reads. `available` storage may be supplied only by the current trusted
 * runtime after a real operation; it still does not establish persistence across eviction/device loss.
 * A runtime-candidate result permits no action: initialization and all application release gates remain.
 */
export function probeStartupCapabilities(input: StartupProbePorts = browserPorts, storageAccess: StorageAccessObservation = 'unverified'): StartupCapabilitySnapshot {
  if (storageAccess !== 'unverified' && storageAccess !== 'available' && storageAccess !== 'unavailable') {
    throw new CompatibilityError('INVALID_INPUT');
  }
  const observations = ports(input);
  const required = objectCreate(null) as Record<RequiredStartupApi, StartupApiState>;
  const optional = objectCreate(null) as Record<OptionalStartupApi, StartupApiState>;
  for (let i = 0; i < REQUIRED_LIST.length; i++) {
    const key = REQUIRED_LIST[i]!;
    required[key] = inspect(observations[key]);
  }
  for (let i = 0; i < OPTIONAL_LIST.length; i++) {
    const key = OPTIONAL_LIST[i]!;
    optional[key] = inspect(observations[key]);
  }
  if (storageAccess === 'unavailable') required.indexeddb = 'unavailable';
  const limitations: StartupLimitation[] = [];
  let limIdx = 0;
  defineDataElement(limitations, limIdx++, 'api-presence-is-not-device-qualification');
  defineDataElement(limitations, limIdx++, 'worker-execution-not-tested');
  defineDataElement(limitations, limIdx++, 'file-import-export-not-tested');
  if (storageAccess === 'unverified') defineDataElement(limitations, limIdx++, 'storage-access-not-tested');
  defineDataElement(limitations, limIdx++, 'storage-may-be-evicted');
  defineDataElement(limitations, limIdx++, 'private-browsing-may-limit-storage');
  defineDataElement(limitations, limIdx++, 'optional-permissions-not-requested');
  let allRequiredPresent = true;
  for (let i = 0; i < REQUIRED_LIST.length; i++) {
    if (required[REQUIRED_LIST[i]!] !== 'present') { allRequiredPresent = false; break; }
  }
  return objectFreeze({
    mode: allRequiredPresent ? 'runtime-candidate' : 'read-only',
    evidence: 'local-api-presence',
    required: objectFreeze(required),
    optional: objectFreeze(optional),
    storageAccess,
    compatibilityStatus: 'untested',
    limitations: objectFreeze(limitations),
    certified: false,
    economicActionsAllowed: false,
  });
}
