/** Local G01 key generation only. G06 review remains test-enabled; no generic signer/network API. */
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js';
import { IDENTITY_PROVIDER_ID, IdentityError } from '../../schemas/index.ts';

export interface MessagingIdentityProvider {
  readonly id: typeof IDENTITY_PROVIDER_ID;
  generate(): Promise<{ readonly secretKey: Uint8Array; readonly publicKey: string }>;
  publicKey(secretKey: Uint8Array): Promise<string>;
}

const reflectApply = Reflect.apply;
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const NativeUint8Array = Uint8Array;
const uint8ArrayPrototype = NativeUint8Array.prototype;
const uint8ArrayFill = uint8ArrayPrototype.fill;
const arrayBufferPrototype = ArrayBuffer.prototype;
const arrayBufferByteLength = objectGetOwnPropertyDescriptor(arrayBufferPrototype, 'byteLength')!.get as (this: ArrayBuffer) => number;
const typedArrayPrototype = objectGetPrototypeOf(uint8ArrayPrototype) as object;
const typedArrayByteLength = objectGetOwnPropertyDescriptor(typedArrayPrototype, 'byteLength')!.get as (this: Uint8Array) => number;
const typedArrayBuffer = objectGetOwnPropertyDescriptor(typedArrayPrototype, 'buffer')!.get as (this: Uint8Array) => ArrayBufferLike;
const typedArrayTag = objectGetOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!.get as (this: unknown) => string | undefined;

const schnorrKeygen = schnorr.keygen;
const schnorrGetPublicKey = schnorr.getPublicKey;
const isValidSecretKey = secp256k1.utils.isValidSecretKey;

const HEX: readonly string[] = objectFreeze([
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'a', 'b', 'c', 'd', 'e', 'f',
]);

function safeZero(bytes: unknown): void {
  try {
    if (typeof bytes === 'object' && bytes !== null && reflectApply(typedArrayTag, bytes, []) === 'Uint8Array') {
      reflectApply(uint8ArrayFill, bytes as Uint8Array, [0]);
    }
  } catch { /* detached or hostile buffer */ }
}

function copyStrictBytes32(input: unknown): Uint8Array | null {
  try {
    if (typeof input !== 'object' || input === null) return null;
    if (objectGetPrototypeOf(input) !== uint8ArrayPrototype) return null;
    if (reflectApply(typedArrayTag, input, []) !== 'Uint8Array') return null;
    if (reflectApply(typedArrayByteLength, input, []) !== 32) return null;
    const buffer: unknown = reflectApply(typedArrayBuffer, input, []);
    if (typeof buffer !== 'object' || buffer === null || objectGetPrototypeOf(buffer) !== arrayBufferPrototype) return null;
    // Per ES spec, ArrayBuffer.prototype.byteLength checks IsSharedArrayBuffer(O) and throws TypeError on SharedArrayBuffer regardless of [[Prototype]].
    const backingByteLength = reflectApply(arrayBufferByteLength, buffer as ArrayBuffer, []);
    if (typeof backingByteLength !== 'number' || backingByteLength < 32) return null;
    const copy = new NativeUint8Array(32);
    for (let i = 0; i < 32; i++) copy[i] = (input as Uint8Array)[i]!;
    return copy;
  } catch {
    return null;
  }
}

function hex32(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < 32; i++) {
    const b = bytes[i]!;
    out += HEX[b >>> 4]! + HEX[b & 0x0f]!;
  }
  return out;
}

export function createLocalNobleIdentityProvider(): MessagingIdentityProvider {
  return objectFreeze({
    id: IDENTITY_PROVIDER_ID,
    async generate() {
      let secretKey: Uint8Array | null = null;
      let rawSecret: unknown;
      try {
        const pair = reflectApply(schnorrKeygen, undefined, []);
        if (typeof pair !== 'object' || pair === null) throw new IdentityError('UNSUPPORTED_PROVIDER');
        rawSecret = pair.secretKey;
        const rawPublic: unknown = pair.publicKey;
        secretKey = copyStrictBytes32(rawSecret);
        safeZero(rawSecret);
        rawSecret = undefined;
        if (!secretKey || reflectApply(isValidSecretKey, undefined, [secretKey]) !== true) {
          throw new IdentityError('UNSUPPORTED_PROVIDER');
        }
        const pubBytes = copyStrictBytes32(rawPublic);
        if (!pubBytes) throw new IdentityError('UNSUPPORTED_PROVIDER');
        const publicKey = hex32(pubBytes);
        const result = objectFreeze({ secretKey, publicKey });
        secretKey = null;
        return result;
      } catch {
        safeZero(rawSecret);
        safeZero(secretKey);
        throw new IdentityError('UNSUPPORTED_PROVIDER');
      }
    },
    async publicKey(secretKey: Uint8Array): Promise<string> {
      const copy = copyStrictBytes32(secretKey);
      if (!copy) throw new IdentityError();
      try {
        if (reflectApply(isValidSecretKey, undefined, [copy]) !== true) throw new IdentityError();
        const pubBytes = copyStrictBytes32(reflectApply(schnorrGetPublicKey, undefined, [copy]));
        if (!pubBytes) throw new IdentityError();
        return hex32(pubBytes);
      } catch {
        throw new IdentityError();
      } finally {
        safeZero(copy);
      }
    },
  });
}
