/** Bounded PNG/JPEG preflight, before browser decompression. Native decoded dimensions are checked again. */
import { MAX_DECODE_EDGE, MAX_DECODE_PIXELS, MAX_IMAGE_BYTES, MAX_IMAGE_EDGE, MAX_IMAGE_PIXELS, refuse } from './protocol.ts';

export interface QrImageHeader { readonly format: 'png' | 'jpeg'; readonly width: number; readonly height: number }

const NativeUint8Array = Uint8Array;
const uint8ArrayPrototype = NativeUint8Array.prototype;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectFreeze = Object.freeze;
const arrayBufferIsView = ArrayBuffer.isView;
const reflectApply = Reflect.apply;
const numberIsSafeInteger = Number.isSafeInteger;
const mathMin = Math.min;
const mathMax = Math.max;
const mathFloor = Math.floor;
const mathSqrt = Math.sqrt;
const typedArrayPrototype = objectGetPrototypeOf(uint8ArrayPrototype) as object;
const typedArrayTagGet = objectGetOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!.get!;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(typedArrayPrototype, 'byteLength')!.get!;
const typedArraySet = (typedArrayPrototype as { set: (array: ArrayLike<number>, offset?: number) => void }).set;

// Packed 4-byte big-endian ASCII chunk tags (high bit is 0 for ASCII letters).
const TAG_IHDR = (73 << 24) | (72 << 16) | (68 << 8) | 82;
const TAG_IDAT = (73 << 24) | (68 << 16) | (65 << 8) | 84;
const TAG_IEND = (73 << 24) | (69 << 16) | (78 << 8) | 68;
const TAG_acTL = (97 << 24) | (99 << 16) | (84 << 8) | 76;
const TAG_fcTL = (102 << 24) | (99 << 16) | (84 << 8) | 76;
const TAG_fdAT = (102 << 24) | (100 << 16) | (65 << 8) | 84;

const MAX_PROTO_DEPTH = 32;

