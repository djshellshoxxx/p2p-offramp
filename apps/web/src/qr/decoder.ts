/** Exact locally bundled jsqr@1.4.0. Runs only in the isolated, terminable image Worker. */
import bundledDecoder, { type Options, type QRCode } from 'jsqr';
import { copyQrPixels, MAX_CANDIDATE_TEXT_CHARS, refuse, type QrPixels } from './protocol.ts';

const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const numberIsFinite = Number.isFinite;
const mathFloor = Math.floor;
const mathCeil = Math.ceil;
const typedArrayProto = objectGetPrototypeOf(Uint8ClampedArray.prototype) as {
  readonly fill: (value: number, start?: number, end?: number) => Uint8ClampedArray;
};
const typedArrayFill = typedArrayProto.fill;
const fnCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends readonly unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;

function ownData(obj: unknown, key: string): { readonly present: boolean; readonly value: unknown } | null {
  if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) return null;
  try {
    const desc = objectGetOwnPropertyDescriptor(obj, key);
    if (desc === undefined) return { __proto__: null, present: false, value: undefined } as unknown as {
      readonly present: boolean;
      readonly value: unknown;
    };
    if (objectGetOwnPropertyDescriptor(desc, 'value') === undefined) return null;
    return { __proto__: null, present: true, value: desc.value } as unknown as {
      readonly present: boolean;
      readonly value: unknown;
    };
  } catch {
    return null;
  }
}

function defData(target: object, key: string, value: unknown): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(target, key, desc);
}

function makeDecodeOptions(): Options {
  const opts = objectCreate(null) as Record<string, unknown>;
  defData(opts, 'inversionAttempts', 'attemptBoth');
  return opts as unknown as Options;
}

function readCorner(location: unknown, key: string): { readonly x: number; readonly y: number } {
  const ptProp = ownData(location, key);
  if (ptProp === null || !ptProp.present) refuse('UNAVAILABLE');
  const xProp = ownData(ptProp.value, 'x');
  const yProp = ownData(ptProp.value, 'y');
  if (
    xProp === null || !xProp.present || typeof xProp.value !== 'number' || !numberIsFinite(xProp.value)
    || yProp === null || !yProp.present || typeof yProp.value !== 'number' || !numberIsFinite(yProp.value)
  ) {
    refuse('UNAVAILABLE');
  }
  return { __proto__: null, x: xProp.value, y: yProp.value } as unknown as { readonly x: number; readonly y: number };
}

function clamp(value: number, low: number, high: number): number {
  if (value < low) return low;
  if (value > high) return high;
  return value;
}

export function decodeQrPixels(frame: QrPixels): string | null {
  if (frame === null || typeof frame !== 'object') refuse('INVALID_INPUT');
  const wProp = ownData(frame, 'width');
  const hProp = ownData(frame, 'height');
  const pProp = ownData(frame, 'pixels');
  if (wProp === null || !wProp.present || hProp === null || !hProp.present || pProp === null || !pProp.present) {
    refuse('INVALID_INPUT');
  }
  const cleanFrame = objectCreate(null) as Record<string, unknown>;
  defData(cleanFrame, 'width', wProp.value);
  defData(cleanFrame, 'height', hProp.value);
  defData(cleanFrame, 'pixels', pProp.value);

  const owned = copyQrPixels(cleanFrame as unknown as QrPixels);
  try {
    // Upstream's CommonJS UMD export predates NodeNext declaration interop; verify its reviewed runtime shape.
    if (typeof bundledDecoder !== 'function') refuse('UNAVAILABLE');
    const jsQR = bundledDecoder as unknown as (pixels: Uint8ClampedArray, width: number, height: number, options: Options) => QRCode | null;
    // Upstream mutates its default option object. Always supply the complete null-proto option explicitly.
    const first = jsQR(owned.pixels, owned.width, owned.height, makeDecodeOptions());
    if (!first) return null;
    const dataProp = ownData(first, 'data');
    if (dataProp === null || !dataProp.present || typeof dataProp.value !== 'string' || dataProp.value.length > MAX_CANDIDATE_TEXT_CHARS) {
      refuse('QR_TOO_LARGE');
    }
    const text = dataProp.value;
    // Refuse a second independently detected symbol instead of making an implicit selection.
    // This is not a proof that every possible overlapping/damaged symbol can be detected.
    const locProp = ownData(first, 'location');
    if (locProp === null || !locProp.present) refuse('UNAVAILABLE');
    const tl = readCorner(locProp.value, 'topLeftCorner');
    const tr = readCorner(locProp.value, 'topRightCorner');
    const bl = readCorner(locProp.value, 'bottomLeftCorner');
    const br = readCorner(locProp.value, 'bottomRightCorner');

    let rawMinX = tl.x;
    let rawMaxX = tl.x;
    let rawMinY = tl.y;
    let rawMaxY = tl.y;
    if (tr.x < rawMinX) rawMinX = tr.x;
    if (tr.x > rawMaxX) rawMaxX = tr.x;
    if (tr.y < rawMinY) rawMinY = tr.y;
    if (tr.y > rawMaxY) rawMaxY = tr.y;
    if (bl.x < rawMinX) rawMinX = bl.x;
    if (bl.x > rawMaxX) rawMaxX = bl.x;
    if (bl.y < rawMinY) rawMinY = bl.y;
    if (bl.y > rawMaxY) rawMaxY = bl.y;
    if (br.x < rawMinX) rawMinX = br.x;
    if (br.x > rawMaxX) rawMaxX = br.x;
    if (br.y < rawMinY) rawMinY = br.y;
    if (br.y > rawMaxY) rawMaxY = br.y;

    const minX = clamp(mathFloor(rawMinX) - 1, 0, owned.width);
    const maxX = clamp(mathCeil(rawMaxX) + 1, 0, owned.width);
    const minY = clamp(mathFloor(rawMinY) - 1, 0, owned.height);
    const maxY = clamp(mathCeil(rawMaxY) + 1, 0, owned.height);

    if (minX < maxX && minY < maxY) {
      for (let y = minY; y < maxY; y++) {
        fnCall(typedArrayFill, owned.pixels, 255, (y * owned.width + minX) * 4, (y * owned.width + maxX) * 4);
      }
    }
    if (jsQR(owned.pixels, owned.width, owned.height, makeDecodeOptions())) refuse('MULTIPLE_CODES');
    return text;
  } finally {
    fnCall(typedArrayFill, owned.pixels, 0);
  }
}
