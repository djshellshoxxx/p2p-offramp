/**
 * Terms-exchange message schemas. Every message is the content of a NIP-17 kind-14 rumor (sealed and gift-wrapped by
 * packages/nostr-crypto) and is bound to the advertisement (kind 30078 address) and, once terms exist, the trade
 * (G16 termsHash). The envelope is exact-key, versioned and size-capped; unknown keys, types or versions fail closed.
 * Nothing here is authority: an accept is a negotiation statement, never funding (G08/chain observation decides).
 */
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectPrototype = Object.prototype;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const arrayIsArray = Array.isArray;
const arrayPrototype = Array.prototype;
const NativeArray = Array;
const NativeNumber = Number;
const numberIsFinite = Number.isFinite;
const numberIsSafeInteger = Number.isSafeInteger;
const numberToString = Number.prototype.toString;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringFromCharCode = String.fromCharCode;
const stringSlice = String.prototype.slice;
const NativeTypeError = TypeError;

const U64_MAX_STR = '18446744073709551615';
const HEX_DIGITS = '0123456789abcdef';
const INVALID_JSON = Symbol('INVALID_JSON');
const MAX_JSON_NODES = 4096;
const MAX_SERIALIZE_DEPTH = 16;

function charCode(text: string, index: number): number {
  return reflectApply(stringCharCodeAt, text, [index]);
}
function sliceText(text: string, start: number, end: number): string {
  return reflectApply(stringSlice, text, [start, end]);
}
function setIndex<T>(array: T[], index: number, value: T): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(array, index, desc);
}
function defineOwnData(target: Record<string, unknown>, key: string, value: unknown): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(target, key, desc);
}
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || arrayIsArray(value)) return false;
  const proto: unknown = objectGetPrototypeOf(value);
  return proto === objectPrototype || proto === null;
}
function readOwnData(target: Record<string, unknown>, key: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  const desc = objectGetOwnPropertyDescriptor(target, key);
  if (!desc || desc.enumerable !== true || !objectHasOwn(desc, 'value')) return { ok: false };
  return { ok: true, value: desc.value };
}
function exactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  try {
    if (!isPlainObject(value)) return null;
    const own = reflectOwnKeys(value);
    if (own.length !== keys.length) return null;
    const copy = objectCreate(null) as Record<string, unknown>;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const desc = objectGetOwnPropertyDescriptor(value, key);
      if (!desc || desc.enumerable !== true || !objectHasOwn(desc, 'value')) return null;
      copy[key] = desc.value;
    }
    return copy;
  } catch {
    return null;
  }
}
function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = charCode(text, i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = charCode(text, i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}
function hexNibble(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
  return -1;
}
function isLowerHexRange(text: string, start: number, length: number): boolean {
  if (start + length > text.length) return false;
  for (let i = start; i < start + length; i++) {
    const code = charCode(text, i);
    const digit = code >= 0x30 && code <= 0x39;
    const lower = code >= 0x61 && code <= 0x66;
    if (!digit && !lower) return false;
  }
  return true;
}
function isCanonicalPositiveDigits(value: unknown, maxLen: number): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLen) return false;
  const first = charCode(value, 0);
  if (first < 0x31 || first > 0x39) return false;
  for (let i = 1; i < value.length; i++) {
    const code = charCode(value, i);
    if (code < 0x30 || code > 0x39) return false;
  }
  return true;
}
function isCanonicalUint64Positive(value: unknown): value is string {
  return isCanonicalPositiveDigits(value, 20) && (value.length < 20 || value <= U64_MAX_STR);
}
function hex4(code: number): string {
  return (
    HEX_DIGITS[(code >> 12) & 0xf]! +
    HEX_DIGITS[(code >> 8) & 0xf]! +
    HEX_DIGITS[(code >> 4) & 0xf]! +
    HEX_DIGITS[code & 0xf]!
  );
}
function jsonQuote(text: string): string {
  let out = '"';
  let chunkStart = 0;
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const code = charCode(text, i);
    let escaped: string | null = null;
    if (code === 0x22) escaped = '\\"';
    else if (code === 0x5c) escaped = '\\\\';
    else if (code === 0x08) escaped = '\\b';
    else if (code === 0x0c) escaped = '\\f';
    else if (code === 0x0a) escaped = '\\n';
    else if (code === 0x0d) escaped = '\\r';
    else if (code === 0x09) escaped = '\\t';
    else if (code < 0x20) escaped = `\\u00${HEX_DIGITS[(code >> 4) & 0xf]!}${HEX_DIGITS[code & 0xf]!}`;
    else if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < len) {
        const next = charCode(text, i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          i++;
          continue;
        }
      }
      escaped = `\\u${hex4(code)}`;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      escaped = `\\u${hex4(code)}`;
    }
    if (escaped !== null) {
      if (i > chunkStart) out += sliceText(text, chunkStart, i);
      out += escaped;
      chunkStart = i + 1;
    }
  }
  if (chunkStart < len) out += sliceText(text, chunkStart, len);
  return `${out}"`;
}
function serializeJsonValue(value: unknown, depth: number, budget: { nodes: number }): string {
  if (depth > MAX_SERIALIZE_DEPTH || ++budget.nodes > MAX_JSON_NODES) throw new NativeTypeError('INVALID_ENVELOPE');
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'boolean') return value ? 'true' : 'false';
  if (kind === 'number') {
    if (!numberIsFinite(value as number)) throw new NativeTypeError('INVALID_ENVELOPE');
    return value === 0 ? '0' : reflectApply(numberToString, value as number, []);
  }
  if (kind === 'string') return jsonQuote(value as string);
  if (kind !== 'object') throw new NativeTypeError('INVALID_ENVELOPE');
  if (arrayIsArray(value)) {
    if (objectGetPrototypeOf(value) !== arrayPrototype) throw new NativeTypeError('INVALID_ENVELOPE');
    const lenDesc = objectGetOwnPropertyDescriptor(value, 'length');
    const len = lenDesc && objectHasOwn(lenDesc, 'value') ? lenDesc.value : -1;
    if (typeof len !== 'number' || !numberIsSafeInteger(len) || len < 0 || len > MAX_JSON_NODES) {
      throw new NativeTypeError('INVALID_ENVELOPE');
    }
    if (reflectOwnKeys(value).length !== len + 1) throw new NativeTypeError('INVALID_ENVELOPE');
    let out = '[';
    for (let i = 0; i < len; i++) {
      const desc = objectGetOwnPropertyDescriptor(value, i);
      if (!desc || desc.enumerable !== true || !objectHasOwn(desc, 'value')) {
        throw new NativeTypeError('INVALID_ENVELOPE');
      }
      if (i > 0) out += ',';
      out += serializeJsonValue(desc.value, depth + 1, budget);
    }
    return `${out}]`;
  }
  if (!isPlainObject(value)) throw new NativeTypeError('INVALID_ENVELOPE');
  const keys = reflectOwnKeys(value);
  if (keys.length > MAX_JSON_NODES) throw new NativeTypeError('INVALID_ENVELOPE');
  let out = '{';
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (typeof key !== 'string') throw new NativeTypeError('INVALID_ENVELOPE');
    const desc = objectGetOwnPropertyDescriptor(value, key);
    if (!desc || desc.enumerable !== true || !objectHasOwn(desc, 'value')) {
      throw new NativeTypeError('INVALID_ENVELOPE');
    }
    if (i > 0) out += ',';
    out += `${jsonQuote(key)}:${serializeJsonValue(desc.value, depth + 1, budget)}`;
  }
  return `${out}}`;
}
function parseStrictJson(text: unknown, maxBytes: number, maxDepth: number): unknown {
  if (typeof text !== 'string' || text.length > maxBytes || utf8ByteLength(text) > maxBytes) return INVALID_JSON;
  const len = text.length;
  let index = 0;
  let nodes = 0;
  const skipSpace = (): void => {
    while (index < len) {
      const c = charCode(text, index);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) index++;
      else break;
    }
  };
  const readString = (): string | typeof INVALID_JSON => {
    index++;
    let out = '';
    let chunkStart = index;
    while (index < len) {
      const c = charCode(text, index);
      if (c < 0x20) return INVALID_JSON;
      if (c === 0x22) {
        if (index > chunkStart) out += sliceText(text, chunkStart, index);
        index++;
        return out;
      }
      if (c === 0x5c) {
        if (index > chunkStart) out += sliceText(text, chunkStart, index);
        index++;
        if (index >= len) return INVALID_JSON;
        const esc = charCode(text, index);
        if (esc === 0x22) { out += '"'; index++; }
        else if (esc === 0x5c) { out += '\\'; index++; }
        else if (esc === 0x2f) { out += '/'; index++; }
        else if (esc === 0x62) { out += '\b'; index++; }
        else if (esc === 0x66) { out += '\f'; index++; }
        else if (esc === 0x6e) { out += '\n'; index++; }
        else if (esc === 0x72) { out += '\r'; index++; }
        else if (esc === 0x74) { out += '\t'; index++; }
        else if (esc === 0x75) {
          if (index + 4 >= len) return INVALID_JSON;
          const n0 = hexNibble(charCode(text, index + 1));
          const n1 = hexNibble(charCode(text, index + 2));
          const n2 = hexNibble(charCode(text, index + 3));
          const n3 = hexNibble(charCode(text, index + 4));
          if (n0 < 0 || n1 < 0 || n2 < 0 || n3 < 0) return INVALID_JSON;
          out += stringFromCharCode((n0 << 12) | (n1 << 8) | (n2 << 4) | n3);
          index += 5;
        } else {
          return INVALID_JSON;
        }
        chunkStart = index;
        continue;
      }
      index++;
    }
    return INVALID_JSON;
  };
  const readValue = (depth: number): unknown => {
    if (++nodes > MAX_JSON_NODES) return INVALID_JSON;
    skipSpace();
    if (index >= len) return INVALID_JSON;
    const c = charCode(text, index);
    if (c === 0x7b) {
      if (depth >= maxDepth) return INVALID_JSON;
      index++;
      skipSpace();
      const out: Record<string, unknown> = {};
      if (index < len && charCode(text, index) === 0x7d) { index++; return out; }
      const seen = objectCreate(null) as Record<string, true>;
      for (;;) {
        skipSpace();
        if (index >= len || charCode(text, index) !== 0x22) return INVALID_JSON;
        const key = readString();
        if (key === INVALID_JSON || key === '__proto__' || seen[key] === true) return INVALID_JSON;
        seen[key] = true;
        skipSpace();
        if (index >= len || charCode(text, index) !== 0x3a) return INVALID_JSON;
        index++;
        const val = readValue(depth + 1);
        if (val === INVALID_JSON) return INVALID_JSON;
        defineOwnData(out, key, val);
        skipSpace();
        if (index < len && charCode(text, index) === 0x2c) { index++; continue; }
        if (index < len && charCode(text, index) === 0x7d) { index++; return out; }
        return INVALID_JSON;
      }
    }
    if (c === 0x5b) {
      if (depth >= maxDepth) return INVALID_JSON;
      index++;
      skipSpace();
      const out: unknown[] = new NativeArray();
      if (index < len && charCode(text, index) === 0x5d) { index++; return out; }
      let outLen = 0;
      for (;;) {
        const val = readValue(depth + 1);
        if (val === INVALID_JSON) return INVALID_JSON;
        setIndex(out, outLen++, val);
        skipSpace();
        if (index < len && charCode(text, index) === 0x2c) { index++; continue; }
        if (index < len && charCode(text, index) === 0x5d) { index++; return out; }
        return INVALID_JSON;
      }
    }
    if (c === 0x22) return readString();
    if (c === 0x74) {
      if (index + 4 <= len && sliceText(text, index, index + 4) === 'true') { index += 4; return true; }
      return INVALID_JSON;
    }
    if (c === 0x66) {
      if (index + 5 <= len && sliceText(text, index, index + 5) === 'false') { index += 5; return false; }
      return INVALID_JSON;
    }
    if (c === 0x6e) {
      if (index + 4 <= len && sliceText(text, index, index + 4) === 'null') { index += 4; return null; }
      return INVALID_JSON;
    }
    if (c === 0x2d || (c >= 0x30 && c <= 0x39)) {
      const start = index;
      if (c === 0x2d) index++;
      if (index >= len) return INVALID_JSON;
      const first = charCode(text, index);
      if (first === 0x30) {
        index++;
      } else if (first >= 0x31 && first <= 0x39) {
        index++;
        while (index < len) {
          const d = charCode(text, index);
          if (d >= 0x30 && d <= 0x39) index++;
          else break;
        }
      } else {
        return INVALID_JSON;
      }
      if (index < len && charCode(text, index) === 0x2e) {
        index++;
        const fracStart = index;
        while (index < len) {
          const d = charCode(text, index);
          if (d >= 0x30 && d <= 0x39) index++;
          else break;
        }
        if (index === fracStart) return INVALID_JSON;
      }
      if (index < len) {
        const exp = charCode(text, index);
        if (exp === 0x65 || exp === 0x45) {
          index++;
          if (index < len) {
            const sign = charCode(text, index);
            if (sign === 0x2b || sign === 0x2d) index++;
          }
          const expStart = index;
          while (index < len) {
            const d = charCode(text, index);
            if (d >= 0x30 && d <= 0x39) index++;
            else break;
          }
          if (index === expStart) return INVALID_JSON;
        }
      }
      const parsed = NativeNumber(sliceText(text, start, index));
      if (!numberIsFinite(parsed)) return INVALID_JSON;
      return parsed;
    }
    return INVALID_JSON;
  };
  const result = readValue(0);
  if (result === INVALID_JSON) return INVALID_JSON;
  skipSpace();
  if (index !== len) return INVALID_JSON;
  return result;
}
function isMessageType(value: unknown): value is MessageType {
  return value === 'take-request' || value === 'terms-offer' || value === 'terms-accept' || value === 'terms-reject' || value === 'cancel';
}
function isRejectReason(value: unknown): value is RejectReason {
  return value === 'declined' || value === 'review-failed' || value === 'expired';
}
function isCancelReason(value: unknown): value is CancelReason {
  return value === 'withdrawn' || value === 'declined' || value === 'expired';
}