function hasPrototypeInChain(value: object, targetProto: object): boolean {
  let cursor: object | null = objectGetPrototypeOf(value) as object | null;
  for (let depth = 0; cursor !== null && depth < MAX_PROTO_DEPTH; depth++) {
    if (cursor === targetProto) return true;
    cursor = objectGetPrototypeOf(cursor) as object | null;
  }
  return false;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function u32be(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! * 16777216 + ((bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!);
}

function dimensions(width: number, height: number): void {
  if (typeof width !== 'number' || typeof height !== 'number' ||
      !numberIsSafeInteger(width) || !numberIsSafeInteger(height) || width < 1 || height < 1) {
    refuse('IMAGE_FORMAT');
  }
  if (width > MAX_IMAGE_EDGE || height > MAX_IMAGE_EDGE || width * height > MAX_IMAGE_PIXELS) refuse('IMAGE_TOO_LARGE');
}

export function boundedDecodeDimensions(width: number, height: number): { readonly width: number; readonly height: number } {
  dimensions(width, height);
  const scale = mathMin(1, MAX_DECODE_EDGE / width, MAX_DECODE_EDGE / height, mathSqrt(MAX_DECODE_PIXELS / (width * height)));
  return objectFreeze({ width: mathMax(1, mathFloor(width * scale)), height: mathMax(1, mathFloor(height * scale)) });
}

export function inspectQrImage(bytes: Uint8Array): QrImageHeader {
  let length: number;
  try {
    if (typeof bytes !== 'object' || bytes === null || !arrayBufferIsView(bytes) ||
        reflectApply(typedArrayTagGet, bytes, []) !== 'Uint8Array' ||
        !hasPrototypeInChain(bytes, uint8ArrayPrototype)) {
      refuse('IMAGE_FORMAT');
    }
    length = reflectApply(typedArrayByteLengthGet, bytes, []) as number;
  } catch {
    refuse('IMAGE_FORMAT');
  }
  if (length === 0) refuse('IMAGE_FORMAT');
  if (length > MAX_IMAGE_BYTES) refuse('IMAGE_TOO_LARGE');
  let owned: Uint8Array<ArrayBuffer>;
  try {
    owned = new NativeUint8Array(length);
    reflectApply(typedArraySet, owned, [bytes]);
  } catch {
    refuse('IMAGE_FORMAT');
  }
  if (length >= 8 && owned[0] === 137 && owned[1] === 80 && owned[2] === 78 && owned[3] === 71 &&
      owned[4] === 13 && owned[5] === 10 && owned[6] === 26 && owned[7] === 10) {
    return png(owned, length);
  }
  if (length >= 2 && owned[0] === 255 && owned[1] === 216) return jpeg(owned, length);
  return refuse('IMAGE_FORMAT');
}

function png(bytes: Uint8Array, length: number): QrImageHeader {
  let offset = 8, width = 0, height = 0, data = false;
  while (offset + 12 <= length) {
    const chunkLength = u32be(bytes, offset), end = offset + 12 + chunkLength;
    if (end > length) refuse('IMAGE_FORMAT');
    const b0 = bytes[offset + 4]!, b1 = bytes[offset + 5]!, b2 = bytes[offset + 6]!, b3 = bytes[offset + 7]!;
    if (!isAsciiLetter(b0) || !isAsciiLetter(b1) || !isAsciiLetter(b2) || !isAsciiLetter(b3)) refuse('IMAGE_FORMAT');
    const tag = (b0 << 24) | (b1 << 16) | (b2 << 8) | b3;
    if (tag === TAG_acTL || tag === TAG_fcTL || tag === TAG_fdAT) refuse('IMAGE_FORMAT');
    if (offset === 8) {
      if (tag !== TAG_IHDR || chunkLength !== 13) refuse('IMAGE_FORMAT');
      width = u32be(bytes, offset + 8); height = u32be(bytes, offset + 12); dimensions(width, height);
    } else if (tag === TAG_IHDR) refuse('IMAGE_FORMAT');
    if (tag === TAG_IDAT) data = true;
    if (tag === TAG_IEND) {
      if (!data || chunkLength !== 0 || end !== length) refuse('IMAGE_FORMAT');
      return objectFreeze({ format: 'png', width, height });
    }
    offset = end;
  }
  return refuse('IMAGE_FORMAT');
}

function jpeg(bytes: Uint8Array, length: number): QrImageHeader {
  let offset = 2, width = 0, height = 0, scan = false, hadScan = false;
  while (offset < length) {
    if (scan) {
      while (offset < length && bytes[offset] !== 255) offset++;
    }
    if (offset >= length || bytes[offset++] !== 255) refuse('IMAGE_FORMAT');
    while (offset < length && bytes[offset] === 255) offset++;
    if (offset >= length) refuse('IMAGE_FORMAT');
    const marker = bytes[offset++]!;
    if (scan && (marker === 0 || (marker >= 208 && marker <= 215))) continue;
    scan = false;
    if (marker === 217) {
      if (!width || !hadScan || offset !== length) refuse('IMAGE_FORMAT');
      return objectFreeze({ format: 'jpeg', width, height });
    }
    if (marker === 0 || marker === 1 || (marker >= 208 && marker <= 216) || offset + 2 > length) refuse('IMAGE_FORMAT');
    const segmentLength = bytes[offset]! * 256 + bytes[offset + 1]!;
    if (segmentLength < 2 || offset + segmentLength > length) refuse('IMAGE_FORMAT');
    if (marker >= 192 && marker <= 207 && marker !== 196 && marker !== 200 && marker !== 204) {
      if (width || hadScan || (marker !== 192 && marker !== 194) || segmentLength < 11 || bytes[offset + 2] !== 8) refuse('IMAGE_FORMAT');
      height = bytes[offset + 3]! * 256 + bytes[offset + 4]!;
      width = bytes[offset + 5]! * 256 + bytes[offset + 6]!;
      const components = bytes[offset + 7]!;
      if ((components !== 1 && components !== 3 && components !== 4) || segmentLength !== 8 + 3 * components) refuse('IMAGE_FORMAT');
      dimensions(width, height);
    }
    if (marker === 218) {
      if (!width || segmentLength < 6) refuse('IMAGE_FORMAT');
      scan = true; hadScan = true;
    }
    offset += segmentLength;
  }
  return refuse('IMAGE_FORMAT');
}
