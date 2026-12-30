/** G13 fixed public errors. Raw exception messages, stacks, URLs and causes are never copied. */
import type { CoreError, CoreErrorCode, RecoveryAction } from '../../schemas/index.ts';
export type { CoreError, CoreErrorCode, CoreResult, RecoveryAction } from '../../schemas/index.ts';

const NativeUint8Array = Uint8Array;
const NativeArrayBuffer = ArrayBuffer;
const NativeDataView = DataView;
const NativeNumber = Number;
const objectCreate = Object.create;
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectPrototype = Object.prototype;
const reflectApply = Reflect.apply;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringSlice = String.prototype.slice;

const typedArrayProto = objectGetPrototypeOf(NativeUint8Array.prototype);
const typedArrayBufferGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'buffer')!.get!;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'byteLength')!.get!;
const typedArrayFill = typedArrayProto.fill as (value: number, start?: number, end?: number) => Uint8Array;
const arrayBufferDetachedGet = objectGetOwnPropertyDescriptor(NativeArrayBuffer.prototype, 'detached')?.get;
const dataViewGetUint8 = NativeDataView.prototype.getUint8;

const HEX_DIGITS = '0123456789abcdef';

function makeNullMap<V>(entries: readonly (readonly [CoreErrorCode, V])[]): Readonly<Record<CoreErrorCode, V>> {
  const map = objectCreate(null) as Record<CoreErrorCode, V>;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    map[entry[0]] = entry[1];
  }
  return objectFreeze(map);
}

const ACTIONS: Readonly<Record<CoreErrorCode, RecoveryAction>> = makeNullMap<RecoveryAction>([
  ['INVALID_INPUT', 'edit-input'],
  ['UNSUPPORTED_VERSION', 'export'],
  ['UNSUPPORTED_PROVIDER', 'change-provider'],
  ['WRONG_CHAIN', 'reconnect'],
  ['UNAUTHORIZED', 'reconnect'],
  ['USER_REJECTED', 'none'],
  ['LOCKED', 'unlock'],
  ['CONFLICT', 'reload'],
  ['UNAVAILABLE', 'change-provider'],
  ['TIMEOUT', 'change-provider'],
  ['CANCELLED', 'none'],
  ['LIMIT_EXCEEDED', 'none'],
  ['INTEGRITY_FAILURE', 'change-provider'],
  ['BROADCAST_UNKNOWN', 'reconcile'],
  ['EXPIRED', 'edit-input'],
]);

const MESSAGE_KEYS: Readonly<Record<CoreErrorCode, string>> = makeNullMap<string>([
  ['INVALID_INPUT', 'core.error.invalid_input'],
  ['UNSUPPORTED_VERSION', 'core.error.unsupported_version'],
  ['UNSUPPORTED_PROVIDER', 'core.error.unsupported_provider'],
  ['WRONG_CHAIN', 'core.error.wrong_chain'],
  ['UNAUTHORIZED', 'core.error.unauthorized'],
  ['USER_REJECTED', 'core.error.user_rejected'],
  ['LOCKED', 'core.error.locked'],
  ['CONFLICT', 'core.error.conflict'],
  ['UNAVAILABLE', 'core.error.unavailable'],
  ['TIMEOUT', 'core.error.timeout'],
  ['CANCELLED', 'core.error.cancelled'],
  ['LIMIT_EXCEEDED', 'core.error.limit_exceeded'],
  ['INTEGRITY_FAILURE', 'core.error.integrity_failure'],
  ['BROADCAST_UNKNOWN', 'core.error.broadcast_unknown'],
  ['EXPIRED', 'core.error.expired'],
]);

function isKnownCode(value: unknown): value is CoreErrorCode {
  return typeof value === 'string' && objectHasOwn(ACTIONS, value);
}

function isHex32(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 32) return false;
  for (let i = 0; i < 32; i++) {
    const code = reflectApply(stringCharCodeAt, value, [i]) as number;
    if (!((code >= 48 && code <= 57) || (code >= 97 && code <= 102))) return false;
  }
  return true;
}

function wipeBytes(bytes: Uint8Array): void {
  try {
    reflectApply(typedArrayFill, bytes, [0]);
  } catch { /* Best-effort wipe. */ }
}

let diagnosticSequence = 0n;
function nextSequenceId(): string {
  diagnosticSequence = (diagnosticSequence + 1n) & 0xffffffffffffffffn;
  let out = '0000000000000000';
  for (let shift = 60n; shift >= 0n; shift -= 4n) {
    const nibble = NativeNumber((diagnosticSequence >> shift) & 0xfn);
    out += reflectApply(stringSlice, HEX_DIGITS, [nibble, nibble + 1]) as string;
  }
  return out;
}

