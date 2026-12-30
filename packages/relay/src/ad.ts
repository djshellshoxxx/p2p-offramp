/**
 * G19 public order advertisements.
 *
 * Profile v1: Nostr kind 30078 (NIP-78 application-specific data; parameterized replaceable, 30000-range), tags exactly
 *   ["d","p2p-offramp:v1:<orderId>"], ["t","p2p-offramp-ad-v1"], ["expiration","<unix seconds>"] (NIP-40).
 * Content is a PublicAdV1 JSON object with public metadata only. No bank, reference, location, price or terms digest:
 * detailed terms travel later in NIP-17/44/59 encrypted messages (spec-encrypted-order-envelope).
 *
 * Authority: an ad is an unauthenticated discovery claim by its author key. Nothing here yields a TradeBinding,
 * chain observation or funding permission (G08); every output is labelled `authority: 'relay-discovery-only'`.
 * Cancellation (NIP-09 kind 5) is best effort: relays and observers may keep or replay the ad.
 */
import type { EventCrypto, NostrEvent } from './nip01.ts';

const ObjectPrototype = Object.prototype;
const ArrayPrototype = Array.prototype;
const ObjectGetPrototypeOf = Object.getPrototypeOf;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ObjectDefineProperty = Object.defineProperty;
const ObjectHasOwn = Object.hasOwn;
const ObjectIs = Object.is;
const ObjectFreeze = Object.freeze;
const ObjectCreate = Object.create;
const ReflectOwnKeys = Reflect.ownKeys;
const ReflectApply = Reflect.apply;
const ArrayIsArray = Array.isArray;
const NumberIsSafeInteger = Number.isSafeInteger;
const BigIntCtor = BigInt;
const StringCtor = String;
const stringFromCharCode = String.fromCharCode;
const ErrorCtor = Error;
const RangeErrorCtor = RangeError;
const NativeMap = Map;
const NativeSet = Set;
const MathMax = Math.max;
const POSITIVE_INFINITY = Number.POSITIVE_INFINITY;

const uncurry = <T, A extends unknown[], R>(fn: (this: T, ...args: A) => R) =>
  (self: T, ...args: A): R => ReflectApply(fn, self, args);

const mapGet = uncurry(Map.prototype.get);
const mapSet = uncurry(Map.prototype.set);
const mapHas = uncurry(Map.prototype.has);
const mapDelete = uncurry(Map.prototype.delete);
const mapForEach = uncurry(Map.prototype.forEach);
const mapSizeGet = ObjectGetOwnPropertyDescriptor(Map.prototype, 'size')!.get!;
const setHas = uncurry(Set.prototype.has);
const setAdd = uncurry(Set.prototype.add);
const setDelete = uncurry(Set.prototype.delete);
const setSizeGet = ObjectGetOwnPropertyDescriptor(Set.prototype, 'size')!.get!;
const regexpExec = uncurry(RegExp.prototype.exec);
const regexpTest = (re: RegExp, value: string): boolean => regexpExec(re, value) !== null;
const stringCharCodeAt = uncurry(String.prototype.charCodeAt);
const stringSlice = uncurry(String.prototype.slice);
const utf8Encoder = new TextEncoder();
const utf8Encode = uncurry(TextEncoder.prototype.encode);
const TypedArrayProto = ObjectGetPrototypeOf(Uint8Array.prototype) as object;
const typedArrayByteLengthGet = ObjectGetOwnPropertyDescriptor(TypedArrayProto, 'byteLength')!.get!;
const MAX_EVENT_BYTES = 65_536;
const MAX_EVENT_TAGS = 64;
const MAX_TAG_ITEMS = 8;
const MAX_TAG_ITEM_BYTES = 256;
const HEX128_RE = /^[0-9a-f]{128}$/;

function dataDescriptor(value: unknown): PropertyDescriptor {
  const desc = ObjectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  return desc;
}

function defineElement<T>(arr: T[], index: number, value: T): void {
  ObjectDefineProperty(arr, index, dataDescriptor(value));
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && NumberIsSafeInteger(value) && !ObjectIs(value, -0) && value >= 0;
}

function utf8ByteLength(text: string): number {
  return ReflectApply(typedArrayByteLengthGet, utf8Encode(utf8Encoder, text), []) as number;
}

function withinStrictBytes(value: string, max: number): boolean {
  if (value.length > max) return false;
  if (value.length * 3 <= max) return true;
  return utf8ByteLength(value) <= max;
}

function isStrictHex64(value: unknown): value is string {
  return typeof value === 'string' && value.length === 64 && regexpTest(HEX64_RE, value);
}

function isStrictHex128(value: unknown): value is string {
  return typeof value === 'string' && value.length === 128 && regexpTest(HEX128_RE, value);
}

function hexNibble(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x37;
  if (code >= 0x61 && code <= 0x66) return code - 0x57;
  return -1;
}

function parseUnsignedSafeIntString(digits: string): number {
  let acc = 0;
  for (let i = 0; i < digits.length; i++) {
    acc = acc * 10 + (stringCharCodeAt(digits, i) - 0x30);
  }
  return acc;
}

function quoteJsonString(value: string): string {
  let out = '"';
  let start = 0;
  const len = value.length;
  for (let i = 0; i < len; i++) {
    const c = stringCharCodeAt(value, i);
    if (c >= 0xd800 && c <= 0xdfff) {
      if (c <= 0xdbff && i + 1 < len) {
        const next = stringCharCodeAt(value, i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          i++;
          continue;
        }
      }
      if (i > start) out += stringSlice(value, start, i);
      out += '\\u' +
        HEX_CHARS[(c >>> 12) & 0x0f]! +
        HEX_CHARS[(c >>> 8) & 0x0f]! +
        HEX_CHARS[(c >>> 4) & 0x0f]! +
        HEX_CHARS[c & 0x0f]!;
      start = i + 1;
    } else if (c === 0x22 || c === 0x5c || c < 0x20) {
      if (i > start) out += stringSlice(value, start, i);
      if (c === 0x22) out += '\\"';
      else if (c === 0x5c) out += '\\\\';
      else if (c === 0x08) out += '\\b';
      else if (c === 0x0c) out += '\\f';
      else if (c === 0x0a) out += '\\n';
      else if (c === 0x0d) out += '\\r';
      else if (c === 0x09) out += '\\t';
      else {
        const hi = (c >>> 4) & 0x0f;
        const lo = c & 0x0f;
        out += '\\u00' + HEX_CHARS[hi]! + HEX_CHARS[lo]!;
      }
      start = i + 1;
    }
  }
  if (start < len) out += stringSlice(value, start, len);
  return out + '"';
}

