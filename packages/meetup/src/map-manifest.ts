/** MEET14/15 offline bytes and query projections. No renderer, decoder, cache, gateway or fetch. */
import { readConsent, type LocationConsent } from "./consent.ts";
import {
  policyStop,
  policyResult,
  createPolicyOwner,
  type PolicyScope,
  type PolicyResult,
} from "./policy-data.ts";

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
const StringFromCharCode = String.fromCharCode;
const MathMin = Math.min;
const MathMax = Math.max;
const MathFloor = Math.floor;
const MathAbs = Math.abs;
const MathCos = Math.cos;
const MathHypot = Math.hypot;
const MathAsinh = Math.asinh;
const MathTan = Math.tan;
const MATH_PI = Math.PI;
const EARTH_RADIUS_M = 6_371_008.8;
const NativeSet = Set;
const NativeMap = Map;
const NativeWeakMap = WeakMap;
const NativeInt8Array = Int8Array;
const NativeUint8Array = Uint8Array;
const NativeDataView = DataView;
const HEX_CHARS = "0123456789abcdef";

const uncurry = <T, A extends unknown[], R>(fn: (this: T, ...args: A) => R) =>
  (self: T, ...args: A): R => ReflectApply(fn, self, args);

const setHas = uncurry(Set.prototype.has);
const setAdd = uncurry(Set.prototype.add);
const setForEach = uncurry(Set.prototype.forEach);
const setSizeGet = ObjectGetOwnPropertyDescriptor(Set.prototype, "size")!.get!;
const mapGet = uncurry(Map.prototype.get);
const mapSet = uncurry(Map.prototype.set);
const weakMapGet = uncurry(WeakMap.prototype.get);
const weakMapSet = uncurry(WeakMap.prototype.set);
const stringCharCodeAt = uncurry(String.prototype.charCodeAt);
const stringSlice = uncurry(String.prototype.slice);
const regexpExec = uncurry(RegExp.prototype.exec);
const regexpTest = (re: RegExp, value: string): boolean => regexpExec(re, value) !== null;
const dataViewGetUint8 = uncurry(DataView.prototype.getUint8);
const dataViewSetUint8 = uncurry(DataView.prototype.setUint8);
const arrayBufferByteLengthGet = ObjectGetOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength")!.get!;
const arrayBufferDetachedGet = ObjectGetOwnPropertyDescriptor(ArrayBuffer.prototype, "detached")?.get;
const TypedArrayProto = ObjectGetPrototypeOf(Uint8Array.prototype) as object;
const typedArrayTagGet = ObjectGetOwnPropertyDescriptor(TypedArrayProto, Symbol.toStringTag)!.get!;
const typedArrayByteLengthGet = ObjectGetOwnPropertyDescriptor(TypedArrayProto, "byteLength")!.get!;
const typedArrayByteOffsetGet = ObjectGetOwnPropertyDescriptor(TypedArrayProto, "byteOffset")!.get!;
const typedArrayBufferGet = ObjectGetOwnPropertyDescriptor(TypedArrayProto, "buffer")!.get!;
const typedArrayFill = uncurry((TypedArrayProto as Uint8Array).fill as (this: Uint8Array, value: number) => Uint8Array);
const abortSignalAborted = ObjectGetOwnPropertyDescriptor(AbortSignal.prototype, "aborted")!.get!;
const nativeEncoder = new TextEncoder();
const textEncode = uncurry(TextEncoder.prototype.encode);
const nativeDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const textDecode = uncurry(TextDecoder.prototype.decode);
const nativeSubtle = (() => {
  try {
    const subtle = globalThis.crypto?.subtle;
    if (subtle && typeof subtle.digest === "function") {
      return ObjectFreeze({ subtle, digest: subtle.digest });
    }
  } catch { /* Unavailable at init. */ }
  return undefined;
})();

function strictCopyBytes(input: unknown, max: number): Uint8Array<ArrayBuffer> {
  let tag: unknown;
  let byteLength: number;
  let byteOffset: number;
  let buffer: unknown;
  let bufByteLength: number;
  try {
    tag = ReflectApply(typedArrayTagGet, input, []);
    byteLength = ReflectApply(typedArrayByteLengthGet, input, []) as number;
    byteOffset = ReflectApply(typedArrayByteOffsetGet, input, []) as number;
    buffer = ReflectApply(typedArrayBufferGet, input, []);
  } catch {
    return policyStop();
  }
  if (tag !== "Uint8Array") return policyStop();
  if (!NumberIsSafeInteger(byteLength) || byteLength < 0 || byteLength > max) {
    return policyStop("CAPACITY_EXCEEDED");
  }
  if (!NumberIsSafeInteger(byteOffset) || byteOffset < 0) return policyStop();
  let srcView: DataView;
  try {
    if (arrayBufferDetachedGet && ReflectApply(arrayBufferDetachedGet, buffer, []) === true) {
      return policyStop();
    }
    bufByteLength = ReflectApply(arrayBufferByteLengthGet, buffer, []) as number;
    if (!NumberIsSafeInteger(bufByteLength) || byteOffset + byteLength > bufByteLength) {
      return policyStop();
    }
    srcView = new NativeDataView(buffer as ArrayBuffer, byteOffset, byteLength);
  } catch {
    return policyStop();
  }
  const out = new NativeUint8Array(byteLength);
  if (byteLength === 0) return out;
  const outBuf = ReflectApply(typedArrayBufferGet, out, []) as ArrayBuffer;
  const dstView = new NativeDataView(outBuf, 0, byteLength);
  for (let i = 0; i < byteLength; i++) {
    dataViewSetUint8(dstView, i, dataViewGetUint8(srcView, i));
  }
  return out;
}

