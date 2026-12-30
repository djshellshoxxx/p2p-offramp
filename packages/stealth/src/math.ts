/** Private math for two named local profiles. Product entrypoints accept no scalar or hash override. */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { stop, type StealthError } from './shared.ts';
import { FIELD_PRIME, SCALAR_ORDER, type LocalProfileId } from './profiles.ts';

const NativeBigInt = BigInt;
const NativeUint8Array = Uint8Array;
const NativeArrayBuffer = ArrayBuffer;
const NativeDataView = DataView;
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const reflectApply = Reflect.apply;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringSlice = String.prototype.slice;

const typedArrayProto = objectGetPrototypeOf(NativeUint8Array.prototype);
const typedArrayTagGet = objectGetOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)!.get!;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'byteLength')!.get!;
const typedArrayByteOffsetGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'byteOffset')!.get!;
const typedArrayBufferGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'buffer')!.get!;
const typedArrayFill = typedArrayProto.fill as (value: number, start?: number, end?: number) => Uint8Array;
const arrayBufferByteLengthGet = objectGetOwnPropertyDescriptor(NativeArrayBuffer.prototype, 'byteLength')!.get!;
const arrayBufferDetachedGet = objectGetOwnPropertyDescriptor(NativeArrayBuffer.prototype, 'detached')?.get;
const dataViewGetUint8 = NativeDataView.prototype.getUint8;
const dataViewSetUint8 = NativeDataView.prototype.setUint8;

const HEX_DIGITS = '0123456789abcdef';

function wipeBytes(bytes: Uint8Array | undefined): void {
  if (!bytes) return;
  try {
    reflectApply(typedArrayFill, bytes, [0]);
  } catch { /* Best-effort wipe. */ }
}

function strictProfileOf(input: unknown): LocalProfileId {
  if (input === 'local-erc5564-reference-xy64-v1' || input === 'local-scopelift-ecdh33-comparison-v1') return input;
  return stop('UNSUPPORTED_PROFILE');
}

function hexNibble(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

function strictBareHex(input: unknown, minimumBytes: number, maximumBytes = minimumBytes): string {
  if (typeof input !== 'string') return stop();
  const len = input.length;
  if (len < minimumBytes * 2 || len > maximumBytes * 2 || len % 2 !== 0) return stop();
  for (let i = 0; i < len; i++) {
    if (hexNibble(reflectApply(stringCharCodeAt, input, [i]) as number) < 0) return stop();
  }
  return input;
}

function strictHexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const len = hex.length / 2;
  const out = new NativeUint8Array(len);
  const view = new NativeDataView(reflectApply(typedArrayBufferGet, out, []) as ArrayBuffer);
  for (let i = 0; i < len; i++) {
    const hi = hexNibble(reflectApply(stringCharCodeAt, hex, [i * 2]) as number);
    const lo = hexNibble(reflectApply(stringCharCodeAt, hex, [i * 2 + 1]) as number);
    reflectApply(dataViewSetUint8, view, [i, (hi << 4) | lo]);
  }
  return out;
}

function strictBytesToHex(bytes: Uint8Array, offset = 0, length?: number): string {
  const buffer = reflectApply(typedArrayBufferGet, bytes, []) as ArrayBuffer;
  const baseOffset = reflectApply(typedArrayByteOffsetGet, bytes, []) as number;
  const totalLength = reflectApply(typedArrayByteLengthGet, bytes, []) as number;
  const len = length === undefined ? totalLength - offset : length;
  const view = new NativeDataView(buffer, baseOffset + offset, len);
  let out = '';
  for (let i = 0; i < len; i++) {
    const byte = reflectApply(dataViewGetUint8, view, [i]) as number;
    const hi = byte >>> 4;
    const lo = byte & 0xf;
    out += (reflectApply(stringSlice, HEX_DIGITS, [hi, hi + 1]) as string) +
      (reflectApply(stringSlice, HEX_DIGITS, [lo, lo + 1]) as string);
  }
  return out;
}

function strictSliceCopy(bytes: Uint8Array, offset: number, length: number): Uint8Array<ArrayBuffer> {
  const buffer = reflectApply(typedArrayBufferGet, bytes, []) as ArrayBuffer;
  const baseOffset = reflectApply(typedArrayByteOffsetGet, bytes, []) as number;
  const srcView = new NativeDataView(buffer, baseOffset + offset, length);
  const out = new NativeUint8Array(length);
  const outView = new NativeDataView(reflectApply(typedArrayBufferGet, out, []) as ArrayBuffer);
  for (let i = 0; i < length; i++) {
    reflectApply(dataViewSetUint8, outView, [i, reflectApply(dataViewGetUint8, srcView, [i]) as number]);
  }
  return out;
}

