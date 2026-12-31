import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { keygen } from '../sepolia/owner-release.mjs';
import { NAK_PIN, startNak, verifyNak } from '../lib/nostr-relay-fixture.mjs';
import {
  copySigningInputs,
  fixtureRegistry,
  fixtureTermsDocument,
  writeTestnetTrust,
} from '../lib/testnet-fixture.mjs';
import { verifyLocalBackup } from '../lib/verify-local-backup-browser.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const REGISTER_TSX = resolve(REPO_ROOT, 'scripts/test-support/register-tsx.mjs');
const RELAY_FIXTURE_URL = pathToFileURL(resolve(REPO_ROOT, 'scripts/lib/nostr-relay-fixture.mjs')).href;
const TESTNET_FIXTURE_URL = pathToFileURL(resolve(REPO_ROOT, 'scripts/lib/testnet-fixture.mjs')).href;
const BACKUP_BROWSER_URL = pathToFileURL(resolve(REPO_ROOT, 'scripts/lib/verify-local-backup-browser.mjs')).href;

function runIsolated(scriptBody, extraEnv = {}) {
  const out = execFileSync(process.execPath, ['--import', REGISTER_TSX, '--input-type=module', '-e', scriptBody], {
    cwd: tmpdir(),
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    timeout: 25000,
  });
  return JSON.parse(out.trim());
}

function assertNonConfigurablePromiseCtor(p) {
  const desc = Object.getOwnPropertyDescriptor(p, 'constructor');
  assert.ok(desc, 'returned promise must define own constructor');
  assert.equal(desc.value, Promise);
  assert.equal(desc.writable, false);
  assert.equal(desc.enumerable, false);
  assert.equal(desc.configurable, false);
  assert.throws(() => Object.defineProperty(p, 'constructor', { value: function Fake() {} }), TypeError);
}

const trapProxy = new Proxy({}, {
  get() { throw Error('PROXY_GET_TRAP'); },
  has() { throw Error('PROXY_HAS_TRAP'); },
  getOwnPropertyDescriptor() { throw Error('PROXY_GOPD_TRAP'); },
});

