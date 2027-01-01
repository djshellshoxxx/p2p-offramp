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
      if (value === undefined) {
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

test('g16-browser: happy path returns deeply frozen attestation and rejects malformed corpus/hex/env', async () => {
  const corpus = await buildG16Corpus();
  const snapshot = JSON.stringify(corpus);

  const result = await withSecureContext({}, () => runG16BrowserQualification(corpus));
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(result.groups), true);
  assert.equal(result.testOnly, true);
  assert.equal(result.economicPreparationAllowed, false);
  assert.equal(result.privateDetailsReturned, false);
  assert.equal(result.independentKeccakKats, 2);
  assert.equal(result.independentG16Digests, 6);
  assert.equal(result.independentG16Signatures, 4);
  assert.equal(result.retainedPrivateEncodingVectors, 2);
  assert.equal(JSON.stringify(corpus), snapshot, 'caller corpus must remain unchanged');

  // Non-secure context and unexpected wallet globals refused.
  await assert.rejects(
    () => withSecureContext({ isSecureContext: false }, () => runG16BrowserQualification(corpus)),
    /^Error: G16_BROWSER_NATIVE_CRYPTO_UNAVAILABLE$/,
  );
  await assert.rejects(
    () => withSecureContext({ ethereum: {} }, () => runG16BrowserQualification(corpus)),
    /^Error: G16_BROWSER_UNEXPECTED_WALLET$/,
  );

  // Malformed corpus refused before running loops (no vacuous passes).
  await assert.rejects(
    () => withSecureContext({}, () => runG16BrowserQualification(null)),
    /^Error: G16_BROWSER_INVALID_CORPUS$/,
  );
  const emptyKeccak = structuredClone(corpus);
  emptyKeccak.keccak.keccak256 = [];
  await assert.rejects(
    () => withSecureContext({}, () => runG16BrowserQualification(emptyKeccak)),
    /^Error: G16_BROWSER_INVALID_CORPUS$/,
  );
  const emptyPrivate = structuredClone(corpus);
  emptyPrivate.private.privateAgreements = [];
  await assert.rejects(
    () => withSecureContext({}, () => runG16BrowserQualification(emptyPrivate)),
    /^Error: G16_BROWSER_INVALID_CORPUS$/,
  );
  const mismatchDigests = structuredClone(corpus);
  mismatchDigests.nodeDigests.pop();
  await assert.rejects(
    () => withSecureContext({}, () => runG16BrowserQualification(mismatchDigests)),
    /^Error: G16_BROWSER_INVALID_CORPUS$/,
  );
  const badByte = structuredClone(corpus);
  badByte.bundles[0].acceptances[0].signature[0] = 256;
  await assert.rejects(
    () => withSecureContext({}, () => runG16BrowserQualification(badByte)),
    /^Error: G16_BROWSER_INVALID_CORPUS$/,
  );

  // Non-hex and odd-length hex in Ether Mail signature refused strictly instead of zero-coerced.
  const badHex = structuredClone(corpus);
  badHex.keccak.etherMail.signature.r = 'zz'.repeat(32);
  await assert.rejects(
    () => withSecureContext({}, () => runG16BrowserQualification(badHex)),
    /^Error: G16_BROWSER_INVALID_HEX$/,
  );
  const oddHex = structuredClone(corpus);
  oddHex.keccak.etherMail.signature.r = 'a'.repeat(63);
  await assert.rejects(
    () => withSecureContext({}, () => runG16BrowserQualification(oddHex)),
    /^Error: G16_BROWSER_INVALID_HEX$/,
  );
});

