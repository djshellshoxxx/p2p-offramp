#!/usr/bin/env node
/**
 * Deploy the native-only BasicEscrow to Sepolia (G25 test network) and record it. Refuses to send anything unless
 * the node reports Sepolia's chain id AND genesis hash, the public endpoint is a valid keyless https URL, the contract
 * sources are clean and the toolchain is the pinned one. The deployer key is read by the Forge script from
 * SEPOLIA_DEPLOYER_PRIVATE_KEY; the RPC URL comes from SEPOLIA_RPC_URL through foundry.toml `rpc_endpoints`. Neither
 * appears in a process argument list or in this script's output.
 *
 *   node --import ./scripts/test-support/register-tsx.mjs scripts/sepolia/deploy.mjs --public-endpoint https://<public rpc>/ [--deployment-id escrow-sepolia-v1]
 *
 * A new deployment is recorded under a new id: an id the registry draft or the signed deployment ledger already lists is
 * refused (DEPLOYMENT_ID_REBOUND) before anything is sent, because a new CREATE always has a new address and earlier
 * escrows keep their binding (D3). The pending-deployment marker and every failure hint name the deployment id.
 *
 * Once a CREATE has been broadcast, every failure prints its transaction hash and contract address, and a pending
 * marker (docs/deployments/sepolia/pending-deploy.json) blocks another deployment until that one is recorded with
 * record-deployment.mjs --tx. The genesis override (`expectGenesis`) is a programmatic parameter for the local proofs
 * only; the CLI has no such option.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { chainIdentity, checkCleanSource, CLI_DEFAULT_DEPLOYMENT_ID, EVM_DIR, forgeEnv, forgeKey, hexToBytes, isDeploymentId, isMain, keccakHex, KitError, leaksPrivateRpc, parseSingleOptions, ROOT, rpcClient, SEPOLIA, verifiedForgePath } from './lib.mjs';
import { signedDeploymentIdentities } from './owner-release.mjs';
import { checkPublicEndpoint, DEFAULT_REGISTRY_PATH, PENDING_FILE, recordDeployment, recordedDeploymentIds } from './record-deployment.mjs';
import { clearForgeCache, recordedTransactions } from './send.mjs';

const run = promisify(execFile);
const RESERVED_ERROR_KEYS = new Set(['name', 'code', 'message', 'stack', '__proto__', 'constructor', 'prototype']);
const HASH_LOWER = /^0x[0-9a-f]{64}$/;
const ADDRESS_LOWER = /^0x[0-9a-f]{40}$/;
const ADDRESS_ANY = /^0x[0-9a-fA-F]{40}$/;
const KEY_HEX = /^(?:0x)?[0-9a-fA-F]{64}$/;
const HEX_QUANTITY = /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/;
const DECIMAL_UINT = /^(?:0|[1-9][0-9]{0,77})$/;
const NOFOLLOW_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const isPlainRecord = value => typeof value === 'object' && value !== null && !Array.isArray(value);

export class DeployError extends Error {
  constructor(code, details = {}) {
    super(code);
    this.name = 'DeployError';
    this.code = code;
    if (isPlainRecord(details)) {
      for (const key of Object.keys(details)) {
        if (!RESERVED_ERROR_KEYS.has(key)) {
          Object.defineProperty(this, key, { value: details[key], enumerable: true, writable: true, configurable: true });
        }
      }
    }
  }
}
const fail = (code, details) => { throw new DeployError(code, details); };

async function fsyncDir(directory) {
  let dirHandle;
  try { dirHandle = await open(directory, 'r'); await dirHandle.sync(); }
  catch (error) { if (!['EISDIR', 'EPERM', 'EINVAL', 'EBADF'].includes(error?.code)) throw error; }
  finally { await dirHandle?.close(); }
}

function parseHexQuantity(raw, maxBits = 256) {
  if (typeof raw !== 'string' || !HEX_QUANTITY.test(raw)) fail('RPC_MALFORMED');
  const parsed = BigInt(raw);
  if (parsed < 0n || parsed >= (1n << BigInt(maxBits))) fail('RPC_MALFORMED');
  return parsed;
}

function parseTransactionNonce(raw) {
  if (typeof raw === 'string' && (HEX_QUANTITY.test(raw) || DECIMAL_UINT.test(raw))) return BigInt(raw);
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return BigInt(raw);
  return null;
}

/** Deployer address derived in memory; the key bytes are wiped after use (best effort). */
function deployerAddress(keyHex) {
  if (typeof keyHex !== 'string' || !KEY_HEX.test(keyHex)) fail('DEPLOYER_KEY_MISSING');
  const key = hexToBytes(keyHex.toLowerCase());
  try {
    return '0x' + keccakHex(secp256k1.getPublicKey(key, false).subarray(1)).slice(24);
  } catch {
    fail('DEPLOYER_KEY_INVALID');
  } finally {
    key.fill(0);
  }
}

