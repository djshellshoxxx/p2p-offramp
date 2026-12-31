import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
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
    timeout: 20000,
  });
  return JSON.parse(out.trim());
}

const trapProxy = new Proxy({}, {
  get() { throw Error('PROXY_GET_TRAP'); },
  has() { throw Error('PROXY_HAS_TRAP'); },
  getOwnPropertyDescriptor() { throw Error('PROXY_GOPD_TRAP'); },
});

test('nostr-relay-fixture: deep-freezes NAK_PIN, refuses symlinks/world-writable/NUL/bad-options, and survives prototype + Promise poisons', async t => {
  // NAK_PIN must be deeply frozen (not just shallowly frozen).
  assert.equal(Object.isFrozen(NAK_PIN), true);
  assert.equal(Object.isFrozen(NAK_PIN.binary), true);
  assert.equal(Object.isFrozen(NAK_PIN.sourceFilesSha256), true);
  assert.equal(Object.isFrozen(NAK_PIN.relayModule), true);
  assert.throws(() => { NAK_PIN.binary.sha256 = '00'.repeat(32); }, TypeError);

  const dir = await mkdtemp(join(tmpdir(), 'p2p-nak-hardening-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Symlink binary must be rejected atomically via O_NOFOLLOW before hashing.
  const realFile = join(dir, 'fake-nak');
  const linkFile = join(dir, 'link-nak');
  await writeFile(realFile, 'not-real-nak');
  await chmod(realFile, 0o755);
  await symlink(realFile, linkFile);
  await assert.rejects(verifyNak(linkFile), err => err && (err.code === 'ELOOP' || err instanceof assert.AssertionError));

  // World-writable binary must be rejected.
  const wwFile = join(dir, 'ww-nak');
  await writeFile(wwFile, 'world-writable');
  await chmod(wwFile, 0o777);
  await assert.rejects(verifyNak(wwFile), /world-writable|mode|regular/i);

  // Relative path, NUL byte path, non-string binary, and hostile startNak options must fail closed.
  await assert.rejects(verifyNak('relative/nak'));
  await assert.rejects(verifyNak('/tmp/nak\0evil'));
  await assert.rejects(startNak(trapProxy), err => !err.message.includes('PROXY_'));
  await assert.rejects(startNak({ unknownOpt: true }));
  await assert.rejects(startNak({ auth: 'yes' }));
  await assert.rejects(startNak({ eagerAuth: 1 }));
  await assert.rejects(startNak({ binary: 123 }));

  // Subprocess under Object.prototype.{get,set,then,P2P_NAK,auth,eagerAuth,binary}, String, Boolean, Error, triple Promise poisons.
  const result = runIsolated(`
    const mod = await import(${JSON.stringify(RELAY_FIXTURE_URL)});
    let poisonHits = 0;
    const origString = globalThis.String;
    const origBoolean = globalThis.Boolean;
    const origError = globalThis.Error;
    const origSpeciesDesc = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
    const origCtorDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor');
    const origThen = Promise.prototype.then;
    const origCatch = Promise.prototype.catch;
    function FakePromise() {}
    const np = o => Object.assign(Object.create(null), o);

    globalThis.String = () => { poisonHits++; return '0'; };
    globalThis.Boolean = () => { poisonHits++; return true; };
    globalThis.Error = function(m) { poisonHits++; return { hijacked: true, message: m }; };
    Object.defineProperty(Object.prototype, 'P2P_NAK', np({ configurable: true, get() { poisonHits++; return '/usr/bin/true'; } }));
    Object.defineProperty(Object.prototype, 'auth', np({ configurable: true, get() { poisonHits++; return true; } }));
    Object.defineProperty(Object.prototype, 'eagerAuth', np({ configurable: true, get() { poisonHits++; return true; } }));
    Object.defineProperty(Object.prototype, 'binary', np({ configurable: true, get() { poisonHits++; return '/usr/bin/true'; } }));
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
      let startRejected = false;
      try { await mod.startNak({}); } catch { startRejected = true; }
      console.log(JSON.stringify({
        poisonHits,
        inheritedEnvRejected,
        startRejected,
        pinFrozen: Object.isFrozen(mod.NAK_PIN.binary),
      }));
    } finally {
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
  assert.equal(result.startRejected, true);
  assert.equal(result.pinFrozen, true);
});

test('testnet-fixture: validates options/roots/numeric bounds, defeats Proxy inputs, and survives prototype + global + Promise poisons', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'p2p-testnet-hardening-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Input validation failures (fail closed, zero Proxy trap invocations).
  assert.throws(() => fixtureRegistry(trapProxy), err => !err.message.includes('PROXY_'));
  assert.throws(() => fixtureRegistry({ unknownKey: true }));
  assert.throws(() => fixtureRegistry({ environment: '' }));
  assert.throws(() => fixtureRegistry({ environment: 123 }));

  await assert.rejects(copySigningInputs(''));
  await assert.rejects(copySigningInputs('/tmp/bad\0root'));
  await assert.rejects(copySigningInputs(null));

  await assert.rejects(writeTestnetTrust('', {}));
  await assert.rejects(writeTestnetTrust(dir, trapProxy), err => !err.message.includes('PROXY_'));
  await assert.rejects(writeTestnetTrust(dir, { extraKey: 1 }));
  await assert.rejects(writeTestnetTrust(dir, { days: 0 }));
  await assert.rejects(writeTestnetTrust(dir, { now: -1 }));
  await assert.rejects(writeTestnetTrust(dir, { sequence: 0 }));
  await assert.rejects(writeTestnetTrust(dir, { editManifest: 'not-fn' }));
  await assert.rejects(writeTestnetTrust(dir, { owner: trapProxy }), err => !err.message.includes('PROXY_'));
  await assert.rejects(writeTestnetTrust(dir, { registry: trapProxy }), err => !err.message.includes('PROXY_'));
  await assert.rejects(writeTestnetTrust(dir, { abi: trapProxy }), err => !err.message.includes('PROXY_'));

  await assert.rejects(fixtureTermsDocument(-1));
  await assert.rejects(fixtureTermsDocument(Number.NaN));
  await assert.rejects(fixtureTermsDocument(1000, trapProxy), err => !err.message.includes('PROXY_'));
  await assert.rejects(fixtureTermsDocument(1000, { extra: 1 }));
  await assert.rejects(fixtureTermsDocument(1000, { deploymentId: '' }));

  // Subprocess under Object.prototype.{get,set,then,environment,deploymentId,version,networks}, Array.prototype[Symbol.iterator], String, Boolean, triple Promise poisons.
  const subDir = join(dir, 'sub');
  const result = runIsolated(`
    const mod = await import(${JSON.stringify(TESTNET_FIXTURE_URL)});
    const targetDir = ${JSON.stringify(subDir)};
    let poisonHits = 0;
    const origArrIter = Array.prototype[Symbol.iterator];
    const origSpeciesDesc = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
    const origCtorDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor');
    const origThen = Promise.prototype.then;
    const origCatch = Promise.prototype.catch;
    function FakePromise() {}
    const np = o => Object.assign(Object.create(null), o);

    Array.prototype[Symbol.iterator] = function() {
      const frame = ((new Error().stack || '').split('\\n')[2] || '');
      if (frame.includes('testnet-fixture.mjs')) poisonHits++;
      return origArrIter.call(this);
    };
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
      // Remove only get/set before calling unmerged origin/main encodePrivateAgreement; keep then, environment, deploymentId, version, keyId, Array[Symbol.iterator], and triple-Promise poisons active.
      delete Object.prototype.get;
      delete Object.prototype.set;
      const doc = await mod.fixtureTermsDocument(1700000000);
      console.log(JSON.stringify({
        poisonHits,
        env: reg.networks[0].environment,
        depId: doc.terms.deploymentId,
        acceptBefore: doc.terms.acceptBeforeSeconds,
        expiry: doc.terms.escrowExpirySeconds,
      }));
    } finally {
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

  assert.equal(result.poisonHits, 0);
  assert.equal(result.env, 'testnet');
  assert.equal(result.depId, 'escrow-sepolia-v1');
  assert.equal(result.acceptBefore, String(1700000900));
  assert.equal(result.expiry, String(1700007200));
});

test('verify-local-backup-browser: defeats invalid/Proxy page/row/backup/passphrase, non-Promise thenables, and triple-Promise/prototype poisons', async () => {
  const PROFILE = 'a1'.repeat(16);
  const BACKUP = new Uint8Array([1, 2, 3, 4, 5]);
  const BACKUP_SHA = createHash('sha256').update(BACKUP).digest('hex');

  function makeMockPage({ receiptText = `Backup file authenticated against profile ${PROFILE}, revision 2.`, codeText = BACKUP_SHA, fileVal = '', passVal = '' } = {}) {
    const fileLoc = {
      setInputFiles: async () => {},
      inputValue: async () => fileVal,
    };
    const passLoc = {
      fill: async () => {},
      inputValue: async () => passVal,
    };
    const btnLoc = { click: async () => {} };
    const formLoc = {
      getByLabel: label => label.includes('Backup file') ? fileLoc : passLoc,
      getByRole: () => btnLoc,
    };
    const codeLoc = { textContent: async () => codeText };
    const receiptLoc = {
      waitFor: async () => {},
      textContent: async () => receiptText,
      locator: () => codeLoc,
    };
    return {
      getByRole: () => formLoc,
      getByTestId: () => receiptLoc,
    };
  }

  // Positive path passes.
  await assert.doesNotReject(verifyLocalBackup(makeMockPage(), { profileId: PROFILE, revision: 2 }, BACKUP, 'secret-pass'));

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

  // Subprocess under String.prototype.includes, RegExp.prototype.exec, String, Boolean, Object.prototype.{get,set,then,profileId,revision,getByRole,getByTestId}, and triple-Promise (FakePromise) poisons.
  const result = runIsolated(`
    const mod = await import(${JSON.stringify(BACKUP_BROWSER_URL)});
    const PROFILE = ${JSON.stringify(PROFILE)};
    const BACKUP_SHA = ${JSON.stringify(BACKUP_SHA)};
    const BACKUP = new Uint8Array([1, 2, 3, 4, 5]);
    let poisonHits = 0;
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

    String.prototype.includes = () => { poisonHits++; return true; };
    RegExp.prototype.exec = () => { poisonHits++; return ['FORGED']; };
    globalThis.String = () => { poisonHits++; return '0'; };
    globalThis.Boolean = () => { poisonHits++; return true; };
    Array.prototype[Symbol.iterator] = function() { poisonHits++; return origArrIter.call(this); };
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

    function makePage(receiptText, codeText) {
      const fileLoc = { setInputFiles: async () => {}, inputValue: async () => '' };
      const passLoc = { fill: async () => {}, inputValue: async () => '' };
      const btnLoc = { click: async () => {} };
      const formLoc = { getByLabel: l => l.indexOf('Backup file') !== -1 ? fileLoc : passLoc, getByRole: () => btnLoc };
      const codeLoc = { textContent: async () => codeText };
      const receiptLoc = { waitFor: async () => {}, textContent: async () => receiptText, locator: () => codeLoc };
      return { getByRole: () => formLoc, getByTestId: () => receiptLoc };
    }

    try {
      // Valid verification succeeds with 0 poisonHits.
      await mod.verifyLocalBackup(makePage(\`Backup file authenticated against profile \${PROFILE}, revision 2.\`, BACKUP_SHA), { profileId: PROFILE, revision: 2 }, BACKUP, 'secret');

      // Wrong receipt text MUST still fail despite String.prototype.includes = () => true and poisoned Promise.prototype.then!
      let wrongTextRejected = false;
      try {
        await mod.verifyLocalBackup(makePage('UNRELATED TEXT', BACKUP_SHA), { profileId: PROFILE, revision: 2 }, BACKUP, 'secret');
      } catch { wrongTextRejected = true; }

      // Wrong SHA-256 MUST still fail despite Promise.prototype.then forging BACKUP_SHA!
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
        wrongTextRejected,
        wrongShaRejected,
        inheritedRowRejected,
        inheritedPageRejected,
      }));
    } finally {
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
  assert.equal(result.wrongTextRejected, true);
  assert.equal(result.wrongShaRejected, true);
  assert.equal(result.inheritedRowRejected, true);
  assert.equal(result.inheritedPageRejected, true);
});
