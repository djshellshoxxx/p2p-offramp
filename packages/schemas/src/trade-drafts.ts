/** Local reusable inputs only. This format contains no accepted agreement or spending authority. */
import { ValidationError } from './vault.ts';

export const TRADE_DRAFT_LIBRARY_FORMAT = 'p2p-offramp/local-trade-drafts/v1';
export const TRADE_DRAFT_SCHEMA_VERSION = 1;
export const TRADE_DRAFT_RECORD_ID = '7032702d64726166742d763100000000';
export const MAX_TRADE_TEMPLATES = 8;
export const MAX_TRADE_DRAFT_LIBRARY_BYTES = 8192;
export const MAX_DRAFT_INSTRUCTIONS_BYTES = 4096;
export interface TradeDraftDefaultsV1 {
  readonly networkId: string; readonly deploymentId: string; readonly assetId: string;
  readonly amountBaseUnits: string; readonly fiatCurrency: string; readonly fiatMinorUnits: string; readonly fiatScale: number;
}
export interface TradeDraftInputV1 extends TradeDraftDefaultsV1 {
  readonly seller: string; readonly buyer: string; readonly paymentInstructions: string;
  readonly acceptBeforeSeconds: string; readonly escrowExpirySeconds: string;
}
export interface TradeDraftLibraryV1 {
  readonly format: typeof TRADE_DRAFT_LIBRARY_FORMAT; readonly version: 1;
  readonly templates: readonly { readonly slot: number; readonly defaults: TradeDraftDefaultsV1 }[];
  readonly repeatDefaultSlot: number | null;
}
export type TradeDraftChangeV1 =
  { readonly kind: 'put-template'; readonly slot: number; readonly defaults: TradeDraftDefaultsV1 } |
  { readonly kind: 'remove-template'; readonly slot: number } |
  { readonly kind: 'set-repeat-default'; readonly slot: number | null };

const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectPrototype = Object.prototype;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const arrayIsArray = Array.isArray;
const nativeArrayPrototype = Array.prototype;
const NativeArray = Array;
const NativeWeakMap = WeakMap;
const weakMapSet = WeakMap.prototype.set;
const weakMapGet = WeakMap.prototype.get;
const NativeUint8Array = Uint8Array;
const nativeTypedArrayProto = objectGetPrototypeOf(NativeUint8Array.prototype);
const typedArrayBufferGet = objectGetOwnPropertyDescriptor(nativeTypedArrayProto, 'buffer')!.get!;
const typedArrayByteOffsetGet = objectGetOwnPropertyDescriptor(nativeTypedArrayProto, 'byteOffset')!.get!;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(nativeTypedArrayProto, 'byteLength')!.get!;
const typedArrayFill = nativeTypedArrayProto.fill as (this: Uint8Array, value: number) => Uint8Array;
const NativeDataView = DataView;
const dataViewGetUint8 = DataView.prototype.getUint8;
const dataViewSetUint8 = DataView.prototype.setUint8;
const numberIsInteger = Number.isInteger;
const numberIsSafeInteger = Number.isSafeInteger;
const mathCeil = Math.ceil;
const nativeNumber = Number;
const nativeBigInt = BigInt;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringSlice = String.prototype.slice;
const NativeTextEncoder = typeof TextEncoder === 'function' ? TextEncoder : undefined;
const textEncoderEncode = NativeTextEncoder ? NativeTextEncoder.prototype.encode : undefined;
const utf8Encoder = NativeTextEncoder ? new NativeTextEncoder() : undefined;
const NativeTextDecoder = typeof TextDecoder === 'function' ? TextDecoder : undefined;
const textDecoderDecode = NativeTextDecoder ? NativeTextDecoder.prototype.decode : undefined;
const utf8FatalDecoder = NativeTextDecoder ? new NativeTextDecoder('utf-8', { fatal: true, ignoreBOM: true }) : undefined;
const jsonStringify = JSON.stringify;
const jsonParse = JSON.parse;
const NativeValidationError = ValidationError;
const nativeGlobal = globalThis;

