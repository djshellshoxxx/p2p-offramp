/** Local-only bounded data discipline. No network, wallet, device or settlement authority. */
import {
  parseTradeBinding,
  sameBinding,
  type TradeBinding,
} from "../../schemas/index.ts";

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
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
const POSITIVE_INFINITY = Number.POSITIVE_INFINITY;
const BigIntCtor = BigInt;
const StringCtor = String;
const stringFromCharCode = String.fromCharCode;
const ErrorCtor = Error;
const NativeWeakMap = WeakMap;
const NativeWeakSet = WeakSet;
const NativeSet = Set;
const NativeUint8Array = Uint8Array;
const NativeDataView = DataView;

const uncurry =
  <T, A extends unknown[], R>(fn: (this: T, ...args: A) => R) =>
  (self: T, ...args: A): R =>
    ReflectApply(fn, self, args);

const weakMapGet = uncurry(WeakMap.prototype.get);
const weakMapSet = uncurry(WeakMap.prototype.set);
const weakSetHas = uncurry(WeakSet.prototype.has);
const weakSetAdd = uncurry(WeakSet.prototype.add);
const weakSetDelete = uncurry(WeakSet.prototype.delete);
const setHas = uncurry(Set.prototype.has);
const setAdd = uncurry(Set.prototype.add);
const utf8Encoder = new TextEncoder();
const utf8Encode = uncurry(TextEncoder.prototype.encode);
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const utf8Decode = uncurry(TextDecoder.prototype.decode);
const dataViewGetUint8 = uncurry(DataView.prototype.getUint8);
const dataViewSetUint8 = uncurry(DataView.prototype.setUint8);
const arrayBufferByteLengthGet = ObjectGetOwnPropertyDescriptor(
  ArrayBuffer.prototype,
  "byteLength",
)!.get!;
const TypedArrayProto = ObjectGetPrototypeOf(Uint8Array.prototype) as object;
const typedArrayByteLengthGet = ObjectGetOwnPropertyDescriptor(
  TypedArrayProto,
  "byteLength",
)!.get!;
const typedArrayByteOffsetGet = ObjectGetOwnPropertyDescriptor(
  TypedArrayProto,
  "byteOffset",
)!.get!;
const typedArrayBufferGet = ObjectGetOwnPropertyDescriptor(
  TypedArrayProto,
  "buffer",
)!.get!;
const typedArrayToStringTagGet = ObjectGetOwnPropertyDescriptor(
  TypedArrayProto,
  Symbol.toStringTag,
)!.get!;
const typedArrayFill = uncurry(
  (TypedArrayProto as Uint8Array).fill as (
    this: Uint8Array,
    value: number,
    start?: number,
    end?: number,
  ) => Uint8Array,
);
const typedArrayIndexOf = uncurry(
  (TypedArrayProto as Uint8Array).indexOf as (
    this: Uint8Array,
    searchElement: number,
    fromIndex?: number,
  ) => number,
);
const regexpExec = uncurry(RegExp.prototype.exec);
const regexpTest = (re: RegExp, value: string): boolean =>
  regexpExec(re, value) !== null;
const stringTrim = uncurry(String.prototype.trim);
const stringCharCodeAt = uncurry(String.prototype.charCodeAt);
const stringSlice = uncurry(String.prototype.slice);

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

export type CourierCode =
  | "MALFORMED"
  | "UNSUPPORTED_PROFILE"
  | "UNAUTHORIZED"
  | "STALE_REVISION"
  | "EXPIRED"
  | "MISSING_DEPENDENCY"
  | "CONFLICT"
  | "UNAVAILABLE"
  | "LIMIT_EXCEEDED"
  | "LOCKED"
  | "CANCELLED"
  | "UNKNOWN_OUTCOME"
  | "DEVICE_FAULT"
  | "CLOCK_UNCERTAIN";
export type CourierResult<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; code: CourierCode; retryable: false }>;

const errors = new NativeWeakMap<object, CourierCode>();
class Refused extends ErrorCtor {
  constructor(code: CourierCode) {
    super("Courier model operation refused.");
    weakMapSet(errors, this, code);
  }
}
export const stop = (code: CourierCode = "MALFORMED"): never => {
  throw new Refused(code);
};
export const failure = (code: CourierCode): CourierResult<never> =>
  ObjectFreeze({ ok: false, code, retryable: false });
