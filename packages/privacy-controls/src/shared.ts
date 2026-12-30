/** Internal LOCAL control helpers. These values never authorize a wallet operation. */
import { createCoreError, normalizeError } from '../../domain/index.ts';
import { decodeBase64url, encodePassphrase, MAX_REVISION, type CoreErrorCode, type CoreResult, type Result } from '../../schemas/index.ts';

export const MAX_LOCAL_BYTES = 32_768;
export const ok = <T>(value: T): CoreResult<T> => Object.freeze({ ok: true, value });
export const failed = <T = never>(code: CoreErrorCode): CoreResult<T> => Object.freeze({ ok: false, error: createCoreError(code, { operationId: '', readOnly: false }) });
export function stop(code: CoreErrorCode = 'INVALID_INPUT'): never { throw Object.freeze({ code }); }
export function codeOf(input: unknown): CoreErrorCode { return normalizeError(input, { operationId: '', phase: 'prepare' }).code; }
const nativeHasOwn = Object.hasOwn;
const nativeDefineProperty = Object.defineProperty;
const nativeGetPrototypeOf = Object.getPrototypeOf;
const nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const nativeGetOwnPropertySymbols = Object.getOwnPropertySymbols;
const nativeSignalPrototype = AbortSignal.prototype;
const nativeEventTargetPrototype = EventTarget.prototype;
const nativeObjectPrototype = Object.prototype;
const nativeSignalAborted = nativeGetOwnPropertyDescriptor(nativeSignalPrototype, 'aborted')!.get!;
const nativeSignalAny = typeof (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any === 'function'
  ? (AbortSignal as unknown as { any: (signals: AbortSignal[]) => AbortSignal }).any.bind(AbortSignal)
  : undefined;

export function unwrap<T>(result: Result<T>): T {
  let c: unknown;
  try {
    if (typeof result === 'object' && result !== null) {
      const okDesc = nativeGetOwnPropertyDescriptor(result, 'ok');
      if (okDesc && nativeHasOwn(okDesc, 'value') && okDesc.value === true) {
        const valDesc = nativeGetOwnPropertyDescriptor(result, 'value');
        if (valDesc && nativeHasOwn(valDesc, 'value')) return valDesc.value as T;
      } else {
        const wrapper = nativeGetOwnPropertyDescriptor(result, 'error');
        const error = wrapper && nativeHasOwn(wrapper, 'value') ? wrapper.value : undefined;
        const descriptor = typeof error === 'object' && error !== null ? nativeGetOwnPropertyDescriptor(error, 'code') : undefined;
        if (descriptor && nativeHasOwn(descriptor, 'value')) c = descriptor.value;
      }
    }
  } catch { /* Adapter diagnostics cannot execute accessors or escape the fixed fallback. */ }
  return stop(c === 'LOCKED' || c === 'CONFLICT' || c === 'CANCELLED' || c === 'LIMIT_EXCEEDED' || c === 'UNSUPPORTED_VERSION' ? c : c === 'AUTHENTICATION_FAILED' ? 'UNAUTHORIZED' : 'UNAVAILABLE');
}
export function data(input: unknown, keys: readonly string[]): Record<string, unknown> {
  try {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return stop();
    const proto = nativeGetPrototypeOf(input);
    if (proto !== nativeObjectPrototype && proto !== null) return stop();
    const own = Reflect.ownKeys(input);
    if (own.length !== keys.length || own.some(k => typeof k !== 'string' || !keys.includes(k))) return stop();
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of keys) { const d = nativeGetOwnPropertyDescriptor(input, key); if (!d || !d.enumerable || !nativeHasOwn(d, 'value')) return stop(); out[key] = d.value; }
    return out;
  } catch { return stop(); }
}
export function list(input: unknown, max: number): readonly unknown[] {
  try {
    if (!Array.isArray(input) || nativeGetPrototypeOf(input) !== Array.prototype) return stop();
    const d = nativeGetOwnPropertyDescriptor(input, 'length'); if (!d || !nativeHasOwn(d, 'value')) return stop();
    const length = integer(d.value, 0, max), keys = Reflect.ownKeys(input);
    if (keys.length !== length + 1) return stop();
    const out: unknown[] = new Array<unknown>(length);
    for (let i = 0; i < length; i++) {
      const item = nativeGetOwnPropertyDescriptor(input, String(i));
      if (!item || !item.enumerable || !nativeHasOwn(item, 'value')) return stop();
      const desc = Object.create(null) as PropertyDescriptor;
      desc.value = item.value; desc.enumerable = true; desc.writable = true; desc.configurable = true;
      nativeDefineProperty(out, i, desc);
    }
    return Object.freeze(out);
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
const ONCE_OPTION: AddEventListenerOptions = Object.freeze(
  Object.assign(Object.create(null), { once: true, capture: false, passive: false, signal: undefined }),
);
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
      if (!desc || !nativeHasOwn(desc, 'value')) return stop();
      const val: unknown = desc.value;
      if ((typeof val === 'object' && val !== null || typeof val === 'function') && hasProxyPrototype(val)) return stop();
    }
    const state = Reflect.apply(nativeSignalAborted, signal, []);
    return typeof state === 'boolean' ? state : stop();
  } catch { return stop(); }
}
export interface LocalJob {
  readonly signal: AbortSignal;
  guard(): void;
  durable(): void;
  setRevisionGuard(check: (() => void) | null): void;
  onFinalize(callback: ((committed: boolean) => void) | null): void;
}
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
    const controller = new AbortController(), epoch = this.epoch; this.active = controller;
    let durable = false, listening = false, revisionGuard: (() => void) | null = null;
    let finalizer: ((committed: boolean) => void) | null = null;
    const finalize = (committed: boolean): void => {
      const fn = finalizer; finalizer = null;
      if (!fn) return;
      if (committed) { fn(true); return; }
      try { fn(false); } catch { /* Retire independently. */ }
    };
    const cancel = (): void => { controller.abort(); };
    const guard = (): void => {
      if (this.closed || this.active !== controller) return stop('LOCKED');
      if (this.epoch !== epoch || controller.signal.aborted) return stop('CANCELLED');
      let live = false; try { live = this.current() === true; } catch { /* Fixed refusal. */ }
      if (this.closed || this.active !== controller || !live) { this.close(); return stop('LOCKED'); }
      revisionGuard?.();
      if (this.closed || this.active !== controller) return stop('LOCKED');
      if (this.epoch !== epoch || controller.signal.aborted) return stop('CANCELLED');
    };
    try {
      if (signal) {
        try { Reflect.apply(add, signal, ['abort', cancel, ONCE_OPTION]); listening = true; }
        catch { return stop(); }
        if (aborted(signal)) return failed('CANCELLED');
      }
      guard();
      const value = await work(Object.freeze({
        signal: controller.signal,
        guard,
        durable() { durable = true; },
        setRevisionGuard(check: (() => void) | null) { revisionGuard = check; },
        onFinalize(callback: ((committed: boolean) => void) | null) { finalizer = callback; },
      }));
      // Only a completed native CAS may set durable. Its consumer returns scalar receipts.
      if (!durable) guard();
      finalize(true);
      return ok(value);
    } catch (error) {
      finalize(false);
      return failed(codeOf(error));
    } finally {
      finalize(false);
      if (signal && listening) { try { Reflect.apply(remove, signal, ['abort', cancel, ONCE_OPTION]); } catch { /* Retire independently. */ } }
      if (this.active === controller) this.active = undefined;
    }
  }
}
