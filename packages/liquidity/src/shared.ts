import { createCoreError, createOperationId } from '../../domain/index.ts';
import type { CoreErrorCode, CoreResult, RecoveryAction } from '../../schemas/index.ts';
export interface DiagnosticOnly { readonly diagnosticOnly: true; readonly economicAuthority: false; }
export const nativeReflectApply = Reflect.apply, nativeOwnKeys = Reflect.ownKeys;
export const nativeHasOwn = Object.hasOwn, nativeDefineProperty = Object.defineProperty;
export const nativeGetPrototypeOf = Object.getPrototypeOf, nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
export const nativeCreate = Object.create, nativeFreeze = Object.freeze, nativeObjectProto = Object.prototype;
export const nativeIsArray = Array.isArray, NativeArray = Array, NativeBigInt = BigInt;
export const nativeBigIntToString = BigInt.prototype.toString;
export const nativeRegExpTest = RegExp.prototype.test;
const NativeError = Error;
const NativeUint8Array = Uint8Array, nativeUint8Fill = Uint8Array.prototype.fill;
const nativeWeakMapGet = WeakMap.prototype.get, nativeWeakMapSet = WeakMap.prototype.set;
const nativeCrypto = globalThis.crypto;
const nativeGetRandomValues = nativeCrypto && typeof nativeCrypto.getRandomValues === 'function' ? nativeCrypto.getRandomValues.bind(nativeCrypto) : undefined;
const HEX_CHARS = '0123456789abcdef';
const OP_ID_RE = /^[0-9a-f]{32}$/;
const DEC_RE = /^(0|[1-9][0-9]*)$/, ID_RE = /^[A-Za-z0-9._:~-]{1,128}$/, ACCOUNT_RE = /^0x[0-9a-f]{40}$/, ZERO_ACCOUNT_RE = /^0x0{40}$/, HASH_RE = /^0x[0-9a-f]{64}$/;
const CORE_ERROR_CODES: readonly CoreErrorCode[] = [
  'INVALID_INPUT', 'UNSUPPORTED_VERSION', 'UNSUPPORTED_PROVIDER', 'WRONG_CHAIN', 'UNAUTHORIZED',
  'USER_REJECTED', 'LOCKED', 'CONFLICT', 'UNAVAILABLE', 'TIMEOUT', 'CANCELLED', 'LIMIT_EXCEEDED',
  'INTEGRITY_FAILURE', 'BROADCAST_UNKNOWN', 'EXPIRED',
];
const ERROR_META: Record<string, Readonly<{ action: RecoveryAction; messageKey: string }>> = nativeCreate(null);
for (let i = 0; i < CORE_ERROR_CODES.length; i++) {
  const code = CORE_ERROR_CODES[i]!;
  const sample = createCoreError(code, { operationId: '00000000000000000000000000000000', readOnly: false });
  ERROR_META[code] = nativeFreeze({ action: sample.action, messageKey: sample.messageKey });
}
const errors = new WeakMap<object, CoreErrorCode>();
export function stop(code: CoreErrorCode = 'INVALID_INPUT'): never {
  const error = new NativeError('Local liquidity reference unavailable.');
  nativeReflectApply(nativeWeakMapSet, errors, [error, code]);
  throw error;
}
function safeOperationId(): string {
  try {
    const candidate = createOperationId();
    if (typeof candidate === 'string' && candidate.length === 32 && nativeReflectApply(nativeRegExpTest, OP_ID_RE, [candidate])) return candidate;
  } catch { /* Fall through to intrinsic-isolated fallback. */ }
  const bytes = new NativeUint8Array(16);
  try {
    if (nativeGetRandomValues) { try { nativeGetRandomValues(bytes); } catch { /* Best-effort fallback correlation ID. */ } }
    let out = '';
    for (let i = 0; i < 16; i++) { const b = bytes[i]!; out += HEX_CHARS[b >> 4]! + HEX_CHARS[b & 15]!; }
    return out;
  } finally { nativeReflectApply(nativeUint8Fill, bytes, [0]); }
}
export function failure<T = never>(code: CoreErrorCode): CoreResult<T> {
  const validCode: CoreErrorCode = typeof code === 'string' && nativeHasOwn(ERROR_META, code) ? code : 'INVALID_INPUT';
  const meta = ERROR_META[validCode]!;
  return nativeFreeze({
    ok: false,
    error: nativeFreeze({ code: validCode, retryable: false, action: meta.action, correlationId: safeOperationId(), messageKey: meta.messageKey }),
  });
}
export function codeOf(error: unknown): CoreErrorCode {
  return typeof error === 'object' && error !== null
    ? (nativeReflectApply(nativeWeakMapGet, errors, [error]) as CoreErrorCode | undefined) ?? 'UNAVAILABLE'
    : 'UNAVAILABLE';
}
export const success = <T>(value: T): CoreResult<T> => nativeFreeze({ ok: true, value });
export function result<T>(work: () => T): CoreResult<T> {
  try { return success(work()); } catch (error) { return failure(codeOf(error)); }
}
export const diagnostic = <T extends object>(value: T): Readonly<T & DiagnosticOnly> => nativeFreeze({ ...value, diagnosticOnly: true, economicAuthority: false });
export function reflect<T>(read: () => T): T {
  try { return read(); } catch { return stop(); }
}
function hasKey(keys: readonly string[], target: string): boolean {
  for (let i = 0; i < keys.length; i++) if (keys[i] === target) return true;
  return false;
}
export function data(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || reflect(() => nativeIsArray(input))) return stop();
  const prototype = reflect(() => nativeGetPrototypeOf(input));
  if (prototype !== nativeObjectProto && prototype !== null) return stop();
  const actual = reflect(() => nativeOwnKeys(input));
  if (actual.length !== keys.length) return stop();
  const seen: Record<string, true> = nativeCreate(null);
  for (let i = 0; i < actual.length; i++) {
    const key = actual[i];
    if (typeof key !== 'string' || !hasKey(keys, key) || seen[key]) return stop();
    seen[key] = true;
  }
  const out = nativeCreate(null) as Record<string, unknown>;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const descriptor = reflect(() => nativeGetOwnPropertyDescriptor(input, key));
    if (!descriptor || !descriptor.enumerable || !nativeHasOwn(descriptor, 'value')) return stop();
    out[key] = descriptor.value;
  }
  return out;
}
export const MAX_U256 = (1n << 256n) - 1n, MAX_U64 = (1n << 64n) - 1n;
export function decimal(input: unknown, max = MAX_U256, positive = false): bigint {
  if (typeof input !== 'string') return stop();
  if (input.length > (max === MAX_U64 ? 20 : 78)) return stop('LIMIT_EXCEEDED');
  if (!nativeReflectApply(nativeRegExpTest, DEC_RE, [input])) return stop();
  const amount = NativeBigInt(input);
  if (amount > max || positive && amount === 0n) return stop();
  return amount;
}
export function add(a: bigint, b: bigint): bigint {
  const next = a + b; if (next < 0n || next > MAX_U256) return stop('LIMIT_EXCEEDED'); return next;
}
export function subtract(a: bigint, b: bigint): bigint {
  if (b < 0n || a < b) return stop('CONFLICT'); return a - b;
}
export function id(input: unknown): string {
  if (typeof input !== 'string') return stop();
  if (input.length > 128) return stop('LIMIT_EXCEEDED');
  if (!nativeReflectApply(nativeRegExpTest, ID_RE, [input])) return stop(); return input;
}
export function account(input: unknown): string {
  if (typeof input !== 'string' || input.length !== 42 || !nativeReflectApply(nativeRegExpTest, ACCOUNT_RE, [input]) || nativeReflectApply(nativeRegExpTest, ZERO_ACCOUNT_RE, [input])) return stop(); return input;
}
export function hash(input: unknown): string {
  if (typeof input !== 'string' || input.length !== 66 || !nativeReflectApply(nativeRegExpTest, HASH_RE, [input])) return stop(); return input;
}
