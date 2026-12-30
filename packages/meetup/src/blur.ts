/** MEET01 spherical disk sampling, called only after durable budget reservation. Source/randomness never persist. */
import { EARTH_RADIUS_M, EPOCH_MS, finite, hex, integer, radius, stop, type RandomFill } from './shared.ts';
import { parseMarker, type BlurredMarker } from './geohash.ts';
import type { LocationClaim } from './location-claim.ts';

const ObjectCreate = Object.create;
const ObjectDefineProperty = Object.defineProperty;
const ObjectGetPrototypeOf = Object.getPrototypeOf;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ObjectHasOwn = Object.hasOwn;
const ReflectApply = Reflect.apply;
const NativeUint8Array = Uint8Array;
const NativeDataView = DataView;
const dataViewGetUint32Fn = DataView.prototype.getUint32;
const dataViewGetUint32 = (view: DataView, offset: number): number =>
  ReflectApply(dataViewGetUint32Fn, view, [offset, false]);
const TypedArrayProto = ObjectGetPrototypeOf(Uint8Array.prototype) as object;
const typedArrayByteLengthGet = ObjectGetOwnPropertyDescriptor(TypedArrayProto, 'byteLength')!.get!;
const typedArrayBufferGet = ObjectGetOwnPropertyDescriptor(TypedArrayProto, 'buffer')!.get!;
const typedArrayFillFn = (TypedArrayProto as Uint8Array).fill as (this: Uint8Array, value: number) => Uint8Array;
const typedArrayFill = (target: Uint8Array, value: number): Uint8Array => ReflectApply(typedArrayFillFn, target, [value]);
const MathAbs = Math.abs;
const MathMin = Math.min;
const MathSqrt = Math.sqrt;
const MathPI = Math.PI;
const MathAsin = Math.asin;
const MathSin = Math.sin;
const MathCos = Math.cos;
const MathAtan2 = Math.atan2;
const MathRound = Math.round;

function dataDescriptor(value: unknown): PropertyDescriptor {
  const desc = ObjectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  return desc;
}

function readOwnData(target: unknown, key: string): unknown {
  if (!target || typeof target !== 'object') return stop();
  let d: PropertyDescriptor | undefined;
  try { d = ObjectGetOwnPropertyDescriptor(target, key); } catch { return stop(); }
  if (!d || d.enumerable !== true || !ObjectHasOwn(d, 'value')) return stop();
  return d.value;
}

export function blurMarker(claim: LocationClaim, radiusM: 500 | 1000 | 2000, epoch: string, nowMs: number, expiresAtMs: number, fill: RandomFill): BlurredMarker {
  const latDeg = finite(readOwnData(claim, 'lat'), -90, 90);
  if (MathAbs(latDeg) > 85) return stop('UNSUPPORTED_LATITUDE');
  const lonDeg = finite(readOwnData(claim, 'lon'), -180, 180, true);
  radius(radiusM);
  const accuracyM = finite(readOwnData(claim, 'accuracyM'), 0, 100);
  if (accuracyM === 0) return stop('INACCURATE');
  const uncertaintyM = radiusM + accuracyM;
  if (uncertaintyM > 5000) return stop('INACCURATE');
  const validEpoch = hex(epoch, 32);
  const now = integer(nowMs);
  const expires = MathMin(integer(expiresAtMs), integer(now + EPOCH_MS));
  if (expires <= now) return stop('EXPIRED');
  if (typeof fill !== 'function') return stop('RNG_UNAVAILABLE');
  const random = new NativeUint8Array(16);
  try {
    let view: DataView;
    try {
      ReflectApply(fill, undefined, [random]);
      if ((ReflectApply(typedArrayByteLengthGet, random, []) as number) !== 16) return stop('RNG_UNAVAILABLE');
      const buf = ReflectApply(typedArrayBufferGet, random, []) as ArrayBuffer;
      view = new NativeDataView(buf, 0, 16);
    } catch { return stop('RNG_UNAVAILABLE'); }
    const max = 2 ** 53;
    const uniform = (offset: number) => ((dataViewGetUint32(view, offset) >>> 11) * 2 ** 32 + dataViewGetUint32(view, offset + 4)) / max;
    const angular = radiusM * MathSqrt(uniform(0)) / EARTH_RADIUS_M;
    const bearing = 2 * MathPI * uniform(8);
    const radians = MathPI / 180;
    const lat = latDeg * radians;
    const lon = lonDeg * radians;
    const nextLat = MathAsin(MathSin(lat) * MathCos(angular) + MathCos(lat) * MathSin(angular) * MathCos(bearing));
    const nextLon = lon + MathAtan2(MathSin(bearing) * MathSin(angular) * MathCos(lat), MathCos(angular) - MathSin(lat) * MathSin(nextLat));
    const longitude = ((nextLon / radians + 180) % 360 + 360) % 360 - 180;
    let latE6 = MathRound(nextLat / radians * 1e6); if (latE6 === 0) latE6 = 0;
    let lonE6 = MathRound(longitude * 1e6); if (lonE6 === 180_000_000) lonE6 = -180_000_000; if (lonE6 === 0) lonE6 = 0;
    const candidate = ObjectCreate(null) as Record<string, unknown>;
    ObjectDefineProperty(candidate, 'v', dataDescriptor(1));
    ObjectDefineProperty(candidate, 'latE6', dataDescriptor(latE6));
    ObjectDefineProperty(candidate, 'lonE6', dataDescriptor(lonE6));
    ObjectDefineProperty(candidate, 'radiusM', dataDescriptor(radiusM));
    ObjectDefineProperty(candidate, 'uncertaintyM', dataDescriptor(uncertaintyM));
    ObjectDefineProperty(candidate, 'epoch', dataDescriptor(validEpoch));
    ObjectDefineProperty(candidate, 'expiresAtMs', dataDescriptor(expires));
    return parseMarker(candidate);
  } finally {
    try { typedArrayFill(random, 0); } catch { /* Preserve RNG_UNAVAILABLE if fill detached random.buffer. */ }
  }
}

