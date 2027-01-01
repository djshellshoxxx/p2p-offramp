import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runG16BrowserQualification } from '../../../scripts/fixtures/g16-browser.mjs';
import { runReleaseQualification } from '../../../scripts/fixtures/release-browser.mjs';
import { runLocatorQualification } from '../../../scripts/fixtures/release-locator-browser.mjs';
import * as chatHistoryFixture from '../../../scripts/fixtures/chat-history-browser.mjs';
import { fixture as g16BundleFixture, acceptances, privateVectors } from '../../../packages/wallet/test/lib/g16-bundle-fixture.mjs';
import { verifyEvmAgreementBundle } from '../../../packages/wallet/src/evm-agreement.ts';
import { fixture as releaseFixture } from '../../../packages/security/test/lib/release-fixture.mjs';
import { registryFixture } from '../../../packages/security/test/lib/release-registry-fixture.mjs';
import { VaultStorageError } from '../../../packages/storage/src/idb-vault-store.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const DELETE_SENTINEL = Symbol('delete');

async function withSecureContext(overrides, fn) {
  const saved = new Map();
  const keys = ['isSecureContext', ...Object.keys(overrides ?? {})];
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }
  try {
    Object.defineProperty(globalThis, 'isSecureContext', {
      value: true,
      configurable: true,
      writable: true,
    });
    for (const [key, value] of Object.entries(overrides ?? {})) {
      if (value === DELETE_SENTINEL) {
        delete globalThis[key];
      } else {
        Object.defineProperty(globalThis, key, {
          value,
          configurable: true,
          writable: true,
          enumerable: true,
        });
      }
    }
    return await fn();
  } finally {
    for (const [key, desc] of saved.entries()) {
      if (desc === undefined) {
        delete globalThis[key];
      } else {
        Object.defineProperty(globalThis, key, desc);
      }
    }
  }
}

function makeDetachedUint8Array() {
  const ab = new ArrayBuffer(4);
  const view = new Uint8Array(ab);
  structuredClone(ab, { transfer: [ab] });
  return view;
}

function makeRevokedProxy(target) {
  const rev = Proxy.revocable(target, {});
  rev.revoke();
  return rev.proxy;
}

function makeSpyCrypto(baseCrypto = webcrypto) {
  const calls = { digest: 0, encrypt: 0, decrypt: 0, importKey: 0, deriveBits: 0, deriveKey: 0, getRandomValues: 0 };
  const subtle = {
    digest(...args) { calls.digest++; return baseCrypto.subtle.digest(...args); },
    encrypt(...args) { calls.encrypt++; return baseCrypto.subtle.encrypt(...args); },
    decrypt(...args) { calls.decrypt++; return baseCrypto.subtle.decrypt(...args); },
    importKey(...args) { calls.importKey++; return baseCrypto.subtle.importKey(...args); },
    deriveBits(...args) { calls.deriveBits++; return baseCrypto.subtle.deriveBits(...args); },
    deriveKey(...args) { calls.deriveKey++; return baseCrypto.subtle.deriveKey(...args); },
  };
  const provider = {
    getRandomValues(buf) { calls.getRandomValues++; return baseCrypto.getRandomValues(buf); },
    subtle,
  };
  return { provider, calls };
}