/** Strict flat JSON object parser rejecting duplicate keys, prototype keys, floats, negatives, -0, and trailing data. */
function parseStrictFlatJsonObject(source: string): Record<string, unknown> | null {
  const len = source.length;
  let index = 0;
  const skipWs = (): void => {
    while (index < len) {
      const c = stringCharCodeAt(source, index);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) index++;
      else break;
    }
  };
  const parseString = (): string | null => {
    if (index >= len || stringCharCodeAt(source, index) !== 0x22) return null;
    index++;
    let out = '';
    let start = index;
    while (index < len) {
      const c = stringCharCodeAt(source, index++);
      if (c < 0x20) return null;
      if (c === 0x22) {
        if (index - 1 > start) out += stringSlice(source, start, index - 1);
        return out;
      }
      if (c === 0x5c) {
        if (index - 1 > start) out += stringSlice(source, start, index - 1);
        if (index >= len) return null;
        const esc = stringCharCodeAt(source, index++);
        if (esc === 0x22) out += '"';
        else if (esc === 0x5c) out += '\\';
        else if (esc === 0x2f) out += '/';
        else if (esc === 0x62) out += '\b';
        else if (esc === 0x66) out += '\f';
        else if (esc === 0x6e) out += '\n';
        else if (esc === 0x72) out += '\r';
        else if (esc === 0x74) out += '\t';
        else if (esc === 0x75) {
          if (index + 4 > len) return null;
          const h0 = hexNibble(stringCharCodeAt(source, index));
          const h1 = hexNibble(stringCharCodeAt(source, index + 1));
          const h2 = hexNibble(stringCharCodeAt(source, index + 2));
          const h3 = hexNibble(stringCharCodeAt(source, index + 3));
          if (h0 < 0 || h1 < 0 || h2 < 0 || h3 < 0) return null;
          index += 4;
          out += stringFromCharCode((h0 << 12) | (h1 << 8) | (h2 << 4) | h3);
        } else {
          return null;
        }
        start = index;
      }
    }
    return null;
  };
  const parseScalar = (): string | number | null => {
    skipWs();
    if (index >= len) return null;
    const c = stringCharCodeAt(source, index);
    if (c === 0x22) return parseString();
    if (c === 0x30) {
      index++;
      if (index < len) {
        const next = stringCharCodeAt(source, index);
        if (next >= 0x30 && next <= 0x39) return null;
      }
      return 0;
    }
    if (c >= 0x31 && c <= 0x39) {
      let acc = c - 0x30;
      let digits = 1;
      index++;
      while (index < len) {
        const d = stringCharCodeAt(source, index);
        if (d < 0x30 || d > 0x39) break;
        digits++;
        const digit = d - 0x30;
        if (digits > 16 || acc > 900719925474099 || (acc === 900719925474099 && digit > 1)) return null;
        acc = acc * 10 + digit;
        index++;
      }
      return NumberIsSafeInteger(acc) ? acc : null;
    }
    return null;
  };
  skipWs();
  if (index >= len || stringCharCodeAt(source, index) !== 0x7b) return null;
  index++;
  skipWs();
  const obj = ObjectCreate(null) as Record<string, unknown>;
  if (index < len && stringCharCodeAt(source, index) === 0x7d) {
    index++;
    skipWs();
    return index === len ? obj : null;
  }
  for (let count = 0; ; count++) {
    skipWs();
    if (count >= 32 || index >= len || stringCharCodeAt(source, index) !== 0x22) return null;
    const key = parseString();
    if (key === null || ObjectHasOwn(obj, key) || key === '__proto__' || key === 'constructor' || key === 'prototype') return null;
    skipWs();
    if (index >= len || stringCharCodeAt(source, index++) !== 0x3a) return null;
    const value = parseScalar();
    if (value === null) return null;
    ObjectDefineProperty(obj, key, dataDescriptor(value));
    skipWs();
    if (index >= len) return null;
    const sep = stringCharCodeAt(source, index++);
    if (sep === 0x7d) break;
    if (sep !== 0x2c) return null;
  }
  skipWs();
  return index === len ? obj : null;
}

export const AD_KIND = 30078;
export const DELETION_KIND = 5;
export const AD_D_PREFIX = 'p2p-offramp:v1:';
export const AD_TOPIC = 'p2p-offramp-ad-v1';
export const MAX_AD_LIFETIME_SECONDS = 3600;
export const MAX_AD_CONTENT_BYTES = 2048;
export const MAX_FUTURE_SKEW_SECONDS = 120;
export const MAX_REVISION = 1_000_000;
export const MAX_RETAINED_ORDERS = 1000;
/**
 * Global tombstone/retired-revision slot bound. Fair-share per-author eviction isolates single-author and
 * multi-key floods up to MAX_TOMBSTONES distinct pubkeys, after which permissionless Sybil keys hit the
 * pigeonhole capacity bound.
 */
export const MAX_TOMBSTONES = 1000;
export const RAIL_CLASSES = ObjectFreeze(['bank-transfer', 'instant-bank', 'card', 'cash', 'mobile-money', 'other'] as const);
export type RailClass = typeof RAIL_CLASSES[number];