export const success = <T>(value: T): CourierResult<T> =>
  ObjectFreeze({ ok: true, value });
export const codeOf = (error: unknown): CourierCode =>
  typeof error === "object" && error !== null
    ? (weakMapGet(errors, error) ?? "MALFORMED")
    : "MALFORMED";
export function result<T>(work: () => T): CourierResult<T> {
  if (typeof work !== "function") return failure("MALFORMED");
  try {
    return success(ReflectApply(work, undefined, []));
  } catch (error) {
    return failure(codeOf(error));
  }
}
export async function asyncResult<T>(
  work: () => Promise<T>,
): Promise<CourierResult<T>> {
  if (typeof work !== "function") return failure("MALFORMED");
  try {
    return success(await ReflectApply(work, undefined, []));
  } catch (error) {
    return failure(codeOf(error));
  }
}

function readDenseArrayLength(input: unknown): number {
  let isArr: boolean;
  let proto: unknown;
  let lenDesc: PropertyDescriptor | undefined;
  try {
    isArr = ArrayIsArray(input);
  } catch {
    return stop();
  }
  if (!isArr) return stop();
  try {
    proto = ObjectGetPrototypeOf(input);
  } catch {
    return stop();
  }
  if (proto !== ArrayPrototype) return stop();
  try {
    lenDesc = ObjectGetOwnPropertyDescriptor(input, "length");
  } catch {
    return stop();
  }
  if (!lenDesc || !ObjectHasOwn(lenDesc, "value")) return stop();
  const length = lenDesc.value;
  if (
    typeof length !== "number" ||
    !NumberIsSafeInteger(length) ||
    ObjectIs(length, -0) ||
    length < 0
  ) {
    return stop();
  }
  return length;
}

export function data(
  input: unknown,
  fields: readonly string[],
): Record<string, unknown> {
  if (!input || typeof input !== "object") return stop();
  const fieldCount = readDenseArrayLength(fields);
  let fieldOwnKeys: (string | symbol)[];
  try {
    fieldOwnKeys = ReflectOwnKeys(fields as object);
  } catch {
    return stop();
  }
  if (fieldOwnKeys.length !== fieldCount + 1) return stop();
  const allowed = new NativeSet<string>();
  const fieldList = ObjectCreate(null) as Record<number, string>;
  for (let i = 0; i < fieldCount; i++) {
    let fd: PropertyDescriptor | undefined;
    try {
      fd = ObjectGetOwnPropertyDescriptor(fields, i);
    } catch {
      return stop();
    }
    if (
      !fd ||
      fd.enumerable !== true ||
      !ObjectHasOwn(fd, "value") ||
      typeof fd.value !== "string" ||
      setHas(allowed, fd.value)
    ) {
      return stop();
    }
    setAdd(allowed, fd.value);
    fieldList[i] = fd.value;
  }
  let proto: unknown;
  let keys: (string | symbol)[];
  try {
    proto = ObjectGetPrototypeOf(input);
  } catch {
    return stop();
  }
  if (proto !== ObjectPrototype && proto !== null) return stop();
  try {
    keys = ReflectOwnKeys(input);
  } catch {
    return stop();
  }
  if (keys.length !== fieldCount) return stop();
  for (let i = 0; i < fieldCount; i++) {
    const kd = ObjectGetOwnPropertyDescriptor(keys, i);
    if (!kd || !ObjectHasOwn(kd, "value")) return stop();
    const k = kd.value;
    if (typeof k !== "string" || !setHas(allowed, k)) return stop();
  }
  const out = ObjectCreate(null) as Record<string, unknown>;
  for (let i = 0; i < fieldCount; i++) {
    const key = fieldList[i]!;
    let d: PropertyDescriptor | undefined;
    try {
      d = ObjectGetOwnPropertyDescriptor(input, key);
    } catch {
      return stop();
    }
    if (!d || d.enumerable !== true || !ObjectHasOwn(d, "value")) {
      return stop();
    }
    ObjectDefineProperty(out, key, dataDescriptor(d.value));
  }
  return out;
}

