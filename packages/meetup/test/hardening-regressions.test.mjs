import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assessClaim,
  createDisclosureBudget,
  createGeofence,
  createLocationConsentController,
  createMapValidator,
  createMeetupReplayProjection,
  createSignalDiagnosticModel,
  createVenueDirectory,
  encodeGeohash,
  encodeMapManifest,
  encodeVenueRecord,
  inspectRelayCandidate,
  parseFencePlan,
  parseMapManifest,
  parseMeetupClaimEvent,
  parseVenueRecord,
  regionFor,
  relayConfigurationTemplate,
  validateDiscoveryRegion,
  xyzForDisplay,
  checkMapDecodeLimits,
} from '../index.ts';
import { blurMarker } from '../src/blur.ts';
import {
  createPolicyOwner,
  policyCanonical,
  policyCopy,
  policyJson,
} from '../src/policy-data.ts';
import { createPolicyVault } from '../src/policy-vault.ts';
import { checkSignal, listenSignal } from '../src/shared.ts';
import { EncryptedVaultService } from '../../storage/index.ts';
import { encodeBase64url } from '../../schemas/index.ts';
import { webcrypto } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { H, scope, good, bad, vaultFixture } from './support/policy-fixtures.mjs';

const DAY = 86_400_000;
const E = '12'.repeat(16);
const key = H('5');
const sig = '0'.repeat(128);
const emptySha = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const venueRecord = (now, over = {}) => ({
  v: 1,
  venueId: '1'.repeat(32),
  publisherKey: key,
  revision: 1,
  latE6: 0,
  lonE6: 0,
  name: 'Public fixture venue',
  address: 'Synthetic public plaza',
  notes: 'Publisher recommendation only',
  facilities: [{ kind: 'lighting', status: 'unknown', lastCheckedAtMs: now }],
  issuedAtMs: now,
  expiresAtMs: now + 30 * DAY,
  license: 'fixture-license',
  attribution: 'Fixture attribution',
  signature: sig,
  ...over,
});

const claim = (over = {}) => ({
  v: 1,
  lat: 0,
  lon: 0,
  accuracyM: 10,
  sampledAtMs: 100_000,
  receivedMonotonicMs: 1000,
  provenance: 'browser-reported',
  consentGeneration: 0,
  ...over,
});

const marker = (over = {}) => ({
  v: 1,
  latE6: 0,
  lonE6: 0,
  radiusM: 500,
  uncertaintyM: 510,
  epoch: E,
  expiresAtMs: 900_000,
  ...over,
});

test('VenueDirectory accepts negative coordinates and reloads >256 persisted records cleanly', async (t) => {
  const s = await vaultFixture(t);
  const options = {
    scope,
    isCurrent: () => s.state.current,
    persistence: s.persistence,
    policyVersion: 'synthetic-unqualified-v1',
    publisherKeys: [key],
    blockedKeys: [],
    licenses: ['fixture-license'],
    nowMs: () => s.state.now,
    lastRefreshAtMs: () => s.state.checked,
    moderate: () => true,
    verify: async () => true,
  };
  const dir = good(createVenueDirectory(options));
  t.after(() => dir.close());

  const southWest = venueRecord(s.state.now, {
    venueId: 'a'.repeat(32),
    latE6: -33_868_800,
    lonE6: -74_006_000,
  });
  const corner = venueRecord(s.state.now, {
    venueId: 'b'.repeat(32),
    latE6: -85_000_000,
    lonE6: -180_000_000,
  });
  const first = good(await dir.apply([good(encodeVenueRecord(southWest)), good(encodeVenueRecord(corner))], []));
  assert.equal(first.invalidEntries, 0);
  assert.equal(first.decisions.length, 2);
  assert.ok(first.decisions.every((d) => d.state === 'recommended'));

  const batch = Array.from({ length: 300 }, (_, i) =>
    good(encodeVenueRecord(venueRecord(s.state.now, {
      venueId: (i + 1).toString(16).padStart(32, '0'),
      revision: 2,
      latE6: -10_000_000 + i,
      lonE6: -20_000_000 + i,
    }))),
  );
  const persisted = good(await dir.apply(batch, []));
  assert.equal(persisted.invalidEntries, 0);
  assert.equal(persisted.decisions.length, 300);
  dir.close();

  const reopened = good(createVenueDirectory(options));
  t.after(() => reopened.close());
  const older = good(encodeVenueRecord(venueRecord(s.state.now, {
    venueId: (1).toString(16).padStart(32, '0'),
    revision: 1,
    latE6: -10_000_000,
    lonE6: -20_000_000,
  })));
  const reloaded = good(await reopened.apply([older], []));
  assert.equal(reloaded.invalidEntries, 0);
  assert.equal(reloaded.decisions[0].state, 'pending');
  assert.equal(reloaded.decisions[0].reason, 'older-revision');
});

