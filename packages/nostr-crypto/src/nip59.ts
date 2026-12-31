/**
 * NIP-59 gift wrap: rumor (unsigned) -> seal (kind 13, NIP-44 to the recipient, signed by the author, empty tags)
 * -> gift wrap (kind 1059, NIP-44 under a fresh one-time key, single `p` tag). Seal and wrap timestamps are drawn
 * uniformly from [now - 2 days, now] so they do not reveal the send time. Unwrapping verifies each layer before it
 * decrypts the next, and requires seal.pubkey == rumor.pubkey.
 */
import { fail, isLowerHex, nostrCryptoErrorCode, wipe } from './bytes.ts';
import { DEFAULT_EVENT_LIMITS, MAX_TIMESTAMP, parseEventJson, parseUnsignedEvent, signEvent, verifyEvent, type EventLimits, type NostrEvent, type UnsignedEvent } from './event.ts';
import { decrypt, encrypt, NIP44_MAX_PAYLOAD_CHARS, NIP44_MAX_PLAINTEXT_BYTES } from './nip44.ts';
import type { NostrMessagingProvider } from './provider.ts';

const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectPrototype = Object.prototype;
const arrayIsArray = Array.isArray;
const numberIsSafeInteger = Number.isSafeInteger;
const numberToString = Number.prototype.toString;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringSlice = String.prototype.slice;
const mathFloor = Math.floor;
const NativeUint32Array = Uint32Array;
const typedArrayFill = (objectGetPrototypeOf(Uint8Array.prototype) as { fill: (value: number) => void }).fill;
const nativeCrypto = globalThis.crypto;
const cryptoGetRandomValues = nativeCrypto?.getRandomValues;

export const KIND_SEAL = 13;
export const KIND_GIFT_WRAP = 1059;
export const TIMESTAMP_WINDOW_SECONDS = 2 * 24 * 60 * 60;
/** Accepted clock skew for wrap/seal timestamps in the future. They are randomized into the past when we create them. */
export const MAX_FUTURE_SKEW_SECONDS = 10 * 60;

const OUTER_LIMITS: EventLimits = objectFreeze({
  maxContentBytes: NIP44_MAX_PAYLOAD_CHARS,
  maxTags: 4,
  maxTagItems: 4,
  maxTagItemBytes: 256,
  maxJsonBytes: DEFAULT_EVENT_LIMITS.maxJsonBytes,
  allowedKinds: objectFreeze([KIND_GIFT_WRAP]),
});
const SEAL_LIMITS: EventLimits = objectFreeze({
  maxContentBytes: NIP44_MAX_PAYLOAD_CHARS,
  maxTags: 0,
  maxTagItems: DEFAULT_EVENT_LIMITS.maxTagItems,
  maxTagItemBytes: DEFAULT_EVENT_LIMITS.maxTagItemBytes,
  maxJsonBytes: DEFAULT_EVENT_LIMITS.maxJsonBytes,
  allowedKinds: objectFreeze([KIND_SEAL]),
});

const HEX = '0123456789abcdef';

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && numberIsSafeInteger(value) && value >= 0 && !objectIs(value, -0);
}

function meta<T>(read: () => T): T {
  try { return read(); } catch { return fail(); }
}

function quoteJsonString(input: string): string {
  const len = input.length;
  let out = '"';
  let chunkStart = 0;
  for (let i = 0; i < len; i++) {
    const code = reflectApply(stringCharCodeAt, input, [i]);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= len) return fail();
      const next = reflectApply(stringCharCodeAt, input, [i + 1]);
      if (next < 0xdc00 || next > 0xdfff) return fail();
      i++;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return fail();
    let escaped: string | undefined;
    if (code === 0x22) escaped = '\\"';
    else if (code === 0x5c) escaped = '\\\\';
    else if (code === 0x08) escaped = '\\b';
    else if (code === 0x09) escaped = '\\t';
    else if (code === 0x0a) escaped = '\\n';
    else if (code === 0x0c) escaped = '\\f';
    else if (code === 0x0d) escaped = '\\r';
    else if (code < 0x20) escaped = '\\u00' + HEX[code >>> 4]! + HEX[code & 15]!;
    if (escaped !== undefined) {
      if (i > chunkStart) out += reflectApply(stringSlice, input, [chunkStart, i]);
      out += escaped;
      chunkStart = i + 1;
    }
  }
  if (chunkStart < len) out += reflectApply(stringSlice, input, [chunkStart, len]);
  return out + '"';
}

