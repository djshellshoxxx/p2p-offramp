/** Package an authenticated original profile. This grants no current release or spending authority. */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, open, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from 'vite';
import { createReleaseRegistry, verifyRelease } from '../../packages/security/src/release-manifest.ts';
import { parseRegistryBytes, parseStrictJsonBytes } from '../../packages/schemas/index.ts';
import { TESTNET_ACCEPTED_FILE, TESTNET_TRUST_FILES } from '../../apps/web/scripts/testnet-trust.mjs';
import { isSepoliaOnly, SEPOLIA_RELEASE_CHANNEL, SEPOLIA_RELEASE_KEY_ID } from '../../apps/web/src/testnet/sepolia-network.ts';
import { CLI_DEFAULT_DEPLOYMENT_ID, isDeploymentId, isMain, ROOT } from '../sepolia/lib.mjs';
import { RECOVERY_FORMAT, loadArchivedRecoveryProfile, refuseRecovery, recoveryErrorCode } from './evm-recovery.mjs';

const reflectApply = Reflect.apply;
const objectCreate = Object.create;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectKeys = Object.keys;
const objectEntries = Object.entries;
const objectFromEntries = Object.fromEntries;
const objectFreeze = Object.freeze;
const objectHasOwn = Object.hasOwn;
const isArray = Array.isArray;
const arrayPush = Array.prototype.push;
const arraySort = Array.prototype.sort;
const arrayJoin = Array.prototype.join;
const stringIncludes = String.prototype.includes;
const stringTrim = String.prototype.trim;
const stringSplit = String.prototype.split;
const isSafeInteger = Number.isSafeInteger;
const regexExec = RegExp.prototype.exec;
const jsonStringify = JSON.stringify;
const uint8Set = Uint8Array.prototype.set;
const uint8Fill = Uint8Array.prototype.fill;
const typedArrayProto = objectGetPrototypeOf(Uint8Array.prototype);
const byteLength = Object.getOwnPropertyDescriptor(typedArrayProto, 'byteLength').get;
const byteBuffer = Object.getOwnPropertyDescriptor(typedArrayProto, 'buffer').get;

const HEX64 = /^[0-9a-f]{64}$/;
const MAX_TRUST_META_BYTES = 8192;
const MAX_ASSET_BYTES = 1024 * 1024;
const MAX_STAGING_BYTES = 16 * 1024 * 1024;
const NOFOLLOW_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const isPlainRecord = value => typeof value === 'object' && value !== null && !isArray(value);
const isSafeNonEmptyString = value =>
  typeof value === 'string' && value.length > 0 && !reflectApply(stringIncludes, value, ['\0']);
const isNonBlankSafeString = value =>
  isSafeNonEmptyString(value) && reflectApply(stringTrim, value, []).length > 0;
const matches = (pattern, value) => typeof value === 'string' && reflectApply(regexExec, pattern, [value]) !== null;

/** The release's ABI asset path; the same two-asset set (registry and ABI) as every other testnet verifier (D3 Option A). */
const CANONICAL_ABI_PATH = TESTNET_TRUST_FILES.abi;
const CANONICAL_ABI_FILE = fileURLToPath(new URL('../../contracts/evm/abi/BasicEscrow.json', import.meta.url));
const CANONICAL_README_FILE = fileURLToPath(new URL('../../docs/recovery/CANONICAL-EVM.md', import.meta.url));

function snapshot(input) {
  try {
    if (typeof input !== 'object' || input === null || objectGetPrototypeOf(input) !== Uint8Array.prototype) {
      return refuseRecovery('INVALID_INPUT');
    }
    const size = reflectApply(byteLength, input, []);
    const backing = reflectApply(byteBuffer, input, []);
    if (!(backing instanceof ArrayBuffer) || size < 1 || size > MAX_ASSET_BYTES) {
      return refuseRecovery('INVALID_INPUT');
    }
    const copy = new Uint8Array(size);
    reflectApply(uint8Set, copy, [input]);
    return copy;
  } catch {
    return refuseRecovery('INVALID_INPUT');
  }
}

async function fsyncDir(directory) {
  let dirHandle;
  try {
    dirHandle = await open(directory, NOFOLLOW_FLAGS);
    await dirHandle.sync();
  } catch (error) {
    if (error?.code !== 'EISDIR' && error?.code !== 'EPERM' && error?.code !== 'EINVAL' && error?.code !== 'EBADF') throw error;
  } finally {
    await dirHandle?.close();
  }
}

