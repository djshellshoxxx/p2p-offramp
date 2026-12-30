/** MEET02 local standard geohash math. No query, geocoder, network or physical-presence authority. */
import { data, EARTH_RADIUS_M, finite, hex, integer, list, radius, result, stop, type MeetupResult } from './shared.ts';
export const GEOHASH_ALPHABET = '0123456789bcdefghjkmnpqrstuvwxyz';

const ObjectCreate = Object.create;
const ObjectDefineProperty = Object.defineProperty;
const ObjectFreeze = Object.freeze;
const ReflectApply = Reflect.apply;
const NativeSet = Set;
const setHasFn = Set.prototype.has;
const setAddFn = Set.prototype.add;
const setHas = <T>(s: Set<T>, v: T): boolean => ReflectApply(setHasFn, s, [v]);
const setAdd = <T>(s: Set<T>, v: T): Set<T> => ReflectApply(setAddFn, s, [v]);
const stringCharCodeAtFn = String.prototype.charCodeAt;
const stringCharCodeAt = (s: string, i: number): number => ReflectApply(stringCharCodeAtFn, s, [i]);
const MathAbs = Math.abs;
const MathMin = Math.min;
const MathMax = Math.max;
const MathCos = Math.cos;
const MathHypot = Math.hypot;
const MathPI = Math.PI;
const POSITIVE_INFINITY = Number.POSITIVE_INFINITY;
const NEGATIVE_INFINITY = Number.NEGATIVE_INFINITY;

const GEOHASH_LOOKUP = (() => {
  const table = new Int8Array(128).fill(-1);
  for (let i = 0; i < GEOHASH_ALPHABET.length; i++) {
    table[stringCharCodeAt(GEOHASH_ALPHABET, i)] = i;
  }
  return table;
})();

const MARKER_FIELDS = ObjectFreeze(['v', 'latE6', 'lonE6', 'radiusM', 'uncertaintyM', 'epoch', 'expiresAtMs']);
const REGION_FIELDS = ObjectFreeze(['v', 'precision', 'cells', 'source', 'epoch', 'expiresAtMs', 'diagonalM', 'widthM', 'heightM']);
const PRECISIONS: readonly (4 | 5 | 6 | 7)[] = ObjectFreeze([7, 6, 5, 4]);
const OFFSETS: readonly number[] = ObjectFreeze([-1, 0, 1]);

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

