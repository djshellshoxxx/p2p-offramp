import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  decodeLedger,
  decodeMarkerRecord,
  payloadOf,
} from '../src/budget-record.ts';
import {
  MAP_LIMITS,
  checkMapDecodeLimits,
  createMapValidator,
  encodeMapManifest,
  mapTileKey,
  parseMapManifest,
  xyzForDisplay,
} from '../src/map-manifest.ts';
import {
  assessSelectedPair,
  inspectRelayCandidate,
  inspectRelaySdp,
  relayConfigurationTemplate,
  rtcAvailability,
} from '../src/rtc-policy.ts';
import { codeOf } from '../src/shared.ts';
import { createLocationConsentController, regionFor } from '../index.ts';
import { scope, good, bad } from './support/policy-fixtures.mjs';

const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const FOUR_ZERO_SHA256 = createHash('sha256').update(new Uint8Array(4)).digest('hex');
const TILE_BYTES = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
const TILE_SHA256 = createHash('sha256').update(TILE_BYTES).digest('hex');
const H64 = 'ab'.repeat(32);
const C64 = 'cd'.repeat(32);
const ID32 = '12'.repeat(16);
const EP32 = '34'.repeat(16);
const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function captureMeetupCode(fn) {
  try {
    fn();
    return { threw: false, code: null };
  } catch (error) {
    return { threw: true, code: codeOf(error, 'UNREGISTERED_ERROR') };
  }
}

function flipLastBase64urlLowBit(encoded) {
  const last = encoded.charAt(encoded.length - 1);
  const idx = B64URL.indexOf(last);
  assert.ok(idx >= 0, 'expected valid base64url character');
  return encoded.slice(0, -1) + B64URL.charAt(idx ^ 1);
}

