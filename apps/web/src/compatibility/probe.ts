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
const keys: readonly (RequiredStartupApi | OptionalStartupApi)[] = [...REQUIRED_CAPABILITIES, ...OPTIONAL_CAPABILITIES];
const MAX_PROTO_DEPTH = 32;
function hasProtoProp(target: unknown, prop: string): boolean {
  if (target === null || (typeof target !== 'object' && typeof target !== 'function')) return false;
  let cur: object | null = target;
  for (let depth = 0; cur !== null && cur !== Object.prototype && cur !== Function.prototype; depth++) {
    if (depth >= MAX_PROTO_DEPTH) throw new CompatibilityError('UNAVAILABLE');
    if (Object.hasOwn(cur, prop)) return true;
    cur = Object.getPrototypeOf(cur);
  }
  return false;
}
function readProp(target: unknown, prop: string): unknown {
  return hasProtoProp(target, prop) ? (target as Record<string, unknown>)[prop] : undefined;
}
const browserPorts: StartupProbePorts = Object.freeze({
  'secure-context': () => readProp(globalThis, 'isSecureContext') === true,
  webcrypto: () => {
    const crypto = readProp(globalThis, 'crypto');
    if (typeof readProp(crypto, 'getRandomValues') !== 'function') return false;
    const subtle = readProp(crypto, 'subtle');
    return ['digest', 'importKey', 'deriveKey', 'encrypt', 'decrypt'].every(name => typeof readProp(subtle, name) === 'function');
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
    if (!input || typeof input !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) throw new CompatibilityError('INVALID_INPUT');
    const own = Reflect.ownKeys(input);
    if (own.length !== keys.length || own.some(key => typeof key !== 'string' || !keys.includes(key as RequiredStartupApi | OptionalStartupApi))) throw new CompatibilityError('INVALID_INPUT');
    const copy = Object.create(null) as Record<RequiredStartupApi | OptionalStartupApi, () => unknown>;
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(input, key);
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor) || typeof descriptor.value !== 'function') throw new CompatibilityError('INVALID_INPUT');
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
  if (!['unverified', 'available', 'unavailable'].includes(storageAccess)) throw new CompatibilityError('INVALID_INPUT');
  const observations = ports(input);
  const required = Object.create(null) as Record<RequiredStartupApi, StartupApiState>;
  const optional = Object.create(null) as Record<OptionalStartupApi, StartupApiState>;
  for (const key of REQUIRED_CAPABILITIES) required[key] = inspect(observations[key]);
  for (const key of OPTIONAL_CAPABILITIES) optional[key] = inspect(observations[key]);
  if (storageAccess === 'unavailable') required.indexeddb = 'unavailable';
  const limitations: StartupLimitation[] = ['api-presence-is-not-device-qualification', 'worker-execution-not-tested', 'file-import-export-not-tested'];
  if (storageAccess === 'unverified') limitations.push('storage-access-not-tested');
  limitations.push('storage-may-be-evicted', 'private-browsing-may-limit-storage', 'optional-permissions-not-requested');
  return Object.freeze({ mode: REQUIRED_CAPABILITIES.every(key => required[key] === 'present') ? 'runtime-candidate' : 'read-only',
    evidence: 'local-api-presence', required: Object.freeze(required), optional: Object.freeze(optional), storageAccess,
    compatibilityStatus: 'untested', limitations: Object.freeze(limitations), certified: false, economicActionsAllowed: false });
}
