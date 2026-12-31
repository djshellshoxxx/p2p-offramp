/**
 * ChaCha20 (RFC 8439 section 2.4: 32-byte key, 12-byte nonce, 32-bit block counter) for NIP-44 v2, delegated to the
 * pinned @noble/ciphers 2.4.0 (owner-approved 2026-10-28; inventory id noble-ciphers-2.4.0-nostr, review pending).
 * This module only keeps the package's typed-error contract: inputs are checked here, before the library is called,
 * so callers see INVALID_INPUT / LIMIT_EXCEEDED rather than library-specific exceptions.
 */
import { chacha20 as nobleChacha20 } from '@noble/ciphers/chacha.js';
import { fail, nostrCryptoErrorCode } from './bytes.ts';

const reflectApply = Reflect.apply;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectIs = Object.is;
const numberIsSafeInteger = Number.isSafeInteger;
const NativeUint8Array = Uint8Array;
const arrayBufferIsView = ArrayBuffer.isView;
const arrayBufferByteLengthGet = objectGetOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;
const arrayBufferDetachedGet = objectGetOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached')?.get;
const typedArrayProto = objectGetPrototypeOf(NativeUint8Array.prototype) as Record<string | symbol, unknown>;
const typedArrayTagGet = objectGetOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)!.get! as (this: unknown) => string | undefined;
const typedArrayBufferGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'buffer')!.get! as (this: Uint8Array) => ArrayBufferLike;
const typedArrayByteOffsetGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'byteOffset')!.get! as (this: Uint8Array) => number;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'byteLength')!.get! as (this: Uint8Array) => number;
const typedArrayAt = typedArrayProto.at as (this: Uint8Array, index: number) => number | undefined;
const typedArraySet = typedArrayProto.set as (this: Uint8Array, array: ArrayLike<number>, offset?: number) => void;
const typedArrayFill = typedArrayProto.fill as (this: Uint8Array, value: number, start?: number, end?: number) => Uint8Array;

/** Matches @noble/ciphers strict non-wrap 32-bit block counter bound (initial counter < 0xffffffff, end <= 0xffffffff). */
const MAX_COUNTER = 0xffff_ffff;

interface StrictSlice {
  readonly buffer: ArrayBuffer;
  readonly byteOffset: number;
  readonly byteLength: number;
}

function inspectStrictUint8Array(input: unknown, expectedLength?: number): StrictSlice {
  if (!arrayBufferIsView(input)) return fail();
  let buffer: ArrayBufferLike;
  let byteOffset: number;
  let byteLength: number;
  try {
    if (reflectApply(typedArrayTagGet, input, []) !== 'Uint8Array') return fail();
    const typed = input as Uint8Array;
    buffer = reflectApply(typedArrayBufferGet, typed, []);
    // ArrayBuffer.prototype.byteLength throws on SharedArrayBuffer.
    reflectApply(arrayBufferByteLengthGet, buffer, []);
    if (arrayBufferDetachedGet && reflectApply(arrayBufferDetachedGet, buffer, []) === true) return fail();
    // Rejects detached buffers (including 0-byte views) and out-of-bounds shrunk ResizableArrayBuffer views.
    reflectApply(typedArrayAt, typed, [0]);
    byteOffset = reflectApply(typedArrayByteOffsetGet, typed, []);
    byteLength = reflectApply(typedArrayByteLengthGet, typed, []);
  } catch {
    return fail();
  }
  if (expectedLength !== undefined && byteLength !== expectedLength) return fail();
  return { buffer: buffer as ArrayBuffer, byteOffset, byteLength };
}

function copyStrictSlice(slice: StrictSlice): Uint8Array<ArrayBuffer> {
  const view = new NativeUint8Array(slice.buffer, slice.byteOffset, slice.byteLength);
  const copy = new NativeUint8Array(slice.byteLength);
  reflectApply(typedArraySet, copy, [view, 0]);
  return copy;
}

function safeZero(bytes: Uint8Array | undefined): void {
  if (!bytes) return;
  try { reflectApply(typedArrayFill, bytes, [0]); } catch { /* detached buffer */ }
}

/** XOR `data` with the keystream starting at block `counter` (NIP-44 uses 0). Returns a new array; inputs are not modified. */
export function chacha20(key: Uint8Array, nonce: Uint8Array, data: Uint8Array, counter = 0): Uint8Array {
  const keySlice = inspectStrictUint8Array(key, 32);
  const nonceSlice = inspectStrictUint8Array(nonce, 12);
  const dataSlice = inspectStrictUint8Array(data);
  if (typeof counter !== 'number' || !numberIsSafeInteger(counter) || counter < 0 || objectIs(counter, -0)) {
    return fail('LIMIT_EXCEEDED');
  }
  const blocks = dataSlice.byteLength === 0
    ? 0
    : ((dataSlice.byteLength - 1) - ((dataSlice.byteLength - 1) % 64)) / 64 + 1;
  if (counter >= MAX_COUNTER || counter + blocks > MAX_COUNTER) {
    return fail('LIMIT_EXCEEDED');
  }
  let keyCopy: Uint8Array<ArrayBuffer> | undefined;
  let nonceCopy: Uint8Array<ArrayBuffer> | undefined;
  let dataCopy: Uint8Array<ArrayBuffer> | undefined;
  let out: Uint8Array<ArrayBuffer> | undefined;
  try {
    try {
      keyCopy = copyStrictSlice(keySlice);
      nonceCopy = copyStrictSlice(nonceSlice);
      dataCopy = copyStrictSlice(dataSlice);
      out = new NativeUint8Array(dataSlice.byteLength);
    } catch {
      return fail('LIMIT_EXCEEDED');
    }
    return nobleChacha20(keyCopy, nonceCopy, dataCopy, out, counter);
  } catch (error) {
    safeZero(out);
    return fail(nostrCryptoErrorCode(error) ?? 'INVALID_INPUT');
  } finally {
    safeZero(keyCopy);
    safeZero(nonceCopy);
    safeZero(dataCopy);
  }
}
