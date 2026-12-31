/**
 * Solana off-chain message version 1 (sRFC #3) in a restricted ASCII profile, plus a strict Ed25519 verifier.
 * Verify only: this module never signs, derives or holds a key. Layout and sources: docs/acceptance.md.
 *
 *   0  16  signing domain "\xffsolana offchain"   (0xff is refused as a transaction-message prefix)
 *   16  1  version = 1
 *   17  1  signer count n (1..MAX_OFFCHAIN_SIGNERS here)
 *   18 32n signers, strictly ascending bytewise (sorted and unique)
 *   ..     body to the end: non-empty ASCII 0x20..0x7e or LF (0x0a); no length prefix in version 1
 */
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha512 } from '@noble/hashes/sha2.js';
import type { CoreErrorCode } from '../../schemas/index.ts';
import { SolanaFailure } from './codec.ts';

const NativeArray = Array;
const NativeBigInt = BigInt;
const NativeUint8Array = Uint8Array;
const arrayIsArray = Array.isArray;
const arrayProto = Array.prototype;
const numberIsSafeInteger = Number.isSafeInteger;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectProto = Object.prototype;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const solanaFailureProto = SolanaFailure.prototype;

const typedArrayProto = objectGetPrototypeOf(NativeUint8Array.prototype);
const typedArrayTagGet = objectGetOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)!.get!;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'byteLength')!.get!;
const typedArraySet = objectGetOwnPropertyDescriptor(typedArrayProto, 'set')!.value as (
  src: ArrayLike<number>, offset?: number,
) => void;

/** Module-private: a typed array cannot be frozen, so callers never receive this instance. */
const SIGNING_DOMAIN = new NativeUint8Array([
  0xff, 0x73, 0x6f, 0x6c, 0x61, 0x6e, 0x61, 0x20, 0x6f, 0x66, 0x66, 0x63, 0x68, 0x61, 0x69, 0x6e,
]);
const DOMAIN_BYTES = 16;
export const OFFCHAIN_VERSION = 1;
/** Hardware-wallet bound for the whole message (PACKET_DATA_SIZE, the Ledger app limit). */
export const MAX_OFFCHAIN_MESSAGE_BYTES = 1232;
/** This profile signs alone (acceptance) or with the counterparty (terms consent). */
export const MAX_OFFCHAIN_SIGNERS = 2;
const HEADER_BYTES = DOMAIN_BYTES + 2;
const MAX_VERIFY_PAIRS = 64;
const MAX_VERIFY_MESSAGE_BYTES = 1_048_576;

export interface OffchainMessageV1 { readonly signers: readonly Uint8Array[]; readonly body: Uint8Array }

function byteLen(bytes: Uint8Array): number {
  return reflectApply(typedArrayByteLengthGet, bytes, []) as number;
}

function def(target: object, key: PropertyKey, value: unknown): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.enumerable = true;
  desc.writable = false;
  desc.configurable = false;
  objectDefineProperty(target, key, desc);
}

function defMut(target: object, key: PropertyKey, value: unknown): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.enumerable = true;
  desc.writable = true;
  desc.configurable = true;
  objectDefineProperty(target, key, desc);
}

function failLocal(code: CoreErrorCode = 'INTEGRITY_FAILURE'): never {
  const err = objectCreate(solanaFailureProto) as Record<string, unknown>;
  def(err, 'name', 'SolanaFailure');
  def(err, 'message', 'Solana read failed.');
  def(err, 'code', code);
  throw err;
}

function isOwnEnumData(desc: PropertyDescriptor | undefined): desc is PropertyDescriptor & { value: unknown } {
  return desc !== undefined && objectHasOwn(desc, 'enumerable') && desc.enumerable === true &&
    objectHasOwn(desc, 'value');
}

function zeroize(bytes: Uint8Array): void {
  const len = byteLen(bytes);
  for (let i = 0; i < len; i++) bytes[i] = 0;
}

