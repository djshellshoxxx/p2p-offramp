/** Local reproducibility evidence; hashes below describe compiler templates, not live deployment approval. */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileEscrow, compilerSettings } from './compile.mjs';

const DEFAULT_ANVIL_PATH = fileURLToPath(new URL('../node_modules/@foundry-rs/anvil-linux-amd64/bin/anvil', import.meta.url));
const DEFAULT_LOCK_PATH = fileURLToPath(new URL('../package-lock.json', import.meta.url));
const PINNED_ANVIL_VERSION = /\bVersion: 1\.7\.1(?:\b|-)/;
const PINNED_ANVIL_COMMIT = /\b4072e48705af9d93e3c0f6e29e93b5e9a40caed8\b/;
const PINNED_TMP_OVERRIDE = '0.2.7';
const PINNED_DEPENDENCIES = Object.freeze(['solc', 'ethers', '@foundry-rs/anvil-linux-amd64', '@openzeppelin/contracts']);
const MAX_LOCKFILE_BYTES = 4 * 1024 * 1024;
const MAX_BINARY_BYTES = 256 * 1024 * 1024;
const NOFOLLOW_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const HEX64 = /^[0-9a-f]{64}$/;
const EVEN_0X_HEX = /^0x(?:[0-9a-fA-F]{2})+$/;

const digest = value => createHash('sha256').update(value).digest('hex');
const isPlainRecord = value => typeof value === 'object' && value !== null && !Array.isArray(value);
const isSafeNonEmptyString = value => typeof value === 'string' && value.length > 0 && !value.includes('\0');

function readRegularBytesNoFollow(filePath, maxBytes) {
  if (!isSafeNonEmptyString(filePath)) throw new Error('Invalid evidence file path');
  const initial = lstatSync(filePath, { bigint: true });
  if (initial.isSymbolicLink() || !initial.isFile()) {
    throw new Error('Evidence input must be a regular file');
  }
  if (initial.size > BigInt(maxBytes)) {
    throw new Error('Evidence input exceeds maximum size');
  }
  const fd = openSync(filePath, NOFOLLOW_FLAGS);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== initial.dev || opened.ino !== initial.ino || opened.size !== initial.size) {
      throw new Error('Evidence input changed during read');
    }
    const size = Number(initial.size);
    const buffer = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const n = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    const after = fstatSync(fd, { bigint: true });
    if (offset > maxBytes || BigInt(offset) !== initial.size ||
        after.dev !== initial.dev || after.ino !== initial.ino || after.size !== initial.size) {
      throw new Error('Evidence input changed or exceeded size limit');
    }
    return { bytes: buffer.subarray(0, offset), stat: after };
  } finally {
    closeSync(fd);
  }
}

/** Matches scripts/lib/is-main.mjs: fail closed on eval/print modes, preload query/hash URLs, and realpath errors. */
function isMainModule(metaUrl) {
  if (process.execArgv.some(arg => /^(?:-(?:e|p|pe)$|--(?:eval|print)(?:=|$))/.test(arg))) return false;
  if (!process.argv[1]) return false;
  try {
    const source = new URL(metaUrl);
    if (source.search || source.hash) return false;
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(source));
  } catch {
    return false;
  }
}

