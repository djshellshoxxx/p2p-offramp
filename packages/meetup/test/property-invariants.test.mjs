import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GEOHASH_ALPHABET,
  decodeGeohash,
  encodeGeohash,
  regionFor,
  validateDiscoveryRegion,
} from '../index.ts';

const SEED = 0x4ee70921;

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  };
}

test('meetup PBT: geohash containment, exact per-axis spans, strict prefix nesting, center idempotence, and negative boundaries', () => {
  const next = mulberry32(SEED);
  const alphabet = new Set([...GEOHASH_ALPHABET]);
  let midOutOfRangeHits = 0;

  const pinnedCoords = [
    [0, 0],
    [-85, -180],
    [85, -180],
    [-85, 179.999999],
    [85, 179.999999],
    [0, -179.999999],
    [0, 179.999999],
    [43.653226, -79.383184],
    [-33.86882, 151.20929],
  ];

  const coords = [...pinnedCoords];
  for (let i = 0; i < 150; i++) {
    const lat = (next() * 170) - 85;
    const lon = (next() * 359.999998) - 180;
    coords.push([lat, lon]);
  }

  for (let i = 0; i < coords.length; i++) {
    const [lat, lon] = coords[i];
    const tag = `seed=${SEED} geo-case=${i} lat=${lat} lon=${lon}`;

    let prevCell = null;
    let prevBounds = null;
    for (const p of [4, 5, 6, 7]) {
      const enc = encodeGeohash(lat, lon, p);
      assert.equal(enc.ok, true, `${tag} p=${p}: encode ok`);
      const cell = enc.value;
      assert.equal(cell.length, p, `${tag} p=${p}: exact length`);
      for (const ch of cell) assert.equal(alphabet.has(ch), true, `${tag} p=${p}: valid alphabet char ${ch}`);

      const dec = decodeGeohash(cell);
      assert.equal(dec.ok, true, `${tag} p=${p}: decode ok`);
      const b = dec.value;
      assert.equal(Object.isFrozen(b), true, `${tag} p=${p}: bounds frozen`);

      // Containment: point must lie inside its own decoded bounding box
      assert.ok(b.south <= lat && lat <= b.north, `${tag} p=${p}: lat containment [${b.south}, ${b.north}]`);
      assert.ok(b.west <= lon && lon <= b.east, `${tag} p=${p}: lon containment [${b.west}, ${b.east}]`);
      assert.ok(b.north > b.south && b.east > b.west, `${tag} p=${p}: positive dimensions`);

      // Exact per-axis bit-split spans (stronger than area ratio 32: catches swapped lon/lat bit splits)
      const totalBits = p * 5;
      const lonBits = Math.ceil(totalBits / 2);
      const latBits = Math.floor(totalBits / 2);
      const expectedLonSpan = 360 / (2 ** lonBits);
      const expectedLatSpan = 180 / (2 ** latBits);
      assert.ok(Math.abs((b.east - b.west) - expectedLonSpan) <= 1e-12, `${tag} p=${p}: exact lonSpan`);
      assert.ok(Math.abs((b.north - b.south) - expectedLatSpan) <= 1e-12, `${tag} p=${p}: exact latSpan`);

      if (prevCell !== null && prevBounds !== null) {
        assert.equal(cell.startsWith(prevCell), true, `${tag} p=${p}: prefix consistency`);
        assert.ok(
          b.south >= prevBounds.south - 1e-12 &&
          b.north <= prevBounds.north + 1e-12 &&
          b.west >= prevBounds.west - 1e-12 &&
          b.east <= prevBounds.east + 1e-12,
          `${tag} p=${p}: box nested inside precision ${p - 1}`,
        );
      }

      // Center idempotence (and explicit UNSUPPORTED_LATITUDE assertion when cell midpoint exceeds ±85°)
      const midLat = (b.south + b.north) / 2;
      const midLon = (b.west + b.east) / 2;
      const reEnc = encodeGeohash(midLat, midLon, p);
      if (Math.abs(midLat) <= 85) {
        assert.equal(reEnc.ok, true, `${tag} p=${p}: center re-encode ok`);
        assert.equal(reEnc.value, cell, `${tag} p=${p}: center idempotence`);
      } else {
        midOutOfRangeHits++;
        assert.equal(reEnc.ok, false, `${tag} p=${p}: |midLat|>85 refused`);
        assert.equal(reEnc.error.code, 'UNSUPPORTED_LATITUDE', `${tag} p=${p}: |midLat|>85 UNSUPPORTED_LATITUDE`);
      }

      prevCell = cell;
      prevBounds = b;
    }
  }
  assert.ok(midOutOfRangeHits > 0, `seed=${SEED}: exercised |midLat| > 85 UNSUPPORTED_LATITUDE branch (${midOutOfRangeHits})`);

  // Negative boundaries for encodeGeohash
  const badEncodes = [
    ['north-pole', 90, 0, 5, 'UNSUPPORTED_LATITUDE'],
    ['south-pole', -90, 0, 5, 'UNSUPPORTED_LATITUDE'],
    ['lat+85.000001', 85.000001, 0, 5, 'UNSUPPORTED_LATITUDE'],
    ['lat-85.000001', -85.000001, 0, 5, 'UNSUPPORTED_LATITUDE'],
    ['lon=180', 0, 180, 5, 'INVALID_INPUT'],
    ['lon=-180.000001', 0, -180.000001, 5, 'INVALID_INPUT'],
    ['lon=180.000001', 0, 180.000001, 5, 'INVALID_INPUT'],
    ['lat-neg0', -0, 0, 5, 'INVALID_INPUT'],
    ['lon-neg0', 0, -0, 5, 'INVALID_INPUT'],
    ['lat-NaN', Number.NaN, 0, 5, 'INVALID_INPUT'],
    ['lon-Inf', 0, Number.POSITIVE_INFINITY, 5, 'INVALID_INPUT'],
    ['prec-0', 0, 0, 0, 'INVALID_INPUT'],
    ['prec-3', 0, 0, 3, 'INVALID_INPUT'],
    ['prec-8', 0, 0, 8, 'INVALID_INPUT'],
  ];
  for (const [label, lat, lon, p, code] of badEncodes) {
    const res = encodeGeohash(lat, lon, p);
    assert.equal(res.ok, false, `seed=${SEED} badEncode=${label}: fails`);
    assert.equal(res.error.code, code, `seed=${SEED} badEncode=${label}: ${code}`);
  }

  // Negative inputs for decodeGeohash
  for (const badCell of ['', 'u4p', 'u4pruydq', 'U4PR', 'u4pa', 'u4pi', 'u4pl', 'u4po', 12345]) {
    const res = decodeGeohash(badCell);
    assert.equal(res.ok, false, `seed=${SEED} badDecode=${String(badCell)}: fails`);
    assert.equal(res.error.code, 'INVALID_INPUT', `seed=${SEED} badDecode=${String(badCell)}: INVALID_INPUT`);
  }
});

