/** Exact private preference consumers; neither record is writable/importable session authority. */
import { codeOf, stop } from './shared.ts';
import type { BlurredMarker } from './geohash.ts';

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
const NumberCtor = Number;
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
const NumberIsSafeInteger = Number.isSafeInteger;
const NumberIsFinite = Number.isFinite;
const StringCtor = String;
const stringFromCharCode = String.fromCharCode;
const MathAbs = Math.abs;
const ErrorCtor = Error;
const NativeSet = Set;
const NativeUint8Array = Uint8Array;
const NativeInt8Array = Int8Array;
const NativeDataView = DataView;

const uncurry = <T, A extends unknown[], R>(fn: (this: T, ...args: A) => R) =>
  (self: T, ...args: A): R => ReflectApply(fn, self, args);

const setHas = uncurry(Set.prototype.has);
const setAdd = uncurry(Set.prototype.add);
const setSizeGet = ObjectGetOwnPropertyDescriptor(Set.prototype, 'size')!.get!;
const stringCharCodeAt = uncurry(String.prototype.charCodeAt);
const stringSlice = uncurry(String.prototype.slice);
const regexpExec = uncurry(RegExp.prototype.exec);
const regexpTest = (re: RegExp, value: string): boolean => regexpExec(re, value) !== null;
const utf8Encoder = new TextEncoder();
const utf8Encode = uncurry(TextEncoder.prototype.encode);
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const utf8Decode = uncurry(TextDecoder.prototype.decode);
const dataViewGetUint8 = uncurry(DataView.prototype.getUint8);
const dataViewSetUint8 = uncurry(DataView.prototype.setUint8);
const TypedArrayProto = ObjectGetPrototypeOf(Uint8Array.prototype) as object;
const typedArrayByteLengthGet = ObjectGetOwnPropertyDescriptor(TypedArrayProto, 'byteLength')!.get!;
const typedArrayByteOffsetGet = ObjectGetOwnPropertyDescriptor(TypedArrayProto, 'byteOffset')!.get!;
const typedArrayBufferGet = ObjectGetOwnPropertyDescriptor(TypedArrayProto, 'buffer')!.get!;
const typedArrayFill = uncurry((TypedArrayProto as Uint8Array).fill as (this: Uint8Array, value: number) => Uint8Array);

const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const BASE64URL_TABLE = (() => {
  const table = new NativeInt8Array(128);
  typedArrayFill(table as unknown as Uint8Array, -1);
  for (let i = 0; i < BASE64URL_ALPHABET.length; i++) {
    table[stringCharCodeAt(BASE64URL_ALPHABET, i)] = i;
  }
  return table;
})();

const HEX_CHARS = '0123456789abcdef';
const JSON_NUMBER_RE = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$/;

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

function strictData(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof input !== 'object' || input === null) return stop();
  let proto: unknown;
  let own: (string | symbol)[];
  try {
    if (ArrayIsArray(input)) return stop();
    proto = ObjectGetPrototypeOf(input);
    if (proto !== ObjectPrototype && proto !== null) return stop();
    own = ReflectOwnKeys(input);
  } catch { return stop(); }
  if (own.length !== keys.length) return stop();
  const allowed = new NativeSet<string>();
  for (let i = 0; i < keys.length; i++) setAdd(allowed, keys[i]!);
  for (let i = 0; i < own.length; i++) {
    const kd = ObjectGetOwnPropertyDescriptor(own, i);
    if (!kd || !ObjectHasOwn(kd, 'value') || typeof kd.value !== 'string' || !setHas(allowed, kd.value)) return stop();
  }
  const out = ObjectCreate(null) as Record<string, unknown>;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    let desc: PropertyDescriptor | undefined;
    try { desc = ObjectGetOwnPropertyDescriptor(input, k); } catch { return stop(); }
    if (!desc || desc.enumerable !== true || !ObjectHasOwn(desc, 'value')) return stop();
    ObjectDefineProperty(out, k, dataDescriptor(desc.value));
  }
  return out;
}

