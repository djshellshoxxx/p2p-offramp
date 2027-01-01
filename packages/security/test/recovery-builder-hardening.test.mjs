/**
 * Adversarial hardening tests for scripts/recovery/build-evm.mjs.
 * Synthetic keys and isolated temp fixtures only; never enables release or contacts RPC.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fsPromises, { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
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

async function makeVerifiedRelease() {
  const f = registryFixture({
    editManifest: m => {
      m.assets.push({ path: abiPath, bytes: abiBytes.length, sha256: sha(abiBytes) });
      m.assets.sort((a, b) => (a.path < b.path ? -1 : 1));
    },
  });
  f.assets.push({ path: abiPath, bytes: abiBytes });
  const checked = await verifyRelease(f.bytes, f.envelope, [f.key], 0, f.options);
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

test('build-evm: parseBuildOptions rejects non-array, NUL bytes, stray option terminator --, and survives Array prototype tampering', () => {
  assert.equal(typeof parseBuildOptions, 'function');

  for (const bad of [
    null,
    undefined,
    'not-array',
    ['--help', '--'],
    ['--out', 'archive', '--'],
    ['--out', 'bad\0dir'],
    ['--out', '   '],
    ['--out', 'archive', '--deployment-id', 'bad\0id'],
    [123],
  ]) {
    assert.throws(() => parseBuildOptions(bad), error => error?.code === 'INVALID_INPUT', JSON.stringify(bad));
  }

  const origFilter = Array.prototype.filter;
  const origMap = Array.prototype.map;
  Array.prototype.filter = () => { throw new Error('POISONED_FILTER'); };
  Array.prototype.map = () => { throw new Error('POISONED_MAP'); };
  try {
    const parsed = parseBuildOptions(['--out', 'out-dir', '--deployment-id', 'escrow-sepolia-v2']);
    assert.equal(parsed.out, 'out-dir');
    assert.equal(parsed['deployment-id'], 'escrow-sepolia-v2');
    const help = parseBuildOptions(['--help']);
    assert.equal(help.help, true);
  } finally {
    Array.prototype.filter = origFilter;
    Array.prototype.map = origMap;
  }
});

test('build-evm: readRegularBoundedNoFollow refuses symlinks, directories, FIFOs, and oversized files without whole-file allocation', async t => {
  assert.equal(typeof readRegularBoundedNoFollow, 'function');
  const dir = await mkdtemp(resolve(tmpdir(), 'p2p-build-evm-read-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const target = resolve(dir, 'secret.txt');
  await writeFile(target, 'SECRET_DATA');
  const link = resolve(dir, 'link.txt');
  await symlink(target, link);
  await assert.rejects(readRegularBoundedNoFollow(link, 1024), error => error?.code === 'UNAVAILABLE');

  const subDir = resolve(dir, 'subdir');
  await mkdir(subDir);
  await assert.rejects(readRegularBoundedNoFollow(subDir, 1024), error => error?.code === 'UNAVAILABLE');

  // Oversized file refused before reading whole file.
  const huge = resolve(dir, 'huge.bin');
  await writeFile(huge, Buffer.alloc(1025, 0x41));
  const origReadFile = fsPromises.readFile;
  let wholeReads = 0;
  fsPromises.readFile = async function (...args) { wholeReads++; return origReadFile.apply(this, args); };
  syncBuiltinESMExports();
  try {
    await assert.rejects(readRegularBoundedNoFollow(huge, 1024), error => error?.code === 'UNAVAILABLE');
    assert.equal(wholeReads, 0);
  } finally {
    fsPromises.readFile = origReadFile;
    syncBuiltinESMExports();
  }

  // FIFO refused promptly without hanging.
  const fifo = resolve(dir, 'fifo.pipe');
  await run('mkfifo', [fifo]);
  const started = Date.now();
  await assert.rejects(readRegularBoundedNoFollow(fifo, 1024), error => error?.code === 'UNAVAILABLE');
  assert.ok(Date.now() - started < 1000, 'FIFO must be rejected immediately');

  // Valid regular file returns exact owned Uint8Array bytes.
  const bytes = await readRegularBoundedNoFollow(target, 1024);
  assert.equal(Object.getPrototypeOf(bytes), Uint8Array.prototype);
  assert.equal(Buffer.from(bytes).toString('utf8'), 'SECRET_DATA');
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

test('build-evm: buildEvmRecoveryPackage validates options, SharedArrayBuffer, and refuses existing/symlinked outDir upfront', async t => {
  const dir = await mkdtemp(resolve(tmpdir(), 'p2p-build-evm-pkg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const valid = await makeVerifiedRelease();

  // Non-object options and bad string fields refuse with INVALID_INPUT.
  for (const badOptions of [
    null,
    undefined,
    [],
    'options',
    { ...valid, outDir: '' },
    { ...valid, outDir: 'bad\0dir' },
    { ...valid, outDir: null },
    { ...valid, registryPath: '' },
    { ...valid, abiPath: '' },
    { ...valid, networkId: '' },
    { ...valid, deploymentId: '' },
  ]) {
    await assert.rejects(buildEvmRecoveryPackage(badOptions), error => error?.code === 'INVALID_INPUT');
  }

  // SharedArrayBuffer-backed Uint8Array refused as INVALID_INPUT.
  if (typeof SharedArrayBuffer === 'function') {
    const sab = new SharedArrayBuffer(valid.registryBytes.length);
    const sharedView = new Uint8Array(sab);
    sharedView.set(valid.registryBytes);
    await assert.rejects(
      buildEvmRecoveryPackage({ ...valid, registryBytes: sharedView, outDir: resolve(dir, 'sab-out') }),
      error => error?.code === 'INVALID_INPUT',
    );
  }

  // Pre-existing outDir (both real directory and symlink) refused immediately with UNAVAILABLE without modifying target.
  const existingDir = resolve(dir, 'existing');
  await mkdir(existingDir);
  await writeFile(resolve(existingDir, 'keep.txt'), 'KEEP');
  const startExisting = Date.now();
  await assert.rejects(
    buildEvmRecoveryPackage({ ...valid, outDir: existingDir }),
    error => error?.code === 'UNAVAILABLE',
  );
  assert.ok(Date.now() - startExisting < 2000, 'existing outDir must refuse before Vite build');
  assert.equal(await readFile(resolve(existingDir, 'keep.txt'), 'utf8'), 'KEEP');

  const symlinkOut = resolve(dir, 'symlink-out');
  await symlink(existingDir, symlinkOut);
  const startLink = Date.now();
  await assert.rejects(
    buildEvmRecoveryPackage({ ...valid, outDir: symlinkOut }),
    error => error?.code === 'UNAVAILABLE',
  );
  assert.ok(Date.now() - startLink < 2000, 'symlinked outDir must refuse before Vite build');
  assert.equal((await lstat(symlinkOut)).isSymbolicLink(), true);
  assert.equal(await readFile(resolve(existingDir, 'keep.txt'), 'utf8'), 'KEEP');
});

test('build-evm: buildConfiguredEvmRecovery preserves KEY_UNPINNED first and under test-only pin refuses symlinks, null key JSON, and bad options', async t => {
  assert.equal(SEPOLIA_RELEASE_KEY_ID, null);
  await assert.rejects(buildConfiguredEvmRecovery(null), error => error?.code === 'KEY_UNPINNED');

  // Exercise pinned paths in an isolated child process using the repo's test-only pin harness.
  const base = await mkdtemp(resolve(tmpdir(), 'p2p-build-evm-pinned-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const owner = keygen();

  // Case 1: null JSON in key file -> KEY_UNTRUSTED (not raw TypeError/UNAVAILABLE).
  const nullKeyRoot = resolve(base, 'null-key');
  await writeTestnetTrust(nullKeyRoot, { owner, registry: fixtureRegistry() });
  await writeFile(resolve(nullKeyRoot, TESTNET_TRUST_FILES.key), 'null\n');

  // Case 2: symlinked trust key file -> refused cleanly (UNAVAILABLE).
  const symKeyRoot = resolve(base, 'sym-key');
  await writeTestnetTrust(symKeyRoot, { owner, registry: fixtureRegistry() });
  const externalKey = resolve(base, 'external-key.json');
  await writeFile(externalKey, await readFile(resolve(symKeyRoot, TESTNET_TRUST_FILES.key)));
  await rm(resolve(symKeyRoot, TESTNET_TRUST_FILES.key));
  await symlink(externalKey, resolve(symKeyRoot, TESTNET_TRUST_FILES.key));

  // Case 3: symlinked registry file -> refused cleanly (UNAVAILABLE).
  const symRegRoot = resolve(base, 'sym-reg');
  await writeTestnetTrust(symRegRoot, { owner, registry: fixtureRegistry() });
  const externalReg = resolve(base, 'external-reg.json');
  await writeFile(externalReg, await readFile(resolve(symRegRoot, TESTNET_TRUST_FILES.registry)));
  await rm(resolve(symRegRoot, TESTNET_TRUST_FILES.registry));
  await symlink(externalReg, resolve(symRegRoot, TESTNET_TRUST_FILES.registry));

  const driverPath = resolve(base, 'driver.mjs');
  const buildEvmUrl = new URL('../../../scripts/recovery/build-evm.mjs', import.meta.url).href;
  await writeFile(driverPath, `
    import { buildConfiguredEvmRecovery } from ${JSON.stringify(buildEvmUrl)};
    export default async function run({ nullKeyRoot, symKeyRoot, symRegRoot, outBase }) {
      const check = async fn => { try { await fn(); return 'OK'; } catch (e) { return e?.code ?? 'RAW_THROW'; } };
      return {
        nonObject: await check(() => buildConfiguredEvmRecovery(null)),
        emptyOutDir: await check(() => buildConfiguredEvmRecovery({ outDir: '', root: nullKeyRoot, deploymentId: 'escrow-sepolia-v1' })),
        emptyRoot: await check(() => buildConfiguredEvmRecovery({ outDir: outBase + '/a', root: '', deploymentId: 'escrow-sepolia-v1' })),
        nulOutDir: await check(() => buildConfiguredEvmRecovery({ outDir: outBase + '/a\\0b', root: nullKeyRoot, deploymentId: 'escrow-sepolia-v1' })),
        nullKey: await check(() => buildConfiguredEvmRecovery({ outDir: outBase + '/null-key', root: nullKeyRoot, deploymentId: 'escrow-sepolia-v1' })),
        symKey: await check(() => buildConfiguredEvmRecovery({ outDir: outBase + '/sym-key', root: symKeyRoot, deploymentId: 'escrow-sepolia-v1' })),
        symReg: await check(() => buildConfiguredEvmRecovery({ outDir: outBase + '/sym-reg', root: symRegRoot, deploymentId: 'escrow-sepolia-v1' })),
      };
    }
  `);
  const inputPath = resolve(base, 'input.json');
  await writeFile(inputPath, JSON.stringify({ nullKeyRoot, symKeyRoot, symRegRoot, outBase: resolve(base, 'out') }));

  const { stdout } = await run(
    process.execPath,
    ['--import', './scripts/test-support/register-tsx.mjs', 'scripts/test-support/with-test-sepolia-pin.mjs', owner.keyId, driverPath, inputPath],
    { cwd: ROOT, env: { PATH: process.env.PATH ?? '', TZ: 'UTC' }, timeout: 60_000 },
  );
  const outcomes = JSON.parse(stdout);
  assert.deepEqual(outcomes, {
    nonObject: 'INVALID_INPUT',
    emptyOutDir: 'INVALID_INPUT',
    emptyRoot: 'INVALID_INPUT',
    nulOutDir: 'INVALID_INPUT',
    nullKey: 'KEY_UNTRUSTED',
    symKey: 'UNAVAILABLE',
    symReg: 'UNAVAILABLE',
  });
});