const nativeIsProxy: ((value: unknown) => boolean) | undefined = (() => {
  try {
    const ownData = (obj: unknown, key: string): unknown => {
      if (typeof obj !== 'object' || obj === null) return undefined;
      const d = objectGetOwnPropertyDescriptor(obj, key);
      return d && objectHasOwn(d, 'value') ? d.value : undefined;
    };
    const proc = (nativeGlobal as { process?: unknown }).process;
    const getBuiltin = ownData(proc, 'getBuiltinModule');
    if (typeof getBuiltin !== 'function') return undefined;
    const mod = reflectApply(getBuiltin, proc, ['node:util']);
    const types = ownData(mod, 'types');
    const isProxy = ownData(types, 'isProxy');
    return typeof isProxy === 'function' ? (isProxy as (value: unknown) => boolean).bind(types) : undefined;
  } catch { return undefined; }
})();

function defineOwnData<T>(target: object, key: PropertyKey, value: T): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(target, key, desc);
}

function makeFrozenKeys(items: readonly string[]): readonly string[] {
  const arr = new NativeArray<string>();
  for (let i = 0; i < items.length; i++) defineOwnData(arr, i, items[i]!);
  return objectFreeze(arr);
}

const DEFAULT_KEYS = makeFrozenKeys(['networkId', 'deploymentId', 'assetId', 'amountBaseUnits', 'fiatCurrency', 'fiatMinorUnits', 'fiatScale']);
const INPUT_KEYS = makeFrozenKeys([
  'networkId', 'deploymentId', 'assetId', 'amountBaseUnits', 'fiatCurrency', 'fiatMinorUnits', 'fiatScale',
  'seller', 'buyer', 'paymentInstructions', 'acceptBeforeSeconds', 'escrowExpirySeconds',
]);
const LIBRARY_KEYS = makeFrozenKeys(['format', 'version', 'templates', 'repeatDefaultSlot']);
const TEMPLATE_ENTRY_KEYS = makeFrozenKeys(['slot', 'defaults']);
const CHANGE_PUT_KEYS = makeFrozenKeys(['kind', 'slot', 'defaults']);
const CHANGE_SLOT_KEYS = makeFrozenKeys(['kind', 'slot']);

const U64 = (1n << 64n) - 1n;
const U128 = (1n << 128n) - 1n;
const U256 = (1n << 256n) - 1n;
const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

const errorCodes = new NativeWeakMap<object, ValidationError['code']>();

function fail(code: ValidationError['code'] = 'INVALID_INPUT'): never {
  const err = new NativeValidationError(code);
  reflectApply(weakMapSet, errorCodes, [err, code]);
  throw err;
}

function safeWipe(bytes: Uint8Array | undefined): void {
  if (!bytes) return;
  try { reflectApply(typedArrayFill, bytes, [0]); } catch { /* Best-effort wipe. */ }
}

function encodeUtf8(value: string): Uint8Array {
  if (!textEncoderEncode || !utf8Encoder) return fail();
  return reflectApply(textEncoderEncode, utf8Encoder, [value]) as Uint8Array;
}

function decodeUtf8Fatal(bytes: Uint8Array): string {
  if (!textDecoderDecode || !utf8FatalDecoder) return fail();
  let text: string;
  try {
    text = reflectApply(textDecoderDecode, utf8FatalDecoder, [bytes]) as string;
  } catch {
    return fail();
  }
  if (text.length > 0 && (reflectApply(stringCharCodeAt, text, [0]) as number) === 0xfeff) return fail();
  return text;
}

function isPlainObject(input: unknown): input is Record<string, unknown> {
  if (typeof input !== 'object' || input === null) return false;
  if (nativeIsProxy && nativeIsProxy(input)) return false;
  if (arrayIsArray(input)) return false;
  const proto: unknown = objectGetPrototypeOf(input);
  return proto === objectPrototype || proto === null;
}