/** Byte length through the intrinsic getters, so a subclass or proxy cannot report a different size. */
export function bytesOf(input: unknown, minimum: number, maximum: number): Uint8Array {
  if (
    typeof minimum !== 'number' || typeof maximum !== 'number' ||
    !numberIsSafeInteger(minimum) || !numberIsSafeInteger(maximum) ||
    minimum < 0 || maximum < minimum
  ) {
    return failLocal('INVALID_INPUT');
  }
  if (typeof input !== 'object' || input === null) return failLocal('INVALID_INPUT');
  let length: number;
  try {
    if (reflectApply(typedArrayTagGet, input, []) !== 'Uint8Array') return failLocal('INVALID_INPUT');
    length = reflectApply(typedArrayByteLengthGet, input, []) as number;
  } catch { return failLocal('INVALID_INPUT'); }
  if (length > maximum) return failLocal('LIMIT_EXCEEDED');
  if (length < minimum) return failLocal('INVALID_INPUT');
  const out = new NativeUint8Array(length);
  try {
    reflectApply(typedArraySet, out, [input]);
  } catch { return failLocal('INVALID_INPUT'); }
  return out;
}

function snapshotArray(input: unknown, minLen: number, maxLen: number): unknown[] {
  if (typeof input !== 'object' || input === null) return failLocal('INVALID_INPUT');
  let isArr: boolean;
  let proto: unknown;
  try {
    isArr = arrayIsArray(input);
    proto = objectGetPrototypeOf(input);
  } catch { return failLocal('INVALID_INPUT'); }
  if (!isArr || proto !== arrayProto) return failLocal('INVALID_INPUT');
  let lenDesc: PropertyDescriptor | undefined;
  try { lenDesc = objectGetOwnPropertyDescriptor(input, 'length'); } catch { return failLocal('INVALID_INPUT'); }
  if (
    !lenDesc || !objectHasOwn(lenDesc, 'value') || typeof lenDesc.value !== 'number' ||
    !numberIsSafeInteger(lenDesc.value) || lenDesc.value < minLen || lenDesc.value > maxLen
  ) {
    return failLocal('INVALID_INPUT');
  }
  const len = lenDesc.value;
  let keys: (string | symbol)[];
  try { keys = reflectOwnKeys(input); } catch { return failLocal('INVALID_INPUT'); }
  if (keys.length !== len + 1) return failLocal('INVALID_INPUT');
  const out = new NativeArray<unknown>(len);
  for (let i = 0; i < len; i++) {
    let desc: PropertyDescriptor | undefined;
    try { desc = objectGetOwnPropertyDescriptor(input, i); } catch { return failLocal('INVALID_INPUT'); }
    if (!isOwnEnumData(desc)) return failLocal('INVALID_INPUT');
    def(out, i, desc.value);
  }
  return out;
}

const profileByte = (byte: number): boolean => byte === 0x0a || (byte >= 0x20 && byte <= 0x7e);
function compare(a: Uint8Array, b: Uint8Array): number {
  for (let index = 0; index < 32; index++) if (a[index] !== b[index]) return a[index]! < b[index]! ? -1 : 1;
  return 0;
}