export function list(input: unknown, max: number): unknown[] {
  if (
    typeof max !== "number" ||
    !NumberIsSafeInteger(max) ||
    ObjectIs(max, -0) ||
    max < 0
  ) {
    return stop();
  }
  const length = readDenseArrayLength(input);
  if (length > max) return stop("LIMIT_EXCEEDED");
  let ownKeys: (string | symbol)[];
  try {
    ownKeys = ReflectOwnKeys(input as object);
  } catch {
    return stop();
  }
  if (ownKeys.length !== length + 1) return stop();
  const out: unknown[] = [];
  for (let i = 0; i < length; i++) {
    let d: PropertyDescriptor | undefined;
    try {
      d = ObjectGetOwnPropertyDescriptor(input as object, i);
    } catch {
      return stop();
    }
    if (!d || d.enumerable !== true || !ObjectHasOwn(d, "value")) {
      return stop();
    }
    defineElement(out, i, d.value);
  }
  return out;
}

const invalidText =
  /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff\uffa0\ufff9-\uffff\ud800-\udfff\u{e0000}-\u{e007f}\p{Noncharacter_Code_Point}]/u;
const HEX_RE = /^[0-9a-f]{64}$/;
const UNITS_RE = /^(0|[1-9][0-9]{0,77})$/;
const MAX_BOUNDED_UINT = 10n ** 78n;

export function text(input: unknown, max = 128): string {
  if (
    typeof max !== "number" ||
    !NumberIsSafeInteger(max) ||
    ObjectIs(max, -0) ||
    max <= 0 ||
    typeof input !== "string" ||
    !input.length ||
    input.length > max ||
    !stringTrim(input).length ||
    regexpTest(invalidText, input)
  ) {
    return stop();
  }
  const encoded = utf8Encode(utf8Encoder, input);
  const byteLength = ReflectApply(
    typedArrayByteLengthGet,
    encoded,
    [],
  ) as number;
  if (byteLength > max) return stop();
  return input;
}
export const hex = (input: unknown): string =>
  typeof input === "string" && regexpTest(HEX_RE, input) ? input : stop();
export const integer = (
  input: unknown,
  max: number = MAX_SAFE_INTEGER,
): number =>
  typeof max === "number" &&
  NumberIsSafeInteger(max) &&
  !ObjectIs(max, -0) &&
  max >= 0 &&
  typeof input === "number" &&
  NumberIsSafeInteger(input) &&
  !ObjectIs(input, -0) &&
  input >= 0 &&
  input <= max
    ? input
    : stop();
export const bool = (input: unknown): boolean =>
  typeof input === "boolean" ? input : stop();
export const choice = <T extends string>(
  input: unknown,
  values: readonly T[],
): T => {
  if (typeof input !== "string") return stop();
  const count = readDenseArrayLength(values);
  let ownKeys: (string | symbol)[];
  try {
    ownKeys = ReflectOwnKeys(values as object);
  } catch {
    return stop();
  }
  if (ownKeys.length !== count + 1) return stop();
  for (let i = 0; i < count; i++) {
    let d: PropertyDescriptor | undefined;
    try {
      d = ObjectGetOwnPropertyDescriptor(values, i);
    } catch {
      return stop();
    }
    if (!d || d.enumerable !== true || !ObjectHasOwn(d, "value")) {
      return stop();
    }
    if (d.value === input) return input as T;
  }
  return stop();
};
export const optional =
  <T>(parse: (input: unknown) => T) =>
  (input: unknown): T | null => {
    if (typeof parse !== "function") return stop();
    return input === null ? null : ReflectApply(parse, undefined, [input]);
  };
export const units = (input: unknown): string =>
  typeof input === "string" && regexpTest(UNITS_RE, input) ? input : stop();
export const uint = (input: unknown): bigint => BigIntCtor(units(input));
export const bounded = (input: bigint): bigint => {
  if (typeof input !== "bigint") return stop();
  return input >= 0n && input < MAX_BOUNDED_UINT
    ? input
    : stop("LIMIT_EXCEEDED");
};
export const add = (a: bigint, b: bigint): bigint =>
  bounded(bounded(a) + bounded(b));
