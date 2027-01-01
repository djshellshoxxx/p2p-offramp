#!/usr/bin/env node
/**
 * Verify the signed Sepolia testnet release (G15) and the registry it covers (G11) against the trusted testnet public
 * key with the same verifier the testnet build uses (apps/web/scripts/testnet-trust.mjs): signature, independently pinned keyId (an unset owner pin refuses verification),
 * registry asset, the Sepolia-only network rule and rollback against the last accepted release. Needs no network and
 * no private key. With --accept it records the verified release as accepted (registry/testnet/sepolia.accepted.json,
 * commit it), so an older or substituted signed registry is refused from then on.
 *
 *   node --import ./scripts/test-support/register-tsx.mjs scripts/sepolia/verify-release.mjs [--deployment-id escrow-sepolia-v1] [--accept]
 *
 * The signed release must cover both assets, the registry and the canonical escrow ABI (D3 Option A, PROPOSED). The
 * output lists every signed deployment; `--deployment-id` (CLI default escrow-sepolia-v1) must be one of them.
 */
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { TESTNET_ACCEPTED_FILE, TESTNET_TRUST_FILES, verifyTestnetTrust } from '../../apps/web/scripts/testnet-trust.mjs';
import { CLI_DEFAULT_DEPLOYMENT_ID, isDeploymentId, isMain, parseSingleOptions, ROOT } from './lib.mjs';

const reflectApply = Reflect.apply;
const objectAssign = Object.assign;
const objectCreate = Object.create;
const objectFreeze = Object.freeze;
const objectHasOwn = Object.hasOwn;
const isArray = Array.isArray;
const arrayMap = Array.prototype.map;
const isSafeInteger = Number.isSafeInteger;
const regexExec = RegExp.prototype.exec;
const jsonStringify = JSON.stringify;
const HEX64 = /^[0-9a-f]{64}$/;

const isPlainRecord = value => typeof value === 'object' && value !== null && !isArray(value);

export const TRUSTED_KEY_PATH = TESTNET_TRUST_FILES.key;
const CODES = objectFreeze(objectAssign(objectCreate(null), {
  MISSING: 'RELEASE_MISSING',
  JSON: 'RELEASE_UNREADABLE',
  KEY_ID: 'KEY_UNTRUSTED',
  NETWORK: 'NETWORK_NOT_SEPOLIA',
}));

async function fsyncDir(directory) {
  let dirHandle;
  try { dirHandle = await open(directory, 'r'); await dirHandle.sync(); }
  catch (error) { if (!['EISDIR', 'EPERM', 'EINVAL', 'EBADF'].includes(error?.code)) throw error; }
  finally { await dirHandle?.close(); }
}

