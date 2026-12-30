/**
 * RFC 9285 base45, written from the RFC text. The alphabet is exactly the 45-character QR alphanumeric set, so a
 * base45 string can be carried in QR alphanumeric mode. Decoding is strict: every character must be in the alphabet,
 * a length of 1 mod 3 is refused, and a group whose value overflows its byte width (> 0xFFFF for a triple, > 0xFF for
 * the final pair) is refused. Strict decoding makes the byte/text mapping a bijection, so no two texts decode to the
 * same bytes. base45 carries no checksum: integrity comes from QR Reed-Solomon and the envelope payload hash.
 */
export const BASE45_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';

export type Base45ErrorCode = 'INVALID_ENCODING' | 'TOO_LARGE' | 'INVALID_INPUT';
export type Base45DecodeResult =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly code: Base45ErrorCode };

const FunctionCall = Function.prototype.call;
const uncurry = <T, A extends unknown[], R>(fn: (this: T, ...args: A) => R) =>
  FunctionCall.bind(fn) as (thisArg: T, ...args: A) => R;

const ObjectFreeze = Object.freeze;
const ObjectIs = Object.is;
const ObjectGetPrototypeOf = Object.getPrototypeOf;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const NumberIsSafeInteger = Number.isSafeInteger;
const MathFloor = Math.floor;
const NativeUint8Array = Uint8Array;
const NativeInt8Array = Int8Array;
const NativeDataView = DataView;
const dataViewGetUint8 = uncurry(NativeDataView.prototype.getUint8);
const dataViewGetInt8 = uncurry(NativeDataView.prototype.getInt8);
const stringCharCodeAt = uncurry(String.prototype.charCodeAt);
const stringFromCharCode = String.fromCharCode;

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

const MAX_SAFE_BASE45_BYTES = MathFloor(Number.MAX_SAFE_INTEGER / 3) * 2;

const VALUE_BUF = new NativeInt8Array(128).fill(-1);
for (let index = 0; index < BASE45_ALPHABET.length; index++) {
  VALUE_BUF[stringCharCodeAt(BASE45_ALPHABET, index)] = index;
}
const VALUE_VIEW = new NativeDataView(VALUE_BUF.buffer, VALUE_BUF.byteOffset, VALUE_BUF.byteLength);

const ALPHABET_CODES = new NativeUint8Array(BASE45_ALPHABET.length);
for (let index = 0; index < BASE45_ALPHABET.length; index++) {
  ALPHABET_CODES[index] = stringCharCodeAt(BASE45_ALPHABET, index);
}
const ALPHABET_VIEW = new NativeDataView(ALPHABET_CODES.buffer, ALPHABET_CODES.byteOffset, ALPHABET_CODES.byteLength);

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

/** Largest number of base45 characters that can decode to at most `maxBytes` bytes. */
export function maxBase45Length(maxBytes: number): number {
  if (
    typeof maxBytes !== 'number' ||
    !NumberIsSafeInteger(maxBytes) ||
    ObjectIs(maxBytes, -0) ||
    maxBytes < 0 ||
    maxBytes > MAX_SAFE_BASE45_BYTES
  ) {
    throw new RangeError('base45 maxBytes must be a non-negative safe integer within encodable range.');
  }
  return MathFloor(maxBytes / 2) * 3 + (maxBytes % 2) * 2;
}

/** Encodes bytes; throws TypeError only for a non-Uint8Array or detached buffer argument. */
export function encodeBase45(bytes: Uint8Array): string {
  const inspected = viewUint8Bytes(bytes);
  if (inspected === null) throw new TypeError('base45 input must be a Uint8Array.');
  const { view, length } = inspected;
  if (length === 0) return '';
  let out = '';
  let chunk = '';
  let index = 0;
  for (; index + 1 < length; index += 2) {
    const n = dataViewGetUint8(view, index) * 256 + dataViewGetUint8(view, index + 1);
    const e = MathFloor(n / 2025);
    const rest = n % 2025;
    chunk += stringFromCharCode(
      dataViewGetUint8(ALPHABET_VIEW, rest % 45),
      dataViewGetUint8(ALPHABET_VIEW, MathFloor(rest / 45)),
      dataViewGetUint8(ALPHABET_VIEW, e),
    );
    if (chunk.length >= 4092) {
      out += chunk;
      chunk = '';
    }
  }
  if (index < length) {
    const n = dataViewGetUint8(view, index);
    chunk += stringFromCharCode(
      dataViewGetUint8(ALPHABET_VIEW, n % 45),
      dataViewGetUint8(ALPHABET_VIEW, MathFloor(n / 45)),
    );
  }
  return out + chunk;
}

const fail = (code: Base45ErrorCode): Base45DecodeResult => ObjectFreeze({ ok: false, code });

/**
 * Strict decode. `maxBytes` (default unbounded) is checked from the text length before any allocation, so an
 * oversized input is refused without decoding it.
 */
export function decodeBase45(text: string, maxBytes: number = Number.MAX_SAFE_INTEGER): Base45DecodeResult {
  if (typeof text !== 'string' || typeof maxBytes !== 'number' || !NumberIsSafeInteger(maxBytes) || ObjectIs(maxBytes, -0) || maxBytes < 0) {
    return fail('INVALID_INPUT');
  }
  const length = text.length;
  if (length % 3 === 1) return fail('INVALID_ENCODING');
  const outLength = MathFloor(length / 3) * 2 + (length % 3 === 2 ? 1 : 0);
  if (outLength > maxBytes) return fail('TOO_LARGE');
  const out = new NativeUint8Array(outLength);
  let read = 0;
  let write = 0;
  const digit = (offset: number): number => {
    const unit = stringCharCodeAt(text, offset);
    return unit < 128 ? dataViewGetInt8(VALUE_VIEW, unit) : -1;
  };
  for (; read + 2 < length; read += 3) {
    const c = digit(read);
    const d = digit(read + 1);
    const e = digit(read + 2);
    if (c < 0 || d < 0 || e < 0) return fail('INVALID_ENCODING');
    const n = c + d * 45 + e * 2025;
    if (n > 0xffff) return fail('INVALID_ENCODING');
    out[write++] = n >> 8;
    out[write++] = n & 0xff;
  }
  if (read < length) {
    const c = digit(read);
    const d = digit(read + 1);
    if (c < 0 || d < 0) return fail('INVALID_ENCODING');
    const n = c + d * 45;
    if (n > 0xff) return fail('INVALID_ENCODING');
    out[write++] = n;
  }
  return ObjectFreeze({ ok: true, bytes: out });
}