function quoteJsonString(value: string): string {
  let out = '"';
  for (let i = 0; i < value.length; i++) {
    const code = stringCharCodeAt(value, i);
    if (code === 0x22) out += '\\"';
    else if (code === 0x5c) out += "\\\\";
    else if (code === 0x08) out += "\\b";
    else if (code === 0x0c) out += "\\f";
    else if (code === 0x0a) out += "\\n";
    else if (code === 0x0d) out += "\\r";
    else if (code === 0x09) out += "\\t";
    else if (code < 0x20) {
      out += "\\u00" + HEX_CHARS[code >>> 4]! + HEX_CHARS[code & 0x0f]!;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? stringCharCodeAt(value, i + 1) : -1;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += StringFromCharCode(code, next);
        i++;
      } else {
        out +=
          "\\u" +
          HEX_CHARS[(code >>> 12) & 0x0f]! +
          HEX_CHARS[(code >>> 8) & 0x0f]! +
          HEX_CHARS[(code >>> 4) & 0x0f]! +
          HEX_CHARS[code & 0x0f]!;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out +=
        "\\u" +
        HEX_CHARS[(code >>> 12) & 0x0f]! +
        HEX_CHARS[(code >>> 8) & 0x0f]! +
        HEX_CHARS[(code >>> 4) & 0x0f]! +
        HEX_CHARS[code & 0x0f]!;
    } else {
      out += StringFromCharCode(code);
    }
  }
  return out + '"';
}

function hexNibble(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x37;
  if (code >= 0x61 && code <= 0x66) return code - 0x57;
  return -1;
}

function strictParseJsonText(source: string): unknown {
  let index = 0;
  let nodes = 0;
  const len = source.length;
  const skipWs = (): void => {
    while (index < len) {
      const c = stringCharCodeAt(source, index);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) index++;
      else break;
    }
  };
  const parseHex4 = (): number => {
    if (index + 4 > len) return policyStop();
    const a = hexNibble(stringCharCodeAt(source, index));
    const b = hexNibble(stringCharCodeAt(source, index + 1));
    const c = hexNibble(stringCharCodeAt(source, index + 2));
    const d = hexNibble(stringCharCodeAt(source, index + 3));
    if (a < 0 || b < 0 || c < 0 || d < 0) return policyStop();
    index += 4;
    return (a << 12) | (b << 8) | (c << 4) | d;
  };
  const parseString = (): string => {
    index++; // skip opening '"'
    let out = "";
    let prevHighSurrogate = false;
    while (index < len) {
      const code = stringCharCodeAt(source, index++);
      if (code === 0x22) {
        if (prevHighSurrogate) return policyStop();
        return out;
      }
      if (code < 0x20) return policyStop();
      let unit: number;
      if (code === 0x5c) {
        if (index >= len) return policyStop();
        const esc = stringCharCodeAt(source, index++);
        if (esc === 0x22) unit = 0x22;
        else if (esc === 0x5c) unit = 0x5c;
        else if (esc === 0x2f) unit = 0x2f;
        else if (esc === 0x62) unit = 0x08;
        else if (esc === 0x66) unit = 0x0c;
        else if (esc === 0x6e) unit = 0x0a;
        else if (esc === 0x72) unit = 0x0d;
        else if (esc === 0x74) unit = 0x09;
        else if (esc === 0x75) unit = parseHex4();
        else return policyStop();
      } else {
        unit = code;
      }
      if (prevHighSurrogate) {
        if (unit < 0xdc00 || unit > 0xdfff) return policyStop();
        prevHighSurrogate = false;
      } else if (unit >= 0xd800 && unit <= 0xdbff) {
        prevHighSurrogate = true;
      } else if (unit >= 0xdc00 && unit <= 0xdfff) {
        return policyStop();
      }
      out += StringFromCharCode(unit);
    }
    return policyStop();
  };
  const parseLiteral = (word: string, value: unknown): unknown => {
    const wLen = word.length;
    if (index + wLen > len) return policyStop();
    for (let i = 0; i < wLen; i++) {
      if (stringCharCodeAt(source, index + i) !== stringCharCodeAt(word, i)) {
        return policyStop();
      }
    }
    index += wLen;
    return value;
  };
  const parseValue = (depth: number): unknown => {
    if (depth > 8 || ++nodes > 500_000) return policyStop();
    skipWs();
    if (index >= len) return policyStop();
    const c = stringCharCodeAt(source, index);
    if (c === 0x22) return parseString();
    if (c === 0x74) return parseLiteral("true", true);
    if (c === 0x66) return parseLiteral("false", false);
    if (c === 0x6e) return parseLiteral("null", null);
    if (c === 0x5b) {
      index++;
      skipWs();
      const items: unknown[] = [];
      if (index < len && stringCharCodeAt(source, index) === 0x5d) {
        index++;
        return items;
      }
      for (let count = 0; ; count++) {
        if (count >= 65_536) return policyStop("CAPACITY_EXCEEDED");
        defineElement(items, count, parseValue(depth + 1));
        skipWs();
        if (index >= len) return policyStop();
        const sep = stringCharCodeAt(source, index++);
        if (sep === 0x5d) return items;
        if (sep !== 0x2c) return policyStop();
      }
    }
    if (c === 0x7b) {
      index++;
      skipWs();
      const obj = ObjectCreate(null) as Record<string, unknown>;
      if (index < len && stringCharCodeAt(source, index) === 0x7d) {
        index++;
        return obj;
      }
      for (let count = 0; ; count++) {
        skipWs();
        if (index >= len || stringCharCodeAt(source, index) !== 0x22 || count >= 32) {
          return policyStop();
        }
        const key = parseString();
        if (
          ObjectHasOwn(obj, key) ||
          key === "__proto__" ||
          key === "constructor" ||
          key === "prototype"
        ) {
          return policyStop();
        }
        skipWs();
        if (index >= len || stringCharCodeAt(source, index++) !== 0x3a) {
          return policyStop();
        }
        ObjectDefineProperty(obj, key, dataDescriptor(parseValue(depth + 1)));
        skipWs();
        if (index >= len) return policyStop();
        const sep = stringCharCodeAt(source, index++);
        if (sep === 0x7d) return obj;
        if (sep !== 0x2c) return policyStop();
      }
    }
    const start = index;
    if (c === 0x2d) index++;
    if (index >= len) return policyStop();
    const firstDigit = stringCharCodeAt(source, index);
    if (firstDigit === 0x30) {
      index++;
      if (index < len) {
        const next = stringCharCodeAt(source, index);
        if (next >= 0x30 && next <= 0x39) return policyStop();
      }
    } else if (firstDigit >= 0x31 && firstDigit <= 0x39) {
      index++;
      let digits = 1;
      while (index < len) {
        const d = stringCharCodeAt(source, index);
        if (d >= 0x30 && d <= 0x39) {
          index++;
          if (++digits > 16) return policyStop();
        } else {
          break;
        }
      }
    } else {
      return policyStop();
    }
    const encoded = stringSlice(source, start, index);
    if (encoded === "-0") return policyStop();
    const parsed = NumberCtor(encoded);
    if (!NumberIsSafeInteger(parsed) || ObjectIs(parsed, -0)) return policyStop();
    return parsed;
  };
  const parsed = parseValue(0);
  skipWs();
  if (index !== len) return policyStop();
  return parsed;
}

