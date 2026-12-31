/**
 * G19/G21 wiring: the relay pool's injected NIP-01 EventCrypto (packages/relay/src/nip01.ts), backed by this package.
 * packages/relay implements no cryptography and does not import this package; RelayEventCrypto matches its interface
 * structurally, and the composition root passes one to createRelayPool / createAdEvent / createOrderBook.
 *
 * - verifyEvent is synchronous because the pool dedupes, filters, verifies and delivers a frame without yielding;
 *   it returns false, never throws, for anything that is not a canonical, correctly signed, non-NIP-04 event.
 * - signEvent signs with one G01 messaging key through the provider (never a vault or wallet key). The adapter holds
 *   its own copy of that key; dispose() wipes it. A signature that completes after dispose() is refused, so a stale
 *   completion cannot be published under a key the owner already released.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { fail, nostrCryptoErrorCode } from './bytes.ts';
import { DEFAULT_EVENT_LIMITS, signEvent as signNostrEvent, verifyEventSync, type EventLimits, type EventTemplate, type NostrEvent } from './event.ts';
import type { NostrMessagingProvider } from './provider.ts';

const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectPrototype = Object.prototype;
const arrayIsArray = Array.isArray;
const arrayPrototype = Array.prototype;
const NativeArray = Array;
const numberIsSafeInteger = Number.isSafeInteger;
const numberToString = Number.prototype.toString;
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
const secpUtils = secp256k1.utils;
const secpIsValidSecretKey = secpUtils.isValidSecretKey;

const LIMIT_KEYS: Record<string, true> = objectCreate(null) as Record<string, true>;
LIMIT_KEYS.maxContentBytes = true;
LIMIT_KEYS.maxTags = true;
LIMIT_KEYS.maxTagItems = true;
LIMIT_KEYS.maxTagItemBytes = true;
LIMIT_KEYS.maxJsonBytes = true;
LIMIT_KEYS.allowedKinds = true;

function dataDescriptor(value: unknown, writable: boolean, enumerable: boolean, configurable: boolean): PropertyDescriptor {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = writable;
  desc.enumerable = enumerable;
  desc.configurable = configurable;
  return desc;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && numberIsSafeInteger(value) && value >= 0 && !objectIs(value, -0);
}

function isStrictLowerHex64(input: unknown): input is string {
  if (typeof input !== 'string' || input.length !== 64) return false;
  for (let i = 0; i < 64; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]);
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
  }
  return true;
}

function copyStrictBytes(input: unknown, expectedLength: number): Uint8Array<ArrayBuffer> {
  if (!arrayBufferIsView(input)) return fail();
  try {
    if (reflectApply(typedArrayTagGet, input, []) !== 'Uint8Array') return fail();
    const typed = input as Uint8Array;
    const buffer = reflectApply(typedArrayBufferGet, typed, []);
    // ArrayBuffer.prototype.byteLength throws on SharedArrayBuffer.
    reflectApply(arrayBufferByteLengthGet, buffer, []);
    if (arrayBufferDetachedGet && reflectApply(arrayBufferDetachedGet, buffer, []) === true) return fail();
    reflectApply(typedArrayAt, typed, [0]);
    const byteOffset = reflectApply(typedArrayByteOffsetGet, typed, []);
    const byteLength = reflectApply(typedArrayByteLengthGet, typed, []);
    if (byteLength !== expectedLength) return fail();
    const view = new NativeUint8Array(buffer as ArrayBuffer, byteOffset, expectedLength);
    const copy = new NativeUint8Array(expectedLength);
    reflectApply(typedArraySet, copy, [view, 0]);
    return copy;
  } catch {
    return fail();
  }
}

function copyOwned32(source: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  const copy = new NativeUint8Array(32);
  reflectApply(typedArraySet, copy, [source, 0]);
  return copy;
}

function safeZero(bytes: Uint8Array | undefined): void {
  if (!bytes) return;
  try { reflectApply(typedArrayFill, bytes, [0]); } catch { /* detached buffer */ }
}

function readLimitInt(obj: object, key: string): number {
  const desc = objectGetOwnPropertyDescriptor(obj, key);
  if (!desc || !objectHasOwn(desc, 'value') || desc.enumerable !== true || !isNonNegativeSafeInteger(desc.value)) {
    return fail();
  }
  return desc.value;
}

