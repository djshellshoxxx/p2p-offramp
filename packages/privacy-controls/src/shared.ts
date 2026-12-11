/** Internal LOCAL control helpers. These values never authorize a wallet operation. */
import { createCoreError, normalizeError } from '../../domain/index.ts';
import { decodeBase64url, encodePassphrase, MAX_REVISION, type CoreErrorCode, type CoreResult, type Result } from '../../schemas/index.ts';

export const MAX_LOCAL_BYTES = 32_768;
export const ok = <T>(value: T): CoreResult<T> => Object.freeze({ ok: true, value });
export const failed = <T = never>(code: CoreErrorCode): CoreResult<T> => Object.freeze({ ok: false, error: createCoreError(code, { operationId: '', readOnly: false }) });
export function stop(code: CoreErrorCode = 'INVALID_INPUT'): never { throw Object.freeze({ code }); }
export function codeOf(input: unknown): CoreErrorCode { return normalizeError(input, { operationId: '', phase: 'prepare' }).code; }
export function unwrap<T>(result: Result<T>): T {
  let c: unknown;
  try {
    if (typeof result === 'object' && result !== null) {
      const okDesc = Object.getOwnPropertyDescriptor(result, 'ok');
      if (okDesc && 'value' in okDesc && okDesc.value === true) {
        const valDesc = Object.getOwnPropertyDescriptor(result, 'value');
        if (valDesc && 'value' in valDesc) return valDesc.value as T;
      } else {
        const wrapper = Object.getOwnPropertyDescriptor(result, 'error');
        const error = wrapper && 'value' in wrapper ? wrapper.value : undefined;
        const descriptor = typeof error === 'object' && error !== null ? Object.getOwnPropertyDescriptor(error, 'code') : undefined;
        if (descriptor && 'value' in descriptor) c = descriptor.value;
      }
    }
  } catch { /* Adapter diagnostics cannot execute accessors or escape the fixed fallback. */ }
  return stop(c === 'LOCKED' || c === 'CONFLICT' || c === 'CANCELLED' || c === 'LIMIT_EXCEEDED' || c === 'UNSUPPORTED_VERSION' ? c : c === 'AUTHENTICATION_FAILED' ? 'UNAUTHORIZED' : 'UNAVAILABLE');
}
export function data(input: unknown, keys: readonly string[]): Record<string, unknown> {
  try {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return stop();
    const proto = Object.getPrototypeOf(input);
    if (proto !== Object.prototype && proto !== null) return stop();
    const own = Reflect.ownKeys(input);
    if (own.length !== keys.length || own.some(k => typeof k !== 'string' || !keys.includes(k))) return stop();
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of keys) { const d = Object.getOwnPropertyDescriptor(input, key); if (!d || !('value' in d)) return stop(); out[key] = d.value; }
    return out;
  } catch { return stop(); }
}
export function list(input: unknown, max: number): readonly unknown[] {
  try {
    if (!Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype) return stop();
    const d = Object.getOwnPropertyDescriptor(input, 'length'); if (!d || !('value' in d)) return stop();
    const length = integer(d.value, 0, max), keys = Reflect.ownKeys(input);
    if (keys.length !== length + 1) return stop();
    return Object.freeze(Array.from({ length }, (_, i) => { const item = Object.getOwnPropertyDescriptor(input, String(i)); if (!item || !('value' in item)) return stop(); return item.value as unknown; }));
  } catch { return stop(); }
}
export function integer(input: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || Object.is(input, -0) || input < min || input > max) return stop(); return input;
}
export function text(input: unknown, max = 256): string {
  if (typeof input !== 'string') return stop(); if (input.length > max) return stop('LIMIT_EXCEEDED');
  if (!input.length || !/^[A-Za-z0-9._:~-]+$/.test(input)) return stop(); return input;
}
export function hex(input: unknown, bytes: number): string { if (typeof input !== 'string' || input.length !== bytes * 2 || !/^[0-9a-f]+$/.test(input)) return stop(); return input; }
export const profileId = (input: unknown): string => hex(input, 16);
export function sessionData(input: unknown): { sessionId: string; profileId: string; revision: number } {
  const s = data(input, ['sessionId', 'profileId', 'revision']);
  let bytes: Uint8Array;
  try { bytes = decodeBase64url(s.sessionId, 32, 32); bytes.fill(0); } catch { return stop(); }
  return Object.freeze({ sessionId: s.sessionId as string, profileId: profileId(s.profileId), revision: integer(s.revision, 0, MAX_REVISION) });
}
export function passphrase(input: unknown): string {
  let bytes: Uint8Array | undefined;
  try { bytes = encodePassphrase(input); return input as string; }
  catch { return stop(); }
  finally { bytes?.fill(0); }
}
const nativeGetPrototypeOf = Object.getPrototypeOf;
const nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const nativeGetOwnPropertySymbols = Object.getOwnPropertySymbols;
const nativeIsExtensible = Object.isExtensible;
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
const add = nativeEventTargetPrototype.addEventListener, remove = nativeEventTargetPrototype.removeEventListener;
export function aborted(signal: AbortSignal | undefined): boolean {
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
    if (nativeGetOwnPropertyDescriptor(signal, 'aborted') !== undefined ||
        nativeGetOwnPropertyDescriptor(signal, 'reason') !== undefined ||
        nativeGetOwnPropertyDescriptor(signal, 'constructor') !== undefined) return stop();
    for (const sym of nativeGetOwnPropertySymbols(signal)) {
      const desc = nativeGetOwnPropertyDescriptor(signal, sym);
      if (!desc || !('value' in desc)) return stop();
      const val: unknown = desc.value;
      if ((typeof val === 'object' && val !== null || typeof val === 'function') && hasProxyPrototype(val)) return stop();
    }
    const state = Reflect.apply(nativeSignalAborted, signal, []);
    return typeof state === 'boolean' ? state : stop();
  } catch { return stop(); }
}
export interface LocalJob { readonly signal: AbortSignal; guard(): void; durable(): void; setRevisionGuard(check: (() => void) | null): void; }
/** One physical operation, no queue. Cancellation never admits replacement work before drain. */
export class LocalGate {
  private closed = false; private epoch = 0; private active: AbortController | undefined;
  private readonly current: () => boolean; private readonly onClose: () => void;
  constructor(current: () => boolean, onClose: () => void = () => undefined) { this.current = current; this.onClose = onClose; }
  get isClosed(): boolean { return this.closed; }
  close(): void { if (this.closed) return; this.closed = true; this.epoch++; this.active?.abort(); try { this.onClose(); } catch { /* Revocation cannot expose cleanup diagnostics. */ } }
  cancel(): void { this.epoch++; this.active?.abort(); }
  async run<T>(work: (job: LocalJob) => Promise<T>, signal?: AbortSignal): Promise<CoreResult<T>> {
    if (this.active) return failed('CONFLICT'); if (this.closed) return failed('LOCKED');
    try { if (aborted(signal)) return failed('CANCELLED'); } catch (error) { return failed(codeOf(error)); }
    const controller = new AbortController(), epoch = this.epoch; this.active = controller; let durable = false, listening = false, revisionGuard: (() => void) | null = null;
    const cancel = (): void => { controller.abort(); };
    const guard = (): void => {
      if (this.closed || this.active !== controller) return stop('LOCKED');
      if (this.epoch !== epoch || controller.signal.aborted) return stop('CANCELLED');
      if (signal && !listening && aborted(signal)) { controller.abort(); return stop('CANCELLED'); }
      let live = false; try { live = this.current() === true; } catch { /* Fixed refusal. */ }
      if (this.closed || this.active !== controller || !live) { this.close(); return stop('LOCKED'); }
      revisionGuard?.();
      if (this.closed || this.active !== controller) return stop('LOCKED');
      if (this.epoch !== epoch || controller.signal.aborted) return stop('CANCELLED');
      if (signal && !listening && aborted(signal)) { controller.abort(); return stop('CANCELLED'); }
    };
    try {
      if (signal) {
        try { Reflect.apply(add, signal, ['abort', cancel, { once: true }]); listening = true; }
        catch {
          // On Node 24.19.0, freezing an AbortSignal makes lazy internal Symbol(kEvents) read-only.
          // If the already-authenticated signal is non-extensible, poll aborted(signal) in guard() instead of failing INVALID_INPUT.
          let extensible = true;
          try { extensible = nativeIsExtensible(signal); } catch { return stop(); }
          if (extensible) return stop();
          if (aborted(signal)) return failed('CANCELLED');
        }
        if (listening && aborted(signal)) return failed('CANCELLED');
      }
      guard(); const value = await work(Object.freeze({ signal: controller.signal, guard, durable() { durable = true; }, setRevisionGuard(check: (() => void) | null) { revisionGuard = check; } }));
      // Only a completed native CAS may set durable. Its consumer returns scalar receipts.
      if (!durable) guard(); return ok(value);
    } catch (error) { return failed(codeOf(error)); }
    finally { if (signal && listening) { try { Reflect.apply(remove, signal, ['abort', cancel]); } catch { /* Retire independently. */ } } if (this.active === controller) this.active = undefined; }
  }
}