export const EXCHANGE_TOPIC = 'p2p-offramp-terms-request-v1';
export const LEGACY_EXCHANGE_TOPIC = 'p2p-offramp-terms-v1';
export const AD_KIND = 30078;
export const AD_D_PREFIX = 'p2p-offramp:v1:';
export const MESSAGE_TYPES = objectFreeze(['take-request', 'terms-offer', 'terms-accept', 'terms-reject', 'cancel'] as const);
export type MessageType = typeof MESSAGE_TYPES[number];
export const REJECT_REASONS = objectFreeze(['declined', 'review-failed', 'expired'] as const);
export const CANCEL_REASONS = objectFreeze(['withdrawn', 'declined', 'expired'] as const);
export type RejectReason = typeof REJECT_REASONS[number];
export type CancelReason = typeof CANCEL_REASONS[number];
/** Canonical G16 review-document bytes carried in an offer (the container is itself bounded by 64 KiB elsewhere). */
export const MAX_OFFER_TERMS_BYTES = 16_384;
/** A message must expire within this many seconds of receipt, which also bounds the replay-memory window. */
export const MAX_MESSAGE_LIFETIME_SECONDS = 3600;
export const MAX_FUTURE_SKEW_SECONDS = 120;
/** Whole envelope JSON cap (inside the NIP-17 rumor limits). */
export const MAX_ENVELOPE_BYTES = 24_576;