test('meetup PBT: regionFor -> validateDiscoveryRegion roundtrip, full ±85° domain, explicit dateline wrap, TTL/uncertainty bounds, and tamper refusals', () => {
  const next = mulberry32(SEED ^ 0x99999999);
  const radii = [500, 1000, 2000];
  const nowMs = 1_700_000_000_000;
  const epoch = 'ab'.repeat(16);

  // Explicit dateline-wrapping pinned tests (asserting cells on BOTH sides of ±180° and 9 cells)
  for (const lonE6 of [-180_000_000, -179_999_000, 179_999_000, 179_999_999]) {
    for (const radiusM of radii) {
      const tag = `seed=${SEED} dateline lonE6=${lonE6} radiusM=${radiusM}`;
      const res = regionFor({ v: 1, latE6: 0, lonE6, radiusM, uncertaintyM: radiusM, epoch, expiresAtMs: nowMs + 60_000 }, nowMs, 'blurred');
      assert.equal(res.ok, true, `${tag}: regionFor ok`);
      const r = res.value;
      assert.equal(r.cells.length, 9, `${tag}: dateline region has 9 cells`);
      const boxes = r.cells.map(c => {
        const dec = decodeGeohash(c);
        assert.equal(dec.ok, true, `${tag}: decodeGeohash(${c}) ok`);
        return dec.value;
      });
      assert.ok(boxes.some(b => b.west < -170), `${tag}: has western-hemisphere cells`);
      assert.ok(boxes.some(b => b.east > 170), `${tag}: has eastern-hemisphere cells`);
      const validated = validateDiscoveryRegion(r, nowMs);
      assert.equal(validated.ok, true, `${tag}: dateline validateDiscoveryRegion ok`);
      assert.deepEqual(validated.value, r, `${tag}: dateline roundtrip exact`);
    }
  }

  // Pinned full ±85° latitude boundaries + 120 seeded markers across full [-85_000_000, 85_000_000]
  const pinnedMarkers = [
    { latE6: 0, lonE6: 0, radiusM: 500, uncertaintyM: 500, ttlMs: 1 },
    { latE6: 0, lonE6: -180_000_000, radiusM: 1000, uncertaintyM: 5000, ttlMs: 900_000 },
    { latE6: 85_000_000, lonE6: 0, radiusM: 500, uncertaintyM: 500, ttlMs: 60_000 },
    { latE6: -85_000_000, lonE6: 179_999_999, radiusM: 2000, uncertaintyM: 2000, ttlMs: 60_000 },
  ];

  const markers = [...pinnedMarkers];
  for (let i = 0; i < 120; i++) {
    const latE6 = Math.floor(next() * 170_000_001) - 85_000_000;
    const lonE6 = Math.floor(next() * 360_000_000) - 180_000_000;
    const radiusM = radii[Math.floor(next() * radii.length)];
    const uncertaintyM = radiusM + Math.floor(next() * (5000 - radiusM + 1));
    const ttlMs = 1 + Math.floor(next() * 900_000);
    markers.push({ latE6, lonE6, radiusM, uncertaintyM, ttlMs });
  }

  for (let i = 0; i < markers.length; i++) {
    const m = markers[i];
    const source = i % 2 === 0 ? 'blurred' : 'manual';
    const marker = {
      v: 1,
      latE6: m.latE6,
      lonE6: m.lonE6,
      radiusM: m.radiusM,
      uncertaintyM: m.uncertaintyM,
      epoch,
      expiresAtMs: nowMs + m.ttlMs,
    };
    const tag = `seed=${SEED} region-case=${i} latE6=${m.latE6} lonE6=${m.lonE6} r=${m.radiusM}`;
    const regRes = regionFor(marker, nowMs, source);
    assert.equal(regRes.ok, true, `${tag}: regionFor ok`);
    const r = regRes.value;

    assert.equal(Object.isFrozen(r), true, `${tag}: region frozen`);
    assert.equal(Object.isFrozen(r.cells), true, `${tag}: cells frozen`);
    assert.equal(r.source, source, `${tag}: source preserved`);
    assert.equal(r.epoch, epoch, `${tag}: epoch preserved`);
    assert.equal(r.expiresAtMs, marker.expiresAtMs, `${tag}: expiresAtMs preserved`);
    assert.ok(r.cells.length >= 1 && r.cells.length <= 9, `${tag}: cell count 1..9`);
    assert.ok(r.diagonalM > 0 && r.diagonalM <= 50_000, `${tag}: diagonal bounded`);
    assert.ok(r.cells.every(c => c.length === r.precision), `${tag}: every cell matches precision`);

    // Cells are strictly sorted & unique
    for (let j = 1; j < r.cells.length; j++) {
      assert.ok(r.cells[j - 1] < r.cells[j], `${tag}: strictly sorted unique cells`);
    }

    // Self-cell must always be included
    const selfCell = encodeGeohash(m.latE6 / 1e6, m.lonE6 / 1e6, r.precision);
    assert.equal(selfCell.ok, true, `${tag}: selfCell ok`);
    assert.equal(r.cells.includes(selfCell.value), true, `${tag}: region contains self-cell`);

    // Roundtrip through validateDiscoveryRegion
    const validated = validateDiscoveryRegion(r, nowMs);
    assert.equal(validated.ok, true, `${tag}: validateDiscoveryRegion ok`);
    assert.deepEqual(validated.value, r, `${tag}: roundtrip identity`);

    // Expiry fail-closed at exact expiresAtMs
    const expired = validateDiscoveryRegion(r, marker.expiresAtMs);
    assert.equal(expired.ok, false, `${tag}: expired region refused`);
    assert.equal(expired.error.code, 'EXPIRED', `${tag}: EXPIRED`);

    // Tamper refusals on validateDiscoveryRegion (sampled across first 5 cases)
    if (i < 5 && r.cells.length >= 2) {
      const unsorted = validateDiscoveryRegion({ ...r, cells: [...r.cells].reverse() }, nowMs);
      assert.equal(unsorted.ok, false, `${tag}: unsorted cells refused`);
      assert.equal(unsorted.error.code, 'INVALID_INPUT', `${tag}: unsorted cells INVALID_INPUT`);

      const duped = validateDiscoveryRegion({ ...r, cells: [r.cells[0], r.cells[0]] }, nowMs);
      assert.equal(duped.ok, false, `${tag}: duplicate cells refused`);
      assert.equal(duped.error.code, 'INVALID_INPUT', `${tag}: duplicate cells INVALID_INPUT`);

      const wrongPrec = validateDiscoveryRegion({ ...r, precision: r.precision === 7 ? 6 : 7 }, nowMs);
      assert.equal(wrongPrec.ok, false, `${tag}: wrong precision refused`);
      assert.equal(wrongPrec.error.code, 'INVALID_INPUT', `${tag}: wrong precision INVALID_INPUT`);

      const badDim = validateDiscoveryRegion({ ...r, diagonalM: r.diagonalM + 1 }, nowMs);
      assert.equal(badDim.ok, false, `${tag}: tampered diagonalM refused`);
      assert.equal(badDim.error.code, 'INVALID_INPUT', `${tag}: tampered diagonalM INVALID_INPUT`);

      const badVer = validateDiscoveryRegion({ ...r, v: 2 }, nowMs);
      assert.equal(badVer.ok, false, `${tag}: v=2 refused`);
      assert.equal(badVer.error.code, 'UNSUPPORTED_VERSION', `${tag}: v=2 UNSUPPORTED_VERSION`);
    }
  }

  // Negative marker boundaries for regionFor
  const baseMarker = { v: 1, latE6: 0, lonE6: 0, radiusM: 500, uncertaintyM: 500, epoch, expiresAtMs: nowMs + 60_000 };
  const badMarkers = [
    ['lat+85.000001', { ...baseMarker, latE6: 85_000_001 }, 'UNSUPPORTED_LATITUDE'],
    ['lat-85.000001', { ...baseMarker, latE6: -85_000_001 }, 'UNSUPPORTED_LATITUDE'],
    ['lon=180', { ...baseMarker, lonE6: 180_000_000 }, 'INVALID_INPUT'],
    ['lon=-180.000001', { ...baseMarker, lonE6: -180_000_001 }, 'INVALID_INPUT'],
    ['ttl=0', { ...baseMarker, expiresAtMs: nowMs }, 'EXPIRED'],
    ['ttl=900001', { ...baseMarker, expiresAtMs: nowMs + 900_001 }, 'INVALID_INPUT'],
    ['uncertainty-below-radius', { ...baseMarker, uncertaintyM: 499 }, 'INVALID_INPUT'],
    ['uncertainty-over-5000', { ...baseMarker, uncertaintyM: 5001 }, 'INVALID_INPUT'],
    ['v=2', { ...baseMarker, v: 2 }, 'UNSUPPORTED_VERSION'],
  ];
  for (const [label, marker, code] of badMarkers) {
    const res = regionFor(marker, nowMs, 'blurred');
    assert.equal(res.ok, false, `seed=${SEED} badMarker=${label}: fails`);
    assert.equal(res.error.code, code, `seed=${SEED} badMarker=${label}: ${code}`);
  }
});