function strictList(input: unknown, max: number): readonly unknown[] {
  let isArr = false;
  let proto: unknown;
  let lenDesc: PropertyDescriptor | undefined;
  let own: (string | symbol)[];
  try {
    isArr = ArrayIsArray(input);
    if (!isArr) return stop();
    proto = ObjectGetPrototypeOf(input);
    if (proto !== ArrayPrototype) return stop();
    lenDesc = ObjectGetOwnPropertyDescriptor(input, 'length');
    if (!lenDesc || !ObjectHasOwn(lenDesc, 'value') || typeof lenDesc.value !== 'number' || !NumberIsSafeInteger(lenDesc.value) || ObjectIs(lenDesc.value, -0)) return stop();
    const len = lenDesc.value;
    if (len < 0 || len > max) return stop(len > max ? 'CAPACITY_EXCEEDED' : 'INVALID_INPUT');
    own = ReflectOwnKeys(input as object);
    if (own.length !== len + 1) return stop();
    const out: unknown[] = [];
    for (let i = 0; i < len; i++) {
      const d = ObjectGetOwnPropertyDescriptor(input, i);
      if (!d || d.enumerable !== true || !ObjectHasOwn(d, 'value')) return stop();
      defineElement(out, i, d.value);
    }
    return out;
  } catch (error) {
    if (codeOf(error, 'UNREGISTERED' as never) !== ('UNREGISTERED' as never)) throw error;
    return stop();
  }
}

function strictInt(input: unknown, min = 0, max = MAX_SAFE_INTEGER): number {
  if (typeof input !== 'number' || !NumberIsSafeInteger(input) || ObjectIs(input, -0) || input < min || input > max) return stop();
  return input;
}

function strictFinite(input: unknown, min: number, max: number): number {
  if (typeof input !== 'number' || !NumberIsFinite(input) || ObjectIs(input, -0) || input < min || input > max) return stop();
  return input;
}

function strictBool(input: unknown): boolean {
  if (typeof input !== 'boolean') return stop();
  return input;
}

function strictHex(input: unknown, length: number): string {
  if (typeof input !== 'string' || input.length !== length) return stop();
  for (let i = 0; i < length; i++) {
    const c = stringCharCodeAt(input, i);
    if (!((c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x66))) return stop();
  }
  return input;
}

function decodeStrictBase64url(input: unknown, minBytes: number, maxBytes: number): Uint8Array<ArrayBuffer> {
  if (typeof input !== 'string') return stop('INTEGRITY_FAILURE');
  const len = input.length;
  const rem = len & 3;
  if (len === 0 || rem === 1) return stop('INTEGRITY_FAILURE');
  const outLen = ((len >>> 2) * 3) + (rem === 2 ? 1 : rem === 3 ? 2 : 0);
  if (outLen < minBytes) return stop('INTEGRITY_FAILURE');
  if (outLen > maxBytes) return stop('CAPACITY_EXCEEDED');
  const out = new NativeUint8Array(outLen);
  const outBuf = ReflectApply(typedArrayBufferGet, out, []) as ArrayBuffer;
  const view = new NativeDataView(outBuf, 0, outLen);
  let outPos = 0;
  let i = 0;
  const fullEnd = len - rem;
  try {
    for (; i < fullEnd; i += 4) {
      const c0 = stringCharCodeAt(input, i);
      const c1 = stringCharCodeAt(input, i + 1);
      const c2 = stringCharCodeAt(input, i + 2);
      const c3 = stringCharCodeAt(input, i + 3);
      if ((c0 | c1 | c2 | c3) > 127) return stop('INTEGRITY_FAILURE');
      const v0 = BASE64URL_TABLE[c0]!;
      const v1 = BASE64URL_TABLE[c1]!;
      const v2 = BASE64URL_TABLE[c2]!;
      const v3 = BASE64URL_TABLE[c3]!;
      if ((v0 | v1 | v2 | v3) < 0) return stop('INTEGRITY_FAILURE');
      const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
      dataViewSetUint8(view, outPos++, (triple >>> 16) & 0xff);
      dataViewSetUint8(view, outPos++, (triple >>> 8) & 0xff);
      dataViewSetUint8(view, outPos++, triple & 0xff);
    }
    if (rem === 2) {
      const c0 = stringCharCodeAt(input, i);
      const c1 = stringCharCodeAt(input, i + 1);
      if ((c0 | c1) > 127) return stop('INTEGRITY_FAILURE');
      const v0 = BASE64URL_TABLE[c0]!;
      const v1 = BASE64URL_TABLE[c1]!;
      if ((v0 | v1) < 0 || (v1 & 0x0f) !== 0) return stop('INTEGRITY_FAILURE');
      dataViewSetUint8(view, outPos++, (v0 << 2) | (v1 >>> 4));
    } else if (rem === 3) {
      const c0 = stringCharCodeAt(input, i);
      const c1 = stringCharCodeAt(input, i + 1);
      const c2 = stringCharCodeAt(input, i + 2);
      if ((c0 | c1 | c2) > 127) return stop('INTEGRITY_FAILURE');
      const v0 = BASE64URL_TABLE[c0]!;
      const v1 = BASE64URL_TABLE[c1]!;
      const v2 = BASE64URL_TABLE[c2]!;
      if ((v0 | v1 | v2) < 0 || (v2 & 0x03) !== 0) return stop('INTEGRITY_FAILURE');
      dataViewSetUint8(view, outPos++, (v0 << 2) | (v1 >>> 4));
      dataViewSetUint8(view, outPos++, ((v1 & 0x0f) << 4) | (v2 >>> 2));
    }
    return out;
  } catch (error) {
    try { typedArrayFill(out, 0); } catch { /* Best-effort wipe. */ }
    throw error;
  }
}