/** Uniform integer in [0, bound] from the CSPRNG (rejection sampling, no modulo bias). */
function uniform(bound: number): number {
  if (!nativeCrypto || typeof cryptoGetRandomValues !== 'function') return fail('UNSUPPORTED_PROVIDER');
  const range = bound + 1;
  const limit = mathFloor(0x1_0000_0000 / range) * range;
  const word = new NativeUint32Array(1);
  try {
    for (;;) {
      const filled = reflectApply(cryptoGetRandomValues, nativeCrypto, [word]);
      if (filled !== word) return fail('UNSUPPORTED_PROVIDER');
      if (word[0]! < limit) return word[0]! % range;
    }
  } catch (error) {
    return fail(nostrCryptoErrorCode(error) ?? 'UNSUPPORTED_PROVIDER');
  } finally {
    reflectApply(typedArrayFill, word, [0]);
  }
}
export function randomizedTimestamp(now: number): number {
  if (!isNonNegativeSafeInteger(now) || now < TIMESTAMP_WINDOW_SECONDS || now > MAX_TIMESTAMP) return fail();
  return now - uniform(TIMESTAMP_WINDOW_SECONDS);
}
function canonicalJson(event: UnsignedEvent | NostrEvent): string {
  let tagsJson = '[';
  for (let i = 0; i < event.tags.length; i++) {
    if (i > 0) tagsJson += ',';
    const tag = event.tags[i]!;
    tagsJson += '[';
    for (let j = 0; j < tag.length; j++) {
      if (j > 0) tagsJson += ',';
      tagsJson += quoteJsonString(tag[j]!);
    }
    tagsJson += ']';
  }
  tagsJson += ']';
  const sigPart = objectHasOwn(event, 'sig') && typeof (event as NostrEvent).sig === 'string'
    ? ',"sig":' + quoteJsonString((event as NostrEvent).sig)
    : '';
  return '{"id":' + quoteJsonString(event.id) +
    ',"pubkey":' + quoteJsonString(event.pubkey) +
    ',"created_at":' + reflectApply(numberToString, event.created_at, [10]) +
    ',"kind":' + reflectApply(numberToString, event.kind, [10]) +
    ',"tags":' + tagsJson +
    ',"content":' + quoteJsonString(event.content) +
    sigPart + '}';
}

