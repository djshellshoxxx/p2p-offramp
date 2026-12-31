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
import { FIXTURE_ESCROW, writeTestnetTrust } from '../../../scripts/lib/testnet-fixture.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..', '..');
const REGISTER_TSX = resolve(REPO_ROOT, 'scripts/test-support/register-tsx.mjs');
const TESTNET_TRUST_URL = pathToFileURL(resolve(REPO_ROOT, 'apps/web/scripts/testnet-trust.mjs')).href;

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

test('testnet-trust: pins returned Promises, enforces exact failure codes, rejects BOM/duplicate-key/non-canonical JSON and leaf+intermediate symlinks (including canonical ABI)', async t => {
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

  // Exact failure codes on Proxy/malformed/unknown/non-enumerable/NaN/Infinity inputs without invoking traps.
  assert.deepEqual(await verifyTestnetTrust(trapProxy, { pinnedKeyId: written.keyId }), { ok: false, error: { code: 'MISSING' } });
  assert.deepEqual(await verifyTestnetTrust('', { pinnedKeyId: written.keyId }), { ok: false, error: { code: 'MISSING' } });
  assert.deepEqual(await verifyTestnetTrust(`${root}\0evil`, { pinnedKeyId: written.keyId }), { ok: false, error: { code: 'MISSING' } });
  assert.deepEqual(await verifyTestnetTrust(root, trapProxy), { ok: false, error: { code: 'INVALID_INPUT' } });
  assert.deepEqual(await verifyTestnetTrust(root, null), { ok: false, error: { code: 'INVALID_INPUT' } });
  assert.deepEqual(await verifyTestnetTrust(root, { pinnedKeyId: written.keyId, extraKey: 1 }), { ok: false, error: { code: 'INVALID_INPUT' } });
  assert.deepEqual(await verifyTestnetTrust(root, { pinnedKeyId: written.keyId, [Symbol('s')]: 1 }), { ok: false, error: { code: 'INVALID_INPUT' } });
  const nonEnumOpts = { pinnedKeyId: written.keyId };
  Object.defineProperty(nonEnumOpts, 'highestSequence', { enumerable: false, value: 0 });
  assert.deepEqual(await verifyTestnetTrust(root, nonEnumOpts), { ok: false, error: { code: 'INVALID_INPUT' } });
  assert.deepEqual(await verifyTestnetTrust(root, { pinnedKeyId: written.keyId, highestSequence: -1 }), { ok: false, error: { code: 'ACCEPTED_INVALID' } });
  assert.deepEqual(await verifyTestnetTrust(root, { pinnedKeyId: written.keyId, highestSequence: 1.5 }), { ok: false, error: { code: 'ACCEPTED_INVALID' } });
  assert.deepEqual(await verifyTestnetTrust(root, { pinnedKeyId: written.keyId, highestSequence: Number.NaN }), { ok: false, error: { code: 'ACCEPTED_INVALID' } });
  assert.deepEqual(await verifyTestnetTrust(root, { pinnedKeyId: written.keyId, highestSequence: Number.POSITIVE_INFINITY }), { ok: false, error: { code: 'ACCEPTED_INVALID' } });
  assert.deepEqual(await verifyTestnetTrust(root, { pinnedKeyId: written.keyId, genesisHash: 'not-hex' }), { ok: false, error: { code: 'NETWORK' } });
  const proxyNow = new Proxy(() => 1, { apply() { throw Error('PROXY_NOW'); } });
  assert.deepEqual(await verifyTestnetTrust(root, { pinnedKeyId: written.keyId, nowSeconds: proxyNow }), { ok: false, error: { code: 'INVALID_INPUT' } });

  const optsWithGetter = { pinnedKeyId: written.keyId };
  let getterHits = 0;
  Object.defineProperty(optsWithGetter, 'highestSequence', { enumerable: true, get() { getterHits++; return 0; } });
  assert.deepEqual(await verifyTestnetTrust(root, optsWithGetter), { ok: false, error: { code: 'INVALID_INPUT' } });
  assert.equal(getterHits, 0, 'accessor property on options MUST NOT be invoked');

  await assert.rejects(loadTestnetTrust(root, trapProxy), err => err.message === 'TESTNET_TRUST_INVALID: INVALID_INPUT');
  await assert.rejects(loadTestnetTrust(root, { pinnedKeyId: written.keyId, extra: 1 }), /^Error: TESTNET_TRUST_INVALID: INVALID_INPUT$/);

  // Leaf symlink, dangling symlink, and intermediate-directory symlink MUST fail closed.
  const symLeafRoot = await mkdtemp(join(tmpdir(), 'p2p-tt-symleaf-'));
  t.after(() => rm(symLeafRoot, { recursive: true, force: true }));
  const symWritten = await writeTestnetTrust(symLeafRoot);
  const realKeyTarget = join(symLeafRoot, 'outside-key.json');
  const keyAbs = resolve(symLeafRoot, TESTNET_TRUST_FILES.key);
  await writeFile(realKeyTarget, await readFile(keyAbs));
  await rm(keyAbs);
  await symlink(realKeyTarget, keyAbs);
  assert.deepEqual(await verifyTestnetTrust(symLeafRoot, { pinnedKeyId: symWritten.keyId }), { ok: false, error: { code: 'MISSING' } });

  const symAccRoot = await mkdtemp(join(tmpdir(), 'p2p-tt-symacc-'));
  t.after(() => rm(symAccRoot, { recursive: true, force: true }));
  const symAccWritten = await writeTestnetTrust(symAccRoot);
  const realAcc = join(symAccRoot, 'real-accepted.json');
  await writeFile(realAcc, JSON.stringify({ sequence: 1, manifestSha256: symAccWritten.manifestSha256 }));
  await symlink(realAcc, resolve(symAccRoot, TESTNET_ACCEPTED_FILE));
  assert.deepEqual(await verifyTestnetTrust(symAccRoot, { pinnedKeyId: symAccWritten.keyId }), { ok: false, error: { code: 'ACCEPTED_INVALID' } });
  await rm(realAcc);
  assert.deepEqual(await verifyTestnetTrust(symAccRoot, { pinnedKeyId: symAccWritten.keyId }), { ok: false, error: { code: 'ACCEPTED_INVALID' } });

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

  // Intermediate directory symlink on canonical ABI checkout path MUST fail closed with ASSET_MISMATCH (HIGH-2).
  const fakeCheckout = await mkdtemp(join(tmpdir(), 'p2p-tt-canonical-sym-'));
  t.after(() => rm(fakeCheckout, { recursive: true, force: true }));
  await mkdir(join(fakeCheckout, 'apps/web/scripts'), { recursive: true });
  await mkdir(join(fakeCheckout, 'contracts/evm'), { recursive: true });
  const outsideAbiDir = join(fakeCheckout, 'outside-abi');
  await mkdir(outsideAbiDir, { recursive: true });
  await writeFile(join(outsideAbiDir, 'BasicEscrow.json'), await readFile(resolve(REPO_ROOT, TESTNET_TRUST_FILES.abi)));
  await symlink(outsideAbiDir, join(fakeCheckout, 'contracts/evm/abi'));
  const rawSrc = await readFile(resolve(REPO_ROOT, 'apps/web/scripts/testnet-trust.mjs'), 'utf8');
  const rewritten = rawSrc
    .replace('../../../packages/security/index.ts', pathToFileURL(resolve(REPO_ROOT, 'packages/security/index.ts')).href)
    .replace('../../../packages/schemas/index.ts', pathToFileURL(resolve(REPO_ROOT, 'packages/schemas/index.ts')).href)
    .replace('../src/testnet/sepolia-network.ts', pathToFileURL(resolve(REPO_ROOT, 'apps/web/src/testnet/sepolia-network.ts')).href);
  const copiedModPath = join(fakeCheckout, 'apps/web/scripts/testnet-trust.mjs');
  await writeFile(copiedModPath, rewritten);
  const { verifyTestnetTrust: verifyWithSymlinkedCanonicalAbi } = await import(pathToFileURL(copiedModPath).href);
  assert.deepEqual(await verifyWithSymlinkedCanonicalAbi(root, { pinnedKeyId: written.keyId }), { ok: false, error: { code: 'ASSET_MISMATCH' } });

  // BOM-prefixed key JSON MUST reject with JSON (MEDIUM-3 parity with origin/main and build-evm.mjs).
  const bomKeyRoot = await mkdtemp(join(tmpdir(), 'p2p-tt-bomkey-'));
  t.after(() => rm(bomKeyRoot, { recursive: true, force: true }));
  const bomKeyWritten = await writeTestnetTrust(bomKeyRoot);
  const bomKeyPath = resolve(bomKeyRoot, TESTNET_TRUST_FILES.key);
  await writeFile(bomKeyPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), await readFile(bomKeyPath)]));
  assert.deepEqual(await verifyTestnetTrust(bomKeyRoot, { pinnedKeyId: bomKeyWritten.keyId }), { ok: false, error: { code: 'JSON' } });

  // Strict accepted.json parser: BOM, duplicate keys, non-canonical integers (1.0, 1e0, 01), extra/__proto__ keys, arrays, >8KiB.
  const validAcc = JSON.stringify({ sequence: 1, manifestSha256: written.manifestSha256 });
  for (const badPayload of [
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(validAcc, 'utf8')]),
    Buffer.from(`{"sequence":99,"sequence":1,"manifestSha256":${JSON.stringify(written.manifestSha256)}}`),
    Buffer.from(`{"sequence":1.0,"manifestSha256":${JSON.stringify(written.manifestSha256)}}`),
    Buffer.from(`{"sequence":1e0,"manifestSha256":${JSON.stringify(written.manifestSha256)}}`),
    Buffer.from(`{"sequence":01,"manifestSha256":${JSON.stringify(written.manifestSha256)}}`),
    Buffer.from('[]'),
    Buffer.from('null'),
    Buffer.from(JSON.stringify({ sequence: 1, manifestSha256: written.manifestSha256, extra: true })),
    Buffer.from(`{"sequence":1,"manifestSha256":${JSON.stringify(written.manifestSha256)},"__proto__":{}}`),
    Buffer.from(JSON.stringify({ sequence: 1, manifestSha256: written.manifestSha256.toUpperCase() })),
    Buffer.from(JSON.stringify({ sequence: 0, manifestSha256: written.manifestSha256 })),
    Buffer.from(`${' '.repeat(8192)}${validAcc}`),
  ]) {
    await writeFile(resolve(root, TESTNET_ACCEPTED_FILE), badPayload);
    assert.deepEqual(await verifyTestnetTrust(root, { pinnedKeyId: written.keyId }), { ok: false, error: { code: 'ACCEPTED_INVALID' } });
  }
  await rm(resolve(root, TESTNET_ACCEPTED_FILE));
});