function encodeStrictBase64url(bytes: Uint8Array<ArrayBuffer>): string {
  const len = ReflectApply(typedArrayByteLengthGet, bytes, []) as number;
  const offset = ReflectApply(typedArrayByteOffsetGet, bytes, []) as number;
  const buf = ReflectApply(typedArrayBufferGet, bytes, []) as ArrayBuffer;
  const view = new NativeDataView(buf, offset, len);
  let out = '';
  let i = 0;
  for (; i + 2 < len; i += 3) {
    const b0 = dataViewGetUint8(view, i);
    const b1 = dataViewGetUint8(view, i + 1);
    const b2 = dataViewGetUint8(view, i + 2);
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out +=
      BASE64URL_ALPHABET[(triple >>> 18) & 0x3f]! +
      BASE64URL_ALPHABET[(triple >>> 12) & 0x3f]! +
      BASE64URL_ALPHABET[(triple >>> 6) & 0x3f]! +
      BASE64URL_ALPHABET[triple & 0x3f]!;
  }
  const rem = len - i;
  if (rem === 1) {
    const b0 = dataViewGetUint8(view, i);
    out += BASE64URL_ALPHABET[b0 >>> 2]! + BASE64URL_ALPHABET[(b0 & 0x03) << 4]!;
  } else if (rem === 2) {
    const b0 = dataViewGetUint8(view, i);
    const b1 = dataViewGetUint8(view, i + 1);
    out +=
      BASE64URL_ALPHABET[b0 >>> 2]! +
      BASE64URL_ALPHABET[((b0 & 0x03) << 4) | (b1 >>> 4)]! +
      BASE64URL_ALPHABET[(b1 & 0x0f) << 2]!;
  }
  return out;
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
        } else throw new ErrorCtor();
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
    if (depth > 6 || ++nodes > 10_000) throw new ErrorCtor();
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
        if (sep !== 0x2c) throw new ErrorCtor();
        if (count >= 1024) return stop('CAPACITY_EXCEEDED');
      }
    }
    if (c === 0x7b) {
      index++;
      skipWs();
      const obj = ObjectCreate(null) as Record<string, unknown>;
      if (index < len && stringCharCodeAt(source, index) === 0x7d) { index++; return obj; }
      for (let count = 0; ; count++) {
        skipWs();
        if (count >= 16 || index >= len || stringCharCodeAt(source, index) !== 0x22) throw new ErrorCtor();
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
    if (c === 0x2d || (c >= 0x30 && c <= 0x39)) {
      const start = index;
      while (index < len) {
        const ch = stringCharCodeAt(source, index);
        if ((ch >= 0x30 && ch <= 0x39) || ch === 0x2d || ch === 0x2b || ch === 0x2e || ch === 0x65 || ch === 0x45) {
          index++;
        } else break;
      }
      const rawNum = stringSlice(source, start, index);
      if (rawNum.length > 32 || !regexpTest(JSON_NUMBER_RE, rawNum)) throw new ErrorCtor();
      const num = NumberCtor(rawNum);
      if (!NumberIsFinite(num) || ObjectIs(num, -0)) throw new ErrorCtor();
      return num;
    }
    throw new ErrorCtor();
  };
  const value = parseValue(0);
  skipWs();
  if (index !== len) throw new ErrorCtor();
  return value;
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
      else out += '\\u00' + HEX_CHARS[(c >>> 4) & 0x0f]! + HEX_CHARS[c & 0x0f]!;
      start = i + 1;
    }
  }
  if (start < len) out += stringSlice(value, start, len);
  return out + '"';
}

