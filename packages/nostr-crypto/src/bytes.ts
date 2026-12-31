/** Strict byte, hex, base64 and UTF-8 helpers for the G20 Nostr profile. Errors never carry input content. */
export type NostrCryptoErrorCode = 'INVALID_INPUT' | 'UNSUPPORTED_VERSION' | 'UNSUPPORTED_PROVIDER' | 'UNAUTHORIZED' | 'LIMIT_EXCEEDED' | 'INTEGRITY_FAILURE';

const reflectApply = Reflect.apply;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const numberIsSafeInteger = Number.isSafeInteger;
const NativeArray = Array;
const NativeWeakMap = WeakMap;
const weakMapGet = NativeWeakMap.prototype.get;
const weakMapSet = NativeWeakMap.prototype.set;
const NativeUint8Array = Uint8Array;
const NativeInt16Array = Int16Array;
const arrayBufferIsView = ArrayBuffer.isView;
const arrayBufferByteLengthGet = objectGetOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;
const arrayBufferDetachedGet = objectGetOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached')?.get;
const typedArrayProto = objectGetPrototypeOf(NativeUint8Array.prototype) as Record<string | symbol, unknown>;
const typedArrayTagGet = objectGetOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)!.get! as (this: unknown) => string | undefined;
const typedArrayBufferGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'buffer')!.get! as (this: Uint8Array) => ArrayBufferLike;
const typedArrayByteOffsetGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'byteOffset')!.get! as (this: Uint8Array) => number;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'byteLength')!.get! as (this: Uint8Array) => number;
const typedArrayAt = typedArrayProto.at as (this: Uint8Array, index: number) => number | undefined;
const typedArrayFill = typedArrayProto.fill as (this: Uint8Array, value: number, start?: number, end?: number) => Uint8Array;
const typedArraySet = typedArrayProto.set as (this: Uint8Array, array: ArrayLike<number>, offset?: number) => void;
const stringCharCodeAt = String.prototype.charCodeAt;
const nativeCrypto = globalThis.crypto;
const cryptoGetRandomValues = nativeCrypto?.getRandomValues;
const NativeTextEncoder = typeof TextEncoder === 'function' ? TextEncoder : undefined;
const textEncoderEncode = NativeTextEncoder?.prototype?.encode;
const encoder = NativeTextEncoder ? new NativeTextEncoder() : undefined;
const NativeTextDecoder = typeof TextDecoder === 'function' ? TextDecoder : undefined;
const textDecoderDecode = NativeTextDecoder?.prototype?.decode;
const decoder = NativeTextDecoder ? new NativeTextDecoder('utf-8', { fatal: true, ignoreBOM: true }) : undefined;

const ALLOWED_ERROR_CODES: Record<string, true> = objectCreate(null) as Record<string, true>;
ALLOWED_ERROR_CODES.INVALID_INPUT = true;
ALLOWED_ERROR_CODES.UNSUPPORTED_VERSION = true;
ALLOWED_ERROR_CODES.UNSUPPORTED_PROVIDER = true;
ALLOWED_ERROR_CODES.UNAUTHORIZED = true;
ALLOWED_ERROR_CODES.LIMIT_EXCEEDED = true;
ALLOWED_ERROR_CODES.INTEGRITY_FAILURE = true;

function dataDescriptor(value: unknown, writable: boolean, enumerable: boolean, configurable: boolean): PropertyDescriptor {
  const descriptor = objectCreate(null) as PropertyDescriptor;
  descriptor.value = value;
  descriptor.writable = writable;
  descriptor.enumerable = enumerable;
  descriptor.configurable = configurable;
  return descriptor;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && numberIsSafeInteger(value) && value >= 0 && !objectIs(value, -0);
}

/** Validate a genuine Uint8Array (or subclass like Buffer) backed by a non-shared, non-detached, in-bounds ArrayBuffer. */
function asNativeBytesView(input: unknown, expectedLength?: number): Uint8Array | undefined {
  if (!arrayBufferIsView(input)) return undefined;
  try {
    if (reflectApply(typedArrayTagGet, input, []) !== 'Uint8Array') return undefined;
    const typed = input as Uint8Array;
    const buffer = reflectApply(typedArrayBufferGet, typed, []);
    // ArrayBuffer.prototype.byteLength getter throws on SharedArrayBuffer.
    reflectApply(arrayBufferByteLengthGet, buffer, []);
    if (arrayBufferDetachedGet && reflectApply(arrayBufferDetachedGet, buffer, []) === true) return undefined;
    // ValidateTypedArray throws on detached buffers (including 0-byte) and OOB shrunk resizable ArrayBuffers.
    reflectApply(typedArrayAt, typed, [0]);
    const byteOffset = reflectApply(typedArrayByteOffsetGet, typed, []);
    const byteLength = reflectApply(typedArrayByteLengthGet, typed, []);
    if (expectedLength !== undefined && (!isNonNegativeSafeInteger(expectedLength) || byteLength !== expectedLength)) return undefined;
    return new NativeUint8Array(buffer, byteOffset, byteLength);
  } catch {
    return undefined;
  }
}

