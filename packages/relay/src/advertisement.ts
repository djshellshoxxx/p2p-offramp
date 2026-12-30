/** Restricted G19 local-test advertisement profile; native signatures never establish custody or liquidity. */
import { schnorr } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';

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
const NativeMap = Map;
const NativeSet = Set;
const NativeUint8Array = Uint8Array;
const NativeDataView = DataView;

const uncurry = <T, A extends unknown[], R>(fn: (this: T, ...args: A) => R) =>
  (self: T, ...args: A): R => ReflectApply(fn, self, args);

const mapGet = uncurry(Map.prototype.get);
const mapSet = uncurry(Map.prototype.set);
const mapDelete = uncurry(Map.prototype.delete);
const mapClear = uncurry(Map.prototype.clear);
const mapForEach = uncurry(Map.prototype.forEach);
const mapKeys = uncurry(Map.prototype.keys);
const mapIterNext = uncurry(ObjectGetPrototypeOf(new NativeMap().keys()).next as (this: MapIterator<string>) => IteratorResult<string>);
const mapSizeGet = ObjectGetOwnPropertyDescriptor(Map.prototype, 'size')!.get!;
const setHas = uncurry(Set.prototype.has);
const setAdd = uncurry(Set.prototype.add);
const setDelete = uncurry(Set.prototype.delete);
const setClear = uncurry(Set.prototype.clear);
const setValues = uncurry(Set.prototype.values);
const setIterNext = uncurry(ObjectGetPrototypeOf(new NativeSet().values()).next as (this: SetIterator<string>) => IteratorResult<string>);
const setSizeGet = ObjectGetOwnPropertyDescriptor(Set.prototype, 'size')!.get!;
const utf8Encoder = new TextEncoder();
const utf8Encode = uncurry(TextEncoder.prototype.encode);
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const utf8Decode = uncurry(TextDecoder.prototype.decode);
const dataViewGetUint8 = uncurry(DataView.prototype.getUint8);
const dataViewSetUint8 = uncurry(DataView.prototype.setUint8);
const arrayBufferByteLengthGet = ObjectGetOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;
const TypedArrayProto = ObjectGetPrototypeOf(Uint8Array.prototype) as object;
const typedArrayByteLengthGet = ObjectGetOwnPropertyDescriptor(TypedArrayProto, 'byteLength')!.get!;
const typedArrayByteOffsetGet = ObjectGetOwnPropertyDescriptor(TypedArrayProto, 'byteOffset')!.get!;
const typedArrayBufferGet = ObjectGetOwnPropertyDescriptor(TypedArrayProto, 'buffer')!.get!;
const typedArrayToStringTagGet = ObjectGetOwnPropertyDescriptor(TypedArrayProto, Symbol.toStringTag)!.get!;
const typedArrayFill = uncurry((TypedArrayProto as Uint8Array).fill as (this: Uint8Array, value: number) => Uint8Array);
const typedArrayIndexOf = uncurry((TypedArrayProto as Uint8Array).indexOf as (this: Uint8Array, searchElement: number, fromIndex?: number) => number);
const regexpExec = uncurry(RegExp.prototype.exec);
const regexpTest = (re: RegExp, value: string): boolean => regexpExec(re, value) !== null;
const stringCharCodeAt = uncurry(String.prototype.charCodeAt);
const stringSlice = uncurry(String.prototype.slice);
const HEX_CHARS = '0123456789abcdef';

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

function hexNibble(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x37;
  if (code >= 0x61 && code <= 0x66) return code - 0x57;
  return -1;
}