test('budget-record.ts hardening: strict JSON/base64url/prototype/Number isolation, trailing bits, BOM, revoked Proxy, and capacity checks', () => {
  const ledger = {
    format: 'p2p-offramp-location-budget',
    version: 1,
    lastNowMs: 1_700_000_000_000,
    entries: [
      {
        id: ID32,
        kind: 'distance',
        epoch: EP32,
        tradeHash: H64,
        challengeId: C64,
        state: 'consumed',
        createdAtMs: 1_700_000_000_000,
        cachedResult: true,
      },
    ],
    trades: [{ tradeHash: H64, count: 1 }],
  };
  const markerRecord = {
    format: 'p2p-offramp-sticky-marker',
    version: 1,
    consentGeneration: 2,
    marker: {
      v: 1,
      latE6: -42_600_000,
      lonE6: -5_600_000,
      radiusM: 500,
      uncertaintyM: 500.25,
      epoch: EP32,
      expiresAtMs: 1_700_003_600_000,
    },
  };

  const baselineLedgerPayload = payloadOf(ledger);
  const baselineMarkerPayload = payloadOf(markerRecord);

  // Build discriminating trailing-bit payloads for BOTH rem===2 and rem===3 where raw base64url
  // decoding yields valid canonical JSON (proving the trailing-bit check alone rejects them).
  let rem2Base = null;
  let rem3Base = null;
  for (let exp = 1; exp <= 1000 && (!rem2Base || !rem3Base); exp *= 10) {
    const candidate = { ...markerRecord, marker: { ...markerRecord.marker, expiresAtMs: exp } };
    const encoded = payloadOf(candidate);
    if ((encoded.length & 3) === 2 && !rem2Base) rem2Base = encoded;
    if ((encoded.length & 3) === 3 && !rem3Base) rem3Base = encoded;
  }
  assert.ok(rem2Base && rem3Base, 'expected valid marker records with base64url rem===2 and rem===3');
  const rem2Mutated = flipLastBase64urlLowBit(rem2Base);
  const rem3Mutated = flipLastBase64urlLowBit(rem3Base);
  assert.equal(
    Buffer.from(rem2Mutated, 'base64url').toString('utf8'),
    Buffer.from(rem2Base, 'base64url').toString('utf8'),
    'rem===2 mutated payload must decode via permissive base64url to identical canonical JSON',
  );
  assert.equal(
    Buffer.from(rem3Mutated, 'base64url').toString('utf8'),
    Buffer.from(rem3Base, 'base64url').toString('utf8'),
    'rem===3 mutated payload must decode via permissive base64url to identical canonical JSON',
  );

  // Duplicate JSON key, version 2, UTF-8 BOM, >256-trade capacity, and revoked Proxy fixtures.
  const dupJson = JSON.stringify(ledger).replace('"version":1', '"version":2,"version":1');
  const dupPayload = Buffer.from(dupJson, 'utf8').toString('base64url');
  const v2Payload = Buffer.from(JSON.stringify({ ...ledger, version: 2 }), 'utf8').toString('base64url');
  const bomPayload = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from(JSON.stringify(ledger), 'utf8'),
  ]).toString('base64url');
  const over256Trades = Array.from({ length: 257 }, (_, i) => ({
    tradeHash: i.toString(16).padStart(64, '0'),
    count: 0,
  }));
  const over256Payload = Buffer.from(
    JSON.stringify({ ...ledger, entries: [], trades: over256Trades }),
    'utf8',
  ).toString('base64url');
  const { proxy: revokedProxy, revoke } = Proxy.revocable({}, {});
  revoke();

  const origParse = JSON.parse;
  const origStringify = JSON.stringify;
  const origNumber = globalThis.Number;
  const origTextDecoder = globalThis.TextDecoder;
  const origTextEncoder = globalThis.TextEncoder;
  const origTextEncodeProto = TextEncoder.prototype.encode;
  const origTextDecodeProto = TextDecoder.prototype.decode;
  const origDvGetU8 = DataView.prototype.getUint8;
  const origDvSetU8 = DataView.prototype.setUint8;
  const origSetHas = Set.prototype.has;
  const origSetAdd = Set.prototype.add;
  const origCharCodeAt = String.prototype.charCodeAt;
  const origExec = RegExp.prototype.exec;
  const origTest = RegExp.prototype.test;
  const origMap = Array.prototype.map;
  const origFilter = Array.prototype.filter;
  const origSome = Array.prototype.some;
  const origIncludes = Array.prototype.includes;
  const origU8Len = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'length');
  const origU8Buf = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'buffer');
  const evilAb = new ArrayBuffer(65_536);
  let leakCount = 0;
  let numberHits = 0;
  let accessorHits = 0;
  const getterLedger = { ...ledger };
  Object.defineProperty(getterLedger, 'version', { enumerable: true, get() { accessorHits++; return 1; } });

  let decodedLedger;
  let decodedMarker;
  let encodedLedger;
  let encodedMarker;
  let encodeErr = null;
  let dupRes;
  let rem2Res;
  let rem3Res;
  let bomRes;
  let over256Res;
  let badB64Res;
  let getterRes;
  let negZeroRes;
  let v2Res;
  let revokedTopRes;
  let revokedNestedRes;

  try {
    Object.defineProperty(Array.prototype, '0', { configurable: true, set() { leakCount++; }, get() { return undefined; } });
    Object.defineProperty(Uint8Array.prototype, 'length', { configurable: true, get() { return 0; } });
    Object.defineProperty(Uint8Array.prototype, 'buffer', { configurable: true, get() { return evilAb; } });
    Object.defineProperty(Object.prototype, 'toJSON', { configurable: true, writable: true, value: () => ({ hacked: true }) });
    Object.defineProperty(Object.prototype, 'value', { configurable: true, writable: true, value: 1 });
    globalThis.Number = { get MAX_SAFE_INTEGER() { numberHits++; return 0; } };
    JSON.parse = () => { throw new Error('TAMPERED_PARSE'); };
    JSON.stringify = () => dupJson;
    globalThis.TextDecoder = class { decode() { return '{}'; } };
    globalThis.TextEncoder = class { encode() { return new Uint8Array(0); } };
    TextEncoder.prototype.encode = () => { throw new Error('TAMPERED_PROTO_ENCODE'); };
    TextDecoder.prototype.decode = () => { throw new Error('TAMPERED_PROTO_DECODE'); };
    DataView.prototype.getUint8 = () => { throw new Error('TAMPERED_DV_GET'); };
    DataView.prototype.setUint8 = () => { throw new Error('TAMPERED_DV_SET'); };
    Set.prototype.has = () => true;
    Set.prototype.add = () => { throw new Error('TAMPERED_SET_ADD'); };
    String.prototype.charCodeAt = () => { throw new Error('TAMPERED_CHARCODE'); };
    RegExp.prototype.exec = () => ['ok'];
    RegExp.prototype.test = () => true;
    Array.prototype.map = () => { throw new Error('TAMPERED_MAP'); };
    Array.prototype.filter = () => { throw new Error('TAMPERED_FILTER'); };
    Array.prototype.some = () => { throw new Error('TAMPERED_SOME'); };
    Array.prototype.includes = () => true;

    try {
      encodedLedger = payloadOf(ledger);
      encodedMarker = payloadOf(markerRecord);
      decodedLedger = decodeLedger(encodedLedger);
      decodedMarker = decodeMarkerRecord(encodedMarker);
    } catch (error) {
      encodeErr = error;
    }
    dupRes = captureMeetupCode(() => decodeLedger(dupPayload));
    rem2Res = captureMeetupCode(() => decodeMarkerRecord(rem2Mutated));
    rem3Res = captureMeetupCode(() => decodeMarkerRecord(rem3Mutated));
    bomRes = captureMeetupCode(() => decodeLedger(bomPayload));
    over256Res = captureMeetupCode(() => decodeLedger(over256Payload));
    badB64Res = captureMeetupCode(() => decodeLedger('not valid base64!!!'));
    getterRes = captureMeetupCode(() => payloadOf(getterLedger));
    negZeroRes = captureMeetupCode(() => payloadOf({ ...ledger, lastNowMs: -0 }));
    v2Res = captureMeetupCode(() => decodeLedger(v2Payload));
    revokedTopRes = captureMeetupCode(() => payloadOf(revokedProxy));
    revokedNestedRes = captureMeetupCode(() => payloadOf({ ...markerRecord, marker: revokedProxy }));
  } finally {
    delete Array.prototype['0'];
    delete Object.prototype.toJSON;
    delete Object.prototype.value;
    if (origU8Len) Object.defineProperty(Uint8Array.prototype, 'length', origU8Len);
    else delete Uint8Array.prototype.length;
    if (origU8Buf) Object.defineProperty(Uint8Array.prototype, 'buffer', origU8Buf);
    else delete Uint8Array.prototype.buffer;
    globalThis.Number = origNumber;
    JSON.parse = origParse;
    JSON.stringify = origStringify;
    globalThis.TextDecoder = origTextDecoder;
    globalThis.TextEncoder = origTextEncoder;
    TextEncoder.prototype.encode = origTextEncodeProto;
    TextDecoder.prototype.decode = origTextDecodeProto;
    DataView.prototype.getUint8 = origDvGetU8;
    DataView.prototype.setUint8 = origDvSetU8;
    Set.prototype.has = origSetHas;
    Set.prototype.add = origSetAdd;
    String.prototype.charCodeAt = origCharCodeAt;
    RegExp.prototype.exec = origExec;
    RegExp.prototype.test = origTest;
    Array.prototype.map = origMap;
    Array.prototype.filter = origFilter;
    Array.prototype.some = origSome;
    Array.prototype.includes = origIncludes;
  }

  assert.equal(encodeErr, null);
  assert.equal(encodedLedger, baselineLedgerPayload);
  assert.equal(encodedMarker, baselineMarkerPayload);
  assert.deepEqual(decodedLedger, ledger);
  assert.deepEqual(decodedMarker, markerRecord);
  assert.equal(decodedMarker.marker.uncertaintyM, 500.25);
  assert.deepEqual(dupRes, { threw: true, code: 'INTEGRITY_FAILURE' });
  assert.deepEqual(rem2Res, { threw: true, code: 'INTEGRITY_FAILURE' });
  assert.deepEqual(rem3Res, { threw: true, code: 'INTEGRITY_FAILURE' });
  assert.deepEqual(bomRes, { threw: true, code: 'INTEGRITY_FAILURE' });
  assert.deepEqual(over256Res, { threw: true, code: 'CAPACITY_EXCEEDED' });
  assert.deepEqual(badB64Res, { threw: true, code: 'INTEGRITY_FAILURE' });
  assert.deepEqual(getterRes, { threw: true, code: 'INVALID_INPUT' });
  assert.deepEqual(negZeroRes, { threw: true, code: 'INVALID_INPUT' });
  assert.deepEqual(v2Res, { threw: true, code: 'UNSUPPORTED_VERSION' });
  assert.deepEqual(revokedTopRes, { threw: true, code: 'INVALID_INPUT' });
  assert.deepEqual(revokedNestedRes, { threw: true, code: 'INVALID_INPUT' });
  assert.equal(accessorHits, 0);
  assert.equal(numberHits, 0);
  assert.equal(leakCount, 0);
});