export const subtract = (a: bigint, b: bigint): bigint => {
  const left = bounded(a);
  const right = bounded(b);
  return left >= right ? left - right : stop("CONFLICT");
};
export const increment = (n: number): number => {
  const current = integer(n);
  return current < MAX_SAFE_INTEGER ? current + 1 : stop("LIMIT_EXCEEDED");
};
const defaultKey = (item: unknown): string => StringCtor(item);
export function unique<T>(
  items: readonly T[],
  key: (item: T) => string = defaultKey,
): readonly T[] {
  if (typeof key !== "function") return stop();
  const length = readDenseArrayLength(items);
  let ownKeys: (string | symbol)[];
  try {
    ownKeys = ReflectOwnKeys(items as object);
  } catch {
    return stop();
  }
  if (ownKeys.length !== length + 1) return stop();
  const seen = new NativeSet<string>();
  const out: T[] = [];
  for (let i = 0; i < length; i++) {
    let d: PropertyDescriptor | undefined;
    try {
      d = ObjectGetOwnPropertyDescriptor(items as object, i);
    } catch {
      return stop();
    }
    if (!d || d.enumerable !== true || !ObjectHasOwn(d, "value")) {
      return stop();
    }
    const item = d.value as T;
    const k = ReflectApply(key, undefined, [item]);
    if (typeof k !== "string" || setHas(seen, k)) return stop();
    setAdd(seen, k);
    defineElement(out, i, item);
  }
  return ObjectFreeze(out);
}
export function binding(input: unknown): TradeBinding {
  try {
    return parseTradeBinding(input);
  } catch {
    return stop();
  }
}
export { sameBinding };
export type { TradeBinding };
export const MAX_PAYLOAD_BYTES = 16 * 1024;
const MAX_CANONICAL_DEPTH = 16;

function copyStrictUint8Array(
  bytes: unknown,
  maxBytes: number,
): Uint8Array<ArrayBuffer> {
  if (!bytes || typeof bytes !== "object") return stop();
  let tag: unknown;
  try {
    tag = ReflectApply(typedArrayToStringTagGet, bytes, []);
  } catch {
    return stop();
  }
  if (tag !== "Uint8Array") return stop();
  let byteLength: number;
  let byteOffset: number;
  let buffer: ArrayBufferLike;
  let backingByteLength: number;
  try {
    byteLength = ReflectApply(typedArrayByteLengthGet, bytes, []) as number;
    byteOffset = ReflectApply(typedArrayByteOffsetGet, bytes, []) as number;
    buffer = ReflectApply(typedArrayBufferGet, bytes, []) as ArrayBufferLike;
    // Intrinsic [[ArrayBufferData]] slot check: rejects SharedArrayBuffer without Symbol.hasInstance.
    backingByteLength = ReflectApply(
      arrayBufferByteLengthGet,
      buffer,
      [],
    ) as number;
    // O(1) ValidateTypedArray check: rejects detached and out-of-bounds resizable ArrayBuffer views.
    typedArrayIndexOf(bytes as Uint8Array, 0, byteLength);
  } catch {
    return stop();
  }
  if (
    typeof byteLength !== "number" ||
    !NumberIsSafeInteger(byteLength) ||
    byteLength < 0 ||
    byteLength > maxBytes ||
    typeof byteOffset !== "number" ||
    !NumberIsSafeInteger(byteOffset) ||
    byteOffset < 0 ||
    typeof backingByteLength !== "number" ||
    !NumberIsSafeInteger(backingByteLength) ||
    byteOffset + byteLength > backingByteLength
  ) {
    return stop();
  }
  let view: DataView;
  try {
    view = new NativeDataView(buffer, byteOffset, byteLength);
  } catch {
    return stop();
  }
  const copy = new NativeUint8Array(byteLength);
  const copyBuf = ReflectApply(typedArrayBufferGet, copy, []) as ArrayBuffer;
  const outView = new NativeDataView(copyBuf, 0, byteLength);
  for (let i = 0; i < byteLength; i++) {
    dataViewSetUint8(outView, i, dataViewGetUint8(view, i));
  }
  return copy;
}

function hexNibble(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x37;
  if (code >= 0x61 && code <= 0x66) return code - 0x57;
  return -1;
}

/**
 * Self-contained strict bounded JSON subset parser matching parseStrictJsonBytes semantics
 * without touching runtime globals (JSON.parse, Number, RegExp, TextDecoder) or Array.prototype.
 */