test('release-browser: happy path returns frozen attestation and rejects bad env/corpus/hex/bytes', async () => {
  const corpus = await buildReleaseCorpus();

  const result = await withSecureContext({}, () => runReleaseQualification(corpus));
  assert.equal(Object.isFrozen(result), true);
  assert.equal(result.releaseEnabled, false);
  assert.equal(result.noSigningOrWallet, true);
  assert.ok(result.assertions > 40);

  // Non-secure context & injected wallet globals refused.
  await assert.rejects(
    () => withSecureContext({ isSecureContext: false }, () => runReleaseQualification(corpus)),
    /^Error: G15_BROWSER_NATIVE_CRYPTO_UNAVAILABLE$/,
  );
  await assert.rejects(
    () => withSecureContext({ solana: {} }, () => runReleaseQualification(corpus)),
    /^Error: G15_BROWSER_UNEXPECTED_WALLET$/,
  );

  // Malformed corpus refused strictly.
  await assert.rejects(
    () => withSecureContext({}, () => runReleaseQualification(null)),
    /^Error: G15_BROWSER_INVALID_CORPUS$/,
  );
  const emptyAssets = structuredClone(corpus);
  emptyAssets.assets = [];
  await assert.rejects(
    () => withSecureContext({}, () => runReleaseQualification(emptyAssets)),
    /^Error: G15_BROWSER_INVALID_CORPUS$/,
  );
  const outOfRangeByte = structuredClone(corpus);
  outOfRangeByte.manifestBytes[0] = -1;
  await assert.rejects(
    () => withSecureContext({}, () => runReleaseQualification(outOfRangeByte)),
    /^Error: G15_BROWSER_INVALID_CORPUS$/,
  );

  // Malformed hex in publicVector refused strictly (no silent zeroing or TypeError on empty).
  for (const broken of ['', 'abc', 'zz'.repeat(32)]) {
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
  assert.equal(result.releaseEnabled, false);
  assert.equal(result.installationAllowed, false);
  assert.equal(result.locatorVerified, true);
  assert.equal(result.archiveVerified, true);
  assert.ok(result.checks >= 20);

  // Non-secure context & injected wallet globals refused.
  await assert.rejects(
    () => withSecureContext({ isSecureContext: false }, () => runLocatorQualification(corpus)),
    /^Error: LOCATOR_BROWSER_NATIVE_CRYPTO_UNAVAILABLE$/,
  );
  await assert.rejects(
    () => withSecureContext({ ethereum: {} }, () => runLocatorQualification(corpus)),
    /^Error: LOCATOR_BROWSER_UNEXPECTED_WALLET$/,
  );

  // Malformed corpus and out-of-range byte arrays refused.
  await assert.rejects(
    () => withSecureContext({}, () => runLocatorQualification(null)),
    /^Error: LOCATOR_BROWSER_INVALID_CORPUS$/,
  );
  const badBytes = structuredClone(corpus);
  badBytes.locatorBytes[0] = 300;
  await assert.rejects(
    () => withSecureContext({}, () => runLocatorQualification(badBytes)),
    /^Error: LOCATOR_BROWSER_INVALID_CORPUS$/,
  );
  const badArchive = structuredClone(corpus);
  badArchive.archive = 'not-bytes';
  await assert.rejects(
    () => withSecureContext({}, () => runLocatorQualification(badArchive)),
    /^Error: LOCATOR_BROWSER_INVALID_CORPUS$/,
  );

  // Tampered dagPb envelope fails with explicit oracle error (not raw TypeError on undefined .error/.value).
  const badDagPb = structuredClone(corpus);
  badDagPb.dagPbBytes[0] ^= 1;
  await assert.rejects(
    () => withSecureContext({}, () => runLocatorQualification(badDagPb)),
    /^Error: LOCATOR_BROWSER_ORACLE/,
  );
});

test('peer-replay-browser: import is inert in Node, factory enforces strict validation, frozen surface, and full replay/lock lifecycle', async () => {
  const mod = await import('../../../scripts/fixtures/peer-replay-browser.mjs');
  assert.equal(typeof mod.createPeerReplayFixture, 'function');
  assert.equal(typeof mod.parseHex0xBytes, 'function');
  assert.equal(globalThis.window, undefined, 'importing in Node must not touch window');

  // Strict hex parser refuses non-0x, empty, odd, non-hex, whitespace, and non-strings.
  assert.deepEqual(Array.from(mod.parseHex0xBytes('0x0aFF')), [0x0a, 0xff]);
  for (const bad of ['', '0x', '0x1', '0xzz', 'abcd', ' 0xaa', 123, null]) {
    assert.throws(() => mod.parseHex0xBytes(bad), /PEER_FIXTURE_INVALID_HEX/);
  }

  const store = new InMemoryVaultStore();
  const fixture = await mod.createPeerReplayFixture({ store, cryptoProvider: webcrypto });
  assert.equal(Object.isFrozen(fixture), true);

  // Pre-open guards throw descriptive error instead of TypeError.
  for (const op of ['admit', 'tombstone', 'admitScoped', 'tombstoneScoped', 'status', 'ledgerState', 'stored', 'export']) {
    await assert.rejects(async () => fixture[op](), /PEER_FIXTURE_NOT_OPENED/);
  }

  // Bad parameters refused.
  await assert.rejects(() => fixture.open(''), /PEER_FIXTURE_INVALID_INPUT/);
  await assert.rejects(() => fixture.open(42), /PEER_FIXTURE_INVALID_INPUT/);
  for (const badBytes of [null, [], [256], [-1], [NaN], ['a'], new Uint8Array(0)]) {
    await assert.rejects(() => fixture.restore(badBytes), /PEER_FIXTURE_INVALID_INPUT/);
  }

  const profileId = await fixture.create();
  assert.equal(typeof profileId, 'string');
  assert.ok(profileId.length > 0);

  await assert.rejects(() => fixture.admitScoped('not-digits'), /PEER_FIXTURE_INVALID_INPUT/);
  await assert.rejects(() => fixture.tombstoneScoped('-5'), /PEER_FIXTURE_INVALID_INPUT/);
  await assert.rejects(() => fixture.status('12.5'), /PEER_FIXTURE_INVALID_INPUT/);

  // Full EOA admission, duplicate, tombstone, export, restore, and lock -> LOCKED contract.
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

  const exported = await fixture.export();
  assert.ok(Array.isArray(exported) && exported.length > 0);
  const freshStore = new InMemoryVaultStore();
  const restoredFixture = await mod.createPeerReplayFixture({ store: freshStore, cryptoProvider: webcrypto });
  const restored = await restoredFixture.restore(exported);
  assert.equal(restored.sourceAbsent, true);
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