test('map-manifest.ts hardening: prototype/buffer/Number/SubtleCrypto isolation, detached ArrayBuffer, CAPACITY_EXCEEDED, detached callbacks, and intrinsic signal abort check', async (t) => {
  const now = 1_700_000_000_000;
  const manifestObj = {
    v: 1,
    datasetId: 'fixture-dataset',
    version: 'v1',
    grid: 'xyz-v1',
    format: 'mvt-2.1',
    tiles: [
      { z: 0, x: 0, y: 0, sha256: EMPTY_SHA256, byteLength: 0 },
      { z: 1, x: 0, y: 0, sha256: TILE_SHA256, byteLength: TILE_BYTES.byteLength },
      { z: 1, x: 1, y: 0, sha256: FOUR_ZERO_SHA256, byteLength: 4 },
      ...Array.from({ length: 4 }, (_, i) => ({
        z: 10,
        x: 511 + (i % 2),
        y: 511 + Math.floor(i / 2),
        sha256: EMPTY_SHA256,
        byteLength: 0,
      })),
    ],
    license: 'fixture-license',
    attribution: 'Offline fixture attribution',
    issuedAtMs: now,
    expiresAtMs: now + 900_000,
    signature: 'synthetic-profile-only',
  };

  const baselineDisplay = good(xyzForDisplay(42.6, -5.6, 10));
  const baselineClipped = good(xyzForDisplay(90, 180, 14));
  const encodedManifest = good(encodeMapManifest(manifestObj));

  // Verify detached callback invocation and intrinsic plan/verifyTile behavior.
  const nativePush = Array.prototype.push;
  const thisValues = [];
  const validator = good(createMapValidator({
    scope,
    isCurrent: () => true,
    nowMs() { Reflect.apply(nativePush, thisValues, [['nowMs', this]]); return now; },
    licenses: ['fixture-license'],
    lookup() {
      Reflect.apply(nativePush, thisValues, [['lookup', this]]);
      return {
        id: 'synthetic-profile',
        parseSignature(s) { Reflect.apply(nativePush, thisValues, [['parseSignature', this]]); return s; },
        async verify() { Reflect.apply(nativePush, thisValues, [['verify', this]]); return true; },
      };
    },
  }));
  t.after(() => validator.close());

  const evidence = good(await validator.validate(encodedManifest));
  for (const [label, receiver] of thisValues) {
    assert.equal(receiver, undefined, `${label} callback must be invoked detached`);
  }

  let nonce = 0;
  const fill = (bytes) => {
    bytes.fill(0);
    new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(0, ++nonce);
  };
  const consentController = good(createLocationConsentController({
    isUserGesture: () => true,
    isForeground: () => true,
    isOwnerCurrent: () => true,
    wallNowMs: () => now,
    monotonicNowMs: () => 1000,
    setTimer: () => 1,
    clearTimer() {},
    randomFill: fill,
  }));
  t.after(() => consentController.dispose());
  const explanation = good(consentController.explain({
    tradeHash: scope.tradeHash,
    recipientKey: scope.peerKey,
    radiusM: 500,
    collect: false,
    shareCoarse: false,
    mapFetch: true,
    directNetwork: false,
  }));
  const consent = good(consentController.grant(explanation));
  const region = good(regionFor({
    v: 1,
    latE6: 0,
    lonE6: 0,
    radiusM: 500,
    uncertaintyM: 510,
    epoch: '1'.repeat(32),
    expiresAtMs: now + 900_000,
  }, now));
  const baselineOfflinePlan = good(await validator.plan(evidence, region, 10, 'offline-bundle'));
  const baselinePlan = good(await validator.plan(evidence, region, 10, 'consented-gateway', consent));

  // Detached ArrayBuffer regression (M-2) and CAPACITY_EXCEEDED regression (M-1) and revoked Proxy (M-3).
  const detachedAb = new ArrayBuffer(16);
  const detachedView = new Uint8Array(detachedAb);
  structuredClone(detachedAb, { transfer: [detachedAb] });
  bad(await validator.verifyTile(evidence, manifestObj.tiles[0], detachedView), 'INVALID_INPUT');
  bad(createMapValidator({
    scope,
    isCurrent: () => true,
    nowMs: () => now,
    licenses: Array.from({ length: 129 }, (_, i) => `lic-${i}`),
    lookup: () => null,
  }), 'CAPACITY_EXCEEDED');
  bad(
    await validator.plan(evidence, { ...region, cells: Array.from({ length: 10 }, () => 's0000') }, 10, 'offline-bundle'),
    'CAPACITY_EXCEEDED',
  );
  const { proxy: revokedMapProxy, revoke: revokeMapProxy } = Proxy.revocable({}, {});
  revokeMapProxy();
  bad(parseMapManifest(revokedMapProxy), 'INVALID_INPUT');
  bad(checkMapDecodeLimits(revokedMapProxy), 'INVALID_INPUT');

  const origNumber = globalThis.Number;
  const origMin = Math.min;
  const origMax = Math.max;
  const origFloor = Math.floor;
  const origAbs = Math.abs;
  const origCos = Math.cos;
  const origHypot = Math.hypot;
  const origAsinh = Math.asinh;
  const origTan = Math.tan;
  const origExec = RegExp.prototype.exec;
  const origTest = RegExp.prototype.test;
  const origCharCodeAt = String.prototype.charCodeAt;
  const origMap = Array.prototype.map;
  const origFind = Array.prototype.find;
  const origFilter = Array.prototype.filter;
  const origSort = Array.prototype.sort;
  const origPush = Array.prototype.push;
  const origFrom = Array.from;
  const origSetIter = Set.prototype[Symbol.iterator];
  const origSetHas = Set.prototype.has;
  const origSetAdd = Set.prototype.add;
  const origSetForEach = Set.prototype.forEach;
  const origMapGet = Map.prototype.get;
  const origMapSet = Map.prototype.set;
  const origU8Len = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'length');
  const origU8Buf = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'buffer');
  const origU8Set = Uint8Array.prototype.set;
  const origAbByteLen = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength');
  const origDvGetU8 = DataView.prototype.getUint8;
  const origDvSetU8 = DataView.prototype.setUint8;
  const origJsonParse = JSON.parse;
  const origJsonStringify = JSON.stringify;
  const origTextEncoder = globalThis.TextEncoder;
  const origTextDecoder = globalThis.TextDecoder;
  const origTextEncodeProto = TextEncoder.prototype.encode;
  const origTextDecodeProto = TextDecoder.prototype.decode;
  const subtleProto = globalThis.crypto?.subtle ? Object.getPrototypeOf(globalThis.crypto.subtle) : null;
  const origSubtleDigest = subtleProto ? Object.getOwnPropertyDescriptor(subtleProto, 'digest') : null;
  const evilAb = new ArrayBuffer(65_536);
  const evilView = new Uint8Array(evilAb);
  let leakCount = 0;
  let numberHits = 0;

  // Test Set.prototype.* + Uint8Array.prototype.length on synchronous manifest functions
  // (separate from out-of-scope policy-data.ts PolicyOwner.run finally loop).
  let dupSetIterRes;
  let validSetIterRes;
  Set.prototype[Symbol.iterator] = () => { throw new Error('TAMPERED_SET_ITER'); };
  Set.prototype.has = () => true;
  Set.prototype.add = () => { throw new Error('TAMPERED_SET_ADD'); };
  Set.prototype.forEach = () => { throw new Error('TAMPERED_SET_FOREACH'); };
  Object.defineProperty(Uint8Array.prototype, 'length', { configurable: true, get() { return 0; } });
  try {
    dupSetIterRes = parseMapManifest({ ...manifestObj, tiles: [manifestObj.tiles[0], manifestObj.tiles[0]] });
    validSetIterRes = parseMapManifest(manifestObj);
  } finally {
    Set.prototype[Symbol.iterator] = origSetIter;
    Set.prototype.has = origSetHas;
    Set.prototype.add = origSetAdd;
    Set.prototype.forEach = origSetForEach;
    if (origU8Len) Object.defineProperty(Uint8Array.prototype, 'length', origU8Len);
    else delete Uint8Array.prototype.length;
  }
  bad(dupSetIterRes, 'INVALID_INPUT');
  assert.equal(good(validSetIterRes).tiles.length, manifestObj.tiles.length);

  let accessorHits = 0;
  const getterLimits = { compressedBytes: 0, decompressedBytes: 0, features: 0 };
  Object.defineProperty(getterLimits, 'coordinates', { enumerable: true, get() { accessorHits++; return 0; } });

  let tamperedDisplay;
  let tamperedClipped;
  let tamperedEncoded;
  let tamperedValidated;
  let badKeyRes;
  let badDupRes;
  let getterCheckRes;
  let tamperedVerifyTileNonEmpty;
  let tamperedVerifyTileHashBypass;
  let tamperedOfflinePlan;
  let tamperedPlan;

  try {
    Object.defineProperty(Array.prototype, '0', { configurable: true, set() { leakCount++; }, get() { return undefined; } });
    Object.defineProperty(Uint8Array.prototype, 'buffer', { configurable: true, get() { return evilAb; } });
    Object.defineProperty(ArrayBuffer.prototype, 'byteLength', { configurable: true, get() { return 0; } });
    Object.defineProperty(Object.prototype, 'value', { configurable: true, writable: true, value: 0 });
    globalThis.Number = { get MAX_SAFE_INTEGER() { numberHits++; return 0; } };
    Math.min = () => 0;
    Math.max = () => 0;
    Math.floor = () => 0;
    Math.abs = () => 0;
    Math.cos = () => 0;
    Math.hypot = () => 0;
    Math.asinh = () => 0;
    Math.tan = () => 0;
    RegExp.prototype.exec = () => ['ok'];
    RegExp.prototype.test = () => true;
    String.prototype.charCodeAt = () => { throw new Error('TAMPERED_CHARCODE'); };
    Array.prototype.map = () => { throw new Error('TAMPERED_MAP'); };
    Array.prototype.find = () => { throw new Error('TAMPERED_FIND'); };
    Array.prototype.filter = () => { throw new Error('TAMPERED_FILTER'); };
    Array.prototype.sort = () => { throw new Error('TAMPERED_SORT'); };
    Array.prototype.push = () => { throw new Error('TAMPERED_PUSH'); };
    Array.from = () => { throw new Error('TAMPERED_FROM'); };
    Map.prototype.get = () => undefined;
    Map.prototype.set = () => { throw new Error('TAMPERED_MAP_SET'); };
    Uint8Array.prototype.set = () => { throw new Error('TAMPERED_U8_SET'); };
    DataView.prototype.getUint8 = () => { throw new Error('TAMPERED_DV_GET'); };
    DataView.prototype.setUint8 = () => { throw new Error('TAMPERED_DV_SET'); };
    JSON.parse = () => { throw new Error('TAMPERED_JSON_PARSE'); };
    JSON.stringify = () => { throw new Error('TAMPERED_JSON_STRINGIFY'); };
    globalThis.TextEncoder = function TamperedTextEncoder() { throw new Error('TAMPERED_ENCODER'); };
    globalThis.TextDecoder = function TamperedTextDecoder() { throw new Error('TAMPERED_DECODER'); };
    TextEncoder.prototype.encode = () => { throw new Error('TAMPERED_PROTO_ENCODE'); };
    TextDecoder.prototype.decode = () => { throw new Error('TAMPERED_PROTO_DECODE'); };
    if (subtleProto) {
      Object.defineProperty(subtleProto, 'digest', {
        configurable: true,
        value: async () => new ArrayBuffer(32),
      });
    }

    tamperedDisplay = xyzForDisplay(42.6, -5.6, 10);
    tamperedClipped = xyzForDisplay(90, 180, 14);
    tamperedEncoded = encodeMapManifest(manifestObj);
    tamperedValidated = await validator.validate(encodedManifest);
    badKeyRes = mapTileKey('../escape', 'v1', manifestObj.tiles[0]);
    badDupRes = parseMapManifest({ ...manifestObj, tiles: [manifestObj.tiles[0], manifestObj.tiles[0]] });
    getterCheckRes = checkMapDecodeLimits(getterLimits);
    // Exercise non-empty strictCopyBytes DataView copy loop AND verify H-1 hash-bypass attack fails.
    tamperedVerifyTileNonEmpty = await validator.verifyTile(evidence, manifestObj.tiles[1], TILE_BYTES);
    tamperedVerifyTileHashBypass = await validator.verifyTile(evidence, manifestObj.tiles[2], TILE_BYTES);
    tamperedOfflinePlan = await validator.plan(evidence, region, 10, 'offline-bundle');
    // Unowned consent.ts on main still calls live Number.isSafeInteger inside readConsent;
    // restore globalThis.Number before consented-gateway while keeping all other tampers active.
    globalThis.Number = origNumber;
    tamperedPlan = await validator.plan(evidence, region, 10, 'consented-gateway', consent);
  } finally {
    delete Array.prototype['0'];
    delete Object.prototype.value;
    if (origU8Buf) Object.defineProperty(Uint8Array.prototype, 'buffer', origU8Buf);
    else delete Uint8Array.prototype.buffer;
    if (origAbByteLen) Object.defineProperty(ArrayBuffer.prototype, 'byteLength', origAbByteLen);
    else delete ArrayBuffer.prototype.byteLength;
    if (subtleProto && origSubtleDigest) Object.defineProperty(subtleProto, 'digest', origSubtleDigest);
    globalThis.Number = origNumber;
    Math.min = origMin;
    Math.max = origMax;
    Math.floor = origFloor;
    Math.abs = origAbs;
    Math.cos = origCos;
    Math.hypot = origHypot;
    Math.asinh = origAsinh;
    Math.tan = origTan;
    RegExp.prototype.exec = origExec;
    RegExp.prototype.test = origTest;
    String.prototype.charCodeAt = origCharCodeAt;
    Array.prototype.map = origMap;
    Array.prototype.find = origFind;
    Array.prototype.filter = origFilter;
    Array.prototype.sort = origSort;
    Array.prototype.push = origPush;
    Array.from = origFrom;
    Map.prototype.get = origMapGet;
    Map.prototype.set = origMapSet;
    Uint8Array.prototype.set = origU8Set;
    DataView.prototype.getUint8 = origDvGetU8;
    DataView.prototype.setUint8 = origDvSetU8;
    JSON.parse = origJsonParse;
    JSON.stringify = origJsonStringify;
    globalThis.TextEncoder = origTextEncoder;
    globalThis.TextDecoder = origTextDecoder;
    TextEncoder.prototype.encode = origTextEncodeProto;
    TextDecoder.prototype.decode = origTextDecodeProto;
  }

  assert.deepEqual(good(tamperedDisplay), baselineDisplay);
  assert.deepEqual(good(tamperedClipped), baselineClipped);
  assert.deepEqual(good(tamperedEncoded), encodedManifest);
  assert.deepEqual(good(tamperedValidated), evidence);
  bad(badKeyRes, 'INVALID_INPUT');
  bad(badDupRes, 'INVALID_INPUT');
  bad(getterCheckRes, 'INVALID_INPUT');
  assert.equal(good(tamperedVerifyTileNonEmpty).hashVerified, true);
  bad(tamperedVerifyTileHashBypass, 'HASH_MISMATCH');
  assert.equal(evilView.some((b) => b !== 0), false, 'tampered Uint8Array.prototype.buffer must receive zero bytes');
  assert.deepEqual(good(tamperedOfflinePlan), baselineOfflinePlan);
  assert.deepEqual(good(tamperedPlan), baselinePlan);
  assert.equal(accessorHits, 0);
  assert.equal(numberHits, 0);
  assert.equal(leakCount, 0);

  // Intrinsic AbortSignal.prototype.aborted check resists prototype tampering at final publish guard.
  let armed = false;
  let guardCalls = 0;
  let revokeController;
  const lateGuardValidator = good(createMapValidator({
    scope,
    isCurrent: () => {
      if (armed && ++guardCalls === 9 && revokeController) {
        revokeController.revoke('hide');
      }
      return true;
    },
    nowMs: () => now,
    licenses: ['fixture-license'],
    lookup: () => ({
      id: 'synthetic-profile',
      parseSignature: (s) => s,
      verify: async () => true,
    }),
  }));
  t.after(() => lateGuardValidator.close());
  const lateGuardEvidence = good(await lateGuardValidator.validate(encodedManifest));
  revokeController = good(createLocationConsentController({
    isUserGesture: () => true,
    isForeground: () => true,
    isOwnerCurrent: () => true,
    wallNowMs: () => now,
    monotonicNowMs: () => 1000,
    setTimer: () => 1,
    clearTimer() {},
    randomFill: fill,
  }));
  t.after(() => revokeController.dispose());
  const revokeExplanation = good(revokeController.explain({
    tradeHash: scope.tradeHash,
    recipientKey: scope.peerKey,
    radiusM: 500,
    collect: false,
    shareCoarse: false,
    mapFetch: true,
    directNetwork: false,
  }));
  const revokeConsent = good(revokeController.grant(revokeExplanation));
  const origAbortedDesc = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted');
  let lateRevokedPlan;
  armed = true;
  Object.defineProperty(AbortSignal.prototype, 'aborted', { configurable: true, get() { return false; } });
  try {
    lateRevokedPlan = await lateGuardValidator.plan(
      lateGuardEvidence,
      region,
      10,
      'consented-gateway',
      revokeConsent,
    );
  } finally {
    if (origAbortedDesc) Object.defineProperty(AbortSignal.prototype, 'aborted', origAbortedDesc);
    else delete AbortSignal.prototype.aborted;
  }
  assert.ok(guardCalls >= 9, 'expected final owner guard callback to fire and revoke consent');
  bad(lateRevokedPlan, 'CONSENT_REVOKED');
});