function copyStrictUint8Array(bytes: unknown, maxBytes: number): { ok: true; copy: Uint8Array<ArrayBuffer> } | { ok: false; code: 'INVALID_INPUT' | 'LIMIT_EXCEEDED' } {
  if (!bytes || typeof bytes !== 'object') return { ok: false, code: 'INVALID_INPUT' };
  let tag: unknown;
  try { tag = ReflectApply(typedArrayToStringTagGet, bytes, []); } catch { return { ok: false, code: 'INVALID_INPUT' }; }
  if (tag !== 'Uint8Array') return { ok: false, code: 'INVALID_INPUT' };
  let byteLength: number;
  let byteOffset: number;
  let buffer: ArrayBufferLike;
  let backingLen: number;
  try {
    byteLength = ReflectApply(typedArrayByteLengthGet, bytes, []) as number;
    byteOffset = ReflectApply(typedArrayByteOffsetGet, bytes, []) as number;
    buffer = ReflectApply(typedArrayBufferGet, bytes, []) as ArrayBufferLike;
    // Reject SharedArrayBuffer via intrinsic [[ArrayBufferData]] brand check (immune to Symbol.hasInstance).
    backingLen = ReflectApply(arrayBufferByteLengthGet, buffer, []) as number;
    // O(1) ValidateTypedArray check rejects detached and shrunk-OOB resizable ArrayBuffer views.
    typedArrayIndexOf(bytes as Uint8Array, 0, byteLength);
  } catch { return { ok: false, code: 'INVALID_INPUT' }; }
  if (
    typeof byteLength !== 'number' || !NumberIsSafeInteger(byteLength) || byteLength < 0 ||
    typeof byteOffset !== 'number' || !NumberIsSafeInteger(byteOffset) || byteOffset < 0 ||
    typeof backingLen !== 'number' || !NumberIsSafeInteger(backingLen) || byteOffset + byteLength > backingLen
  ) {
    return { ok: false, code: 'INVALID_INPUT' };
  }
  if (byteLength > maxBytes) return { ok: false, code: 'LIMIT_EXCEEDED' };
  let view: DataView;
  try { view = new NativeDataView(buffer, byteOffset, byteLength); } catch { return { ok: false, code: 'INVALID_INPUT' }; }
  const copy = new NativeUint8Array(byteLength);
  const copyBuf = ReflectApply(typedArrayBufferGet, copy, []) as ArrayBuffer;
  const outView = new NativeDataView(copyBuf, 0, byteLength);
  for (let i = 0; i < byteLength; i++) dataViewSetUint8(outView, i, dataViewGetUint8(view, i));
  return { ok: true, copy };
}

function parseStrictJsonText(source: string): unknown {
  const len = source.length;
  let index = 0;
  let nodes = 0;
  const skipWs = (): void => {
    while (index < len) {
      const c = stringCharCodeAt(source, index);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) index++;
      else break;
    }
  };
  const parseString = (): string => {
    index++;
    let out = '';
    let start = index;
    while (index < len) {
      const c = stringCharCodeAt(source, index++);
      if (c < 0x20) throw new ErrorCtor();
      if (c === 0x22) {
        if (index - 1 > start) out += stringSlice(source, start, index - 1);
        return out;
      }
      if (c === 0x5c) {
        if (index - 1 > start) out += stringSlice(source, start, index - 1);
        if (index >= len) throw new ErrorCtor();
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
          if (index + 4 > len) throw new ErrorCtor();
          const h0 = hexNibble(stringCharCodeAt(source, index));
          const h1 = hexNibble(stringCharCodeAt(source, index + 1));
          const h2 = hexNibble(stringCharCodeAt(source, index + 2));
          const h3 = hexNibble(stringCharCodeAt(source, index + 3));
          if (h0 < 0 || h1 < 0 || h2 < 0 || h3 < 0) throw new ErrorCtor();
          index += 4;
          out += stringFromCharCode((h0 << 12) | (h1 << 8) | (h2 << 4) | h3);
        } else {
          throw new ErrorCtor();
        }
        start = index;
      }
    }
    throw new ErrorCtor();
  };
  const expectWord = (word: string): void => {
    const wlen = word.length;
    if (index + wlen > len) throw new ErrorCtor();
    for (let i = 0; i < wlen; i++) {
      if (stringCharCodeAt(source, index + i) !== stringCharCodeAt(word, i)) throw new ErrorCtor();
    }
    index += wlen;
  };
  const parseValue = (depth: number): unknown => {
    if (depth > 6 || ++nodes > 50_000) throw new ErrorCtor();
    skipWs();
    if (index >= len) throw new ErrorCtor();
    const c = stringCharCodeAt(source, index);
    if (c === 0x22) return parseString();
    if (c === 0x74) { expectWord('true'); return true; }
    if (c === 0x66) { expectWord('false'); return false; }
    if (c === 0x6e) { expectWord('null'); return null; }
    if (c === 0x5b) {
      index++;
      skipWs();
      const items: unknown[] = [];
      if (index < len && stringCharCodeAt(source, index) === 0x5d) { index++; return items; }
      let count = 0;
      for (;;) {
        defineElement(items, count++, parseValue(depth + 1));
        skipWs();
        if (index >= len) throw new ErrorCtor();
        const sep = stringCharCodeAt(source, index++);
        if (sep === 0x5d) return items;
        if (sep !== 0x2c || count >= 256) throw new ErrorCtor();
      }
    }
    if (c === 0x7b) {
      index++;
      skipWs();
      const obj = ObjectCreate(null) as Record<string, unknown>;
      if (index < len && stringCharCodeAt(source, index) === 0x7d) { index++; return obj; }
      for (let count = 0; ; count++) {
        skipWs();
        if (count >= 32 || index >= len || stringCharCodeAt(source, index) !== 0x22) throw new ErrorCtor();
        const key = parseString();
        if (ObjectHasOwn(obj, key) || key === '__proto__' || key === 'constructor' || key === 'prototype') throw new ErrorCtor();
        skipWs();
        if (index >= len || stringCharCodeAt(source, index++) !== 0x3a) throw new ErrorCtor();
        ObjectDefineProperty(obj, key, dataDescriptor(parseValue(depth + 1)));
        skipWs();
        if (index >= len) throw new ErrorCtor();
        const sep = stringCharCodeAt(source, index++);
        if (sep === 0x7d) return obj;
        if (sep !== 0x2c) throw new ErrorCtor();
      }
    }
    if (c === 0x30) {
      index++;
      if (index < len) {
        const next = stringCharCodeAt(source, index);
        if (next >= 0x30 && next <= 0x39) throw new ErrorCtor();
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
        if (digits > 16 || acc > 900719925474099 || (acc === 900719925474099 && digit > 1)) throw new ErrorCtor();
        acc = acc * 10 + digit;
        index++;
      }
      if (!NumberIsSafeInteger(acc)) throw new ErrorCtor();
      return acc;
    }
    throw new ErrorCtor();
  };
  const value = parseValue(0);
  skipWs();
  if (index !== len) throw new ErrorCtor();
  return value;
}