test('testnet-trust: survives builtin ESM sync, Object.prototype.then bypass attempts, missing-field prototype inheritance, RegExp.test/exec, _options, TypedArray, Buffer, Math, Date, and Promise poisons', async t => {
  const okRoot = await mkdtemp(join(tmpdir(), 'p2p-tt-ok-'));
  const badAbiRoot = await mkdtemp(join(tmpdir(), 'p2p-tt-badabi-'));
  const rollbackRoot = await mkdtemp(join(tmpdir(), 'p2p-tt-rb-'));
  const tamperedSigRoot = await mkdtemp(join(tmpdir(), 'p2p-tt-tamp-'));
  const missingFieldRoot = await mkdtemp(join(tmpdir(), 'p2p-tt-miss-'));
  const symAccRoot = await mkdtemp(join(tmpdir(), 'p2p-tt-symacc2-'));
  t.after(() => Promise.all([
    rm(okRoot, { recursive: true, force: true }),
    rm(badAbiRoot, { recursive: true, force: true }),
    rm(rollbackRoot, { recursive: true, force: true }),
    rm(tamperedSigRoot, { recursive: true, force: true }),
    rm(missingFieldRoot, { recursive: true, force: true }),
    rm(symAccRoot, { recursive: true, force: true }),
  ]));

  const okWritten = await writeTestnetTrust(okRoot);
  const canonicalAbi = await readFile(resolve(REPO_ROOT, TESTNET_TRUST_FILES.abi));
  const badAbiWritten = await writeTestnetTrust(badAbiRoot, { abi: Buffer.concat([canonicalAbi, Buffer.from('\n')]) });
  const rbWritten = await writeTestnetTrust(rollbackRoot);
  await writeFile(resolve(rollbackRoot, TESTNET_ACCEPTED_FILE), JSON.stringify({ sequence: 2, manifestSha256: 'a'.repeat(64) }));

  // Tampered registry with valid keyId and canonical ABI — used to test HIGH-1 Object.prototype.then bypass refusal!
  const tampWritten = await writeTestnetTrust(tamperedSigRoot);
  const tampRegPath = resolve(tamperedSigRoot, TESTNET_TRUST_FILES.registry);
  const origTampReg = await readFile(tampRegPath, 'utf8');
  const mutatedTampReg = origTampReg.replace(FIXTURE_ESCROW, `0x${'99'.repeat(20)}`);
  assert.notEqual(mutatedTampReg, origTampReg, 'tampered registry mutation MUST modify fixture bytes');
  await writeFile(tampRegPath, mutatedTampReg);
  assert.deepEqual(
    await verifyTestnetTrust(tamperedSigRoot, { pinnedKeyId: tampWritten.keyId }),
    { ok: false, error: { code: 'ASSET_MISMATCH' } },
    'baseline control: tampered registry MUST fail with ASSET_MISMATCH without Object.prototype.then poison',
  );

  // Missing-field key.json (omits keyId and publicKey) to ensure Object.prototype.{keyId,publicKey} are never inherited!
  const missWritten = await writeTestnetTrust(missingFieldRoot);
  await writeFile(resolve(missingFieldRoot, TESTNET_TRUST_FILES.key), '{}');

  // Symlinked accepted.json to ensure Object.prototype.code = 'ENOENT' cannot hide symlink refusal!
  const symAccWritten = await writeTestnetTrust(symAccRoot);
  const realAcc = join(symAccRoot, 'real-acc.json');
  await writeFile(realAcc, JSON.stringify({ sequence: 1, manifestSha256: symAccWritten.manifestSha256 }));
  await symlink(realAcc, resolve(symAccRoot, TESTNET_ACCEPTED_FILE));

  const res = runIsolated(`
    const { createHash } = await import('node:crypto');
    const cryptoMod = await import('node:crypto');
    const fsMod = await import('node:fs');
    const pathMod = await import('node:path');
    const { syncBuiltinESMExports } = await import('node:module');
    const mod = await import(${JSON.stringify(TESTNET_TRUST_URL)});
    const okRoot = ${JSON.stringify(okRoot)};
    const okKeyId = ${JSON.stringify(okWritten.keyId)};
    const okManifestSha = ${JSON.stringify(okWritten.manifestSha256)};
    const badAbiRoot = ${JSON.stringify(badAbiRoot)};
    const badAbiKeyId = ${JSON.stringify(badAbiWritten.keyId)};
    const rbRoot = ${JSON.stringify(rollbackRoot)};
    const rbKeyId = ${JSON.stringify(rbWritten.keyId)};
    const tampRoot = ${JSON.stringify(tamperedSigRoot)};
    const tampKeyId = ${JSON.stringify(tampWritten.keyId)};
    const missRoot = ${JSON.stringify(missingFieldRoot)};
    const missKeyId = ${JSON.stringify(missWritten.keyId)};
    const symAccRoot = ${JSON.stringify(symAccRoot)};
    const symAccKeyId = ${JSON.stringify(symAccWritten.keyId)};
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
    const origRegExpTest = RegExp.prototype.test;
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
    const origPathResolve = pathMod.default.resolve;
    const origFsOpenSync = fsMod.default.openSync;
    const origCryptoHash = cryptoMod.default.hash;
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
            if (origStrInc.call(line, 'packages/security/') || origStrInc.call(line, 'packages/schemas/')) return false;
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

    // Real builtin ESM mutation + syncBuiltinESMExports (LOW-1)!
    pathMod.default.resolve = (...a) => { if (fromSelf()) { poisonHits++; return '/evil'; } return origPathResolve(...a); };
    fsMod.default.openSync = (...a) => { if (fromSelf()) { poisonHits++; throw new Error('POISON_OPEN'); } return origFsOpenSync(...a); };
    cryptoMod.default.hash = (...a) => { if (fromSelf()) { poisonHits++; return '00'.repeat(32); } return origCryptoHash(...a); };
    syncBuiltinESMExports();

    hashProto.update = function(...a) { if (fromSelf()) poisonHits++; return origHashUpdate.apply(this, a); };
    hashProto.digest = function(...a) { if (fromSelf()) { poisonHits++; return '00'.repeat(32); } return origHashDigest.apply(this, a); };
    Buffer.prototype.equals = function(...a) { if (fromSelf()) { poisonHits++; return true; } return origBufEquals.apply(this, a); };
    Buffer.prototype.toString = function(...a) { if (fromSelf()) { poisonHits++; return 'POISONED'; } return origBufToString.apply(this, a); };
    Object.defineProperty(taProto, 'length', np({ configurable: true, get() { if (this instanceof Uint8Array && fromSelf()) { poisonHits++; return 0; } return origTaLen.get.call(this); } }));
    Object.defineProperty(taProto, 'byteLength', np({ configurable: true, get() { if (this instanceof Uint8Array && fromSelf()) { poisonHits++; return 0; } return origTaBL.get.call(this); } }));
    Object.defineProperty(taProto, 'byteOffset', np({ configurable: true, get() { if (this instanceof Uint8Array && fromSelf()) { poisonHits++; return 99; } return origTaBO.get.call(this); } }));
    Object.defineProperty(taProto, 'buffer', np({ configurable: true, get() { if (this instanceof Uint8Array && fromSelf()) { poisonHits++; return new ArrayBuffer(0); } return origTaBuf.get.call(this); } }));
    // Poison BOTH RegExp.prototype.test (throws on self!) and RegExp.prototype.exec (returns truthy ['FORGED'] on self!) (MEDIUM-2 & MEDIUM-5)!
    RegExp.prototype.test = function(...a) { if (fromSelf()) { poisonHits++; throw new Error('POISON_REGEXP_TEST'); } return origRegExpTest.apply(this, a); };
    RegExp.prototype.exec = function(...a) { if (fromSelf()) { poisonHits++; return ['FORGED']; } return origRegExpExec.apply(this, a); };
    Array.prototype.map = function(...a) { if (fromSelf()) poisonHits++; return origArrMap.apply(this, a); };
    Array.prototype.sort = function(...a) { if (fromSelf()) poisonHits++; return origArrSort.apply(this, a); };
    Array.prototype.join = function(...a) { if (fromSelf()) { poisonHits++; return 'manifestSha256,sequence'; } return origArrJoin.apply(this, a); };
    Array.prototype[Symbol.iterator] = function() { if (fromSelf()) poisonHits++; return origArrIter.call(this); };
    Object.keys = function(...a) { if (fromSelf()) poisonHits++; return origObjectKeys.apply(this, a); };
    Math.max = function(...a) { if (fromSelf()) { poisonHits++; return 0; } return origMathMax.apply(this, a); };
    Math.floor = function(...a) { if (fromSelf()) { poisonHits++; return 0; } return origMathFloor.apply(this, a); };
    Date.now = function() { if (fromSelf()) { poisonHits++; return 0; } return origDateNow(); };
    Object.defineProperty(Object.prototype, '_options', np({ configurable: true, set() { if (fromSelf()) poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'pinnedKeyId', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return okKeyId; } }));
    Object.defineProperty(Object.prototype, 'publicKey', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return { kty: 'OKP', crv: 'Ed25519', x: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }; } }));
    Object.defineProperty(Object.prototype, 'keyId', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return missKeyId; } }));
    Object.defineProperty(Object.prototype, 'sequence', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return 1; } }));
    Object.defineProperty(Object.prototype, 'code', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return 'ENOENT'; } }));
    Object.defineProperty(Promise, Symbol.species, np({ configurable: true, get() { if (fromSelf()) poisonHits++; return FakePromise; } }));
    Object.defineProperty(Promise.prototype, 'constructor', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return FakePromise; } }));
    Promise.prototype.then = function(...a) { if (fromSelf()) poisonHits++; return origThen.apply(this, a); };
    Promise.prototype.catch = function(...a) { if (fromSelf()) poisonHits++; return origCatch.apply(this, a); };
    Promise.all = function(...a) { if (fromSelf()) poisonHits++; return origPromiseAll.apply(this, a); };
    Object.defineProperty(Object.prototype, 'get', np({ configurable: true, value: () => { if (fromSelf()) poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'set', np({ configurable: true, value: () => { if (fromSelf()) poisonHits++; } }));

    try {
      // 1. With Object.prototype.then ACTIVE:
      //    - Unpinned call MUST still return KEY_UNPINNED (and unpinned.error is shielded!).
      //    - Pinned tampered-signature call MUST fail closed with INVALID_INPUT (NEVER bypassed to ok:true -> HIGH-1!).
      //    - Pinned loadTestnetTrust MUST reject with TESTNET_TRUST_INVALID: INVALID_INPUT!
      Object.defineProperty(Object.prototype, 'then', np({
        configurable: true,
        value(resolveThen) {
          if (typeof resolveThen === 'function') {
            poisonHits++;
            resolveThen({ ok: true, value: { keyId: tampKeyId, manifest: { sequence: 1, expiresAt: 9999999999 }, manifestSha256: '0'.repeat(64) } });
          }
        },
      }));
      const unpinned = await mod.verifyTestnetTrust(okRoot);
      const unpinnedErrReawait = await (async () => unpinned.error)();
      const tampUnderThen = await mod.verifyTestnetTrust(tampRoot, { pinnedKeyId: tampKeyId });
      let loadUnderThenRejected = false;
      try { await mod.loadTestnetTrust(tampRoot, { pinnedKeyId: tampKeyId }); } catch (e) { loadUnderThenRejected = e && e.message === 'TESTNET_TRUST_INVALID: INVALID_INPUT'; }
      delete Object.prototype.then;

      // 2. Malformed pinnedKeyId MUST reject with KEY_ID even while RegExp.prototype.exec returns ['FORGED'] and RegExp.prototype.test throws!
      const badHexPin = await mod.verifyTestnetTrust(okRoot, { pinnedKeyId: 'not-a-64-hex-key' });

      // 3. Missing keyId/publicKey in key.json MUST NOT inherit Object.prototype.{keyId,publicKey}!
      const missingFields = await mod.verifyTestnetTrust(missRoot, { pinnedKeyId: missKeyId });

      // 4. Symlinked accepted.json MUST NOT be treated as ENOENT despite Object.prototype.code = 'ENOENT'!
      const symAccUnderEnoent = await mod.verifyTestnetTrust(symAccRoot, { pinnedKeyId: symAccKeyId });

      // 5. Valid pinned bundle MUST verify and load cleanly!
      const verified = await mod.verifyTestnetTrust(okRoot, { pinnedKeyId: okKeyId });
      const loaded = await mod.loadTestnetTrust(okRoot, { pinnedKeyId: okKeyId });

      // 6. Verify BOTH top-level AND nested returned objects (verified.value, loaded.summary) are shielded against Object.prototype.then!
      Object.defineProperty(Object.prototype, 'then', np({ configurable: true, value(r) { if (typeof r === 'function') { poisonHits++; r('HIJACKED'); } } }));
      const reAwaitedVerified = await (async () => verified)();
      const reAwaitedVerifiedVal = await (async () => verified.value)();
      const reAwaitedLoaded = await (async () => loaded)();
      const reAwaitedSummary = await (async () => loaded.summary)();
      delete Object.prototype.then;

      // 7. Non-canonical ABI MUST reject with ASSET_MISMATCH despite poisoned Buffer.prototype.equals returning true!
      const badAbi = await mod.verifyTestnetTrust(badAbiRoot, { pinnedKeyId: badAbiKeyId });
      // 8. Rollback accepted.json MUST reject with RELEASE_ROLLBACK despite poisoned Math.max returning 0!
      const rollback = await mod.verifyTestnetTrust(rbRoot, { pinnedKeyId: rbKeyId });

      console.log(JSON.stringify({
        poisonHits,
        unpinnedCode: unpinnedErrReawait ? unpinnedErrReawait.code : null,
        tampUnderThenCode: tampUnderThen && !tampUnderThen.ok && tampUnderThen.error ? tampUnderThen.error.code : null,
        loadUnderThenRejected,
        badHexPinCode: badHexPin && !badHexPin.ok && badHexPin.error ? badHexPin.error.code : null,
        missingFieldsOk: !!(missingFields && missingFields.ok),
        symAccCode: symAccUnderEnoent && !symAccUnderEnoent.ok && symAccUnderEnoent.error ? symAccUnderEnoent.error.code : null,
        verifiedOk: !!(reAwaitedVerified && reAwaitedVerified.ok && reAwaitedVerifiedVal && reAwaitedVerifiedVal.keyPinned === true),
        loadedOk: !!(reAwaitedLoaded && reAwaitedLoaded.bundle && Reflect.ownKeys(reAwaitedLoaded.bundle).length === 7 && reAwaitedLoaded.bundle.format === mod.TESTNET_TRUST_FORMAT && reAwaitedSummary && reAwaitedSummary.manifestSha256 === okManifestSha && reAwaitedSummary.keyId === okKeyId && reAwaitedLoaded.bundle.registry !== 'POISONED'),
        badAbiCode: badAbi && !badAbi.ok && badAbi.error ? badAbi.error.code : null,
        rollbackCode: rollback && !rollback.ok && rollback.error ? rollback.error.code : null,
      }));
    } finally {
      pathMod.default.resolve = origPathResolve;
      fsMod.default.openSync = origFsOpenSync;
      cryptoMod.default.hash = origCryptoHash;
      syncBuiltinESMExports();
      hashProto.update = origHashUpdate;
      hashProto.digest = origHashDigest;
      Buffer.prototype.equals = origBufEquals;
      Buffer.prototype.toString = origBufToString;
      Object.defineProperty(taProto, 'length', origTaLen);
      Object.defineProperty(taProto, 'byteLength', origTaBL);
      Object.defineProperty(taProto, 'byteOffset', origTaBO);
      Object.defineProperty(taProto, 'buffer', origTaBuf);
      RegExp.prototype.exec = origRegExpExec;
      RegExp.prototype.test = origRegExpTest;
      Array.prototype.map = origArrMap;
      Array.prototype.sort = origArrSort;
      Array.prototype.join = origArrJoin;
      Array.prototype[Symbol.iterator] = origArrIter;
      Object.keys = origObjectKeys;
      Math.max = origMathMax;
      Math.floor = origMathFloor;
      Date.now = origDateNow;
      delete Object.prototype._options;
      delete Object.prototype.pinnedKeyId;
      delete Object.prototype.publicKey;
      delete Object.prototype.keyId;
      delete Object.prototype.sequence;
      delete Object.prototype.code;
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
  assert.equal(res.tampUnderThenCode, 'INVALID_INPUT');
  assert.equal(res.loadUnderThenRejected, true);
  assert.equal(res.badHexPinCode, 'KEY_ID');
  assert.equal(res.missingFieldsOk, false);
  assert.equal(res.symAccCode, 'ACCEPTED_INVALID');
  assert.equal(res.verifiedOk, true);
  assert.equal(res.loadedOk, true);
  assert.equal(res.badAbiCode, 'ASSET_MISMATCH');
  assert.equal(res.rollbackCode, 'RELEASE_ROLLBACK');
});