test('MapValidator validates encoded manifests with >256 tiles', async (t) => {
  const s = await vaultFixture(t);
  const validator = good(createMapValidator({
    scope,
    isCurrent: () => s.state.current,
    nowMs: () => s.state.now,
    licenses: ['fixture-license'],
    lookup: () => ({
      id: 'synthetic-content-profile',
      parseSignature: (sigVal) => sigVal,
      verify: async () => true,
    }),
  }));
  t.after(() => validator.close());

  const tiles = Array.from({ length: 300 }, (_, i) => ({
    z: 10,
    x: i % 1024,
    y: Math.floor(i / 1024),
    sha256: emptySha,
    byteLength: 0,
  }));
  const manifestObj = {
    v: 1,
    datasetId: 'fixture-dataset',
    version: 'v1',
    grid: 'xyz-v1',
    format: 'mvt-2.1',
    tiles,
    license: 'fixture-license',
    attribution: 'Offline fixture attribution',
    issuedAtMs: s.state.now,
    expiresAtMs: s.state.now + 900_000,
    signature: 'synthetic-profile-only',
  };
  const encoded = good(encodeMapManifest(manifestObj));
  const evidence = good(await validator.validate(encoded));
  assert.equal(evidence.tileCount, 300);
  assert.equal(evidence.networkExecutionAllowed, false);
});