function strictCopyBytes(input: unknown, expectedLength: number, errorCode: StealthError): Uint8Array<ArrayBuffer> {
  if (typeof input !== 'object' || input === null) return stop(errorCode);
  try {
    if (reflectApply(typedArrayTagGet, input, []) !== 'Uint8Array') return stop(errorCode);
    if (objectGetPrototypeOf(input) !== NativeUint8Array.prototype) return stop(errorCode);
    const buffer = reflectApply(typedArrayBufferGet, input, []);
    if (typeof buffer !== 'object' || buffer === null || objectGetPrototypeOf(buffer) !== NativeArrayBuffer.prototype) return stop(errorCode);
    // ArrayBuffer.prototype.byteLength enforces [[ArrayBufferData]] unconditionally across ES6+ engines,
    // rejecting prototype-spoofed SharedArrayBuffer even where ArrayBuffer.prototype.detached is absent.
    reflectApply(arrayBufferByteLengthGet, buffer, []);
    if (arrayBufferDetachedGet && reflectApply(arrayBufferDetachedGet, buffer, []) === true) return stop(errorCode);
    const byteLength = reflectApply(typedArrayByteLengthGet, input, []) as number;
    const byteOffset = reflectApply(typedArrayByteOffsetGet, input, []) as number;
    if (byteLength !== expectedLength) return stop(errorCode);
    const srcView = new NativeDataView(buffer as ArrayBuffer, byteOffset, byteLength);
    const out = new NativeUint8Array(expectedLength);
    const outView = new NativeDataView(reflectApply(typedArrayBufferGet, out, []) as ArrayBuffer);
    for (let i = 0; i < expectedLength; i++) {
      reflectApply(dataViewSetUint8, outView, [i, reflectApply(dataViewGetUint8, srcView, [i]) as number]);
    }
    return out;
  } catch {
    return stop(errorCode);
  }
}

function strictScalarFromCopy(copy: Uint8Array<ArrayBuffer>, errorCode: StealthError): bigint {
  const scalar = NativeBigInt('0x' + strictBytesToHex(copy));
  if (scalar === 0n || scalar >= SCALAR_ORDER) return stop(errorCode);
  return scalar;
}

export function compressedPoint(input: unknown) {
  const hex = strictBareHex(input, 33);
  const p0 = reflectApply(stringCharCodeAt, hex, [0]) as number;
  const p1 = reflectApply(stringCharCodeAt, hex, [1]) as number;
  if (p0 !== 48 || (p1 !== 50 && p1 !== 51) || NativeBigInt('0x' + (reflectApply(stringSlice, hex, [2]) as string)) >= FIELD_PRIME) {
    return stop('INVALID_POINT');
  }
  const bytes = strictHexToBytes(hex);
  try {
    const point = secp256k1.Point.fromBytes(bytes);
    point.assertValidity();
    const roundTrip = point.toBytes(true);
    try {
      if (point.equals(secp256k1.Point.ZERO) || strictBytesToHex(roundTrip) !== hex) return stop('INVALID_POINT');
    } finally {
      wipeBytes(roundTrip);
    }
    return point;
  } catch {
    return stop('INVALID_POINT');
  } finally {
    wipeBytes(bytes);
  }
}

export function scalarOf(input: Uint8Array): bigint {
  const copy = strictCopyBytes(input, 32, 'INVALID_SCALAR');
  try {
    return strictScalarFromCopy(copy, 'INVALID_SCALAR');
  } finally {
    wipeBytes(copy);
  }
}

export function publicOf(scalar: Uint8Array): string {
  const copy = strictCopyBytes(scalar, 32, 'INVALID_SCALAR');
  let pub: Uint8Array | undefined;
  try {
    strictScalarFromCopy(copy, 'INVALID_SCALAR');
    pub = secp256k1.getPublicKey(copy, true);
    return strictBytesToHex(pub);
  } finally {
    wipeBytes(copy);
    wipeBytes(pub);
  }
}

export interface DerivedPublic { readonly address: string; readonly viewTagHex: string; readonly preimage: Uint8Array<ArrayBuffer>; readonly digest: Uint8Array<ArrayBuffer>; }

/** Internal exceptional-policy helper, exercised by explicitly public deterministic fixtures. */
export function publicFromDigest(spendingPublicKeyHex: string, digest: Uint8Array): { address: string; viewTagHex: string } {
  const spend = compressedPoint(spendingPublicKeyHex);
  const digestCopy = strictCopyBytes(digest, 32, 'HASH_SCALAR_EXCEPTION');
  let uncompressed: Uint8Array | undefined;
  let xy: Uint8Array<ArrayBuffer> | undefined;
  let addressHash: Uint8Array | undefined;
  try {
    const scalar = strictScalarFromCopy(digestCopy, 'HASH_SCALAR_EXCEPTION');
    const point = spend.add(secp256k1.Point.BASE.multiply(scalar));
    if (point.equals(secp256k1.Point.ZERO)) return stop('POINT_INFINITY');
    uncompressed = point.toBytes(false);
    xy = strictSliceCopy(uncompressed, 1, 64);
    addressHash = keccak_256(xy);
    return {
      address: '0x' + strictBytesToHex(addressHash, 12, 20),
      viewTagHex: strictBytesToHex(digestCopy, 0, 1),
    };
  } finally {
    wipeBytes(digestCopy);
    wipeBytes(uncompressed);
    wipeBytes(xy);
    wipeBytes(addressHash);
  }
}

