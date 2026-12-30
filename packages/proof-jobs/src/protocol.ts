import type { CoreErrorCode, CoreResult, RecoveryAction } from '../../schemas/index.ts';
import { G29_BUDGET } from './budget.ts';
import { failed } from './data.ts';

export const PUBLIC_RESOURCE_PROFILE = 'local-public-resource-v1';
export interface JobIdentity { readonly v: 1; readonly jobId: string; readonly generation: number; }
export type ProofWorkerCommand =
  | (JobIdentity & { readonly kind: 'init'; readonly profileId: string })
  | (JobIdentity & { readonly kind: 'prove'; readonly input: Uint8Array<ArrayBuffer> })
  | (JobIdentity & { readonly kind: 'cancel' });
export type ProofWorkerReply =
  | (JobIdentity & { readonly kind: 'ready' })
  | (JobIdentity & { readonly kind: 'progress'; readonly progress: number })
  | (JobIdentity & { readonly kind: 'result'; readonly result: Uint8Array<ArrayBuffer> })
  | (JobIdentity & { readonly kind: 'failed'; readonly code: CoreErrorCode });

const NativeUint8Array = Uint8Array;
const NativeArrayBuffer = ArrayBuffer;
const NativeDataView = DataView;
const NativeSet = Set;
const NativeNumber = Number;
const MAX_SAFE_INTEGER = NativeNumber.MAX_SAFE_INTEGER;
const numberIsSafeInteger = NativeNumber.isSafeInteger;
const objectCreate = Object.create;
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectPrototype = Object.prototype;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringSlice = String.prototype.slice;

const setHas = NativeSet.prototype.has;
const typedArrayProto = objectGetPrototypeOf(NativeUint8Array.prototype);
const typedArrayTagGet = objectGetOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)!.get!;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'byteLength')!.get!;
const typedArrayByteOffsetGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'byteOffset')!.get!;
const typedArrayBufferGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'buffer')!.get!;
const typedArrayAt = typedArrayProto.at as ((index: number) => number | undefined) | undefined;
const typedArraySet = typedArrayProto.set as (source: ArrayLike<number>, offset?: number) => void;
const arrayBufferByteLengthGet = objectGetOwnPropertyDescriptor(NativeArrayBuffer.prototype, 'byteLength')!.get!;
const arrayBufferDetachedGet = objectGetOwnPropertyDescriptor(NativeArrayBuffer.prototype, 'detached')?.get;

const HEX_DIGITS = '0123456789abcdef';
const ALLOWED_CODES = new NativeSet<CoreErrorCode>([
  'INVALID_INPUT', 'UNSUPPORTED_VERSION', 'UNSUPPORTED_PROVIDER', 'WRONG_CHAIN', 'UNAUTHORIZED',
  'USER_REJECTED', 'LOCKED', 'CONFLICT', 'UNAVAILABLE', 'TIMEOUT', 'CANCELLED',
  'LIMIT_EXCEEDED', 'INTEGRITY_FAILURE', 'BROADCAST_UNKNOWN', 'EXPIRED',
]);
const FALLBACK_ACTIONS: Readonly<Record<CoreErrorCode, RecoveryAction>> = objectFreeze({
  INVALID_INPUT: 'edit-input',
  UNSUPPORTED_VERSION: 'export',
  UNSUPPORTED_PROVIDER: 'change-provider',
  WRONG_CHAIN: 'reconnect',
  UNAUTHORIZED: 'reconnect',
  USER_REJECTED: 'none',
  LOCKED: 'unlock',
  CONFLICT: 'reload',
  UNAVAILABLE: 'change-provider',
  TIMEOUT: 'change-provider',
  CANCELLED: 'none',
  LIMIT_EXCEEDED: 'none',
  INTEGRITY_FAILURE: 'change-provider',
  BROADCAST_UNKNOWN: 'reconcile',
  EXPIRED: 'edit-input',
});
const FALLBACK_MESSAGE_KEYS: Readonly<Record<CoreErrorCode, string>> = objectFreeze({
  INVALID_INPUT: 'core.error.invalid_input',
  UNSUPPORTED_VERSION: 'core.error.unsupported_version',
  UNSUPPORTED_PROVIDER: 'core.error.unsupported_provider',
  WRONG_CHAIN: 'core.error.wrong_chain',
  UNAUTHORIZED: 'core.error.unauthorized',
  USER_REJECTED: 'core.error.user_rejected',
  LOCKED: 'core.error.locked',
  CONFLICT: 'core.error.conflict',
  UNAVAILABLE: 'core.error.unavailable',
  TIMEOUT: 'core.error.timeout',
  CANCELLED: 'core.error.cancelled',
  LIMIT_EXCEEDED: 'core.error.limit_exceeded',
  INTEGRITY_FAILURE: 'core.error.integrity_failure',
  BROADCAST_UNKNOWN: 'core.error.broadcast_unknown',
  EXPIRED: 'core.error.expired',
});