function owns(input: unknown, keys: readonly string[]): Record<string, unknown> {
  try {
    if (!isPlainObject(input)) return fail();
    const actual = reflectOwnKeys(input);
    if (actual.length !== keys.length) return fail();
    const out = objectCreate(null) as Record<string, unknown>;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const descriptor = objectGetOwnPropertyDescriptor(input, key);
      if (!descriptor || !objectHasOwn(descriptor, 'value') || !objectHasOwn(descriptor, 'enumerable') || descriptor.enumerable !== true) {
        return fail();
      }
      out[key] = descriptor.value;
    }
    return out;
  } catch {
    return fail();
  }
}

function id(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 64) return fail();
  let prevDot = false;
  for (let i = 0; i < value.length; i++) {
    const c = reflectApply(stringCharCodeAt, value, [i]) as number;
    const alnum = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
    if (i === 0) {
      if (!alnum) return fail();
    } else if (!alnum && c !== 46 && c !== 95 && c !== 45) {
      return fail();
    }
    if (c === 46) {
      if (prevDot) return fail();
      prevDot = true;
    } else {
      prevDot = false;
    }
  }
  return value;
}

function uint(value: unknown, maximum: bigint, maxDigits: number, minimum = 1n): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > maxDigits) return fail();
  const first = reflectApply(stringCharCodeAt, value, [0]) as number;
  if (value.length === 1) {
    if (first < 48 || first > 57) return fail();
  } else {
    if (first < 49 || first > 57) return fail();
    for (let i = 1; i < value.length; i++) {
      const c = reflectApply(stringCharCodeAt, value, [i]) as number;
      if (c < 48 || c > 57) return fail();
    }
  }
  const num = nativeBigInt(value);
  if (num < minimum || num > maximum) return fail();
  return value;
}

function slot(value: unknown): number {
  if (typeof value !== 'number' || objectIs(value, -0) || !numberIsInteger(value) || value < 0 || value >= MAX_TRADE_TEMPLATES) {
    return fail();
  }
  return value;
}

function isFiatCurrency(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 3) return false;
  for (let i = 0; i < 3; i++) {
    const c = reflectApply(stringCharCodeAt, value, [i]) as number;
    if (c < 65 || c > 90) return false;
  }
  return true;
}

function isNonZeroLowerEvmAddress(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 42) return false;
  if ((reflectApply(stringCharCodeAt, value, [0]) as number) !== 48) return false;
  if ((reflectApply(stringCharCodeAt, value, [1]) as number) !== 120) return false;
  let allZero = true;
  for (let i = 2; i < 42; i++) {
    const c = reflectApply(stringCharCodeAt, value, [i]) as number;
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
    if (c !== 48) allZero = false;
  }
  return !allZero;
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = reflectApply(stringCharCodeAt, text, [i]) as number;
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= text.length) return true;
      const next = reflectApply(stringCharCodeAt, text, [++i]) as number;
      if (next < 0xdc00 || next > 0xdfff) return true;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function defaults(raw: Record<string, unknown>): TradeDraftDefaultsV1 {
  if (
    !isFiatCurrency(raw.fiatCurrency) ||
    typeof raw.fiatScale !== 'number' ||
    objectIs(raw.fiatScale, -0) ||
    !numberIsInteger(raw.fiatScale) ||
    raw.fiatScale < 0 ||
    raw.fiatScale > 6
  ) {
    return fail();
  }
  return objectFreeze({
    networkId: id(raw.networkId),
    deploymentId: id(raw.deploymentId),
    assetId: id(raw.assetId),
    amountBaseUnits: uint(raw.amountBaseUnits, U256, 78),
    fiatCurrency: raw.fiatCurrency,
    fiatMinorUnits: uint(raw.fiatMinorUnits, U128, 39),
    fiatScale: raw.fiatScale,
  });
}

export function parseTradeDraftDefaults(input: unknown): TradeDraftDefaultsV1 {
  return defaults(owns(input, DEFAULT_KEYS));
}