export const LEDGER_RECORD_ID = '6f18b5ac8e0d9a32753d301deee4078e';
export const MARKER_RECORD_ID = 'c778c595f5e556cb5bd4e78bc293e76d';
export const MAX_BUDGET_ENTRIES = 128, MAX_LIFETIME_TRADES = 128, MAX_BUDGET_BYTES = 65_536;
export interface BudgetEntry {
  id: string; kind: 'region' | 'distance'; epoch: string; tradeHash: string | null; challengeId: string | null;
  state: 'reserved' | 'consumed' | 'cancelled'; createdAtMs: number; cachedResult: boolean | null;
}
export interface TradeCount { tradeHash: string; count: number; }
export interface Ledger { format: 'p2p-offramp-location-budget'; version: 1; lastNowMs: number; entries: BudgetEntry[]; trades: TradeCount[]; }
export interface MarkerRecord { format: 'p2p-offramp-sticky-marker'; version: 1; consentGeneration: number; marker: BlurredMarker; }

const LEDGER_KEYS = ObjectFreeze(['format', 'version', 'lastNowMs', 'entries', 'trades']);
const ENTRY_KEYS = ObjectFreeze(['id', 'kind', 'epoch', 'tradeHash', 'challengeId', 'state', 'createdAtMs', 'cachedResult']);
const TRADE_KEYS = ObjectFreeze(['tradeHash', 'count']);
const MARKER_RECORD_KEYS = ObjectFreeze(['format', 'version', 'consentGeneration', 'marker']);
const MARKER_KEYS = ObjectFreeze(['v', 'latE6', 'lonE6', 'radiusM', 'uncertaintyM', 'epoch', 'expiresAtMs']);

function parseStrictMarker(input: unknown): BlurredMarker {
  const raw = strictData(input, MARKER_KEYS);
  if (raw.v !== 1) return stop('UNSUPPORTED_VERSION');
  const latE6 = strictInt(raw.latE6, -90_000_000, 90_000_000);
  if (MathAbs(latE6) > 85_000_000) return stop('UNSUPPORTED_LATITUDE');
  const r = raw.radiusM;
  if (r !== 500 && r !== 1000 && r !== 2000) return stop();
  const uncertaintyM = strictFinite(raw.uncertaintyM, r, 5000);
  return ObjectFreeze({
    v: 1,
    latE6,
    lonE6: strictInt(raw.lonE6, -180_000_000, 179_999_999),
    radiusM: r,
    uncertaintyM,
    epoch: strictHex(raw.epoch, 32),
    expiresAtMs: strictInt(raw.expiresAtMs),
  });
}

