/** Explicit offline comparison data. No parsed claim establishes a chain, key purpose or payment authority. */
export type StealthError = 'INVALID_INPUT' | 'UNSUPPORTED_PROFILE' | 'UNSUPPORTED_SCHEME' | 'PROFILE_MISMATCH' | 'CONTEXT_MISMATCH' |
  'INVALID_POINT' | 'INVALID_SCALAR' | 'HASH_SCALAR_EXCEPTION' | 'POINT_INFINITY' | 'SINGLE_KEY_UNSUPPORTED' | 'KEY_PURPOSE_CONFLICT' |
  'INVALID_HANDLE' | 'RNG_UNAVAILABLE' | 'ENTROPY_EXHAUSTED' | 'CAPACITY_EXCEEDED' | 'CONFLICT' | 'CANCELLED' | 'CLOCK_REVERSED' |
  'TIMEOUT' | 'INCOMPLETE_PAGE' | 'CURSOR_CONFLICT' | 'INTEGRITY_FAILURE' | 'COMMIT_UNKNOWN' | 'LOCKED';
export type StealthResult<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; error: Readonly<{ code: StealthError }> }>;
export interface DiagnosticOnly { readonly diagnosticOnly: true; readonly economicAuthority: false; }
const failures = new WeakMap<object, StealthError>();
export function stop(code: StealthError = 'INVALID_INPUT'): never { const error = new Error('Offline stealth comparison unavailable.'); failures.set(error, code); throw error; }
export const codeOf = (error: unknown, fallback: StealthError = 'INVALID_INPUT'): StealthError => typeof error === 'object' && error !== null ? failures.get(error) ?? fallback : fallback;
export const failure = <T = never>(code: StealthError): StealthResult<T> => Object.freeze({ ok: false, error: Object.freeze({ code }) });
export const success = <T>(value: T): StealthResult<T> => Object.freeze({ ok: true, value });
export function result<T>(work: () => T): StealthResult<T> { try { return success(work()); } catch (error) { return failure(codeOf(error)); } }
export const diagnostic = <T extends object>(value: T): Readonly<T & DiagnosticOnly> => Object.freeze({ ...value, diagnosticOnly: true, economicAuthority: false });
const nativeGetPrototypeOf = Object.getPrototypeOf;
const nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const nativeSignalPrototype = AbortSignal.prototype;
const nativeEventTargetPrototype = EventTarget.prototype;
const nativeObjectPrototype = Object.prototype;
const nativeSignalAborted = nativeGetOwnPropertyDescriptor(nativeSignalPrototype, 'aborted')!.get!;
const nativeSignalAny = typeof (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any === 'function'
  ? (AbortSignal as unknown as { any: (signals: AbortSignal[]) => AbortSignal }).any.bind(AbortSignal)
  : undefined;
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
function reflect<T>(operation: () => T): T {
  try { return operation(); } catch { return stop(); }
}
export function data(input: unknown, required: readonly string[]): Record<string, unknown> {
  if (typeof input !== 'object' || input === null) return stop();
  const proto = reflect(() => Object.getPrototypeOf(input));
  if (proto !== Object.prototype && proto !== null) return stop();
  const keys = reflect(() => Reflect.ownKeys(input));
  if (keys.length !== required.length || keys.some(k => typeof k !== 'string' || !required.includes(k))) return stop();
  const out = Object.create(null) as Record<string, unknown>;
  for (const key of required) { const d = reflect(() => Object.getOwnPropertyDescriptor(input, key)); if (!d || !d.enumerable || !('value' in d)) return stop(); out[key] = d.value; }
  return out;
}
export function array(input: unknown, maximum: number): unknown[] {
  if (typeof input !== 'object' || input === null) return stop();
  if (!reflect(() => Array.isArray(input)) || reflect(() => Object.getPrototypeOf(input)) !== Array.prototype) return stop();
  const size = reflect(() => Object.getOwnPropertyDescriptor(input, 'length'))?.value;
  if (!Number.isSafeInteger(size) || Object.is(size, -0) || size < 0) return stop(); if (size > maximum) return stop('CAPACITY_EXCEEDED');
  if (reflect(() => Reflect.ownKeys(input)).length !== size + 1) return stop();
  return Array.from({ length: size }, (_, i) => { const d = reflect(() => Object.getOwnPropertyDescriptor(input, String(i))); if (!d || !d.enumerable || !('value' in d)) return stop(); return d.value as unknown; });
}
export function bareHex(input: unknown, minimumBytes: number, maximumBytes = minimumBytes): string {
  if (typeof input !== 'string' || input.length < minimumBytes * 2 || input.length > maximumBytes * 2 || input.length % 2 !== 0 || !/^[0-9a-f]*$/.test(input)) return stop();
  return input;
}
export const hexOf = (bytes: Uint8Array): string => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
export const bytesOf = (hex: string): Uint8Array<ArrayBuffer> => Uint8Array.from(hex.match(/../g) ?? [], pair => parseInt(pair, 16));
export const address = (input: unknown): string => typeof input === 'string' && /^0x[0-9a-f]{40}$/.test(input) ? input : stop();
export const hash = (input: unknown): string => typeof input === 'string' && /^0x[0-9a-f]{64}$/.test(input) ? input : stop();
export const MAX_U256 = (1n << 256n) - 1n;
export const uint = (input: unknown): bigint => typeof input === 'bigint' && input >= 0n && input <= MAX_U256 ? input : stop();
export const integer = (input: unknown): number => typeof input === 'number' && Number.isSafeInteger(input) && !Object.is(input, -0) && input >= 0 ? input : stop();
export const bool = (input: unknown): boolean => typeof input === 'boolean' ? input : stop();
export function hasProxyPrototype(target: object, maxHops = 8): boolean {
  if (!nativeIsProxy) return false;
  let current: object | null = target;
  let hops = 0;
  while (current !== null) {
    if (hops++ > maxHops || nativeIsProxy(current)) return true;
    current = nativeGetPrototypeOf(current);
  }
  return false;
}
export function signalAborted(signal?: AbortSignal): boolean {
  if (signal === undefined) return false;
  if (typeof signal !== 'object' || signal === null) return stop();
  try {
    if (nativeIsProxy) {
      if (hasProxyPrototype(signal)) return stop();
    } else {
      nativeSignalAny?.([signal]);
    }
    if (nativeGetPrototypeOf(signal) !== nativeSignalPrototype) return stop();
    if (nativeGetPrototypeOf(nativeSignalPrototype) !== nativeEventTargetPrototype) return stop();
    if (nativeGetPrototypeOf(nativeEventTargetPrototype) !== nativeObjectPrototype) return stop();
    if (nativeGetOwnPropertyDescriptor(signal, 'aborted') !== undefined || nativeGetOwnPropertyDescriptor(signal, 'reason') !== undefined) return stop();
    const aborted = Reflect.apply(nativeSignalAborted, signal, []);
    return typeof aborted === 'boolean' ? aborted : stop();
  } catch { return stop(); }
}