export function parseTradeDraftInput(input: unknown): TradeDraftInputV1 {
  const raw = owns(input, INPUT_KEYS);
  const values = defaults(raw);
  if (!isNonZeroLowerEvmAddress(raw.seller) || !isNonZeroLowerEvmAddress(raw.buyer) || raw.seller === raw.buyer) {
    return fail();
  }
  if (typeof raw.paymentInstructions !== 'string') return fail();
  const text = raw.paymentInstructions;
  if (text.length > MAX_DRAFT_INSTRUCTIONS_BYTES) return fail('LIMIT_EXCEEDED');
  if (hasLoneSurrogate(text)) return fail();
  const bytes = encodeUtf8(text);
  try {
    if ((reflectApply(typedArrayByteLengthGet, bytes, []) as number) > MAX_DRAFT_INSTRUCTIONS_BYTES) {
      return fail('LIMIT_EXCEEDED');
    }
  } finally {
    safeWipe(bytes);
  }
  return objectFreeze({
    networkId: values.networkId,
    deploymentId: values.deploymentId,
    assetId: values.assetId,
    amountBaseUnits: values.amountBaseUnits,
    fiatCurrency: values.fiatCurrency,
    fiatMinorUnits: values.fiatMinorUnits,
    fiatScale: values.fiatScale,
    seller: raw.seller,
    buyer: raw.buyer,
    paymentInstructions: text,
    acceptBeforeSeconds: uint(raw.acceptBeforeSeconds, U64, 20, 0n),
    escrowExpirySeconds: uint(raw.escrowExpirySeconds, U64, 20, 0n),
  });
}

export function parseTradeDraftLibrary(input: unknown): TradeDraftLibraryV1 {
  const raw = owns(input, LIBRARY_KEYS);
  if (raw.format !== TRADE_DRAFT_LIBRARY_FORMAT || raw.version !== 1) return fail('UNSUPPORTED_VERSION');
  const items = raw.templates;
  try {
    if (typeof items !== 'object' || items === null) return fail();
    if (nativeIsProxy && nativeIsProxy(items)) return fail();
    if (!arrayIsArray(items) || objectGetPrototypeOf(items) !== nativeArrayPrototype) return fail();
    const lenDesc = objectGetOwnPropertyDescriptor(items, 'length');
    if (!lenDesc || !objectHasOwn(lenDesc, 'value')) return fail();
    const length: unknown = lenDesc.value;
    if (typeof length !== 'number' || objectIs(length, -0) || !numberIsSafeInteger(length) || length < 0) return fail();
    if (length > MAX_TRADE_TEMPLATES) return fail('LIMIT_EXCEEDED');
    if (reflectOwnKeys(items).length !== length + 1) return fail();

    const templates = new NativeArray<{ readonly slot: number; readonly defaults: TradeDraftDefaultsV1 }>();
    let previous = -1;
    for (let index = 0; index < length; index++) {
      const descriptor = objectGetOwnPropertyDescriptor(items, '' + index);
      if (!descriptor || !objectHasOwn(descriptor, 'value') || !objectHasOwn(descriptor, 'enumerable') || descriptor.enumerable !== true) {
        return fail();
      }
      const entry = owns(descriptor.value, TEMPLATE_ENTRY_KEYS);
      const next = slot(entry.slot);
      if (next <= previous) return fail();
      previous = next;
      defineOwnData(templates, index, objectFreeze({ slot: next, defaults: parseTradeDraftDefaults(entry.defaults) }));
    }
    const repeatDefaultSlot = raw.repeatDefaultSlot === null ? null : slot(raw.repeatDefaultSlot);
    if (repeatDefaultSlot !== null) {
      let found = false;
      for (let i = 0; i < length; i++) {
        if (templates[i]!.slot === repeatDefaultSlot) {
          found = true;
          break;
        }
      }
      if (!found) return fail();
    }
    return objectFreeze({
      format: TRADE_DRAFT_LIBRARY_FORMAT,
      version: 1,
      templates: objectFreeze(templates),
      repeatDefaultSlot,
    });
  } catch (error) {
    let code: ValidationError['code'] = 'INVALID_INPUT';
    if ((typeof error === 'object' && error !== null) || typeof error === 'function') {
      const known = reflectApply(weakMapGet, errorCodes, [error]) as ValidationError['code'] | undefined;
      if (known !== undefined) code = known;
    }
    return fail(code);
  }
}

