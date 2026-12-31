/** Strict Solana byte codecs. Every decoder is canonical-only and bounds its input before any allocation. */
import type { CoreErrorCode } from '../../schemas/index.ts';

const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const arrayIsArray = Array.isArray;
const arrayPrototype = Array.prototype;
const NativeBigInt = BigInt;
const NativeNumber = Number;
const numberIsSafeInteger = Number.isSafeInteger;
const NativeUint8Array = Uint8Array;
const uint8Proto = NativeUint8Array.prototype;
const uint8Set = uint8Proto.set;
const typedArrayProto = objectGetPrototypeOf(uint8Proto) as object;
const typedArrayBackingGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'buffer')!.get!;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'byteLength')!.get!;
const typedArrayTagGet = objectGetOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)!.get!;
const sampleBacking = reflectApply(typedArrayBackingGet, new NativeUint8Array(0), []) as object;
const arrayBackingProto = objectGetPrototypeOf(sampleBacking) as object;
const backingByteLengthGet = objectGetOwnPropertyDescriptor(arrayBackingProto, 'byteLength')!.get!;
const backingDetachedGet = objectGetOwnPropertyDescriptor(arrayBackingProto, 'detached')?.get;
const backingResizableGet = objectGetOwnPropertyDescriptor(arrayBackingProto, 'resizable')?.get;
const stringCharCodeAt = String.prototype.charCodeAt;
const weakMapGet = WeakMap.prototype.get;
const weakMapSet = WeakMap.prototype.set;

const FAILURE_CODES = new WeakMap<object, CoreErrorCode>();
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE64_RE = /^[A-Za-z0-9+/]*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const HEX_DIGITS = '0123456789abcdef';
const U64_MAX_STR = '18446744073709551615';
const MAX_READ_UINT_WIDTH = 64;
export const U64_MAX = (1n << 64n) - 1n;

function charCode(text: string, index: number): number {
  return reflectApply(stringCharCodeAt, text, [index]);
}
function bytesLength(value: unknown): number {
  if (typeof value !== 'object' || value === null) return -1;
  try {
    if (objectGetPrototypeOf(value) !== uint8Proto) return -1;
    if (reflectApply(typedArrayTagGet, value, []) !== 'Uint8Array') return -1;
    const backing = reflectApply(typedArrayBackingGet, value, []) as unknown;
    if (typeof backing !== 'object' || backing === null) return -1;
    // Invokes the native non-shared backing slot check; also rejects detached or resizable memory.
    reflectApply(backingByteLengthGet, backing, []);
    if (backingDetachedGet && reflectApply(backingDetachedGet, backing, []) === true) return -1;
    if (backingResizableGet && reflectApply(backingResizableGet, backing, []) === true) return -1;
    return reflectApply(typedArrayByteLengthGet, value, []) as number;
  } catch {
    return -1;
  }
}
function assertBytes(value: unknown, code: CoreErrorCode): number {
  const len = bytesLength(value);
  if (len < 0) return fail(code);
  return len;
}
function base58Digit(code: number): number {
  if (code >= 0x31 && code <= 0x39) return code - 0x31; // 1-9 -> 0..8
  if (code >= 0x41 && code <= 0x48) return code - 0x41 + 9; // A-H -> 9..16
  if (code >= 0x4a && code <= 0x4e) return code - 0x4a + 17; // J-N -> 17..21
  if (code >= 0x50 && code <= 0x5a) return code - 0x50 + 22; // P-Z -> 22..32
  if (code >= 0x61 && code <= 0x6b) return code - 0x61 + 33; // a-k -> 33..43
  if (code >= 0x6d && code <= 0x7a) return code - 0x6d + 44; // m-z -> 44..57
  return -1;
}
function base64Digit(code: number): number {
  if (code >= 0x41 && code <= 0x5a) return code - 0x41; // A-Z -> 0..25
  if (code >= 0x61 && code <= 0x7a) return code - 0x61 + 26; // a-z -> 26..51
  if (code >= 0x30 && code <= 0x39) return code - 0x30 + 52; // 0-9 -> 52..61
  if (code === 0x2b) return 62; // '+'
  if (code === 0x2f) return 63; // '/'
  return -1;
}
function lowerHexNibble(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
  return -1;
}