function decodeStrictJsonFromCopy(copy: Uint8Array<ArrayBuffer>): unknown {
  const decoded = utf8Decode(utf8Decoder, copy);
  if (decoded.length > 0 && stringCharCodeAt(decoded, 0) === 0xfeff) throw new ErrorCtor();
  return parseStrictJsonText(decoded);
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
        out += '\\u00' + HEX_CHARS[(c >>> 4) & 0x0f]! + HEX_CHARS[c & 0x0f]!;
      }
      start = i + 1;
    }
  }
  if (start < len) out += stringSlice(value, start, len);
  return out + '"';
}

export const MAX_EVENT_BYTES = 65536;
export const MAX_AD_BYTES = 8192;
export const MAX_RETAINED_ORDERS = 1000;
export const MAX_DEDUP_IDS = 4096;
export type RelayError = 'INVALID_INPUT' | 'INVALID_SIGNATURE' | 'EXPIRED' | 'TIME_UNKNOWN' | 'LIMIT_EXCEEDED' | 'CANCELLED' | 'UNAVAILABLE';
export type RelayResult<T> = {readonly ok: true; readonly value: T} | {readonly ok: false; readonly code: RelayError};
export interface PublicAdV1 {
  readonly app: 'p2p-offramp'; readonly v: 1; readonly orderId: string; readonly revision: number;
  readonly networkId: string; readonly assetId: string; readonly amount: string; readonly currency: string;
  readonly railClass: string; readonly maker: string; readonly expiresAtSeconds: string; readonly termsDigest: string;
}
export interface NostrAdEvent {
  readonly id: string; readonly pubkey: string; readonly created_at: number; readonly kind: 30078;
  readonly tags: readonly (readonly string[])[]; readonly content: string; readonly sig: string;
}
export interface ValidatedAdvertisement {readonly event: NostrAdEvent; readonly ad: PublicAdV1;}
const HEX32 = /^[0-9a-f]{64}$/;
const HEX64_SIG = /^[0-9a-f]{128}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const DECIMAL_RE = /^(0|[1-9][0-9]{0,77})$/;
const U256 = (1n << 256n) - 1n;
const U64 = (1n << 64n) - 1n;
const EVENT_KEYS = ObjectFreeze(['id', 'pubkey', 'created_at', 'kind', 'tags', 'content', 'sig']);
const AD_KEYS = ObjectFreeze(['app', 'v', 'orderId', 'revision', 'networkId', 'assetId', 'amount', 'currency', 'railClass', 'maker', 'expiresAtSeconds', 'termsDigest']);
const failure = (code: RelayError): RelayResult<never> => ObjectFreeze({ok:false,code});

