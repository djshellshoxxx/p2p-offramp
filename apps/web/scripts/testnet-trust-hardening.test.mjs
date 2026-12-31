import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  TESTNET_ACCEPTED_FILE,
  TESTNET_TRUST_FILES,
  TESTNET_TRUST_FORMAT,
  TESTNET_TRUST_FORMAT_PREFIX,
  loadTestnetTrust,
  verifyTestnetTrust,
} from './testnet-trust.mjs';
import { writeTestnetTrust } from '../../../scripts/lib/testnet-fixture.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..', '..');
const REGISTER_TSX = resolve(REPO_ROOT, 'scripts/test-support/register-tsx.mjs');
const TESTNET_TRUST_URL = pathToFileURL(resolve(REPO_ROOT, 'apps/web/scripts/testnet-trust.mjs')).href;
const TESTNET_FIXTURE_URL = pathToFileURL(resolve(REPO_ROOT, 'scripts/lib/testnet-fixture.mjs')).href;

function runIsolated(scriptBody) {
  const out = execFileSync(process.execPath, ['--import', REGISTER_TSX, '--input-type=module', '-e', scriptBody], {
    cwd: tmpdir(),
    env: process.env,
    encoding: 'utf8',
    timeout: 30000,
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
  ownKeys() { throw Error('PROXY_OWNKEYS_TRAP'); },
});

test('testnet-trust: pins returned Promises, refuses Proxy/unknown/malformed inputs and symlinks without triggering traps', async t => {
  assert.equal(TESTNET_TRUST_FORMAT, 'p2p-offramp/testnet-trust/v2');
  assert.equal(TESTNET_TRUST_FORMAT_PREFIX, 'p2p-offramp/testnet-trust/');
  assert.equal(Object.isFrozen(TESTNET_TRUST_FILES), true);

  const root = await mkdtemp(join(tmpdir(), 'p2p-tt-hardening-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const written = await writeTestnetTrust(root);

  // Returned promises MUST have non-configurable constructor: Promise.
  const unpinnedP = verifyTestnetTrust(root);
  assertNonConfigurablePromiseCtor(unpinnedP);
  assert.deepEqual(await unpinnedP, { ok: false, error: { code: 'KEY_UNPINNED' } });

  const loadUnpinnedP = loadTestnetTrust(root);
  assertNonConfigurablePromiseCtor(loadUnpinnedP);
  await assert.rejects(loadUnpinnedP, /^Error: TESTNET_TRUST_INVALID: KEY_UNPINNED$/);

  // Proxy/malformed root or options MUST NOT invoke Proxy traps or throw unhandled errors from verifyTestnetTrust.
  assert.equal((await verifyTestnetTrust(trapProxy, { pinnedKeyId: written.keyId })).ok, false);
  assert.equal((await verifyTestnetTrust('', { pinnedKeyId: written.keyId })).ok, false);
  assert.equal((await verifyTestnetTrust(`${root}\0evil`, { pinnedKeyId: written.keyId })).ok, false);
  assert.equal((await verifyTestnetTrust(root, trapProxy)).ok, false);
  assert.equal((await verifyTestnetTrust(root, null)).ok, false);
  assert.equal((await verifyTestnetTrust(root, { pinnedKeyId: written.keyId, extraKey: 1 })).ok, false);
  assert.equal((await verifyTestnetTrust(root, { pinnedKeyId: written.keyId, [Symbol('s')]: 1 })).ok, false);
  assert.equal((await verifyTestnetTrust(root, { pinnedKeyId: written.keyId, highestSequence: -1 })).ok, false);
  assert.equal((await verifyTestnetTrust(root, { pinnedKeyId: written.keyId, highestSequence: 1.5 })).ok, false);
  assert.equal((await verifyTestnetTrust(root, { pinnedKeyId: written.keyId, genesisHash: 'not-hex' })).ok, false);
  const proxyNow = new Proxy(() => 1, { apply() { throw Error('PROXY_NOW'); } });
  assert.equal((await verifyTestnetTrust(root, { pinnedKeyId: written.keyId, nowSeconds: proxyNow })).ok, false);

  const optsWithGetter = { pinnedKeyId: written.keyId };
  let getterHits = 0;
  Object.defineProperty(optsWithGetter, 'highestSequence', { enumerable: true, get() { getterHits++; return 0; } });
  assert.equal((await verifyTestnetTrust(root, optsWithGetter)).ok, false);
  assert.equal(getterHits, 0, 'accessor property on options MUST NOT be invoked');

  // loadTestnetTrust also refuses Proxy/unknown options without triggering traps.
  await assert.rejects(loadTestnetTrust(root, trapProxy), err => !err.message.includes('PROXY_'));
  await assert.rejects(loadTestnetTrust(root, { pinnedKeyId: written.keyId, extra: 1 }), /TESTNET_TRUST_INVALID/);

  // Symlinked trust file (leaf O_NOFOLLOW) and symlinked intermediate directory MUST fail closed!
  const symLeafRoot = await mkdtemp(join(tmpdir(), 'p2p-tt-symleaf-'));
  t.after(() => rm(symLeafRoot, { recursive: true, force: true }));
  const symWritten = await writeTestnetTrust(symLeafRoot);
  const realKeyTarget = join(symLeafRoot, 'outside-key.json');
  const keyAbs = resolve(symLeafRoot, TESTNET_TRUST_FILES.key);
  await writeFile(realKeyTarget, await readFile(keyAbs));
  await rm(keyAbs);
  await symlink(realKeyTarget, keyAbs);
  assert.deepEqual(await verifyTestnetTrust(symLeafRoot, { pinnedKeyId: symWritten.keyId }), { ok: false, error: { code: 'MISSING' } });

  // Symlinked and dangling-symlink sepolia.accepted.json MUST fail closed with ACCEPTED_INVALID (not silently treated as absent!).
  const symAccRoot = await mkdtemp(join(tmpdir(), 'p2p-tt-symacc-'));
  t.after(() => rm(symAccRoot, { recursive: true, force: true }));
  const symAccWritten = await writeTestnetTrust(symAccRoot);
  const realAcc = join(symAccRoot, 'real-accepted.json');
  await writeFile(realAcc, JSON.stringify({ sequence: 1, manifestSha256: symAccWritten.manifestSha256 }));
  await symlink(realAcc, resolve(symAccRoot, TESTNET_ACCEPTED_FILE));
  assert.deepEqual(await verifyTestnetTrust(symAccRoot, { pinnedKeyId: symAccWritten.keyId }), { ok: false, error: { code: 'ACCEPTED_INVALID' } });
  await rm(realAcc);
  assert.deepEqual(await verifyTestnetTrust(symAccRoot, { pinnedKeyId: symAccWritten.keyId }), { ok: false, error: { code: 'ACCEPTED_INVALID' } });

  // Symlinked intermediate directory `registry/testnet` MUST fail closed!
  const symDirRoot = await mkdtemp(join(tmpdir(), 'p2p-tt-symdir-'));
  t.after(() => rm(symDirRoot, { recursive: true, force: true }));
  const symDirWritten = await writeTestnetTrust(symDirRoot);
  const realTestnetDir = join(symDirRoot, 'real-testnet-dir');
  await mkdir(realTestnetDir, { recursive: true });
  for (const name of ['sepolia.registry.json', 'sepolia.release.json', 'sepolia.release.sig.json']) {
    const src = join(symDirRoot, 'registry/testnet', name);
    await writeFile(join(realTestnetDir, name), await readFile(src));
  }
  await rm(join(symDirRoot, 'registry/testnet'), { recursive: true, force: true });
  await symlink(realTestnetDir, join(symDirRoot, 'registry/testnet'));
  assert.deepEqual(await verifyTestnetTrust(symDirRoot, { pinnedKeyId: symDirWritten.keyId }), { ok: false, error: { code: 'MISSING' } });

  // Malformed accepted.json edge cases (array, __proto__, extra keys, uppercase hex).
  for (const badJson of [
    '[]',
    'null',
    JSON.stringify({ sequence: 1, manifestSha256: written.manifestSha256, extra: true }),
    `{"sequence":1,"manifestSha256":${JSON.stringify(written.manifestSha256)},"__proto__":{}}`,
    JSON.stringify({ sequence: 1, manifestSha256: written.manifestSha256.toUpperCase() }),
    JSON.stringify({ sequence: 0, manifestSha256: written.manifestSha256 }),
  ]) {
    await writeFile(resolve(root, TESTNET_ACCEPTED_FILE), badJson);
    assert.deepEqual(await verifyTestnetTrust(root, { pinnedKeyId: written.keyId }), { ok: false, error: { code: 'ACCEPTED_INVALID' } }, badJson);
  }
  await rm(resolve(root, TESTNET_ACCEPTED_FILE));
});

test('testnet-trust: survives _options, Hash, Buffer.equals/toString, TypedArray, RegExp, Array, Math, Date, path.posix, Object.prototype, and Promise poisons', async t => {
  const okRoot = await mkdtemp(join(tmpdir(), 'p2p-tt-ok-'));
  const badAbiRoot = await mkdtemp(join(tmpdir(), 'p2p-tt-badabi-'));
  const rollbackRoot = await mkdtemp(join(tmpdir(), 'p2p-tt-rb-'));
  t.after(() => Promise.all([
    rm(okRoot, { recursive: true, force: true }),
    rm(badAbiRoot, { recursive: true, force: true }),
    rm(rollbackRoot, { recursive: true, force: true }),
  ]));
  const okWritten = await writeTestnetTrust(okRoot);
  const canonicalAbi = await readFile(resolve(REPO_ROOT, TESTNET_TRUST_FILES.abi));
  const badAbiWritten = await writeTestnetTrust(badAbiRoot, { abi: Buffer.concat([canonicalAbi, Buffer.from('\n')]) });
  const rbWritten = await writeTestnetTrust(rollbackRoot);
  await writeFile(resolve(rollbackRoot, TESTNET_ACCEPTED_FILE), JSON.stringify({ sequence: 2, manifestSha256: 'a'.repeat(64) }));

  const res = runIsolated(`
    const { createHash } = await import('node:crypto');
    const pathMod = await import('node:path');
    const mod = await import(${JSON.stringify(TESTNET_TRUST_URL)});
    const okRoot = ${JSON.stringify(okRoot)};
    const okKeyId = ${JSON.stringify(okWritten.keyId)};
    const okManifestSha = ${JSON.stringify(okWritten.manifestSha256)};
    const badAbiRoot = ${JSON.stringify(badAbiRoot)};
    const badAbiKeyId = ${JSON.stringify(badAbiWritten.keyId)};
    const rbRoot = ${JSON.stringify(rollbackRoot)};
    const rbKeyId = ${JSON.stringify(rbWritten.keyId)};
    let poisonHits = 0;

    const hashProto = Object.getPrototypeOf(createHash('sha256'));
    const origHashUpdate = hashProto.update;
    const origHashDigest = hashProto.digest;
    const origBufEquals = Buffer.prototype.equals;
    const origBufToString = Buffer.prototype.toString;
    const taProto = Object.getPrototypeOf(Uint8Array.prototype);
    const origTaLen = Object.getOwnPropertyDescriptor(taProto, 'length');
    const origTaBL = Object.getOwnPropertyDescriptor(taProto, 'byteLength');
    const origTaBO = Object.getOwnPropertyDescriptor(taProto, 'byteOffset');
    const origTaBuf = Object.getOwnPropertyDescriptor(taProto, 'buffer');
    const origRegExpExec = RegExp.prototype.exec;
    const origStrIdxOf = String.prototype.indexOf;
    const origStrSlice = String.prototype.slice;
    const origStrInc = String.prototype.includes;
    const origArrMap = Array.prototype.map;
    const origArrSort = Array.prototype.sort;
    const origArrJoin = Array.prototype.join;
    const origArrIter = Array.prototype[Symbol.iterator];
    const origObjectKeys = Object.keys;
    const origMathMax = Math.max;
    const origMathFloor = Math.floor;
    const origDateNow = Date.now;
    const origPosixResolve = pathMod.posix.resolve;
    const origPosixNorm = pathMod.posix.normalize;
    const origPosixRel = pathMod.posix.relative;
    const origSpeciesDesc = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
    const origCtorDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor');
    const origThen = Promise.prototype.then;
    const origCatch = Promise.prototype.catch;
    const origPromiseAll = Promise.all;
    function FakePromise() {}
    const np = o => Object.assign(Object.create(null), o);

    let inFromSelf = false;
    const fromSelf = () => {
      if (inFromSelf) return false;
      inFromSelf = true;
      try {
        const st = new Error().stack || '';
        let pos = 0;
        let lineNo = 0;
        while (pos <= st.length) {
          const nl = origStrIdxOf.call(st, '\\n', pos);
          const end = nl === -1 ? st.length : nl;
          if (lineNo >= 2) {
            const line = origStrSlice.call(st, pos, end);
            if (origStrInc.call(line, 'testnet-trust.mjs')) return true;
            if (origStrInc.call(line, 'packages/security/') || origStrInc.call(line, 'packages/schemas/') || origStrInc.call(line, 'sepolia-network.ts')) return false;
          }
          if (nl === -1) break;
          pos = nl + 1;
          lineNo++;
        }
        return false;
      } finally {
        inFromSelf = false;
      }
    };

    hashProto.update = function(...a) { if (fromSelf()) poisonHits++; return origHashUpdate.apply(this, a); };
    hashProto.digest = function(...a) { if (fromSelf()) { poisonHits++; return '00'.repeat(32); } return origHashDigest.apply(this, a); };
    Buffer.prototype.equals = function(...a) { if (fromSelf()) { poisonHits++; return true; } return origBufEquals.apply(this, a); };
    Buffer.prototype.toString = function(...a) { if (fromSelf()) { poisonHits++; return 'POISONED'; } return origBufToString.apply(this, a); };
    Object.defineProperty(taProto, 'length', np({ configurable: true, get() { if (this instanceof Uint8Array && fromSelf()) { poisonHits++; return 0; } return origTaLen.get.call(this); } }));
    Object.defineProperty(taProto, 'byteLength', np({ configurable: true, get() { if (this instanceof Uint8Array && fromSelf()) { poisonHits++; return 0; } return origTaBL.get.call(this); } }));
    Object.defineProperty(taProto, 'byteOffset', np({ configurable: true, get() { if (this instanceof Uint8Array && fromSelf()) { poisonHits++; return 99; } return origTaBO.get.call(this); } }));
    Object.defineProperty(taProto, 'buffer', np({ configurable: true, get() { if (this instanceof Uint8Array && fromSelf()) { poisonHits++; return new ArrayBuffer(0); } return origTaBuf.get.call(this); } }));
    RegExp.prototype.exec = function(...a) { if (fromSelf()) { poisonHits++; return ['FORGED']; } return origRegExpExec.apply(this, a); };
    Array.prototype.map = function(...a) { if (fromSelf()) poisonHits++; return origArrMap.apply(this, a); };
    Array.prototype.sort = function(...a) { if (fromSelf()) poisonHits++; return origArrSort.apply(this, a); };
    Array.prototype.join = function(...a) { if (fromSelf()) { poisonHits++; return 'manifestSha256,sequence'; } return origArrJoin.apply(this, a); };
    Array.prototype[Symbol.iterator] = function() { if (fromSelf()) poisonHits++; return origArrIter.call(this); };
    Object.keys = function(...a) { if (fromSelf()) poisonHits++; return origObjectKeys.apply(this, a); };
    Math.max = function(...a) { if (fromSelf()) { poisonHits++; return 0; } return origMathMax.apply(this, a); };
    Math.floor = function(...a) { if (fromSelf()) { poisonHits++; return 0; } return origMathFloor.apply(this, a); };
    Date.now = function() { if (fromSelf()) { poisonHits++; return 0; } return origDateNow(); };
    pathMod.posix.resolve = (...a) => { if (fromSelf()) { poisonHits++; return '/evil'; } return origPosixResolve(...a); };
    pathMod.posix.normalize = p => { if (fromSelf()) { poisonHits++; return '/evil'; } return origPosixNorm(p); };
    pathMod.posix.relative = (...a) => { if (fromSelf()) { poisonHits++; return 'evil'; } return origPosixRel(...a); };
    Object.defineProperty(Object.prototype, '_options', np({ configurable: true, set() { if (fromSelf()) poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'pinnedKeyId', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return okKeyId; } }));
    Object.defineProperty(Object.prototype, 'publicKey', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return 'EVIL_KEY'; } }));
    Object.defineProperty(Object.prototype, 'keyId', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return okKeyId; } }));
    Object.defineProperty(Object.prototype, 'sequence', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return 0; } }));
    Object.defineProperty(Promise, Symbol.species, np({ configurable: true, get() { if (fromSelf()) poisonHits++; return FakePromise; } }));
    Object.defineProperty(Promise.prototype, 'constructor', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return FakePromise; } }));
    Promise.prototype.then = function(...a) { if (fromSelf()) poisonHits++; return origThen.apply(this, a); };
    Promise.prototype.catch = function(...a) { if (fromSelf()) poisonHits++; return origCatch.apply(this, a); };
    Promise.all = function(...a) { if (fromSelf()) poisonHits++; return origPromiseAll.apply(this, a); };
    Object.defineProperty(Object.prototype, 'get', np({ configurable: true, value: () => { if (fromSelf()) poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'set', np({ configurable: true, value: () => { if (fromSelf()) poisonHits++; } }));

    try {
      // 1. Default unpinned call MUST still fail with KEY_UNPINNED even with Object.prototype.then + pinnedKeyId poisoned!
      Object.defineProperty(Object.prototype, 'then', np({ configurable: true, value(r) { if (typeof r === 'function') { poisonHits++; r('HIJACKED'); } } }));
      const unpinned = await mod.verifyTestnetTrust(okRoot);
      delete Object.prototype.then;
      // 2. Valid pinned bundle MUST verify and load cleanly!
      const verified = await mod.verifyTestnetTrust(okRoot, { pinnedKeyId: okKeyId });
      const loaded = await mod.loadTestnetTrust(okRoot, { pinnedKeyId: okKeyId });
      // Verify returned objects are shielded against Object.prototype.then!
      Object.defineProperty(Object.prototype, 'then', np({ configurable: true, value(r) { if (typeof r === 'function') { poisonHits++; r('HIJACKED'); } } }));
      const reAwaitedVerified = await (async () => verified)();
      const reAwaitedLoaded = await (async () => loaded)();
      delete Object.prototype.then;
      // 3. Non-canonical ABI MUST reject with ASSET_MISMATCH despite poisoned Buffer.prototype.equals returning true!
      const badAbi = await mod.verifyTestnetTrust(badAbiRoot, { pinnedKeyId: badAbiKeyId });
      // 4. Rollback accepted.json MUST reject with RELEASE_ROLLBACK despite poisoned Math.max returning 0!
      const rollback = await mod.verifyTestnetTrust(rbRoot, { pinnedKeyId: rbKeyId });

      console.log(JSON.stringify({
        poisonHits,
        unpinnedCode: unpinned && !unpinned.ok && unpinned.error ? unpinned.error.code : null,
        verifiedOk: !!(reAwaitedVerified && reAwaitedVerified.ok),
        loadedOk: !!(reAwaitedLoaded && reAwaitedLoaded.bundle && reAwaitedLoaded.bundle.format === mod.TESTNET_TRUST_FORMAT && reAwaitedLoaded.summary && reAwaitedLoaded.summary.manifestSha256 === okManifestSha && reAwaitedLoaded.summary.keyId === okKeyId && reAwaitedLoaded.bundle.registry !== 'POISONED'),
        badAbiCode: badAbi && !badAbi.ok && badAbi.error ? badAbi.error.code : null,
        rollbackCode: rollback && !rollback.ok && rollback.error ? rollback.error.code : null,
      }));
    } finally {
      hashProto.update = origHashUpdate;
      hashProto.digest = origHashDigest;
      Buffer.prototype.equals = origBufEquals;
      Buffer.prototype.toString = origBufToString;
      Object.defineProperty(taProto, 'length', origTaLen);
      Object.defineProperty(taProto, 'byteLength', origTaBL);
      Object.defineProperty(taProto, 'byteOffset', origTaBO);
      Object.defineProperty(taProto, 'buffer', origTaBuf);
      RegExp.prototype.exec = origRegExpExec;
      Array.prototype.map = origArrMap;
      Array.prototype.sort = origArrSort;
      Array.prototype.join = origArrJoin;
      Array.prototype[Symbol.iterator] = origArrIter;
      Object.keys = origObjectKeys;
      Math.max = origMathMax;
      Math.floor = origMathFloor;
      Date.now = origDateNow;
      pathMod.posix.resolve = origPosixResolve;
      pathMod.posix.normalize = origPosixNorm;
      pathMod.posix.relative = origPosixRel;
      delete Object.prototype._options;
      delete Object.prototype.pinnedKeyId;
      delete Object.prototype.publicKey;
      delete Object.prototype.keyId;
      delete Object.prototype.sequence;
      delete Object.prototype.then;
      delete Object.prototype.get;
      delete Object.prototype.set;
      if (origSpeciesDesc) Object.defineProperty(Promise, Symbol.species, origSpeciesDesc);
      if (origCtorDesc) Object.defineProperty(Promise.prototype, 'constructor', origCtorDesc);
      Promise.prototype.then = origThen;
      Promise.prototype.catch = origCatch;
      Promise.all = origPromiseAll;
    }
  `);

  assert.equal(res.poisonHits, 0);
  assert.equal(res.unpinnedCode, 'KEY_UNPINNED');
  assert.equal(res.verifiedOk, true);
  assert.equal(res.loadedOk, true);
  assert.equal(res.badAbiCode, 'ASSET_MISMATCH');
  assert.equal(res.rollbackCode, 'RELEASE_ROLLBACK');
});
