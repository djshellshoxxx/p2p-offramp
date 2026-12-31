/**
 * NIP-01 events: canonical serialization, id hashing, BIP340 signing/verification through the provider, and strict
 * bounded parsing of untrusted events. Kind 4 (NIP-04) is rejected everywhere.
 *
 * Canonical form: JSON.stringify([0, pubkey, created_at, kind, tags, content]). Strings that JSON.stringify would
 * escape differently from NIP-01 (control characters other than \b \t \n \f \r, and lone surrogates) are rejected,
 * so this serialization is exactly the NIP-01 one for every accepted event.
 */
import { schnorr } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, fail, hexToBytes, isBytes, isLowerHex, nostrCryptoErrorCode, utf8Encode } from './bytes.ts';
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
const numberIsFinite = Number.isFinite;
const numberToString = Number.prototype.toString;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringFromCharCode = String.fromCharCode;
const stringSlice = String.prototype.slice;
const jsonParse = JSON.parse;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(objectGetPrototypeOf(Uint8Array.prototype), 'byteLength')!.get! as (this: Uint8Array) => number;
const schnorrVerify = schnorr.verify;

export const KIND_NIP04_DM = 4;
export const MAX_TIMESTAMP = 0xffff_ffff;
export interface NostrEvent { readonly id: string; readonly pubkey: string; readonly created_at: number; readonly kind: number; readonly tags: readonly (readonly string[])[]; readonly content: string; readonly sig: string; }
/** A rumor: an event with an id but no signature (NIP-59). */
export type UnsignedEvent = Omit<NostrEvent, 'sig'>;
export interface EventTemplate { readonly created_at: number; readonly kind: number; readonly tags: readonly (readonly string[])[]; readonly content: string; }
export interface EventLimits {
  readonly maxContentBytes: number; readonly maxTags: number; readonly maxTagItems: number; readonly maxTagItemBytes: number;
  readonly maxJsonBytes: number; readonly allowedKinds?: readonly number[];
}
export const DEFAULT_EVENT_LIMITS: EventLimits = objectFreeze({ maxContentBytes: 131_072, maxTags: 64, maxTagItems: 8, maxTagItemBytes: 1024, maxJsonBytes: 262_144 });

interface NormalizedEventLimits {
  readonly maxContentBytes: number;
  readonly maxTags: number;
  readonly maxTagItems: number;
  readonly maxTagItemBytes: number;
  readonly maxJsonBytes: number;
  readonly allowedKinds: readonly number[] | undefined;
}
const DEFAULT_NORMALIZED_LIMITS: NormalizedEventLimits = objectFreeze({
  maxContentBytes: 131_072,
  maxTags: 64,
  maxTagItems: 8,
  maxTagItemBytes: 1024,
  maxJsonBytes: 262_144,
  allowedKinds: undefined,
});

const TEMPLATE_KEYS: readonly string[] = objectFreeze(['created_at', 'kind', 'tags', 'content']);
const SIGNED_KEYS: readonly string[] = objectFreeze(['id', 'pubkey', 'created_at', 'kind', 'tags', 'content', 'sig']);
const UNSIGNED_KEYS: readonly string[] = objectFreeze(['id', 'pubkey', 'created_at', 'kind', 'tags', 'content']);
const LIMIT_KEYS: Record<string, true> = objectCreate(null) as Record<string, true>;
LIMIT_KEYS.maxContentBytes = true;
LIMIT_KEYS.maxTags = true;
LIMIT_KEYS.maxTagItems = true;
LIMIT_KEYS.maxTagItemBytes = true;
LIMIT_KEYS.maxJsonBytes = true;
LIMIT_KEYS.allowedKinds = true;

const HEX = '0123456789abcdef';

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

function checked<T>(read: () => T): T {
  try { return read(); } catch (error) { return fail(nostrCryptoErrorCode(error) ?? 'INVALID_INPUT'); }
}
/** A foreign reflection trap cannot choose even a locally shaped failure code. */
function meta<T>(read: () => T): T { try { return read(); } catch { return fail(); } }

function readOwnEnumerableData(target: object, key: string): unknown {
  const descriptor = meta(() => objectGetOwnPropertyDescriptor(target, key));
  if (!descriptor || !objectHasOwn(descriptor, 'value') || descriptor.enumerable !== true) return fail();
  return descriptor.value;
}

function keyInList(key: string, keys: readonly string[]): boolean {
  for (let i = 0; i < keys.length; i++) if (keys[i] === key) return true;
  return false;
}