function hasLoneSurrogate(input: string): boolean {
  const len = input.length;
  for (let i = 0; i < len; i++) {
    const code = reflectApply(stringCharCodeAt, input, [i]);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= len) return true;
      const next = reflectApply(stringCharCodeAt, input, [i + 1]);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

const errorCodes = new NativeWeakMap<object, NostrCryptoErrorCode>();
export class NostrCryptoError extends Error {
  declare readonly code: NostrCryptoErrorCode;
  constructor(code: NostrCryptoErrorCode = 'INVALID_INPUT') {
    super('Nostr cryptographic operation failed.');
    const validCode: NostrCryptoErrorCode = typeof code === 'string' && objectHasOwn(ALLOWED_ERROR_CODES, code)
      ? (code as NostrCryptoErrorCode)
      : 'INVALID_INPUT';
    objectDefineProperty(this, 'name', dataDescriptor('NostrCryptoError', true, false, true));
    objectDefineProperty(this, 'code', dataDescriptor(validCode, false, true, false));
    reflectApply(weakMapSet, errorCodes, [this, validCode]);
  }
}
/** Identity lookup only: a revoked proxy or hostile rejection is never reflected upon. */
export function nostrCryptoErrorCode(error: unknown): NostrCryptoErrorCode | undefined {
  return typeof error === 'object' && error !== null ? reflectApply(weakMapGet, errorCodes, [error]) : undefined;
}
export function fail(code: NostrCryptoErrorCode = 'INVALID_INPUT'): never { throw new NostrCryptoError(code); }

/** Best-effort zeroization. JavaScript engines may keep copies (bigints, strings, GC moves); this is not physical erasure. */
export function wipe(...buffers: readonly (Uint8Array | undefined)[]): void {
  for (let i = 0; i < buffers.length; i++) {
    const view = asNativeBytesView(buffers[i]);
    if (view) reflectApply(typedArrayFill, view, [0]);
  }
}

export function isBytes(input: unknown, length?: number): input is Uint8Array {
  return asNativeBytesView(input, length) !== undefined;
}

const HEX = '0123456789abcdef';
function hexNibble(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

export function hexToBytes(input: unknown, length: number): Uint8Array {
  if (!isNonNegativeSafeInteger(length) || length > 0x1fff_ffff) return fail();
  if (typeof input !== 'string' || input.length !== length * 2) return fail();
  const out = new NativeUint8Array(length);
  for (let index = 0; index < length; index++) {
    const hi = hexNibble(reflectApply(stringCharCodeAt, input, [index * 2]));
    const lo = hexNibble(reflectApply(stringCharCodeAt, input, [index * 2 + 1]));
    if (hi < 0 || lo < 0) return fail();
    out[index] = (hi << 4) | lo;
  }
  return out;
}
export function bytesToHex(bytes: Uint8Array): string {
  const view = asNativeBytesView(bytes);
  if (!view) return fail();
  const len = reflectApply(typedArrayByteLengthGet, view, []);
  let out = '';
  for (let index = 0; index < len; index++) {
    const byte = view[index]!;
    out += HEX[byte >>> 4]! + HEX[byte & 15]!;
  }
  return out;
}
export function isLowerHex(input: unknown, length: number): input is string {
  if (!isNonNegativeSafeInteger(length) || length > 0x1fff_ffff) return false;
  const expected = length * 2;
  if (typeof input !== 'string' || input.length !== expected) return false;
  for (let i = 0; i < expected; i++) {
    if (hexNibble(reflectApply(stringCharCodeAt, input, [i])) < 0) return false;
  }
  return true;
}

/** Constant-time for equal lengths. Lengths are public (the MAC length is fixed at 32). */
export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  const viewA = asNativeBytesView(a);
  const viewB = asNativeBytesView(b);
  if (!viewA || !viewB) return false;
  const lenA = reflectApply(typedArrayByteLengthGet, viewA, []);
  const lenB = reflectApply(typedArrayByteLengthGet, viewB, []);
  if (lenA !== lenB) return false;
  let diff = 0;
  for (let index = 0; index < lenA; index++) diff |= viewA[index]! ^ viewB[index]!;
  return diff === 0;
}
export function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  const views = new NativeArray<Uint8Array>(parts.length);
  let total = 0;
  for (let i = 0; i < parts.length; i++) {
    const view = asNativeBytesView(parts[i]);
    if (!view) return fail();
    const partLen = reflectApply(typedArrayByteLengthGet, view, []);
    total += partLen;
    if (!numberIsSafeInteger(total) || total > 0x7fff_ffff) return fail('LIMIT_EXCEEDED');
    objectDefineProperty(views, i, dataDescriptor(view, true, true, true));
  }
  let out: Uint8Array;
  try {
    out = new NativeUint8Array(total);
  } catch {
    return fail('LIMIT_EXCEEDED');
  }
  let offset = 0;
  for (let i = 0; i < parts.length; i++) {
    const view = views[i]!;
    reflectApply(typedArraySet, out, [view, offset]);
    offset += reflectApply(typedArrayByteLengthGet, view, []);
  }
  return out;
}
export function randomBytes(length: number): Uint8Array {
  if (!isNonNegativeSafeInteger(length)) return fail();
  if (!nativeCrypto || typeof cryptoGetRandomValues !== 'function' || length > 65_536) return fail('UNSUPPORTED_PROVIDER');
  try {
    const out = new NativeUint8Array(length);
    const filled = reflectApply(cryptoGetRandomValues, nativeCrypto, [out]);
    if (filled !== out) return fail('UNSUPPORTED_PROVIDER');
    return out;
  } catch {
    return fail('UNSUPPORTED_PROVIDER');
  }
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const LOOKUP = new NativeInt16Array(128);
reflectApply(typedArrayFill, LOOKUP as unknown as Uint8Array, [-1]);
for (let index = 0; index < ALPHABET.length; index++) LOOKUP[reflectApply(stringCharCodeAt, ALPHABET, [index])] = index;
/** RFC 4648 base64 with padding. */
export function encodeBase64(bytes: Uint8Array): string {
  const view = asNativeBytesView(bytes);
  if (!view) return fail();
  const len = reflectApply(typedArrayByteLengthGet, view, []);
  let out = '';
  for (let index = 0; index < len; index += 3) {
    const a = view[index]!;
    const hasB = index + 1 < len;
    const hasC = index + 2 < len;
    const b = hasB ? view[index + 1]! : 0;
    const c = hasC ? view[index + 2]! : 0;
    const word = (a << 16) | (b << 8) | c;
    out += ALPHABET[(word >>> 18) & 63]! + ALPHABET[(word >>> 12) & 63]! + (hasB ? ALPHABET[(word >>> 6) & 63]! : '=') + (hasC ? ALPHABET[word & 63]! : '=');
  }
  return out;
}
/** Strict RFC 4648 base64 with padding: no whitespace, no URL alphabet, canonical trailing bits only. */
export function decodeBase64(input: string): Uint8Array {
  if (typeof input !== 'string') return fail();
  const len = input.length;
  if (len % 4 !== 0) return fail();
  if (len === 0) return new NativeUint8Array(0);
  const lastCode = reflectApply(stringCharCodeAt, input, [len - 1]);
  const prevCode = reflectApply(stringCharCodeAt, input, [len - 2]);
  const padding = lastCode === 61 ? (prevCode === 61 ? 2 : 1) : 0;
  const outLen = (len / 4) * 3 - padding;
  const out = new NativeUint8Array(outLen);
  let offset = 0;
  for (let index = 0; index < len; index += 4) {
    const last = index + 4 === len;
    const c0 = reflectApply(stringCharCodeAt, input, [index]);
    const c1 = reflectApply(stringCharCodeAt, input, [index + 1]);
    const c2 = reflectApply(stringCharCodeAt, input, [index + 2]);
    const c3 = reflectApply(stringCharCodeAt, input, [index + 3]);
    const v0 = c0 < 128 ? LOOKUP[c0]! : -1;
    const v1 = c1 < 128 ? LOOKUP[c1]! : -1;
    const v2 = last && c2 === 61 && padding === 2 ? 0 : (c2 < 128 ? LOOKUP[c2]! : -1);
    const v3 = last && c3 === 61 && padding >= 1 ? 0 : (c3 < 128 ? LOOKUP[c3]! : -1);
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) return fail();
    const word = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    if (last && padding === 2 && (word & 0xffff) !== 0) return fail();
    if (last && padding === 1 && (word & 0xff) !== 0) return fail();
    out[offset++] = word >>> 16;
    if (offset < outLen) out[offset++] = (word >>> 8) & 255;
    if (offset < outLen) out[offset++] = word & 255;
  }
  return out;
}

/** UTF-8 encode, rejecting lone surrogates instead of silently replacing them with U+FFFD. */
export function utf8Encode(input: string): Uint8Array {
  if (typeof input !== 'string' || hasLoneSurrogate(input)) return fail();
  if (!encoder || typeof textEncoderEncode !== 'function') return fail('UNSUPPORTED_PROVIDER');
  return reflectApply(textEncoderEncode, encoder, [input]);
}
export function utf8Decode(bytes: Uint8Array): string {
  const view = asNativeBytesView(bytes);
  if (!view) return fail();
  if (!decoder || typeof textDecoderDecode !== 'function') return fail('UNSUPPORTED_PROVIDER');
  try {
    return reflectApply(textDecoderDecode, decoder, [view]);
  } catch {
    return fail();
  }
}