test('negative zero (-0) is rejected across parsers, clocks, canonicalizer, and normalized in blur math', async (t) => {
  bad(encodeGeohash(-0, 0, 5), 'INVALID_INPUT');
  bad(encodeGeohash(0, -0, 5), 'INVALID_INPUT');
  bad(assessClaim(claim({ lat: -0 }), 100_000, 1000, 0));
  bad(assessClaim(claim({ lon: -0 }), 100_000, 1000, 0));
  bad(assessClaim(claim({ sampledAtMs: -0 }), 100_000, 1000, 0));
  bad(assessClaim(claim({ receivedMonotonicMs: -0 }), 100_000, 1000, 0));
  bad(assessClaim(claim({ consentGeneration: -0 }), 100_000, 1000, 0));
  bad(assessClaim(claim(), -0, 1000, 0));
  bad(assessClaim(claim(), 100_000, -0, 0));
  bad(assessClaim(claim(), 100_000, 1000, -0));

  bad(regionFor(marker({ latE6: -0 }), 0));
  bad(regionFor(marker({ lonE6: -0 }), 0));
  bad(regionFor(marker(), -0));
  const goodRegion = good(regionFor(marker(), 0));
  bad(validateDiscoveryRegion({ ...goodRegion, widthM: -0 }, 0));
  bad(validateDiscoveryRegion(goodRegion, -0));

  bad(parseFencePlan({ v: 1, planHash: H('4'), centerLatE6: -0, centerLonE6: 0, enterM: 50, exitM: 100, dwellMs: 30000 }));
  bad(parseFencePlan({ v: 1, planHash: H('4'), centerLatE6: 0, centerLonE6: -0, enterM: 50, exitM: 100, dwellMs: 30000 }));
  bad(parseVenueRecord(venueRecord(1000, { latE6: -0 })));
  bad(parseVenueRecord(venueRecord(1000, { lonE6: -0 })));
  bad(parseVenueRecord(venueRecord(1000, { revision: -0 })));
  bad(parseMapManifest({
    v: 1, datasetId: 'ds', version: 'v1', grid: 'xyz-v1', format: 'mvt-2.1',
    tiles: [{ z: -0, x: 0, y: 0, sha256: emptySha, byteLength: 0 }],
    license: 'lic', attribution: 'attr', issuedAtMs: 1, expiresAtMs: 2, signature: 'sig',
  }));
  bad(xyzForDisplay(-0, 0, 0));
  bad(xyzForDisplay(0, -0, 0));
  bad(xyzForDisplay(0, 0, -0));
  bad(checkMapDecodeLimits({ compressedBytes: -0, decompressedBytes: 0, features: 0, coordinates: 0 }));
  bad(parseMeetupClaimEvent({
    v: 1, domain: 'p2p-offramp/meetup/v1', tradeHash: scope.tradeHash, termsHash: scope.termsHash,
    meetupPlanHash: H('5'), sessionId: '6'.repeat(32), sender: scope.peerKey, seq: -0,
    kind: 'arrival-claimed', issuedAtMs: 100, expiresAtMs: 200, eventId: '7'.repeat(32),
  }));
  bad(createSignalDiagnosticModel({
    scope, consentGeneration: -0, sessionId: 's', isCurrent: () => true,
    clock: { wallMs: () => 100, monotonicMs: () => 0 },
  }));
  bad(relayConfigurationTemplate({
    urls: ['turns:relay.invalid:5349?transport=tcp'], username: 'u', credential: 'c', expiresAtMs: 1000,
  }, -0));

  assert.throws(() => policyCanonical(-0));
  assert.throws(() => policyCanonical({ a: -0 }));
  assert.throws(() => policyJson(new TextEncoder().encode('{"latE6":-0}'), 1024));

  const nearZero = blurMarker(claim({ lat: -1e-9, lon: -1e-9 }), 500, E, 0, 900_000, (b) => b.fill(0));
  assert.equal(Object.is(nearZero.latE6, 0), true);
  assert.equal(Object.is(nearZero.lonE6, 0), true);
  assert.throws(() => blurMarker(claim(), 500, E, -900_000, 900_000, (b) => b.fill(0)));
});