function strictJson(bytes: Uint8Array<ArrayBuffer>): unknown {
  let text: string;
  try {
    text = textDecode(nativeDecoder, bytes);
  } catch {
    return policyStop();
  }
  if (text.length > 0 && stringCharCodeAt(text, 0) === 0xfeff) return policyStop();
  return strictParseJsonText(text);
}

function serializeTileRef(t: TileRef): string {
  return (
    '{"byteLength":' +
    t.byteLength +
    ',"sha256":' +
    quoteJsonString(t.sha256) +
    ',"x":' +
    t.x +
    ',"y":' +
    t.y +
    ',"z":' +
    t.z +
    "}"
  );
}

function strictEncodeManifestBytes(
  m: MapManifest,
  includeSignature: boolean,
): Uint8Array<ArrayBuffer> {
  let tilesJson = "[";
  for (let i = 0; i < m.tiles.length; i++) {
    if (i > 0) tilesJson += ",";
    tilesJson += serializeTileRef(m.tiles[i]!);
  }
  tilesJson += "]";
  const json =
    '{"attribution":' +
    quoteJsonString(m.attribution) +
    ',"datasetId":' +
    quoteJsonString(m.datasetId) +
    ',"expiresAtMs":' +
    m.expiresAtMs +
    ',"format":' +
    quoteJsonString(m.format) +
    ',"grid":' +
    quoteJsonString(m.grid) +
    ',"issuedAtMs":' +
    m.issuedAtMs +
    ',"license":' +
    quoteJsonString(m.license) +
    (includeSignature ? ',"signature":' + quoteJsonString(m.signature) : "") +
    ',"tiles":' +
    tilesJson +
    ',"v":' +
    m.v +
    ',"version":' +
    quoteJsonString(m.version) +
    "}";
  const encoded = textEncode(nativeEncoder, json);
  try {
    const byteLen = ReflectApply(typedArrayByteLengthGet, encoded, []) as number;
    const out = new NativeUint8Array(byteLen);
    if (byteLen > 0) {
      const srcBuf = ReflectApply(typedArrayBufferGet, encoded, []) as ArrayBuffer;
      const srcOff = ReflectApply(typedArrayByteOffsetGet, encoded, []) as number;
      const outBuf = ReflectApply(typedArrayBufferGet, out, []) as ArrayBuffer;
      const srcView = new NativeDataView(srcBuf, srcOff, byteLen);
      const dstView = new NativeDataView(outBuf, 0, byteLen);
      for (let i = 0; i < byteLen; i++) {
        dataViewSetUint8(dstView, i, dataViewGetUint8(srcView, i));
      }
    }
    return out;
  } finally {
    try {
      typedArrayFill(encoded, 0);
    } catch {
      /* Best-effort wipe. */
    }
  }
}

function assertStrictCanonical(bytes: Uint8Array<ArrayBuffer>, m: MapManifest): void {
  const expected = strictEncodeManifestBytes(m, true);
  try {
    const aLen = ReflectApply(typedArrayByteLengthGet, bytes, []) as number;
    const bLen = ReflectApply(typedArrayByteLengthGet, expected, []) as number;
    if (aLen !== bLen) return policyStop();
    if (aLen === 0) return;
    const aBuf = ReflectApply(typedArrayBufferGet, bytes, []) as ArrayBuffer;
    const aOff = ReflectApply(typedArrayByteOffsetGet, bytes, []) as number;
    const bBuf = ReflectApply(typedArrayBufferGet, expected, []) as ArrayBuffer;
    const bOff = ReflectApply(typedArrayByteOffsetGet, expected, []) as number;
    const aView = new NativeDataView(aBuf, aOff, aLen);
    const bView = new NativeDataView(bBuf, bOff, bLen);
    for (let i = 0; i < aLen; i++) {
      if (dataViewGetUint8(aView, i) !== dataViewGetUint8(bView, i)) {
        return policyStop();
      }
    }
  } finally {
    try {
      typedArrayFill(expected, 0);
    } catch {
      /* Best-effort wipe. */
    }
  }
}

async function strictSha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  if (!nativeSubtle) return policyStop();
  const buf = await ReflectApply(nativeSubtle.digest, nativeSubtle.subtle, ["SHA-256", bytes]);
  let byteLen: number;
  try {
    byteLen = ReflectApply(arrayBufferByteLengthGet, buf, []) as number;
  } catch {
    return policyStop();
  }
  if (byteLen !== 32) return policyStop();
  const view = new NativeDataView(buf, 0, 32);
  let out = "";
  try {
    for (let i = 0; i < 32; i++) {
      const b = dataViewGetUint8(view, i);
      out += HEX_CHARS[b >>> 4]! + HEX_CHARS[b & 0x0f]!;
    }
    return out;
  } finally {
    try {
      typedArrayFill(new NativeUint8Array(buf, 0, 32), 0);
    } catch {
      /* Best-effort wipe. */
    }
  }
}