export interface PublicAdV1 {
  readonly app: 'p2p-offramp'; readonly v: 1; readonly orderId: string; readonly revision: number;
  readonly networkId: string; readonly assetId: string;
  /** Inclusive range in asset base units, decimal strings (never floats). */
  readonly amountMin: string; readonly amountMax: string;
  readonly currency: string; readonly railClass: RailClass;
  readonly expiresAtSeconds: string;
  /** Seller messaging pubkey (x-only hex) to which encrypted negotiation is addressed. Not an identity proof. */
  readonly maker: string;
}
export type AdRejection = 'INVALID' | 'EXPIRED' | 'FUTURE' | 'LIFETIME';
export interface VerifiedAd {
  readonly authority: 'relay-discovery-only';
  readonly key: string; readonly eventId: string; readonly author: string; readonly createdAt: number; readonly ad: PublicAdV1;
}
const HEX_CHARS = '0123456789abcdef';
const HEX64_RE = /^[0-9a-f]{64}$/;
const DECIMAL_RE = /^[1-9][0-9]{0,38}$/;
const SECONDS_RE = /^[1-9][0-9]{0,11}$/;
const NETWORK_ID_RE = /^[a-z0-9:_-]{1,64}$/;
const ASSET_ID_RE = /^[A-Za-z0-9:._-]{1,128}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const DELETION_A_TAG_RE = /^30078:([0-9a-f]{64}):p2p-offramp:v1:([0-9a-f]{64})$/;
const AD_KEYS = ObjectFreeze(['app', 'v', 'orderId', 'revision', 'networkId', 'assetId', 'amountMin', 'amountMax', 'currency', 'railClass', 'expiresAtSeconds', 'maker']);
const EVENT_KEYS = ObjectFreeze(['id', 'pubkey', 'created_at', 'kind', 'tags', 'content', 'sig']);
const RAIL_CLASS_SET = new NativeSet<string>(['bank-transfer', 'instant-bank', 'card', 'cash', 'mobile-money', 'other']);

export function adKey(author: string, orderId: string): string { return `${author}:${AD_D_PREFIX}${orderId}`; }