function ownEnumerableData(target: object, key: string): { readonly ok: true; readonly present: boolean; readonly value: unknown } | { readonly ok: false } {
  const d = objectGetOwnPropertyDescriptor(target, key);
  if (d === undefined) return { ok: true, present: false, value: undefined };
  if (!objectHasOwn(d, 'enumerable') || d.enumerable !== true || !objectHasOwn(d, 'value')) return { ok: false };
  return { ok: true, present: true, value: d.value };
}

/** Diagnostic correlation only: never a key, nonce, capability, intent or authorization identifier. */
export function createOperationId(): string {
  const bytes = new NativeUint8Array(16);
  try {
    const nativeCrypto = globalThis.crypto;
    const fill = nativeCrypto.getRandomValues;
    if (typeof fill !== 'function') return nextSequenceId();
    const returned = reflectApply(fill, nativeCrypto, [bytes]);
    if (returned !== bytes) return nextSequenceId();
    const buffer = reflectApply(typedArrayBufferGet, bytes, []) as ArrayBuffer;
    if ((arrayBufferDetachedGet && reflectApply(arrayBufferDetachedGet, buffer, []) === true) || reflectApply(typedArrayByteLengthGet, bytes, []) !== 16) {
      return nextSequenceId();
    }
    const view = new NativeDataView(buffer, 0, 16);
    let out = '';
    for (let i = 0; i < 16; i++) {
      const byte = reflectApply(dataViewGetUint8, view, [i]) as number;
      const hi = byte >>> 4;
      const lo = byte & 0xf;
      out += (reflectApply(stringSlice, HEX_DIGITS, [hi, hi + 1]) as string) +
        (reflectApply(stringSlice, HEX_DIGITS, [lo, lo + 1]) as string);
    }
    return out;
  } catch {
    // Error formatting must remain available when the cryptographic environment is unavailable.
    // Security-sensitive IDs keep their independent CSPRNG calls and fail closed at their boundary.
    return nextSequenceId();
  } finally {
    wipeBytes(bytes);
  }
}

export interface ErrorContext { readonly operationId: string; readonly readOnly: boolean; }

export function createCoreError(code: CoreErrorCode, context: ErrorContext): CoreError {
  const validCode: CoreErrorCode = isKnownCode(code) ? code : 'INVALID_INPUT';
  let rawOpId: unknown;
  let readOnly = false;
  try {
    if (typeof context === 'object' && context !== null) {
      const proto = objectGetPrototypeOf(context);
      if (proto === objectPrototype || proto === null) {
        const opField = ownEnumerableData(context, 'operationId');
        const roField = ownEnumerableData(context, 'readOnly');
        // Commit both fields only after both descriptor checks pass cleanly (no partial-read leak).
        if (opField.ok && roField.ok) {
          rawOpId = opField.value;
          readOnly = roField.present && roField.value === true;
        }
      }
    }
  } catch { /* Malformed error context falls back to fresh correlation id and non-retryable. */ }
  const correlationId = isHex32(rawOpId) ? rawOpId : createOperationId();
  return objectFreeze({
    code: validCode,
    retryable: readOnly && (validCode === 'TIMEOUT' || validCode === 'UNAVAILABLE'),
    action: ACTIONS[validCode],
    correlationId,
    messageKey: MESSAGE_KEYS[validCode],
  });
}

export interface NormalizeContext { readonly operationId: string; readonly phase: 'read' | 'prepare' | 'send-started'; }

export function normalizeError(input: unknown, context: NormalizeContext): CoreError {
  let operationId = '';
  let phase: unknown;
  try {
    if (typeof context === 'object' && context !== null) {
      const proto = objectGetPrototypeOf(context);
      if (proto === objectPrototype || proto === null) {
        // Read and commit phase independently via descriptor BEFORE reading operationId,
        // so a Proxy context throwing on operationId descriptor lookup can never bypass send-started.
        const phaseField = ownEnumerableData(context, 'phase');
        if (phaseField.ok && phaseField.present) phase = phaseField.value;
        const opField = ownEnumerableData(context, 'operationId');
        if (opField.ok && opField.present && typeof opField.value === 'string') operationId = opField.value;
      }
    }
  } catch { /* Malformed normalize context falls back to non-retryable UNAVAILABLE. */ }
  if (phase === 'send-started') return createCoreError('BROADCAST_UNKNOWN', { operationId, readOnly: false });
  let code: unknown;
  try {
    if (typeof input === 'object' && input !== null) {
      const descriptor = objectGetOwnPropertyDescriptor(input, 'code');
      if (descriptor && objectHasOwn(descriptor, 'value')) code = descriptor.value;
    }
  } catch { /* Hostile foreign objects are treated as unavailable without reading diagnostics. */ }
  const known: CoreErrorCode = code === 4001 ? 'USER_REJECTED' : isKnownCode(code) ? code : 'UNAVAILABLE';
  return createCoreError(known, { operationId, readOnly: phase === 'read' });
}