/** Sorts the signers as the specification requires; duplicates, empty or non-profile bodies fail closed. */
export function encodeOffchainMessageV1(signers: readonly Uint8Array[], body: Uint8Array): Uint8Array {
  const rawSigners = snapshotArray(signers, 1, MAX_OFFCHAIN_SIGNERS);
  const count = rawSigners.length;
  const sorted = new NativeArray<Uint8Array>(count);
  for (let i = 0; i < count; i++) {
    let key: Uint8Array;
    try { key = bytesOf(rawSigners[i], 32, 32); } catch { return failLocal('INVALID_INPUT'); }
    let pos = i;
    while (pos > 0 && compare(sorted[pos - 1]!, key) > 0) {
      defMut(sorted, pos, sorted[pos - 1]!);
      pos--;
    }
    defMut(sorted, pos, key);
  }
  for (let index = 1; index < count; index++) {
    if (compare(sorted[index - 1]!, sorted[index]!) === 0) return failLocal('INVALID_INPUT');
  }
  const maxBody = MAX_OFFCHAIN_MESSAGE_BYTES - HEADER_BYTES - 32 * count;
  const bodyBytes = bytesOf(body, 1, maxBody);
  const bodyLength = byteLen(bodyBytes);
  for (let i = 0; i < bodyLength; i++) {
    if (!profileByte(bodyBytes[i]!)) return failLocal('INVALID_INPUT');
  }
  const total = HEADER_BYTES + 32 * count + bodyLength;
  const out = new NativeUint8Array(total);
  for (let i = 0; i < DOMAIN_BYTES; i++) out[i] = SIGNING_DOMAIN[i]!;
  out[DOMAIN_BYTES] = OFFCHAIN_VERSION;
  out[DOMAIN_BYTES + 1] = count;
  let offset = HEADER_BYTES;
  for (let s = 0; s < count; s++) {
    const key = sorted[s]!;
    for (let i = 0; i < 32; i++) out[offset++] = key[i]!;
  }
  for (let i = 0; i < bodyLength; i++) out[offset++] = bodyBytes[i]!;
  return out;
}

/** Strict decode: size first, exact domain, version 1 only, sorted unique signers, non-empty profile body. */
export function decodeOffchainMessageV1(input: unknown): OffchainMessageV1 {
  const bytes = bytesOf(input, HEADER_BYTES + 32 + 1, MAX_OFFCHAIN_MESSAGE_BYTES);
  const totalLen = byteLen(bytes);
  for (let i = 0; i < DOMAIN_BYTES; i++) {
    if (bytes[i] !== SIGNING_DOMAIN[i]) return failLocal('INVALID_INPUT');
  }
  if (bytes[DOMAIN_BYTES] !== OFFCHAIN_VERSION) return failLocal('UNSUPPORTED_VERSION');
  const count = bytes[DOMAIN_BYTES + 1]!;
  const bodyStart = HEADER_BYTES + 32 * count;
  if (count < 1 || count > MAX_OFFCHAIN_SIGNERS || bodyStart >= totalLen) return failLocal('INVALID_INPUT');
  const signers = new NativeArray<Uint8Array>(count);
  for (let index = 0; index < count; index++) {
    const key = new NativeUint8Array(32);
    const start = HEADER_BYTES + 32 * index;
    for (let j = 0; j < 32; j++) key[j] = bytes[start + j]!;
    if (index > 0 && compare(signers[index - 1]!, key) >= 0) return failLocal('INVALID_INPUT');
    def(signers, index, key);
  }
  const bodyLen = totalLen - bodyStart;
  const body = new NativeUint8Array(bodyLen);
  for (let i = 0; i < bodyLen; i++) {
    const b = bytes[bodyStart + i]!;
    if (!profileByte(b)) return failLocal('INVALID_INPUT');
    body[i] = b;
  }
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'signers', objectFreeze(signers));
  def(out, 'body', body);
  return objectFreeze(out) as unknown as OffchainMessageV1;
}

const Point = ed25519.Point;
const PointBase = Point.BASE;
const pointFromBytes = Point.fromBytes.bind(Point);
const pointProto = objectGetPrototypeOf(PointBase) as Record<string, (...args: unknown[]) => unknown>;
const pointIsSmallOrder = pointProto.isSmallOrder!;
const pointIsTorsionFree = pointProto.isTorsionFree!;
const pointMultiplyUnsafe = pointProto.multiplyUnsafe!;
const pointEquals = pointProto.equals!;
const pointAdd = pointProto.add!;
const edVerify = ed25519.verify.bind(ed25519);
const hashSha512 = sha512;
const L = Point.Fn.ORDER;
const STRICT_VERIFY_OPTS = (() => {
  const opts = objectCreate(null) as Record<string, unknown>;
  def(opts, 'zip215', false);
  return objectFreeze(opts) as { readonly zip215: false };
})();