/** Strict content parser. Returns null for any deviation (unknown keys, duplicate keys, wrong types, bad ranges). */
export function parseAdContent(text: string): PublicAdV1 | null {
  if (typeof text !== 'string' || text.length > MAX_AD_CONTENT_BYTES || utf8ByteLength(text) > MAX_AD_CONTENT_BYTES) return null;
  const o = parseStrictFlatJsonObject(text);
  if (o === null) return null;
  const keys = ReflectOwnKeys(o);
  if (keys.length !== AD_KEYS.length) return null;
  for (let i = 0; i < AD_KEYS.length; i++) {
    if (!ObjectHasOwn(o, AD_KEYS[i]!)) return null;
  }
  if (o.app !== 'p2p-offramp' || o.v !== 1 || !isStrictHex64(o.orderId) || !isStrictHex64(o.maker)) return null;
  if (!isNonNegativeSafeInt(o.revision) || o.revision < 1 || o.revision > MAX_REVISION) return null;
  if (typeof o.networkId !== 'string' || !regexpTest(NETWORK_ID_RE, o.networkId)) return null;
  if (typeof o.assetId !== 'string' || !regexpTest(ASSET_ID_RE, o.assetId)) return null;
  if (typeof o.amountMin !== 'string' || typeof o.amountMax !== 'string' || !regexpTest(DECIMAL_RE, o.amountMin) || !regexpTest(DECIMAL_RE, o.amountMax)) return null;
  if (BigIntCtor(o.amountMin) > BigIntCtor(o.amountMax)) return null;
  if (typeof o.currency !== 'string' || !regexpTest(CURRENCY_RE, o.currency)) return null;
  if (typeof o.railClass !== 'string' || !setHas(RAIL_CLASS_SET, o.railClass)) return null;
  if (typeof o.expiresAtSeconds !== 'string' || !regexpTest(SECONDS_RE, o.expiresAtSeconds)) return null;
  return ObjectFreeze({ app: 'p2p-offramp', v: 1, orderId: o.orderId, revision: o.revision, networkId: o.networkId, assetId: o.assetId,
    amountMin: o.amountMin, amountMax: o.amountMax, currency: o.currency, railClass: o.railClass as RailClass, expiresAtSeconds: o.expiresAtSeconds, maker: o.maker });
}
/** Canonical serialization (fixed key order) so what a user previews is exactly what is signed. */
export function serializeAd(ad: PublicAdV1): string {
  const rec = ownData(ad, AD_KEYS);
  if (rec === null) throw new ErrorCtor('INVALID_AD');
  let out = '{';
  for (let i = 0; i < AD_KEYS.length; i++) {
    const key = AD_KEYS[i]!;
    const val = rec[key];
    if (i > 0) out += ',';
    out += quoteJsonString(key) + ':';
    if (typeof val === 'string') {
      out += quoteJsonString(val);
    } else if (typeof val === 'number' && NumberIsSafeInteger(val) && !ObjectIs(val, -0)) {
      out += StringCtor(val);
    } else {
      throw new ErrorCtor('INVALID_AD');
    }
  }
  return out + '}';
}
export function adTags(ad: PublicAdV1): string[][] {
  const t0: string[] = []; defineElement(t0, 0, 'd'); defineElement(t0, 1, AD_D_PREFIX + ad.orderId);
  const t1: string[] = []; defineElement(t1, 0, 't'); defineElement(t1, 1, AD_TOPIC);
  const t2: string[] = []; defineElement(t2, 0, 'expiration'); defineElement(t2, 1, ad.expiresAtSeconds);
  const tags: string[][] = [];
  defineElement(tags, 0, t0); defineElement(tags, 1, t1); defineElement(tags, 2, t2);
  return tags;
}
/** Snapshot injected object values without executing accessors. Foreign reflection traps are invalid input. */
function ownData(input: unknown, keys: readonly string[]): Record<string, unknown> | null {
  try {
    if (typeof input !== 'object' || input === null || ArrayIsArray(input)) return null;
    const proto = ObjectGetPrototypeOf(input);
    if (proto !== ObjectPrototype && proto !== null) return null;
    const allowed = new NativeSet<string>();
    for (let i = 0; i < keys.length; i++) setAdd(allowed, keys[i]!);
    const own = ReflectOwnKeys(input);
    if (own.length !== keys.length) return null;
    for (let i = 0; i < own.length; i++) {
      const kd = ObjectGetOwnPropertyDescriptor(own, i);
      if (!kd || !ObjectHasOwn(kd, 'value') || typeof kd.value !== 'string' || !setHas(allowed, kd.value)) return null;
    }
    const result = ObjectCreate(null) as Record<string, unknown>;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const descriptor = ObjectGetOwnPropertyDescriptor(input, key);
      if (!descriptor || descriptor.enumerable !== true || !ObjectHasOwn(descriptor, 'value')) return null;
      ObjectDefineProperty(result, key, dataDescriptor(descriptor.value));
    }
    return result;
  } catch { return null; }
}
function dataArray(input: unknown, length: number): readonly unknown[] | null {
  try {
    if (!ArrayIsArray(input) || ObjectGetPrototypeOf(input) !== ArrayPrototype) return null;
    const lenDesc = ObjectGetOwnPropertyDescriptor(input, 'length');
    if (!lenDesc || !ObjectHasOwn(lenDesc, 'value') || lenDesc.value !== length || ObjectIs(lenDesc.value, -0)) return null;
    if (ReflectOwnKeys(input).length !== length + 1) return null;
    const result: unknown[] = [];
    for (let index = 0; index < length; index++) {
      const descriptor = ObjectGetOwnPropertyDescriptor(input, index);
      if (!descriptor || descriptor.enumerable !== true || !ObjectHasOwn(descriptor, 'value')) return null;
      defineElement(result, index, descriptor.value);
    }
    return result;
  } catch { return null; }
}
function readOwnField(input: object, key: string): { ok: true; value: unknown } | { ok: false } {
  try {
    const d = ObjectGetOwnPropertyDescriptor(input, key);
    if (!d || d.enumerable !== true || !ObjectHasOwn(d, 'value')) return { ok: false };
    return { ok: true, value: d.value };
  } catch { return { ok: false }; }
}
function indexedStrictArray(input: unknown, minLength: number, maxLength: number): readonly unknown[] | null {
  try {
    if (!ArrayIsArray(input) || ObjectGetPrototypeOf(input) !== ArrayPrototype) return null;
    const lenDesc = ObjectGetOwnPropertyDescriptor(input, 'length');
    if (!lenDesc || !ObjectHasOwn(lenDesc, 'value') || typeof lenDesc.value !== 'number' || !NumberIsSafeInteger(lenDesc.value) || ObjectIs(lenDesc.value, -0)) return null;
    const len = lenDesc.value;
    if (len < minLength || len > maxLength) return null;
    if (ReflectOwnKeys(input).length !== len + 1) return null;
    const result: unknown[] = [];
    for (let index = 0; index < len; index++) {
      const descriptor = ObjectGetOwnPropertyDescriptor(input, index);
      if (!descriptor || descriptor.enumerable !== true || !ObjectHasOwn(descriptor, 'value')) return null;
      defineElement(result, index, descriptor.value);
    }
    return result;
  } catch { return null; }
}
function parseStrictEvent(input: unknown): NostrEvent | null {
  try {
    const raw = ownData(input, EVENT_KEYS);
    if (raw === null) return null;
    const id = raw.id, pubkey = raw.pubkey, createdAt = raw.created_at, kind = raw.kind, tagsVal = raw.tags, content = raw.content, sig = raw.sig;
    if (!isStrictHex64(id) || !isStrictHex64(pubkey) || !isStrictHex128(sig)) return null;
    if (!isNonNegativeSafeInt(createdAt) || createdAt > 0xffffffff) return null;
    if (!isNonNegativeSafeInt(kind) || kind > 65_535) return null;
    if (typeof content !== 'string' || !withinStrictBytes(content, MAX_EVENT_BYTES)) return null;
    const captured = indexedStrictArray(tagsVal, 0, MAX_EVENT_TAGS);
    if (captured === null) return null;
    const outTags: (readonly string[])[] = [];
    for (let i = 0; i < captured.length; i++) {
      const capturedItems = indexedStrictArray(captured[i], 1, MAX_TAG_ITEMS);
      if (capturedItems === null) return null;
      const items: string[] = [];
      for (let j = 0; j < capturedItems.length; j++) {
        const item = capturedItems[j];
        if (typeof item !== 'string' || !withinStrictBytes(item, MAX_TAG_ITEM_BYTES)) return null;
        defineElement(items, j, item);
      }
      defineElement(outTags, i, ObjectFreeze(items));
    }
    return ObjectFreeze({ id, pubkey, created_at: createdAt, kind, tags: ObjectFreeze(outTags), content, sig });
  } catch { return null; }
}
function tagsEqual(actual: readonly (readonly string[])[], expected: readonly (readonly string[])[]): boolean {
  if (actual.length !== expected.length) return false;
  for (let i = 0; i < expected.length; i++) {
    const a = actual[i], b = expected[i];
    if (!a || !b || a.length !== b.length) return false;
    for (let j = 0; j < b.length; j++) if (a[j] !== b[j]) return false;
  }
  return true;
}
/** Build and sign an advertisement. Capture public fields before awaits and bind the maker to the actual signer. */
export async function createAdEvent(crypto: Pick<EventCrypto, 'signEvent'>, ad: PublicAdV1, createdAt: number): Promise<NostrEvent> {
  if (!crypto || typeof crypto !== 'object') throw new ErrorCtor('INVALID_AD');
  let signEvent: unknown;
  try { signEvent = crypto.signEvent; } catch { throw new ErrorCtor('INVALID_AD'); }
  if (typeof signEvent !== 'function') throw new ErrorCtor('INVALID_AD');
  const fields = ownData(ad, AD_KEYS);
  if (fields === null) throw new ErrorCtor('INVALID_AD');
  for (let i = 0; i < AD_KEYS.length; i++) {
    const v = fields[AD_KEYS[i]!];
    if (typeof v !== 'string' && typeof v !== 'number') throw new ErrorCtor('INVALID_AD');
  }
  const content = serializeAd(fields as unknown as PublicAdV1);
  const captured = parseAdContent(content);
  if (captured === null) throw new ErrorCtor('INVALID_AD');
  const expires = parseUnsignedSafeIntString(captured.expiresAtSeconds);
  if (!isNonNegativeSafeInt(createdAt) || expires <= createdAt || expires - createdAt > MAX_AD_LIFETIME_SECONDS) throw new ErrorCtor('INVALID_AD');
  const expectedTags = adTags(captured);
  const tagsForSigner = adTags(captured);
  const signed = await ReflectApply(signEvent as EventCrypto['signEvent'], crypto, [{ kind: AD_KIND, created_at: createdAt, tags: tagsForSigner, content }]);
  const raw = ownData(signed, EVENT_KEYS);
  const rawTags = raw === null ? null : dataArray(raw.tags, 3);
  let tags: (readonly unknown[])[] | null = null;
  if (rawTags !== null) {
    tags = [];
    for (let i = 0; i < 3; i++) {
      const row = dataArray(rawTags[i], 2);
      if (row === null) { tags = null; break; }
      defineElement(tags, i, row);
    }
  }
  const candidate = raw !== null && tags !== null ? ObjectCreate(null) as Record<string, unknown> : null;
  if (candidate !== null && raw !== null && tags !== null) {
    for (let i = 0; i < EVENT_KEYS.length; i++) {
      const k = EVENT_KEYS[i]!;
      ObjectDefineProperty(candidate, k, dataDescriptor(k === 'tags' ? tags : raw[k]));
    }
  }
  const parsed = candidate === null ? null : parseStrictEvent(candidate);
  if (parsed === null || parsed.pubkey !== captured.maker || parsed.content !== content || parsed.kind !== AD_KIND ||
      !ObjectIs(parsed.created_at, createdAt) || !tagsEqual(parsed.tags, expectedTags)) throw new ErrorCtor('INVALID_AD');
  return parsed;
}
/**
 * NIP-09 deletion request for one order. Best effort only: relays MAY ignore it, other observers may already hold or
 * replay the ad, and it never retracts data. The receiver-side order book also honours it only for the same author.
 */