function hasForbiddenEventCharacter(input: string): boolean {
  const len = input.length;
  for (let i = 0; i < len; i++) {
    const code = reflectApply(stringCharCodeAt, input, [i]);
    if (code <= 0x1f && code !== 0x08 && code !== 0x09 && code !== 0x0a && code !== 0x0c && code !== 0x0d) return true;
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

function normalizeLimits(limits: unknown): NormalizedEventLimits {
  if (limits === DEFAULT_EVENT_LIMITS) return DEFAULT_NORMALIZED_LIMITS;
  if (typeof limits !== 'object' || limits === null || meta(() => arrayIsArray(limits))) return fail();
  const prototype: unknown = meta(() => objectGetPrototypeOf(limits));
  if (prototype !== objectPrototype && prototype !== null) return fail();
  const own = meta(() => reflectOwnKeys(limits));
  for (let i = 0; i < own.length; i++) {
    const key = own[i];
    if (typeof key !== 'string' || !objectHasOwn(LIMIT_KEYS, key)) return fail();
  }
  const maxContentBytes = readOwnEnumerableData(limits, 'maxContentBytes');
  const maxTags = readOwnEnumerableData(limits, 'maxTags');
  const maxTagItems = readOwnEnumerableData(limits, 'maxTagItems');
  const maxTagItemBytes = readOwnEnumerableData(limits, 'maxTagItemBytes');
  const maxJsonBytes = readOwnEnumerableData(limits, 'maxJsonBytes');
  if (
    !isNonNegativeSafeInteger(maxContentBytes) ||
    !isNonNegativeSafeInteger(maxTags) ||
    !isNonNegativeSafeInteger(maxTagItems) ||
    !isNonNegativeSafeInteger(maxTagItemBytes) ||
    !isNonNegativeSafeInteger(maxJsonBytes)
  ) return fail();
  let allowedKinds: readonly number[] | undefined;
  const allowedDesc = meta(() => objectGetOwnPropertyDescriptor(limits, 'allowedKinds'));
  if (allowedDesc !== undefined) {
    if (!objectHasOwn(allowedDesc, 'value') || allowedDesc.enumerable !== true) return fail();
    if (allowedDesc.value !== undefined) {
      const rawKinds = array(allowedDesc.value, 65_536);
      const copy = new NativeArray<number>(rawKinds.length);
      for (let i = 0; i < rawKinds.length; i++) {
        const k = integer(rawKinds[i], 65_535);
        objectDefineProperty(copy, i, dataDescriptor(k, true, true, true));
      }
      allowedKinds = objectFreeze(copy);
    }
  }
  return objectFreeze({ maxContentBytes, maxTags, maxTagItems, maxTagItemBytes, maxJsonBytes, allowedKinds });
}

function safeString(input: unknown, maxBytes: number): string {
  if (typeof input !== 'string') return fail();
  if (input.length > maxBytes) return fail('LIMIT_EXCEEDED');
  const encoded = utf8Encode(input);
  if (reflectApply(typedArrayByteLengthGet, encoded, []) > maxBytes) return fail('LIMIT_EXCEEDED');
  if (hasForbiddenEventCharacter(input)) return fail();
  return input;
}
function integer(input: unknown, max: number): number {
  if (!isNonNegativeSafeInteger(input) || input > max) return fail();
  return input;
}
function kind(input: unknown, limits: NormalizedEventLimits): number {
  const value = integer(input, 65_535);
  if (value === KIND_NIP04_DM) return fail('UNSUPPORTED_VERSION');
  if (limits.allowedKinds !== undefined) {
    let found = false;
    for (let i = 0; i < limits.allowedKinds.length; i++) {
      if (limits.allowedKinds[i] === value) { found = true; break; }
    }
    if (!found) return fail();
  }
  return value;
}
/** Exact own data properties of a plain object or array; getters, prototypes and extra keys are rejected. */
function record(input: unknown, keys: readonly string[]): Record<string, unknown> {
  return checked(() => {
    if (typeof input !== 'object' || input === null || meta(() => arrayIsArray(input))) return fail();
    const prototype: unknown = meta(() => objectGetPrototypeOf(input));
    if (prototype !== objectPrototype && prototype !== null) return fail();
    const own = meta(() => reflectOwnKeys(input));
    if (own.length !== keys.length) return fail();
    for (let i = 0; i < own.length; i++) {
      const key = own[i];
      if (typeof key !== 'string' || !keyInList(key, keys)) return fail();
    }
    const out: Record<string, unknown> = objectCreate(null) as Record<string, unknown>;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      out[key] = readOwnEnumerableData(input, key);
    }
    return out;
  });
}
function array(input: unknown, max: number): unknown[] {
  return checked(() => {
    if (typeof input !== 'object' || input === null || !meta(() => arrayIsArray(input)) || meta(() => objectGetPrototypeOf(input)) !== arrayPrototype) return fail();
    const lengthDesc = meta(() => objectGetOwnPropertyDescriptor(input, 'length'));
    const length: unknown = lengthDesc && objectHasOwn(lengthDesc, 'value') ? lengthDesc.value : undefined;
    if (!isNonNegativeSafeInteger(length) || length > max) return fail('LIMIT_EXCEEDED');
    if (meta(() => reflectOwnKeys(input)).length !== length + 1) return fail('LIMIT_EXCEEDED');
    const out = new NativeArray<unknown>(length);
    for (let index = 0; index < length; index++) {
      const key = reflectApply(numberToString, index, [10]);
      objectDefineProperty(out, index, dataDescriptor(readOwnEnumerableData(input, key), true, true, true));
    }
    return out;
  });
}
function tags(input: unknown, limits: NormalizedEventLimits): readonly (readonly string[])[] {
  const rawTags = array(input, limits.maxTags);
  const out = new NativeArray<readonly string[]>(rawTags.length);
  for (let i = 0; i < rawTags.length; i++) {
    const items = array(rawTags[i], limits.maxTagItems);
    if (items.length === 0) return fail();
    const cleanTag = new NativeArray<string>(items.length);
    for (let j = 0; j < items.length; j++) {
      objectDefineProperty(cleanTag, j, dataDescriptor(safeString(items[j], limits.maxTagItemBytes), true, true, true));
    }
    objectDefineProperty(out, i, dataDescriptor(objectFreeze(cleanTag), true, true, true));
  }
  return objectFreeze(out);
}
function template(input: Record<string, unknown>, limits: NormalizedEventLimits): EventTemplate {
  return {
    created_at: integer(input.created_at, MAX_TIMESTAMP),
    kind: kind(input.kind, limits),
    tags: tags(input.tags, limits),
    content: safeString(input.content, limits.maxContentBytes),
  };
}

function serializeValidatedEvent(pubkey: string, event: EventTemplate): string {
  if (!isLowerHex(pubkey, 32)) return fail();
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
  return '[0,' + quoteJsonString(pubkey) + ',' +
    reflectApply(numberToString, event.created_at, [10]) + ',' +
    reflectApply(numberToString, event.kind, [10]) + ',' +
    tagsJson + ',' +
    quoteJsonString(event.content) + ']';
}

function computeValidatedEventId(pubkey: string, event: EventTemplate): string {
  return bytesToHex(sha256(utf8Encode(serializeValidatedEvent(pubkey, event))));
}

export function serializeEvent(pubkey: string, event: EventTemplate): string {
  return checked(() => {
    if (!isLowerHex(pubkey, 32)) return fail();
    if (typeof event !== 'object' || event === null || meta(() => arrayIsArray(event))) return fail();
    const prototype: unknown = meta(() => objectGetPrototypeOf(event));
    if (prototype !== objectPrototype && prototype !== null) return fail();
    const createdAt = integer(readOwnEnumerableData(event, 'created_at'), MAX_TIMESTAMP);
    const eventKind = integer(readOwnEnumerableData(event, 'kind'), 65_535);
    const rawTags = array(readOwnEnumerableData(event, 'tags'), 0x1fff_ffff);
    const cleanTags = new NativeArray<readonly string[]>(rawTags.length);
    for (let i = 0; i < rawTags.length; i++) {
      const rawTag = array(rawTags[i], 0x1fff_ffff);
      const cleanTag = new NativeArray<string>(rawTag.length);
      for (let j = 0; j < rawTag.length; j++) {
        const item = rawTag[j];
        if (typeof item !== 'string') return fail();
        objectDefineProperty(cleanTag, j, dataDescriptor(item, true, true, true));
      }
      objectDefineProperty(cleanTags, i, dataDescriptor(cleanTag, true, true, true));
    }
    const content = readOwnEnumerableData(event, 'content');
    if (typeof content !== 'string') return fail();
    return serializeValidatedEvent(pubkey, { created_at: createdAt, kind: eventKind, tags: cleanTags, content });
  });
}
export function computeEventId(pubkey: string, event: EventTemplate): string {
  return bytesToHex(sha256(utf8Encode(serializeEvent(pubkey, event))));
}

/** Validate a template, derive the author key from the secret, hash and sign. The returned event is frozen. */
export async function signEvent(input: EventTemplate, secretKey: Uint8Array, provider: NostrMessagingProvider, limits: EventLimits = DEFAULT_EVENT_LIMITS): Promise<NostrEvent> {
  try {
    const normalizedLimits = normalizeLimits(limits);
    const event = template(record(input, TEMPLATE_KEYS), normalizedLimits);
    if (
      typeof provider !== 'object' || provider === null ||
      typeof provider.publicKey !== 'function' ||
      typeof provider.signSchnorr !== 'function' ||
      typeof provider.verifySchnorr !== 'function'
    ) return fail('UNSUPPORTED_PROVIDER');
    const pubkey = await provider.publicKey(secretKey);
    if (!isLowerHex(pubkey, 32)) return fail('INVALID_INPUT');
    const id = computeValidatedEventId(pubkey, event);
    const rawSig = await provider.signSchnorr(hexToBytes(id, 32), secretKey);
    if (!isBytes(rawSig, 64)) return fail('INVALID_INPUT');
    const sig = bytesToHex(rawSig);
    if ((await provider.verifySchnorr(hexToBytes(sig, 64), hexToBytes(id, 32), hexToBytes(pubkey, 32))) !== true) return fail('INTEGRITY_FAILURE');
    return objectFreeze({ id, pubkey, created_at: event.created_at, kind: event.kind, tags: event.tags, content: event.content, sig });
  } catch (error) { return fail(nostrCryptoErrorCode(error) ?? 'INVALID_INPUT'); }
}
/** Create a rumor (unsigned event with id). NIP-59: rumors are never signed. */
export function createUnsignedEvent(pubkey: string, input: EventTemplate, limits: EventLimits = DEFAULT_EVENT_LIMITS): UnsignedEvent {
  return checked(() => {
    const normalizedLimits = normalizeLimits(limits);
    const event = template(record(input, TEMPLATE_KEYS), normalizedLimits);
    return objectFreeze({ id: computeValidatedEventId(pubkey, event), pubkey, created_at: event.created_at, kind: event.kind, tags: event.tags, content: event.content });
  });
}

/** Exact keys, bounds and id recomputation of an untrusted signed event; the signature is not checked here. */
function parseSignedUnverified(input: unknown, limits: EventLimits): NostrEvent {
  const normalizedLimits = normalizeLimits(limits);
  const raw = record(input, SIGNED_KEYS);
  if (!isLowerHex(raw.id, 32) || !isLowerHex(raw.pubkey, 32) || !isLowerHex(raw.sig, 64)) return fail();
  const event = template(raw, normalizedLimits);
  if (computeValidatedEventId(raw.pubkey, event) !== raw.id) return fail('INTEGRITY_FAILURE');
  return objectFreeze({ id: raw.id, pubkey: raw.pubkey, created_at: event.created_at, kind: event.kind, tags: event.tags, content: event.content, sig: raw.sig });
}
/** Strict parse of an untrusted signed event: exact keys, bounds, id recomputation, then BIP340 verification. */
export async function verifyEvent(input: unknown, provider: NostrMessagingProvider, limits: EventLimits = DEFAULT_EVENT_LIMITS): Promise<NostrEvent> {
  try {
    const event = parseSignedUnverified(input, limits);
    if (typeof provider !== 'object' || provider === null || typeof provider.verifySchnorr !== 'function') return fail('UNSUPPORTED_PROVIDER');
    if ((await provider.verifySchnorr(hexToBytes(event.sig, 64), hexToBytes(event.id, 32), hexToBytes(event.pubkey, 32))) !== true) return fail('INTEGRITY_FAILURE');
    return event;
  } catch (error) { return fail(nostrCryptoErrorCode(error) ?? 'INVALID_INPUT'); }
}
/**
 * Synchronous form of verifyEvent for callers that must not yield between checks (the relay pool dedupes, filters,
 * verifies and delivers in one turn). Same parse; BIP340 verification uses the pinned @noble/curves 2.4.0 directly,
 * the primitive the local provider wraps. Verification needs only public data, so no provider key is involved.
 */
export function verifyEventSync(input: unknown, limits: EventLimits = DEFAULT_EVENT_LIMITS): NostrEvent {
  return checked(() => {
    const event = parseSignedUnverified(input, limits);
    let valid = false;
    try { valid = reflectApply(schnorrVerify, schnorr, [hexToBytes(event.sig, 64), hexToBytes(event.id, 32), hexToBytes(event.pubkey, 32)]) === true; } catch { valid = false; }
    if (!valid) return fail('INTEGRITY_FAILURE');
    return event;
  });
}
/** Strict parse of an untrusted rumor: exact keys (a `sig` key is rejected), bounds and id recomputation. */
export function parseUnsignedEvent(input: unknown, limits: EventLimits = DEFAULT_EVENT_LIMITS): UnsignedEvent {
  return checked(() => {
    const normalizedLimits = normalizeLimits(limits);
    const raw = record(input, UNSIGNED_KEYS);
    if (!isLowerHex(raw.id, 32) || !isLowerHex(raw.pubkey, 32)) return fail();
    const event = template(raw, normalizedLimits);
    if (computeValidatedEventId(raw.pubkey, event) !== raw.id) return fail('INTEGRITY_FAILURE');
    return objectFreeze({ id: raw.id, pubkey: raw.pubkey, created_at: event.created_at, kind: event.kind, tags: event.tags, content: event.content });
  });
}

function hexDigitAnyCase(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

/**
 * Bounded strict JSON parser for untrusted event text: RFC 8259 grammar, duplicate object keys rejected (JSON.parse
 * silently keeps the last one), nesting depth limited, result built from null-prototype-free plain values.
 */
export function parseEventJson(text: unknown, maxBytes: number = DEFAULT_EVENT_LIMITS.maxJsonBytes, maxDepth = 4): unknown {
  if (!isNonNegativeSafeInteger(maxBytes) || !isNonNegativeSafeInteger(maxDepth)) return fail('INVALID_INPUT');
  if (typeof text !== 'string') return fail('INVALID_INPUT');
  const len = text.length;
  if (len > maxBytes) return fail('LIMIT_EXCEEDED');
  const encoded = utf8Encode(text);
  if (reflectApply(typedArrayByteLengthGet, encoded, []) > maxBytes) return fail('LIMIT_EXCEEDED');
  let index = 0, nodes = 0;
  const charAt = (pos: number): number => reflectApply(stringCharCodeAt, text, [pos]);
  const space = (): void => {
    while (index < len) {
      const code = charAt(index);
      if (code === 32 || code === 9 || code === 10 || code === 13) index++;
      else break;
    }
  };
  const readHex4 = (pos: number): number => {
    if (pos + 4 > len) return -1;
    const h0 = hexDigitAnyCase(charAt(pos));
    const h1 = hexDigitAnyCase(charAt(pos + 1));
    const h2 = hexDigitAnyCase(charAt(pos + 2));
    const h3 = hexDigitAnyCase(charAt(pos + 3));
    if (h0 < 0 || h1 < 0 || h2 < 0 || h3 < 0) return -1;
    return (h0 << 12) | (h1 << 8) | (h2 << 4) | h3;
  };
  const parseString = (): string => {
    index++; // opening '"'
    let out = '';
    let chunkStart = index;
    for (;;) {
      if (index >= len) return fail();
      const code = charAt(index);
      if (code < 0x20) return fail();
      if (code === 0x22) { // '"'
        if (index > chunkStart) out += reflectApply(stringSlice, text, [chunkStart, index]);
        index++;
        return out;
      }
      if (code === 0x5c) { // '\\'
        if (index > chunkStart) out += reflectApply(stringSlice, text, [chunkStart, index]);
        if (index + 1 >= len) return fail();
        const escape = charAt(index + 1);
        if (escape === 0x22) { out += '"'; index += 2; }
        else if (escape === 0x5c) { out += '\\'; index += 2; }
        else if (escape === 0x2f) { out += '/'; index += 2; }
        else if (escape === 0x62) { out += '\b'; index += 2; }
        else if (escape === 0x66) { out += '\f'; index += 2; }
        else if (escape === 0x6e) { out += '\n'; index += 2; }
        else if (escape === 0x72) { out += '\r'; index += 2; }
        else if (escape === 0x74) { out += '\t'; index += 2; }
        else if (escape === 0x75) {
          const unit = readHex4(index + 2);
          if (unit < 0) return fail();
          if (unit >= 0xdc00 && unit <= 0xdfff) return fail();
          if (unit >= 0xd800 && unit <= 0xdbff) {
            if (index + 11 >= len || charAt(index + 6) !== 0x5c || charAt(index + 7) !== 0x75) return fail();
            const low = readHex4(index + 8);
            if (low < 0xdc00 || low > 0xdfff) return fail();
            out += stringFromCharCode(unit, low);
            index += 12;
          } else {
            out += stringFromCharCode(unit);
            index += 6;
          }
        } else {
          return fail();
        }
        chunkStart = index;
        continue;
      }
      index++;
    }
  };
  const parseNumber = (): number => {
    const start = index;
    if (index < len && charAt(index) === 0x2d) index++; // '-'
    if (index >= len) return fail();
    const first = charAt(index);
    if (first === 0x30) { // '0'
      index++;
    } else if (first >= 0x31 && first <= 0x39) {
      index++;
      while (index < len) {
        const d = charAt(index);
        if (d >= 0x30 && d <= 0x39) index++;
        else break;
      }
    } else {
      return fail();
    }
    if (index < len && charAt(index) === 0x2e) { // '.'
      index++;
      const fracStart = index;
      while (index < len) {
        const d = charAt(index);
        if (d >= 0x30 && d <= 0x39) index++;
        else break;
      }
      if (index === fracStart) return fail();
    }
    if (index < len && (charAt(index) === 0x65 || charAt(index) === 0x45)) { // 'e' | 'E'
      index++;
      if (index < len && (charAt(index) === 0x2b || charAt(index) === 0x2d)) index++;
      const expStart = index;
      while (index < len) {
        const d = charAt(index);
        if (d >= 0x30 && d <= 0x39) index++;
        else break;
      }
      if (index === expStart) return fail();
    }
    const token = reflectApply(stringSlice, text, [start, index]);
    const parsed = jsonParse(token) as unknown;
    if (typeof parsed !== 'number' || !numberIsFinite(parsed)) return fail();
    return parsed;
  };
  const value = (depth: number): unknown => {
    if (++nodes > 4096) return fail('LIMIT_EXCEEDED');
    space();
    if (index >= len) return fail();
    const code = charAt(index);
    if (code === 0x7b || code === 0x5b) { // '{' | '['
      if (depth >= maxDepth) return fail('LIMIT_EXCEEDED');
      index++; space();
      if (code === 0x5b) {
        const out = new NativeArray<unknown>();
        if (index < len && charAt(index) === 0x5d) { index++; return out; }
        let outIndex = 0;
        for (;;) {
          objectDefineProperty(out, outIndex++, dataDescriptor(value(depth + 1), true, true, true));
          space();
          if (index >= len) return fail();
          const sep = charAt(index);
          if (sep === 0x2c) { index++; continue; }
          if (sep === 0x5d) { index++; return out; }
          return fail();
        }
      }
      const out = objectCreate(objectPrototype) as Record<string, unknown>;
      const seen = objectCreate(null) as Record<string, true>;
      if (index < len && charAt(index) === 0x7d) { index++; return out; }
      for (;;) {
        space();
        if (index >= len || charAt(index) !== 0x22) return fail();
        const key = parseString();
        if (key === '__proto__' || objectHasOwn(seen, key)) return fail();
        seen[key] = true;
        space();
        if (index >= len || charAt(index) !== 0x3a) return fail();
        index++;
        objectDefineProperty(out, key, dataDescriptor(value(depth + 1), true, true, true));
        space();
        if (index >= len) return fail();
        const sep = charAt(index);
        if (sep === 0x2c) { index++; continue; }
        if (sep === 0x7d) { index++; return out; }
        return fail();
      }
    }
    if (code === 0x22) return parseString();
    if (code === 0x74 && index + 4 <= len && charAt(index + 1) === 0x72 && charAt(index + 2) === 0x75 && charAt(index + 3) === 0x65) { index += 4; return true; }
    if (code === 0x66 && index + 5 <= len && charAt(index + 1) === 0x61 && charAt(index + 2) === 0x6c && charAt(index + 3) === 0x73 && charAt(index + 4) === 0x65) { index += 5; return false; }
    if (code === 0x6e && index + 4 <= len && charAt(index + 1) === 0x75 && charAt(index + 2) === 0x6c && charAt(index + 3) === 0x6c) { index += 4; return null; }
    if (code === 0x2d || (code >= 0x30 && code <= 0x39)) return parseNumber();
    return fail();
  };
  const result = value(0);
  space();
  if (index !== len) return fail();
  return result;
}