function parseLedger(input: unknown): Ledger {
  const raw = strictData(input, LEDGER_KEYS);
  if (raw.format !== 'p2p-offramp-location-budget') return stop('INTEGRITY_FAILURE');
  if (raw.version !== 1) return stop('UNSUPPORTED_VERSION');
  const lastNowMs = strictInt(raw.lastNowMs);
  const rawEntries = strictList(raw.entries, MAX_BUDGET_ENTRIES);
  const entries: BudgetEntry[] = [];
  const entryIds = new NativeSet<string>();
  const challengeKeys = new NativeSet<string>();
  for (let i = 0; i < rawEntries.length; i++) {
    const entry = strictData(rawEntries[i], ENTRY_KEYS);
    const kind = entry.kind;
    const state = entry.state;
    if ((kind !== 'region' && kind !== 'distance') || (state !== 'reserved' && state !== 'consumed' && state !== 'cancelled')) return stop();
    const tradeHash = entry.tradeHash === null ? null : strictHex(entry.tradeHash, 64);
    const challengeId = entry.challengeId === null ? null : strictHex(entry.challengeId, 64);
    if (kind === 'region' ? tradeHash !== null || challengeId !== null : tradeHash === null || challengeId === null) return stop();
    const cachedResult = entry.cachedResult === null ? null : strictBool(entry.cachedResult);
    if (cachedResult !== null && (kind !== 'distance' || state !== 'consumed')) return stop();
    const id = strictHex(entry.id, 32);
    if (setHas(entryIds, id)) return stop();
    setAdd(entryIds, id);
    if (kind === 'distance') {
      const ck = `${tradeHash}:${challengeId}`;
      if (setHas(challengeKeys, ck)) return stop();
      setAdd(challengeKeys, ck);
    }
    defineElement(entries, i, {
      id,
      kind,
      epoch: strictHex(entry.epoch, 32),
      tradeHash,
      challengeId,
      state,
      createdAtMs: strictInt(entry.createdAtMs, 0, lastNowMs),
      cachedResult,
    });
  }
  const rawTrades = strictList(raw.trades, MAX_LIFETIME_TRADES);
  const trades: TradeCount[] = [];
  const tradeHashes = new NativeSet<string>();
  for (let i = 0; i < rawTrades.length; i++) {
    const item = strictData(rawTrades[i], TRADE_KEYS);
    const tradeHash = strictHex(item.tradeHash, 64);
    if (setHas(tradeHashes, tradeHash)) return stop();
    setAdd(tradeHashes, tradeHash);
    defineElement(trades, i, { tradeHash, count: strictInt(item.count, 0, 3) });
  }
  if ((ReflectApply(setSizeGet, entryIds, []) as number) !== entries.length || (ReflectApply(setSizeGet, tradeHashes, []) as number) !== trades.length) {
    return stop();
  }
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.kind === 'distance' && (entry.tradeHash === null || !setHas(tradeHashes, entry.tradeHash))) return stop();
  }
  for (let i = 0; i < trades.length; i++) {
    const trade = trades[i]!;
    let activeCount = 0;
    for (let j = 0; j < entries.length; j++) {
      const entry = entries[j]!;
      if (entry.tradeHash === trade.tradeHash && entry.state !== 'cancelled') activeCount++;
    }
    if (trade.count < activeCount) return stop();
  }
  return { format: 'p2p-offramp-location-budget', version: 1, lastNowMs, entries, trades };
}

function parseMarkerRecord(input: unknown): MarkerRecord {
  const raw = strictData(input, MARKER_RECORD_KEYS);
  if (raw.format !== 'p2p-offramp-sticky-marker') return stop('INTEGRITY_FAILURE');
  if (raw.version !== 1) return stop('UNSUPPORTED_VERSION');
  return {
    format: 'p2p-offramp-sticky-marker',
    version: 1,
    consentGeneration: strictInt(raw.consentGeneration),
    marker: parseStrictMarker(raw.marker),
  };
}

function serializeLedger(ledger: Ledger): string {
  let out = '{"format":"p2p-offramp-location-budget","version":1,"lastNowMs":' + StringCtor(ledger.lastNowMs) + ',"entries":[';
  for (let i = 0; i < ledger.entries.length; i++) {
    if (i > 0) out += ',';
    const e = ledger.entries[i]!;
    out += '{"id":' + quoteJsonString(e.id) +
      ',"kind":' + quoteJsonString(e.kind) +
      ',"epoch":' + quoteJsonString(e.epoch) +
      ',"tradeHash":' + (e.tradeHash === null ? 'null' : quoteJsonString(e.tradeHash)) +
      ',"challengeId":' + (e.challengeId === null ? 'null' : quoteJsonString(e.challengeId)) +
      ',"state":' + quoteJsonString(e.state) +
      ',"createdAtMs":' + StringCtor(e.createdAtMs) +
      ',"cachedResult":' + (e.cachedResult === null ? 'null' : e.cachedResult ? 'true' : 'false') + '}';
  }
  out += '],"trades":[';
  for (let i = 0; i < ledger.trades.length; i++) {
    if (i > 0) out += ',';
    const t = ledger.trades[i]!;
    out += '{"tradeHash":' + quoteJsonString(t.tradeHash) + ',"count":' + StringCtor(t.count) + '}';
  }
  return out + ']}';
}