const COMPONENT_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
const GEOHASH_ALPHABET = "0123456789bcdefghjkmnpqrstuvwxyz";
const GEOHASH_TABLE = (() => {
  const table = new NativeInt8Array(128);
  typedArrayFill(table as unknown as Uint8Array, -1);
  for (let i = 0; i < GEOHASH_ALPHABET.length; i++) {
    table[stringCharCodeAt(GEOHASH_ALPHABET, i)] = i;
  }
  return table;
})();

const TILE_REF_KEYS = ObjectFreeze(["z", "x", "y", "sha256", "byteLength"]);
const MANIFEST_KEYS = ObjectFreeze([
  "v",
  "datasetId",
  "version",
  "grid",
  "format",
  "tiles",
  "license",
  "attribution",
  "issuedAtMs",
  "expiresAtMs",
  "signature",
]);
const DECODE_LIMIT_KEYS = ObjectFreeze([
  "compressedBytes",
  "decompressedBytes",
  "features",
  "coordinates",
]);
const VALIDATOR_OPTION_KEYS = ObjectFreeze([
  "scope",
  "isCurrent",
  "nowMs",
  "licenses",
  "lookup",
]);
const SIGNING_PROFILE_KEYS = ObjectFreeze(["id", "parseSignature", "verify"]);
const REGION_KEYS = ObjectFreeze([
  "v",
  "precision",
  "cells",
  "source",
  "epoch",
  "expiresAtMs",
  "diagonalM",
  "widthM",
  "heightM",
]);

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

function strictData(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof input !== "object" || input === null) return policyStop();
  let proto: unknown;
  let own: (string | symbol)[];
  try {
    if (ArrayIsArray(input)) return policyStop();
    proto = ObjectGetPrototypeOf(input);
    if (proto !== ObjectPrototype && proto !== null) return policyStop();
    own = ReflectOwnKeys(input);
  } catch {
    return policyStop();
  }
  if (own.length !== keys.length) return policyStop();
  const allowed = new NativeSet<string>();
  for (let i = 0; i < keys.length; i++) setAdd(allowed, keys[i]!);
  for (let i = 0; i < own.length; i++) {
    const kd = ObjectGetOwnPropertyDescriptor(own, i);
    if (!kd || !ObjectHasOwn(kd, "value") || typeof kd.value !== "string" || !setHas(allowed, kd.value)) {
      return policyStop();
    }
  }
  const out = ObjectCreate(null) as Record<string, unknown>;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    let d: PropertyDescriptor | undefined;
    try {
      d = ObjectGetOwnPropertyDescriptor(input, k);
    } catch {
      return policyStop();
    }
    if (!d || d.enumerable !== true || !ObjectHasOwn(d, "value")) return policyStop();
    ObjectDefineProperty(out, k, dataDescriptor(d.value));
  }
  return out;
}

function strictList(input: unknown, max: number): readonly unknown[] {
  let len: number;
  try {
    if (!ArrayIsArray(input) || ObjectGetPrototypeOf(input) !== ArrayPrototype) return policyStop();
    const lenDesc = ObjectGetOwnPropertyDescriptor(input, "length");
    if (
      !lenDesc ||
      !ObjectHasOwn(lenDesc, "value") ||
      typeof lenDesc.value !== "number" ||
      !NumberIsSafeInteger(lenDesc.value) ||
      ObjectIs(lenDesc.value, -0)
    ) {
      return policyStop();
    }
    len = lenDesc.value;
  } catch {
    return policyStop();
  }
  if (len < 0) return policyStop();
  if (len > max) return policyStop("CAPACITY_EXCEEDED");
  try {
    if (ReflectOwnKeys(input as object).length !== len + 1) return policyStop();
  } catch {
    return policyStop();
  }
  const out: unknown[] = [];
  for (let i = 0; i < len; i++) {
    let d: PropertyDescriptor | undefined;
    try {
      d = ObjectGetOwnPropertyDescriptor(input, i);
    } catch {
      return policyStop();
    }
    if (!d || d.enumerable !== true || !ObjectHasOwn(d, "value")) return policyStop();
    defineElement(out, i, d.value);
  }
  return out;
}

function strictInt(input: unknown, min = 0, max = MAX_SAFE_INTEGER): number {
  if (
    typeof input !== "number" ||
    !NumberIsSafeInteger(input) ||
    ObjectIs(input, -0) ||
    input < min ||
    input > max
  ) {
    return policyStop();
  }
  return input;
}

function strictFinite(input: unknown, min: number, max: number): number {
  if (
    typeof input !== "number" ||
    !NumberIsFinite(input) ||
    ObjectIs(input, -0) ||
    input < min ||
    input > max
  ) {
    return policyStop();
  }
  return input;
}

function strictHex(input: unknown, length: number): string {
  if (typeof input !== "string" || input.length !== length) return policyStop();
  for (let i = 0; i < length; i++) {
    const c = stringCharCodeAt(input, i);
    if (!((c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x66))) return policyStop();
  }
  return input;
}

function strictPolicyText(input: unknown, max: number, empty = false): string {
  if (typeof input !== "string" || input.length > max || (!empty && input.length === 0)) {
    return policyStop();
  }
  const len = input.length;
  for (let i = 0; i < len; i++) {
    const c = stringCharCodeAt(input, i);
    if (
      c <= 0x1f ||
      (c >= 0x7f && c <= 0x9f) ||
      c === 0x061c ||
      c === 0x200e ||
      c === 0x200f ||
      (c >= 0x202a && c <= 0x202e) ||
      (c >= 0x2066 && c <= 0x2069)
    ) {
      return policyStop();
    }
    if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 >= len) return policyStop();
      const next = stringCharCodeAt(input, i + 1);
      if (next < 0xdc00 || next > 0xdfff) return policyStop();
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return policyStop();
    }
  }
  return input;
}

