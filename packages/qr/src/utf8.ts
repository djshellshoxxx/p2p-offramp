/**
 * Strict UTF-8 (RFC 3629) without host TextEncoder/TextDecoder, so behavior does not depend on the runtime.
 * Encoding refuses lone surrogates. Decoding refuses overlong forms, encoded surrogates (U+D800..U+DFFF), code points
 * above U+10FFFF, truncated sequences and stray continuation bytes.
 */
export class Utf8Error extends Error {
  constructor() { super('Invalid UTF-8 or lone surrogate.'); this.name = 'Utf8Error'; }
}

const FunctionCall = Function.prototype.call;
const uncurry = <T, A extends unknown[], R>(fn: (this: T, ...args: A) => R) =>
  FunctionCall.bind(fn) as (thisArg: T, ...args: A) => R;

const ObjectGetPrototypeOf = Object.getPrototypeOf;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const NativeUint8Array = Uint8Array;
const NativeDataView = DataView;
const dataViewGetUint8 = uncurry(NativeDataView.prototype.getUint8);
const stringCharCodeAt = uncurry(String.prototype.charCodeAt);
const stringFromCharCode = String.fromCharCode;
const stringFromCodePoint = String.fromCodePoint;

const TypedArrayProto = ObjectGetPrototypeOf(NativeUint8Array.prototype);
const typedArrayTagGet = uncurry(
  ObjectGetOwnPropertyDescriptor(TypedArrayProto, Symbol.toStringTag)!.get as (this: unknown) => string | undefined,
);
const typedArrayByteLengthGet = uncurry(
  ObjectGetOwnPropertyDescriptor(TypedArrayProto, 'byteLength')!.get as (this: Uint8Array) => number,
);
const typedArrayByteOffsetGet = uncurry(
  ObjectGetOwnPropertyDescriptor(TypedArrayProto, 'byteOffset')!.get as (this: Uint8Array) => number,
);
const typedArrayBufferGet = uncurry(
  ObjectGetOwnPropertyDescriptor(TypedArrayProto, 'buffer')!.get as (this: Uint8Array) => ArrayBufferLike,
);

const detectIsProxy = (): ((value: unknown) => boolean) => {
  try {
    const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
    const util =
      typeof proc?.getBuiltinModule === 'function'
        ? (proc.getBuiltinModule('node:util') as { types?: { isProxy?: (v: unknown) => boolean } } | undefined)
        : undefined;
    if (typeof util?.types?.isProxy === 'function') return util.types.isProxy;
  } catch {
    // Non-Node runtimes rely on internal-slot brand checks.
  }
  return () => false;
};
const isProxy = detectIsProxy();

function viewUint8Bytes(bytes: unknown): { readonly view: DataView; readonly length: number } | null {
  if (typeof bytes !== 'object' || bytes === null || isProxy(bytes)) return null;
  try {
    if (typedArrayTagGet(bytes) !== 'Uint8Array') return null;
    const buf = typedArrayBufferGet(bytes as Uint8Array);
    const length = typedArrayByteLengthGet(bytes as Uint8Array);
    const offset = typedArrayByteOffsetGet(bytes as Uint8Array);
    return { view: new NativeDataView(buf, offset, length), length };
  } catch {
    return null;
  }
}

/** True when every surrogate code unit is part of a valid high/low pair. */
export function isWellFormedString(value: string): boolean {
  if (typeof value !== 'string') return false;
  for (let index = 0; index < value.length; index++) {
    const unit = stringCharCodeAt(value, index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = stringCharCodeAt(value, index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index++;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return false;
  }
  return true;
}

export function encodeUtf8(value: string): Uint8Array {
  if (typeof value !== 'string') throw new Utf8Error();
  let byteLength = 0;
  for (let index = 0; index < value.length; index++) {
    const unit = stringCharCodeAt(value, index);
    if (unit < 0x80) {
      byteLength += 1;
    } else if (unit < 0x800) {
      byteLength += 2;
    } else if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = stringCharCodeAt(value, index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw new Utf8Error();
      byteLength += 4;
      index++;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      throw new Utf8Error();
    } else {
      byteLength += 3;
    }
  }
  const out = new NativeUint8Array(byteLength);
  let write = 0;
  for (let index = 0; index < value.length; index++) {
    let point = stringCharCodeAt(value, index);
    if (point >= 0xd800 && point <= 0xdbff) {
      const next = stringCharCodeAt(value, ++index);
      point = 0x10000 + ((point - 0xd800) << 10) + (next - 0xdc00);
    }
    if (point < 0x80) {
      out[write++] = point;
    } else if (point < 0x800) {
      out[write++] = 0xc0 | (point >> 6);
      out[write++] = 0x80 | (point & 0x3f);
    } else if (point < 0x10000) {
      out[write++] = 0xe0 | (point >> 12);
      out[write++] = 0x80 | ((point >> 6) & 0x3f);
      out[write++] = 0x80 | (point & 0x3f);
    } else {
      out[write++] = 0xf0 | (point >> 18);
      out[write++] = 0x80 | ((point >> 12) & 0x3f);
      out[write++] = 0x80 | ((point >> 6) & 0x3f);
      out[write++] = 0x80 | (point & 0x3f);
    }
  }
  return out;
}

export function decodeUtf8(bytes: Uint8Array): string {
  const inspected = viewUint8Bytes(bytes);
  if (inspected === null) throw new Utf8Error();
  const { view, length } = inspected;
  let out = '';
  let chunk = '';
  for (let index = 0; index < length;) {
    const lead = dataViewGetUint8(view, index);
    if (lead < 0x80) {
      chunk += stringFromCharCode(lead);
      index++;
    } else {
      let need: number;
      let point: number;
      let min: number;
      if (lead >= 0xc2 && lead <= 0xdf) { need = 1; point = lead & 0x1f; min = 0x80; }
      else if (lead >= 0xe0 && lead <= 0xef) { need = 2; point = lead & 0x0f; min = 0x800; }
      else if (lead >= 0xf0 && lead <= 0xf4) { need = 3; point = lead & 0x07; min = 0x10000; }
      else throw new Utf8Error();
      if (index + need >= length) throw new Utf8Error();
      for (let k = 1; k <= need; k++) {
        const next = dataViewGetUint8(view, index + k);
        if ((next & 0xc0) !== 0x80) throw new Utf8Error();
        point = (point << 6) | (next & 0x3f);
      }
      if (point < min || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) throw new Utf8Error();
      chunk += stringFromCodePoint(point);
      index += need + 1;
    }
    if (chunk.length >= 4096) {
      out += chunk;
      chunk = '';
    }
  }
  return out + chunk;
}