export async function createDeletionEvent(crypto: Pick<EventCrypto, 'signEvent'>, author: string, orderId: string, createdAt: number): Promise<NostrEvent> {
  if (!crypto || typeof crypto !== 'object') throw new ErrorCtor('INVALID_AD');
  let signEvent: unknown;
  try { signEvent = crypto.signEvent; } catch { throw new ErrorCtor('INVALID_AD'); }
  if (typeof signEvent !== 'function') throw new ErrorCtor('INVALID_AD');
  if (!isStrictHex64(author) || !isStrictHex64(orderId) || !isNonNegativeSafeInt(createdAt)) throw new ErrorCtor('INVALID_AD');
  const t0: string[] = []; defineElement(t0, 0, 'a'); defineElement(t0, 1, `${AD_KIND}:${author}:${AD_D_PREFIX}${orderId}`);
  const t1: string[] = []; defineElement(t1, 0, 'k'); defineElement(t1, 1, StringCtor(AD_KIND));
  const tags: string[][] = []; defineElement(tags, 0, t0); defineElement(tags, 1, t1);
  return ReflectApply(signEvent as EventCrypto['signEvent'], crypto, [{ kind: DELETION_KIND, created_at: createdAt, tags, content: '' }]);
}
/**
 * Structural, time and semantic validation of an advertisement event. Signature/id verification is the caller's job and
 * happens first (the pool verifies every delivered event; the order book re-verifies when given a verifier).
 */
export function validateAdEvent(event: NostrEvent, nowSeconds: number): { ok: true; value: VerifiedAd } | { ok: false; reason: AdRejection } {
  const bad = (reason: AdRejection) => ({ ok: false, reason }) as const;
  try {
    // A broken caller clock must not make an expired or future ad appear actionable.
    if (!isNonNegativeSafeInt(nowSeconds)) return bad('INVALID');
    if (typeof event !== 'object' || event === null || ArrayIsArray(event)) return bad('INVALID');
    const kindF = readOwnField(event, 'kind');
    const tagsF = readOwnField(event, 'tags');
    const contentF = readOwnField(event, 'content');
    const pubkeyF = readOwnField(event, 'pubkey');
    const createdAtF = readOwnField(event, 'created_at');
    const idF = readOwnField(event, 'id');
    if (!kindF.ok || !tagsF.ok || !contentF.ok || !pubkeyF.ok || !createdAtF.ok || !idF.ok) return bad('INVALID');
    if (kindF.value !== AD_KIND || !isStrictHex64(pubkeyF.value) || !isStrictHex64(idF.value) || !isNonNegativeSafeInt(createdAtF.value) || typeof contentF.value !== 'string') {
      return bad('INVALID');
    }
    const rawTags = dataArray(tagsF.value, 3);
    if (rawTags === null) return bad('INVALID');
    const d = dataArray(rawTags[0], 2);
    const t = dataArray(rawTags[1], 2);
    const x = dataArray(rawTags[2], 2);
    if (d === null || t === null || x === null || d[0] !== 'd' || t[0] !== 't' || x[0] !== 'expiration' || t[1] !== AD_TOPIC) return bad('INVALID');
    const ad = parseAdContent(contentF.value);
    if (ad === null || ad.maker !== pubkeyF.value || d[1] !== AD_D_PREFIX + ad.orderId || x[1] !== ad.expiresAtSeconds) return bad('INVALID');
    const expires = parseUnsignedSafeIntString(ad.expiresAtSeconds);
    const createdAt = createdAtF.value;
    if (expires <= createdAt || expires - createdAt > MAX_AD_LIFETIME_SECONDS) return bad('LIFETIME');
    if (createdAt > nowSeconds + MAX_FUTURE_SKEW_SECONDS) return bad('FUTURE');
    if (nowSeconds >= expires) return bad('EXPIRED');
    return { ok: true, value: ObjectFreeze({ authority: 'relay-discovery-only', key: adKey(pubkeyF.value, ad.orderId), eventId: idF.value, author: pubkeyF.value, createdAt, ad }) };
  } catch { return bad('INVALID'); }
}
/** Parse a deletion request; returns the targeted ad key and its created_at bound, or null. Only same-author targets count. */
export function parseDeletion(event: NostrEvent): { key: string; createdAt: number } | null {
  try {
    if (typeof event !== 'object' || event === null || ArrayIsArray(event)) return null;
    const kindF = readOwnField(event, 'kind');
    const createdAtF = readOwnField(event, 'created_at');
    const contentF = readOwnField(event, 'content');
    const tagsF = readOwnField(event, 'tags');
    const pubkeyF = readOwnField(event, 'pubkey');
    if (!kindF.ok || !createdAtF.ok || !contentF.ok || !tagsF.ok || !pubkeyF.ok) return null;
    if (kindF.value !== DELETION_KIND || !isNonNegativeSafeInt(createdAtF.value) || !isStrictHex64(pubkeyF.value)) return null;
    if (typeof contentF.value !== 'string' || contentF.value.length > 256 || utf8ByteLength(contentF.value) > 256) return null;
    const rawTags = dataArray(tagsF.value, 2);
    if (rawTags === null) return null;
    const tag0 = dataArray(rawTags[0], 2);
    const tag1 = dataArray(rawTags[1], 2);
    if (tag0 === null || tag1 === null) return null;
    let aTag: readonly unknown[] | null = null;
    let kTag: readonly unknown[] | null = null;
    if (tag0[0] === 'a' && tag1[0] === 'k') { aTag = tag0; kTag = tag1; }
    else if (tag0[0] === 'k' && tag1[0] === 'a') { kTag = tag0; aTag = tag1; }
    else return null;
    if (typeof aTag[1] !== 'string' || kTag[1] !== StringCtor(AD_KIND)) return null;
    const match = regexpExec(DELETION_A_TAG_RE, aTag[1]);
    if (match === null || match[1] !== pubkeyF.value) return null;
    return { key: adKey(match[1] as string, match[2] as string), createdAt: createdAtF.value };
  } catch { return null; }
}