interface StrictGeoBounds {
  readonly south: number;
  readonly north: number;
  readonly west: number;
  readonly east: number;
}

function decodeGeohashBounds(cell: unknown): StrictGeoBounds {
  if (typeof cell !== "string" || cell.length < 4 || cell.length > 7) return policyStop();
  let south = -90;
  let north = 90;
  let west = -180;
  let east = 180;
  let bit = 0;
  for (let i = 0; i < cell.length; i++) {
    const code = stringCharCodeAt(cell, i);
    if (code > 127) return policyStop();
    const val = GEOHASH_TABLE[code]!;
    if (val < 0) return policyStop();
    for (let shift = 4; shift >= 0; shift--, bit++) {
      const high = (val & (1 << shift)) !== 0;
      if ((bit & 1) === 0) {
        const mid = (west + east) / 2;
        if (high) west = mid;
        else east = mid;
      } else {
        const mid = (south + north) / 2;
        if (high) south = mid;
        else north = mid;
      }
    }
  }
  return ObjectFreeze({ south, north, west, east });
}

interface StrictRegionInfo {
  readonly cells: readonly string[];
  readonly bounds: readonly StrictGeoBounds[];
  readonly expiresAtMs: number;
}

function validateStrictDiscoveryRegion(input: unknown, nowMs: number): StrictRegionInfo {
  const raw = strictData(input, REGION_KEYS);
  if (raw.v !== 1) return policyStop("UNSUPPORTED_VERSION");
  const precision = raw.precision;
  if (precision !== 4 && precision !== 5 && precision !== 6 && precision !== 7) return policyStop();
  const rawCells = strictList(raw.cells, 9);
  if (rawCells.length === 0) return policyStop();
  const cells: string[] = [];
  const boxes: StrictGeoBounds[] = [];
  const seenCells = new NativeSet<string>();
  for (let i = 0; i < rawCells.length; i++) {
    const cell = rawCells[i];
    if (typeof cell !== "string" || cell.length !== precision) return policyStop();
    if (setHas(seenCells, cell)) return policyStop();
    if (i > 0 && !(cells[i - 1]! < cell)) return policyStop();
    setAdd(seenCells, cell);
    const box = decodeGeohashBounds(cell);
    defineElement(cells, i, cell);
    defineElement(boxes, i, box);
  }
  if (raw.source !== "blurred" && raw.source !== "manual") return policyStop();
  const now = strictInt(nowMs);
  const expiry = strictInt(raw.expiresAtMs);
  if (expiry <= now) return policyStop("EXPIRED");
  if (expiry - now > 900_000) return policyStop();
  strictHex(raw.epoch, 32);

  let south = boxes[0]!.south;
  let north = boxes[0]!.north;
  const intervals = ObjectCreate(null) as Record<number, { start: number; end: number }>;
  for (let i = 0; i < boxes.length; i++) {
    const box = boxes[i]!;
    if (box.south < south) south = box.south;
    if (box.north > north) north = box.north;
    intervals[i] = { start: box.west + 180, end: box.east + 180 };
  }
  if (south > 85 || north < -85) return policyStop("UNSUPPORTED_LATITUDE");
  // Insertion sort (at most 9 intervals).
  for (let i = 1; i < boxes.length; i++) {
    const cur = intervals[i]!;
    let j = i - 1;
    while (j >= 0 && intervals[j]!.start > cur.start) {
      intervals[j + 1] = intervals[j]!;
      j--;
    }
    intervals[j + 1] = cur;
  }
  let largestGap = intervals[0]!.start + 360 - intervals[boxes.length - 1]!.end;
  for (let i = 1; i < boxes.length; i++) {
    const g = intervals[i]!.start - intervals[i - 1]!.end;
    if (g > largestGap) largestGap = g;
  }
  const lonSpan = 360 - MathMax(0, largestGap);
  const radians = MATH_PI / 180;
  const closestLatitude = south <= 0 && north >= 0 ? 0 : MathMin(MathAbs(south), MathAbs(north));
  const widthM = EARTH_RADIUS_M * lonSpan * radians * MathCos(closestLatitude * radians);
  const heightM = EARTH_RADIUS_M * (north - south) * radians;
  const diagonalM = MathHypot(widthM, heightM);
  if (diagonalM > 50_000) return policyStop("UNSUPPORTED_RESOLUTION");
  if (MathAbs(strictFinite(raw.widthM, 0, 50_000) - widthM) > 1e-6) return policyStop();
  if (MathAbs(strictFinite(raw.heightM, 0, 50_000) - heightM) > 1e-6) return policyStop();
  if (MathAbs(strictFinite(raw.diagonalM, 0, 50_000) - diagonalM) > 1e-6) return policyStop();

  return ObjectFreeze({ cells: ObjectFreeze(cells), bounds: ObjectFreeze(boxes), expiresAtMs: expiry });
}