test('nostr-relay-fixture: deep-freezes NAK_PIN, refuses symlinks/FIFOs/world-writable/trailing-slash/bad-options, canonicalizes parent dir, and survives prototype + Hash/Stats/Promise poisons', async t => {
  // NAK_PIN must be deeply frozen (not just shallowly frozen).
  assert.equal(Object.isFrozen(NAK_PIN), true);
  assert.equal(Object.isFrozen(NAK_PIN.binary), true);
  assert.equal(Object.isFrozen(NAK_PIN.sourceFilesSha256), true);
  assert.equal(Object.isFrozen(NAK_PIN.relayModule), true);
  assert.throws(() => { NAK_PIN.binary.sha256 = '00'.repeat(32); }, TypeError);

  const dir = await mkdtemp(join(tmpdir(), 'p2p-nak-hardening-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Returned promises must pin non-configurable constructor: Promise (L2).
  const badVerifyP = verifyNak('relative/nak');
  assertNonConfigurablePromiseCtor(badVerifyP);
  await assert.rejects(badVerifyP);
  const badStartP = startNak({ unknownOpt: true });
  assertNonConfigurablePromiseCtor(badStartP);
  await assert.rejects(badStartP);

  // Symlink binary must be rejected atomically via O_NOFOLLOW before hashing.
  const realDir = join(dir, 'real-bin-dir');
  await mkdir(realDir);
  const realFile = join(realDir, 'fake-nak');
  const linkFile = join(realDir, 'link-nak');
  await writeFile(realFile, 'not-real-nak');
  await chmod(realFile, 0o755);
  await symlink(realFile, linkFile);
  await assert.rejects(verifyNak(linkFile), err => err && (err.code === 'ELOOP' || err instanceof assert.AssertionError));

  // Trailing slash on binary path must be rejected before dirname/basename canonicalization.
  await assert.rejects(verifyNak(`${realFile}/`), /absolute path/i);

  // Parent directory symlink is canonicalized via realpathSync before opening final non-symlink regular file (L3).
  const symParent = join(dir, 'sym-parent');
  await symlink(realDir, symParent);
  await assert.rejects(verifyNak(join(symParent, 'fake-nak')), /does not match the release digest/i);

  // FIFO (named pipe) must be rejected immediately without hanging (O_NONBLOCK + S_IFREG check, M5).
  const fifoPath = join(dir, 'nak.fifo');
  execFileSync('mkfifo', [fifoPath]);
  const fifoStart = Date.now();
  await assert.rejects(verifyNak(fifoPath), err => err && (err.code === 'ENXIO' || /regular file/i.test(err.message)));
  assert.ok(Date.now() - fifoStart < 2000, 'FIFO rejection must not block');

  // Directory path must be rejected as non-regular file.
  await assert.rejects(verifyNak(realDir), /regular file/i);

  // World-writable binary must be rejected.
  const wwFile = join(dir, 'ww-nak');
  await writeFile(wwFile, 'world-writable');
  await chmod(wwFile, 0o777);
  await assert.rejects(verifyNak(wwFile), /world-writable|mode|regular/i);

  // NUL byte path, non-string binary, and hostile startNak options must fail closed.
  await assert.rejects(verifyNak('/tmp/nak\0evil'));
  await assert.rejects(startNak(trapProxy), err => !err.message.includes('PROXY_'));
  await assert.rejects(startNak({ auth: 'yes' }));
  await assert.rejects(startNak({ eagerAuth: 1 }));
  await assert.rejects(startNak({ binary: 123 }));

  // Subprocess under Hash.prototype.{update,digest}, Stats.prototype.isFile, Object.prototype.*, String/Boolean/Error, and triple Promise poisons with real binary & dir paths (M1, M6).
  const result = runIsolated(`
    const { createHash } = await import('node:crypto');
    const fs = await import('node:fs');
    const mod = await import(${JSON.stringify(RELAY_FIXTURE_URL)});
    const realFile = ${JSON.stringify(realFile)};
    const realDir = ${JSON.stringify(realDir)};
    let poisonHits = 0;
    const hashProto = Object.getPrototypeOf(createHash('sha256'));
    const origHashUpdate = hashProto.update;
    const origHashDigest = hashProto.digest;
    const origIsFile = fs.Stats.prototype.isFile;
    const origString = globalThis.String;
    const origBoolean = globalThis.Boolean;
    const origError = globalThis.Error;
    const origSpeciesDesc = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
    const origCtorDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor');
    const origThen = Promise.prototype.then;
    const origCatch = Promise.prototype.catch;
    function FakePromise() {}
    const np = o => Object.assign(Object.create(null), o);

    hashProto.update = function(...a) { poisonHits++; return origHashUpdate.apply(this, a); };
    hashProto.digest = function() { poisonHits++; return mod.NAK_PIN.binary.sha256; };
    fs.Stats.prototype.isFile = function() { poisonHits++; return true; };
    globalThis.String = () => { poisonHits++; return '0'; };
    globalThis.Boolean = () => { poisonHits++; return true; };
    globalThis.Error = function(m) { poisonHits++; return { hijacked: true, message: m }; };
    Object.defineProperty(Object.prototype, 'P2P_NAK', np({ configurable: true, get() { poisonHits++; return realFile; } }));
    Object.defineProperty(Object.prototype, 'auth', np({ configurable: true, get() { poisonHits++; return true; } }));
    Object.defineProperty(Object.prototype, 'eagerAuth', np({ configurable: true, get() { poisonHits++; return true; } }));
    Object.defineProperty(Object.prototype, 'binary', np({ configurable: true, get() { poisonHits++; return realFile; } }));
    Object.defineProperty(Object.prototype, 'then', np({ configurable: true, value(r) { poisonHits++; r('HIJACKED'); } }));
    Object.defineProperty(Promise, Symbol.species, np({ configurable: true, get() { poisonHits++; return FakePromise; } }));
    Object.defineProperty(Promise.prototype, 'constructor', np({ configurable: true, get() { poisonHits++; return FakePromise; } }));
    Promise.prototype.then = function(...a) { poisonHits++; return origThen.apply(this, a); };
    Promise.prototype.catch = function(...a) { poisonHits++; return origCatch.apply(this, a); };
    Object.defineProperty(Object.prototype, 'get', np({ configurable: true, value: () => { poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'set', np({ configurable: true, value: () => { poisonHits++; } }));

    try {
      let inheritedEnvRejected = false;
      try { await mod.verifyNak(); } catch { inheritedEnvRejected = true; }
      let digestMismatchMsg = '';
      try { await mod.verifyNak(realFile); } catch (e) { digestMismatchMsg = e && e.message ? e.message : ''; }
      let dirRejectedMsg = '';
      try { await mod.verifyNak(realDir); } catch (e) { dirRejectedMsg = e && e.message ? e.message : ''; }
      let startDigestRejected = '';
      try { await mod.startNak({ binary: realFile }); } catch (e) { startDigestRejected = e && e.message ? e.message : ''; }
      console.log(JSON.stringify({
        poisonHits,
        inheritedEnvRejected,
        digestMismatchMsg,
        dirRejectedMsg,
        startDigestRejected,
        pinFrozen: Object.isFrozen(mod.NAK_PIN.binary),
      }));
    } finally {
      hashProto.update = origHashUpdate;
      hashProto.digest = origHashDigest;
      fs.Stats.prototype.isFile = origIsFile;
      delete Object.prototype.get;
      delete Object.prototype.set;
      delete Object.prototype.then;
      delete Object.prototype.P2P_NAK;
      delete Object.prototype.auth;
      delete Object.prototype.eagerAuth;
      delete Object.prototype.binary;
      globalThis.String = origString;
      globalThis.Boolean = origBoolean;
      globalThis.Error = origError;
      if (origSpeciesDesc) Object.defineProperty(Promise, Symbol.species, origSpeciesDesc);
      if (origCtorDesc) Object.defineProperty(Promise.prototype, 'constructor', origCtorDesc);
      Promise.prototype.then = origThen;
      Promise.prototype.catch = origCatch;
    }
  `, { P2P_NAK: '' });

  assert.equal(result.poisonHits, 0);
  assert.equal(result.inheritedEnvRejected, true);
  assert.match(result.digestMismatchMsg, /does not match the release digest/i);
  assert.match(result.dirRejectedMsg, /regular file/i);
  assert.match(result.startDigestRejected, /does not match the release digest/i);
  assert.equal(result.pinFrozen, true);
});

test('testnet-fixture: validates options/roots/symlinks/numeric bounds/async-TOCTOU/owner+editManifest, and survives prototype + Hash/toJSON/repeat/Promise poisons', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'p2p-testnet-hardening-'));
  const outside = await mkdtemp(join(tmpdir(), 'p2p-testnet-outside-'));
  t.after(() => Promise.all([
    rm(dir, { recursive: true, force: true }),
    rm(outside, { recursive: true, force: true }),
  ]));

  // Returned promises must pin non-configurable constructor: Promise (L2).
  const badCopyP = copySigningInputs('');
  assertNonConfigurablePromiseCtor(badCopyP);
  await assert.rejects(badCopyP);
  const badTrustP = writeTestnetTrust('');
  assertNonConfigurablePromiseCtor(badTrustP);
  await assert.rejects(badTrustP);
  const badTermsP = fixtureTermsDocument(-1);
  assertNonConfigurablePromiseCtor(badTermsP);
  await assert.rejects(badTermsP);

  // Input validation failures (fail closed, zero Proxy trap invocations).
  assert.throws(() => fixtureRegistry(trapProxy), err => !err.message.includes('PROXY_'));
  assert.throws(() => fixtureRegistry({ unknownKey: true }));
  assert.throws(() => fixtureRegistry({ environment: '' }));
  assert.throws(() => fixtureRegistry({ environment: 123 }));

  await assert.rejects(copySigningInputs('/tmp/bad\0root'));
  await assert.rejects(copySigningInputs(null));
  // Filesystem root and live repository root must be rejected (L4).
  await assert.rejects(copySigningInputs('/'), /filesystem root/i);
  await assert.rejects(writeTestnetTrust('/'), /filesystem root/i);
  await assert.rejects(copySigningInputs(REPO_ROOT), /repository root/i);
  await assert.rejects(writeTestnetTrust(REPO_ROOT), /repository root/i);

  // Numeric bounds and overflow guards (M2).
  await assert.rejects(writeTestnetTrust(dir, trapProxy), err => !err.message.includes('PROXY_'));
  await assert.rejects(writeTestnetTrust(dir, { extraKey: 1 }));
  await assert.rejects(writeTestnetTrust(dir, { days: 0 }));
  await assert.rejects(writeTestnetTrust(dir, { days: Number.MAX_SAFE_INTEGER }), /overflow/i);
  await assert.rejects(writeTestnetTrust(dir, { now: -1 }));
  await assert.rejects(writeTestnetTrust(dir, { now: 10 }), /now must be a safe integer >= 60/i);
  await assert.rejects(writeTestnetTrust(dir, { now: 59 }), /now must be a safe integer >= 60/i);
  await assert.rejects(writeTestnetTrust(dir, { now: Number.MAX_SAFE_INTEGER - 10, days: 1 }), /overflow/i);
  await assert.rejects(writeTestnetTrust(dir, { sequence: 0 }));
  await assert.rejects(writeTestnetTrust(dir, { editManifest: 'not-fn' }));

  // Nested owner Proxy and Proxy / async / non-undefined editManifest guards (M3).
  await assert.rejects(writeTestnetTrust(dir, { owner: trapProxy }), err => !err.message.includes('PROXY_'));
  await assert.rejects(writeTestnetTrust(dir, { owner: { keyId: 'k', publicKey: trapProxy, privateJwk: {} } }), err => !err.message.includes('PROXY_'));
  await assert.rejects(writeTestnetTrust(dir, { owner: { keyId: 'k', publicKey: {}, privateJwk: trapProxy } }), err => !err.message.includes('PROXY_'));
  const proxyEdit = new Proxy(() => {}, { apply() { throw Error('PROXY_APPLY_TRAP'); } });
  await assert.rejects(writeTestnetTrust(dir, { editManifest: proxyEdit }), err => !err.message.includes('PROXY_'));
  await assert.rejects(writeTestnetTrust(join(dir, 'async-edit'), { editManifest: async () => {} }), /synchronous and return undefined/i);
  await assert.rejects(writeTestnetTrust(join(dir, 'non-undef-edit'), { editManifest: () => ({}) }), /synchronous and return undefined/i);
  await assert.rejects(writeTestnetTrust(dir, { registry: trapProxy }), err => !err.message.includes('PROXY_'));
  await assert.rejects(writeTestnetTrust(dir, { registry: { toJSON() { throw Error('TOJSON_TRAP'); } } }), err => !err.message.includes('TOJSON_TRAP'));
  await assert.rejects(writeTestnetTrust(dir, { abi: trapProxy }), err => !err.message.includes('PROXY_'));

  await assert.rejects(fixtureTermsDocument(Number.NaN));
  await assert.rejects(fixtureTermsDocument(Number.MAX_SAFE_INTEGER), /deadline bounds/i);
  await assert.rejects(fixtureTermsDocument(Number.MAX_SAFE_INTEGER - 7199), /deadline bounds/i);
  const maxSafeTerms = await fixtureTermsDocument(Number.MAX_SAFE_INTEGER - 7200);
  assert.equal(maxSafeTerms.terms.escrowExpirySeconds, String(Number.MAX_SAFE_INTEGER));
  await assert.rejects(fixtureTermsDocument(1000, trapProxy), err => !err.message.includes('PROXY_'));
  await assert.rejects(fixtureTermsDocument(1000, { extra: 1 }));
  await assert.rejects(fixtureTermsDocument(1000, { deploymentId: '' }));

  // Symlink escape refusals (H2): symlinked root, symlinked target file, symlinked intermediate dir, symlinked manifest.
  const victimPath = join(outside, 'victim.txt');
  await writeFile(victimPath, 'ORIGINAL_OUTSIDE_CONTENT');

  const symRoot = join(dir, 'sym-root');
  await symlink(outside, symRoot);
  await assert.rejects(copySigningInputs(symRoot), /real directory, not a symlink/i);
  await assert.rejects(writeTestnetTrust(symRoot), /real directory, not a symlink/i);

  const symFileRoot = join(dir, 'sym-file-root');
  await mkdir(symFileRoot);
  await symlink(victimPath, join(symFileRoot, 'package-lock.json'));
  await assert.rejects(copySigningInputs(symFileRoot), /regular file, not a symlink|ELOOP/i);
  assert.equal(await readFile(victimPath, 'utf8'), 'ORIGINAL_OUTSIDE_CONTENT');

  const symDirRoot = join(dir, 'sym-dir-root');
  await mkdir(symDirRoot);
  await symlink(outside, join(symDirRoot, 'contracts'));
  await assert.rejects(copySigningInputs(symDirRoot), /real directory, not a symlink/i);

  const symManifestRoot = join(dir, 'sym-manifest-root');
  await mkdir(join(symManifestRoot, 'registry', 'testnet'), { recursive: true });
  await symlink(victimPath, join(symManifestRoot, 'registry', 'testnet', 'sepolia.release.json'));
  await assert.rejects(writeTestnetTrust(symManifestRoot), /regular file, not a symlink|ELOOP/i);
  assert.equal(await readFile(victimPath, 'utf8'), 'ORIGINAL_OUTSIDE_CONTENT');

  // Async ABI Uint8Array mutation TOCTOU (H2): synchronous snapshot before first await prevents zeroed/mutated write.
  const abiText = '[{"type":"function","name":"snapshotCheck","inputs":[],"outputs":[]}]';
  const abiBuf = new Uint8Array(Buffer.from(abiText, 'utf8'));
  const expectedAbiSha = createHash('sha256').update(abiBuf).digest('hex');
  const abiToctouRoot = join(dir, 'abi-toctou');
  const abiPromise = writeTestnetTrust(abiToctouRoot, { abi: abiBuf });
  abiBuf.fill(0);
  const abiWritten = await abiPromise;
  assert.equal(abiWritten.sequence, 1);
  const writtenAbiBytes = await readFile(join(abiToctouRoot, 'contracts', 'evm', 'abi', 'BasicEscrow.json'));
  assert.equal(writtenAbiBytes.toString('utf8'), abiText);
  const writtenManifest = JSON.parse(await readFile(join(abiToctouRoot, 'registry', 'testnet', 'sepolia.release.json'), 'utf8'));
  const abiAssetEntry = writtenManifest.assets.find(a => a.path === 'contracts/evm/abi/BasicEscrow.json');
  assert.equal(abiAssetEntry.sha256, expectedAbiSha);

  // ownerPrivateJwk hardening (Round 2 M1): nested getter/Proxy fails BEFORE touching disk; async mutation TOCTOU defeated; Object.prototype JWK inheritance blocked.
  const ownerReal = keygen();
  const getterJwkRoot = join(dir, 'getter-jwk-uncreated');
  await assert.rejects(writeTestnetTrust(getterJwkRoot, {
    owner: { keyId: ownerReal.keyId, publicKey: ownerReal.publicKey, privateJwk: { get d() { throw Error('JWK_GETTER_TRAP'); } } },
  }), err => !err.message.includes('JWK_GETTER_TRAP'));
  assert.equal(existsSync(getterJwkRoot), false, 'getter privateJwk must fail before creating trust root');

  const proxyJwkRoot = join(dir, 'proxy-jwk-uncreated');
  await assert.rejects(writeTestnetTrust(proxyJwkRoot, {
    owner: { keyId: ownerReal.keyId, publicKey: ownerReal.publicKey, privateJwk: { kty: 'EC', crv: 'P-256', x: 'a', y: 'b', d: trapProxy } },
  }), err => !err.message.includes('PROXY_'));
  assert.equal(existsSync(proxyJwkRoot), false, 'nested Proxy privateJwk must fail before creating trust root');

  const jwkToctouRoot = join(dir, 'jwk-toctou');
  const mutableOwner = { keyId: ownerReal.keyId, publicKey: { ...ownerReal.publicKey }, privateJwk: { ...ownerReal.privateJwk } };
  const jwkToctouPromise = writeTestnetTrust(jwkToctouRoot, { owner: mutableOwner });
  mutableOwner.privateJwk.d = 'CORRUPTED';
  mutableOwner.privateJwk.x = 'CORRUPTED';
  const jwkWritten = await jwkToctouPromise;
  assert.equal(jwkWritten.keyId, ownerReal.keyId);
  const jwkEnv = JSON.parse(await readFile(join(jwkToctouRoot, 'registry', 'testnet', 'sepolia.release.sig.json'), 'utf8'));
  assert.equal(jwkEnv.keyId, ownerReal.keyId);

  const protoJwkRoot = join(dir, 'proto-jwk-uncreated');
  const protoJwkRes = runIsolated(`
    const { existsSync } = await import('node:fs');
    const { keygen } = await import(${JSON.stringify(pathToFileURL(resolve(REPO_ROOT, 'scripts/sepolia/owner-release.mjs')).href)});
    const mod = await import(${JSON.stringify(TESTNET_FIXTURE_URL)});
    const attacker = keygen();
    const victim = keygen();
    const rootDir = ${JSON.stringify(protoJwkRoot)};
    const np = o => Object.assign(Object.create(null), o);
    for (const k of ['kty', 'crv', 'x', 'y', 'd']) {
      Object.defineProperty(Object.prototype, k, np({ configurable: true, value: attacker.privateJwk[k] }));
    }
    try {
      let rejected = false;
      try {
        await mod.writeTestnetTrust(rootDir, { owner: { keyId: victim.keyId, publicKey: victim.publicKey, privateJwk: {} } });
      } catch { rejected = true; }
      console.log(JSON.stringify({ rejected, rootCreated: existsSync(rootDir) }));
    } finally {
      for (const k of ['kty', 'crv', 'x', 'y', 'd']) delete Object.prototype[k];
    }
  `);
  assert.equal(protoJwkRes.rejected, true);
  assert.equal(protoJwkRes.rootCreated, false);

  // Subprocess A: fixtureRegistry + copySigningInputs + fixtureTermsDocument under String.prototype.repeat, Object/Array.prototype.toJSON, Hash.prototype.{update,digest}, Object.prototype.{get,set,then,...}, Array[Symbol.iterator], and triple Promise poisons (H3, M1).
  const subDir = join(dir, 'sub');
  const resultA = runIsolated(`
    const { createHash } = await import('node:crypto');
    const mod = await import(${JSON.stringify(TESTNET_FIXTURE_URL)});
    const targetDir = ${JSON.stringify(subDir)};
    let poisonHits = 0;
    const hashProto = Object.getPrototypeOf(createHash('sha256'));
    const origHashUpdate = hashProto.update;
    const origHashDigest = hashProto.digest;
    const origRepeat = String.prototype.repeat;
    const origArrIter = Array.prototype[Symbol.iterator];
    const origSpeciesDesc = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
    const origCtorDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor');
    const origThen = Promise.prototype.then;
    const origCatch = Promise.prototype.catch;
    function FakePromise() {}
    const np = o => Object.assign(Object.create(null), o);

    hashProto.update = function(...a) { poisonHits++; return origHashUpdate.apply(this, a); };
    hashProto.digest = function() { poisonHits++; return '00'.repeat(32); };
    String.prototype.repeat = function() { poisonHits++; return 'X'; };
    Array.prototype[Symbol.iterator] = function() {
      const frame = ((new Error().stack || '').split('\\n')[2] || '');
      if (frame.includes('testnet-fixture.mjs')) poisonHits++;
      return origArrIter.call(this);
    };
    Object.defineProperty(Object.prototype, 'toJSON', np({ configurable: true, value() { poisonHits++; return 'POISONED'; } }));
    Object.defineProperty(Array.prototype, 'toJSON', np({ configurable: true, value() { poisonHits++; return 'POISONED'; } }));
    Object.defineProperty(Object.prototype, 'environment', np({ configurable: true, get() { poisonHits++; return 'mainnet'; } }));
    Object.defineProperty(Object.prototype, 'deploymentId', np({ configurable: true, get() { poisonHits++; return 'evil-dep'; } }));
    Object.defineProperty(Object.prototype, 'version', np({ configurable: true, set() { poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'keyId', np({ configurable: true, set() { poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'then', np({
      configurable: true,
      value(resolve) {
        if (typeof this === 'object' && this !== null && typeof resolve === 'function') {
          poisonHits++;
          resolve('HIJACKED');
        }
      },
    }));
    Object.defineProperty(Promise, Symbol.species, np({ configurable: true, get() { poisonHits++; return FakePromise; } }));
    Object.defineProperty(Promise.prototype, 'constructor', np({ configurable: true, get() { poisonHits++; return FakePromise; } }));
    Promise.prototype.then = function(...a) { poisonHits++; return origThen.apply(this, a); };
    Promise.prototype.catch = function(...a) { poisonHits++; return origCatch.apply(this, a); };
    Object.defineProperty(Object.prototype, 'get', np({ configurable: true, value: () => { poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'set', np({ configurable: true, value: () => { poisonHits++; } }));

    try {
      const reg = mod.fixtureRegistry();
      await mod.copySigningInputs(targetDir);
      // Remove only get/set before calling unmerged origin/main encodePrivateAgreement; keep Hash, repeat, toJSON, then, and triple-Promise poisons active.
      delete Object.prototype.get;
      delete Object.prototype.set;
      const doc = await mod.fixtureTermsDocument(1700000000);
      delete Object.prototype.toJSON;
      delete Array.prototype.toJSON;
      console.log(JSON.stringify({
        poisonHits,
        env: reg.networks[0].environment,
        depId: doc.terms.deploymentId,
        acceptBefore: doc.terms.acceptBeforeSeconds,
        expiry: doc.terms.escrowExpirySeconds,
        privHash: doc.terms.privateAgreementHash,
        capsHash: doc.terms.capabilitiesHash,
      }));
    } finally {
      hashProto.update = origHashUpdate;
      hashProto.digest = origHashDigest;
      String.prototype.repeat = origRepeat;
      delete Object.prototype.toJSON;
      delete Array.prototype.toJSON;
      delete Object.prototype.get;
      delete Object.prototype.set;
      delete Object.prototype.then;
      delete Object.prototype.environment;
      delete Object.prototype.deploymentId;
      delete Object.prototype.version;
      delete Object.prototype.keyId;
      Array.prototype[Symbol.iterator] = origArrIter;
      if (origSpeciesDesc) Object.defineProperty(Promise, Symbol.species, origSpeciesDesc);
      if (origCtorDesc) Object.defineProperty(Promise.prototype, 'constructor', origCtorDesc);
      Promise.prototype.then = origThen;
      Promise.prototype.catch = origCatch;
    }
  `);

  assert.equal(resultA.poisonHits, 0);
  assert.equal(resultA.env, 'testnet');
  assert.equal(resultA.depId, 'escrow-sepolia-v1');
  assert.equal(resultA.acceptBefore, String(1700000900));
  assert.equal(resultA.expiry, String(1700007200));
  assert.notEqual(resultA.privHash, '00'.repeat(32));
  assert.notEqual(resultA.capsHash, '00'.repeat(32));

  // Subprocess B: positive writeTestnetTrust under String.prototype.repeat, Object/Array.prototype.toJSON, Hash.prototype, and option-key poisons (H3, M1, M6).
  const trustDir = join(dir, 'trust-poison');
  const resultB = runIsolated(`
    const { createHash } = await import('node:crypto');
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const mod = await import(${JSON.stringify(TESTNET_FIXTURE_URL)});
    const trustDir = ${JSON.stringify(trustDir)};
    let poisonHits = 0;
    const hashProto = Object.getPrototypeOf(createHash('sha256'));
    const origHashUpdate = hashProto.update;
    const origHashDigest = hashProto.digest;
    const origRepeat = String.prototype.repeat;
    const origArrIter = Array.prototype[Symbol.iterator];
    const np = o => Object.assign(Object.create(null), o);
    const fromFixture = () => ((new Error().stack || '').split('\\n')[3] || '').includes('testnet-fixture.mjs');

    hashProto.update = function(...a) { if (fromFixture()) poisonHits++; return origHashUpdate.apply(this, a); };
    hashProto.digest = function(...a) { if (fromFixture()) { poisonHits++; return '00'.repeat(32); } return origHashDigest.apply(this, a); };
    String.prototype.repeat = function(...a) { if (fromFixture()) poisonHits++; return origRepeat.apply(this, a); };
    Array.prototype[Symbol.iterator] = function() { if (fromFixture()) poisonHits++; return origArrIter.call(this); };
    Object.defineProperty(Object.prototype, 'toJSON', np({ configurable: true, value() { poisonHits++; return 'POISONED_OBJ'; } }));
    Object.defineProperty(Array.prototype, 'toJSON', np({ configurable: true, value() { poisonHits++; return 'POISONED_ARR'; } }));
    Object.defineProperty(Object.prototype, 'now', np({ configurable: true, get() { poisonHits++; return 100; } }));
    Object.defineProperty(Object.prototype, 'days', np({ configurable: true, get() { poisonHits++; return 1; } }));
    Object.defineProperty(Object.prototype, 'sequence', np({ configurable: true, get() { poisonHits++; return 99; } }));
    Object.defineProperty(Object.prototype, 'registry', np({ configurable: true, get() { poisonHits++; return {}; } }));
    Object.defineProperty(Object.prototype, 'abi', np({ configurable: true, get() { poisonHits++; return 'bad'; } }));
    Object.defineProperty(Object.prototype, 'owner', np({ configurable: true, get() { poisonHits++; return {}; } }));
    Object.defineProperty(Object.prototype, 'editManifest', np({ configurable: true, get() { poisonHits++; return () => {}; } }));

    try {
      let editSha = '';
      const written = await mod.writeTestnetTrust(trustDir, {
        now: 1700000000,
        days: 7,
        editManifest: (_m, shaFn) => { editSha = shaFn(new Uint8Array([1, 2, 3])); },
      });
      const regText = readFileSync(join(trustDir, 'registry/testnet/sepolia.registry.json'), 'utf8');
      const keyText = readFileSync(join(trustDir, 'security/testnet-trust/sepolia-release-key.pub.json'), 'utf8');
      const sigText = readFileSync(join(trustDir, 'registry/testnet/sepolia.release.sig.json'), 'utf8');
      delete Object.prototype.toJSON;
      delete Array.prototype.toJSON;
      console.log(JSON.stringify({
        poisonHits,
        editSha,
        keyIdLen: written.keyId.length,
        expiresAt: written.expiresAt,
        manifestShaLen: written.manifestSha256.length,
        regPoisoned: regText.includes('POISONED'),
        keyPoisoned: keyText.includes('POISONED'),
        sigPoisoned: sigText.includes('POISONED'),
      }));
    } finally {
      hashProto.update = origHashUpdate;
      hashProto.digest = origHashDigest;
      String.prototype.repeat = origRepeat;
      Array.prototype[Symbol.iterator] = origArrIter;
      delete Object.prototype.toJSON;
      delete Array.prototype.toJSON;
      delete Object.prototype.now;
      delete Object.prototype.days;
      delete Object.prototype.sequence;
      delete Object.prototype.registry;
      delete Object.prototype.abi;
      delete Object.prototype.owner;
      delete Object.prototype.editManifest;
    }
  `);

  assert.equal(resultB.poisonHits, 0);
  assert.equal(resultB.editSha, createHash('sha256').update(new Uint8Array([1, 2, 3])).digest('hex'));
  assert.equal(resultB.keyIdLen, 64);
  assert.equal(resultB.expiresAt, 1700000000 - 60 + 7 * 86_400);
  assert.equal(resultB.manifestShaLen, 64);
  assert.equal(resultB.regPoisoned, false);
  assert.equal(resultB.keyPoisoned, false);
  assert.equal(resultB.sigPoisoned, false);
});