function snapshotEventLimits(input: unknown): Readonly<EventLimits> {
  try {
    if (typeof input !== 'object' || input === null || arrayIsArray(input)) return fail();
    const proto: unknown = objectGetPrototypeOf(input);
    if (proto !== objectPrototype && proto !== null) return fail();
    const own = reflectOwnKeys(input);
    for (let i = 0; i < own.length; i++) {
      const k = own[i];
      if (typeof k !== 'string' || !objectHasOwn(LIMIT_KEYS, k)) return fail();
    }
    const maxContentBytes = readLimitInt(input, 'maxContentBytes');
    const maxTags = readLimitInt(input, 'maxTags');
    const maxTagItems = readLimitInt(input, 'maxTagItems');
    const maxTagItemBytes = readLimitInt(input, 'maxTagItemBytes');
    const maxJsonBytes = readLimitInt(input, 'maxJsonBytes');

    const kindsDesc = objectGetOwnPropertyDescriptor(input, 'allowedKinds');
    let allowedKinds: readonly number[] | undefined;
    if (kindsDesc !== undefined) {
      if (!objectHasOwn(kindsDesc, 'value') || kindsDesc.enumerable !== true) return fail();
      if (kindsDesc.value !== undefined) {
        const rawKinds = kindsDesc.value;
        if (typeof rawKinds !== 'object' || rawKinds === null || !arrayIsArray(rawKinds) || objectGetPrototypeOf(rawKinds) !== arrayPrototype) {
          return fail();
        }
        const lenDesc = objectGetOwnPropertyDescriptor(rawKinds, 'length');
        const len: unknown = lenDesc && objectHasOwn(lenDesc, 'value') ? lenDesc.value : undefined;
        if (!isNonNegativeSafeInteger(len) || len > 65_536 || reflectOwnKeys(rawKinds).length !== len + 1) return fail();
        const copied = new NativeArray<number>(len);
        for (let i = 0; i < len; i++) {
          const itemDesc = objectGetOwnPropertyDescriptor(rawKinds, reflectApply(numberToString, i, [10]));
          if (!itemDesc || !objectHasOwn(itemDesc, 'value') || itemDesc.enumerable !== true) return fail();
          if (!isNonNegativeSafeInteger(itemDesc.value) || itemDesc.value > 65_535) return fail();
          objectDefineProperty(copied, i, dataDescriptor(itemDesc.value, true, true, true));
        }
        allowedKinds = objectFreeze(copied);
      }
    }

    // Frozen null-prototype object satisfies exactOptionalPropertyTypes and blocks Object.prototype.allowedKinds pollution.
    const out = objectCreate(null) as {
      maxContentBytes: number;
      maxTags: number;
      maxTagItems: number;
      maxTagItemBytes: number;
      maxJsonBytes: number;
      allowedKinds?: readonly number[];
    };
    out.maxContentBytes = maxContentBytes;
    out.maxTags = maxTags;
    out.maxTagItems = maxTagItems;
    out.maxTagItemBytes = maxTagItemBytes;
    out.maxJsonBytes = maxJsonBytes;
    if (allowedKinds !== undefined) out.allowedKinds = allowedKinds;
    return objectFreeze(out);
  } catch {
    return fail();
  }
}