export const MAP_LIMITS = ObjectFreeze({
  manifestBytes: 2 * 1024 * 1024,
  entries: 50000,
  compressedBytes: 2 * 1024 * 1024,
  decompressedBytes: 8 * 1024 * 1024,
  features: 100000,
  coordinates: 1000000,
  bundleTiles: 256,
  bundleBytes: 20 * 1024 * 1024,
  concurrency: 2,
  deadlineMs: 60000,
  retries: 1,
});
export interface TileRef {
  readonly z: number;
  readonly x: number;
  readonly y: number;
  readonly sha256: string;
  readonly byteLength: number;
}
export interface MapManifest {
  readonly v: 1;
  readonly datasetId: string;
  readonly version: string;
  readonly grid: "xyz-v1";
  readonly format: "mvt-2.1";
  readonly tiles: readonly TileRef[];
  readonly license: string;
  readonly attribution: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly signature: string;
}
const component = (v: unknown): string => {
  const s = strictPolicyText(v, 128);
  if (!regexpTest(COMPONENT_RE, s) || s === "." || s === "..") return policyStop();
  return s;
};
const ref = (input: unknown): TileRef => {
  const r = strictData(input, TILE_REF_KEYS);
  const z = strictInt(r.z, 0, 14);
  const n = 2 ** z;
  return ObjectFreeze({
    z,
    x: strictInt(r.x, 0, n - 1),
    y: strictInt(r.y, 0, n - 1),
    sha256: strictHex(r.sha256, 64),
    byteLength: strictInt(r.byteLength, 0, MAP_LIMITS.compressedBytes),
  });
};
function manifest(input: unknown): MapManifest {
  const r = strictData(input, MANIFEST_KEYS);
  if (r.v !== 1 || r.grid !== "xyz-v1" || r.format !== "mvt-2.1") {
    return policyStop("UNSUPPORTED_VERSION");
  }
  const rawTiles = strictList(r.tiles, 50000);
  const tiles: TileRef[] = [];
  const seenTileKeys = new NativeSet<string>();
  for (let i = 0; i < rawTiles.length; i++) {
    const t = ref(rawTiles[i]);
    const k = `${t.z}/${t.x}/${t.y}`;
    if (setHas(seenTileKeys, k)) return policyStop();
    setAdd(seenTileKeys, k);
    defineElement(tiles, i, t);
  }
  if ((ReflectApply(setSizeGet, seenTileKeys, []) as number) !== tiles.length) return policyStop();
  const issuedAtMs = strictInt(r.issuedAtMs);
  const expiresAtMs = strictInt(r.expiresAtMs);
  if (expiresAtMs <= issuedAtMs) return policyStop();
  return ObjectFreeze({
    v: 1,
    datasetId: component(r.datasetId),
    version: component(r.version),
    grid: "xyz-v1",
    format: "mvt-2.1",
    tiles: ObjectFreeze(tiles),
    license: strictPolicyText(r.license, 128),
    attribution: strictPolicyText(r.attribution, 2000),
    issuedAtMs,
    expiresAtMs,
    signature: strictPolicyText(r.signature, 2048),
  });
}
export const parseMapManifest = (input: unknown): PolicyResult<MapManifest> =>
  policyResult(() => manifest(input));
export const encodeMapManifest = (
  input: unknown,
): PolicyResult<Uint8Array<ArrayBuffer>> =>
  policyResult(() => {
    const b = strictEncodeManifestBytes(manifest(input), true);
    const byteLength = ReflectApply(typedArrayByteLengthGet, b, []) as number;
    if (byteLength > MAP_LIMITS.manifestBytes) {
      try {
        typedArrayFill(b, 0);
      } catch {
        /* Best-effort wipe. */
      }
      return policyStop("CAPACITY_EXCEEDED");
    }
    return b;
  });
export const mapTileKey = (
  datasetId: unknown,
  version: unknown,
  input: unknown,
): PolicyResult<string> =>
  policyResult(() => {
    const t = ref(input);
    return `${component(datasetId)}/${component(version)}/${t.z}/${t.x}/${t.y}/${t.sha256}`;
  });
/** Wrapping/clipping applies to map display only; it never rewrites a location claim. */
export const xyzForDisplay = (
  lat: number,
  lon: number,
  zoom: number,
): PolicyResult<
  Readonly<{ z: number; x: number; y: number; latitudeClipped: boolean }>
> =>
  policyResult(() => {
    strictFinite(lat, -90, 90);
    strictFinite(lon, -1e9, 1e9);
    const z = strictInt(zoom, 0, 14);
    const n = 2 ** z;
    const clipped = MathMin(85.05112878, MathMax(-85.05112878, lat));
    const wrapped = ((((lon + 180) % 360) + 360) % 360) - 180;
    const r = (clipped * MATH_PI) / 180;
    return ObjectFreeze({
      z,
      x: MathMin(n - 1, MathMax(0, MathFloor(((wrapped + 180) / 360) * n))) || 0,
      y:
        MathMin(
          n - 1,
          MathMax(
            0,
            MathFloor(((1 - MathAsinh(MathTan(r)) / MATH_PI) / 2) * n),
          ),
        ) || 0,
      latitudeClipped: clipped !== lat,
    });
  });