const INIT_KEYS = objectFreeze(['v', 'kind', 'jobId', 'generation', 'profileId'] as const);
const PROVE_KEYS = objectFreeze(['v', 'kind', 'jobId', 'generation', 'input'] as const);
const BASE_KEYS = objectFreeze(['v', 'kind', 'jobId', 'generation'] as const);
const PROGRESS_KEYS = objectFreeze(['v', 'kind', 'jobId', 'generation', 'progress'] as const);
const RESULT_KEYS = objectFreeze(['v', 'kind', 'jobId', 'generation', 'result'] as const);
const FAILED_KEYS = objectFreeze(['v', 'kind', 'jobId', 'generation', 'code'] as const);

let fallbackSeq = 0n;
function fallbackCorrelationId(): string {
  fallbackSeq = (fallbackSeq + 1n) & 0xffffffffffffffffn;
  let hex = '0000000000000000';
  for (let shift = 60n; shift >= 0n; shift -= 4n) {
    const nibble = NativeNumber((fallbackSeq >> shift) & 0xfn);
    hex += reflectApply(stringSlice, HEX_DIGITS, [nibble, nibble + 1]) as string;
  }
  return hex;
}

function isHex32(input: unknown): input is string {
  if (typeof input !== 'string' || input.length !== 32) return false;
  for (let i = 0; i < 32; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
  }
  return true;
}

function extractCorrelationId(result: unknown): string | null {
  if (typeof result !== 'object' || result === null) return null;
  try {
    const errDesc = objectGetOwnPropertyDescriptor(result, 'error');
    if (!errDesc || !objectHasOwn(errDesc, 'value')) return null;
    const err = errDesc.value;
    if (typeof err !== 'object' || err === null) return null;
    const idDesc = objectGetOwnPropertyDescriptor(err, 'correlationId');
    if (!idDesc || !objectHasOwn(idDesc, 'value')) return null;
    return isHex32(idDesc.value) ? idDesc.value : null;
  } catch {
    return null;
  }
}

function safeFailed(code: CoreErrorCode): CoreResult<never> {
  let correlationId: string | null = null;
  try {
    correlationId = extractCorrelationId(failed(code));
  } catch { /* Fall back to monotonic correlation id. */ }
  return objectFreeze({
    ok: false as const,
    error: objectFreeze({
      code,
      retryable: code === 'TIMEOUT' || code === 'UNAVAILABLE',
      action: FALLBACK_ACTIONS[code],
      correlationId: correlationId ?? fallbackCorrelationId(),
      messageKey: FALLBACK_MESSAGE_KEYS[code],
    }),
  });
}

function strictSuccess<T>(value: T): CoreResult<T> {
  return objectFreeze({ ok: true as const, value });
}

function strictCounter(input: unknown, maximum: number = MAX_SAFE_INTEGER): number | null {
  if (typeof input !== 'number' || !numberIsSafeInteger(input) || objectIs(input, -0) || input < 0 || input > maximum) {
    return null;
  }
  return input;
}

function strictOwnField(input: unknown, key: string): { readonly found: true; readonly value: unknown } | { readonly found: false } {
  if (typeof input !== 'object' || input === null) return { found: false };
  try {
    const d = objectGetOwnPropertyDescriptor(input, key);
    if (!d || !objectHasOwn(d, 'enumerable') || d.enumerable !== true || !objectHasOwn(d, 'value')) return { found: false };
    return { found: true, value: d.value };
  } catch {
    return { found: false };
  }
}

function hasStringKey(list: readonly string[], key: string | symbol): boolean {
  if (typeof key !== 'string') return false;
  for (let i = 0; i < list.length; i++) {
    if (list[i] === key) return true;
  }
  return false;
}

function strictRecord(input: unknown, required: readonly string[]): Record<string, unknown> | null {
  if (typeof input !== 'object' || input === null) return null;
  try {
    const proto = objectGetPrototypeOf(input);
    if (proto !== objectPrototype && proto !== null) return null;
    const keys = reflectOwnKeys(input);
    if (keys.length !== required.length) return null;
    for (let i = 0; i < keys.length; i++) {
      if (!hasStringKey(required, keys[i]!)) return null;
    }
    const out = objectCreate(null) as Record<string, unknown>;
    for (let i = 0; i < required.length; i++) {
      const key = required[i]!;
      const d = objectGetOwnPropertyDescriptor(input, key);
      if (!d || !objectHasOwn(d, 'enumerable') || d.enumerable !== true || !objectHasOwn(d, 'value')) return null;
      out[key] = d.value;
    }
    return out;
  } catch {
    return null;
  }
}