async function buildG16Corpus() {
  const keccak = JSON.parse(await readFile(resolve(ROOT, 'packages/wallet/test/fixtures/eip712-keccak-vectors.json'), 'utf8'));
  const evm = JSON.parse(await readFile(resolve(ROOT, 'packages/wallet/test/fixtures/g16-evm-independent.json'), 'utf8'));
  const priv = JSON.parse(await readFile(resolve(ROOT, 'packages/domain/test/fixtures/g16-vectors.json'), 'utf8'));
  const bundles = [
    await g16BundleFixture(),
    await g16BundleFixture(structuredClone(privateVectors.privateAgreements[1].input)),
  ];
  const erc20 = await g16BundleFixture();
  erc20.terms.assetKind = 'erc20';
  erc20.terms.asset = '0x' + '11'.repeat(20);
  erc20.acceptances = acceptances(erc20.domain, erc20.terms);
  bundles.push(erc20);
  const nodeDigests = [];
  for (const bundle of bundles) {
    const result = await verifyEvmAgreementBundle(bundle, { isCurrent: () => true });
    assert.equal(result.ok, true);
    nodeDigests.push(result.value.termsHash);
  }
  return {
    keccak,
    evm,
    private: priv,
    nodeDigests,
    bundles: bundles.map(bundle => ({
      ...bundle,
      acceptances: bundle.acceptances.map(a => ({ ...a, signature: Array.from(a.signature) })),
    })),
  };
}

async function buildReleaseCorpus() {
  const f = releaseFixture();
  const vectorBytes = await readFile(resolve(ROOT, 'packages/security/test/fixtures/rfc6979-p256-public.json'), 'utf8');
  const registry = registryFixture();
  return {
    publicVector: JSON.parse(vectorBytes),
    manifestBytes: Array.from(f.bytes),
    envelope: f.envelope,
    keys: [f.key],
    channel: 'fixture-beta',
    assets: f.assets.map(a => ({ path: a.path, bytes: Array.from(a.bytes) })),
    wrongDomainEnvelope: f.makeEnvelope(f.bytes, 'p2p-offramp/release-locator/v1\n'),
    registry: {
      manifestBytes: Array.from(registry.bytes),
      envelope: registry.envelope,
      keys: [registry.key],
      assets: registry.assets.map(a => ({ path: a.path, bytes: Array.from(a.bytes) })),
      registryPath: registry.registryPath,
      registryBytes: Array.from(registry.registryBytes),
    },
  };
}

async function buildLocatorCorpus() {
  return JSON.parse(await readFile(resolve(ROOT, 'packages/security/test/fixtures/release-locator-openssl.json'), 'utf8'));
}

class InMemoryVaultStore {
  rows = new Map();
  subscribeInvalidation() { return () => {}; }
  async get(id) { return structuredClone(this.rows.get(id)); }
  async add(row, options) {
    options?.assertCurrent?.();
    if (this.rows.has(row.profileId)) throw new VaultStorageError('ALREADY_EXISTS');
    this.rows.set(row.profileId, structuredClone(row));
  }
  async compareAndSwap(expected, next, options) {
    options?.assertCurrent?.();
    if (JSON.stringify(this.rows.get(expected.profileId)) !== JSON.stringify(expected)) {
      throw new VaultStorageError('CONFLICT');
    }
    this.rows.set(next.profileId, structuredClone(next));
  }
}