export type IngestResult = 'accepted' | 'replaced' | 'duplicate' | 'stale-revision' | 'conflict' | 'deleted' | 'invalid' | 'expired' | 'clock-unknown';
export type RevalidateResult =
  | { readonly ok: true; readonly ad: VerifiedAd }
  | { readonly ok: false; readonly reason: 'unknown' | 'clock-unknown' | 'expired' | 'conflict' | 'deleted' };
export interface OrderBookOptions {
  /** Trusted configured clock in unix seconds; null means freshness is unknown and nothing is actionable. */
  readonly nowSeconds: () => number | null;
  /** Optional: re-verify id/signature on ingest (defence in depth; the pool already verifies). */
  readonly verifier?: Pick<EventCrypto, 'verifyEvent'>;
  readonly maxOrders?: number;
}
interface Entry { current: VerifiedAd; conflicting: Set<string>; }
interface Tombstone { readonly createdAt: number; minRevision: number; }
interface BoundedAuthorMap<V> {
  get(key: string): V | undefined;
  set(author: string, key: string, value: V): void;
}
/**
 * Bounded map whose eviction targets the oldest entry of the author holding the most slots.
 * Isolates single-author and concentrated multi-key floods up to MAX_TOMBSTONES distinct pubkeys,
 * after which permissionless Sybil keys hit the pigeonhole capacity bound.
 */