export interface ExchangeEnvelopeV1 {
  readonly v: 1; readonly type: MessageType;
  /** `30078:<seller pubkey>:p2p-offramp:v1:<orderId>` */
  readonly ad: string; readonly orderId: string; readonly sender: string; readonly recipient: string;
  /** Random 32-byte hex for a take, authenticated take rumor ID for a follow-up. */
  readonly nonce: string; readonly expiresAtSeconds: string;
  /** G16 evmTermsHash (hex) once terms exist; null for take-request and for a cancel before any offer. */
  readonly termsHash: string | null;
  /** Per type: take-request {buyerAddress, buyerMessagingKey}; terms-offer {terms}; terms-accept {revision}; terms-reject/cancel {reason}. */
  readonly body: Readonly<Record<string, unknown>>;
}

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
export const isHex64 = (value: unknown): value is string =>
  typeof value === 'string' && value.length === 64 && isLowerHexRange(value, 0, 64);
export const isEvmAddress = (value: unknown): value is string =>
  typeof value === 'string' && value.length === 42 && charCode(value, 0) === 0x30 && charCode(value, 1) === 0x78 &&
  isLowerHexRange(value, 2, 40) && value !== ZERO_ADDRESS;
export function adAddress(author: string, orderId: string): string {
  if (!isHex64(author) || !isHex64(orderId)) throw new NativeTypeError('INVALID_AD_ADDRESS');
  return `${AD_KIND}:${author}:${AD_D_PREFIX}${orderId}`;
}
export function parseAdAddress(value: unknown): { readonly author: string; readonly orderId: string } | null {
  if (typeof value !== 'string' || value.length !== 150) return null;
  if (sliceText(value, 0, 6) !== '30078:' || sliceText(value, 70, 86) !== ':p2p-offramp:v1:') return null;
  if (!isLowerHexRange(value, 6, 64) || !isLowerHexRange(value, 86, 64)) return null;
  const out: Record<string, unknown> = {};
  defineOwnData(out, 'author', sliceText(value, 6, 70));
  defineOwnData(out, 'orderId', sliceText(value, 86, 150));
  return objectFreeze(out) as unknown as { readonly author: string; readonly orderId: string };
}
/** The relay order book keys ads as `<author>:<d tag>`. */
export function adBookKey(author: string, orderId: string): string {
  if (!isHex64(author) || !isHex64(orderId)) throw new NativeTypeError('INVALID_AD_BOOK_KEY');
  return `${author}:${AD_D_PREFIX}${orderId}`;
}

