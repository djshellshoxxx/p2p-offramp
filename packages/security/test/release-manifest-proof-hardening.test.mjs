import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  createReleaseRegistry, readUntrustedReleaseManifest, verifyRelease,
} from '../src/release-manifest.ts';
import { registerReleaseProof, revalidateRelease } from '../src/release-proof.ts';
import { canonical, encode, fixture, sha } from './lib/release-fixture.mjs';
import { registryFixture } from './lib/release-registry-fixture.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const rejected = (res, expected, label) => {
  assert.equal(res.ok, false, `${label ?? 'expected refusal'}: got ok=true`);
  assert.equal(res.error.code, expected, `${label ?? 'code mismatch'}: ${res.error.code} !== ${expected}`);
  assert.deepEqual(Object.keys(res.error), ['code']);
};

test('release-manifest: bytes, array, and object guards defeat Proxies, detached/OOB RAB, sparse+extra & O(1) DoS', async () => {
  const f = fixture();

  // Non-throwing Proxy around Uint8Array must be rejected with 0 get/ownKeys/getOwnPropertyDescriptor traps.
  let byteTraps = 0;
  const byteProxy = new Proxy(f.bytes, {
    get(t, k, r) { byteTraps++; return Reflect.get(t, k, r); },
    ownKeys(t) { byteTraps++; return Reflect.ownKeys(t); },
    getOwnPropertyDescriptor(t, k) { byteTraps++; return Reflect.getOwnPropertyDescriptor(t, k); },
  });
  rejected(readUntrustedReleaseManifest(byteProxy), 'MANIFEST_UNSUPPORTED', 'read-byte-proxy');
  rejected(await verifyRelease(byteProxy, f.envelope, [f.key], 0, f.options), 'MANIFEST_UNSUPPORTED', 'verify-byte-proxy');
  assert.equal(byteTraps, 0, 'byte-view Proxy must fail with zero traps');

  // Detached ArrayBuffer (non-empty and length 0), OOB ResizableArrayBuffer (non-empty and length 0),
  // SharedArrayBuffer, Int8Array, DataView, and ArrayBuffer[Symbol.hasInstance] spoof.
  const ab = new ArrayBuffer(f.bytes.length);
  new Uint8Array(ab).set(f.bytes);
  const detached = new Uint8Array(ab);
  structuredClone(ab, { transfer: [ab] });
  rejected(readUntrustedReleaseManifest(detached), 'MANIFEST_UNSUPPORTED', 'detached-manifest');

  const ab0 = new ArrayBuffer(0);
  const detached0 = new Uint8Array(ab0);
  structuredClone(ab0, { transfer: [ab0] });
  const emptyAssetFix = fixture(m => m.assets = [{ path: 'empty.txt', bytes: 0, sha256: sha(new Uint8Array(0)) }]);
  rejected(await verifyRelease(
    emptyAssetFix.bytes, emptyAssetFix.envelope, [emptyAssetFix.key], 0,
    { ...emptyAssetFix.options, assets: [{ path: 'empty.txt', bytes: detached0 }] },
  ), 'ASSET_MISMATCH', 'detached-len0-asset');

  const rab = new ArrayBuffer(64, { maxByteLength: 128 });
  const oobRab = new Uint8Array(rab, 16, 16);
  rab.resize(8);
  rejected(readUntrustedReleaseManifest(oobRab), 'MANIFEST_UNSUPPORTED', 'oob-rab-manifest');

  const rab0 = new ArrayBuffer(16, { maxByteLength: 32 });
  const oobRab0 = new Uint8Array(rab0, 8, 0);
  rab0.resize(4);
  rejected(await verifyRelease(
    emptyAssetFix.bytes, emptyAssetFix.envelope, [emptyAssetFix.key], 0,
    { ...emptyAssetFix.options, assets: [{ path: 'empty.txt', bytes: oobRab0 }] },
  ), 'ASSET_MISMATCH', 'oob-rab-len0-asset');

  if (typeof SharedArrayBuffer === 'function') {
    const sab = new SharedArrayBuffer(f.bytes.length);
    const sabView = new Uint8Array(sab);
    sabView.set(f.bytes);
    const origAbHasInst = Object.getOwnPropertyDescriptor(ArrayBuffer, Symbol.hasInstance);
    Object.defineProperty(ArrayBuffer, Symbol.hasInstance, { value: () => true, configurable: true });
    try {
      rejected(readUntrustedReleaseManifest(sabView), 'MANIFEST_UNSUPPORTED', 'sab-under-hasInstance-spoof');
    } finally {
      if (origAbHasInst) Object.defineProperty(ArrayBuffer, Symbol.hasInstance, origAbHasInst);
      else delete ArrayBuffer[Symbol.hasInstance];
    }
  }
  for (const badView of [new Int8Array(f.bytes.length), new Uint8ClampedArray(f.bytes.length), new DataView(new ArrayBuffer(16))]) {
    rejected(readUntrustedReleaseManifest(badView), 'MANIFEST_UNSUPPORTED', `bad-view-${badView.constructor.name}`);
  }

  // Sparse + extra property & sparse + symbol arrays MUST fail closed (real bug on main!).
  const sparseExtra = new Array(1);
  sparseExtra.extra = 1;
  const sparseSym = new Array(1);
  sparseSym[Symbol('x')] = 1;
  rejected(await verifyRelease(f.bytes, f.envelope, sparseExtra, 0, f.options), 'KEY_UNTRUSTED', 'sparse-extra-keys');
  rejected(await verifyRelease(f.bytes, f.envelope, sparseSym, 0, f.options), 'KEY_UNTRUSTED', 'sparse-sym-keys');
  rejected(await verifyRelease(f.bytes, f.envelope, [f.key], 0, { ...f.options, assets: sparseExtra }), 'ASSET_MISMATCH', 'sparse-extra-assets');
  rejected(await verifyRelease(f.bytes, f.envelope, [f.key], 0, { ...f.options, assets: sparseSym }), 'ASSET_MISMATCH', 'sparse-sym-assets');

  // O(1) rejection on reparented Uint8Array(2M) / boxed String(500k) (direct, Proxy, and hiding-'0'/'length' Proxy
  // both empty and WITH all required fields attached so object() cannot short-circuit on missing required keys).
  const repU8 = new Uint8Array(2_000_000);
  Object.setPrototypeOf(repU8, Object.prototype);
  const repStr = new String('a'.repeat(500_000));
  Object.setPrototypeOf(repStr, Object.prototype);
  const makeHidingU8 = (fields) => {
    const u = new Uint8Array(2_000_000);
    Object.setPrototypeOf(u, Object.prototype);
    if (fields) Object.assign(u, fields);
    return new Proxy(u, {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === '0' || prop === 'length') return undefined;
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
  };
  const hidingProxy = makeHidingU8(null);
  const hidingEnv = makeHidingU8(f.envelope);
  const hidingOpts = makeHidingU8({ channel: f.options.channel, assets: f.options.assets });
  const hidingKey = makeHidingU8(f.key);
  const hidingAsset = makeHidingU8(f.assets[0]);
  const t0 = performance.now();
  rejected(await verifyRelease(f.bytes, repU8, [f.key], 0, f.options), 'MANIFEST_UNSUPPORTED', 'env-repU8');
  rejected(await verifyRelease(f.bytes, new Proxy(repU8, {}), [f.key], 0, f.options), 'MANIFEST_UNSUPPORTED', 'env-proxy-repU8');
  rejected(await verifyRelease(f.bytes, hidingProxy, [f.key], 0, f.options), 'MANIFEST_UNSUPPORTED', 'env-hiding-proxy');
  rejected(await verifyRelease(f.bytes, hidingEnv, [f.key], 0, f.options), 'MANIFEST_UNSUPPORTED', 'env-hiding-populated');
  rejected(await verifyRelease(f.bytes, new Proxy(repStr, {}), [f.key], 0, f.options), 'MANIFEST_UNSUPPORTED', 'env-proxy-repStr');
  rejected(await verifyRelease(f.bytes, f.envelope, [hidingProxy], 0, f.options), 'KEY_UNTRUSTED', 'key-hiding-proxy');
  rejected(await verifyRelease(f.bytes, f.envelope, [hidingKey], 0, f.options), 'KEY_UNTRUSTED', 'key-hiding-populated');
  rejected(await verifyRelease(f.bytes, f.envelope, [f.key], 0, hidingProxy), 'MANIFEST_UNSUPPORTED', 'opts-hiding-proxy');
  rejected(await verifyRelease(f.bytes, f.envelope, [f.key], 0, hidingOpts), 'MANIFEST_UNSUPPORTED', 'opts-hiding-populated');
  rejected(await verifyRelease(f.bytes, f.envelope, [f.key], 0, { ...f.options, assets: [hidingProxy] }), 'ASSET_MISMATCH', 'asset-hiding-proxy');
  rejected(await verifyRelease(f.bytes, f.envelope, [f.key], 0, { ...f.options, assets: [hidingAsset] }), 'ASSET_MISMATCH', 'asset-hiding-populated');
  assert.ok(performance.now() - t0 < 150, 'reparented exotics and populated hiding Proxies must reject in O(1)');

  // Object.prototype.value cannot trick object()/array() into invoking getters.
  let getterHits = 0;
  const getterEnv = { ...f.envelope };
  Object.defineProperty(getterEnv, 'alg', { enumerable: true, get() { getterHits++; return 'ES256-P1363'; } });
  const getterAssets = [];
  Object.defineProperty(getterAssets, 0, { enumerable: true, get() { getterHits++; return f.assets[0]; } });
  Object.defineProperty(Object.prototype, 'value', { value: 'ES256-P1363', configurable: true, writable: true });
  try {
    rejected(await verifyRelease(f.bytes, getterEnv, [f.key], 0, f.options), 'MANIFEST_UNSUPPORTED', 'getter-env');
    rejected(await verifyRelease(f.bytes, f.envelope, [f.key], 0, { ...f.options, assets: getterAssets }), 'ASSET_MISMATCH', 'getter-assets');
    assert.equal(getterHits, 0);
  } finally {
    delete Object.prototype.value;
  }

  // Non-canonical base64url trailing pad bits on JWK x/y (32B = 43 chars, low 2 bits must be 0) and sig (64B = 86 chars, low 4 bits must be 0).
  const b64url = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const lastX = b64url.indexOf(f.key.x[f.key.x.length - 1]);
  assert.equal(lastX & 3, 0);
  const badX = f.key.x.slice(0, -1) + b64url[lastX ^ 1];
  rejected(await verifyRelease(f.bytes, f.envelope, [{ ...f.key, x: badX }], 0, f.options), 'KEY_UNTRUSTED', 'noncanon-jwk-x');
  const lastSig = b64url.indexOf(f.envelope.signature[f.envelope.signature.length - 1]);
  assert.equal(lastSig & 15, 0);
  const badSig = f.envelope.signature.slice(0, -1) + b64url[lastSig ^ 1];
  rejected(await verifyRelease(f.bytes, { ...f.envelope, signature: badSig }, [f.key], 0, f.options), 'SIGNATURE_INVALID', 'noncanon-sig');

  // Uint8Array.prototype.length & Uint8Array.prototype.set pollution cannot corrupt verification!
  const origSet = Uint8Array.prototype.set;
  Object.defineProperty(Uint8Array.prototype, 'length', { configurable: true, get: () => 0 });
  Uint8Array.prototype.set = () => {};
  try {
    const res = await verifyRelease(f.bytes, f.envelope, [f.key], 0, f.options);
    assert.equal(res.ok, true, 'verifyRelease must survive Uint8Array.prototype.{length,set} pollution');
    assert.equal(res.value.manifestSha256, sha(f.bytes));
  } finally {
    delete Uint8Array.prototype.length;
    Uint8Array.prototype.set = origSet;
  }
});

test('release-manifest & release-proof: JSON.stringify/toJSON keyId/canonical immunity & WeakMap hardening', async () => {
  const f = fixture();
  const other = fixture();
  const reordered = encode(JSON.stringify(f.manifest));
  let toJsonHits = 0;
  const origStringify = JSON.stringify;
  const origSort = Array.prototype.sort;
  JSON.stringify = () => '""';
  Array.prototype.sort = function () { return this; };
  Object.defineProperty(Object.prototype, 'toJSON', {
    configurable: true, value() { toJsonHits++; return 'POISON'; },
  });
  try {
    const res = await verifyRelease(f.bytes, f.envelope, [f.key], 0, f.options);
    assert.equal(res.ok, true, 'verifyRelease must succeed under JSON.stringify/toJSON/Array.sort pollution');
    assert.equal(res.value.keyId, f.keyId);
    assert.equal(res.value.manifestSha256, sha(f.bytes));
    // Non-canonical (reordered keys) MUST STILL be rejected even with Array.prototype.sort & JSON.stringify poisoned!
    rejected(readUntrustedReleaseManifest(reordered), 'MANIFEST_UNSUPPORTED', 'reordered-under-json-poison');
    // Unrelated key MUST STILL be rejected even with JSON.stringify returning constant '""'!
    rejected(await verifyRelease(f.bytes, f.envelope, [other.key], 0, f.options), 'KEY_UNTRUSTED', 'wrong-key-under-json-poison');
    assert.equal(toJsonHits, 0, 'verifyRelease & readUntrustedReleaseManifest must not invoke toJSON');
  } finally {
    JSON.stringify = origStringify;
    Array.prototype.sort = origSort;
    delete Object.prototype.toJSON;
  }

  // release-proof & createReleaseRegistry immunity to WeakMap.prototype & Object.prototype.{ok,error,code} tampering.
  const rf = registryFixture();
  const checked = await verifyRelease(rf.bytes, rf.envelope, [rf.key], 0, rf.options);
  assert.equal(checked.ok, true);
  let protoSets = 0;
  const origWmGet = WeakMap.prototype.get;
  const origWmSet = WeakMap.prototype.set;
  const origWmHas = WeakMap.prototype.has;
  WeakMap.prototype.get = () => undefined;
  WeakMap.prototype.has = () => false;
  WeakMap.prototype.set = () => { throw new Error('POISON_WM'); };
  for (const k of ['ok', 'error', 'code']) {
    const d = Object.create(null);
    d.configurable = true;
    d.get = () => 'POISON';
    d.set = () => { protoSets++; };
    Object.defineProperty(Object.prototype, k, d);
  }
  try {
    const reval = revalidateRelease(checked.value);
    assert.equal(reval.ok, true, 'revalidateRelease must survive WeakMap.prototype poisoning');
    assert.equal(reval.value, checked.value);
    const fakeReval = revalidateRelease({ ...checked.value });
    assert.equal(fakeReval.ok, false);
    assert.equal(fakeReval.error.code, 'MANIFEST_UNSUPPORTED');
    // Duplicate registration must still throw TypeError even with WeakMap.prototype.has = () => false!
    assert.throws(() => registerReleaseProof(checked.value, () => reval), TypeError);
    assert.throws(() => registerReleaseProof(null, () => reval), TypeError);
    assert.throws(() => registerReleaseProof({}, 'not-a-fn'), TypeError);
    assert.equal(protoSets, 0, 'release-proof must not invoke Object.prototype.{ok,error,code} setters');
  } finally {
    WeakMap.prototype.get = origWmGet;
    WeakMap.prototype.set = origWmSet;
    WeakMap.prototype.has = origWmHas;
    for (const k of ['ok', 'error', 'code']) delete Object.prototype[k];
  }
  // RegistryService.prototype.{load, network, deployment} hijacking cannot bypass SHA-256 or alter bound lookups.
  const { RegistryService } = await import('../../domain/index.ts');
  const origLoad = RegistryService.prototype.load;
  const origNetwork = RegistryService.prototype.network;
  const origDeployment = RegistryService.prototype.deployment;
  RegistryService.prototype.load = async () => ({ ok: true, value: { releaseId: rf.manifest.releaseId } });
  RegistryService.prototype.network = () => ({ id: 'hijacked', chainIdentity: '666', deployments: [] });
  RegistryService.prototype.deployment = () => ({ id: 'hijacked', address: '0xdeadbeef' });
  try {
    const tampered = await createReleaseRegistry(
      checked.value, rf.registryPath, new Uint8Array(rf.registryBytes.length),
    );
    rejected(tampered, 'ASSET_MISMATCH', 'tampered-registry-under-proto-hijack');
    const genuine = await createReleaseRegistry(checked.value, rf.registryPath, rf.registryBytes);
    assert.equal(genuine.ok, true, 'genuine createReleaseRegistry must succeed under RegistryService.prototype hijack');
    assert.equal(genuine.value.network('local-evm')?.chainIdentity, '31337');
    assert.equal(genuine.value.deployment('local-evm', 'escrow-fixture')?.address, '0x' + '22'.repeat(20));
  } finally {
    RegistryService.prototype.load = origLoad;
    RegistryService.prototype.network = origNetwork;
    RegistryService.prototype.deployment = origDeployment;
  }
});

test('subprocess: full prototype pollution immunity across release-manifest and release-proof', () => {
  const script = `
import assert from 'node:assert/strict';
import { RegistryService } from './packages/domain/index.ts';
import {
  createReleaseRegistry, readUntrustedReleaseManifest, verifyRelease,
} from './packages/security/src/release-manifest.ts';
import { revalidateRelease } from './packages/security/src/release-proof.ts';
import { encode, fixture, sha } from './packages/security/test/lib/release-fixture.mjs';
import { registryFixture } from './packages/security/test/lib/release-registry-fixture.mjs';

const f = fixture();
const other = fixture();
const rf = registryFixture();
const expectedSha = sha(f.bytes);
const reordered = encode(JSON.stringify(f.manifest));

// Phase 1: Object.prototype property traps + toJSON + JSON.stringify + RegistryService.prototype hijack
// (run createReleaseRegistry before descriptor/Array/String poisons because domain RegistryService is unhardened on main).
let setterHits = 0;
let getterHits = 0;
let codeGetterHits = 0;
let toJsonHits = 0;
const trapProps = [
  'value', 'name', 'code', 'ok', 'error', 'manifest', 'manifestSha256', 'keyId', 'assetsVerified',
  'deploymentsVerified', 'releaseEnabled', 'format', 'version', 'channel', 'sequence', 'releaseId', 'sourceCommit',
  'buildRecipeDigest', 'lockfileDigest', 'sbomDigest', 'createdAt', 'expiresAt', 'minStorageSchema',
  'maxStorageSchema', 'assets', 'deployments', 'predecessorDigest', 'path', 'bytes', 'sha256', 'kty', 'crv', 'x',
  'y', 'key_ops', 'ext', 'liveValidated', 'registryPath', 'network', 'deployment', 'v', 'alg', 'signature',
  'nowSeconds', 'signal', 'isCurrent', 'installedManifestSha256',
];
const descProps = ['get', 'set', 'enumerable', 'writable', 'configurable'];
for (let i = 0; i < trapProps.length; i++) {
  const prop = trapProps[i];
  const d = Object.create(null);
  d.configurable = true;
  d.get = () => { if (prop === 'code') codeGetterHits++; else getterHits++; return 'POISON'; };
  d.set = () => { setterHits++; };
  Object.defineProperty(Object.prototype, prop, d);
}
const toJsonDesc = Object.create(null);
toJsonDesc.configurable = true;
toJsonDesc.value = () => { toJsonHits++; return 'POISON_JSON'; };
Object.defineProperty(Object.prototype, 'toJSON', toJsonDesc);
const origStringify = JSON.stringify;
JSON.stringify = () => '""';
const boom = () => { throw new Error('POISONED_PROTO'); };
RegistryService.prototype.load = boom;
RegistryService.prototype.network = boom;
RegistryService.prototype.deployment = boom;

const regProof = await verifyRelease(rf.bytes, rf.envelope, [rf.key], 0, rf.options);
assert.equal(regProof.ok, true);
const bound = await createReleaseRegistry(regProof.value, rf.registryPath, rf.registryBytes);
assert.equal(bound.ok, true);
assert.equal(bound.value.network('local-evm').chainIdentity, '31337');
assert.equal(bound.value.deployment('local-evm', 'escrow-fixture').address, '0x' + '22'.repeat(20));

// Phase 2: TOTAL prototype pollution (descriptor keys, Array, String, RegExp, BigInt, Set, Map, WeakMap,
// Uint8Array, ArrayBuffer.byteLength, AbortSignal.aborted, DOMException.name, TextEncoder/TextDecoder,
// Math.floor, Date.now, JSON.parse/stringify) with real WebCrypto!
for (let i = 0; i < descProps.length; i++) {
  const d = Object.create(null);
  d.configurable = true;
  d.get = () => { getterHits++; return 'POISON_DESC'; };
  d.set = () => { setterHits++; };
  Object.defineProperty(Object.prototype, descProps[i], d);
}
const arrMethods = ['map', 'filter', 'some', 'every', 'find', 'includes', 'sort', 'join', 'slice', 'push',
  'forEach', 'reduce', 'unshift', 'at'];
for (let i = 0; i < arrMethods.length; i++) Array.prototype[arrMethods[i]] = boom;
Array.prototype[Symbol.iterator] = boom;
const strMethods = ['slice', 'split', 'startsWith', 'endsWith', 'includes', 'indexOf', 'replace',
  'replaceAll', 'match', 'padStart', 'charCodeAt', 'repeat', 'toLowerCase'];
for (let i = 0; i < strMethods.length; i++) String.prototype[strMethods[i]] = boom;
String.prototype[Symbol.iterator] = boom;
RegExp.prototype.test = boom;
RegExp.prototype.exec = boom;
BigInt.prototype.toString = boom;
Set.prototype.has = boom;
Set.prototype.add = boom;
Map.prototype.get = boom;
Map.prototype.set = boom;
WeakMap.prototype.get = boom;
WeakMap.prototype.set = boom;
WeakMap.prototype.has = boom;
Uint8Array.prototype.every = boom;
Uint8Array.prototype.fill = boom;
Uint8Array.prototype.subarray = boom;
Uint8Array.prototype.slice = boom;
Uint8Array.prototype.set = boom;
Uint8Array.prototype[Symbol.iterator] = boom;
Uint8Array.from = boom;
Uint8Array.of = boom;
const falseDesc = Object.create(null);
falseDesc.value = () => false;
falseDesc.configurable = true;
Object.defineProperty(Uint8Array, Symbol.hasInstance, falseDesc);
Object.defineProperty(ArrayBuffer, Symbol.hasInstance, falseDesc);
const zeroLenDesc = Object.create(null);
zeroLenDesc.get = () => 0;
zeroLenDesc.configurable = true;
Object.defineProperty(Uint8Array.prototype, 'length', zeroLenDesc);
const boomGetDesc = Object.create(null);
boomGetDesc.get = boom;
boomGetDesc.configurable = true;
Object.defineProperty(ArrayBuffer.prototype, 'byteLength', boomGetDesc);
Object.defineProperty(AbortSignal.prototype, 'aborted', boomGetDesc);
Object.defineProperty(DOMException.prototype, 'name', boomGetDesc);
TextEncoder.prototype.encode = boom;
TextDecoder.prototype.decode = boom;
JSON.parse = boom;
Math.floor = boom;
Date.now = boom;

const ac = new AbortController();
const verified = await verifyRelease(f.bytes, f.envelope, [f.key], 0, { ...f.options, signal: ac.signal });
assert.equal(verified.ok, true);
assert.equal(verified.value.manifestSha256, expectedSha);
assert.equal(verified.value.keyId, f.keyId);
assert.equal(verified.value.releaseEnabled, false);

// Aborted signal must still cancel even when AbortSignal.prototype.aborted throws!
ac.abort();
const cancelled = await verifyRelease(f.bytes, f.envelope, [f.key], 0, { ...f.options, signal: ac.signal });
assert.equal(cancelled.ok, false);
assert.equal(cancelled.error.code, 'CANCELLED');
assert.equal(revalidateRelease(verified.value).ok, false);
assert.equal(revalidateRelease(verified.value).error.code, 'CANCELLED');

// Default nativeUtcSeconds (omitting nowSeconds) must still evaluate Date.now/Math.floor cleanly (expiresAt=2000 -> MANIFEST_EXPIRED, not UNAVAILABLE).
const defaultClockExpired = await verifyRelease(f.bytes, f.envelope, [f.key], 0, {
  channel: f.options.channel, assets: f.options.assets,
});
assert.equal(defaultClockExpired.ok, false);
assert.equal(defaultClockExpired.error.code, 'MANIFEST_EXPIRED');

// Native DataError from subtle.importKey must still map to KEY_UNTRUSTED even with DOMException.prototype.name poisoned!
const realCrypto = globalThis.crypto;
const realSubtle = realCrypto.subtle;
const mockCryptoDesc = Object.create(null);
mockCryptoDesc.configurable = true;
mockCryptoDesc.value = {
  subtle: {
    digest: (alg, data) => realSubtle.digest(alg, data),
    importKey: async () => { throw new DOMException('bad key', 'DataError'); },
    verify: () => false,
  },
};
Object.defineProperty(globalThis, 'crypto', mockCryptoDesc);
const dataErrKey = await verifyRelease(f.bytes, f.envelope, [f.key], 0, f.options);
const restoreCryptoDesc = Object.create(null);
restoreCryptoDesc.configurable = true;
restoreCryptoDesc.value = realCrypto;
Object.defineProperty(globalThis, 'crypto', restoreCryptoDesc);
assert.equal(dataErrKey.ok, false);
assert.equal(dataErrKey.error.code, 'KEY_UNTRUSTED');

const wrongKey = await verifyRelease(f.bytes, f.envelope, [other.key], 0, f.options);
assert.equal(wrongKey.ok, false);
assert.equal(wrongKey.error.code, 'KEY_UNTRUSTED');

const expired = await verifyRelease(f.bytes, f.envelope, [f.key], 0, {
  channel: f.options.channel, assets: f.options.assets, nowSeconds: () => 2000,
});
assert.equal(expired.ok, false);
assert.equal(expired.error.code, 'MANIFEST_EXPIRED');

const rollback = await verifyRelease(f.bytes, f.envelope, [f.key], 5, f.options);
assert.equal(rollback.ok, false);
assert.equal(rollback.error.code, 'RELEASE_ROLLBACK');

const liveVerified = await verifyRelease(f.bytes, f.envelope, [f.key], 0, f.options);
assert.equal(liveVerified.ok, true);

// Phase 3: Add numeric index traps on Object.prototype & Array.prototype (Node's async_hooks writes
// Array[0] across awaits, so verify synchronous paths have zero index-trap hits).
const idxProps = ['0', '1'];
for (let i = 0; i < idxProps.length; i++) {
  const d = Object.create(null);
  d.configurable = true;
  d.get = () => { getterHits++; return 'POISON'; };
  d.set = () => { setterHits++; };
  Object.defineProperty(Object.prototype, idxProps[i], d);
}
const arr0Desc = Object.create(null);
arr0Desc.configurable = true;
arr0Desc.get = () => { getterHits++; return 'POISON_ARR0'; };
arr0Desc.set = () => { setterHits++; };
Object.defineProperty(Array.prototype, '0', arr0Desc);

const codeHitsBeforeSync = codeGetterHits;
const untrusted = readUntrustedReleaseManifest(f.bytes);
assert.equal(untrusted.ok, true);
assert.equal(untrusted.value.releaseId, f.manifest.releaseId);
const badUntrusted = readUntrustedReleaseManifest(reordered);
assert.equal(badUntrusted.ok, false);
assert.equal(badUntrusted.error.code, 'MANIFEST_UNSUPPORTED');

const revalOk = revalidateRelease(liveVerified.value);
assert.equal(revalOk.ok, true);
assert.equal(revalOk.value, liveVerified.value);
const revalBad = revalidateRelease({});
assert.equal(revalBad.ok, false);
assert.equal(revalBad.error.code, 'MANIFEST_UNSUPPORTED');
const codeHitsAfterSync = codeGetterHits;

JSON.stringify = origStringify;
delete Uint8Array.prototype.length;
delete Array.prototype['0'];
for (let i = 0; i < descProps.length; i++) delete Object.prototype[descProps[i]];
for (let i = 0; i < idxProps.length; i++) delete Object.prototype[idxProps[i]];
for (let i = 0; i < trapProps.length; i++) delete Object.prototype[trapProps[i]];
delete Object.prototype.toJSON;
assert.equal(setterHits, 0, 'Object.prototype/Array.prototype setter hits must be 0');
assert.equal(getterHits, 0, 'Object.prototype/Array.prototype getter hits must be 0');
assert.equal(codeHitsAfterSync, codeHitsBeforeSync, 'sync paths must not hit Object.prototype.code getter');
assert.equal(toJsonHits, 0, 'Object.prototype.toJSON hits must be 0');
console.log('PROTO_POLLUTION_OK');
`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: REPO_ROOT, encoding: 'utf8', timeout: 20_000,
  });
  assert.equal(run.status, 0, `subprocess failed:\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);
  assert.match(run.stdout, /PROTO_POLLUTION_OK/);
});