function littleEndian(bytes: Uint8Array): bigint {
  let value = 0n;
  for (let index = byteLen(bytes) - 1; index >= 0; index--) value = (value << 8n) | NativeBigInt(bytes[index]!);
  return value;
}
type EdPoint = ReturnType<typeof Point.fromBytes>;
/** RFC 8032 strict decoding (y < p, no negative zero); null when invalid. */
function strictPoint(bytes: Uint8Array): EdPoint | null {
  try { return pointFromBytes(bytes, false); } catch { return null; }
}

/**
 * Accepts exactly what an RFC 8032 signer produces, for one key and any number of signatures: canonical A in the
 * prime-order subgroup (checked once), and per signature S < L, canonical R not of small order, the cofactorless
 * equation [S]B = R + [k]A (which also puts R in the prime-order subgroup) and the library's cofactored check.
 * This is stricter than ZIP-215 and than dalek `verify_strict`, so a signature accepted here is accepted by every
 * common Ed25519 verifier. Malformed input returns false; nothing is thrown.
 */
export function verifyEd25519StrictAll(
  publicKey: Uint8Array, pairs: readonly (readonly [signature: Uint8Array, message: Uint8Array])[],
): boolean {
  const owned = new NativeArray<Uint8Array>();
  try {
    const keyCopy = bytesOf(publicKey, 32, 32);
    defMut(owned, owned.length, keyCopy);
    const rawPairs = snapshotArray(pairs, 1, MAX_VERIFY_PAIRS);
    const snapPairs = new NativeArray<[Uint8Array, Uint8Array]>(rawPairs.length);
    for (let i = 0; i < rawPairs.length; i++) {
      const tuple = snapshotArray(rawPairs[i], 2, 2);
      const sigCopy = bytesOf(tuple[0], 64, 64);
      defMut(owned, owned.length, sigCopy);
      const msgCopy = bytesOf(tuple[1], 0, MAX_VERIFY_MESSAGE_BYTES);
      defMut(owned, owned.length, msgCopy);
      const pair = new NativeArray<Uint8Array>(2);
      def(pair, 0, sigCopy);
      def(pair, 1, msgCopy);
      def(snapPairs, i, pair);
    }
    const A = strictPoint(keyCopy);
    if (!A || reflectApply(pointIsSmallOrder, A, []) || !reflectApply(pointIsTorsionFree, A, [])) return false;
    for (let i = 0; i < snapPairs.length; i++) {
      const sig = snapPairs[i]![0];
      const msg = snapPairs[i]![1];
      const msgLen = byteLen(msg);
      const rBytes = new NativeUint8Array(32);
      const sBytes = new NativeUint8Array(32);
      for (let j = 0; j < 32; j++) {
        rBytes[j] = sig[j]!;
        sBytes[j] = sig[32 + j]!;
      }
      const s = littleEndian(sBytes);
      const R = strictPoint(rBytes);
      if (s >= L || !R || reflectApply(pointIsSmallOrder, R, [])) return false;
      const hashInput = new NativeUint8Array(64 + msgLen);
      for (let j = 0; j < 32; j++) hashInput[j] = rBytes[j]!;
      for (let j = 0; j < 32; j++) hashInput[32 + j] = keyCopy[j]!;
      for (let j = 0; j < msgLen; j++) hashInput[64 + j] = msg[j]!;
      const k = littleEndian(hashSha512(hashInput)) % L;
      const lhs = reflectApply(pointMultiplyUnsafe, PointBase, [s]) as EdPoint;
      const rhs = reflectApply(pointAdd, R, [reflectApply(pointMultiplyUnsafe, A, [k])]) as EdPoint;
      if (!reflectApply(pointEquals, lhs, [rhs])) return false;
      if (!edVerify(sig, msg, keyCopy, STRICT_VERIFY_OPTS)) return false;
    }
    return true;
  } catch { return false; }
  finally {
    for (let i = 0; i < owned.length; i++) zeroize(owned[i]!);
  }
}
export const verifyEd25519Strict = (signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean =>
  verifyEd25519StrictAll(publicKey, [[signature, message]]);