export function checkMapDecodeLimits(input: unknown) {
  return policyResult(() => {
    const r = strictData(input, DECODE_LIMIT_KEYS);
    strictInt(r.compressedBytes, 0, MAP_LIMITS.compressedBytes);
    strictInt(r.decompressedBytes, 0, MAP_LIMITS.decompressedBytes);
    strictInt(r.features, 0, MAP_LIMITS.features);
    strictInt(r.coordinates, 0, MAP_LIMITS.coordinates);
    return ObjectFreeze({
      withinBounds: true as const,
      decodeApproved: false as const,
    });
  });
}
export interface MapEvidence {
  readonly manifestDigest: string;
  readonly datasetId: string;
  readonly version: string;
  readonly tileCount: number;
  readonly expiresAtMs: number;
  readonly attribution: string;
  readonly stale: boolean;
  readonly decodeApproved: false;
  readonly networkExecutionAllowed: false;
}
export interface MapSigningProfile {
  readonly id: string;
  readonly parseSignature: (input: unknown) => string;
  /** Owns exact approved content-registry envelope/signing bytes, never guessed here. */ readonly verify: (
    request: Readonly<{
      canonicalPayload: Uint8Array;
      signature: string;
      signal: AbortSignal;
    }>,
  ) => Promise<boolean>;
}
export interface MapValidationOptions {
  readonly scope: PolicyScope;
  readonly isCurrent: (scope: PolicyScope) => boolean;
  readonly nowMs: () => number;
  readonly licenses: readonly string[];
  readonly lookup: (
    datasetId: string,
    version: string,
  ) => MapSigningProfile | null;
}
export interface MapBundleProjection {
  readonly mode: "offline-bundle" | "consented-gateway";
  readonly manifestDigest: string;
  readonly bundleId: string;
  readonly tiles: readonly TileRef[];
  readonly tileCount: number;
  readonly maxBytes: number;
  readonly consentGeneration: number | null;
  readonly maxConcurrency: 2;
  readonly deadlineMs: 60000;
  readonly retries: 1;
  readonly networkExecutionAllowed: false;
  readonly transportPolicyId: null;
}
export interface MapValidator {
  validate(bytes: unknown): Promise<PolicyResult<MapEvidence>>;
  verifyTile(
    evidence: MapEvidence,
    reference: unknown,
    bytes: unknown,
  ): Promise<
    PolicyResult<
      Readonly<{
        hashVerified: true;
        decodeApproved: false;
        cacheApproved: false;
        tileKey: string;
      }>
    >
  >;
  plan(
    evidence: MapEvidence,
    region: unknown,
    zoom: number,
    mode: "offline-bundle" | "consented-gateway" | "strict-routed",
    consent?: LocationConsent,
  ): Promise<PolicyResult<MapBundleProjection>>;
  close(): void;
}
interface ProofRecord {
  readonly manifest: MapManifest;
  readonly manifestDigest: string;
  readonly tileByKey: Map<string, TileRef>;
}
export function createMapValidator(
  options?: MapValidationOptions,
): PolicyResult<MapValidator> {
  return policyResult(() => {
    if (options === undefined) {
      const unconfigured = ObjectFreeze({
        ok: false as const,
        error: ObjectFreeze({ code: "MAP_UNCONFIGURED" as const }),
      });
      const unavailable = async () => unconfigured;
      return ObjectFreeze({
        validate: unavailable,
        verifyTile: unavailable,
        plan: unavailable,
        close() {},
      });
    }
    const opts = strictData(options, VALIDATOR_OPTION_KEYS);
    const owner = createPolicyOwner(
      opts.scope,
      opts.isCurrent as MapValidationOptions["isCurrent"],
    );
    const clock = opts.nowMs as MapValidationOptions["nowMs"];
    const lookup = opts.lookup as MapValidationOptions["lookup"];
    const rawLicenses = strictList(opts.licenses, 128);
    const licenses = new NativeSet<string>();
    for (let i = 0; i < rawLicenses.length; i++) {
      setAdd(licenses, strictPolicyText(rawLicenses[i], 128));
    }
    if (typeof clock !== "function" || typeof lookup !== "function") {
      return policyStop();
    }
    const proofs = new NativeWeakMap<object, ProofRecord>();
    let lastNow = -1;
    const now = (): number => {
      const n = strictInt(ReflectApply(clock, undefined, []));
      owner.guard();
      if (n < lastNow) {
        owner.close();
        return policyStop("CLOCK_ROLLBACK");
      }
      lastNow = n;
      return n;
    };
    const proofOf = (e: MapEvidence): ProofRecord => {
      owner.guard();
      const p = typeof e === "object" && e !== null ? weakMapGet(proofs, e) : undefined;
      if (!p) return policyStop("INTEGRITY_FAILURE");
      return p;
    };
    return ObjectFreeze({
      close: owner.close,
      validate: (input: unknown) =>
        owner.run(async (signal) => {
          const bytes = owner.own(strictCopyBytes(input, MAP_LIMITS.manifestBytes));
          let p: MapManifest;
          let digest: string;
          try {
            p = manifest(strictJson(bytes));
            assertStrictCanonical(bytes, p);
            if (!setHas(licenses, p.license)) return policyStop("UNSUPPORTED_LICENSE");
            const selected = ReflectApply(lookup, undefined, [p.datasetId, p.version]);
            owner.guard();
            if (selected === null) return policyStop("MAP_UNCONFIGURED");
            const profile = strictData(selected, SIGNING_PROFILE_KEYS);
            strictPolicyText(profile.id, 128);
            if (
              typeof profile.parseSignature !== "function" ||
              typeof profile.verify !== "function"
            ) {
              return policyStop("MAP_UNCONFIGURED");
            }
            const parseSignature =
              profile.parseSignature as MapSigningProfile["parseSignature"];
            const verify = profile.verify as MapSigningProfile["verify"];
            const signature = strictPolicyText(
              ReflectApply(parseSignature, undefined, [p.signature]),
              2048,
            );
            owner.guard();
            const payload = owner.own(strictEncodeManifestBytes(p, false));
            let verified = false;
            try {
              const verifyReq = ObjectFreeze({ canonicalPayload: payload, signature, signal });
              verified = (await ReflectApply(verify, undefined, [verifyReq])) === true;
            } finally {
              owner.release(payload);
            }
            if (!verified) return policyStop("BAD_SIGNATURE");
            owner.guard();
            digest = await strictSha256Hex(bytes);
          } finally {
            owner.release(bytes);
          }
          owner.guard();
          const current = now();
          if (p.issuedAtMs > current) return policyStop();
          const tileByKey = new NativeMap<string, TileRef>();
          for (let i = 0; i < p.tiles.length; i++) {
            const t = p.tiles[i]!;
            mapSet(tileByKey, `${t.z}/${t.x}/${t.y}`, t);
          }
          const evidence: MapEvidence = ObjectFreeze({
            manifestDigest: digest,
            datasetId: p.datasetId,
            version: p.version,
            tileCount: p.tiles.length,
            expiresAtMs: p.expiresAtMs,
            attribution: p.attribution,
            stale: current >= p.expiresAtMs,
            decodeApproved: false,
            networkExecutionAllowed: false,
          });
          weakMapSet(proofs, evidence, ObjectFreeze({ manifest: p, manifestDigest: digest, tileByKey }));
          return evidence;
        }),
      verifyTile: (e: MapEvidence, inputRef: unknown, inputBytes: unknown) =>
        owner.run(async () => {
          const record = proofOf(e);
          const p = record.manifest;
          const r = ref(inputRef);
          const known = mapGet(record.tileByKey, `${r.z}/${r.x}/${r.y}`);
          if (
            !known ||
            known.sha256 !== r.sha256 ||
            known.byteLength !== r.byteLength
          ) {
            return policyStop("INTEGRITY_FAILURE");
          }
          const bytes = owner.own(strictCopyBytes(inputBytes, MAP_LIMITS.compressedBytes));
          try {
            const actualLen = ReflectApply(typedArrayByteLengthGet, bytes, []) as number;
            if (actualLen !== r.byteLength || (await strictSha256Hex(bytes)) !== r.sha256) {
              return policyStop("HASH_MISMATCH");
            }
          } finally {
            owner.release(bytes);
          }
          owner.guard();
          now();
          return ObjectFreeze({
            hashVerified: true as const,
            decodeApproved: false as const,
            cacheApproved: false as const,
            tileKey:
              record.manifestDigest +
              "/" +
              p.datasetId +
              "/" +
              p.version +
              "/" +
              r.z +
              "/" +
              r.x +
              "/" +
              r.y +
              "/" +
              r.sha256,
          });
        }),
      plan: (
        e: MapEvidence,
        inputRegion: unknown,
        zoom: number,
        mode: "offline-bundle" | "consented-gateway" | "strict-routed",
        consent?: LocationConsent,
      ) => {
        let finalConsentSignal: AbortSignal | undefined;
        return owner.run(
          async () => {
            const record = proofOf(e);
            const p = record.manifest;
            if (mode === "strict-routed") return policyStop("ROUTING_UNSUPPORTED");
            if (mode !== "offline-bundle" && mode !== "consented-gateway") {
              return policyStop();
            }
            const at = now();
            if (p.expiresAtMs <= at) return policyStop("EXPIRED");
            let consentGeneration: number | null = null;
            if (mode === "consented-gateway") {
              const c = readConsent(consent, "mapFetch");
              owner.guard();
              if (c.tradeHash !== owner.scope.tradeHash) {
                return policyStop("CONSENT_REVOKED");
              }
              consentGeneration = c.generation;
              finalConsentSignal = c.signal;
            }
            const parsedRegion = validateStrictDiscoveryRegion(inputRegion, at);
            const z = strictInt(zoom, 10, 14);
            const n = 2 ** z;
            const xs = new NativeSet<number>();
            let minY = n;
            let maxY = -1;
            for (let i = 0; i < parsedRegion.bounds.length; i++) {
              const b = parsedRegion.bounds[i]!;
              const lat0 = b.south;
              const lat1 = b.north - 1e-12;
              const lon0 = b.west;
              const lon1 = b.east - 1e-12;
              for (let li = 0; li < 2; li++) {
                const lat = li === 0 ? lat0 : lat1;
                for (let lo = 0; lo < 2; lo++) {
                  const lon = lo === 0 ? lon0 : lon1;
                  const tile = xyzForDisplay(lat, lon, z);
                  if (!tile.ok) return policyStop(tile.error.code);
                  setAdd(xs, tile.value.x);
                  if (tile.value.y < minY) minY = tile.value.y;
                  if (tile.value.y > maxY) maxY = tile.value.y;
                }
              }
            }
            const xBuf = ObjectCreate(null) as Record<number, number>;
            let xLen = 0;
            setForEach(xs, (val) => {
              xBuf[xLen++] = val;
            });
            if (xLen === 0 || maxY < minY) return policyStop();
            for (let i = 1; i < xLen; i++) {
              const cur = xBuf[i]!;
              let j = i - 1;
              while (j >= 0 && xBuf[j]! > cur) {
                xBuf[j + 1] = xBuf[j]!;
                j--;
              }
              xBuf[j + 1] = cur;
            }
            let gap = -1;
            let start = 0;
            for (let i = 0; i < xLen; i++) {
              const next = xBuf[(i + 1) % xLen]! + (i === xLen - 1 ? n : 0);
              const w = next - xBuf[i]! - 1;
              if (w > gap) {
                gap = w;
                start = next % n;
              }
            }
            const width = n - gap;
            const tileCount = width * (maxY - minY + 1);
            if (tileCount > 256) return policyStop("BUDGET_EXCEEDED");
            const tiles: TileRef[] = [];
            let total = 0;
            for (let row = minY; row <= maxY; row++) {
              for (let c = 0; c < width; c++) {
                const column = (start + c) % n;
                const t = mapGet(record.tileByKey, `${z}/${column}/${row}`);
                if (!t) return policyStop("OUTSIDE_BUNDLE");
                defineElement(tiles, tiles.length, t);
                total += t.byteLength;
              }
            }
            if (total > MAP_LIMITS.bundleBytes) return policyStop("BUDGET_EXCEEDED");
            owner.guard();
            const finalNow = now();
            if (finalNow >= p.expiresAtMs || finalNow >= parsedRegion.expiresAtMs) {
              return policyStop("EXPIRED");
            }
            if (mode === "consented-gateway") {
              const c = readConsent(consent, "mapFetch");
              owner.guard();
              if (c.generation !== consentGeneration) {
                return policyStop("CONSENT_REVOKED");
              }
            }
            return ObjectFreeze({
              mode,
              manifestDigest: record.manifestDigest,
              bundleId: `${z}/${start}/${minY}/${width}/${maxY - minY + 1}`,
              tiles: ObjectFreeze(tiles),
              tileCount,
              maxBytes: total,
              consentGeneration,
              maxConcurrency: 2 as const,
              deadlineMs: 60000 as const,
              retries: 1 as const,
              networkExecutionAllowed: false as const,
              transportPolicyId: null,
            });
          },
          () => {
            if (finalConsentSignal !== undefined) {
              let aborted = true;
              try {
                aborted = ReflectApply(abortSignalAborted, finalConsentSignal, []) !== false;
              } catch {
                aborted = true;
              }
              if (aborted) return policyStop("CONSENT_REVOKED");
            }
          },
        );
      },
    });
  });
}