test('hostile TypedArrays, Proxies, constructor getters, and shadowed AbortSignals fail closed', async (t) => {
  for (const typed of [
    new Float64Array([1, 2]),
    new Uint8ClampedArray([1, 2]),
    new Uint32Array([1]),
    new BigUint64Array([1n]),
  ]) {
    assert.throws(() => policyCopy(typed, 64));
  }

  let getters = 0;
  const withGetter = Object.defineProperty({}, 'a', { enumerable: true, get() { getters++; return 1; } });
  assert.throws(() => policyCanonical(withGetter));
  assert.throws(() => policyCanonical(Object.create({ a: 1 })));
  const withProtoProp = Object.defineProperty({}, '__proto__', { enumerable: true, value: 1 });
  assert.throws(() => policyCanonical(withProtoProp));
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => policyCanonical(cyclic));
  assert.equal(getters, 0);

  const arrayProxy = new Proxy([], { getPrototypeOf: () => Object.prototype });
  const throwingProxy = new Proxy({}, {
    getPrototypeOf() { throw new Error('PRIVATE_PROXY'); },
    ownKeys() { throw new Error('PRIVATE_PROXY'); },
  });
  for (const hostile of [arrayProxy, throwingProxy]) {
    bad(assessClaim(hostile, 100_000, 1000, 0));
    bad(regionFor(hostile, 0));
    bad(parseVenueRecord(hostile));
    bad(parseMapManifest(hostile));
    bad(parseFencePlan(hostile));
    bad(createLocationConsentController(hostile));
    bad(createGeofence(hostile));
    bad(createMapValidator(hostile));
    bad(createVenueDirectory(hostile));
    bad(createSignalDiagnosticModel(hostile));
  }

  let optionGetters = 0;
  const mkGetterObj = (base, keyName) => {
    const obj = { ...base };
    Object.defineProperty(obj, keyName, { enumerable: true, get() { optionGetters++; return base[keyName]; } });
    return obj;
  };
  const s = await vaultFixture(t);
  bad(createGeofence(mkGetterObj({
    plan: { v: 1, planHash: H('4'), centerLatE6: 0, centerLonE6: 0, enterM: 50, exitM: 100, dwellMs: 30000 },
    scope, consent: {}, isCurrent: () => true, wallNowMs: () => 0, monotonicNowMs: () => 0, isUserGesture: () => true, geodesic: null,
  }, 'plan')));
  bad(createMeetupReplayProjection(mkGetterObj({
    scope, planHash: H('5'), sessionId: '6'.repeat(32), isCurrent: () => true, nowMs: () => 0, persistence: s.persistence,
  }, 'planHash')));
  bad(createMapValidator(mkGetterObj({
    scope, isCurrent: () => true, nowMs: () => 0, licenses: ['fixture'], lookup: () => null,
  }, 'licenses')));
  bad(createVenueDirectory(mkGetterObj({
    scope, isCurrent: () => true, persistence: s.persistence, policyVersion: 'v1', publisherKeys: [], blockedKeys: [],
    licenses: [], nowMs: () => 0, lastRefreshAtMs: () => null, moderate: () => true, verify: async () => true,
  }, 'policyVersion')));
  bad(createSignalDiagnosticModel(mkGetterObj({
    scope, consentGeneration: 0, sessionId: 's', isCurrent: () => true, clock: { wallMs: () => 0, monotonicMs: () => 0 },
  }, 'clock')));
  bad(createSignalDiagnosticModel({
    scope, consentGeneration: 0, sessionId: 's', isCurrent: () => true,
    clock: mkGetterObj({ wallMs: () => 0, monotonicMs: () => 0 }, 'wallMs'),
  }));
  const owner = createPolicyOwner(scope, () => true);
  t.after(() => owner.close());
  assert.throws(() => createPolicyVault(owner, mkGetterObj(s.persistence, 'recordId')));
  assert.equal(optionGetters, 0);

  // Shadowed AbortSignal properties must not execute caller-supplied hooks on DisclosureBudget.
  const vault = new EncryptedVaultService(s.store, webcrypto, { lifecycle: false });
  t.after(() => vault.dispose());
  const session = good(await vault.create('Synthetic passphrase'));
  const budget = good(createDisclosureBudget({
    vault,
    session,
    coordinator: {
      isLedgerProfile: (id) => id === session.profileId,
      mayProvisionFresh: (id) => id === session.profileId,
      async withExclusive(_name, _sig, work) { return work({ isCurrent: () => true }); },
    },
    isOwnerCurrent: () => true,
    isUserGesture: () => true,
    wallNowMs: () => 1_700_000_000_000,
    monotonicNowMs: () => 1000,
  }));
  t.after(() => budget.close());
  good(await budget.provisionFreshLedger());

  const ac = new AbortController();
  let signalHookHits = 0;
  Object.defineProperty(ac.signal, 'aborted', { get() { signalHookHits++; return false; } });
  Object.defineProperty(ac.signal, 'addEventListener', { value() { signalHookHits++; } });
  Object.defineProperty(ac.signal, 'removeEventListener', { value() { signalHookHits++; } });
  ac.abort();
  bad(await budget.inspect(ac.signal), 'INVALID_INPUT');
  assert.equal(signalHookHits, 0);

  // Genuine aborted AbortSignal still fails with CANCELLED.
  const genuineAborted = new AbortController();
  genuineAborted.abort();
  bad(await budget.inspect(genuineAborted.signal), 'CANCELLED');

  // Proxy(AbortSignal), prototype-chain Proxy, Object.create(sig), own reason/constructor, and Symbol(kEvents) trap must fail closed with INVALID_INPUT and zero trap/reentry hits.
  let proxyTraps = 0;
  const liveAc = new AbortController();
  const proxiedSignal = new Proxy(liveAc.signal, {
    get(target, prop, receiver) { proxyTraps++; return Reflect.get(target, prop, receiver); },
    getPrototypeOf(target) { proxyTraps++; return Reflect.getPrototypeOf(target); },
    getOwnPropertyDescriptor(target, prop) { proxyTraps++; return Reflect.getOwnPropertyDescriptor(target, prop); },
  });
  bad(await budget.inspect(proxiedSignal), 'INVALID_INPUT');
  assert.throws(() => checkSignal(proxiedSignal));
  assert.throws(() => listenSignal(proxiedSignal, () => {}));
  assert.equal(proxyTraps, 0);

  const protoProxySignal = new AbortController().signal;
  Object.setPrototypeOf(protoProxySignal, new Proxy(AbortSignal.prototype, {
    get(target, prop, receiver) { proxyTraps++; return Reflect.get(target, prop, receiver); },
    getPrototypeOf(target) { proxyTraps++; return Reflect.getPrototypeOf(target); },
  }));
  bad(await budget.inspect(protoProxySignal), 'INVALID_INPUT');
  assert.equal(proxyTraps, 0);

  const derivedSignal = Object.create(new AbortController().signal);
  bad(await budget.inspect(derivedSignal), 'INVALID_INPUT');
  assert.throws(() => checkSignal(derivedSignal));
  assert.throws(() => listenSignal(derivedSignal, () => {}));

  for (const prop of ['reason', 'constructor']) {
    const ownedPropAc = new AbortController();
    Object.defineProperty(ownedPropAc.signal, prop, { get() { signalHookHits++; return undefined; } });
    bad(await budget.inspect(ownedPropAc.signal), 'INVALID_INPUT');
    assert.equal(signalHookHits, 0);
  }

  const trappedAc = new AbortController();
  const kEventsSym = Object.getOwnPropertySymbols(trappedAc.signal).find((sym) => sym.description === 'kEvents');
  assert.ok(kEventsSym, 'expected internal kEvents symbol on AbortSignal');
  const realEventsMap = trappedAc.signal[kEventsSym];
  let kEventsTrapHits = 0;
  let reentrantResult;
  Object.defineProperty(trappedAc.signal, kEventsSym, {
    configurable: true,
    get() {
      kEventsTrapHits++;
      reentrantResult = budget.inspect();
      return realEventsMap;
    },
  });
  bad(await budget.inspect(trappedAc.signal), 'INVALID_INPUT');
  assert.equal(kEventsTrapHits, 0);
  assert.equal(reentrantResult, undefined);
  good(await budget.inspect());

  // listenSignal must not attach a dangling listener when signal is already aborted, and must clean up if checking/handling fails after attach.
  const preAborted = new AbortController();
  preAborted.abort();
  let abortedHits = 0;
  const unlistenAborted = listenSignal(preAborted.signal, () => { abortedHits++; });
  assert.equal(abortedHits, 1);
  assert.equal(getEventListeners(preAborted.signal, 'abort').length, 0);
  unlistenAborted();

  const failingAborted = new AbortController();
  failingAborted.abort();
  assert.throws(() => listenSignal(failingAborted.signal, () => { throw new Error('listener failure'); }));
  assert.equal(getEventListeners(failingAborted.signal, 'abort').length, 0);
});