export interface GeoBounds { readonly south: number; readonly north: number; readonly west: number; readonly east: number; }
export interface BlurredMarker {
  readonly v: 1; readonly latE6: number; readonly lonE6: number; readonly radiusM: 500 | 1000 | 2000;
  readonly uncertaintyM: number; readonly epoch: string; readonly expiresAtMs: number;
}
export interface DiscoveryRegion {
  readonly v: 1; readonly precision: 4 | 5 | 6 | 7; readonly cells: readonly string[]; readonly source: 'blurred' | 'manual';
  readonly epoch: string; readonly expiresAtMs: number; readonly diagonalM: number; readonly widthM: number; readonly heightM: number;
}
function precisionOf(value: unknown): 4 | 5 | 6 | 7 { return value === 4 || value === 5 || value === 6 || value === 7 ? value : stop(); }
function encode(lat: number, lon: number, precision: number): string {
  let south = -90, north = 90, west = -180, east = 180, value = 0, out = '';
  for (let bit = 0; bit < precision * 5; bit++) {
    const longitude = bit % 2 === 0, midpoint = longitude ? (west + east) / 2 : (south + north) / 2;
    const high = (longitude ? lon : lat) >= midpoint;
    value = value * 2 + (high ? 1 : 0);
    if (longitude) { if (high) west = midpoint; else east = midpoint; } else { if (high) south = midpoint; else north = midpoint; }
    if (bit % 5 === 4) { out += GEOHASH_ALPHABET[value]!; value = 0; }
  }
  return out;
}
function bounds(input: unknown): GeoBounds {
  if (typeof input !== 'string' || input.length < 4 || input.length > 7) return stop();
  let south = -90, north = 90, west = -180, east = 180, bit = 0;
  for (let i = 0; i < input.length; i++) {
    const code = stringCharCodeAt(input, i);
    const value = code < 128 ? GEOHASH_LOOKUP[code]! : -1;
    if (value < 0) return stop();
    for (let shift = 4; shift >= 0; shift--, bit++) {
      const high = (value & (1 << shift)) !== 0;
      if (bit % 2 === 0) { const mid = (west + east) / 2; if (high) west = mid; else east = mid; }
      else { const mid = (south + north) / 2; if (high) south = mid; else north = mid; }
    }
  }
  return ObjectFreeze({ south, north, west, east });
}
const wrap = (lon: number): number => ((lon + 180) % 360 + 360) % 360 - 180;
function dimensions(cells: readonly string[]): { widthM: number; heightM: number; diagonalM: number } {
  const count = cells.length;
  if (count <= 0) return stop();
  let south = POSITIVE_INFINITY;
  let north = NEGATIVE_INFINITY;
  const starts = ObjectCreate(null) as Record<number, number>;
  const ends = ObjectCreate(null) as Record<number, number>;
  for (let i = 0; i < count; i++) {
    const box = bounds(cells[i]);
    if (box.south < south) south = box.south;
    if (box.north > north) north = box.north;
    const s = box.west + 180;
    const e = box.east + 180;
    let pos = i;
    while (pos > 0 && starts[pos - 1]! > s) {
      starts[pos] = starts[pos - 1]!;
      ends[pos] = ends[pos - 1]!;
      pos--;
    }
    starts[pos] = s;
    ends[pos] = e;
  }
  if (south > 85 || north < -85) return stop('UNSUPPORTED_LATITUDE');
  let largestGap = starts[0]! + 360 - ends[count - 1]!;
  for (let i = 1; i < count; i++) {
    const gap = starts[i]! - ends[i - 1]!;
    if (gap > largestGap) largestGap = gap;
  }
  const lonSpan = 360 - MathMax(0, largestGap), radians = MathPI / 180;
  const closestLatitude = south <= 0 && north >= 0 ? 0 : MathMin(MathAbs(south), MathAbs(north));
  // Parallel-arc width at the widest latitude and meridian height enclose the complete region, including the dateline.
  const widthM = EARTH_RADIUS_M * lonSpan * radians * MathCos(closestLatitude * radians);
  const heightM = EARTH_RADIUS_M * (north - south) * radians;
  return { widthM, heightM, diagonalM: MathHypot(widthM, heightM) };
}
export function parseMarker(input: unknown): BlurredMarker {
  const raw = data(input, MARKER_FIELDS);
  if (raw.v !== 1) return stop('UNSUPPORTED_VERSION');
  const latE6 = integer(raw.latE6, -90_000_000, 90_000_000); if (MathAbs(latE6) > 85_000_000) return stop('UNSUPPORTED_LATITUDE');
  const selectedRadius = radius(raw.radiusM), uncertaintyM = finite(raw.uncertaintyM, selectedRadius, 5000);
  return ObjectFreeze({ v: 1, latE6, lonE6: integer(raw.lonE6, -180_000_000, 179_999_999), radiusM: selectedRadius,
    uncertaintyM, epoch: hex(raw.epoch, 32), expiresAtMs: integer(raw.expiresAtMs) });
}
export function encodeGeohash(lat: number, lon: number, precision: number): MeetupResult<string> {
  return result(() => {
    finite(lat, -90, 90); finite(lon, -180, 180, true); if (MathAbs(lat) > 85) return stop('UNSUPPORTED_LATITUDE');
    return encode(lat, lon, precisionOf(precision));
  });
}
export const decodeGeohash = (cell: unknown): MeetupResult<GeoBounds> => result(() => bounds(cell));
export function regionFor(input: unknown, nowMs: number, source: 'blurred' | 'manual' = 'blurred'): MeetupResult<DiscoveryRegion> {
  return result(() => {
    const marker = parseMarker(input), now = integer(nowMs); if (marker.expiresAtMs <= now) return stop('EXPIRED');
    if (marker.expiresAtMs - now > 900_000 || source !== 'blurred' && source !== 'manual') return stop();
    const lat = marker.latE6 / 1e6, lon = marker.lonE6 / 1e6;
    let chosen: 4 | 5 | 6 | 7 | undefined, center: GeoBounds | undefined;
    for (let i = 0; i < PRECISIONS.length; i++) {
      const precision = PRECISIONS[i]!;
      const box = bounds(encode(lat, lon, precision));
      const cellHeight = EARTH_RADIUS_M * (box.north - box.south) * MathPI / 180;
      const cellWidth = EARTH_RADIUS_M * (box.east - box.west) * MathPI / 180 * MathCos(lat * MathPI / 180);
      if (MathHypot(cellHeight, cellWidth) >= marker.radiusM) { chosen = precision; center = box; break; }
    }
    if (chosen === undefined || center === undefined) return stop('UNSUPPORTED_RESOLUTION');
    const latSpan = center.north - center.south, lonSpan = center.east - center.west;
    const seen = new NativeSet<string>();
    const buf = ObjectCreate(null) as Record<number, string>;
    let count = 0;
    for (let ri = 0; ri < OFFSETS.length; ri++) {
      const row = OFFSETS[ri]!;
      for (let ci = 0; ci < OFFSETS.length; ci++) {
        const column = OFFSETS[ci]!;
        const centerLat = (center.north + center.south) / 2 + row * latSpan;
        if (MathAbs(centerLat) >= 90) return stop('UNSUPPORTED_RESOLUTION');
        const cell = encode(centerLat, wrap((center.east + center.west) / 2 + column * lonSpan), chosen);
        if (!setHas(seen, cell)) {
          setAdd(seen, cell);
          let pos = count++;
          while (pos > 0 && buf[pos - 1]! > cell) {
            buf[pos] = buf[pos - 1]!;
            pos--;
          }
          buf[pos] = cell;
        }
      }
    }
    const sortedArr: string[] = [];
    for (let i = 0; i < count; i++) defineElement(sortedArr, i, buf[i]!);
    const sorted = ObjectFreeze(sortedArr), extent = dimensions(sorted);
    if (sorted.length > 9 || extent.diagonalM > 50_000) return stop('UNSUPPORTED_RESOLUTION');
    return ObjectFreeze({ v: 1, precision: chosen, cells: sorted, source, epoch: marker.epoch, expiresAtMs: marker.expiresAtMs,
      widthM: extent.widthM, heightM: extent.heightM, diagonalM: extent.diagonalM });
  });
}
export function validateDiscoveryRegion(input: unknown, nowMs: number): MeetupResult<DiscoveryRegion> {
  return result(() => {
    const raw = data(input, REGION_FIELDS);
    if (raw.v !== 1) return stop('UNSUPPORTED_VERSION');
    const precision = precisionOf(raw.precision);
    const rawCells = list(raw.cells, 9);
    if (!rawCells.length) return stop();
    const cells: string[] = [];
    for (let i = 0; i < rawCells.length; i++) {
      const cell = rawCells[i];
      if (typeof cell !== 'string' || cell.length !== precision) return stop();
      bounds(cell);
      if (i > 0 && !(cells[i - 1]! < cell)) return stop();
      defineElement(cells, i, cell);
    }
    if (raw.source !== 'blurred' && raw.source !== 'manual') return stop();
    const now = integer(nowMs), expiry = integer(raw.expiresAtMs); if (expiry <= now) return stop('EXPIRED');
    if (expiry - now > 900_000) return stop();
    const extent = dimensions(cells); if (extent.diagonalM > 50_000) return stop('UNSUPPORTED_RESOLUTION');
    if (MathAbs(finite(raw.widthM, 0, 50_000) - extent.widthM) > 1e-6) return stop();
    if (MathAbs(finite(raw.heightM, 0, 50_000) - extent.heightM) > 1e-6) return stop();
    if (MathAbs(finite(raw.diagonalM, 0, 50_000) - extent.diagonalM) > 1e-6) return stop();
    return ObjectFreeze({ v: 1, precision, cells: ObjectFreeze(cells), source: raw.source, epoch: hex(raw.epoch, 32), expiresAtMs: expiry,
      widthM: extent.widthM, heightM: extent.heightM, diagonalM: extent.diagonalM });
  });
}

