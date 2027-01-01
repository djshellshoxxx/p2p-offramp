import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeGeohash,
  encodeGeohash,
  GEOHASH_ALPHABET,
  regionFor,
  validateDiscoveryRegion,
} from '../index.ts';

function createPrng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('meetup PBT: geohash containment, strict prefix nesting, area scaling, and center idempotence across precisions 4..7', () => {
  const SEED = 0x6e04a511;
  const next = createPrng(SEED);

  const pinned = [
    [-85, -180],
    [-85, 179.999999],
    [0, 0],
    [0, -180],
    [0, 179.999999],
    [85, -180],
    [85, 179.999999],
    [37.7749, -122.4194],
    [-33.8688, 151.2093],
    [51.5074, -0.1278],
  ];

  const coords = [...pinned];
  for (let i = 0; i < 300; i++) {
    const lat = -85 + next() * 170;
    const lon = -180 + next() * 359.999999;
    coords.push([lat, lon]);
  }

  for (let idx = 0; idx < coords.length; idx++) {
    const [lat, lon] = coords[idx];
    const tag = `seed=${SEED} idx=${idx} lat=${lat} lon=${lon}`;

    const full = encodeGeohash(lat, lon, 7);
    assert.equal(full.ok, true, tag);
    const hash7 = full.value;
    assert.equal(hash7.length, 7, tag);
    for (const ch of hash7) assert.ok(GEOHASH_ALPHABET.includes(ch), tag);

    let prevBox = null;
    for (const p of [4, 5, 6, 7]) {
      const enc = encodeGeohash(lat, lon, p);
      assert.equal(enc.ok, true, `${tag} p=${p}`);
      // Prefix consistency: encoding at precision p equals the length-p prefix of precision 7
      assert.equal(enc.value, hash7.slice(0, p), `${tag} p=${p} prefix consistency`);

      const dec = decodeGeohash(enc.value);
      assert.equal(dec.ok, true, `${tag} p=${p}`);
      const box = dec.value;

      // Containment invariant: decoded cell always encloses original point
      assert.ok(box.south <= lat && lat <= box.north, `${tag} p=${p} lat containment`);
      assert.ok(box.west <= lon && lon <= box.east, `${tag} p=${p} lon containment`);
      assert.ok(box.north > box.south && box.east > box.west, `${tag} p=${p} positive box extent`);

      // Strict prefix nesting & exact 32x area contraction per extra geohash character
      if (prevBox !== null) {
        assert.ok(
          prevBox.south <= box.south && box.north <= prevBox.north
            && prevBox.west <= box.west && box.east <= prevBox.east,
          `${tag} p=${p} nested inside p=${p - 1}`,
        );
        const prevArea = (prevBox.north - prevBox.south) * (prevBox.east - prevBox.west);
        const curArea = (box.north - box.south) * (box.east - box.west);
        assert.ok(Math.abs(prevArea / curArea - 32) < 1e-9, `${tag} p=${p} 32x area contraction`);
      }

      // Center idempotence: re-encoding the decoded cell center returns the exact same hash
      const midLat = (box.south + box.north) / 2;
      const midLon = (box.west + box.east) / 2;
      if (Math.abs(midLat) <= 85) {
        const reencoded = encodeGeohash(midLat, midLon, p);
        assert.equal(reencoded.ok, true, `${tag} p=${p} center re-encode`);
        assert.equal(reencoded.value, enc.value, `${tag} p=${p} center idempotence`);
      }

      prevBox = box;
    }
  }
});

test('meetup PBT: regionFor -> validateDiscoveryRegion roundtrip, self-cell inclusion, dateline wrap, and expiry fail-closed', () => {
  const SEED = 0x6e04b772;
  const next = createPrng(SEED);
  const nowMs = 1_750_000_000_000;
  const radii = [500, 1000, 2000];
  const epoch = 'ab'.repeat(16);

  const markers = [
    { latE6: 0, lonE6: 0, radiusM: 500 },
    { latE6: 0, lonE6: 179_990_000, radiusM: 1000 },
    { latE6: 0, lonE6: -179_990_000, radiusM: 2000 },
    { latE6: 60_000_000, lonE6: 179_999_000, radiusM: 500 },
    { latE6: -60_000_000, lonE6: -179_999_000, radiusM: 2000 },
  ];

  for (let i = 0; i < 120; i++) {
    const latE6 = Math.floor(-75_000_000 + next() * 150_000_000);
    const lonE6 = Math.floor(-180_000_000 + next() * 359_999_999);
    const radiusM = radii[i % radii.length];
    markers.push({ latE6, lonE6, radiusM });
  }

  for (let idx = 0; idx < markers.length; idx++) {
    const m = markers[idx];
    const ttlMs = 60_000 + (idx % 10) * 60_000;
    const marker = {
      v: 1,
      latE6: m.latE6,
      lonE6: m.lonE6,
      radiusM: m.radiusM,
      uncertaintyM: m.radiusM,
      epoch,
      expiresAtMs: nowMs + ttlMs,
    };
    const tag = `seed=${SEED} idx=${idx} latE6=${m.latE6} lonE6=${m.lonE6} r=${m.radiusM}`;
    const reg = regionFor(marker, nowMs, idx % 2 === 0 ? 'blurred' : 'manual');
    assert.equal(reg.ok, true, `${tag}: ${JSON.stringify(reg)}`);
    const r = reg.value;

    // Bounds & structural invariants
    assert.ok(r.cells.length >= 1 && r.cells.length <= 9, tag);
    assert.equal(new Set(r.cells).size, r.cells.length, `${tag}: unique cells`);
    assert.ok(r.diagonalM > 0 && r.diagonalM <= 50_000, tag);
    assert.ok(Math.abs(Math.hypot(r.widthM, r.heightM) - r.diagonalM) < 1e-6, tag);

    // Strictly sorted cells, all matching precision, containing marker's own cell
    for (let i = 1; i < r.cells.length; i++) {
      assert.ok(r.cells[i - 1] < r.cells[i], `${tag}: cells strictly sorted`);
    }
    const ownCell = encodeGeohash(m.latE6 / 1e6, m.lonE6 / 1e6, r.precision);
    assert.equal(ownCell.ok, true, tag);
    assert.ok(r.cells.includes(ownCell.value), `${tag}: discovery region includes marker cell`);

    // Roundtrip: validateDiscoveryRegion accepts regionFor output identically
    const validated = validateDiscoveryRegion(r, nowMs);
    assert.equal(validated.ok, true, `${tag}: ${JSON.stringify(validated)}`);
    assert.deepEqual(validated.value, r, `${tag}: roundtrip equality`);

    // Expiry fail-closed at exact expiresAtMs
    const expired = validateDiscoveryRegion(r, marker.expiresAtMs);
    assert.equal(expired.ok, false, tag);
    assert.equal(expired.error.code, 'EXPIRED', tag);
  }
});