test('RTC IPv6 validation rejects leading/trailing single colons around :: while keeping valid embedded IPv4', () => {
  for (const invalidIp of ['2001:db8::1:', ':2001:db8::1', ':192.0.2.1', '2001:db8:1.2.3.4::1']) {
    bad(inspectRelayCandidate(`candidate:2 1 udp 1677734911 ${invalidIp} 50001 typ relay raddr :: rport 0`), 'CANDIDATE_REJECTED');
  }
  const ok = good(inspectRelayCandidate('candidate:3 1 tcp 1 ::ffff:192.0.2.1 443 typ relay tcptype passive'));
  assert.equal(ok.type, 'relay');
});

test('Geofence terminates generation on invalid or throwing clocks during step/tick', (t) => {
  const mkConsent = () => {
    const owner = good(createLocationConsentController({
      isUserGesture: () => true, isForeground: () => true, isOwnerCurrent: () => true,
      wallNowMs: () => 1_000_000, monotonicNowMs: () => 0, setTimer: () => 0, clearTimer: () => {},
    }));
    t.after(() => owner.dispose());
    const consent = good(owner.grant(good(owner.explain({
      tradeHash: H('1'), recipientKey: H('2'), radiusM: 500, collect: true, shareCoarse: false, mapFetch: false, directNetwork: false,
    }))));
    good(owner.permissionResult(consent, 'granted'));
    return consent;
  };

  let badOnce = false;
  const c1 = mkConsent();
  const model = good(createGeofence({
    plan: { v: 1, planHash: H('4'), centerLatE6: 0, centerLonE6: 0, enterM: 50, exitM: 100, dwellMs: 30000 },
    scope, consent: c1, isCurrent: () => true,
    wallNowMs: () => { if (badOnce) { badOnce = false; return NaN; } return 1_000_000; },
    monotonicNowMs: () => 0, isUserGesture: () => true,
    geodesic: { id: 'local', distanceM: () => 0 },
  }));
  t.after(() => model.end());

  badOnce = true;
  bad(model.tick());
  assert.equal(model.inspect().state, 'ended');

  let throwOnce = false;
  const c2 = mkConsent();
  const model2 = good(createGeofence({
    plan: { v: 1, planHash: H('4'), centerLatE6: 0, centerLonE6: 0, enterM: 50, exitM: 100, dwellMs: 30000 },
    scope, consent: c2, isCurrent: () => true,
    wallNowMs: () => { if (throwOnce) { throwOnce = false; throw new Error('PRIVATE_CLOCK'); } return 1_000_000; },
    monotonicNowMs: () => 0, isUserGesture: () => true,
    geodesic: { id: 'local', distanceM: () => 0 },
  }));
  t.after(() => model2.end());
  throwOnce = true;
  bad(model2.step(H('4'), claim({ consentGeneration: c2.generation })));
  assert.equal(model2.inspect().state, 'ended');
});