async function readPendingGuard(pendingPath) {
  let handle;
  try { handle = await open(pendingPath, NOFOLLOW_FLAGS); }
  catch (error) {
    if (error?.code === 'ENOENT') return null;
    fail('UNRECORDED_DEPLOYMENT_PENDING');
  }
  let raw;
  try {
    const info = await handle.stat();
    if (!info.isFile()) fail('UNRECORDED_DEPLOYMENT_PENDING');
    raw = await handle.readFile('utf8');
  } catch (error) {
    if (error instanceof DeployError) throw error;
    fail('UNRECORDED_DEPLOYMENT_PENDING');
  } finally {
    await handle.close().catch(() => undefined);
  }
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch { fail('UNRECORDED_DEPLOYMENT_PENDING'); }
  if (!isPlainRecord(parsed)) fail('UNRECORDED_DEPLOYMENT_PENDING');
  return parsed;
}

export async function writePendingAtomic(pendingPath, payload) {
  if (typeof pendingPath !== 'string' || pendingPath.length === 0) fail('UNRECORDED_DEPLOYMENT_PENDING');
  let info = null;
  try { info = await lstat(pendingPath); }
  catch (error) { if (error?.code !== 'ENOENT') fail('UNRECORDED_DEPLOYMENT_PENDING'); }
  if (info !== null && (info.isSymbolicLink() || !info.isFile())) fail('UNRECORDED_DEPLOYMENT_PENDING');
  const directory = dirname(pendingPath);
  await mkdir(directory, { recursive: true });
  const temporary = `${pendingPath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  const text = JSON.stringify(payload, null, 2) + '\n';
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
    await rename(temporary, pendingPath);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  await fsyncDir(directory);
}

/** Internal prepared-broadcast phase, called only after deploy's chain/source/toolchain guards.
 * The injectable runner is for offline fault tests; the CLI never accepts one.
 * Persisting an attempt BEFORE Forge consumes nonce makes an absent/unreadable record an unknown outcome,
 * never permission to create another contract. Only native transaction reconciliation clears the guard.
 */
export async function broadcastPreparedDeployment({ env, rpc, from, outDir, broadcastDir, deploymentId, runForge = run }) {
  if (deploymentId !== undefined && !isDeploymentId(deploymentId)) fail('DEPLOYMENT_ID_INVALID');
  const forgeBin = runForge === run ? await verifiedForgePath(env) : 'forge';
  if (typeof from !== 'string' || !ADDRESS_LOWER.test(from)) fail('DEPLOYER_INVALID');
  const nonce = parseHexQuantity(await rpc('eth_getTransactionCount', [from, 'pending']), 64).toString();
  if (runForge === run && await verifiedForgePath(env) !== forgeBin) throw new KitError('TOOLCHAIN_MISMATCH');
  const named = deploymentId === undefined ? {} : { deploymentId };
  const attempt = {
    format: 'p2p-offramp/deployment-attempt/v1',
    state: 'broadcast-unknown',
    chainId: SEPOLIA.chainId.toString(),
    from,
    nonce,
    tx: null,
    address: null,
    ...named,
    at: new Date().toISOString(),
  };
  await mkdir(outDir, { recursive: true });
  let guard;
  try {
    guard = await open(resolve(outDir, PENDING_FILE), 'wx', 0o600);
    await guard.writeFile(JSON.stringify(attempt, null, 2) + '\n');
    await guard.sync();
  } catch (error) {
    if (error?.code === 'EEXIST') fail('UNRECORDED_DEPLOYMENT_PENDING', { from, nonce, ...named });
    throw error;
  } finally { await guard?.close(); }
  await fsyncDir(outDir);
  const dir = broadcastDir ?? await mkdtemp(resolve(tmpdir(), 'p2p-sepolia-deploy-'));
  const childEnv = forgeEnv(env, {
    SEPOLIA_DEPLOYER_PRIVATE_KEY: forgeKey(env?.SEPOLIA_DEPLOYER_PRIVATE_KEY),
    FOUNDRY_OFFLINE: 'true',
    FOUNDRY_BROADCAST: dir,
  });
  try {
    try {
      await runForge(forgeBin, ['script', 'script/DeployBasicEscrow.s.sol:DeployBasicEscrow', '--rpc-url', 'sepolia', '--broadcast', '--slow'],
        { cwd: EVM_DIR, env: childEnv, maxBuffer: 16 * 1024 * 1024 });
    } catch { /* A CREATE may already have left the account. The durable attempt guard stays. */ }
    finally {
      childEnv.SEPOLIA_DEPLOYER_PRIVATE_KEY = '';
      await clearForgeCache('DeployBasicEscrow.s.sol');
    }
    let sent;
    try { sent = (await recordedTransactions(dir, 'DeployBasicEscrow.s.sol')).filter(tx => isPlainRecord(tx) && tx.transactionType === 'CREATE' && tx.contractName === 'BasicEscrow'); }
    catch { fail('BROADCAST_UNCERTAIN', { from, nonce, ...named }); }
    if (sent.length !== 1 || typeof sent[0].hash !== 'string' || !HASH_LOWER.test(sent[0].hash)) fail('BROADCAST_UNCERTAIN', { from, nonce, ...named });
    const txFrom = typeof sent[0].transaction?.from === 'string' && ADDRESS_ANY.test(sent[0].transaction.from)
      ? sent[0].transaction.from.toLowerCase()
      : '';
    const txNonce = parseTransactionNonce(sent[0].transaction?.nonce);
    if (txFrom !== from || txNonce === null || txNonce !== BigInt(nonce)) fail('BROADCAST_UNCERTAIN', { from, nonce, ...named });
    return sent[0];
  } finally {
    childEnv.SEPOLIA_DEPLOYER_PRIVATE_KEY = '';
    if (!broadcastDir) await rm(dir, { recursive: true, force: true });
  }
}

/** Removes the pending deployment guard after DEPLOY_REVERTED only if it is still a regular file matching the exact attempt. */
export async function clearPendingOnRevert(pendingPath, { tx, address, deploymentId }) {
  try {
    const current = await readPendingGuard(pendingPath);
    if (current && current.tx === tx && current.address === address && current.deploymentId === deploymentId) {
      await rm(pendingPath, { force: true });
    }
  } catch { /* Leave an altered, symlinked, or unreadable guard intact. */ }
}

/** Formats CLI failure output, prioritizing a concrete tx hash over an unknown-outcome from/nonce hint. */
export function formatDeployCliError(error) {
  const id = typeof error?.deploymentId === 'string' ? error.deploymentId : '<id>';
  const hint = error?.tx
    ? { tx: error.tx, address: error.address, next: `record it: scripts/sepolia/record-deployment.mjs --tx <tx> --public-endpoint <url> --deployment-id ${id} --deployer <address>` }
    : error?.from
      ? { from: error.from, nonce: error.nonce, next: `Deployment outcome is unknown. Find the native transaction for this account and nonce with a trusted RPC, then record-deployment.mjs --tx <hash> --deployment-id ${id}; do not delete the attempt guard or redeploy blindly.` }
      : {};
  return {
    ok: false,
    code: error?.code ?? 'FAILED',
    ...(typeof error?.deploymentId === 'string' ? { deploymentId: error.deploymentId } : {}),
    ...hint,
  };
}

export async function deploy({ env = process.env, publicEndpoint, deploymentId, expectGenesis = SEPOLIA.genesisHash, minBalanceWei = 10n ** 15n,
  outDir = resolve(ROOT, 'docs/deployments/sepolia'), registryPath, broadcastDir, root = ROOT }) {
  checkPublicEndpoint(publicEndpoint);
  if (leaksPrivateRpc(publicEndpoint, [env?.SEPOLIA_RPC_URL, env?.SEPOLIA_CROSSCHECK_RPC_URL])) fail('PUBLIC_ENDPOINT_IS_PRIVATE_RPC');
  if (!isDeploymentId(deploymentId)) fail('DEPLOYMENT_ID_INVALID');
  if (typeof expectGenesis !== 'string' || !HASH_LOWER.test(expectGenesis)) fail('WRONG_GENESIS');
  if (typeof minBalanceWei !== 'bigint' || minBalanceWei < 0n) fail('MIN_BALANCE_INVALID');
  const pendingPath = resolve(outDir, PENDING_FILE);
  const pending = await readPendingGuard(pendingPath);
  if (pending) fail('UNRECORDED_DEPLOYMENT_PENDING', { tx: pending.tx, address: pending.address, from: pending.from, nonce: pending.nonce, deploymentId: pending.deploymentId });
  // A fresh CREATE can never keep an already listed or signed id's address: refuse before any RPC or broadcast.
  if ((await recordedDeploymentIds(registryPath ?? DEFAULT_REGISTRY_PATH)).has(deploymentId) ||
      (await signedDeploymentIdentities(root)).some(entry => entry.id === deploymentId)) fail('DEPLOYMENT_ID_REBOUND');
  const rpc = rpcClient(env?.SEPOLIA_RPC_URL);
  const identity = await chainIdentity(rpc);
  if (identity.chainId !== SEPOLIA.chainId) fail('WRONG_CHAIN');
  if (identity.genesisHash !== expectGenesis) fail('WRONG_GENESIS');
  const from = deployerAddress(env?.SEPOLIA_DEPLOYER_PRIVATE_KEY);
  const balance = parseHexQuantity(await rpc('eth_getBalance', [from, 'latest']), 256);
  if (balance < minBalanceWei) fail('DEPLOYER_UNFUNDED');
  await checkCleanSource(root);
  const forgePath = await verifiedForgePath(env);
  try { await run(forgePath, ['build'], { cwd: EVM_DIR, env: forgeEnv(env, { FOUNDRY_OFFLINE: 'true' }), maxBuffer: 16 * 1024 * 1024 }); } catch { fail('BUILD_FAILED'); }
  const created = await broadcastPreparedDeployment({ env, rpc, from, outDir, broadcastDir, deploymentId });
  const tx = created.hash;
  const address = typeof created.contractAddress === 'string' && ADDRESS_ANY.test(created.contractAddress)
    ? created.contractAddress.toLowerCase()
    : null;
  // From here a contract may exist on chain: every failure names it, and the marker blocks a second deployment.
  try {
    await writePendingAtomic(pendingPath, { tx, address, deploymentId, at: new Date().toISOString() });
    if (typeof created.transaction?.from !== 'string' || !ADDRESS_ANY.test(created.transaction.from) || created.transaction.from.toLowerCase() !== from) {
      fail('UNEXPECTED_SENDER');
    }
    for (let attempt = 0; ; attempt++) {
      if (await rpc('eth_getTransactionReceipt', [tx])) break;
      if (attempt === 59) fail('RECEIPT_TIMEOUT');
      await new Promise(done => setTimeout(done, 5000));
    }
    return await recordDeployment({
      rpcUrl: env?.SEPOLIA_RPC_URL,
      crosscheckUrl: env?.SEPOLIA_CROSSCHECK_RPC_URL,
      txHash: tx,
      publicEndpoint,
      deploymentId,
      expectedDeployer: from,
      expectGenesis,
      outDir,
      ...(registryPath ? { registryPath } : {}),
      root,
      env,
    });
  } catch (error) {
    if (error?.code === 'DEPLOY_REVERTED') {
      await clearPendingOnRevert(pendingPath, { tx, address, deploymentId });
    }
    try { Object.assign(error, { tx, address, deploymentId }); } catch { /* the code still reaches the caller */ }
    throw error;
  }
}

if (isMain(import.meta.url)) {
  const { values, repeated } = parseSingleOptions({ options: { 'public-endpoint': { type: 'string' }, 'deployment-id': { type: 'string', default: CLI_DEFAULT_DEPLOYMENT_ID } } });
  try {
    if (repeated) throw new KitError('OPTION_REPEATED');
    const result = await deploy({ publicEndpoint: values['public-endpoint'], deploymentId: values['deployment-id'] });
    console.log(JSON.stringify({ ok: true, address: result.record.contractAddress, tx: result.record.initializationTx, record: result.recordPath, registry: result.registryPath }));
  } catch (error) {
    // The transaction hash and contract address are public chain data; printing them prevents an accidental second deployment.
    console.error(JSON.stringify(formatDeployCliError(error)));
    process.exitCode = 1;
  }
}