async function writeAtomicNoSymlink(targetPath, text) {
  let info = null;
  try { info = await lstat(targetPath); }
  catch (error) { if (error?.code !== 'ENOENT') throw new Error('ACCEPTED_PATH_INVALID'); }
  if (info !== null && (info.isSymbolicLink() || !info.isFile())) throw new Error('ACCEPTED_PATH_INVALID');
  const directory = dirname(targetPath);
  await mkdir(directory, { recursive: true });
  const temporary = `${targetPath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    const handle = await open(temporary, 'wx', 0o644);
    try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
    await rename(temporary, targetPath);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  await fsyncDir(directory);
}

/**
 * Verifies the signed release and returns the guarded registry (a RegistryLookup bound to the verified manifest).
 * `expectGenesis` is for the local proofs on a node started with Sepolia's chain id; it defaults to real Sepolia.
 */
export async function loadVerifiedRegistry(options = {}) {
  if (!isPlainRecord(options)) return { ok: false, error: { code: 'INVALID_OPTIONS' } };
  const { root = ROOT, nowSeconds, highestSequence = 0, expectGenesis, pinnedKeyId } = options;
  if (typeof root !== 'string' || root.length === 0) return { ok: false, error: { code: 'INVALID_OPTIONS' } };
  const checked = await verifyTestnetTrust(root, {
    ...(nowSeconds !== undefined ? { nowSeconds } : {}),
    highestSequence,
    genesisHash: expectGenesis,
    ...(pinnedKeyId !== undefined ? { pinnedKeyId } : {}),
  });
  if (!checked.ok) {
    const rawCode = checked.error?.code;
    const mapped = typeof rawCode === 'string'
      ? (objectHasOwn(CODES, rawCode) ? CODES[rawCode] : rawCode)
      : 'RELEASE_UNREADABLE';
    return { ok: false, error: { code: mapped } };
  }
  const { registry, verified } = checked.value;
  return {
    ok: true,
    value: {
      registry,
      keyId: verified.keyId,
      sequence: verified.manifest.sequence,
      manifestSha256: verified.manifestSha256,
      releaseEnabled: verified.releaseEnabled,
    },
  };
}

/**
 * Verifies the signed release and lists its deployments. With `deploymentId`, that deployment must be signed
 * (DEPLOYMENT_UNKNOWN otherwise) and its escrow address and runtime keccak are returned as `escrow` and `runtimeKeccak`.
 */
export async function verifySepoliaRelease(rawOptions = {}) {
  if (!isPlainRecord(rawOptions)) return { ok: false, error: { code: 'INVALID_OPTIONS' } };
  const { deploymentId, ...options } = rawOptions;
  const loaded = await loadVerifiedRegistry(options);
  if (!loaded.ok) return loaded;
  const network = loaded.value.registry.network('sepolia');
  if (!network) return { ok: false, error: { code: 'NETWORK_NOT_SEPOLIA' } };
  const deployments = reflectApply(arrayMap, network.deployments, [
    item => ({ id: item.id, address: item.address, runtimeKeccak: item.runtime.keccak256 ?? null }),
  ]);
  const value = {
    keyId: loaded.value.keyId,
    sequence: loaded.value.sequence,
    manifestSha256: loaded.value.manifestSha256,
    deployments,
    releaseEnabled: loaded.value.releaseEnabled,
  };
  if (deploymentId === undefined) return { ok: true, value };
  if (!isDeploymentId(deploymentId)) return { ok: false, error: { code: 'DEPLOYMENT_ID_INVALID' } };
  const deployment = loaded.value.registry.deployment('sepolia', deploymentId);
  if (!deployment) return { ok: false, error: { code: 'DEPLOYMENT_UNKNOWN' } };
  return { ok: true, value: { ...value, deploymentId, escrow: deployment.address, runtimeKeccak: deployment.runtime.keccak256 } };
}

/** Records a verified release as accepted; verification already refused any rollback against the previous record. */
export async function acceptSepoliaRelease(verified, options = {}) {
  if (!isPlainRecord(verified) || !objectHasOwn(verified, 'ok') || verified.ok !== true ||
      !objectHasOwn(verified, 'value') || !isPlainRecord(verified.value) ||
      !objectHasOwn(verified.value, 'sequence') || !objectHasOwn(verified.value, 'manifestSha256')) {
    throw new Error('NOT_VERIFIED');
  }
  const { sequence, manifestSha256 } = verified.value;
  if (!isSafeInteger(sequence) || sequence < 1 || typeof manifestSha256 !== 'string' || reflectApply(regexExec, HEX64, [manifestSha256]) === null) {
    throw new Error('NOT_VERIFIED');
  }
  if (!isPlainRecord(options)) throw new Error('ACCEPTED_PATH_INVALID');
  const { root = ROOT } = options;
  if (typeof root !== 'string' || root.length === 0) throw new Error('ACCEPTED_PATH_INVALID');
  await writeAtomicNoSymlink(
    resolve(root, TESTNET_ACCEPTED_FILE),
    jsonStringify({ sequence, manifestSha256 }, null, 2) + '\n',
  );
}

if (isMain(import.meta.url)) {
  const { values, repeated } = parseSingleOptions({ options: { accept: { type: 'boolean' }, 'deployment-id': { type: 'string', default: CLI_DEFAULT_DEPLOYMENT_ID } } });
  const result = repeated ? { ok: false, error: { code: 'OPTION_REPEATED' } } : await verifySepoliaRelease({ deploymentId: values['deployment-id'] });
  if (result.ok && values.accept) await acceptSepoliaRelease(result);
  console.log(jsonStringify({ ...result, ...(result.ok && values.accept ? { accepted: TESTNET_ACCEPTED_FILE } : {}) }));
  if (!result.ok) process.exitCode = 1;
}