test('g16-browser: happy path returns deeply frozen attestation and rejects malformed env/corpus/proxies/hex', async () => {
  const corpus = await buildG16Corpus();
  const snapshot = JSON.stringify(corpus);

  const result = await withSecureContext({}, () => runG16BrowserQualification(corpus));
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(result.groups), true);
  assert.equal(result.runtime, 'dedicated-module-worker');
  assert.ok(result.assertions > 50);
  assert.equal(result.testOnly, true);
  assert.equal(result.economicPreparationAllowed, false);
  assert.equal(result.privateDetailsReturned, false);
  assert.equal(result.independentKeccakKats, 2);
  assert.equal(result.independentG16Digests, 6);
  assert.equal(result.independentG16Signatures, 4);
  assert.equal(result.retainedPrivateEncodingVectors, 2);
  assert.equal(JSON.stringify(corpus), snapshot, 'caller corpus must remain unchanged');

  // Environment checks: non-secure context, undefined/deleted crypto, missing subtle.digest, both wallets.
  for (const env of [
    { isSecureContext: false },
    { crypto: undefined },
    { crypto: DELETE_SENTINEL },
    { crypto: { subtle: {} } },
  ]) {
    await assert.rejects(
      () => withSecureContext(env, () => runG16BrowserQualification(corpus)),
      /^Error: G16_BROWSER_NATIVE_CRYPTO_UNAVAILABLE$/,
    );
  }
  for (const wallet of [{ ethereum: {} }, { solana: {} }]) {
    await assert.rejects(
      () => withSecureContext(wallet, () => runG16BrowserQualification(corpus)),
      /^Error: G16_BROWSER_UNEXPECTED_WALLET$/,
    );
  }

  // Hostile corpus inputs: null, array, live/revoked Proxy, getter (0 calls), nested nulls, sparse, -0, SAB, detached.
  let getterCalls = 0;
  const withGetter = structuredClone(corpus);
  Object.defineProperty(withGetter, 'keccak', { enumerable: true, get() { getterCalls++; return corpus.keccak; } });
  let proxyTraps = 0;
  const liveProxy = new Proxy(structuredClone(corpus), {
    get(t, k) { proxyTraps++; return t[k]; },
  });
  const nullVectors = structuredClone(corpus);
  nullVectors.evm.vectors = [null, null, null, null, null, null];
  const emptyKeccak = structuredClone(corpus); emptyKeccak.keccak.keccak256 = [];
  const emptyPrivate = structuredClone(corpus); emptyPrivate.private.privateAgreements = [];
  const mismatchDigests = structuredClone(corpus); mismatchDigests.nodeDigests.pop();
  const badByte = structuredClone(corpus); badByte.bundles[0].acceptances[0].signature[0] = 256;
  const negZero = structuredClone(corpus); negZero.bundles[0].acceptances[0].signature[0] = -0;
  const sparseSig = structuredClone(corpus); delete sparseSig.bundles[0].acceptances[0].signature[0];
  const sabSig = structuredClone(corpus); sabSig.bundles[0].acceptances[0].signature = new Uint8Array(new SharedArrayBuffer(65));
  const detachedSig = structuredClone(corpus); detachedSig.bundles[0].acceptances[0].signature = makeDetachedUint8Array();
  const sigProxy = structuredClone(corpus); sigProxy.bundles[0].acceptances[0].signature = makeRevokedProxy(new Uint8Array(65));
  let dag = { leaf: 1 };
  for (let i = 0; i < 10; i++) dag = { a: dag, b: dag, c: dag, d: dag };

  for (const bad of [
    null, [], makeRevokedProxy({}), liveProxy, withGetter, nullVectors, dag,
    emptyKeccak, emptyPrivate, mismatchDigests, badByte, negZero, sparseSig, sabSig, detachedSig, sigProxy,
  ]) {
    await assert.rejects(
      () => withSecureContext({}, () => runG16BrowserQualification(bad)),
      /^Error: G16_BROWSER_INVALID_CORPUS$/,
    );
  }
  assert.equal(getterCalls, 0, 'corpus validator must never invoke getters');
  assert.equal(proxyTraps, 0, 'corpus validator must never invoke live Proxy get trap');

  // Strict hex checks: non-hex, odd length, wrong r/s split (30B + 34B != 32B + 32B), oversized.
  for (const mutate of [
    c => { c.keccak.etherMail.signature.r = 'zz'.repeat(32); },
    c => { c.keccak.etherMail.signature.r = 'a'.repeat(63); },
    c => { c.keccak.etherMail.signature.r = 'aa'.repeat(30); c.keccak.etherMail.signature.s = 'bb'.repeat(34); },
    c => { c.keccak.etherMail.signature.r = 'aa'.repeat(2048); },
  ]) {
    const mutated = structuredClone(corpus);
    mutate(mutated);
    await assert.rejects(
      () => withSecureContext({}, () => runG16BrowserQualification(mutated)),
      /^Error: G16_BROWSER_INVALID_HEX$/,
    );
  }
});