/** Internal fixed-code failure. Its message never carries input or provider detail. */
export class SolanaFailure extends Error {
  declare readonly code: CoreErrorCode;
  constructor(code: CoreErrorCode) {
    super('Solana read failed.');
    const nameDesc = objectCreate(null) as PropertyDescriptor;
    nameDesc.value = 'SolanaFailure';
    nameDesc.writable = true;
    nameDesc.enumerable = false;
    nameDesc.configurable = false;
    objectDefineProperty(this, 'name', nameDesc);
    const codeDesc = objectCreate(null) as PropertyDescriptor;
    codeDesc.value = code;
    codeDesc.writable = false;
    codeDesc.enumerable = true;
    codeDesc.configurable = false;
    objectDefineProperty(this, 'code', codeDesc);
    if (typeof code === 'string' && code.length > 0) {
      reflectApply(weakMapSet, FAILURE_CODES, [this, code]);
    }
  }
}
export const fail = (code: CoreErrorCode = 'INTEGRITY_FAILURE'): never => { throw new SolanaFailure(code); };
/** Maps any thrown value to a fixed code; only our own failures keep their code. */
export function failureCode(error: unknown, fallback: CoreErrorCode): CoreErrorCode {
  if (typeof error !== 'object' || error === null) return fallback;
  try {
    const code = reflectApply(weakMapGet, FAILURE_CODES, [error]) as unknown;
    return typeof code === 'string' && code.length > 0 ? (code as CoreErrorCode) : fallback;
  } catch {
    return fallback;
  }
}

export function encodeBase58(bytes: Uint8Array): string {
  const len = assertBytes(bytes, 'INVALID_INPUT');
  let value = 0n;
  for (let i = 0; i < len; i++) value = (value << 8n) | NativeBigInt(bytes[i]!);
  let out = '';
  while (value > 0n) { out = BASE58[NativeNumber(value % 58n)]! + out; value /= 58n; }
  let prefix = '';
  for (let zeros = 0; zeros < len && bytes[zeros] === 0; zeros++) prefix += '1';
  return prefix + out;
}

/** Canonical 32-byte base58 key: 32..44 alphabet characters that re-encode to the same string. */
export function decodeKey(input: unknown, code: CoreErrorCode = 'INTEGRITY_FAILURE'): Uint8Array {
  if (typeof input !== 'string' || input.length < 32 || input.length > 44) return fail(code);
  const len = input.length;
  let value = 0n;
  let leading = 0;
  let inLeading = true;
  for (let i = 0; i < len; i++) {
    const c = charCode(input, i);
    const digit = base58Digit(c);
    if (digit < 0) return fail(code);
    if (inLeading && c === 0x31) leading++;
    else inLeading = false;
    value = value * 58n + NativeBigInt(digit);
  }
  if (leading > 32) return fail(code);
  const out = new NativeUint8Array(32);
  let rest = value;
  for (let i = 31; i >= leading; i--, rest >>= 8n) out[i] = NativeNumber(rest & 0xffn);
  if (rest !== 0n || (leading < 32 && out[leading] === 0)) return fail(code);
  // A leading '1' always maps to a zero byte, so length 32 plus re-encoding equality is canonical.
  if (encodeBase58(out) !== input) return fail(code);
  return out;
}
/** Returns the input when it is a canonical key; used to validate without keeping bytes. */
export function canonicalKey(input: unknown, code: CoreErrorCode = 'INTEGRITY_FAILURE'): string {
  decodeKey(input, code);
  return input as string;
}

/** Strict RFC 4648 standard base64 with mandatory padding and zero pad bits. `maxChars` is checked first. */
export function decodeBase64(input: unknown, maxChars: number): Uint8Array {
  if (typeof maxChars !== 'number' || !numberIsSafeInteger(maxChars) || maxChars < 0) return fail();
  if (typeof input !== 'string' || input.length > maxChars || (input.length & 3) !== 0) return fail();
  const len = input.length;
  let regexOk = false;
  try { regexOk = BASE64_RE.test(input) === true; } catch { return fail(); }
  if (!regexOk) return fail();
  const padding = len >= 2 && charCode(input, len - 1) === 0x3d
    ? (charCode(input, len - 2) === 0x3d ? 2 : 1)
    : 0;
  const dataLen = len - padding;
  const outLen = (len / 4) * 3 - padding;
  const out = new NativeUint8Array(outLen);
  let bits = 0;
  let acc = 0;
  let index = 0;
  let pos = 0;
  try {
    for (const character of input) {
      if (pos >= len || typeof character !== 'string' || character.length !== 1) return fail();
      const expected = charCode(input, pos);
      if (charCode(character, 0) !== expected) return fail();
      if (pos >= dataLen) {
        if (expected !== 0x3d) return fail();
      } else {
        const digit = base64Digit(expected);
        if (digit < 0) return fail();
        acc = (acc << 6) | digit;
        bits += 6;
        if (bits >= 8) { bits -= 8; out[index++] = (acc >> bits) & 0xff; }
      }
      pos++;
    }
  } catch {
    return fail();
  }
  // Leftover bits after the last full byte must be zero, or two strings would decode to the same bytes.
  if (pos !== len || index !== outLen || (acc & ((1 << bits) - 1)) !== 0) return fail();
  return out;
}