function exact(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || ArrayIsArray(input)) throw new ErrorCtor();
  const proto = ObjectGetPrototypeOf(input);
  if (proto !== ObjectPrototype && proto !== null) throw new ErrorCtor();
  const own = ReflectOwnKeys(input);
  if (own.length !== keys.length) throw new ErrorCtor();
  const out = ObjectCreate(null) as Record<string, unknown>;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    const d = ObjectGetOwnPropertyDescriptor(input, k);
    if (!d || d.enumerable !== true || !ObjectHasOwn(d, 'value')) throw new ErrorCtor();
    ObjectDefineProperty(out, k, dataDescriptor(d.value));
  }
  return out;
}
function text(input: unknown, expression: RegExp): string {
  if (typeof input !== 'string' || !regexpTest(expression, input)) throw new ErrorCtor();
  return input;
}
function decimal(input: unknown, maximum: bigint): string {
  const value = text(input, DECIMAL_RE);
  if (BigIntCtor(value) > maximum) throw new ErrorCtor();
  return value;
}
function bytesToHex(bytes: Uint8Array): string {
  const byteLength = ReflectApply(typedArrayByteLengthGet, bytes, []) as number;
  const byteOffset = ReflectApply(typedArrayByteOffsetGet, bytes, []) as number;
  const buffer = ReflectApply(typedArrayBufferGet, bytes, []) as ArrayBuffer;
  const view = new NativeDataView(buffer, byteOffset, byteLength);
  let out = '';
  for (let i = 0; i < byteLength; i++) {
    const b = dataViewGetUint8(view, i);
    out += HEX_CHARS[b >>> 4]! + HEX_CHARS[b & 0x0f]!;
  }
  return out;
}
function hexToBytes(value: string): Uint8Array<ArrayBuffer> {
  if ((value.length & 1) !== 0) throw new ErrorCtor();
  const len = value.length >>> 1;
  const out = new NativeUint8Array(len);
  const buf = ReflectApply(typedArrayBufferGet, out, []) as ArrayBuffer;
  const view = new NativeDataView(buf, 0, len);
  for (let i = 0; i < len; i++) {
    const hi = hexNibble(stringCharCodeAt(value, i * 2));
    const lo = hexNibble(stringCharCodeAt(value, i * 2 + 1));
    if (hi < 0 || lo < 0) throw new ErrorCtor();
    dataViewSetUint8(view, i, (hi << 4) | lo);
  }
  return out;
}
function serializeTagsJson(tags: readonly (readonly string[])[]): string {
  let out = '[';
  for (let i = 0; i < tags.length; i++) {
    if (i > 0) out += ',';
    const row = tags[i]!;
    out += '[';
    for (let j = 0; j < row.length; j++) {
      if (j > 0) out += ',';
      out += quoteJsonString(row[j]!);
    }
    out += ']';
  }
  return out + ']';
}
/** NIP-01 event ID; callers supplying untrusted values use validateAdvertisement, not this fixture helper. */
export function advertisementEventId(event: Omit<NostrAdEvent, 'id' | 'sig'>): string {
  const payload = '[0,' + quoteJsonString(event.pubkey) + ',' + StringCtor(event.created_at) + ',' +
    StringCtor(event.kind) + ',' + serializeTagsJson(event.tags) + ',' + quoteJsonString(event.content) + ']';
  return bytesToHex(sha256(utf8Encode(utf8Encoder, payload)));
}
function samePublicAd(a: PublicAdV1, b: PublicAdV1): boolean {
  return (
    a.app === b.app &&
    a.v === b.v &&
    a.orderId === b.orderId &&
    a.revision === b.revision &&
    a.networkId === b.networkId &&
    a.assetId === b.assetId &&
    a.amount === b.amount &&
    a.currency === b.currency &&
    a.railClass === b.railClass &&
    a.maker === b.maker &&
    a.expiresAtSeconds === b.expiresAtSeconds &&
    a.termsDigest === b.termsDigest
  );
}
export function validateAdvertisement(bytes: Uint8Array, nowSeconds: bigint | null): RelayResult<ValidatedAdvertisement> {
  const copied = copyStrictUint8Array(bytes, MAX_EVENT_BYTES);
  if (!copied.ok) return failure(copied.code);
  try {
    if (nowSeconds === null) return failure('TIME_UNKNOWN');
    if (typeof nowSeconds !== 'bigint' || nowSeconds < 0n || nowSeconds > U64) return failure('INVALID_INPUT');
    const raw = exact(decodeStrictJsonFromCopy(copied.copy), EVENT_KEYS);
    const id = text(raw.id, HEX32), pubkey = text(raw.pubkey, HEX32), sig = text(raw.sig, HEX64_SIG);
    if (
      typeof raw.created_at !== 'number' || !NumberIsSafeInteger(raw.created_at) || ObjectIs(raw.created_at, -0) ||
      raw.created_at < 0 || raw.kind !== 30078 || typeof raw.content !== 'string'
    ) {
      throw new ErrorCtor();
    }
    const contentBytes = utf8Encode(utf8Encoder, raw.content);
    let tags: (readonly string[])[];
    let d: readonly string[] | undefined;
    let expiration: readonly string[] | undefined;
    let adRaw: Record<string, unknown>;
    try {
      const contentByteLength = ReflectApply(typedArrayByteLengthGet, contentBytes, []) as number;
      if (contentByteLength > MAX_AD_BYTES) return failure('LIMIT_EXCEEDED');
      if (!ArrayIsArray(raw.tags) || ObjectGetPrototypeOf(raw.tags) !== ArrayPrototype || raw.tags.length !== 2) throw new ErrorCtor();
      tags = [];
      for (let i = 0; i < 2; i++) {
        const td = ObjectGetOwnPropertyDescriptor(raw.tags, i);
        if (!td || td.enumerable !== true || !ObjectHasOwn(td, 'value')) throw new ErrorCtor();
        const tag = td.value;
        if (!ArrayIsArray(tag) || ObjectGetPrototypeOf(tag) !== ArrayPrototype || tag.length !== 2) throw new ErrorCtor();
        const pair: string[] = [];
        for (let j = 0; j < 2; j++) {
          const itemDesc = ObjectGetOwnPropertyDescriptor(tag, j);
          if (!itemDesc || itemDesc.enumerable !== true || !ObjectHasOwn(itemDesc, 'value') || typeof itemDesc.value !== 'string') throw new ErrorCtor();
          const itemBytes = utf8Encode(utf8Encoder, itemDesc.value);
          try {
            if ((ReflectApply(typedArrayByteLengthGet, itemBytes, []) as number) > 256) throw new ErrorCtor();
          } finally {
            try { typedArrayFill(itemBytes, 0); } catch { /* Best-effort cleanup. */ }
          }
          defineElement(pair, j, itemDesc.value);
        }
        const frozenPair = ObjectFreeze(pair);
        defineElement(tags, i, frozenPair);
        if (frozenPair[0] === 'd' && d === undefined) d = frozenPair;
        else if (frozenPair[0] === 'expiration' && expiration === undefined) expiration = frozenPair;
      }
      if (!d || !expiration) throw new ErrorCtor();
      adRaw = exact(decodeStrictJsonFromCopy(contentBytes), AD_KEYS);
    } finally {
      try { typedArrayFill(contentBytes, 0); } catch { /* Best-effort cleanup. */ }
    }
    if (
      adRaw.app !== 'p2p-offramp' || adRaw.v !== 1 ||
      typeof adRaw.revision !== 'number' || !NumberIsSafeInteger(adRaw.revision) || ObjectIs(adRaw.revision, -0) || adRaw.revision < 1
    ) {
      throw new ErrorCtor();
    }
    const orderId = text(adRaw.orderId, HEX32), maker = text(adRaw.maker, HEX32);
    const expiresAtSeconds = decimal(adRaw.expiresAtSeconds, U64), expiry = BigIntCtor(expiresAtSeconds);
    const amount = decimal(adRaw.amount, U256); if (BigIntCtor(amount) === 0n) throw new ErrorCtor();
    if (maker !== pubkey || d[1] !== `p2p-offramp:v1:${orderId}` || expiration[1] !== expiresAtSeconds) throw new ErrorCtor();
    const created = BigIntCtor(raw.created_at);
    if (expiry <= created || expiry - created > 3600n || created > nowSeconds) throw new ErrorCtor();
    if (expiry <= nowSeconds) return failure('EXPIRED');
    const ad: PublicAdV1 = ObjectFreeze({app:'p2p-offramp',v:1,orderId,revision:adRaw.revision,
      networkId:text(adRaw.networkId,ID),assetId:text(adRaw.assetId,ID),amount,currency:text(adRaw.currency,CURRENCY_RE),
      railClass:text(adRaw.railClass,ID),maker,expiresAtSeconds,termsDigest:text(adRaw.termsDigest,HEX32)});
    const event: NostrAdEvent = ObjectFreeze({id,pubkey,created_at:raw.created_at,kind:30078,tags:ObjectFreeze(tags),content:raw.content,sig});
    if (advertisementEventId(event) !== id) return failure('INVALID_SIGNATURE');
    if (!schnorr.verify(hexToBytes(sig),hexToBytes(id),hexToBytes(pubkey))) return failure('INVALID_SIGNATURE');
    return ObjectFreeze({ok:true,value:ObjectFreeze({event,ad})});
  } catch { return failure('INVALID_INPUT'); }
  finally {
    try { typedArrayFill(copied.copy, 0); } catch { /* Best-effort cleanup. */ }
  }
}