test('release-browser: happy path returns frozen attestation and rejects bad env/corpus/proxies/hex', async () => {
  const corpus = await buildReleaseCorpus();

  const result = await withSecureContext({}, () => runReleaseQualification(corpus));
  assert.equal(Object.isFrozen(result), true);
  assert.equal(result.runtime, 'dedicated-module-worker');
  assert.equal(result.releaseEnabled, false);
  assert.equal(result.noSigningOrWallet, true);
  assert.ok(result.assertions > 40);

  // Environment checks: non-secure context, undefined/deleted crypto, missing digest/importKey/verify, both wallets.
  for (const env of [
    { isSecureContext: false },
    { crypto: undefined },
    { crypto: DELETE_SENTINEL },
    { crypto: { subtle: { importKey() {}, verify() {} } } },
    { crypto: { subtle: { digest() {}, verify() {} } } },
    { crypto: { subtle: { digest() {}, importKey() {} } } },
  ]) {
    await assert.rejects(
      () => withSecureContext(env, () => runReleaseQualification(corpus)),
      /^Error: G15_BROWSER_NATIVE_CRYPTO_UNAVAILABLE$/,
    );
  }
  for (const wallet of [{ ethereum: {} }, { solana: {} }]) {
    await assert.rejects(
      () => withSecureContext(wallet, () => runReleaseQualification(corpus)),
      /^Error: G15_BROWSER_UNEXPECTED_WALLET$/,
    );
  }

  // Adversarial corpus inputs.
  let getterCalls = 0;
  const getterCorpus = structuredClone(corpus);
  Object.defineProperty(getterCorpus, 'channel', { enumerable: true, get() { getterCalls++; return 'x'; } });
  const emptyAssets = structuredClone(corpus); emptyAssets.assets = [];
  const outOfRangeByte = structuredClone(corpus); outOfRangeByte.manifestBytes[0] = -1;
  const negZero = structuredClone(corpus); negZero.manifestBytes[0] = -0;
  const sparseBytes = structuredClone(corpus); delete sparseBytes.manifestBytes[0];
  const nonCloneable = structuredClone(corpus); nonCloneable.envelope.bad = () => {};
  const arrayEnvelope = structuredClone(corpus); arrayEnvelope.envelope = [];
  const sabBytes = structuredClone(corpus); sabBytes.manifestBytes = new Uint8Array(new SharedArrayBuffer(8));
  const detachedEmptyAsset = structuredClone(corpus); detachedEmptyAsset.assets[0].bytes = makeDetachedUint8Array();
  const oversized = structuredClone(corpus); oversized.manifestBytes = new Uint8Array(1024 * 1024 + 1);

  for (const bad of [
    null, [], makeRevokedProxy({}), new Proxy(structuredClone(corpus), {}), getterCorpus,
    emptyAssets, outOfRangeByte, negZero, sparseBytes, nonCloneable, arrayEnvelope, sabBytes, detachedEmptyAsset, oversized,
  ]) {
    await assert.rejects(
      () => withSecureContext({}, () => runReleaseQualification(bad)),
      /^Error: G15_BROWSER_INVALID_CORPUS$/,
    );
  }
  assert.equal(getterCalls, 0);

  // Strict hex checks: empty, odd, non-hex, wrong length ('aa' instead of 32B coordinate -> G15_BROWSER_INVALID_HEX, not DOMException).
  for (const broken of ['', 'abc', 'zz'.repeat(32), 'aa', 'aa'.repeat(64)]) {
    const badVec = structuredClone(corpus);
    badVec.publicVector.x = broken;
    await assert.rejects(
      () => withSecureContext({}, () => runReleaseQualification(badVec)),
      /^Error: G15_BROWSER_INVALID_HEX$/,
    );
  }
});