function makeTagPair(first: string, second: string): string[] {
  const pair: string[] = new NativeArray(2);
  setIndex(pair, 0, first);
  setIndex(pair, 1, second);
  return pair;
}

/** Exact rumor tags for an envelope, in order. The receiver requires exactly these. */
export function envelopeTags(envelope: Pick<ExchangeEnvelopeV1, 'recipient' | 'ad' | 'termsHash'>,
  topic: typeof EXCHANGE_TOPIC | typeof LEGACY_EXCHANGE_TOPIC = EXCHANGE_TOPIC): string[][] {
  if (topic !== EXCHANGE_TOPIC && topic !== LEGACY_EXCHANGE_TOPIC) throw new NativeTypeError('INVALID_TOPIC');
  let recipient: string;
  let ad: string;
  let termsHash: string | null;
  try {
    if (!isPlainObject(envelope)) throw new NativeTypeError('INVALID_ENVELOPE');
    const recipientRes = readOwnData(envelope, 'recipient');
    const adRes = readOwnData(envelope, 'ad');
    const termsHashRes = readOwnData(envelope, 'termsHash');
    if (!recipientRes.ok || typeof recipientRes.value !== 'string' || !adRes.ok || typeof adRes.value !== 'string' ||
        !termsHashRes.ok || (termsHashRes.value !== null && typeof termsHashRes.value !== 'string')) {
      throw new NativeTypeError('INVALID_ENVELOPE');
    }
    recipient = recipientRes.value;
    ad = adRes.value;
    termsHash = termsHashRes.value;
  } catch {
    throw new NativeTypeError('INVALID_ENVELOPE');
  }
  if (!isHex64(recipient) || parseAdAddress(ad) === null || (termsHash !== null && !isHex64(termsHash))) {
    throw new NativeTypeError('INVALID_ENVELOPE');
  }
  const tags: string[][] = new NativeArray(termsHash !== null ? 4 : 3);
  setIndex(tags, 0, makeTagPair('p', recipient));
  setIndex(tags, 1, makeTagPair('a', ad));
  setIndex(tags, 2, makeTagPair('t', topic));
  if (termsHash !== null) setIndex(tags, 3, makeTagPair('trade', termsHash));
  return tags;
}