function snapshotProvider(provider: unknown, isDisposed: () => boolean): NostrMessagingProvider {
  let publicKeyFn: unknown;
  let signSchnorrFn: unknown;
  let verifySchnorrFn: unknown;
  try {
    if (typeof provider !== 'object' || provider === null || arrayIsArray(provider)) return fail('UNSUPPORTED_PROVIDER');
    publicKeyFn = (provider as NostrMessagingProvider).publicKey;
    signSchnorrFn = (provider as NostrMessagingProvider).signSchnorr;
    verifySchnorrFn = (provider as NostrMessagingProvider).verifySchnorr;
  } catch {
    return fail('UNSUPPORTED_PROVIDER');
  }
  if (typeof publicKeyFn !== 'function' || typeof signSchnorrFn !== 'function' || typeof verifySchnorrFn !== 'function') {
    return fail('UNSUPPORTED_PROVIDER');
  }
  const boundPublicKey = publicKeyFn as NostrMessagingProvider['publicKey'];
  const boundSignSchnorr = signSchnorrFn as NostrMessagingProvider['signSchnorr'];
  const boundVerifySchnorr = verifySchnorrFn as NostrMessagingProvider['verifySchnorr'];
  const target = provider as NostrMessagingProvider;
  return objectFreeze({
    id: 'local-noble-secp256k1' as NostrMessagingProvider['id'],
    async generate() { return fail('UNSUPPORTED_PROVIDER'); },
    async publicKey(secretKey: Uint8Array): Promise<string> {
      if (isDisposed()) return fail('UNAUTHORIZED');
      const copy = copyStrictBytes(secretKey, 32);
      try {
        const pub = await reflectApply(boundPublicKey, target, [copy]);
        if (isDisposed()) return fail('UNAUTHORIZED');
        return pub;
      } finally { safeZero(copy); }
    },
    async signSchnorr(message: Uint8Array, secretKey: Uint8Array): Promise<Uint8Array> {
      if (isDisposed()) return fail('UNAUTHORIZED');
      const msgCopy = copyStrictBytes(message, 32);
      const copy = copyStrictBytes(secretKey, 32);
      let rawSig: unknown;
      try { rawSig = await reflectApply(boundSignSchnorr, target, [msgCopy, copy]); }
      finally { safeZero(copy); safeZero(msgCopy); }
      if (isDisposed()) return fail('UNAUTHORIZED');
      return copyStrictBytes(rawSig, 64);
    },
    async verifySchnorr(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): Promise<boolean> {
      if (isDisposed()) return fail('UNAUTHORIZED');
      try {
        return (await reflectApply(boundVerifySchnorr, target, [signature, message, publicKey])) === true;
      } catch {
        return false;
      }
    },
    async conversationKey() { return fail('UNSUPPORTED_PROVIDER'); },
  });
}

export interface RelayEventCrypto {
  /** x-only public key (lowercase hex) of the signing key; every signed event carries it as pubkey. */
  readonly pubkey: string;
  verifyEvent(event: unknown): boolean;
  signEvent(unsigned: EventTemplate): Promise<NostrEvent>;
  /** Wipes the held key copy (best effort, see wipe()). Idempotent. Later and in-flight signEvent calls fail UNAUTHORIZED. */
  dispose(): void;
}

export async function createRelayEventCrypto(provider: NostrMessagingProvider, secretKey: Uint8Array, limits: EventLimits = DEFAULT_EVENT_LIMITS): Promise<RelayEventCrypto> {
  let disposed = false;
  const boundProvider = snapshotProvider(provider, () => disposed);
  const frozenLimits = snapshotEventLimits(limits);
  const key = copyStrictBytes(secretKey, 32);
  if (reflectApply(secpIsValidSecretKey, secpUtils, [key]) !== true) {
    safeZero(key);
    return fail();
  }
  let pubkey: string;
  try {
    pubkey = await boundProvider.publicKey(key);
  } catch (error) {
    safeZero(key);
    return fail(nostrCryptoErrorCode(error) ?? 'INVALID_INPUT');
  }
  if (!isStrictLowerHex64(pubkey)) {
    safeZero(key);
    return fail('INTEGRITY_FAILURE');
  }
  return objectFreeze({
    pubkey,
    verifyEvent(event: unknown): boolean {
      try { verifyEventSync(event, frozenLimits); return true; } catch { return false; }
    },
    async signEvent(unsigned: EventTemplate): Promise<NostrEvent> {
      if (disposed) return fail('UNAUTHORIZED');
      // Per-call copy: dispose() during an in-flight signature cannot zero the bytes the provider is using.
      const working = copyOwned32(key);
      try {
        const event = await signNostrEvent(unsigned, working, boundProvider, frozenLimits);
        if (disposed) return fail('UNAUTHORIZED');
        const pubDesc = objectGetOwnPropertyDescriptor(event, 'pubkey');
        if (!pubDesc || !objectHasOwn(pubDesc, 'value') || pubDesc.value !== pubkey) return fail('INTEGRITY_FAILURE');
        return event;
      } catch (error) {
        if (disposed) return fail('UNAUTHORIZED');
        return fail(nostrCryptoErrorCode(error) ?? 'INVALID_INPUT');
      } finally {
        safeZero(working);
      }
    },
    dispose(): void { disposed = true; safeZero(key); },
  });
}