const noopBuffer = (): void => {};

export function deriveSharedDigest(
  profile: LocalProfileId,
  privateViewOrEphemeral: Uint8Array,
  counterpartPublicKeyHex: string,
  ownBuffer?: (bytes: Uint8Array<ArrayBuffer>) => void,
): Pick<DerivedPublic, 'preimage' | 'digest'> {
  const validProfile = strictProfileOf(profile);
  const onBuffer = ownBuffer === undefined ? noopBuffer : ownBuffer;
  if (typeof onBuffer !== 'function') return stop('INVALID_INPUT');
  const counterpart = compressedPoint(counterpartPublicKeyHex);
  const scalarCopy = strictCopyBytes(privateViewOrEphemeral, 32, 'INVALID_SCALAR');
  let scalar: bigint;
  try {
    scalar = strictScalarFromCopy(scalarCopy, 'INVALID_SCALAR');
  } finally {
    wipeBytes(scalarCopy);
  }
  const shared = counterpart.multiply(scalar);
  if (shared.equals(secp256k1.Point.ZERO)) return stop('POINT_INFINITY');
  const encoded = shared.toBytes(validProfile === 'local-scopelift-ecdh33-comparison-v1');
  let preimage: Uint8Array<ArrayBuffer>;
  try {
    preimage = validProfile === 'local-erc5564-reference-xy64-v1'
      ? strictSliceCopy(encoded, 1, 64)
      : strictSliceCopy(encoded, 0, 33);
  } finally {
    wipeBytes(encoded);
  }
  let digest: Uint8Array<ArrayBuffer> | undefined;
  try {
    reflectApply(onBuffer, undefined, [preimage]);
    const rawDigest = keccak_256(preimage);
    try {
      digest = strictCopyBytes(rawDigest, 32, 'HASH_SCALAR_EXCEPTION');
    } finally {
      wipeBytes(rawDigest);
    }
    reflectApply(onBuffer, undefined, [digest]);
    strictScalarFromCopy(digest, 'HASH_SCALAR_EXCEPTION');
    return { preimage, digest };
  } catch (error) {
    wipeBytes(preimage);
    wipeBytes(digest);
    throw error;
  }
}

export function derivePublic(
  profile: LocalProfileId,
  privateViewOrEphemeral: Uint8Array,
  counterpartPublicKeyHex: string,
  spendingPublicKeyHex: string,
  ownBuffer?: (bytes: Uint8Array<ArrayBuffer>) => void,
): DerivedPublic {
  const derived = deriveSharedDigest(profile, privateViewOrEphemeral, counterpartPublicKeyHex, ownBuffer);
  try {
    const pub = publicFromDigest(spendingPublicKeyHex, derived.digest);
    return {
      address: pub.address,
      viewTagHex: pub.viewTagHex,
      preimage: derived.preimage,
      digest: derived.digest,
    };
  } catch (error) {
    wipeBytes(derived.preimage);
    wipeBytes(derived.digest);
    throw error;
  }
}

export interface RecipientPoints { readonly spendingPublicKeyHex: string; readonly viewingPublicKeyHex: string; readonly uri: string; }

export function parseRecipientUri(input: unknown): RecipientPoints {
  if (typeof input !== 'string') return stop();
  const prefix = reflectApply(stringSlice, input, [0, 9]) as string;
  if (input.length === 75 && prefix === 'st:eth:0x') return stop('SINGLE_KEY_UNSUPPORTED');
  if (input.length !== 141 || prefix !== 'st:eth:0x') return stop();
  const keys = strictBareHex(reflectApply(stringSlice, input, [9]), 66);
  const spendingPublicKeyHex = reflectApply(stringSlice, keys, [0, 66]) as string;
  const viewingPublicKeyHex = reflectApply(stringSlice, keys, [66]) as string;
  compressedPoint(spendingPublicKeyHex);
  compressedPoint(viewingPublicKeyHex);
  if (spendingPublicKeyHex === viewingPublicKeyHex) return stop('KEY_PURPOSE_CONFLICT');
  return objectFreeze({ spendingPublicKeyHex, viewingPublicKeyHex, uri: input });
}