function createBoundedAuthorMap<V>(maxSize: number): BoundedAuthorMap<V> {
  const entries = new NativeMap<string, { readonly author: string; value: V }>();
  const byAuthor = new NativeMap<string, Set<string>>();
  return {
    get(key) { return mapGet(entries, key)?.value; },
    set(author, key, value) {
      const prior = mapGet(entries, key);
      if (prior !== undefined && prior.author !== author) {
        const oldKeys = mapGet(byAuthor, prior.author);
        if (oldKeys) {
          setDelete(oldKeys, key);
          if ((ReflectApply(setSizeGet, oldKeys, []) as number) === 0) mapDelete(byAuthor, prior.author);
        }
      }
      mapDelete(entries, key);
      mapSet(entries, key, { author, value });
      let authorKeys = mapGet(byAuthor, author);
      if (authorKeys === undefined) {
        authorKeys = new NativeSet<string>();
        mapSet(byAuthor, author, authorKeys);
      }
      setDelete(authorKeys, key);
      setAdd(authorKeys, key);
      if ((ReflectApply(mapSizeGet, entries, []) as number) > maxSize) {
        let maxCount = 0;
        mapForEach(byAuthor, (keys) => {
          const count = ReflectApply(setSizeGet, keys, []) as number;
          if (count > maxCount) maxCount = count;
        });
        let victimKey: string | undefined;
        let victimAuthor: string | undefined;
        mapForEach(entries, (item, candidateKey) => {
          if (victimKey !== undefined) return;
          const keys = mapGet(byAuthor, item.author);
          if (keys !== undefined && (ReflectApply(setSizeGet, keys, []) as number) === maxCount) {
            victimKey = candidateKey;
            victimAuthor = item.author;
          }
        });
        if (victimKey !== undefined && victimAuthor !== undefined) {
          mapDelete(entries, victimKey);
          const keys = mapGet(byAuthor, victimAuthor);
          if (keys !== undefined) {
            setDelete(keys, victimKey);
            if ((ReflectApply(setSizeGet, keys, []) as number) === 0) mapDelete(byAuthor, victimAuthor);
          }
        }
      }
    },
  };
}
export interface OrderBook {
  ingest(event: unknown): IngestResult;
  /** Re-run expiry/conflict/deletion checks. MUST be called immediately before any negotiation step. */
  revalidate(key: string): RevalidateResult;
  /** Actionable ads, deterministic order: amountMin ascending, ties by event id. */
  list(): readonly VerifiedAd[];
  readonly size: number;
}
function compareVerifiedAds(a: VerifiedAd, b: VerifiedAd): number {
  const x = BigIntCtor(a.ad.amountMin), y = BigIntCtor(b.ad.amountMin);
  return x < y ? -1 : x > y ? 1 : a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0;
}
function sortVerifiedAds(items: Record<number, VerifiedAd>, length: number): void {
  const siftDown = (start: number, end: number): void => {
    let root = start;
    while (root * 2 + 1 <= end) {
      let child = root * 2 + 1;
      let swap = root;
      if (compareVerifiedAds(items[swap]!, items[child]!) < 0) swap = child;
      if (child + 1 <= end && compareVerifiedAds(items[swap]!, items[child + 1]!) < 0) swap = child + 1;
      if (swap === root) return;
      const tmp = items[root]!;
      items[root] = items[swap]!;
      items[swap] = tmp;
      root = swap;
    }
  };
  for (let start = (length - 2) >>> 1; start >= 0; start--) siftDown(start, length - 1);
  for (let end = length - 1; end > 0; end--) {
    const tmp = items[end]!;
    items[end] = items[0]!;
    items[0] = tmp;
    siftDown(0, end - 1);
  }
}
export function createOrderBook(options: OrderBookOptions): OrderBook {
  let maxOrders: unknown = MAX_RETAINED_ORDERS;
  let nowSecondsFn: (() => number | null) | null = null;
  let requireVerifier = false;
  let verifierObj: Pick<EventCrypto, 'verifyEvent'> | undefined;
  let verifyEventFn: EventCrypto['verifyEvent'] | undefined;
  try {
    if (typeof options !== 'object' || options === null || ArrayIsArray(options)) {
      throw new RangeErrorCtor('INVALID_ORDER_BOOK_CAPACITY');
    }
    const proto = ObjectGetPrototypeOf(options);
    if (proto !== ObjectPrototype && proto !== null) {
      throw new RangeErrorCtor('INVALID_ORDER_BOOK_CAPACITY');
    }
    const maxOrdersDesc = ObjectGetOwnPropertyDescriptor(options, 'maxOrders');
    if (maxOrdersDesc !== undefined) {
      if (maxOrdersDesc.enumerable !== true || !ObjectHasOwn(maxOrdersDesc, 'value')) {
        throw new RangeErrorCtor('INVALID_ORDER_BOOK_CAPACITY');
      }
      if (maxOrdersDesc.value !== undefined) maxOrders = maxOrdersDesc.value;
    }
    // Nonfinite, fractional, zero and over-cap options must never bypass eviction.
    if (typeof maxOrders !== 'number' || !NumberIsSafeInteger(maxOrders) || ObjectIs(maxOrders, -0) || maxOrders < 1 || maxOrders > MAX_RETAINED_ORDERS) {
      throw new RangeErrorCtor('INVALID_ORDER_BOOK_CAPACITY');
    }
    const nowSecondsDesc = ObjectGetOwnPropertyDescriptor(options, 'nowSeconds');
    nowSecondsFn = nowSecondsDesc && nowSecondsDesc.enumerable === true && ObjectHasOwn(nowSecondsDesc, 'value') && typeof nowSecondsDesc.value === 'function'
      ? nowSecondsDesc.value as () => number | null
      : null;
    const verifierDesc = ObjectGetOwnPropertyDescriptor(options, 'verifier');
    if (verifierDesc !== undefined) {
      if (verifierDesc.enumerable !== true || !ObjectHasOwn(verifierDesc, 'value')) {
        requireVerifier = true;
      } else if (verifierDesc.value !== undefined) {
        requireVerifier = true;
        const candidate = verifierDesc.value;
        if (typeof candidate === 'object' && candidate !== null) {
          try {
            const fn = (candidate as Pick<EventCrypto, 'verifyEvent'>).verifyEvent;
            if (typeof fn === 'function') {
              verifierObj = candidate as Pick<EventCrypto, 'verifyEvent'>;
              verifyEventFn = fn;
            }
          } catch { /* Fail closed with verifyEventFn = undefined. */ }
        }
      }
    }
  } catch {
    throw new RangeErrorCtor('INVALID_ORDER_BOOK_CAPACITY');
  }
  const capturedMaxOrders = maxOrders as number;
  const entries = new NativeMap<string, Entry>();
  const tombstones = createBoundedAuthorMap<Tombstone>(MAX_TOMBSTONES);
  const retiredRevisions = createBoundedAuthorMap<number>(MAX_TOMBSTONES);
  const now = (): number | null => {
    if (nowSecondsFn === null) return null;
    try {
      const v = ReflectApply(nowSecondsFn, undefined, []);
      return isNonNegativeSafeInt(v) ? v : null;
    } catch { return null; }
  };
  const retireEntry = (key: string, entry: Entry, deleted = false): void => {
    const conflicts = ReflectApply(setSizeGet, entry.conflicting, []) as number;
    const floor = deleted || conflicts > 0 ? entry.current.ad.revision + 1 : entry.current.ad.revision;
    if (floor > (retiredRevisions.get(key) ?? 0)) retiredRevisions.set(entry.current.author, key, floor);
    const tomb = tombstones.get(key);
    if (tomb !== undefined && floor > tomb.minRevision) tomb.minRevision = floor;
  };
  const sweep = (t: number): void => {
    const expiredKeys = ObjectCreate(null) as Record<number, string>;
    let expiredCount = 0;
    mapForEach(entries, (e, key) => {
      if (t >= parseUnsignedSafeIntString(e.current.ad.expiresAtSeconds)) {
        expiredKeys[expiredCount++] = key;
      }
    });
    for (let i = 0; i < expiredCount; i++) {
      const key = expiredKeys[i]!;
      const e = mapGet(entries, key);
      if (e !== undefined) {
        retireEntry(key, e);
        mapDelete(entries, key);
      }
    }
  };
  const evict = (): void => {
    let victim: string | undefined;
    let soonest = POSITIVE_INFINITY;
    mapForEach(entries, (e, key) => {
      const x = parseUnsignedSafeIntString(e.current.ad.expiresAtSeconds);
      if (x < soonest) { soonest = x; victim = key; }
    });
    if (victim !== undefined) {
      const e = mapGet(entries, victim);
      if (e) retireEntry(victim, e);
      mapDelete(entries, victim);
    }
  };
  function ingestDeletion(event: NostrEvent): IngestResult {
    const target = parseDeletion(event); if (target === null) return 'invalid';
    const entry = mapGet(entries, target.key);
    let minRevision = retiredRevisions.get(target.key) ?? 0;
    if (entry && entry.current.createdAt <= target.createdAt) {
      const entryFloor = entry.current.ad.revision + 1;
      if (entryFloor > minRevision) minRevision = entryFloor;
      mapDelete(entries, target.key);
    }
    const prior = tombstones.get(target.key);
    const nextMinRevision = MathMax(prior?.minRevision ?? 0, minRevision);
    if (prior === undefined || target.createdAt > prior.createdAt) {
      tombstones.set(event.pubkey, target.key, { createdAt: target.createdAt, minRevision: nextMinRevision });
    } else if (nextMinRevision > prior.minRevision) {
      prior.minRevision = nextMinRevision;
    }
    if (nextMinRevision > (retiredRevisions.get(target.key) ?? 0)) retiredRevisions.set(event.pubkey, target.key, nextMinRevision);
    return 'accepted';
  }
  return {
    get size() { return ReflectApply(mapSizeGet, entries, []) as number; },
    ingest(input) {
      const event = parseStrictEvent(input); if (event === null) return 'invalid';
      const t = now(); if (t === null) return 'clock-unknown';
      if (requireVerifier) {
        if (verifyEventFn === undefined) return 'invalid';
        try { if (ReflectApply(verifyEventFn, verifierObj!, [event]) !== true) return 'invalid'; } catch { return 'invalid'; }
      }
      if (event.kind === DELETION_KIND) return ingestDeletion(event);
      const checked = validateAdEvent(event, t);
      if (!checked.ok) return checked.reason === 'EXPIRED' ? 'expired' : 'invalid';
      const ad = checked.value;
      const tomb = tombstones.get(ad.key);
      if (tomb !== undefined && ad.createdAt <= tomb.createdAt) {
        if (mapHas(entries, ad.key)) sweep(t);
        const existing = mapGet(entries, ad.key);
        const raiseFloor = (floor: number): void => {
          if (floor > tomb.minRevision) tomb.minRevision = floor;
          if (floor > (retiredRevisions.get(ad.key) ?? 0)) retiredRevisions.set(ad.author, ad.key, floor);
        };
        if (existing) {
          const existingConflicts = ReflectApply(setSizeGet, existing.conflicting, []) as number;
          if (ad.ad.revision > existing.current.ad.revision) {
            const floor = MathMax(ad.ad.revision + 1, existingConflicts > 0 ? existing.current.ad.revision + 1 : existing.current.ad.revision);
            mapDelete(entries, ad.key);
            raiseFloor(floor);
            return 'deleted';
          }
          if (ad.ad.revision === existing.current.ad.revision) {
            if (ad.eventId === existing.current.eventId || setHas(existing.conflicting, ad.eventId)) return 'duplicate';
            if (existingConflicts < 8) setAdd(existing.conflicting, ad.eventId);
            raiseFloor(existing.current.ad.revision + 1);
            return 'conflict';
          }
          raiseFloor(ad.ad.revision + 1);
          return 'deleted';
        }
        raiseFloor(ad.ad.revision + 1);
        return 'deleted';
      }
      sweep(t);
      const existing = mapGet(entries, ad.key);
      if (existing) {
        const rev = existing.current.ad.revision;
        if (ad.ad.revision < rev) return 'stale-revision';
        if (ad.ad.revision === rev) {
          if (ad.eventId === existing.current.eventId || setHas(existing.conflicting, ad.eventId)) return 'duplicate';
          if ((ReflectApply(setSizeGet, existing.conflicting, []) as number) < 8) setAdd(existing.conflicting, ad.eventId);
          return 'conflict';
        }
        mapSet(entries, ad.key, { current: ad, conflicting: new NativeSet() });
        if (tomb !== undefined && ad.ad.revision > tomb.minRevision) tomb.minRevision = ad.ad.revision;
        return 'replaced';
      }
      const floor = MathMax(tomb?.minRevision ?? 0, retiredRevisions.get(ad.key) ?? 0);
      if (ad.ad.revision < floor) return 'stale-revision';
      if ((ReflectApply(mapSizeGet, entries, []) as number) >= capturedMaxOrders) evict();
      mapSet(entries, ad.key, { current: ad, conflicting: new NativeSet() });
      if (tomb !== undefined && ad.ad.revision > tomb.minRevision) tomb.minRevision = ad.ad.revision;
      return 'accepted';
    },
    revalidate(key) {
      const t = now(); if (t === null) return { ok: false, reason: 'clock-unknown' };
      const entry = mapGet(entries, key); if (!entry) return { ok: false, reason: 'unknown' };
      const tomb = tombstones.get(key);
      if (tomb !== undefined && entry.current.createdAt <= tomb.createdAt) { retireEntry(key, entry, true); mapDelete(entries, key); return { ok: false, reason: 'deleted' }; }
      if (t >= parseUnsignedSafeIntString(entry.current.ad.expiresAtSeconds)) { retireEntry(key, entry); mapDelete(entries, key); return { ok: false, reason: 'expired' }; }
      if ((ReflectApply(setSizeGet, entry.conflicting, []) as number) > 0) return { ok: false, reason: 'conflict' };
      return { ok: true, ad: entry.current };
    },
    list() {
      const t = now(); if (t === null) return ObjectFreeze([]);
      sweep(t);
      const buf = ObjectCreate(null) as Record<number, VerifiedAd>;
      let count = 0;
      mapForEach(entries, (e) => {
        if ((ReflectApply(setSizeGet, e.conflicting, []) as number) === 0) buf[count++] = e.current;
      });
      if (count > 1) sortVerifiedAds(buf, count);
      const out: VerifiedAd[] = [];
      for (let i = 0; i < count; i++) defineElement(out, i, buf[i]!);
      return ObjectFreeze(out);
    },
  };
}