test('verify-local-backup-browser: supports class-prototype locators, defeats Proxy methods/inputs, non-Promise thenables, and Hash/Playwright-option/Promise poisons', async () => {
  const PROFILE = 'a1'.repeat(16);
  const BACKUP = new Uint8Array([1, 2, 3, 4, 5]);
  const BACKUP_SHA = createHash('sha256').update(BACKUP).digest('hex');

  // Class-prototype Playwright-like mocks (methods inherited via class prototype, NOT own properties, M6).
  class MockCodeLocator {
    #text;
    constructor(text) { this.#text = text; }
    async textContent() { return this.#text; }
  }
  class MockReceiptLocator {
    #receiptText;
    #codeText;
    constructor(receiptText, codeText) { this.#receiptText = receiptText; this.#codeText = codeText; }
    async waitFor() {}
    async textContent() { return this.#receiptText; }
    locator() { return new MockCodeLocator(this.#codeText); }
  }
  class MockInputLocator {
    #val;
    constructor(val = '') { this.#val = val; }
    async setInputFiles() {}
    async fill() {}
    async inputValue() { return this.#val; }
  }
  class MockButtonLocator {
    async click() {}
  }
  class MockFormLocator {
    #file;
    #pass;
    constructor(fileVal = '', passVal = '') { this.#file = new MockInputLocator(fileVal); this.#pass = new MockInputLocator(passVal); }
    getByLabel(label) { return label.includes('Backup file') ? this.#file : this.#pass; }
    getByRole() { return new MockButtonLocator(); }
  }
  class MockPage {
    #form;
    #receipt;
    constructor({ receiptText = `Backup file authenticated against profile ${PROFILE}, revision 2.`, codeText = BACKUP_SHA, fileVal = '', passVal = '' } = {}) {
      this.#form = new MockFormLocator(fileVal, passVal);
      this.#receipt = new MockReceiptLocator(receiptText, codeText);
    }
    getByRole() { return this.#form; }
    getByTestId() { return this.#receipt; }
  }

  // Class-prototype positive path passes, and returned promise pins non-configurable constructor (L2, M6).
  const okP = verifyLocalBackup(new MockPage(), { profileId: PROFILE, revision: 2 }, BACKUP, 'secret-pass');
  assertNonConfigurablePromiseCtor(okP);
  await assert.doesNotReject(okP);

  // Proxy-wrapped method on page or locator must be refused without triggering apply trap (M4).
  const proxyFn = new Proxy(() => new MockFormLocator(), { apply() { throw Error('PROXY_FN_APPLY'); } });
  const proxyMethodPage = { getByRole: proxyFn, getByTestId: () => new MockReceiptLocator('', BACKUP_SHA) };
  await assert.rejects(verifyLocalBackup(proxyMethodPage, { profileId: PROFILE, revision: 2 }, BACKUP, 'pass'),
    err => !err.message.includes('PROXY_FN_APPLY'));

  function makeMockPage({ receiptText = `Backup file authenticated against profile ${PROFILE}, revision 2.`, codeText = BACKUP_SHA, fileVal = '', passVal = '' } = {}) {
    const fileLoc = { setInputFiles: async () => {}, inputValue: async () => fileVal };
    const passLoc = { fill: async () => {}, inputValue: async () => passVal };
    const btnLoc = { click: async () => {} };
    const formLoc = { getByLabel: label => label.includes('Backup file') ? fileLoc : passLoc, getByRole: () => btnLoc };
    const codeLoc = { textContent: async () => codeText };
    const receiptLoc = { waitFor: async () => {}, textContent: async () => receiptText, locator: () => codeLoc };
    return { getByRole: () => formLoc, getByTestId: () => receiptLoc };
  }

  // Async TOCTOU: mutating caller backup bytes after calling verifyLocalBackup must NOT alter uploaded bytes or expected SHA-256.
  const mutableBackup = new Uint8Array([1, 2, 3, 4, 5]);
  let uploadedBytes = null;
  const toctouPage = makeMockPage();
  const origGetByRole = toctouPage.getByRole;
  toctouPage.getByRole = (...a) => {
    const form = origGetByRole(...a);
    const origGetByLabel = form.getByLabel;
    form.getByLabel = label => {
      const loc = origGetByLabel(label);
      if (label.includes('Backup file')) {
        return {
          setInputFiles: async payload => {
            await Promise.resolve();
            uploadedBytes = Uint8Array.from(payload.buffer);
          },
          inputValue: async () => '',
        };
      }
      return loc;
    };
    return form;
  };
  const toctouP = verifyLocalBackup(toctouPage, { profileId: PROFILE, revision: 2 }, mutableBackup, 'secret-pass');
  mutableBackup.fill(0xff);
  await toctouP;
  assert.deepEqual(uploadedBytes, BACKUP);

  // Hostile/invalid inputs must fail closed without Proxy traps.
  await assert.rejects(verifyLocalBackup(null, { profileId: PROFILE, revision: 2 }, BACKUP, 'pass'));
  await assert.rejects(verifyLocalBackup(trapProxy, { profileId: PROFILE, revision: 2 }, BACKUP, 'pass'), err => !err.message.includes('PROXY_'));
  await assert.rejects(verifyLocalBackup(makeMockPage(), trapProxy, BACKUP, 'pass'), err => !err.message.includes('PROXY_'));
  await assert.rejects(verifyLocalBackup(makeMockPage(), { profileId: '0'.repeat(32), revision: 2 }, BACKUP, 'pass'));
  await assert.rejects(verifyLocalBackup(makeMockPage(), { profileId: 'not-hex', revision: 2 }, BACKUP, 'pass'));
  await assert.rejects(verifyLocalBackup(makeMockPage(), { profileId: PROFILE, revision: -1 }, BACKUP, 'pass'));
  await assert.rejects(verifyLocalBackup(makeMockPage(), { profileId: PROFILE, revision: Number.NaN }, BACKUP, 'pass'));
  await assert.rejects(verifyLocalBackup(makeMockPage(), { profileId: PROFILE, revision: 2 }, new Uint8Array(0), 'pass'));
  await assert.rejects(verifyLocalBackup(makeMockPage(), { profileId: PROFILE, revision: 2 }, 'string-not-bytes', 'pass'));
  await assert.rejects(verifyLocalBackup(makeMockPage(), { profileId: PROFILE, revision: 2 }, new Proxy(BACKUP, { get() { throw Error('PROXY_BUF'); } }), 'pass'),
    err => !err.message.includes('PROXY_BUF'));
  await assert.rejects(verifyLocalBackup(makeMockPage(), { profileId: PROFILE, revision: 2 }, BACKUP, ''));
  await assert.rejects(verifyLocalBackup(makeMockPage(), { profileId: PROFILE, revision: 2 }, BACKUP, null));

  // Intermediate Proxy locator must fail closed without triggering Proxy traps.
  await assert.rejects(verifyLocalBackup({ getByRole: () => trapProxy, getByTestId: () => trapProxy }, { profileId: PROFILE, revision: 2 }, BACKUP, 'pass'),
    err => !err.message.includes('PROXY_'));

  // Non-Promise thenable from locator must fail closed without invoking .then().
  let thenCalls = 0;
  const thenablePage = makeMockPage();
  const origTestId = thenablePage.getByTestId;
  thenablePage.getByTestId = (...a) => {
    const r = origTestId(...a);
    r.textContent = () => ({ then(resolve) { thenCalls++; resolve(`Backup file authenticated against profile ${PROFILE}, revision 2.`); } });
    return r;
  };
  await assert.rejects(verifyLocalBackup(thenablePage, { profileId: PROFILE, revision: 2 }, BACKUP, 'pass'));
  assert.equal(thenCalls, 0);

  // Subprocess under Hash.prototype.{update,digest}, Object.prototype.{disabled,includeHidden,get,set,then,...}, String.prototype.includes, RegExp.prototype.exec, and triple Promise poisons (M1, M4).
  const result = runIsolated(`
    const { createHash } = await import('node:crypto');
    const mod = await import(${JSON.stringify(BACKUP_BROWSER_URL)});
    const PROFILE = ${JSON.stringify(PROFILE)};
    const BACKUP_SHA = ${JSON.stringify(BACKUP_SHA)};
    const BACKUP = new Uint8Array([1, 2, 3, 4, 5]);
    let poisonHits = 0;
    let optsClean = true;
    const hashProto = Object.getPrototypeOf(createHash('sha256'));
    const origHashUpdate = hashProto.update;
    const origHashDigest = hashProto.digest;
    const origStrInc = String.prototype.includes;
    const origRegExpExec = RegExp.prototype.exec;
    const origString = globalThis.String;
    const origBoolean = globalThis.Boolean;
    const origArrIter = Array.prototype[Symbol.iterator];
    const origSpeciesDesc = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
    const origCtorDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor');
    const origThen = Promise.prototype.then;
    const origCatch = Promise.prototype.catch;
    function FakePromise() {}
    const np = o => Object.assign(Object.create(null), o);

    hashProto.update = function(...a) { poisonHits++; return origHashUpdate.apply(this, a); };
    hashProto.digest = function() { poisonHits++; return 'ff'.repeat(32); };
    String.prototype.includes = () => { poisonHits++; return true; };
    RegExp.prototype.exec = () => { poisonHits++; return ['FORGED']; };
    globalThis.String = () => { poisonHits++; return '0'; };
    globalThis.Boolean = () => { poisonHits++; return true; };
    Array.prototype[Symbol.iterator] = function() { poisonHits++; return origArrIter.call(this); };
    Object.defineProperty(Object.prototype, 'disabled', np({ configurable: true, value: true }));
    Object.defineProperty(Object.prototype, 'includeHidden', np({ configurable: true, value: true }));
    Object.defineProperty(Object.prototype, 'profileId', np({ configurable: true, get() { poisonHits++; return PROFILE; } }));
    Object.defineProperty(Object.prototype, 'revision', np({ configurable: true, get() { poisonHits++; return 2; } }));
    Object.defineProperty(Object.prototype, 'name', np({ configurable: true, set() { poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'exact', np({ configurable: true, set() { poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'getByRole', np({ configurable: true, value: () => ({}) }));
    Object.defineProperty(Object.prototype, 'getByTestId', np({ configurable: true, value: () => ({}) }));
    Object.defineProperty(Object.prototype, 'then', np({ configurable: true, value(r) { poisonHits++; r('HIJACKED'); } }));
    Object.defineProperty(Promise, Symbol.species, np({ configurable: true, get() { poisonHits++; return FakePromise; } }));
    Object.defineProperty(Promise.prototype, 'constructor', np({ configurable: true, get() { poisonHits++; return FakePromise; } }));
    Promise.prototype.then = function(onFulfilled, onRejected) {
      poisonHits++;
      return origThen.call(this, () => BACKUP_SHA, onRejected);
    };
    Promise.prototype.catch = function(...a) { poisonHits++; return origCatch.apply(this, a); };
    Object.defineProperty(Object.prototype, 'get', np({ configurable: true, value: () => { poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'set', np({ configurable: true, value: () => { poisonHits++; } }));

    function checkNullProtoOpts(opts) {
      if (Object.getPrototypeOf(opts) !== null || 'disabled' in opts || 'includeHidden' in opts) optsClean = false;
    }

    function makePage(receiptText, codeText) {
      const fileLoc = {
        setInputFiles: async payload => { checkNullProtoOpts(payload); },
        inputValue: async () => '',
      };
      const passLoc = { fill: async () => {}, inputValue: async () => '' };
      const btnLoc = { click: async () => {} };
      const formLoc = {
        getByLabel: (l, opts) => { checkNullProtoOpts(opts); return l.indexOf('Backup file') !== -1 ? fileLoc : passLoc; },
        getByRole: (_r, opts) => { checkNullProtoOpts(opts); return btnLoc; },
      };
      const codeLoc = { textContent: async () => codeText };
      const receiptLoc = { waitFor: async () => {}, textContent: async () => receiptText, locator: () => codeLoc };
      return {
        getByRole: (_r, opts) => { checkNullProtoOpts(opts); return formLoc; },
        getByTestId: () => receiptLoc,
      };
    }

    try {
      // Valid verification succeeds with 0 poisonHits and null-prototype Playwright options.
      await mod.verifyLocalBackup(makePage(\`Backup file authenticated against profile \${PROFILE}, revision 2.\`, BACKUP_SHA), { profileId: PROFILE, revision: 2 }, BACKUP, 'secret');

      // Wrong receipt text MUST still fail despite String.prototype.includes = () => true and poisoned Promise.prototype.then!
      let wrongTextRejected = false;
      try {
        await mod.verifyLocalBackup(makePage('UNRELATED TEXT', BACKUP_SHA), { profileId: PROFILE, revision: 2 }, BACKUP, 'secret');
      } catch { wrongTextRejected = true; }

      // Wrong SHA-256 ('ff'.repeat(32) matching poisoned Hash.prototype.digest!) MUST still fail!
      let wrongShaRejected = false;
      try {
        await mod.verifyLocalBackup(makePage(\`Backup file authenticated against profile \${PROFILE}, revision 2.\`, 'ff'.repeat(32)), { profileId: PROFILE, revision: 2 }, BACKUP, 'secret');
      } catch { wrongShaRejected = true; }

      // Inherited row.{profileId,revision} on {} must fail closed!
      let inheritedRowRejected = false;
      try {
        await mod.verifyLocalBackup(makePage(\`Backup file authenticated against profile \${PROFILE}, revision 2.\`, BACKUP_SHA), {}, BACKUP, 'secret');
      } catch { inheritedRowRejected = true; }

      // Inherited page.{getByRole,getByTestId} on {} must fail closed!
      let inheritedPageRejected = false;
      try {
        await mod.verifyLocalBackup({}, { profileId: PROFILE, revision: 2 }, BACKUP, 'secret');
      } catch { inheritedPageRejected = true; }

      console.log(JSON.stringify({
        poisonHits,
        optsClean,
        wrongTextRejected,
        wrongShaRejected,
        inheritedRowRejected,
        inheritedPageRejected,
      }));
    } finally {
      hashProto.update = origHashUpdate;
      hashProto.digest = origHashDigest;
      delete Object.prototype.disabled;
      delete Object.prototype.includeHidden;
      delete Object.prototype.get;
      delete Object.prototype.set;
      delete Object.prototype.then;
      delete Object.prototype.profileId;
      delete Object.prototype.revision;
      delete Object.prototype.name;
      delete Object.prototype.exact;
      delete Object.prototype.getByRole;
      delete Object.prototype.getByTestId;
      globalThis.String = origString;
      String.prototype.includes = origStrInc;
      RegExp.prototype.exec = origRegExpExec;
      globalThis.Boolean = origBoolean;
      Array.prototype[Symbol.iterator] = origArrIter;
      if (origSpeciesDesc) Object.defineProperty(Promise, Symbol.species, origSpeciesDesc);
      if (origCtorDesc) Object.defineProperty(Promise.prototype, 'constructor', origCtorDesc);
      Promise.prototype.then = origThen;
      Promise.prototype.catch = origCatch;
    }
  `);

  assert.equal(result.poisonHits, 0);
  assert.equal(result.optsClean, true);
  assert.equal(result.wrongTextRejected, true);
  assert.equal(result.wrongShaRejected, true);
  assert.equal(result.inheritedRowRejected, true);
  assert.equal(result.inheritedPageRejected, true);
});
