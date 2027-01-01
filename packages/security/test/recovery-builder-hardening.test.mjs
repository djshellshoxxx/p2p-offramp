/**
 * Adversarial hardening tests for scripts/recovery/build-evm.mjs.
 * Synthetic keys and isolated temp fixtures only; never enables release or contacts RPC.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fsPromises, { lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { registryFixture } from './lib/release-registry-fixture.mjs';
import { sha } from './lib/release-fixture.mjs';
import { verifyRelease } from '../src/release-manifest.ts';
import { SEPOLIA_RELEASE_KEY_ID } from '../../../apps/web/src/testnet/sepolia-network.ts';
import { TESTNET_ACCEPTED_FILE, TESTNET_TRUST_FILES } from '../../../apps/web/scripts/testnet-trust.mjs';
import { keygen } from '../../../scripts/sepolia/owner-release.mjs';
import { fixtureRegistry, writeTestnetTrust } from '../../../scripts/lib/testnet-fixture.mjs';
import {
  buildConfiguredEvmRecovery,
  buildEvmRecoveryPackage,
  parseBuildOptions,
  readAcceptedEvmRecoveryRelease,
  readRegularBoundedNoFollow,
} from '../../../scripts/recovery/build-evm.mjs';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const run = promisify(execFile);
const abiPath = 'contracts/evm/abi/BasicEscrow.json';
const abiBytes = new Uint8Array(await readFile(new URL('../../../contracts/evm/abi/BasicEscrow.json', import.meta.url)));

async function makeVerifiedRelease(extraOptions = {}) {
  const f = registryFixture({
    editManifest: m => {
      m.assets.push({ path: abiPath, bytes: abiBytes.length, sha256: sha(abiBytes) });
      m.assets.sort((a, b) => (a.path < b.path ? -1 : 1));
    },
  });
  f.assets.push({ path: abiPath, bytes: abiBytes });
  const checked = await verifyRelease(f.bytes, f.envelope, [f.key], 0, { ...f.options, ...extraOptions });
  assert.equal(checked.ok, true);
  return {
    verifiedRelease: checked.value,
    registryPath: f.registryPath,
    registryBytes: f.registryBytes,
    abiPath,
    abiBytes,
    networkId: 'local-evm',
    deploymentId: 'escrow-fixture',
  };
}

test('build-evm: parseBuildOptions rejects non-array, NUL bytes, stray --, duplicate help, hostile getters, and survives Array prototype tampering', () => {
  assert.equal(typeof parseBuildOptions, 'function');

  const hostileArgs = ['--out', 'archive'];
  Object.defineProperty(hostileArgs, 0, {
    get() { throw new Error('SECRET_LEAK_ARG'); },
    enumerable: true,
    configurable: true,
  });

  for (const bad of [
    null,
    undefined,
    'not-array',
    ['--help', '-h'],
    ['--help', '--'],
    ['--out', 'archive', '--'],
    ['--out', 'bad\0dir'],
    ['--out', '   '],
    ['--out', 'archive', '--deployment-id', 'bad\0id'],
    [123],
    hostileArgs,
  ]) {
    assert.throws(
      () => parseBuildOptions(bad),
      error => error?.code === 'INVALID_INPUT' && error.message === 'EVM recovery refused.',
      'must return fixed INVALID_INPUT without leaking raw error messages',
    );
  }

  const origFilter = Array.prototype.filter;
  const origMap = Array.prototype.map;
  const origPush = Array.prototype.push;
  Array.prototype.filter = () => { throw new Error('POISONED_FILTER'); };
  Array.prototype.map = () => { throw new Error('POISONED_MAP'); };
  Array.prototype.push = () => { throw new Error('POISONED_PUSH'); };
  try {
    const parsed = parseBuildOptions(['--out', 'out-dir', '--deployment-id', 'escrow-sepolia-v2']);
    assert.equal(parsed.out, 'out-dir');
    assert.equal(parsed['deployment-id'], 'escrow-sepolia-v2');
    const help = parseBuildOptions(['--help']);
    assert.equal(help.help, true);
  } finally {
    Array.prototype.filter = origFilter;
    Array.prototype.map = origMap;
    Array.prototype.push = origPush;
  }
});

test('build-evm: readRegularBoundedNoFollow enforces non-vacuous open-before-read, TOCTOU swap, mid-read growth, buffer zeroization, handle close, and invalid params', async t => {
  assert.equal(typeof readRegularBoundedNoFollow, 'function');
  const dir = await mkdtemp(resolve(tmpdir(), 'p2p-build-evm-read-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Invalid parameters fail closed cleanly.
  for (const [badPath, badMax] of [
    ['', 1024],
    ['bad\0path', 1024],
    [null, 1024],
    [resolve(dir, 'a.txt'), 0],
    [resolve(dir, 'a.txt'), -1],
    [resolve(dir, 'a.txt'), 16 * 1024 * 1024 + 1],
    [resolve(dir, 'a.txt'), 1.5],
  ]) {
    await assert.rejects(readRegularBoundedNoFollow(badPath, badMax), error => error?.code === 'UNAVAILABLE');
  }

  const target = resolve(dir, 'secret.txt');
  await writeFile(target, 'SECRET_DATA');
  const link = resolve(dir, 'link.txt');
  await symlink(target, link);
  const subDir = resolve(dir, 'subdir');
  await mkdir(subDir);
  const huge = resolve(dir, 'huge.bin');
  await writeFile(huge, Buffer.alloc(1025, 0x41));
  const fifo = resolve(dir, 'fifo.pipe');
  await run('mkfifo', [fifo]);

  // Non-vacuous spy on fsPromises.open: symlink, dir, oversized file, and FIFO MUST all refuse BEFORE open().
  const origOpen = fsPromises.open;
  let openCalls = 0;
  fsPromises.open = async function (...args) { openCalls++; return origOpen.apply(this, args); };
  syncBuiltinESMExports();
  try {
    await assert.rejects(readRegularBoundedNoFollow(link, 1024), error => error?.code === 'UNAVAILABLE');
    await assert.rejects(readRegularBoundedNoFollow(subDir, 1024), error => error?.code === 'UNAVAILABLE');
    await assert.rejects(readRegularBoundedNoFollow(huge, 1024), error => error?.code === 'UNAVAILABLE');
    const started = Date.now();
    await assert.rejects(readRegularBoundedNoFollow(fifo, 1024), error => error?.code === 'UNAVAILABLE');
    assert.ok(Date.now() - started < 1000, 'FIFO must be rejected immediately');
    assert.equal(openCalls, 0, 'symlink, directory, oversized file, and FIFO must refuse before open()');
  } finally {
    fsPromises.open = origOpen;
    syncBuiltinESMExports();
  }

  // TOCTOU swap between lstat and open (same content, new inode) must refuse.
  const swapped = resolve(dir, 'swapped.txt');
  await writeFile(swapped, 'CONTENT_A');
  let didSwap = false;
  fsPromises.open = async function (file, ...args) {
    if (file === swapped && !didSwap) {
      didSwap = true;
      await rename(swapped, `${swapped}.old`);
      await writeFile(swapped, 'CONTENT_A');
    }
    return origOpen.call(this, file, ...args);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(readRegularBoundedNoFollow(swapped, 1024), error => error?.code === 'UNAVAILABLE');
    assert.equal(didSwap, true);
  } finally {
    fsPromises.open = origOpen;
    syncBuiltinESMExports();
  }

  // Mid-read file growth (more bytes than initial.size) must refuse.
  const growing = resolve(dir, 'growing.txt');
  await writeFile(growing, '12345');
  fsPromises.open = async function (file, ...args) {
    const handle = await origOpen.call(this, file, ...args);
    if (file !== growing) return handle;
    let appended = false;
    return {
      stat: handle.stat.bind(handle),
      read: async (buf, offset, len, pos) => {
        if (!appended) {
          appended = true;
          await writeFile(growing, '123456789');
        }
        return handle.read(buf, offset, len, pos);
      },
      close: handle.close.bind(handle),
    };
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(readRegularBoundedNoFollow(growing, 1024), error => error?.code === 'UNAVAILABLE');
  } finally {
    fsPromises.open = origOpen;
    syncBuiltinESMExports();
  }

  // Buffer zeroization, exact-size allocation (initial.size + 1, not maxBytes + 1), and handle close verified.
  let capturedBuf, closed = false;
  fsPromises.open = async function (file, ...args) {
    const handle = await origOpen.call(this, file, ...args);
    if (file !== target) return handle;
    return {
      stat: handle.stat.bind(handle),
      read: async (buf, ...readArgs) => { capturedBuf = buf; return handle.read(buf, ...readArgs); },
      close: async () => { await handle.close(); closed = true; },
    };
  };
  syncBuiltinESMExports();
  try {
    const bytes = await readRegularBoundedNoFollow(target, 1024 * 1024);
    assert.equal(Object.getPrototypeOf(bytes), Uint8Array.prototype);
    assert.equal(Buffer.from(bytes).toString('utf8'), 'SECRET_DATA');
    assert.equal(closed, true);
    assert.ok(capturedBuf);
    assert.equal(capturedBuf.length, 'SECRET_DATA'.length + 1, 'must allocate initial.size + 1 rather than maxBytes + 1');
    assert.equal(capturedBuf.every(byte => byte === 0), true, 'read buffer must be zeroed in finally');
  } finally {
    fsPromises.open = origOpen;
    syncBuiltinESMExports();
  }
});

test('build-evm: readAcceptedEvmRecoveryRelease refuses empty/non-string/NUL root and survives Array prototype tampering', async t => {
  for (const badRoot of ['', 'bad\0root', null, 123, {}]) {
    await assert.rejects(readAcceptedEvmRecoveryRelease(badRoot), error => error?.code === 'INVALID_INPUT', String(badRoot));
  }

  const root = await mkdtemp(resolve(tmpdir(), 'p2p-build-evm-accepted-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(resolve(root, 'registry/testnet'), { recursive: true });
  const record = { sequence: 3, manifestSha256: 'a'.repeat(64) };
  await writeFile(resolve(root, TESTNET_ACCEPTED_FILE), JSON.stringify(record));

  const origSort = Array.prototype.sort;
  const origJoin = Array.prototype.join;
  Array.prototype.sort = () => { throw new Error('POISONED_SORT'); };
  Array.prototype.join = () => { throw new Error('POISONED_JOIN'); };
  try {
    assert.deepEqual(await readAcceptedEvmRecoveryRelease(root), record);
  } finally {
    Array.prototype.sort = origSort;
    Array.prototype.join = origJoin;
  }
});

test('build-evm: buildEvmRecoveryPackage guards hostile getters, snapshot inputs, existing/dangling-symlink/file outDir, and cleans up on post-mkdir CANCELLED', async t => {
  const dir = await mkdtemp(resolve(tmpdir(), 'p2p-build-evm-pkg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const valid = await makeVerifiedRelease();

  // Hostile getter on options must NEVER leak raw message; always maps to fixed INVALID_INPUT.
  const hostileOptions = { ...valid };
  Object.defineProperty(hostileOptions, 'outDir', {
    get() { throw new Error('SECRET_LEAK_OPTION'); },
    enumerable: true,
    configurable: true,
  });

  // Non-object options, bad string fields, Buffer/0-byte/oversized snapshot inputs refuse with INVALID_INPUT.
  for (const badOptions of [
    null,
    undefined,
    [],
    'options',
    hostileOptions,
    { ...valid, outDir: '' },
    { ...valid, outDir: '   ' },
    { ...valid, outDir: 'bad\0dir' },
    { ...valid, outDir: null },
    { ...valid, registryPath: '' },
    { ...valid, abiPath: '' },
    { ...valid, networkId: '' },
    { ...valid, deploymentId: '' },
    { ...valid, registryBytes: Buffer.from(valid.registryBytes), outDir: resolve(dir, 'buf-reg') },
    { ...valid, abiBytes: Buffer.from(valid.abiBytes), outDir: resolve(dir, 'buf-abi') },
    { ...valid, registryBytes: new Uint8Array(0), outDir: resolve(dir, 'empty-reg') },
    { ...valid, abiBytes: new Uint8Array(1024 * 1024 + 1), outDir: resolve(dir, 'huge-abi') },
  ]) {
    await assert.rejects(
      buildEvmRecoveryPackage(badOptions),
      error => error?.code === 'INVALID_INPUT' && error.message === 'EVM recovery refused.',
    );
  }

  // SharedArrayBuffer-backed Uint8Array refused for BOTH registryBytes and abiBytes.
  if (typeof SharedArrayBuffer === 'function') {
    const sabReg = new Uint8Array(new SharedArrayBuffer(valid.registryBytes.length));
    sabReg.set(valid.registryBytes);
    await assert.rejects(
      buildEvmRecoveryPackage({ ...valid, registryBytes: sabReg, outDir: resolve(dir, 'sab-reg') }),
      error => error?.code === 'INVALID_INPUT',
    );
    const sabAbi = new Uint8Array(new SharedArrayBuffer(valid.abiBytes.length));
    sabAbi.set(valid.abiBytes);
    await assert.rejects(
      buildEvmRecoveryPackage({ ...valid, abiBytes: sabAbi, outDir: resolve(dir, 'sab-abi') }),
      error => error?.code === 'INVALID_INPUT',
    );
  }

  // Pre-existing directory, regular file, live symlink, and dangling symlink outDir ALL refuse upfront with UNAVAILABLE.
  const existingDir = resolve(dir, 'existing');
  await mkdir(existingDir);
  await writeFile(resolve(existingDir, 'keep.txt'), 'KEEP');

  const existingFile = resolve(dir, 'existing-file');
  await writeFile(existingFile, 'FILE_KEEP');

  const symlinkOut = resolve(dir, 'symlink-out');
  await symlink(existingDir, symlinkOut);

  const danglingLink = resolve(dir, 'dangling-out');
  await symlink(resolve(dir, 'does-not-exist-target'), danglingLink);

  for (const outPath of [existingDir, existingFile, symlinkOut, danglingLink]) {
    const started = Date.now();
    await assert.rejects(buildEvmRecoveryPackage({ ...valid, outDir: outPath }), error => error?.code === 'UNAVAILABLE', outPath);
    assert.ok(Date.now() - started < 2000, `pre-existing ${outPath} must refuse before Vite build`);
  }
  assert.equal(await readFile(resolve(existingDir, 'keep.txt'), 'utf8'), 'KEEP');
  assert.equal(await readFile(existingFile, 'utf8'), 'FILE_KEEP');
  assert.equal((await lstat(symlinkOut)).isSymbolicLink(), true);
  assert.equal((await lstat(danglingLink)).isSymbolicLink(), true);

  // Post-mkdir CANCELLED cleans up the newly created output directory cleanly.
  let active = true;
  const cancelOut = resolve(dir, 'cancel-after-mkdir');
  const cancellable = await makeVerifiedRelease({ isCurrent: () => active });
  const origMkdir = fsPromises.mkdir;
  let mkdirSawCancelOut = false;
  fsPromises.mkdir = async function (targetPath, ...rest) {
    const res = await origMkdir.call(this, targetPath, ...rest);
    if (targetPath === cancelOut) {
      mkdirSawCancelOut = true;
      active = false;
    }
    return res;
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      buildEvmRecoveryPackage({ ...cancellable, outDir: cancelOut }),
      error => error?.code === 'CANCELLED',
    );
    assert.equal(mkdirSawCancelOut, true);
    await assert.rejects(lstat(cancelOut), { code: 'ENOENT' });
  } finally {
    fsPromises.mkdir = origMkdir;
    syncBuiltinESMExports();
  }
});

test('build-evm: buildConfiguredEvmRecovery refuses KEY_UNPINNED with 0 fs calls, and under test-only pin refuses symlinks, subdirs, oversized, null key, and hostile getters', async t => {
  assert.equal(SEPOLIA_RELEASE_KEY_ID, null);

  // Non-vacuous spy on fsPromises.lstat and fsPromises.open proving ZERO fs calls before KEY_UNPINNED.
  const origLstat = fsPromises.lstat;
  const origOpen = fsPromises.open;
  let fsCalls = 0;
  fsPromises.lstat = async function (...args) { fsCalls++; return origLstat.apply(this, args); };
  fsPromises.open = async function (...args) { fsCalls++; return origOpen.apply(this, args); };
  syncBuiltinESMExports();
  try {
    await assert.rejects(buildConfiguredEvmRecovery(null), error => error?.code === 'KEY_UNPINNED');
    await assert.rejects(buildConfiguredEvmRecovery({ outDir: '/tmp/unused', deploymentId: 'escrow-sepolia-v1' }), error => error?.code === 'KEY_UNPINNED');
    assert.equal(fsCalls, 0, 'KEY_UNPINNED must refuse before any lstat or open call');
  } finally {
    fsPromises.lstat = origLstat;
    fsPromises.open = origOpen;
    syncBuiltinESMExports();
  }

  // Exercise pinned paths in an isolated child process using the repo's test-only pin harness.
  const base = await mkdtemp(resolve(tmpdir(), 'p2p-build-evm-pinned-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const owner = keygen();

  const makePinnedRoot = async (name, mutate) => {
    const r = resolve(base, name);
    await writeTestnetTrust(r, { owner, registry: fixtureRegistry() });
    await mutate?.(r);
    return r;
  };

  const replaceWithSymlink = async (rootDir, relPath, tag) => {
    const origPath = resolve(rootDir, relPath);
    const ext = resolve(base, `external-${tag}`);
    await writeFile(ext, await readFile(origPath));
    await rm(origPath);
    await symlink(ext, origPath);
  };

  const nullKeyRoot = await makePinnedRoot('null-key', r => writeFile(resolve(r, TESTNET_TRUST_FILES.key), 'null\n'));
  const symKeyRoot = await makePinnedRoot('sym-key', r => replaceWithSymlink(r, TESTNET_TRUST_FILES.key, 'key'));
  const symRegRoot = await makePinnedRoot('sym-reg', r => replaceWithSymlink(r, TESTNET_TRUST_FILES.registry, 'reg'));
  const symManRoot = await makePinnedRoot('sym-man', r => replaceWithSymlink(r, TESTNET_TRUST_FILES.manifest, 'man'));
  const symEnvRoot = await makePinnedRoot('sym-env', r => replaceWithSymlink(r, TESTNET_TRUST_FILES.envelope, 'env'));
  const symAbiRoot = await makePinnedRoot('sym-abi', r => replaceWithSymlink(r, TESTNET_TRUST_FILES.abi, 'abi'));
  const symSubdirRoot = await makePinnedRoot('sym-subdir', async r => {
    const realDir = resolve(base, 'external-trust-dir');
    await rename(resolve(r, 'security/testnet-trust'), realDir);
    await symlink(realDir, resolve(r, 'security/testnet-trust'));
  });
  const hugeKeyRoot = await makePinnedRoot('huge-key', r => writeFile(resolve(r, TESTNET_TRUST_FILES.key), ' '.repeat(8193)));

  const driverPath = resolve(base, 'driver.mjs');
  const buildEvmUrl = new URL('../../../scripts/recovery/build-evm.mjs', import.meta.url).href;
  await writeFile(driverPath, `
    import { buildConfiguredEvmRecovery } from ${JSON.stringify(buildEvmUrl)};
    export default async function run(cfg) {
      const check = async fn => {
        try { await fn(); return 'OK'; }
        catch (e) { return e?.message === 'EVM recovery refused.' ? (e?.code ?? 'NO_CODE') : 'LEAK:' + e?.message; }
      };
      const hostile = { deploymentId: 'escrow-sepolia-v1', root: cfg.nullKeyRoot };
      Object.defineProperty(hostile, 'outDir', { get() { throw new Error('SECRET_CONFIG_LEAK'); }, enumerable: true });
      return {
        nonObject: await check(() => buildConfiguredEvmRecovery(null)),
        hostileGetter: await check(() => buildConfiguredEvmRecovery(hostile)),
        emptyOutDir: await check(() => buildConfiguredEvmRecovery({ outDir: '', root: cfg.nullKeyRoot, deploymentId: 'escrow-sepolia-v1' })),
        blankOutDir: await check(() => buildConfiguredEvmRecovery({ outDir: '   ', root: cfg.nullKeyRoot, deploymentId: 'escrow-sepolia-v1' })),
        emptyRoot: await check(() => buildConfiguredEvmRecovery({ outDir: cfg.outBase + '/a', root: '', deploymentId: 'escrow-sepolia-v1' })),
        nulOutDir: await check(() => buildConfiguredEvmRecovery({ outDir: cfg.outBase + '/a\\0b', root: cfg.nullKeyRoot, deploymentId: 'escrow-sepolia-v1' })),
        nullKey: await check(() => buildConfiguredEvmRecovery({ outDir: cfg.outBase + '/null-key', root: cfg.nullKeyRoot, deploymentId: 'escrow-sepolia-v1' })),
        symKey: await check(() => buildConfiguredEvmRecovery({ outDir: cfg.outBase + '/sym-key', root: cfg.symKeyRoot, deploymentId: 'escrow-sepolia-v1' })),
        symReg: await check(() => buildConfiguredEvmRecovery({ outDir: cfg.outBase + '/sym-reg', root: cfg.symRegRoot, deploymentId: 'escrow-sepolia-v1' })),
        symMan: await check(() => buildConfiguredEvmRecovery({ outDir: cfg.outBase + '/sym-man', root: cfg.symManRoot, deploymentId: 'escrow-sepolia-v1' })),
        symEnv: await check(() => buildConfiguredEvmRecovery({ outDir: cfg.outBase + '/sym-env', root: cfg.symEnvRoot, deploymentId: 'escrow-sepolia-v1' })),
        symAbi: await check(() => buildConfiguredEvmRecovery({ outDir: cfg.outBase + '/sym-abi', root: cfg.symAbiRoot, deploymentId: 'escrow-sepolia-v1' })),
        symSubdir: await check(() => buildConfiguredEvmRecovery({ outDir: cfg.outBase + '/sym-subdir', root: cfg.symSubdirRoot, deploymentId: 'escrow-sepolia-v1' })),
        hugeKey: await check(() => buildConfiguredEvmRecovery({ outDir: cfg.outBase + '/huge-key', root: cfg.hugeKeyRoot, deploymentId: 'escrow-sepolia-v1' })),
      };
    }
  `);
  const inputPath = resolve(base, 'input.json');
  await writeFile(inputPath, JSON.stringify({
    nullKeyRoot, symKeyRoot, symRegRoot, symManRoot, symEnvRoot, symAbiRoot, symSubdirRoot, hugeKeyRoot,
    outBase: resolve(base, 'out'),
  }));

  const { stdout } = await run(
    process.execPath,
    ['--import', './scripts/test-support/register-tsx.mjs', 'scripts/test-support/with-test-sepolia-pin.mjs', owner.keyId, driverPath, inputPath],
    { cwd: ROOT, env: { PATH: process.env.PATH ?? '', TZ: 'UTC' }, timeout: 60_000 },
  );
  const outcomes = JSON.parse(stdout);
  assert.deepEqual(outcomes, {
    nonObject: 'INVALID_INPUT',
    hostileGetter: 'INVALID_INPUT',
    emptyOutDir: 'INVALID_INPUT',
    blankOutDir: 'INVALID_INPUT',
    emptyRoot: 'INVALID_INPUT',
    nulOutDir: 'INVALID_INPUT',
    nullKey: 'KEY_UNTRUSTED',
    symKey: 'UNAVAILABLE',
    symReg: 'UNAVAILABLE',
    symMan: 'UNAVAILABLE',
    symEnv: 'UNAVAILABLE',
    symAbi: 'UNAVAILABLE',
    symSubdir: 'UNAVAILABLE',
    hugeKey: 'UNAVAILABLE',
  });
});