/** Verifies every relative intermediate directory inside `rootDir` is a non-symlink directory (allowing symlinked checkout roots). */
async function assertNoSymlinkSubdirs(rootDir, relativePath, errorCode = 'UNAVAILABLE') {
  const segments = reflectApply(stringSplit, relativePath, ['/']);
  let current = resolve(rootDir);
  for (let i = 0; i < segments.length - 1; i++) {
    current = resolve(current, segments[i]);
    let info;
    try { info = await lstat(current); }
    catch { return refuseRecovery(errorCode); }
    if (info.isSymbolicLink() || !info.isDirectory()) return refuseRecovery(errorCode);
  }
}

/**
 * Reads a bounded regular file without following leaf symlinks or blocking on FIFOs, verifying device/inode/size
 * continuity across open and read, and wiping its temporary read buffer in finally.
 */
export async function readRegularBoundedNoFollow(filePath, maxBytes, errorCode = 'UNAVAILABLE') {
  if (!isSafeNonEmptyString(filePath) || !isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_STAGING_BYTES) {
    return refuseRecovery(errorCode);
  }
  let initial;
  try {
    initial = await lstat(filePath, { bigint: true });
  } catch {
    return refuseRecovery(errorCode);
  }
  let handle, buffer;
  try {
    if (!initial.isFile() || initial.isSymbolicLink() || initial.size > BigInt(maxBytes)) {
      return refuseRecovery(errorCode);
    }
    handle = await open(filePath, NOFOLLOW_FLAGS);
    const sameFile = stat => stat.isFile() && stat.dev === initial.dev && stat.ino === initial.ino && stat.size === initial.size;
    if (!sameFile(await handle.stat({ bigint: true }))) return refuseRecovery(errorCode);
    buffer = Buffer.alloc(Number(initial.size) + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > maxBytes || BigInt(length) !== initial.size || !sameFile(await handle.stat({ bigint: true }))) {
      return refuseRecovery(errorCode);
    }
    const copy = new Uint8Array(length);
    reflectApply(uint8Set, copy, [new Uint8Array(buffer.buffer, buffer.byteOffset, length)]);
    return copy;
  } catch {
    return refuseRecovery(errorCode);
  } finally {
    if (buffer) reflectApply(uint8Fill, buffer, [0]);
    if (handle) {
      try { await handle.close(); } catch { refuseRecovery(errorCode); }
    }
  }
}