export function collectEscrowEvidence(options = {}) {
  if (options !== undefined && !isPlainRecord(options)) {
    throw new Error('Invalid evidence options');
  }
  const anvilPath = options?.anvilPath !== undefined ? options.anvilPath : DEFAULT_ANVIL_PATH;
  const lockPath = options?.lockPath !== undefined ? options.lockPath : DEFAULT_LOCK_PATH;
  const compileEscrowFn = options?.compileEscrowFn !== undefined ? options.compileEscrowFn : compileEscrow;
  const runAnvilFn = options?.runAnvilFn !== undefined ? options.runAnvilFn : execFileSync;

  if (!isSafeNonEmptyString(anvilPath) || !isSafeNonEmptyString(lockPath) ||
      typeof compileEscrowFn !== 'function' || typeof runAnvilFn !== 'function') {
    throw new Error('Invalid evidence options');
  }

  const resolvedAnvilPath = resolve(anvilPath);
  const resolvedLockPath = resolve(lockPath);
  const { bytes: anvilBytes, stat: anvilStat } = readRegularBytesNoFollow(resolvedAnvilPath, MAX_BINARY_BYTES);
  const { bytes: lockBytes } = readRegularBytesNoFollow(resolvedLockPath, MAX_LOCKFILE_BYTES);
  let lock;
  try {
    lock = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(lockBytes));
  } catch {
    throw new Error('Invalid package-lock.json');
  }
  if (!isPlainRecord(lock) || !isPlainRecord(lock.packages)) {
    throw new Error('Invalid lockfile structure');
  }
  const tmpEntry = Object.hasOwn(lock.packages, 'node_modules/tmp') ? lock.packages['node_modules/tmp'] : null;
  if (!isPlainRecord(tmpEntry) || tmpEntry.version !== PINNED_TMP_OVERRIDE || !isSafeNonEmptyString(tmpEntry.integrity)) {
    throw new Error('Unexpected tmp override in lockfile');
  }
  if (Object.hasOwn(lock.packages, 'node_modules/solc/node_modules/tmp')) {
    const nestedTmp = lock.packages['node_modules/solc/node_modules/tmp'];
    if (!isPlainRecord(nestedTmp) || nestedTmp.version !== PINNED_TMP_OVERRIDE || !isSafeNonEmptyString(nestedTmp.integrity)) {
      throw new Error('Unexpected nested solc tmp override in lockfile');
    }
  }

  const dependencies = {};
  for (const name of PINNED_DEPENDENCIES) {
    const key = 'node_modules/' + name;
    const entry = Object.hasOwn(lock.packages, key) ? lock.packages[key] : null;
    if (!isPlainRecord(entry) || !isSafeNonEmptyString(entry.version) || !isSafeNonEmptyString(entry.integrity)) {
      throw new Error(`Missing pinned dependency in lockfile: ${name}`);
    }
    dependencies[name] = { version: entry.version, integrity: entry.integrity };
  }

  const rawAnvilVersion = runAnvilFn(resolvedAnvilPath, ['--version'], {
    encoding: 'utf8',
    timeout: 5000,
    maxBuffer: 4096,
    env: { PATH: '' },
  });
  // Narrow hash-then-exec TOCTOU window: confirm anvil binary stayed identical across execution.
  const postAnvilStat = lstatSync(resolvedAnvilPath, { bigint: true });
  if (postAnvilStat.isSymbolicLink() || !postAnvilStat.isFile() ||
      postAnvilStat.dev !== anvilStat.dev || postAnvilStat.ino !== anvilStat.ino ||
      postAnvilStat.size !== anvilStat.size || postAnvilStat.mtimeNs !== anvilStat.mtimeNs ||
      postAnvilStat.ctimeNs !== anvilStat.ctimeNs) {
    throw new Error('Anvil binary changed during verification');
  }
  const anvilVersion = typeof rawAnvilVersion === 'string' ? rawAnvilVersion.trim() : '';
  if (!PINNED_ANVIL_VERSION.test(anvilVersion) || !PINNED_ANVIL_COMMIT.test(anvilVersion)) {
    throw new Error('Unexpected Anvil build');
  }

  const artifact = compileEscrowFn();
  if (!isPlainRecord(artifact) || !isSafeNonEmptyString(artifact.compiler) ||
      !Array.isArray(artifact.abi) || typeof artifact.sourceSha256 !== 'string' || !HEX64.test(artifact.sourceSha256) ||
      typeof artifact.bytecode !== 'string' || !EVEN_0X_HEX.test(artifact.bytecode) ||
      typeof artifact.deployedBytecode !== 'string' || !EVEN_0X_HEX.test(artifact.deployedBytecode)) {
    throw new Error('Invalid compiled BasicEscrow artifact bytecode');
  }

  return {
    localOnly: true,
    releaseEnabled: false,
    compiler: artifact.compiler,
    settings: compilerSettings,
    anvilVersion,
    anvilBinarySha256: digest(anvilBytes),
    dependencyLockSha256: digest(lockBytes),
    solcTmpOverride: tmpEntry.version,
    sourceSha256: artifact.sourceSha256,
    abiSha256: digest(JSON.stringify(artifact.abi)),
    creationBytecodeSha256: digest(Buffer.from(artifact.bytecode.slice(2), 'hex')),
    runtimeTemplateSha256: digest(Buffer.from(artifact.deployedBytecode.slice(2), 'hex')),
    runtimeTemplateIsDeployedIdentity: false,
    dependencies,
  };
}

if (isMainModule(import.meta.url)) {
  console.log(JSON.stringify(collectEscrowEvidence(), null, 2));
}