const ENVELOPE_KEYS = objectFreeze(['v', 'type', 'ad', 'orderId', 'sender', 'recipient', 'nonce', 'expiresAtSeconds', 'termsHash', 'body'] as const);
const TAKE_BODY_KEYS = objectFreeze(['buyerAddress', 'buyerMessagingKey'] as const);
const OFFER_BODY_KEYS = objectFreeze(['terms'] as const);
const ACCEPT_BODY_KEYS = objectFreeze(['revision'] as const);
const REASON_BODY_KEYS = objectFreeze(['reason'] as const);

export function encodeEnvelope(envelope: ExchangeEnvelopeV1): string {
  const raw = exactRecord(envelope, ENVELOPE_KEYS);
  if (raw === null) throw new NativeTypeError('INVALID_ENVELOPE');
  const v = raw.v;
  const type = raw.type;
  const ad = raw.ad;
  const orderId = raw.orderId;
  const sender = raw.sender;
  const recipient = raw.recipient;
  const nonce = raw.nonce;
  const expiresAtSeconds = raw.expiresAtSeconds;
  const termsHash = raw.termsHash;
  const body = raw.body;
  if (v !== 1 || !isMessageType(type)) throw new NativeTypeError('INVALID_ENVELOPE');
  const address = parseAdAddress(ad);
  if (address === null || orderId !== address.orderId || !isHex64(sender) || !isHex64(recipient) ||
      sender === recipient || !isHex64(nonce) || !isCanonicalPositiveDigits(expiresAtSeconds, 12) ||
      (termsHash !== null && !isHex64(termsHash)) ||
      (type === 'take-request' ? termsHash !== null : type !== 'cancel' && termsHash === null)) {
    throw new NativeTypeError('INVALID_ENVELOPE');
  }
  let bodyText: string;
  try {
    if (!isPlainObject(body)) throw new NativeTypeError('INVALID_ENVELOPE');
    const budget = objectCreate(null) as { nodes: number };
    budget.nodes = 0;
    bodyText = serializeJsonValue(body, 0, budget);
  } catch {
    throw new NativeTypeError('INVALID_ENVELOPE');
  }
  const termsHashText = termsHash === null ? 'null' : jsonQuote(termsHash);
  return `{"v":1,"type":${jsonQuote(type)},"ad":${jsonQuote(ad as string)},"orderId":${jsonQuote(orderId as string)},"sender":${jsonQuote(sender)},"recipient":${jsonQuote(recipient)},"nonce":${jsonQuote(nonce)},"expiresAtSeconds":${jsonQuote(expiresAtSeconds)},"termsHash":${termsHashText},"body":${bodyText}}`;
}