export function parseTradeDraftChange(input: unknown): TradeDraftChangeV1 {
  let kind: unknown;
  try {
    if (!isPlainObject(input)) return fail();
    const descriptor = objectGetOwnPropertyDescriptor(input, 'kind');
    if (!descriptor || !objectHasOwn(descriptor, 'value') || !objectHasOwn(descriptor, 'enumerable') || descriptor.enumerable !== true) {
      return fail();
    }
    kind = descriptor.value;
  } catch {
    return fail();
  }
  if (kind === 'put-template') {
    const raw = owns(input, CHANGE_PUT_KEYS);
    return objectFreeze({ kind, slot: slot(raw.slot), defaults: parseTradeDraftDefaults(raw.defaults) });
  }
  if (kind === 'remove-template') {
    const raw = owns(input, CHANGE_SLOT_KEYS);
    return objectFreeze({ kind, slot: slot(raw.slot) });
  }
  if (kind === 'set-repeat-default') {
    const raw = owns(input, CHANGE_SLOT_KEYS);
    return objectFreeze({ kind, slot: raw.slot === null ? null : slot(raw.slot) });
  }
  return fail();
}

function encodeBase64urlBytes(bytes: Uint8Array): string {
  const len = reflectApply(typedArrayByteLengthGet, bytes, []) as number;
  const view = new NativeDataView(
    reflectApply(typedArrayBufferGet, bytes, []) as ArrayBuffer,
    reflectApply(typedArrayByteOffsetGet, bytes, []) as number,
    len,
  );
  let out = '';
  let i = 0;
  for (; i + 2 < len; i += 3) {
    const b0 = reflectApply(dataViewGetUint8, view, [i]) as number;
    const b1 = reflectApply(dataViewGetUint8, view, [i + 1]) as number;
    const b2 = reflectApply(dataViewGetUint8, view, [i + 2]) as number;
    out +=
      B64URL[(b0 >>> 2) & 0x3f]! +
      B64URL[((b0 & 0x03) << 4) | ((b1 >>> 4) & 0x0f)]! +
      B64URL[((b1 & 0x0f) << 2) | ((b2 >>> 6) & 0x03)]! +
      B64URL[b2 & 0x3f]!;
  }
  const rem = len - i;
  if (rem === 1) {
    const b0 = reflectApply(dataViewGetUint8, view, [i]) as number;
    out += B64URL[(b0 >>> 2) & 0x3f]! + B64URL[(b0 & 0x03) << 4]!;
  } else if (rem === 2) {
    const b0 = reflectApply(dataViewGetUint8, view, [i]) as number;
    const b1 = reflectApply(dataViewGetUint8, view, [i + 1]) as number;
    out +=
      B64URL[(b0 >>> 2) & 0x3f]! +
      B64URL[((b0 & 0x03) << 4) | ((b1 >>> 4) & 0x0f)]! +
      B64URL[(b1 & 0x0f) << 2]!;
  }
  return out;
}

function base64urlDigit(c: number): number {
  if (c >= 65 && c <= 90) return c - 65;
  if (c >= 97 && c <= 122) return c - 71;
  if (c >= 48 && c <= 57) return c + 4;
  if (c === 45) return 62;
  if (c === 95) return 63;
  return -1;
}

