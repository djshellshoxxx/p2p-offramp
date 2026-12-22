/** Local-only meetup data helpers. A parsed value is never sensor, network or settlement authority. */
export type MeetupErrorCode = 'INVALID_INPUT' | 'UNSUPPORTED_VERSION' | 'UNSUPPORTED_LATITUDE' | 'UNSUPPORTED_RESOLUTION' |
  'INACCURATE' | 'STALE_GENERATION' | 'CONSENT_REVOKED' | 'RNG_UNAVAILABLE' | 'EXHAUSTED' | 'CLOCK_ROLLBACK' |
  'LEDGER_UNAVAILABLE' | 'LOCKED' | 'CONFLICT' | 'CANCELLED' | 'TIMEOUT' | 'CAPACITY_EXCEEDED' | 'INTEGRITY_FAILURE' | 'EXPIRED';
export type MeetupResult<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; error: Readonly<{ code: MeetupErrorCode }> }>;
const failures = new WeakMap<object, MeetupErrorCode>();
export function stop(code: MeetupErrorCode = 'INVALID_INPUT'): never { const error = new Error('Local meetup operation unavailable.'); failures.set(error, code); throw error; }
export function codeOf(error: unknown, fallback: MeetupErrorCode = 'INVALID_INPUT'): MeetupErrorCode {
  return typeof error === 'object' && error !== null ? failures.get(error) ?? fallback : fallback;
}
/** Native adapters return fixed data; malformed diagnostics cannot execute an accessor or inherit a code. */
export function vaultFailureCode(input: unknown): 'LOCKED' | 'CANCELLED' | 'CONFLICT' | 'LEDGER_UNAVAILABLE' {
  try {
    const wrapper = input && typeof input === 'object' ? Object.getOwnPropertyDescriptor(input, 'error') : undefined;
    const error = wrapper && 'value' in wrapper ? wrapper.value : undefined;
    const descriptor = error && typeof error === 'object' ? Object.getOwnPropertyDescriptor(error, 'code') : undefined;
    const code = descriptor && 'value' in descriptor ? descriptor.value : undefined;
    if (code === 'LOCKED' || code === 'CANCELLED' || code === 'CONFLICT') return code;
  } catch { /* Provider diagnostics remain unavailable. */ }
  return 'LEDGER_UNAVAILABLE';
}
export const success = <T>(value: T): MeetupResult<T> => Object.freeze({ ok: true, value });
export const failure = <T = never>(code: MeetupErrorCode): MeetupResult<T> => Object.freeze({ ok: false, error: Object.freeze({ code }) });
export function result<T>(work: () => T): MeetupResult<T> { try { return success(work()); } catch (error) { return failure(codeOf(error)); } }
function reflect<T>(read: () => T): T { try { return read(); } catch { return stop(); } }
export function data(input: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || reflect(() => Array.isArray(input))) return stop();
  const proto: unknown = reflect(() => Object.getPrototypeOf(input));
  if (proto !== Object.prototype && proto !== null) return stop();
  const keys = reflect(() => Reflect.ownKeys(input));
  if (keys.length > required.length + optional.length || keys.some(key => typeof key !== 'string' || ![...required, ...optional].includes(key))) return stop();
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of [...required, ...optional]) {
    const descriptor = reflect(() => Object.getOwnPropertyDescriptor(input, key));
    if (!descriptor) { if (required.includes(key)) return stop(); continue; }
    if (!descriptor.enumerable || !('value' in descriptor)) return stop();
    out[key] = descriptor.value;
  }
  return out;
}
export function list(input: unknown, limit: number): unknown[] {
  if (!reflect(() => Array.isArray(input)) || reflect(() => Object.getPrototypeOf(input)) !== Array.prototype) return stop();
  const length: unknown = reflect(() => Object.getOwnPropertyDescriptor(input, 'length'))?.value;
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) return stop();
  if (length > limit) return stop('CAPACITY_EXCEEDED');
  if (reflect(() => Reflect.ownKeys(input as object)).length !== length + 1) return stop();
  return Array.from({ length }, (_, index) => {
    const descriptor = reflect(() => Object.getOwnPropertyDescriptor(input, String(index)));
    return descriptor?.enumerable && 'value' in descriptor ? descriptor.value as unknown : stop();
  });
}
export const integer = (value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number =>
  typeof value === 'number' && !Object.is(value, -0) && Number.isSafeInteger(value) && value >= min && value <= max ? value : stop();
export const finite = (value: unknown, min: number, max: number, exclusiveMax = false): number =>
  typeof value === 'number' && !Object.is(value, -0) && Number.isFinite(value) && value >= min && (exclusiveMax ? value < max : value <= max) ? value : stop();
export const hex = (value: unknown, length: number): string => typeof value === 'string' && value.length === length && /^[0-9a-f]+$/.test(value) ? value : stop();
export const bool = (value: unknown): boolean => typeof value === 'boolean' ? value : stop();
export const radius = (value: unknown): 500 | 1000 | 2000 => value === 500 || value === 1000 || value === 2000 ? value : stop();
export const EARTH_RADIUS_M = 6_371_008.8;
export const EPOCH_MS = 900_000;
export const DAY_MS = 86_400_000;
export type RandomFill = (bytes: Uint8Array<ArrayBuffer>) => void;
export function webCryptoFill(bytes: Uint8Array<ArrayBuffer>): void { try { globalThis.crypto.getRandomValues(bytes); } catch { return stop('RNG_UNAVAILABLE'); } }
export function randomId(fill: RandomFill): string {
  const bytes = new Uint8Array(16);
  try { fill(bytes); return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join(''); }
  catch { return stop('RNG_UNAVAILABLE'); } finally { bytes.fill(0); }
}
export function distanceM(latA: number, lonA: number, latB: number, lonB: number): number {
  const radians = Math.PI / 180, dLat = (latB - latA) * radians, dLon = (lonB - lonA) * radians;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(latA * radians) * Math.cos(latB * radians) * Math.sin(dLon / 2) ** 2;
  return (2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(Math.min(1, Math.max(0, a))))) || 0;
}
const nativeGetPrototypeOf = Object.getPrototypeOf;
const nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const nativeOwnKeys = Reflect.ownKeys;
const nativeSignalPrototype = AbortSignal.prototype;
const nativeEventTargetPrototype = EventTarget.prototype;
const nativeObjectPrototype = Object.prototype;
const abortSignalAborted = nativeGetOwnPropertyDescriptor(nativeSignalPrototype, 'aborted')!.get!;
const nativeSignalAny = typeof (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any === 'function'
  ? (AbortSignal as unknown as { any: (signals: AbortSignal[]) => AbortSignal }).any.bind(AbortSignal)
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
  options?: boolean | EventListenerOptions,
) => void;
// On Node 24.19.0 (pinned in .devcontainer/Dockerfile), AbortSignal stores state via internal Symbols
// so AbortSignal.any([proxy]) and the aborted getter invoke Proxy traps instead of failing brand checks.
// In browsers (where globalThis.process is absent) and Node >= 24.22, WebIDL/internal-slot brand checks
// reject Proxy(AbortSignal) with zero trap hits; using getBuiltinModule avoids any static node:* import.
const nativeIsProxy: ((value: unknown) => boolean) | undefined = (() => {
  try {
    const ownData = (target: unknown, key: string): unknown => {
      if (typeof target !== 'object' || target === null) return undefined;
      const desc = nativeGetOwnPropertyDescriptor(target, key);
      return desc && 'value' in desc ? desc.value : undefined;
    };
    const proc = (globalThis as { process?: unknown }).process;
    const getBuiltin = ownData(proc, 'getBuiltinModule');
    if (typeof getBuiltin !== 'function') return undefined;
    const mod = Reflect.apply(getBuiltin, proc, ['node:util']);
    const types = ownData(mod, 'types');
    const isProxy = ownData(types, 'isProxy');
    return typeof isProxy === 'function' ? (isProxy as (value: unknown) => boolean).bind(types) : undefined;
  } catch { return undefined; }
})();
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
      nativeSignalAny?.([signal]);
    }
    if (nativeGetPrototypeOf(signal) !== nativeSignalPrototype) return stop();
    if (nativeGetPrototypeOf(nativeSignalPrototype) !== nativeEventTargetPrototype) return stop();
    if (nativeGetPrototypeOf(nativeEventTargetPrototype) !== nativeObjectPrototype) return stop();
    if (
      nativeGetOwnPropertyDescriptor(signal, 'aborted') !== undefined ||
      nativeGetOwnPropertyDescriptor(signal, 'reason') !== undefined ||
      nativeGetOwnPropertyDescriptor(signal, 'constructor') !== undefined
    ) return stop();
    for (const key of nativeOwnKeys(signal)) {
      if (typeof key !== 'symbol') continue;
      const desc = nativeGetOwnPropertyDescriptor(signal, key);
      if (desc && (!('value' in desc) || (nativeIsProxy && typeof desc.value === 'object' && desc.value !== null && nativeIsProxy(desc.value)))) {
        return stop();
      }
    }
    const aborted = Reflect.apply(abortSignalAborted, signal, []);
    return typeof aborted === 'boolean' ? aborted : stop();
  } catch { return stop(); }
}
export function checkSignal(signal?: AbortSignal): void {
  if (signalAborted(signal)) return stop('CANCELLED');
}
export function listenSignal(signal: AbortSignal | undefined, listener: () => void): () => void {
  if (signal === undefined) return () => {};
  let attached = false;
  try {
    if (signalAborted(signal)) {
      listener();
      return () => {};
    }
    Reflect.apply(eventTargetAddListener, signal, ['abort', listener, { once: true }]);
    attached = true;
    if (signalAborted(signal)) {
      try { Reflect.apply(eventTargetRemoveListener, signal, ['abort', listener]); } catch { /* Cleanup stays non-throwing. */ }
      attached = false;
      listener();
      return () => {};
    }
  } catch (error) {
    if (attached) {
      try { Reflect.apply(eventTargetRemoveListener, signal, ['abort', listener]); } catch { /* Cleanup stays non-throwing. */ }
    }
    return stop(codeOf(error));
  }
  return () => {
    try { Reflect.apply(eventTargetRemoveListener, signal, ['abort', listener]); } catch { /* Cleanup stays non-throwing. */ }
  };
}
