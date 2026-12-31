/**
 * G20 messaging-key provider: the G01 MessagingIdentityProvider interface plus the BIP340 sign/verify and NIP-44 ECDH
 * operations Nostr messaging needs. Secret keys are only ever the G01 messaging identity (or a fresh gift-wrap key),
 * never a G02 vault key or an external wallet spending key. A provider without ECDH is unsupported; nothing falls back
 * to a wallet transaction signature.
 */
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js';
import { createLocalNobleIdentityProvider, type MessagingIdentityProvider } from '../../identity/index.ts';
import { fail, nostrCryptoErrorCode } from './bytes.ts';
import { getConversationKey } from './nip44.ts';

const reflectApply = Reflect.apply;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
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
const stringCharCodeAt = String.prototype.charCodeAt;
const schnorrSign = schnorr.sign;
const schnorrVerify = schnorr.verify;
const secpUtils = secp256k1.utils;
const secpIsValidSecretKey = secpUtils.isValidSecretKey;
const nativeCrypto = typeof globalThis.crypto === 'object' && globalThis.crypto !== null ? globalThis.crypto : undefined;
const cryptoGetRandomValues = nativeCrypto && typeof nativeCrypto.getRandomValues === 'function'
  ? nativeCrypto.getRandomValues
  : undefined;
const EMPTY_BYTES = new NativeUint8Array(0);

function copyStrictBytes(input: unknown, expectedLength: number): Uint8Array<ArrayBuffer> | null {
  if (!arrayBufferIsView(input)) return null;
  try {
    if (reflectApply(typedArrayTagGet, input, []) !== 'Uint8Array') return null;
    const typed = input as Uint8Array;
    const buffer = reflectApply(typedArrayBufferGet, typed, []);
    // ArrayBuffer.prototype.byteLength throws on SharedArrayBuffer.
    reflectApply(arrayBufferByteLengthGet, buffer, []);
    if (arrayBufferDetachedGet && reflectApply(arrayBufferDetachedGet, buffer, []) === true) return null;
    reflectApply(typedArrayAt, typed, [0]);
    const byteOffset = reflectApply(typedArrayByteOffsetGet, typed, []);
    const byteLength = reflectApply(typedArrayByteLengthGet, typed, []);
    if (byteLength !== expectedLength) return null;
    const view = new NativeUint8Array(buffer as ArrayBuffer, byteOffset, expectedLength);
    const copy = new NativeUint8Array(expectedLength);
    reflectApply(typedArraySet, copy, [view, 0]);
    return copy;
  } catch {
    return null;
  }
}

function safeZero(bytes: Uint8Array | undefined): void {
  if (!bytes) return;
  try { reflectApply(typedArrayFill, bytes, [0]); } catch { /* detached buffer */ }
}

function isStrictLowerHex64(input: unknown): input is string {
  if (typeof input !== 'string' || input.length !== 64) return false;
  for (let i = 0; i < 64; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]);
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
  }
  return true;
}

function randomBytes32(): Uint8Array<ArrayBuffer> {
  if (!nativeCrypto || !cryptoGetRandomValues) return fail('UNSUPPORTED_PROVIDER');
  const buf = new NativeUint8Array(32);
  try {
    const filled = reflectApply(cryptoGetRandomValues, nativeCrypto, [buf]);
    if (filled !== buf) {
      safeZero(buf);
      return fail('UNSUPPORTED_PROVIDER');
    }
    return buf;
  } catch {
    safeZero(buf);
    return fail('UNSUPPORTED_PROVIDER');
  }
}

export interface NostrMessagingProvider extends MessagingIdentityProvider {
  /** BIP340 signature over a 32-byte message (a NIP-01 event id). Fresh auxiliary randomness per call. */
  signSchnorr(message: Uint8Array, secretKey: Uint8Array): Promise<Uint8Array>;
  /** BIP340 verification. Returns false, never throws, for any malformed input. */
  verifySchnorr(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): Promise<boolean>;
  /** NIP-44 v2 conversation key between this secret and an x-only peer key. The caller wipes the result. */
  conversationKey(secretKey: Uint8Array, peerPublicKey: string): Promise<Uint8Array>;
}

/** Local test provider over pinned @noble/curves 2.4.0 (G06 review pending). Not a release-enabled signer. */
export function createLocalNobleNostrProvider(): NostrMessagingProvider {
  const identity = createLocalNobleIdentityProvider();
  const identityId = identity.id;
  const identityGenerate = identity.generate;
  const identityPublicKey = identity.publicKey;

  return objectFreeze({
    id: identityId,
    async generate() {
      return await reflectApply(identityGenerate, identity, []);
    },
    async publicKey(secretKey: Uint8Array): Promise<string> {
      const keyCopy = copyStrictBytes(secretKey, 32);
      if (!keyCopy) return await reflectApply(identityPublicKey, identity, [EMPTY_BYTES]);
      try {
        return await reflectApply(identityPublicKey, identity, [keyCopy]);
      } finally {
        safeZero(keyCopy);
      }
    },
    async signSchnorr(message: Uint8Array, secretKey: Uint8Array): Promise<Uint8Array> {
      const msgCopy = copyStrictBytes(message, 32);
      const keyCopy = copyStrictBytes(secretKey, 32);
      if (!msgCopy || !keyCopy) {
        safeZero(msgCopy ?? undefined);
        safeZero(keyCopy ?? undefined);
        return fail();
      }
      let aux: Uint8Array<ArrayBuffer> | undefined;
      try {
        if (reflectApply(secpIsValidSecretKey, secpUtils, [keyCopy]) !== true) return fail();
        aux = randomBytes32();
        const sig = reflectApply(schnorrSign, schnorr, [msgCopy, keyCopy, aux]);
        const sigCopy = copyStrictBytes(sig, 64);
        if (!sigCopy) return fail();
        return sigCopy;
      } catch (error) {
        return fail(nostrCryptoErrorCode(error) ?? 'INVALID_INPUT');
      } finally {
        safeZero(msgCopy);
        safeZero(keyCopy);
        safeZero(aux);
      }
    },
    async verifySchnorr(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): Promise<boolean> {
      const sigCopy = copyStrictBytes(signature, 64);
      const msgCopy = copyStrictBytes(message, 32);
      const pubCopy = copyStrictBytes(publicKey, 32);
      if (!sigCopy || !msgCopy || !pubCopy) return false;
      try {
        return reflectApply(schnorrVerify, schnorr, [sigCopy, msgCopy, pubCopy]) === true;
      } catch {
        return false;
      }
    },
    async conversationKey(secretKey: Uint8Array, peerPublicKey: string): Promise<Uint8Array> {
      const keyCopy = copyStrictBytes(secretKey, 32);
      if (!keyCopy || !isStrictLowerHex64(peerPublicKey)) {
        safeZero(keyCopy ?? undefined);
        return fail();
      }
      let derived: Uint8Array | undefined;
      try {
        derived = getConversationKey(keyCopy, peerPublicKey);
        const derivedCopy = copyStrictBytes(derived, 32);
        if (!derivedCopy) return fail();
        return derivedCopy;
      } catch (error) {
        return fail(nostrCryptoErrorCode(error) ?? 'INVALID_INPUT');
      } finally {
        safeZero(derived);
        safeZero(keyCopy);
      }
    },
  });
}