export function hex(bytes: Uint8Array): string {
  const len = assertBytes(bytes, 'INVALID_INPUT');
  let out = '';
  for (let i = 0; i < len; i++) {
    const b = bytes[i]!;
    out += HEX_DIGITS[(b >> 4) & 0xf]! + HEX_DIGITS[b & 0xf]!;
  }
  return out;
}
/** Lowercase 64-hex digest to 32 bytes. */
export function fromHex32(input: unknown, code: CoreErrorCode = 'INVALID_INPUT'): Uint8Array {
  if (typeof input !== 'string' || input.length !== 64) return fail(code);
  const out = new NativeUint8Array(32);
  for (let i = 0; i < 32; i++) {
    const hi = lowerHexNibble(charCode(input, i * 2));
    const lo = lowerHexNibble(charCode(input, i * 2 + 1));
    if (hi < 0 || lo < 0) return fail(code);
    out[i] = (hi << 4) | lo;
  }
  return out;
}

export function readUintLE(bytes: Uint8Array, offset: number, width: number): bigint {
  const len = assertBytes(bytes, 'INTEGRITY_FAILURE');
  if (typeof offset !== 'number' || !numberIsSafeInteger(offset) || offset < 0) return fail();
  if (typeof width !== 'number' || !numberIsSafeInteger(width) || width < 1 || width > MAX_READ_UINT_WIDTH ||
      offset + width > len) {
    return fail();
  }
  let value = 0n;
  for (let index = width - 1; index >= 0; index--) value = (value << 8n) | NativeBigInt(bytes[offset + index]!);
  return value;
}
export const readU64 = (bytes: Uint8Array, offset: number): bigint => readUintLE(bytes, offset, 8);
export const readU32 = (bytes: Uint8Array, offset: number): number => NativeNumber(readUintLE(bytes, offset, 4));
/** Two's-complement i64. */
export function readI64(bytes: Uint8Array, offset: number): bigint {
  const raw = readU64(bytes, offset);
  return raw >= 1n << 63n ? raw - (1n << 64n) : raw;
}
export function u64LE(value: bigint): Uint8Array {
  if (typeof value !== 'bigint' || value < 0n || value > U64_MAX) return fail('INVALID_INPUT');
  const out = new NativeUint8Array(8);
  for (let index = 0, rest = value; index < 8; index++, rest >>= 8n) out[index] = NativeNumber(rest & 0xffn);
  return out;
}

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let count: number;
  try {
    if (!arrayIsArray(parts) || objectGetPrototypeOf(parts) !== arrayPrototype) return fail('INVALID_INPUT');
    const lenDesc = objectGetOwnPropertyDescriptor(parts, 'length');
    const rawLen = lenDesc && objectHasOwn(lenDesc, 'value') ? lenDesc.value : -1;
    if (typeof rawLen !== 'number' || !numberIsSafeInteger(rawLen) || rawLen < 0) return fail('INVALID_INPUT');
    if (reflectOwnKeys(parts).length !== rawLen + 1) return fail('INVALID_INPUT');
    count = rawLen;
  } catch {
    return fail('INVALID_INPUT');
  }
  const snap = objectCreate(null) as Record<number, Uint8Array>;
  const lens = objectCreate(null) as Record<number, number>;
  let total = 0;
  for (let i = 0; i < count; i++) {
    let desc: PropertyDescriptor | undefined;
    try { desc = objectGetOwnPropertyDescriptor(parts, i); } catch { return fail('INVALID_INPUT'); }
    if (!desc || desc.enumerable !== true || !objectHasOwn(desc, 'value')) return fail('INVALID_INPUT');
    const part = desc.value;
    const partLen = assertBytes(part, 'INVALID_INPUT');
    total += partLen;
    if (!numberIsSafeInteger(total)) return fail('INVALID_INPUT');
    try {
      const copy = new NativeUint8Array(partLen);
      reflectApply(uint8Set, copy, [part as Uint8Array, 0]);
      snap[i] = copy;
      lens[i] = partLen;
    } catch {
      return fail('INVALID_INPUT');
    }
  }
  try {
    const out = new NativeUint8Array(total);
    let offset = 0;
    for (let i = 0; i < count; i++) {
      reflectApply(uint8Set, out, [snap[i]!, offset]);
      offset += lens[i]!;
    }
    return out;
  } catch {
    return fail('INVALID_INPUT');
  }
}
export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  const lenA = bytesLength(a);
  const lenB = bytesLength(b);
  if (lenA < 0 || lenA !== lenB) return false;
  let diff = 0;
  for (let i = 0; i < lenA; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/** Canonical u64 decimal string: at most 20 digits, no sign or leading zero, below 2^64. */
export function decimalU64(input: unknown, code: CoreErrorCode = 'INVALID_INPUT'): bigint {
  if (typeof input !== 'string' || input.length === 0 || input.length > 20) return fail(code);
  if (input === '0') return 0n;
  const first = charCode(input, 0);
  if (first < 0x31 || first > 0x39) return fail(code);
  for (let i = 1; i < input.length; i++) {
    const c = charCode(input, i);
    if (c < 0x30 || c > 0x39) return fail(code);
  }
  if (input.length === 20 && input > U64_MAX_STR) return fail(code);
  return NativeBigInt(input);
}