function parseUnwrapOptions(options: unknown): { readonly now: number; readonly rumorLimits: EventLimits; readonly maxRumorJsonBytes: number } {
  if (typeof options !== 'object' || options === null || meta(() => arrayIsArray(options))) return fail();
  const prototype: unknown = meta(() => objectGetPrototypeOf(options));
  if (prototype !== objectPrototype && prototype !== null) return fail();
  const own = meta(() => reflectOwnKeys(options));
  for (let i = 0; i < own.length; i++) {
    const key = own[i];
    if (key !== 'now' && key !== 'rumorLimits') return fail();
  }
  const nowDesc = meta(() => objectGetOwnPropertyDescriptor(options, 'now'));
  if (!nowDesc || !objectHasOwn(nowDesc, 'value') || nowDesc.enumerable !== true) return fail();
  const now: unknown = nowDesc.value;
  if (!isNonNegativeSafeInteger(now)) return fail();
  let rumorLimits: EventLimits = DEFAULT_EVENT_LIMITS;
  let maxRumorJsonBytes = NIP44_MAX_PLAINTEXT_BYTES;
  const limitsDesc = meta(() => objectGetOwnPropertyDescriptor(options, 'rumorLimits'));
  if (limitsDesc !== undefined) {
    if (!objectHasOwn(limitsDesc, 'value') || limitsDesc.enumerable !== true) return fail();
    if (limitsDesc.value !== undefined) {
      const candidate = limitsDesc.value;
      if (candidate !== DEFAULT_EVENT_LIMITS) {
        if (typeof candidate !== 'object' || candidate === null || meta(() => arrayIsArray(candidate))) return fail();
        const limitsProto: unknown = meta(() => objectGetPrototypeOf(candidate));
        if (limitsProto !== objectPrototype && limitsProto !== null) return fail();
        const maxJsonDesc = meta(() => objectGetOwnPropertyDescriptor(candidate, 'maxJsonBytes'));
        if (!maxJsonDesc || !objectHasOwn(maxJsonDesc, 'value') || maxJsonDesc.enumerable !== true) return fail();
        const limitMaxJson = maxJsonDesc.value;
        if (!isNonNegativeSafeInteger(limitMaxJson)) return fail();
        if (limitMaxJson < maxRumorJsonBytes) maxRumorJsonBytes = limitMaxJson;
      }
      rumorLimits = candidate as EventLimits;
    }
  }
  return { now, rumorLimits, maxRumorJsonBytes };
}

export async function createSeal(rumor: UnsignedEvent, senderSecret: Uint8Array, recipientPublicKey: string, provider: NostrMessagingProvider, now: number): Promise<NostrEvent> {
  let key: Uint8Array | undefined;
  try {
    if (!isLowerHex(recipientPublicKey, 32)) return fail();
    if (
      typeof provider !== 'object' || provider === null ||
      typeof provider.publicKey !== 'function' ||
      typeof provider.conversationKey !== 'function' ||
      typeof provider.signSchnorr !== 'function' ||
      typeof provider.verifySchnorr !== 'function'
    ) return fail('UNSUPPORTED_PROVIDER');
    const checked = parseUnsignedEvent(rumor);
    const senderPub = await provider.publicKey(senderSecret);
    if (!isLowerHex(senderPub, 32) || checked.pubkey !== senderPub) return fail('UNAUTHORIZED');
    const createdAt = randomizedTimestamp(now);
    let content: string;
    try {
      key = await provider.conversationKey(senderSecret, recipientPublicKey);
      content = encrypt(canonicalJson(checked), key);
    } finally {
      wipe(key);
      key = undefined;
    }
    return await signEvent({ kind: KIND_SEAL, created_at: createdAt, tags: [], content }, senderSecret, provider, SEAL_LIMITS);
  } catch (error) {
    return fail(nostrCryptoErrorCode(error) ?? 'INVALID_INPUT');
  } finally {
    wipe(key);
  }
}
/** Wrap a seal for one recipient under a fresh key. The one-time secret and conversation key are wiped before return. */
export async function createGiftWrap(seal: NostrEvent, recipientPublicKey: string, provider: NostrMessagingProvider, now: number): Promise<NostrEvent> {
  let key: Uint8Array | undefined;
  let ephemeralSecret: Uint8Array | undefined;
  try {
    if (!isLowerHex(recipientPublicKey, 32)) return fail();
    if (
      typeof provider !== 'object' || provider === null ||
      typeof provider.generate !== 'function' ||
      typeof provider.publicKey !== 'function' ||
      typeof provider.conversationKey !== 'function' ||
      typeof provider.signSchnorr !== 'function' ||
      typeof provider.verifySchnorr !== 'function'
    ) return fail('UNSUPPORTED_PROVIDER');
    const createdAt = randomizedTimestamp(now);
    const checked = await verifyEvent(seal, provider, SEAL_LIMITS);
    const ephemeral = await provider.generate();
    if (typeof ephemeral !== 'object' || ephemeral === null) return fail('INVALID_INPUT');
    const skDesc = meta(() => objectGetOwnPropertyDescriptor(ephemeral, 'secretKey'));
    if (!skDesc || !objectHasOwn(skDesc, 'value') || skDesc.enumerable !== true) return fail('INVALID_INPUT');
    ephemeralSecret = skDesc.value as Uint8Array;
    let content: string;
    try {
      key = await provider.conversationKey(ephemeralSecret, recipientPublicKey);
      content = encrypt(canonicalJson(checked), key);
    } finally {
      wipe(key);
      key = undefined;
    }
    return await signEvent({ kind: KIND_GIFT_WRAP, created_at: createdAt, tags: [['p', recipientPublicKey]], content }, ephemeralSecret, provider, OUTER_LIMITS);
  } catch (error) {
    return fail(nostrCryptoErrorCode(error) ?? 'INVALID_INPUT');
  } finally {
    wipe(key, ephemeralSecret);
  }
}