test('PolicyVault does not mark read complete when reassembled chunk payload fails JSON parsing', async (t) => {
  const s = await vaultFixture(t);
  const owner = createPolicyOwner(scope, () => true);
  t.after(() => owner.close());
  const vault = createPolicyVault(owner, s.persistence);

  const badJson = new TextEncoder().encode('{"v":1,"v":1}');
  const partHashBuffer = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`p2p-offramp/meetup-local-parts/v1/${s.persistence.recordId}/0`));
  const partId = Array.from(new Uint8Array(partHashBuffer), (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
  const chunkHashBuffer = await crypto.subtle.digest('SHA-256', badJson);
  const chunkHash = Array.from(new Uint8Array(chunkHashBuffer), (b) => b.toString(16).padStart(2, '0')).join('');
  const partPayload = encodeBase64url(new TextEncoder().encode(JSON.stringify({
    data: encodeBase64url(badJson),
    format: 'p2p-offramp/meetup-local-parts/v1',
    index: 0,
    namespace: s.persistence.recordId,
  })));
  const headPayload = encodeBase64url(new TextEncoder().encode(JSON.stringify({
    format: 'p2p-offramp/meetup-local-parts/v1',
    length: badJson.length,
    namespace: s.persistence.recordId,
    parts: [{ byteLength: badJson.length, id: partId, sha256: chunkHash }],
  })));
  good(await s.vault.commit(s.session.sessionId, s.session.revision, [
    { op: 'put', record: { id: partId, kind: 'preference', schemaVersion: 1, payload: partPayload } },
    { op: 'put', record: { id: s.persistence.recordId, kind: 'preference', schemaVersion: 1, payload: headPayload } },
  ]));

  bad(await owner.run(() => vault.read()));
  bad(await owner.run((signal) => vault.write(s.session.revision + 1, { fresh: 1 }, signal)), 'LEDGER_UNAVAILABLE');
});