export type AdDisposition = 'accepted' | 'duplicate' | 'stale' | 'conflicted';
export interface OrderAdvertisement {readonly value: ValidatedAdvertisement; readonly conflicted: boolean;}
/** Bounded discovery hints only. Conflict is sticky until a strictly newer authenticated revision arrives. */
export class AdvertisementBook {
  readonly #orders = new NativeMap<string, OrderAdvertisement>();
  readonly #seen = new NativeSet<string>();
  ingest(bytes: Uint8Array, nowSeconds: bigint | null): RelayResult<AdDisposition> {
    const result = validateAdvertisement(bytes,nowSeconds); if (!result.ok) return result;
    const value = result.value, key = `${value.ad.maker}:${value.ad.orderId}`;
    if (setHas(this.#seen, value.event.id)) return ObjectFreeze({ok:true,value:'duplicate'});
    setAdd(this.#seen, value.event.id);
    if ((ReflectApply(setSizeGet, this.#seen, []) as number) > MAX_DEDUP_IDS) {
      const first = setIterNext(setValues(this.#seen));
      const oldestDesc = ObjectGetOwnPropertyDescriptor(first, 'value');
      if (!first.done && oldestDesc && ObjectHasOwn(oldestDesc, 'value')) setDelete(this.#seen, oldestDesc.value as string);
    }
    const old = mapGet(this.#orders, key);
    if (old && value.ad.revision < old.value.ad.revision) return ObjectFreeze({ok:true,value:'stale'});
    if (old && value.ad.revision === old.value.ad.revision) {
      // Identical terms and metadata under a different event timestamp is still the same revision.
      if (!samePublicAd(old.value.ad, value.ad)) {
        mapSet(this.#orders, key, ObjectFreeze({value:old.value,conflicted:true}));
        return ObjectFreeze({ok:true,value:'conflicted'});
      }
      return ObjectFreeze({ok:true,value:old.conflicted ? 'conflicted' : 'duplicate'});
    }
    mapDelete(this.#orders, key);
    mapSet(this.#orders, key, ObjectFreeze({value,conflicted:false}));
    if ((ReflectApply(mapSizeGet, this.#orders, []) as number) > MAX_RETAINED_ORDERS) {
      const first = mapIterNext(mapKeys(this.#orders));
      const oldestDesc = ObjectGetOwnPropertyDescriptor(first, 'value');
      if (!first.done && oldestDesc && ObjectHasOwn(oldestDesc, 'value')) mapDelete(this.#orders, oldestDesc.value as string);
    }
    return ObjectFreeze({ok:true,value:'accepted'});
  }
  snapshot(nowSeconds: bigint | null): readonly OrderAdvertisement[] {
    if (nowSeconds === null || typeof nowSeconds !== 'bigint' || nowSeconds < 0n || nowSeconds > U64) return ObjectFreeze([]);
    const expired = ObjectCreate(null) as Record<number, string>;
    let expiredCount = 0;
    const retained: OrderAdvertisement[] = [];
    mapForEach(this.#orders, (item, key) => {
      if (BigIntCtor(item.value.ad.expiresAtSeconds) <= nowSeconds) {
        expired[expiredCount++] = key;
      } else {
        defineElement(retained, retained.length, item);
      }
    });
    for (let i = 0; i < expiredCount; i++) mapDelete(this.#orders, expired[i]!);
    return ObjectFreeze(retained);
  }
  get retainedOrders(): number { return ReflectApply(mapSizeGet, this.#orders, []) as number; }
  get dedupIds(): number { return ReflectApply(setSizeGet, this.#seen, []) as number; }
  clear(): void { mapClear(this.#orders); setClear(this.#seen); }
}