test('release-locator-browser: happy path returns frozen attestation and rejects bad env/corpus/unchecked errors', async () => {
  const corpus = await buildLocatorCorpus();

  const result = await withSecureContext({}, () => runLocatorQualification(corpus));
  assert.equal(Object.isFrozen(result), true);
  assert.equal(result.runtime, 'dedicated-module-worker');
  assert.equal(result.releaseEnabled, false);
  assert.equal(result.installationAllowed, false);
  assert.equal(result.locatorVerified, true);
  assert.equal(result.archiveVerified, true);
  assert.ok(result.checks >= 20);

  // Environment checks: non-secure context, undefined/deleted crypto, missing digest/importKey/verify, both wallets.
  for (const env of [
    { isSecureContext: false },
    { crypto: undefined },
    { crypto: DELETE_SENTINEL },
    { crypto: { subtle: { digest() {} } } },
    { crypto: { subtle: { digest() {}, importKey() {} } } },
  ]) {
    await assert.rejects(
      () => withSecureContext(env, () => runLocatorQualification(corpus)),
      /^Error: LOCATOR_BROWSER_NATIVE_CRYPTO_UNAVAILABLE$/,
    );
  }
  for (const wallet of [{ ethereum: {} }, { solana: {} }]) {
    await assert.rejects(
      () => withSecureContext(wallet, () => runLocatorQualification(corpus)),
      /^Error: LOCATOR_BROWSER_UNEXPECTED_WALLET$/,
    );
  }

  // Adversarial corpus inputs.
  const badBytes = structuredClone(corpus); badBytes.locatorBytes[0] = 300;
  const badArchive = structuredClone(corpus); badArchive.archive = 'not-bytes';
  const negZero = structuredClone(corpus); negZero.locatorBytes[0] = -0;
  const sparse = structuredClone(corpus); delete sparse.locatorBytes[0];
  const sab = structuredClone(corpus); sab.locatorBytes = new Uint8Array(new SharedArrayBuffer(8));
  const detached = structuredClone(corpus); detached.assets[0].bytes = makeDetachedUint8Array();
  const oversized = structuredClone(corpus); oversized.locatorBytes = new Uint8Array(1024 * 1024 + 1);
  const arrayKey = structuredClone(corpus); arrayKey.key = [];

  for (const bad of [
    null, [], makeRevokedProxy({}), new Proxy(structuredClone(corpus), {}),
    badBytes, badArchive, negZero, sparse, sab, detached, oversized, arrayKey,
  ]) {
    await assert.rejects(
      () => withSecureContext({}, () => runLocatorQualification(bad)),
      /^Error: LOCATOR_BROWSER_INVALID_CORPUS$/,
    );
  }

  // Unexpected success on an expectError check (valid envelope passed as wrongDomainEnvelope -> result.ok === true, result.error === undefined)
  // proves expectError throws LOCATOR_BROWSER_ORACLE instead of raw TypeError on undefined .error.code.
  const unexpectedOkOnErrorCheck = structuredClone(corpus);
  unexpectedOkOnErrorCheck.wrongDomainEnvelope = structuredClone(corpus.envelope);
  await assert.rejects(
    () => withSecureContext({}, () => runLocatorQualification(unexpectedOkOnErrorCheck)),
    /^Error: LOCATOR_BROWSER_ORACLE$/,
  );

  // Tampered locatorBytes causes expectOk to receive { ok: false } -> throws LOCATOR_BROWSER_ORACLE instead of TypeError on .value.
  const badLocator = structuredClone(corpus);
  badLocator.locatorBytes[0] ^= 1;
  await assert.rejects(
    () => withSecureContext({}, () => runLocatorQualification(badLocator)),
    /^Error: LOCATOR_BROWSER_ORACLE$/,
  );
});