function parseStrictJsonText(source: string): unknown {
  const len = source.length;
  let index = 0;
  let nodes = 0;

  const skipWs = (): void => {
    while (index < len) {
      const c = stringCharCodeAt(source, index);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
        index++;
      } else {
        break;
      }
    }
  };

  const parseString = (): string => {
    index++; // skip opening '"'
    let out = "";
    let start = index;
    while (index < len) {
      const c = stringCharCodeAt(source, index++);
      if (c < 0x20) return stop();
      if (c === 0x22) {
        if (index - 1 > start) out += stringSlice(source, start, index - 1);
        return out;
      }
      if (c === 0x5c) {
        if (index - 1 > start) out += stringSlice(source, start, index - 1);
        if (index >= len) return stop();
        const esc = stringCharCodeAt(source, index++);
        if (esc === 0x22) out += '"';
        else if (esc === 0x5c) out += "\\";
        else if (esc === 0x2f) out += "/";
        else if (esc === 0x62) out += "\b";
        else if (esc === 0x66) out += "\f";
        else if (esc === 0x6e) out += "\n";
        else if (esc === 0x72) out += "\r";
        else if (esc === 0x74) out += "\t";
        else if (esc === 0x75) {
          if (index + 4 > len) return stop();
          const h0 = hexNibble(stringCharCodeAt(source, index));
          const h1 = hexNibble(stringCharCodeAt(source, index + 1));
          const h2 = hexNibble(stringCharCodeAt(source, index + 2));
          const h3 = hexNibble(stringCharCodeAt(source, index + 3));
          if (h0 < 0 || h1 < 0 || h2 < 0 || h3 < 0) return stop();
          index += 4;
          out += stringFromCharCode((h0 << 12) | (h1 << 8) | (h2 << 4) | h3);
        } else {
          return stop();
        }
        start = index;
      }
    }
    return stop();
  };

  const expectWord = (word: string): void => {
    const wlen = word.length;
    if (index + wlen > len) return stop();
    for (let i = 0; i < wlen; i++) {
      if (stringCharCodeAt(source, index + i) !== stringCharCodeAt(word, i)) {
        return stop();
      }
    }
    index += wlen;
  };

  const parseValue = (depth: number): unknown => {
    if (depth > 6 || ++nodes > 50_000) return stop();
    skipWs();
    if (index >= len) return stop();
    const c = stringCharCodeAt(source, index);
    if (c === 0x22) return parseString();
    if (c === 0x74) {
      expectWord("true");
      return true;
    }
    if (c === 0x66) {
      expectWord("false");
      return false;
    }
    if (c === 0x6e) {
      expectWord("null");
      return null;
    }
    if (c === 0x5b) {
      index++;
      skipWs();
      const items: unknown[] = [];
      if (index < len && stringCharCodeAt(source, index) === 0x5d) {
        index++;
        return items;
      }
      let count = 0;
      for (;;) {
        defineElement(items, count++, parseValue(depth + 1));
        skipWs();
        if (index >= len) return stop();
        const sep = stringCharCodeAt(source, index++);
        if (sep === 0x5d) return items;
        if (sep !== 0x2c || count >= 256) return stop();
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
        if (
          count >= 32 ||
          index >= len ||
          stringCharCodeAt(source, index) !== 0x22
        ) {
          return stop();
        }
        const key = parseString();
        if (
          ObjectHasOwn(obj, key) ||
          key === "__proto__" ||
          key === "constructor" ||
          key === "prototype"
        ) {
          return stop();
        }
        skipWs();
        if (index >= len || stringCharCodeAt(source, index++) !== 0x3a) {
          return stop();
        }
        ObjectDefineProperty(obj, key, dataDescriptor(parseValue(depth + 1)));
        skipWs();
        if (index >= len) return stop();
        const sep = stringCharCodeAt(source, index++);
        if (sep === 0x7d) return obj;
        if (sep !== 0x2c) return stop();
      }
    }
    // Non-negative safe integers only: /^(0|[1-9][0-9]{0,15})$/ and <= MAX_SAFE_INTEGER.
    if (c === 0x30) {
      index++;
      if (index < len) {
        const next = stringCharCodeAt(source, index);
        if (next >= 0x30 && next <= 0x39) return stop();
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
        if (
          digits > 16 ||
          acc > 900719925474099 ||
          (acc === 900719925474099 && digit > 1)
        ) {
          return stop();
        }
        acc = acc * 10 + digit;
        index++;
      }
      if (!NumberIsSafeInteger(acc)) return stop();
      return acc;
    }
    return stop();
  };

  const value = parseValue(0);
  skipWs();
  if (index !== len) return stop();
  return value;
}