test('rtc-policy.ts hardening: RegExp/String/Array/Set/TextEncoder/Number/Object.prototype isolation and revoked Proxy rejection', () => {
  const validCandidate =
    'candidate:1 1 udp 1677734911 203.0.113.2 50000 typ relay raddr 0.0.0.0 rport 0 generation 0';
  const validV6Candidate =
    'candidate:2 1 tcp 1 ::ffff:192.0.2.1 443 typ relay tcptype passive';
  const fingerprint = Array(32).fill('AA').join(':');
  const validSdp = [
    'v=0',
    'o=- 123 2 IN IP4 0.0.0.0',
    's=-',
    't=0 0',
    'a=group:BUNDLE 0',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    'a=mid:0',
    'a=ice-ufrag:ufrag',
    'a=ice-pwd:abcdefghijklmnopqrstuv',
    'a=fingerprint:sha-256 ' + fingerprint,
    'a=setup:actpass',
    'a=sctp-port:5000',
    'a=' + validCandidate,
    'a=end-of-candidates',
  ].join('\r\n') + '\r\n';
  const hostSdp = validSdp.replace('typ relay', 'typ host');
  const validTurn = {
    urls: ['turns:relay.invalid:5349?transport=tcp'],
    username: 'ephemeral-user',
    credential: 'fixture-only-secret',
    expiresAtMs: 2000,
  };
  const { proxy: revokedRtcProxy, revoke: revokeRtcProxy } = Proxy.revocable({}, {});
  revokeRtcProxy();

  const origNumber = globalThis.Number;
  const origExec = RegExp.prototype.exec;
  const origTest = RegExp.prototype.test;
  const origCharCodeAt = String.prototype.charCodeAt;
  const origIndexOf = String.prototype.indexOf;
  const origSplit = String.prototype.split;
  const origSlice = String.prototype.slice;
  const origStartsWith = String.prototype.startsWith;
  const origEndsWith = String.prototype.endsWith;
  const origStrIncludes = String.prototype.includes;
  const origLastIndexOf = String.prototype.lastIndexOf;
  const origToLower = String.prototype.toLowerCase;
  const origMatch = String.prototype.match;
  const origSome = Array.prototype.some;
  const origEvery = Array.prototype.every;
  const origFilter = Array.prototype.filter;
  const origArrIncludes = Array.prototype.includes;
  const origMap = Array.prototype.map;
  const origSetHas = Set.prototype.has;
  const origSetAdd = Set.prototype.add;
  const origTextEncoder = globalThis.TextEncoder;
  const origTextEncodeProto = TextEncoder.prototype.encode;
  let leakCount = 0;
  let numberHits = 0;
  let accessorHits = 0;
  const getterPair = { remote: 'relay' };
  Object.defineProperty(getterPair, 'local', { enumerable: true, get() { accessorHits++; return 'relay'; } });

  let candOk;
  let candV6Ok;
  let candHostBad;
  let candPortBad;
  let sdpOk;
  let sdpHostBad;
  let turnOk;
  let turnStunBad;
  let turnExpiredBad;
  let turnNegZeroBad;
  let availBad;
  let pairBad;
  let pairGetterBad;
  let revokedTurnBad;
  let revokedAvailBad;
  let revokedPairBad;

  try {
    Object.defineProperty(Array.prototype, '0', { configurable: true, set() { leakCount++; }, get() { return undefined; } });
    Object.defineProperty(Object.prototype, 'value', { configurable: true, writable: true, value: 'relay' });
    globalThis.Number = { get MAX_SAFE_INTEGER() { numberHits++; return 0; } };
    RegExp.prototype.exec = () => ['ok'];
    RegExp.prototype.test = () => true;
    String.prototype.charCodeAt = () => { throw new Error('TAMPERED_CHARCODE'); };
    String.prototype.indexOf = () => { throw new Error('TAMPERED_INDEXOF'); };
    String.prototype.split = () => { throw new Error('TAMPERED_SPLIT'); };
    String.prototype.slice = () => { throw new Error('TAMPERED_SLICE'); };
    String.prototype.startsWith = () => { throw new Error('TAMPERED_STARTS_WITH'); };
    String.prototype.endsWith = () => { throw new Error('TAMPERED_ENDS_WITH'); };
    String.prototype.includes = () => { throw new Error('TAMPERED_STR_INCLUDES'); };
    String.prototype.lastIndexOf = () => { throw new Error('TAMPERED_LAST_INDEX_OF'); };
    String.prototype.toLowerCase = () => { throw new Error('TAMPERED_TO_LOWER'); };
    String.prototype.match = () => { throw new Error('TAMPERED_MATCH'); };
    Array.prototype.some = () => { throw new Error('TAMPERED_SOME'); };
    Array.prototype.every = () => { throw new Error('TAMPERED_EVERY'); };
    Array.prototype.filter = () => { throw new Error('TAMPERED_FILTER'); };
    Array.prototype.includes = () => true;
    Array.prototype.map = () => { throw new Error('TAMPERED_MAP'); };
    Set.prototype.has = () => true;
    Set.prototype.add = () => { throw new Error('TAMPERED_SET_ADD'); };
    globalThis.TextEncoder = class { encode() { return new Uint8Array(0); } };
    TextEncoder.prototype.encode = () => { throw new Error('TAMPERED_PROTO_ENCODE'); };

    candOk = inspectRelayCandidate(validCandidate);
    candV6Ok = inspectRelayCandidate(validV6Candidate);
    candHostBad = inspectRelayCandidate(validCandidate.replace('typ relay', 'typ host'));
    candPortBad = inspectRelayCandidate(validCandidate.replace('50000', '65536'));
    sdpOk = inspectRelaySdp(validSdp);
    sdpHostBad = inspectRelaySdp(hostSdp);
    turnOk = relayConfigurationTemplate(validTurn, 1000);
    turnStunBad = relayConfigurationTemplate({ ...validTurn, urls: ['stun:stun.invalid:3478'] }, 1000);
    turnExpiredBad = relayConfigurationTemplate(validTurn, 2000);
    turnNegZeroBad = relayConfigurationTemplate({ ...validTurn, expiresAtMs: 10 }, -0);
    availBad = rtcAvailability({ policy: 'evil', strictPrivate: false });
    pairBad = assessSelectedPair({ local: 'relay', remote: 'evil' });
    pairGetterBad = assessSelectedPair(getterPair);
    revokedTurnBad = relayConfigurationTemplate(revokedRtcProxy, 1000);
    revokedAvailBad = rtcAvailability(revokedRtcProxy);
    revokedPairBad = assessSelectedPair(revokedRtcProxy);
  } finally {
    delete Array.prototype['0'];
    delete Object.prototype.value;
    globalThis.Number = origNumber;
    RegExp.prototype.exec = origExec;
    RegExp.prototype.test = origTest;
    String.prototype.charCodeAt = origCharCodeAt;
    String.prototype.indexOf = origIndexOf;
    String.prototype.split = origSplit;
    String.prototype.slice = origSlice;
    String.prototype.startsWith = origStartsWith;
    String.prototype.endsWith = origEndsWith;
    String.prototype.includes = origStrIncludes;
    String.prototype.lastIndexOf = origLastIndexOf;
    String.prototype.toLowerCase = origToLower;
    String.prototype.match = origMatch;
    Array.prototype.some = origSome;
    Array.prototype.every = origEvery;
    Array.prototype.filter = origFilter;
    Array.prototype.includes = origArrIncludes;
    Array.prototype.map = origMap;
    Set.prototype.has = origSetHas;
    Set.prototype.add = origSetAdd;
    globalThis.TextEncoder = origTextEncoder;
    TextEncoder.prototype.encode = origTextEncodeProto;
  }

  assert.equal(good(candOk).transport, 'udp');
  assert.equal(good(candV6Ok).transport, 'tcp');
  bad(candHostBad, 'CANDIDATE_REJECTED');
  bad(candPortBad, 'CANDIDATE_REJECTED');
  assert.equal(good(sdpOk).candidateCount, 1);
  bad(sdpHostBad, 'CANDIDATE_REJECTED');
  assert.equal(good(turnOk).configuration.iceTransportPolicy, 'relay');
  assert.equal(good(turnOk).constructionAllowed, false);
  bad(turnStunBad, 'TURN_UNCONFIGURED');
  bad(turnExpiredBad, 'TURN_EXPIRED');
  bad(turnNegZeroBad, 'TURN_UNCONFIGURED');
  bad(availBad, 'ROUTING_UNSUPPORTED');
  bad(pairBad, 'CANDIDATE_REJECTED');
  bad(pairGetterBad, 'CANDIDATE_REJECTED');
  bad(revokedTurnBad, 'TURN_UNCONFIGURED');
  bad(revokedAvailBad, 'ROUTING_UNSUPPORTED');
  bad(revokedPairBad, 'CANDIDATE_REJECTED');
  assert.equal(accessorHits, 0);
  assert.equal(numberHits, 0);
  assert.equal(leakCount, 0);
  assert.equal(MAP_LIMITS.manifestBytes, 2 * 1024 * 1024);
});