function decodeBase64urlBytes(input: unknown, minBytes: number, maxBytes: number): Uint8Array {
  if (typeof input !== 'string') return fail();
  if (input.length > mathCeil((maxBytes * 4) / 3)) return fail('LIMIT_EXCEEDED');
  const rem = input.length % 4;
  if (rem === 1) return fail();
  const fullGroups = (input.length - rem) / 4;
  const outLen = fullGroups * 3 + (rem === 2 ? 1 : rem === 3 ? 2 : 0);
  if (outLen > maxBytes) return fail('LIMIT_EXCEEDED');
  if (outLen < minBytes) return fail();

  const out = new NativeUint8Array(outLen);
  const view = new NativeDataView(reflectApply(typedArrayBufferGet, out, []) as ArrayBuffer, 0, outLen);
  let pos = 0;
  let outPos = 0;
  try {
    for (let g = 0; g < fullGroups; g++) {
      const v0 = base64urlDigit(reflectApply(stringCharCodeAt, input, [pos++]) as number);
      const v1 = base64urlDigit(reflectApply(stringCharCodeAt, input, [pos++]) as number);
      const v2 = base64urlDigit(reflectApply(stringCharCodeAt, input, [pos++]) as number);
      const v3 = base64urlDigit(reflectApply(stringCharCodeAt, input, [pos++]) as number);
      if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) return fail();
      reflectApply(dataViewSetUint8, view, [outPos++, ((v0 << 2) | (v1 >>> 4)) & 0xff]);
      reflectApply(dataViewSetUint8, view, [outPos++, (((v1 & 0x0f) << 4) | (v2 >>> 2)) & 0xff]);
      reflectApply(dataViewSetUint8, view, [outPos++, (((v2 & 0x03) << 6) | v3) & 0xff]);
    }
    if (rem === 2) {
      const v0 = base64urlDigit(reflectApply(stringCharCodeAt, input, [pos++]) as number);
      const v1 = base64urlDigit(reflectApply(stringCharCodeAt, input, [pos++]) as number);
      if (v0 < 0 || v1 < 0 || (v1 & 0x0f) !== 0) return fail();
      reflectApply(dataViewSetUint8, view, [outPos++, ((v0 << 2) | (v1 >>> 4)) & 0xff]);
    } else if (rem === 3) {
      const v0 = base64urlDigit(reflectApply(stringCharCodeAt, input, [pos++]) as number);
      const v1 = base64urlDigit(reflectApply(stringCharCodeAt, input, [pos++]) as number);
      const v2 = base64urlDigit(reflectApply(stringCharCodeAt, input, [pos++]) as number);
      if (v0 < 0 || v1 < 0 || v2 < 0 || (v2 & 0x03) !== 0) return fail();
      reflectApply(dataViewSetUint8, view, [outPos++, ((v0 << 2) | (v1 >>> 4)) & 0xff]);
      reflectApply(dataViewSetUint8, view, [outPos++, (((v1 & 0x0f) << 4) | (v2 >>> 2)) & 0xff]);
    }
    return out;
  } catch (err) {
    safeWipe(out);
    throw err;
  }
}

function serializeLibraryCanonicalJson(library: TradeDraftLibraryV1): string {
  const q = (s: string): string => reflectApply(jsonStringify, null, [s]) as string;
  let tplJson = '';
  for (let i = 0; i < library.templates.length; i++) {
    const entry = library.templates[i]!;
    const d = entry.defaults;
    if (i > 0) tplJson += ',';
    tplJson +=
      '{"slot":' + entry.slot +
      ',"defaults":{"networkId":' + q(d.networkId) +
      ',"deploymentId":' + q(d.deploymentId) +
      ',"assetId":' + q(d.assetId) +
      ',"amountBaseUnits":' + q(d.amountBaseUnits) +
      ',"fiatCurrency":' + q(d.fiatCurrency) +
      ',"fiatMinorUnits":' + q(d.fiatMinorUnits) +
      ',"fiatScale":' + d.fiatScale +
      '}}';
  }
  const repeat = library.repeatDefaultSlot === null ? 'null' : '' + library.repeatDefaultSlot;
  return (
    '{"format":' + q(library.format) +
    ',"version":1,"templates":[' + tplJson +
    '],"repeatDefaultSlot":' + repeat + '}'
  );
}