export function decode(bytes: Uint8Array): unknown {
  const copy = copyStrictUint8Array(bytes, MAX_PAYLOAD_BYTES);
  let decodedText: string;
  try {
    try {
      decodedText = utf8Decode(utf8Decoder, copy);
    } catch {
      return stop();
    }
    if (
      decodedText.length > 0 &&
      stringCharCodeAt(decodedText, 0) === 0xfeff
    ) {
      return stop();
    }
    return parseStrictJsonText(decodedText);
  } finally {
    try {
      typedArrayFill(copy, 0);
    } catch {
      // Defensive guard against unexpected buffer detachment during cleanup.
    }
  }
}

type CanonicalBudget = { chars: number; limit: number };

function consumeChars(budget: CanonicalBudget, delta: number): void {
  budget.chars += delta;
  if (budget.chars > budget.limit) return stop("LIMIT_EXCEEDED");
}

function quoteCanonicalString(value: string, budget: CanonicalBudget): string {
  const len = value.length;
  consumeChars(budget, len + 2);
  if (regexpTest(invalidText, value)) return stop();
  let out = '"';
  let start = 0;
  for (let i = 0; i < len; i++) {
    const code = stringCharCodeAt(value, i);
    if (code < 0x20) return stop();
    if (code === 0x22 || code === 0x5c) {
      consumeChars(budget, 1);
      if (i > start) out += stringSlice(value, start, i);
      out += code === 0x22 ? '\\"' : "\\\\";
      start = i + 1;
    }
  }
  if (start < len) out += stringSlice(value, start, len);
  return out + '"';
}

function sortCodeUnits(keys: Record<number, string>, length: number): void {
  const siftDown = (start: number, end: number): void => {
    let root = start;
    while (root * 2 + 1 <= end) {
      let child = root * 2 + 1;
      let swap = root;
      if (keys[swap]! < keys[child]!) swap = child;
      if (child + 1 <= end && keys[swap]! < keys[child + 1]!) {
        swap = child + 1;
      }
      if (swap === root) return;
      const tmp = keys[root]!;
      keys[root] = keys[swap]!;
      keys[swap] = tmp;
      root = swap;
    }
  };
  for (let start = (length - 2) >>> 1; start >= 0; start--) {
    siftDown(start, length - 1);
  }
  for (let end = length - 1; end > 0; end--) {
    const tmp = keys[end]!;
    keys[end] = keys[0]!;
    keys[0] = tmp;
    siftDown(0, end - 1);
  }
}