function serializeMarkerRecord(record: MarkerRecord): string {
  const m = record.marker;
  return '{"format":"p2p-offramp-sticky-marker","version":1,"consentGeneration":' + StringCtor(record.consentGeneration) +
    ',"marker":{"v":1,"latE6":' + StringCtor(m.latE6) +
    ',"lonE6":' + StringCtor(m.lonE6) +
    ',"radiusM":' + StringCtor(m.radiusM) +
    ',"uncertaintyM":' + StringCtor(m.uncertaintyM) +
    ',"epoch":' + quoteJsonString(m.epoch) +
    ',"expiresAtMs":' + StringCtor(m.expiresAtMs) + '}}';
}

function decode<T>(payload: unknown, parser: (input: unknown) => T, serializer: (value: T) => string): T {
  let bytes: Uint8Array<ArrayBuffer> | undefined;
  try {
    bytes = decodeStrictBase64url(payload, 1, MAX_BUDGET_BYTES);
    let text: string;
    let rawJson: unknown;
    try {
      text = utf8Decode(utf8Decoder, bytes);
      if (text.length > 0 && stringCharCodeAt(text, 0) === 0xfeff) return stop('INTEGRITY_FAILURE');
      rawJson = parseStrictJsonText(text);
    } catch (error) {
      if (codeOf(error, 'UNREGISTERED' as never) !== ('UNREGISTERED' as never)) throw error;
      return stop('INTEGRITY_FAILURE');
    }
    const parsed = parser(rawJson);
    // The local consumer writes this one field order/encoding. This also rejects duplicate keys and ambiguous JSON.
    if (serializer(parsed) !== text) return stop('INTEGRITY_FAILURE');
    return parsed;
  } catch (error) {
    // Preserve our fixed unsupported-version/capacity/integrity classifications without reflecting foreign exceptions.
    if (codeOf(error, 'UNREGISTERED' as never) !== ('UNREGISTERED' as never)) throw error;
    return stop('INTEGRITY_FAILURE');
  } finally {
    if (bytes !== undefined) {
      try { typedArrayFill(bytes, 0); } catch { /* Best-effort wipe. */ }
    }
  }
}

export const decodeLedger = (payload: unknown): Ledger => decode(payload, parseLedger, serializeLedger);
export const decodeMarkerRecord = (payload: unknown): MarkerRecord => decode(payload, parseMarkerRecord, serializeMarkerRecord);

export function payloadOf(input: Ledger | MarkerRecord): string {
  if (typeof input !== 'object' || input === null) return stop();
  let formatDesc: PropertyDescriptor | undefined;
  try {
    if (ArrayIsArray(input)) return stop();
    const proto = ObjectGetPrototypeOf(input);
    if (proto !== ObjectPrototype && proto !== null) return stop();
    formatDesc = ObjectGetOwnPropertyDescriptor(input, 'format');
  } catch { return stop(); }
  if (!formatDesc || formatDesc.enumerable !== true || !ObjectHasOwn(formatDesc, 'value')) return stop();
  let canonical: string;
  if (formatDesc.value === 'p2p-offramp-location-budget') {
    canonical = serializeLedger(parseLedger(input));
  } else if (formatDesc.value === 'p2p-offramp-sticky-marker') {
    canonical = serializeMarkerRecord(parseMarkerRecord(input));
  } else {
    return stop();
  }
  const bytes = utf8Encode(utf8Encoder, canonical);
  try {
    if ((ReflectApply(typedArrayByteLengthGet, bytes, []) as number) > MAX_BUDGET_BYTES) return stop('CAPACITY_EXCEEDED');
    return encodeStrictBase64url(bytes);
  } finally {
    try { typedArrayFill(bytes, 0); } catch { /* Best-effort wipe. */ }
  }
}