export interface UnwrapOptions { readonly now: number; readonly rumorLimits?: EventLimits; }
export interface Unwrapped { readonly wrap: NostrEvent; readonly seal: NostrEvent; readonly rumor: UnsignedEvent; }
/**
 * Verify the outer wrap (kind 1059, signature, exactly one `p` tag naming us), decrypt the seal, verify it (kind 13,
 * signature, no tags), decrypt the rumor with the seal author's key, parse it, and require rumor.pubkey == seal.pubkey.
 * Errors: INVALID_INPUT/LIMIT_EXCEEDED (malformed), UNSUPPORTED_VERSION (NIP-04 or unknown payload version),
 * INTEGRITY_FAILURE (bad id/signature/MAC), UNAUTHORIZED (not addressed to us, or author mismatch).
 */
export async function unwrapGiftWrap(input: unknown, recipientSecret: Uint8Array, provider: NostrMessagingProvider, options: UnwrapOptions): Promise<Unwrapped> {
  let key: Uint8Array | undefined;
  try {
    const { now, rumorLimits, maxRumorJsonBytes } = parseUnwrapOptions(options);
    if (
      typeof provider !== 'object' || provider === null ||
      typeof provider.publicKey !== 'function' ||
      typeof provider.conversationKey !== 'function' ||
      typeof provider.verifySchnorr !== 'function'
    ) return fail('UNSUPPORTED_PROVIDER');
    const self = await provider.publicKey(recipientSecret);
    if (!isLowerHex(self, 32)) return fail('INVALID_INPUT');
    const wrap = await verifyEvent(input, provider, OUTER_LIMITS);
    let pTag: readonly string[] | undefined;
    let pCount = 0;
    for (let i = 0; i < wrap.tags.length; i++) {
      const tag = wrap.tags[i]!;
      if (tag.length > 0 && tag[0] === 'p') {
        pCount++;
        pTag = tag;
      }
    }
    if (pCount !== 1 || !pTag || pTag.length !== 2 || pTag[1] !== self) return fail('UNAUTHORIZED');
    if (wrap.created_at - MAX_FUTURE_SKEW_SECONDS > now) return fail();
    let sealJson: string;
    try {
      key = await provider.conversationKey(recipientSecret, wrap.pubkey);
      sealJson = decrypt(wrap.content, key);
    } finally {
      wipe(key);
      key = undefined;
    }
    const seal = await verifyEvent(parseEventJson(sealJson, NIP44_MAX_PLAINTEXT_BYTES), provider, SEAL_LIMITS);
    if (seal.created_at - MAX_FUTURE_SKEW_SECONDS > now) return fail();
    let rumorJson: string;
    try {
      key = await provider.conversationKey(recipientSecret, seal.pubkey);
      rumorJson = decrypt(seal.content, key);
    } finally {
      wipe(key);
      key = undefined;
    }
    const rumor = parseUnsignedEvent(parseEventJson(rumorJson, maxRumorJsonBytes), rumorLimits);
    if (rumor.pubkey !== seal.pubkey) return fail('UNAUTHORIZED');
    return objectFreeze({ wrap, seal, rumor });
  } catch (error) {
    return fail(nostrCryptoErrorCode(error) ?? 'INVALID_INPUT');
  } finally {
    wipe(key);
  }
}