function canonicalInner(
  value: unknown,
  depth: number,
  ancestors: WeakSet<object>,
  budget: CanonicalBudget,
): string {
  if (depth > MAX_CANONICAL_DEPTH) return stop("LIMIT_EXCEEDED");
  if (value === null) {
    consumeChars(budget, 4);
    return "null";
  }
  if (typeof value === "boolean") {
    consumeChars(budget, value ? 4 : 5);
    return value ? "true" : "false";
  }
  if (typeof value === "number") {
    integer(value);
    const rendered = StringCtor(value);
    consumeChars(budget, rendered.length);
    return rendered;
  }
  if (typeof value === "string") {
    return quoteCanonicalString(value, budget);
  }
  if (!value || typeof value !== "object") return stop();
  if (weakSetHas(ancestors, value)) return stop();
  let isArr: boolean;
  let proto: unknown;
  try {
    isArr = ArrayIsArray(value);
    proto = ObjectGetPrototypeOf(value);
  } catch {
    return stop();
  }
  weakSetAdd(ancestors, value);
  try {
    if (isArr) {
      if (proto !== ArrayPrototype) return stop();
      let lenDesc: PropertyDescriptor | undefined;
      let ownKeys: (string | symbol)[];
      try {
        lenDesc = ObjectGetOwnPropertyDescriptor(value, "length");
        ownKeys = ReflectOwnKeys(value);
      } catch {
        return stop();
      }
      if (!lenDesc || !ObjectHasOwn(lenDesc, "value")) return stop();
      const length = lenDesc.value;
      if (
        typeof length !== "number" ||
        !NumberIsSafeInteger(length) ||
        ObjectIs(length, -0) ||
        length < 0 ||
        ownKeys.length !== length + 1
      ) {
        return stop();
      }
      consumeChars(budget, 2 + (length > 1 ? length - 1 : 0));
      const snapshot = ObjectCreate(null) as Record<number, unknown>;
      for (let i = 0; i < length; i++) {
        let d: PropertyDescriptor | undefined;
        try {
          d = ObjectGetOwnPropertyDescriptor(value, i);
        } catch {
          return stop();
        }
        if (!d || d.enumerable !== true || !ObjectHasOwn(d, "value")) {
          return stop();
        }
        snapshot[i] = d.value;
      }
      let out = "[";
      for (let i = 0; i < length; i++) {
        if (i > 0) out += ",";
        out += canonicalInner(snapshot[i], depth + 1, ancestors, budget);
      }
      return out + "]";
    }
    if (proto !== ObjectPrototype && proto !== null) return stop();
    let rawKeys: (string | symbol)[];
    try {
      rawKeys = ReflectOwnKeys(value);
    } catch {
      return stop();
    }
    const keyCount = rawKeys.length;
    consumeChars(budget, 2 + keyCount + (keyCount > 1 ? keyCount - 1 : 0));
    const keys = ObjectCreate(null) as Record<number, string>;
    const snapshot = ObjectCreate(null) as Record<string, unknown>;
    for (let i = 0; i < keyCount; i++) {
      const kd = ObjectGetOwnPropertyDescriptor(rawKeys, i);
      if (!kd || !ObjectHasOwn(kd, "value") || typeof kd.value !== "string") {
        return stop();
      }
      const k = kd.value;
      let d: PropertyDescriptor | undefined;
      try {
        d = ObjectGetOwnPropertyDescriptor(value, k);
      } catch {
        return stop();
      }
      if (!d || d.enumerable !== true || !ObjectHasOwn(d, "value")) {
        return stop();
      }
      keys[i] = k;
      ObjectDefineProperty(snapshot, k, dataDescriptor(d.value));
    }
    if (keyCount > 1) sortCodeUnits(keys, keyCount);
    let out = "{";
    for (let i = 0; i < keyCount; i++) {
      const k = keys[i]!;
      if (i > 0) out += ",";
      out +=
        quoteCanonicalString(k, budget) +
        ":" +
        canonicalInner(snapshot[k], depth + 1, ancestors, budget);
    }
    return out + "}";
  } finally {
    weakSetDelete(ancestors, value);
  }
}

/** RFC8785 safe subset: plain finite JSON, safe integers only, exact UTF-8 strings and lexical object keys.
 * Inputs are already detached by the fixed record parsers; arbitrary JSON/accessors are not serialized. */
export function canonical(value: unknown): string {
  return canonicalInner(value, 0, new NativeWeakSet<object>(), {
    chars: 0,
    limit: POSITIVE_INFINITY,
  });
}
export function bytesOf(value: unknown): Uint8Array<ArrayBuffer> {
  const rendered = canonicalInner(value, 0, new NativeWeakSet<object>(), {
    chars: 0,
    limit: MAX_PAYLOAD_BYTES,
  });
  const bytes = utf8Encode(utf8Encoder, rendered);
  const byteLength = ReflectApply(
    typedArrayByteLengthGet,
    bytes,
    [],
  ) as number;
  if (byteLength > MAX_PAYLOAD_BYTES) {
    typedArrayFill(bytes, 0);
    return stop("LIMIT_EXCEEDED");
  }
  return bytes;
}
export const local = <T extends object>(
  value: T,
): Readonly<
  T & {
    localModelOnly: true;
    physicalContentsVerified: false;
    economicAuthority: false;
  }
> =>
  ObjectFreeze({
    ...value,
    localModelOnly: true,
    physicalContentsVerified: false,
    economicAuthority: false,
  });