function parseStrictJsonText(source: string): unknown {
  let index = 0;
  let nodes = 0;
  const len = source.length;
  const charAt = (pos: number): number => (pos < len ? (reflectApply(stringCharCodeAt, source, [pos]) as number) : -1);
  const skipWs = (): void => {
    while (index < len) {
      const c = charAt(index);
      if (c === 9 || c === 10 || c === 13 || c === 32) index++;
      else break;
    }
  };
  const parseString = (): string => {
    const start = index++;
    for (;;) {
      if (index >= len) return fail();
      const c = charAt(index++);
      if (c === 92) { // '\\'
        if (index >= len) return fail();
        index++;
      } else if (c === 34) { // '"'
        const slice = reflectApply(stringSlice, source, [start, index]) as string;
        try {
          const parsed: unknown = reflectApply(jsonParse, null, [slice]);
          if (typeof parsed !== 'string') return fail();
          return parsed;
        } catch {
          return fail();
        }
      }
    }
  };
  const parseLiteral = (word: string, value: unknown): unknown => {
    if (index + word.length > len) return fail();
    for (let i = 0; i < word.length; i++) {
      if (charAt(index + i) !== (reflectApply(stringCharCodeAt, word, [i]) as number)) return fail();
    }
    index += word.length;
    return value;
  };
  const parseValue = (depth: number): unknown => {
    if (depth > 6 || ++nodes > 50_000) return fail();
    skipWs();
    const c = charAt(index);
    if (c === 34) return parseString();
    if (c === 116) return parseLiteral('true', true);
    if (c === 102) return parseLiteral('false', false);
    if (c === 110) return parseLiteral('null', null);
    if (c === 91) { // '['
      index++;
      skipWs();
      const items = new NativeArray<unknown>();
      let count = 0;
      if (charAt(index) === 93) { index++; return items; }
      for (;;) {
        if (count >= 256) return fail();
        defineOwnData(items, count++, parseValue(depth + 1));
        skipWs();
        const sep = charAt(index++);
        if (sep === 93) return items;
        if (sep !== 44) return fail();
      }
    }
    if (c === 123) { // '{'
      index++;
      skipWs();
      const obj = objectCreate(null) as Record<string, unknown>;
      if (charAt(index) === 125) { index++; return obj; }
      for (let count = 0; ; count++) {
        skipWs();
        if (charAt(index) !== 34 || count >= 32) return fail();
        const key = parseString();
        if (objectHasOwn(obj, key) || key === '__proto__' || key === 'constructor' || key === 'prototype') return fail();
        skipWs();
        if (charAt(index++) !== 58) return fail();
        obj[key] = parseValue(depth + 1);
        skipWs();
        const sep = charAt(index++);
        if (sep === 125) return obj;
        if (sep !== 44) return fail();
      }
    }
    const start = index;
    while (index < len) {
      const d = charAt(index);
      if (d >= 48 && d <= 57) index++;
      else break;
    }
    const digitCount = index - start;
    if (digitCount < 1 || digitCount > 16) return fail();
    if (digitCount > 1 && charAt(start) === 48) return fail();
    const encoded = reflectApply(stringSlice, source, [start, index]) as string;
    const num = nativeNumber(encoded);
    if (!numberIsSafeInteger(num) || objectIs(num, -0)) return fail();
    return num;
  };
  const result = parseValue(0);
  skipWs();
  if (index !== len) return fail();
  return result;
}

export function encodeTradeDraftLibraryPayload(input: unknown): string {
  const library = parseTradeDraftLibrary(input);
  const bytes = encodeUtf8(serializeLibraryCanonicalJson(library));
  try {
    if ((reflectApply(typedArrayByteLengthGet, bytes, []) as number) > MAX_TRADE_DRAFT_LIBRARY_BYTES) {
      return fail('LIMIT_EXCEEDED');
    }
    return encodeBase64urlBytes(bytes);
  } finally {
    safeWipe(bytes);
  }
}

export function decodeTradeDraftLibraryPayload(payload: unknown, schemaVersion: unknown): TradeDraftLibraryV1 {
  if (schemaVersion !== TRADE_DRAFT_SCHEMA_VERSION) return fail('UNSUPPORTED_VERSION');
  const bytes = decodeBase64urlBytes(payload, 1, MAX_TRADE_DRAFT_LIBRARY_BYTES);
  try {
    const parsed = parseStrictJsonText(decodeUtf8Fatal(bytes));
    const library = parseTradeDraftLibrary(parsed);
    if (encodeTradeDraftLibraryPayload(library) !== payload) return fail();
    return library;
  } finally {
    safeWipe(bytes);
  }
}
