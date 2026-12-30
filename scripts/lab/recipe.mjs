import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { execFile } from 'node:child_process';
import { lstat, open, readdir } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { promisify, types } from 'node:util';
import { checkToolchain } from '../sepolia/lib.mjs';

const exec = promisify(execFile);
export const IMAGE_DIGEST = 'sha256:107ceb6ad85808049dccef12414bf17b08eceb299eaf755c0339dc5fc8958d6b';
export const NODE_VERSION = 'v24.19.0';
export const NPM_VERSION = '11.17.0';
export const sha256 = value => createHash('sha256').update(value).digest('hex');
export class LabError extends Error { constructor(code) { super(code); this.code = code; } }

const MAX_RECIPE_FILE_BYTES = 16 * 1024 * 1024;
const ALLOWED_ENV_KEYS = ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'FOUNDRY_BIN', 'FOUNDRY_SOLC'];

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || types.isProxy(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function ownData(obj, key) {
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  return desc && desc.enumerable && Object.hasOwn(desc, 'value') ? desc.value : undefined;
}

async function assertRealDir(path) {
  if (typeof path !== 'string' || path.length === 0 || path.includes('\0')) throw new LabError('LAB_PATH_INVALID');
  const resolved = resolve(path);
  let info;
  try { info = await lstat(resolved); } catch { throw new LabError('LAB_PATH_INVALID'); }
  if (!info.isDirectory() || info.isSymbolicLink()) throw new LabError('LAB_PATH_INVALID');
  return resolved;
}

function validateRelativePath(path) {
  if (typeof path !== 'string' || path.length === 0 || path.includes('\0') || path.startsWith('/')) throw new LabError('LAB_PATH_INVALID');
  if (!/^[A-Za-z0-9_./-]+$/.test(path)) throw new LabError('LAB_PATH_INVALID');
  const parts = path.split('/');
  if (parts.some(part => part === '' || part === '.' || part === '..')) throw new LabError('LAB_PATH_INVALID');
  return parts;
}

async function readRegularFileBytes(resolvedRoot, relPath) {
  const parts = validateRelativePath(relPath);
  const parents = [];
  let current = resolvedRoot;
  for (let i = 0; i < parts.length; i++) {
    current = resolve(current, parts[i]);
    const rel = relative(resolvedRoot, current);
    if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new LabError('LAB_PATH_INVALID');
    const st = await lstat(current, { bigint: true });
    if (st.isSymbolicLink()) throw new LabError('LAB_PATH_INVALID');
    if (i < parts.length - 1) {
      if (!st.isDirectory()) throw new LabError('LAB_PATH_INVALID');
      parents.push({ path: current, dev: st.dev, ino: st.ino });
    }
  }
  const info = await lstat(current, { bigint: true });
  if (!info.isFile() || info.isSymbolicLink() || info.size > BigInt(MAX_RECIPE_FILE_BYTES)) throw new LabError('LAB_PATH_INVALID');
  const file = await open(current, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.ino !== info.ino || before.dev !== info.dev || before.size !== info.size) throw new LabError('LAB_PATH_INVALID');
    const buffer = Buffer.alloc(Number(before.size) + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    if (BigInt(length) !== before.size || after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
      throw new LabError('LAB_PATH_INVALID');
    }
    for (const parent of parents) {
      const cur = await lstat(parent.path, { bigint: true });
      if (!cur.isDirectory() || cur.isSymbolicLink() || cur.dev !== parent.dev || cur.ino !== parent.ino) {
        throw new LabError('LAB_PATH_INVALID');
      }
    }
    return buffer.subarray(0, length);
  } finally { await file.close(); }
}

// This is a local developer recipe, never a release, signing or device attestation.
export async function createLabRecipe(root, env = process.env) {
  if (process.platform !== 'linux' || process.arch !== 'x64' || process.version !== NODE_VERSION) throw new LabError('LAB_UNSUPPORTED');
  const resolvedRoot = await assertRealDir(root);
  const safeEnv = cleanLabEnvironment(env);
  const sourceCommit = (await exec('git', ['rev-parse', 'HEAD'], { cwd: resolvedRoot, env: safeEnv })).stdout.trim();
  if (!/^[a-f0-9]{40}$/.test(sourceCommit)) throw new LabError('LAB_SOURCE_INVALID');
  const sourceDirty = (await exec('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: resolvedRoot, env: safeEnv })).stdout.trim() !== '';
  const config = JSON.parse((await readRegularFileBytes(resolvedRoot, '.devcontainer/devcontainer.json')).toString('utf8'));
  validatePortPolicy(config);
  const recipeFiles = ['.devcontainer/Dockerfile', '.devcontainer/devcontainer.json', 'scripts/lab/recipe.mjs', 'scripts/lab/run.mjs', 'scripts/lab/command.mjs'];
  const devcontainerDigest = await digestFiles(resolvedRoot, recipeFiles);
  const lockfileDigest = await digestFiles(resolvedRoot, ['package-lock.json']);
  const fixtureFiles = await collectFiles(resolvedRoot, 'packages/domain/test/fixtures/local-evm-scenario');
  const fixturesDigest = await digestFiles(resolvedRoot, fixtureFiles);
  const foundry = await checkToolchain(safeEnv);
  const npm = (await exec('npm', ['--version'], { env: safeEnv })).stdout.trim();
  if (npm !== NPM_VERSION) throw new LabError('TOOLCHAIN_MISMATCH');
  return {
    sourceCommit, sourceDirty, devcontainerDigest, imageDigest: IMAGE_DIGEST,
    toolVersions: { node: process.version, npm, ...foundry }, lockfileDigest,
    ports: [{ port: 3000, privateRequirement: true, actualVisibility: 'unknown', hostVisibilityVerified: false, purpose: 'static-preview-only' }], fixturesDigest,
    fixtureFiles, chainIds: ['31337'], supportedTargets: ['linux-amd64-evm-local'],
    unsupportedTargets: ['solana-local-validator', 'physical-wallet', 'production'],
  };
}

export function validatePortPolicy(config) {
  if (!isPlainObject(config)) throw new LabError('PORT_EXPOSURE');
  const forwardPorts = ownData(config, 'forwardPorts');
  if (!Array.isArray(forwardPorts) || types.isProxy(forwardPorts) ||
      Object.getPrototypeOf(forwardPorts) !== Array.prototype ||
      forwardPorts.length !== 1 || !Object.is(ownData(forwardPorts, '0'), 3000) ||
      Reflect.ownKeys(forwardPorts).length !== 2) {
    throw new LabError('PORT_EXPOSURE');
  }
  const portsAttributes = ownData(config, 'portsAttributes');
  if (!isPlainObject(portsAttributes)) throw new LabError('PORT_EXPOSURE');
  const portKeys = Reflect.ownKeys(portsAttributes);
  if (portKeys.length !== 1 || portKeys[0] !== '3000') throw new LabError('PORT_EXPOSURE');
  const port3000 = ownData(portsAttributes, '3000');
  if (!isPlainObject(port3000) || 'visibility' in port3000) throw new LabError('PORT_EXPOSURE');
  const otherPortsAttributes = ownData(config, 'otherPortsAttributes');
  if (!isPlainObject(otherPortsAttributes)) throw new LabError('PORT_EXPOSURE');
  const otherKeys = Reflect.ownKeys(otherPortsAttributes);
  if (otherKeys.length !== 1 || otherKeys[0] !== 'onAutoForward' ||
      ownData(otherPortsAttributes, 'onAutoForward') !== 'ignore' ||
      'visibility' in otherPortsAttributes) {
    throw new LabError('PORT_EXPOSURE');
  }
}

export function cleanLabEnvironment(env) {
  const safe = Object.create(null);
  if (typeof env === 'object' && env !== null && !Array.isArray(env) && !types.isProxy(env)) {
    for (const name of ALLOWED_ENV_KEYS) {
      const value = ownData(env, name);
      if (typeof value !== 'string' || value.includes('\0')) continue;
      if ((name === 'FOUNDRY_BIN' || name === 'FOUNDRY_SOLC') && value.length === 0) continue;
      safe[name] = value;
    }
  }
  return { ...safe, FOUNDRY_OFFLINE: 'true' };
}

export async function digestFiles(root, paths) {
  const resolvedRoot = await assertRealDir(root);
  if (!Array.isArray(paths) || types.isProxy(paths) || Object.getPrototypeOf(paths) !== Array.prototype) {
    throw new LabError('LAB_PATH_INVALID');
  }
  const lenDesc = Object.getOwnPropertyDescriptor(paths, 'length');
  const count = lenDesc && Object.hasOwn(lenDesc, 'value') ? lenDesc.value : -1;
  if (!Number.isSafeInteger(count) || count < 0 || Reflect.ownKeys(paths).length !== count + 1) {
    throw new LabError('LAB_PATH_INVALID');
  }
  const seen = new Set();
  const validated = [];
  for (let i = 0; i < count; i++) {
    const path = ownData(paths, String(i));
    validateRelativePath(path);
    if (seen.has(path)) throw new LabError('LAB_PATH_INVALID');
    seen.add(path);
    validated.push(path);
  }
  validated.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  const rows = [];
  for (const path of validated) {
    const bytes = await readRegularFileBytes(resolvedRoot, path);
    rows.push({ path, sha256: sha256(bytes) });
  }
  return sha256(JSON.stringify(rows));
}

async function collectFiles(root, path, state = { count: 0 }, depth = 0) {
  if (depth > 16 || ++state.count > 256) throw new LabError('LAB_PATH_INVALID');
  const parts = validateRelativePath(path);
  const resolvedRoot = depth === 0 ? await assertRealDir(root) : resolve(root);
  if (depth === 0) {
    let current = resolvedRoot;
    for (const part of parts) {
      current = resolve(current, part);
      const info = await lstat(current);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new LabError('LAB_PATH_INVALID');
    }
  } else {
    const info = await lstat(resolve(resolvedRoot, path));
    if (!info.isDirectory() || info.isSymbolicLink()) throw new LabError('LAB_PATH_INVALID');
  }
  const output = [];
  const entries = await readdir(resolve(resolvedRoot, path), { withFileTypes: true });
  if (entries.length > 256) throw new LabError('LAB_PATH_INVALID');
  for (const entry of entries) {
    if (entry.name.includes('/') || entry.name.includes('\0') || entry.name === '.' || entry.name === '..' || entry.isSymbolicLink()) {
      throw new LabError('LAB_PATH_INVALID');
    }
    const child = `${path}/${entry.name}`;
    if (entry.isDirectory()) output.push(...await collectFiles(resolvedRoot, child, state, depth + 1));
    else if (entry.isFile() && ++state.count <= 256) output.push(child);
    else throw new LabError('LAB_PATH_INVALID');
  }
  return output.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}