/** Strict parse of decrypted rumor content. Returns null for any deviation. */
export function parseEnvelope(text: string): ExchangeEnvelopeV1 | null {
  const parsed = parseStrictJson(text, MAX_ENVELOPE_BYTES, 3);
  if (parsed === INVALID_JSON) return null;
  const raw = exactRecord(parsed, ENVELOPE_KEYS);
  if (raw === null) return null;
  const v = raw.v;
  const type = raw.type;
  const ad = raw.ad;
  const orderId = raw.orderId;
  const sender = raw.sender;
  const recipient = raw.recipient;
  const nonce = raw.nonce;
  const expiresAtSeconds = raw.expiresAtSeconds;
  const termsHash = raw.termsHash;
  if (v !== 1 || !isMessageType(type)) return null;
  const address = parseAdAddress(ad);
  if (address === null || orderId !== address.orderId || !isHex64(sender) || !isHex64(recipient) || sender === recipient || !isHex64(nonce)) return null;
  if (!isCanonicalPositiveDigits(expiresAtSeconds, 12)) return null;
  if (termsHash !== null && !isHex64(termsHash)) return null;
  if (type === 'take-request' ? termsHash !== null : type !== 'cancel' && termsHash === null) return null;
  const stableBody: Record<string, unknown> = {};
  switch (type) {
    case 'take-request': {
      const body = exactRecord(raw.body, TAKE_BODY_KEYS);
      if (body === null || !isEvmAddress(body.buyerAddress) || body.buyerMessagingKey !== sender) return null;
      defineOwnData(stableBody, 'buyerAddress', body.buyerAddress);
      defineOwnData(stableBody, 'buyerMessagingKey', sender);
      break;
    }
    case 'terms-offer': {
      const body = exactRecord(raw.body, OFFER_BODY_KEYS);
      if (body === null || typeof body.terms !== 'string' || body.terms.length === 0) return null;
      defineOwnData(stableBody, 'terms', body.terms);
      break;
    }
    case 'terms-accept': {
      const body = exactRecord(raw.body, ACCEPT_BODY_KEYS);
      if (body === null || !isCanonicalUint64Positive(body.revision)) return null;
      defineOwnData(stableBody, 'revision', body.revision);
      break;
    }
    case 'terms-reject': {
      const body = exactRecord(raw.body, REASON_BODY_KEYS);
      if (body === null || !isRejectReason(body.reason)) return null;
      defineOwnData(stableBody, 'reason', body.reason);
      break;
    }
    case 'cancel': {
      const body = exactRecord(raw.body, REASON_BODY_KEYS);
      if (body === null || !isCancelReason(body.reason)) return null;
      defineOwnData(stableBody, 'reason', body.reason);
      break;
    }
  }
  const out: Record<string, unknown> = {};
  defineOwnData(out, 'v', 1);
  defineOwnData(out, 'type', type);
  defineOwnData(out, 'ad', ad as string);
  defineOwnData(out, 'orderId', orderId as string);
  defineOwnData(out, 'sender', sender);
  defineOwnData(out, 'recipient', recipient);
  defineOwnData(out, 'nonce', nonce);
  defineOwnData(out, 'expiresAtSeconds', expiresAtSeconds);
  defineOwnData(out, 'termsHash', termsHash as string | null);
  defineOwnData(out, 'body', objectFreeze(stableBody));
  return objectFreeze(out) as unknown as ExchangeEnvelopeV1;
}