function base64urlValue(code: number): number {
  if (code >= 65 && code <= 90) return code - 65;      // A-Z -> 0..25
  if (code >= 97 && code <= 122) return code - 71;     // a-z -> 26..51
  if (code >= 48 && code <= 57) return code + 4;       // 0-9 -> 52..61
  if (code === 45) return 62;                          // -
  if (code === 95) return 63;                          // _
  return -1;
}

function strictOpaqueId(input: unknown): string | null {
  if (typeof input !== 'string' || input.length !== 43) return null;
  for (let i = 0; i < 43; i++) {
    const val = base64urlValue(reflectApply(stringCharCodeAt, input, [i]) as number);
    if (val < 0) return null;
    // 32 bytes = 256 bits -> 43 base64url chars (258 bits); last 2 padding bits must be zero.
    if (i === 42 && (val & 3) !== 0) return null;
  }
  return input;
}

function strictProfileId(input: unknown): string | null {
  if (typeof input !== 'string' || input.length < 1 || input.length > 64) return null;
  for (let i = 0; i < input.length; i++) {
    const code = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (!((code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 45)) return null;
  }
  return input;
}

function strictBytes(input: unknown, maximum: number): CoreResult<Uint8Array<ArrayBuffer>> {
  const cap = strictCounter(maximum, G29_BUDGET.maxProofBytes);
  if (cap === null) return safeFailed('INVALID_INPUT');
  if (typeof input !== 'object' || input === null) return safeFailed('INVALID_INPUT');
  let size: number;
  try {
    // Brand-check %TypedArray% tag before reading prototype so live Proxy(Uint8Array) fails with 0 trap hits
    // and prototype-spoofed Int8Array/Uint16Array/Float64Array/Uint8ClampedArray views are rejected.
    if (reflectApply(typedArrayTagGet, input, []) !== 'Uint8Array') return safeFailed('INVALID_INPUT');
    if (objectGetPrototypeOf(input) !== NativeUint8Array.prototype) return safeFailed('INVALID_INPUT');
    const backing = reflectApply(typedArrayBufferGet, input, []);
    if (typeof backing !== 'object' || backing === null || objectGetPrototypeOf(backing) !== NativeArrayBuffer.prototype) {
      return safeFailed('INVALID_INPUT');
    }
    // Enforce [[ArrayBufferData]] unconditionally across ES6+ engines (rejects prototype-spoofed SharedArrayBuffer).
    reflectApply(arrayBufferByteLengthGet, backing, []);
    if (arrayBufferDetachedGet && reflectApply(arrayBufferDetachedGet, backing, []) === true) return safeFailed('INVALID_INPUT');
    // ValidateTypedArray rejects detached buffers AND out-of-bounds views over shrunk ES2024 Resizable ArrayBuffers in O(1).
    if (typedArrayAt) reflectApply(typedArrayAt, input, [0]);
    size = reflectApply(typedArrayByteLengthGet, input, []) as number;
    const offset = reflectApply(typedArrayByteOffsetGet, input, []) as number;
    // Construct DataView before checking cap so detached/out-of-bounds views fail as INVALID_INPUT even on pre-ES2024 engines.
    new NativeDataView(backing as ArrayBuffer, offset, size);
  } catch {
    return safeFailed('INVALID_INPUT');
  }
  if (size > cap) return safeFailed('LIMIT_EXCEEDED');
  const copy = new NativeUint8Array(size);
  reflectApply(typedArraySet, copy, [input as Uint8Array]);
  return strictSuccess(copy);
}

export const copyJobBytes = (input: unknown, maximum: number): CoreResult<Uint8Array<ArrayBuffer>> =>
  strictBytes(input, maximum);

function parseIdentity(raw: Record<string, unknown>): { readonly ok: true; readonly value: JobIdentity } | { readonly ok: false; readonly code: CoreErrorCode } {
  if (raw.v !== 1) return { ok: false, code: 'UNSUPPORTED_VERSION' };
  const jobId = strictOpaqueId(raw.jobId);
  if (jobId === null) return { ok: false, code: 'INVALID_INPUT' };
  const generation = strictCounter(raw.generation);
  if (generation === null) return { ok: false, code: 'INVALID_INPUT' };
  return { ok: true, value: { v: 1, jobId, generation } };
}

export function parseWorkerCommand(input: unknown, maximum: number = G29_BUDGET.maxWitnessBytes): CoreResult<ProofWorkerCommand> {
  const cap = strictCounter(maximum, G29_BUDGET.maxWitnessBytes);
  if (cap === null) return safeFailed('INVALID_INPUT');
  const kindField = strictOwnField(input, 'kind');
  if (!kindField.found) return safeFailed('INVALID_INPUT');
  const kind = kindField.value;
  if (kind === 'init') {
    const raw = strictRecord(input, INIT_KEYS);
    if (raw === null || raw.kind !== kind) return safeFailed('INVALID_INPUT');
    const profileId = strictProfileId(raw.profileId);
    if (profileId === null) return safeFailed('INVALID_INPUT');
    const id = parseIdentity(raw);
    if (!id.ok) return safeFailed(id.code);
    return strictSuccess(objectFreeze({ v: 1 as const, jobId: id.value.jobId, generation: id.value.generation, kind: 'init' as const, profileId }));
  }
  if (kind === 'prove') {
    const raw = strictRecord(input, PROVE_KEYS);
    if (raw === null || raw.kind !== kind) return safeFailed('INVALID_INPUT');
    const id = parseIdentity(raw);
    if (!id.ok) return safeFailed(id.code);
    const copied = strictBytes(raw.input, cap);
    if (!copied.ok) return copied;
    return strictSuccess(objectFreeze({ v: 1 as const, jobId: id.value.jobId, generation: id.value.generation, kind: 'prove' as const, input: copied.value }));
  }
  if (kind === 'cancel') {
    const raw = strictRecord(input, BASE_KEYS);
    if (raw === null || raw.kind !== kind) return safeFailed('INVALID_INPUT');
    const id = parseIdentity(raw);
    if (!id.ok) return safeFailed(id.code);
    return strictSuccess(objectFreeze({ v: 1 as const, jobId: id.value.jobId, generation: id.value.generation, kind: 'cancel' as const }));
  }
  return safeFailed('INVALID_INPUT');
}

export function parseWorkerReply(input: unknown, maximum: number = G29_BUDGET.maxProofBytes): CoreResult<ProofWorkerReply> {
  const cap = strictCounter(maximum, G29_BUDGET.maxProofBytes);
  if (cap === null) return safeFailed('INVALID_INPUT');
  const kindField = strictOwnField(input, 'kind');
  if (!kindField.found) return safeFailed('INVALID_INPUT');
  const kind = kindField.value;
  if (kind === 'ready') {
    const raw = strictRecord(input, BASE_KEYS);
    if (raw === null || raw.kind !== kind) return safeFailed('INVALID_INPUT');
    const id = parseIdentity(raw);
    if (!id.ok) return safeFailed(id.code);
    return strictSuccess(objectFreeze({ v: 1 as const, jobId: id.value.jobId, generation: id.value.generation, kind: 'ready' as const }));
  }
  if (kind === 'progress') {
    const raw = strictRecord(input, PROGRESS_KEYS);
    if (raw === null || raw.kind !== kind) return safeFailed('INVALID_INPUT');
    const id = parseIdentity(raw);
    if (!id.ok) return safeFailed(id.code);
    const progress = strictCounter(raw.progress, 100);
    if (progress === null) return safeFailed('INVALID_INPUT');
    return strictSuccess(objectFreeze({ v: 1 as const, jobId: id.value.jobId, generation: id.value.generation, kind: 'progress' as const, progress }));
  }
  if (kind === 'result') {
    const raw = strictRecord(input, RESULT_KEYS);
    if (raw === null || raw.kind !== kind) return safeFailed('INVALID_INPUT');
    const id = parseIdentity(raw);
    if (!id.ok) return safeFailed(id.code);
    const copied = strictBytes(raw.result, cap);
    if (!copied.ok) return copied;
    return strictSuccess(objectFreeze({ v: 1 as const, jobId: id.value.jobId, generation: id.value.generation, kind: 'result' as const, result: copied.value }));
  }
  if (kind === 'failed') {
    const raw = strictRecord(input, FAILED_KEYS);
    if (raw === null || raw.kind !== kind || typeof raw.code !== 'string' || !reflectApply(setHas, ALLOWED_CODES, [raw.code])) {
      return safeFailed('INVALID_INPUT');
    }
    const id = parseIdentity(raw);
    if (!id.ok) return safeFailed(id.code);
    return strictSuccess(objectFreeze({ v: 1 as const, jobId: id.value.jobId, generation: id.value.generation, kind: 'failed' as const, code: raw.code as CoreErrorCode }));
  }
  return safeFailed('INVALID_INPUT');
}