export async function buildEvmRecoveryPackage(options) {
  let verifiedRelease, registryPath, registryBytes, abiPath, abiBytes, networkId, deploymentId, outDir;
  try {
    if (!isPlainRecord(options)) return refuseRecovery('INVALID_INPUT');
    ({ verifiedRelease, registryPath, registryBytes, abiPath, abiBytes, networkId, deploymentId, outDir } = options);
    if (!isSafeNonEmptyString(registryPath) || !isSafeNonEmptyString(abiPath) ||
        !isSafeNonEmptyString(networkId) || !isSafeNonEmptyString(deploymentId) ||
        !isNonBlankSafeString(outDir)) {
      return refuseRecovery('INVALID_INPUT');
    }
  } catch {
    return refuseRecovery('INVALID_INPUT');
  }
  const directory = resolve(outDir);
  let staging, created = false;
  try {
    // Fail fast before running Vite if the destination already exists (regular dir, file, or symlink).
    let existingOut = null;
    try { existingOut = await lstat(directory); } catch (error) { if (error?.code !== 'ENOENT') return refuseRecovery('UNAVAILABLE'); }
    if (existingOut !== null) return refuseRecovery('UNAVAILABLE');

    const registryCopy = snapshot(registryBytes), abiCopy = snapshot(abiBytes);
    // Opaque proof validation must precede all property reads on the supplied proof.
    const checked = await createReleaseRegistry(verifiedRelease, registryPath, registryCopy);
    if (!checked.ok) return refuseRecovery(checked.error.code);
    const bound = checked.value, manifest = verifiedRelease.manifest;
    let asset;
    if (isArray(manifest?.assets)) {
      for (let i = 0; i < manifest.assets.length; i++) {
        if (manifest.assets[i]?.path === abiPath) { asset = manifest.assets[i]; break; }
      }
    }
    const committedAbi = await readRegularBoundedNoFollow(CANONICAL_ABI_FILE, MAX_ASSET_BYTES, 'UNAVAILABLE');
    if (!asset || asset.bytes !== abiCopy.length || asset.sha256 !== sha(abiCopy) ||
        Buffer.compare(abiCopy, committedAbi) !== 0) {
      return refuseRecovery('ASSET_MISMATCH');
    }
    if (!bound.network(networkId) || !bound.deployment(networkId, deploymentId)) return refuseRecovery('UNSUPPORTED_PROVIDER');
    const profile = {
      format: RECOVERY_FORMAT,
      release: {
        releaseId: manifest.releaseId,
        manifestSha256: verifiedRelease.manifestSha256,
        sequence: manifest.sequence,
        expiresAt: manifest.expiresAt,
        sourceCommit: manifest.sourceCommit,
      },
      registry: { path: registryPath, sha256: sha(registryCopy), bytes: Buffer.from(registryCopy).toString('base64url') },
      abi: { path: abiPath, sha256: sha(abiCopy), bytes: abiCopy.length },
      networkId,
      deploymentId,
      historicalOnly: true,
      releaseEnabled: false,
    };
    await loadArchivedRecoveryProfile(profile);
    const readme = await readRegularBoundedNoFollow(CANONICAL_README_FILE, MAX_ASSET_BYTES, 'UNAVAILABLE');
    const artifacts = {
      'registry.json': registryCopy,
      'BasicEscrow.json': abiCopy,
      'profile.json': Buffer.from(jsonStringify(profile, null, 2) + '\n'),
      'README.md': readme,
    };
    const artifactEntries = objectEntries(artifacts);
    const expectedEntries = [];
    for (let i = 0; i < artifactEntries.length; i++) {
      const [path, bytes] = artifactEntries[i];
      reflectApply(arrayPush, expectedEntries, [[path, { sha256: sha(bytes), bytes: bytes.length }]]);
    }
    const expected = objectFromEntries(expectedEntries);
    staging = await mkdtemp(resolve(tmpdir(), 'p2p-evm-recovery-build-'));
    await build({
      configFile: false,
      logLevel: 'error',
      ssr: { noExternal: true },
      define: { __P2P_EVM_RECOVERY_CONFIG__: jsonStringify({ profile, expected }) },
      build: {
        ssr: fileURLToPath(new URL('./evm-cli.mjs', import.meta.url)),
        outDir: staging,
        emptyOutDir: true,
        target: 'node24',
        minify: false,
        sourcemap: false,
        rollupOptions: { output: { entryFileNames: 'recover.mjs', codeSplitting: false } },
      },
    });
    for (let i = 0; i < artifactEntries.length; i++) {
      const [path, bytes] = artifactEntries[i];
      await writeFile(resolve(staging, path), bytes);
    }
    const stagedNames = reflectApply(arraySort, await readdir(staging), []);
    const files = [];
    for (let i = 0; i < stagedNames.length; i++) {
      const path = stagedNames[i];
      const bytes = await readRegularBoundedNoFollow(resolve(staging, path), MAX_STAGING_BYTES, 'UNAVAILABLE');
      reflectApply(arrayPush, files, [{ path, bytes: bytes.length, sha256: sha(bytes) }]);
    }
    await writeFile(resolve(staging, 'checksums.json'), jsonStringify({ format: 'p2p-offramp/recovery-checksums/v1', files }, null, 2) + '\n');
    if (!bound.network(networkId) || !bound.deployment(networkId, deploymentId)) return refuseRecovery('CANCELLED');
    await mkdir(directory); created = true;
    const allStaged = await readdir(staging);
    for (let i = 0; i < allStaged.length; i++) {
      const path = allStaged[i];
      await cp(resolve(staging, path), resolve(directory, path), { errorOnExist: true, force: false });
    }
    await fsyncDir(directory);
    // Packaging does not outlive the live proof that supplied the historical pins.
    if (!bound.network(networkId) || !bound.deployment(networkId, deploymentId)) return refuseRecovery('CANCELLED');
    return { directory, executable: resolve(directory, 'recover.mjs'), files, profile };
  } catch (error) {
    if (created) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    return refuseRecovery(recoveryErrorCode(error));
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Only ENOENT means no retained rollback floor; present files require the exact accepted-release record. */
export async function readAcceptedEvmRecoveryRelease(root = ROOT) {
  if (!isSafeNonEmptyString(root)) return refuseRecovery('INVALID_INPUT');
  const path = resolve(root, TESTNET_ACCEPTED_FILE);
  let initial;
  try { initial = await lstat(path, { bigint: true }); }
  catch (error) { if (error?.code === 'ENOENT') return null; return refuseRecovery('RELEASE_ROLLBACK'); }
  let handle, buffer;
  try {
    if (!initial.isFile() || initial.isSymbolicLink() || initial.size > BigInt(MAX_TRUST_META_BYTES)) return refuseRecovery('RELEASE_ROLLBACK');
    handle = await open(path, NOFOLLOW_FLAGS);
    const sameFile = stat => stat.isFile() && stat.dev === initial.dev && stat.ino === initial.ino && stat.size === initial.size;
    if (!sameFile(await handle.stat({ bigint: true }))) return refuseRecovery('RELEASE_ROLLBACK');
    buffer = Buffer.alloc(Number(initial.size) + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > MAX_TRUST_META_BYTES || BigInt(length) !== initial.size || !sameFile(await handle.stat({ bigint: true }))) {
      return refuseRecovery('RELEASE_ROLLBACK');
    }
    const accepted = parseStrictJsonBytes(new Uint8Array(buffer.buffer, buffer.byteOffset, length), MAX_TRUST_META_BYTES);
    if (!isPlainRecord(accepted)) return refuseRecovery('RELEASE_ROLLBACK');
    const keys = reflectApply(arraySort, objectKeys(accepted), []);
    if (reflectApply(arrayJoin, keys, [',']) !== 'manifestSha256,sequence' ||
        !isSafeInteger(accepted.sequence) || accepted.sequence < 1 ||
        !matches(HEX64, accepted.manifestSha256)) {
      return refuseRecovery('RELEASE_ROLLBACK');
    }
    return objectFreeze({ sequence: accepted.sequence, manifestSha256: accepted.manifestSha256 });
  } catch {
    return refuseRecovery('RELEASE_ROLLBACK');
  } finally {
    if (buffer) reflectApply(uint8Fill, buffer, [0]);
    if (handle) { try { await handle.close(); } catch { refuseRecovery('RELEASE_ROLLBACK'); } }
  }
}

/**
 * Maintained Sepolia build policy only; no public-key, genesis or policy override. `deploymentId` names the signed
 * deployment the package recovers (each deployment gets its own package, archived under its release; see
 * docs/recovery/OWNER-TESTNET-RELEASE-RUNBOOK.md). An unset key pin refuses before any input is read.
 */
export async function buildConfiguredEvmRecovery(options) {
  if (SEPOLIA_RELEASE_KEY_ID === null) return refuseRecovery('KEY_UNPINNED');
  let outDir, root, deploymentId;
  try {
    if (!isPlainRecord(options)) return refuseRecovery('INVALID_INPUT');
    ({ outDir, root = ROOT, deploymentId } = options);
    if (!isDeploymentId(deploymentId) || !isNonBlankSafeString(outDir) || !isSafeNonEmptyString(root)) {
      return refuseRecovery('INVALID_INPUT');
    }
  } catch {
    return refuseRecovery('INVALID_INPUT');
  }
  try {
    const names = TESTNET_TRUST_FILES;
    await Promise.all([
      assertNoSymlinkSubdirs(root, names.key, 'UNAVAILABLE'),
      assertNoSymlinkSubdirs(root, names.registry, 'UNAVAILABLE'),
      assertNoSymlinkSubdirs(root, names.manifest, 'UNAVAILABLE'),
      assertNoSymlinkSubdirs(root, names.envelope, 'UNAVAILABLE'),
      assertNoSymlinkSubdirs(root, CANONICAL_ABI_PATH, 'UNAVAILABLE'),
    ]);
    const [keyBytes, registry, manifest, envelope, abi] = await Promise.all([
      readRegularBoundedNoFollow(resolve(root, names.key), MAX_TRUST_META_BYTES, 'UNAVAILABLE'),
      readRegularBoundedNoFollow(resolve(root, names.registry), MAX_ASSET_BYTES, 'UNAVAILABLE'),
      readRegularBoundedNoFollow(resolve(root, names.manifest), MAX_ASSET_BYTES, 'UNAVAILABLE'),
      readRegularBoundedNoFollow(resolve(root, names.envelope), MAX_TRUST_META_BYTES, 'UNAVAILABLE'),
      readRegularBoundedNoFollow(resolve(root, CANONICAL_ABI_PATH), MAX_ASSET_BYTES, 'UNAVAILABLE'),
    ]);
    const key = parseStrictJsonBytes(keyBytes, MAX_TRUST_META_BYTES);
    const detached = parseStrictJsonBytes(envelope, MAX_TRUST_META_BYTES);
    if (!isPlainRecord(key) || !matches(HEX64, key.keyId) || key.keyId !== SEPOLIA_RELEASE_KEY_ID) {
      return refuseRecovery('KEY_UNTRUSTED');
    }
    const accepted = await readAcceptedEvmRecoveryRelease(root);
    const proof = await verifyRelease(
      manifest,
      detached,
      [key.publicKey],
      accepted === null ? 0 : accepted.sequence,
      {
        channel: SEPOLIA_RELEASE_CHANNEL,
        assets: [{ path: names.registry, bytes: registry }, { path: CANONICAL_ABI_PATH, bytes: abi }],
        ...(accepted === null ? {} : { installedManifestSha256: accepted.manifestSha256 }),
      },
    );
    if (!proof.ok) return refuseRecovery(proof.error.code);
    if (proof.value.keyId !== SEPOLIA_RELEASE_KEY_ID || !isSepoliaOnly(parseRegistryBytes(registry))) {
      return refuseRecovery('WRONG_CHAIN');
    }
    return buildEvmRecoveryPackage({
      verifiedRelease: proof.value,
      registryPath: names.registry,
      registryBytes: registry,
      abiPath: CANONICAL_ABI_PATH,
      abiBytes: abi,
      networkId: 'sepolia',
      deploymentId,
      outDir,
    });
  } catch (error) {
    return refuseRecovery(recoveryErrorCode(error));
  }
}

export function parseBuildOptions(args) {
  const options = { out: { type: 'string' }, 'deployment-id': { type: 'string' }, help: { type: 'boolean', short: 'h' } };
  try {
    if (!isArray(args)) return refuseRecovery('INVALID_INPUT');
    const cleanArgs = [];
    for (let i = 0; i < args.length; i++) {
      const value = args[i];
      if (typeof value !== 'string' || reflectApply(stringIncludes, value, ['\0'])) return refuseRecovery('INVALID_INPUT');
      reflectApply(arrayPush, cleanArgs, [value]);
    }
    const { values, tokens } = parseArgs({ args: cleanArgs, options, strict: true, tokens: true });
    const seen = objectCreate(null);
    let count = 0;
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].kind !== 'option') return refuseRecovery('INVALID_INPUT');
      const name = tokens[i].name;
      if (objectHasOwn(seen, name)) return refuseRecovery('INVALID_INPUT');
      seen[name] = true;
      count++;
    }
    // --help alone, or a nonempty --out with at most one well-formed --deployment-id (CLI default escrow-sepolia-v1);
    // no option may repeat.
    const deploymentId = values['deployment-id'] ?? CLI_DEFAULT_DEPLOYMENT_ID;
    const validOut = isNonBlankSafeString(values.out);
    if (values.help ? count === 1 : validOut && isDeploymentId(deploymentId)) {
      return { ...values, 'deployment-id': deploymentId };
    }
  } catch {
    // Argument-parser and caller-getter errors are input refusals. The underlying message can contain caller input.
  }
  return refuseRecovery('INVALID_INPUT');
}

if (isMain(import.meta.url)) {
  try {
    const values = parseBuildOptions(process.argv.slice(2));
    if (values.help) {
      console.log('Usage: node --import ./scripts/test-support/register-tsx.mjs scripts/recovery/build-evm.mjs --out <new-directory> [--deployment-id escrow-sepolia-v1]\n' +
        'Package historical Sepolia recovery tools for one signed deployment from a verified registry and ABI. The output directory must be new.\n' +
        'Use --help or -h to display this help.');
    } else {
      const result = await buildConfiguredEvmRecovery({ outDir: values.out, deploymentId: values['deployment-id'] });
      console.log(jsonStringify({ ok: true, value: { directory: result.directory, files: result.files } }));
    }
  } catch (error) {
    console.log(jsonStringify({ ok: false, error: { code: recoveryErrorCode(error) } }));
    process.exitCode = 1;
  }
}