test('peer-replay-browser: inert Node import, strict factory/cryptoProvider wiring, session cleanup, and full replay/lock lifecycle', async () => {
  const mod = await import('../../../scripts/fixtures/peer-replay-browser.mjs');
  assert.equal(typeof mod.createPeerReplayFixture, 'function');
  assert.equal(typeof mod.parseHex0xBytes, 'function');
  assert.equal(globalThis.window, undefined, 'importing in Node must not touch window');

  // Strict hex parser refuses non-0x, empty, odd, non-hex, whitespace, oversized, and non-strings.
  assert.deepEqual(Array.from(mod.parseHex0xBytes('0x0aFF')), [0x0a, 0xff]);
  for (const bad of ['', '0x', '0x1', '0xzz', 'abcd', ' 0xaa', '0x' + 'aa'.repeat(1025), 123, null]) {
    assert.throws(() => mod.parseHex0xBytes(bad), /^Error: PEER_FIXTURE_INVALID_HEX$/);
  }

  // Factory rejects null, malformed options, getters, revoked Proxy, incomplete store/cryptoProvider.
  let optGetterCalls = 0;
  const optGetter = {};
  Object.defineProperty(optGetter, 'store', { enumerable: true, get() { optGetterCalls++; return new InMemoryVaultStore(); } });
  const revokedThrow = makeRevokedProxy({});
  const proxyThrowsRevoked = new Proxy({}, { ownKeys() { throw revokedThrow; } });
  for (const badOpts of [
    null, [], 'bad', makeRevokedProxy({}), optGetter, proxyThrowsRevoked,
    { store: {} },
    { store: makeRevokedProxy({}) },
    { store: new InMemoryVaultStore(), cryptoProvider: {} },
    { store: new InMemoryVaultStore(), cryptoProvider: makeRevokedProxy({}) },
    { store: new InMemoryVaultStore(), cryptoProvider: webcrypto, unexpected: true },
  ]) {
    await assert.rejects(() => mod.createPeerReplayFixture(badOpts), /^Error: PEER_FIXTURE_INVALID_INPUT$/);
  }
  assert.equal(optGetterCalls, 0);

  // Injected cryptoProvider must be wired through EncryptedBackupService as well as EncryptedVaultService (M1).
  const spy = makeSpyCrypto(webcrypto);
  const store = new InMemoryVaultStore();
  const fixture = await mod.createPeerReplayFixture({ store, cryptoProvider: spy.provider });
  assert.equal(Object.isFrozen(fixture), true);

  // Pre-open guards throw descriptive error instead of TypeError.
  for (const op of ['admit', 'tombstone', 'admitScoped', 'tombstoneScoped', 'status', 'ledgerState', 'stored', 'export']) {
    await assert.rejects(async () => fixture[op](), /^Error: PEER_FIXTURE_NOT_OPENED$/);
  }

  // Bad parameters and adversarial backup byte inputs refused strictly.
  await assert.rejects(() => fixture.open(''), /^Error: PEER_FIXTURE_INVALID_INPUT$/);
  await assert.rejects(() => fixture.open(42), /^Error: PEER_FIXTURE_INVALID_INPUT$/);
  const sparseBackup = [1, 2, 3]; delete sparseBackup[1];
  for (const badBytes of [
    null, [], [256], [-1], [-0], [NaN], [1.5], ['a'], sparseBackup,
    new Uint8Array(0),
    new Uint8Array(1024 * 1024 + 1),
    new Uint8Array(new SharedArrayBuffer(16)),
    makeDetachedUint8Array(),
    makeRevokedProxy([1, 2]),
    new Proxy([1, 2], {}),
  ]) {
    await assert.rejects(() => fixture.restore(badBytes), /^Error: PEER_FIXTURE_INVALID_INPUT$/);
  }

  // Re-opening/re-creating cleans up previous session cleanly (M2).
  const firstProfileId = await fixture.create();
  const profileId = await fixture.create();
  assert.notEqual(profileId, firstProfileId);
  await fixture.open(profileId);

  // Seconds validation refuses leading zeros, non-digits, negatives, decimals, and > u64 max (L2).
  for (const badSec of ['not-digits', '-5', '12.5', '01', '18446744073709551616']) {
    await assert.rejects(() => fixture.admitScoped(badSec), /^Error: PEER_FIXTURE_INVALID_INPUT$/);
    await assert.rejects(() => fixture.tombstoneScoped(badSec), /^Error: PEER_FIXTURE_INVALID_INPUT$/);
    await assert.rejects(() => fixture.status(badSec), /^Error: PEER_FIXTURE_INVALID_INPUT$/);
  }

  // Full EOA admission, duplicate, tombstone, export, restore (verifying injected cryptoProvider used), and lock -> LOCKED.
  const admitted = await fixture.admit();
  assert.equal(admitted.ok, true);
  const dup = await fixture.admit();
  assert.equal(dup.ok, true);
  assert.equal(dup.value.status, 'duplicate');
  const tomb = await fixture.tombstone();
  assert.equal(tomb.ok, true);
  const afterTomb = await fixture.admit();
  assert.equal(afterTomb.ok, false);
  assert.equal(afterTomb.error.code, 'CONFLICT');

  const digestsBeforeExport = spy.calls.digest;
  const exported = await fixture.export();
  assert.ok(Array.isArray(exported) && exported.length > 0);
  assert.ok(spy.calls.digest > digestsBeforeExport, 'export() must use injected cryptoProvider');

  const spyRestore = makeSpyCrypto(webcrypto);
  const freshStore = new InMemoryVaultStore();
  const restoredFixture = await mod.createPeerReplayFixture({ store: freshStore, cryptoProvider: spyRestore.provider });
  const digestsBeforeRestore = spyRestore.calls.digest;
  const restored = await restoredFixture.restore(exported);
  assert.equal(restored.sourceAbsent, true);
  assert.ok(spyRestore.calls.digest > digestsBeforeRestore, 'restore() must use injected cryptoProvider');
  const restoredAdmit = await restoredFixture.admit();
  assert.equal(restoredAdmit.ok, false);
  assert.equal(restoredAdmit.error.code, 'CONFLICT');

  // Lock preserves ledger handle so admit() returns explicit LOCKED (required by browser test driver).
  fixture.lock();
  const locked = await fixture.admit();
  assert.equal(locked.ok, false);
  assert.equal(locked.error.code, 'LOCKED');

  // D1 scoped flow on fresh profile.
  const d1Profile = await restoredFixture.create();
  assert.ok(d1Profile.length > 0);
  const scopedAdmit = await restoredFixture.admitScoped();
  assert.equal(scopedAdmit.ok, true);
  const state = await restoredFixture.ledgerState();
  assert.equal(state.schemaVersion, 2);
  assert.equal(state.entries, 1);
  assert.equal(state.tombstoned, 0);
  const scopedTomb = await restoredFixture.tombstoneScoped();
  assert.equal(scopedTomb.ok, true);
  const st = await restoredFixture.status();
  assert.equal(st.ok, true);
  assert.equal(st.value.tombstoned, true);
});

test('chat-history-browser: exposes exact 7 expected runtime exports without side effects', async () => {
  const keys = Object.keys(chatHistoryFixture).sort();
  assert.deepEqual(keys, [
    'EncryptedBackupService',
    'EncryptedVaultService',
    'IndexedDbVaultStore',
    'createDurableTradeChat',
    'createLocalNobleNostrProvider',
    'createTradeChat',
    'encodeMessage',
  ]);
  const provider = chatHistoryFixture.createLocalNobleNostrProvider();
  const alice = await provider.generate();
  const bob = await provider.generate();
  try {
    const binding = { chain: 'evm', networkId: 'local-evm', deploymentId: 'basic-v1', tradeId: 'ab'.repeat(32) };
    const encoded = chatHistoryFixture.encodeMessage({
      format: 'p2p-offramp-message',
      version: 1,
      binding,
      termsHash: binding.tradeId,
      messageId: '11'.repeat(16),
      sender: alice.publicKey,
      recipient: bob.publicKey,
      kind: 'text',
      createdAt: 100,
      body: 'synthetic chat fixture check',
    });
    assert.equal(encoded.ok, true);
  } finally {
    alice.secretKey.fill(0);
    bob.secretKey.fill(0);
  }
});
