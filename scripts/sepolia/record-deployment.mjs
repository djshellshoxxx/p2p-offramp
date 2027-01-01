#!/usr/bin/env node
/**
 * Verify a BasicEscrow deployment from chain state and write its G25 DeploymentRecord plus the G11 testnet registry
 * draft. Everything recorded is read from the node (chain id, genesis, receipt, runtime code, allowlist), never taken
 * from configuration alone, and is compared with a fresh build of the committed sources by the pinned toolchain: the
 * contract sources must be clean (DIRTY_SOURCE otherwise) and forge/solc must be the pinned ones (TOOLCHAIN_MISMATCH),
 * so the recorded sourceCommit is exactly what was compared.
 *
 * Usage (RPC URL from the environment, never argv):
 *   SEPOLIA_RPC_URL=... node --import ./scripts/test-support/register-tsx.mjs scripts/sepolia/record-deployment.mjs \
 *     --tx 0x<deploy tx hash> --public-endpoint https://<public rpc>/ [--deployment-id escrow-sepolia-v1] [--deployer 0x<address>] [--out-dir dir]
 * The registry keeps every deployment it already lists (D3, PROPOSED): the recorded one is added under its id, or, when
 * re-recorded after finality, replaces its own entry with the same identity. An id already bound to another address,
 * runtime or artifact is DEPLOYMENT_ID_REBOUND, and an address already listed under another id is DEPLOYMENT_ADDRESS_REUSED;
 * nothing is written then. A new deployment needs a new id (`--deployment-id`, default escrow-sepolia-v1 on the CLI only).
 * The same refusals apply against the signed deployment ledger, and a pending-deployment marker for this transaction that
 * names another id is DEPLOYMENT_ID_MISMATCH.
 * Optional SEPOLIA_CROSSCHECK_RPC_URL repeats the identity and code checks against an independent endpoint. The public
 * endpoint must be a keyless https URL carrying no credential of either RPC URL. Run it again once the deployment block
 * is finalized: the refreshed record says finalizedAtRecording: true, which owner signing requires (G25 §4.2).
 * `expectGenesis` is programmatic, for the local proofs only.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';
import { parseRegistryBytes } from '../../packages/schemas/index.ts';
import { chainIdentity, checkCleanSource, CLI_DEFAULT_DEPLOYMENT_ID, escrowArtifact, EVM_DIR, forgeEnv, hexToBytes, inspectToolchain, isDeploymentId, isMain, keccakHex, KitError, leaksPrivateRpc, parseSingleOptions, ROOT, rpcClient, SEPOLIA } from './lib.mjs';
import { signedDeploymentIdentities } from './owner-release.mjs';

const run = promisify(execFile);
const ALLOWLIST_SELECTOR = '0x' + keccakHex(new TextEncoder().encode('allowlistedTokens()')).slice(0, 8);
const RESERVED_ERROR_KEYS = new Set(['name', 'code', 'message', 'stack', '__proto__', 'constructor', 'prototype']);
const DECIMAL_UINT = /^(?:0|[1-9][0-9]{0,77})$/;
const EVEN_HEX = /^0x(?:[0-9a-fA-F]{2})*$/;
const NOFOLLOW_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const isPlainRecord = value => typeof value === 'object' && value !== null && !Array.isArray(value);
/** Written by deploy once a CREATE was broadcast and removed once it is recorded; deploy refuses to run while it exists. */
export const PENDING_FILE = 'pending-deploy.json';
export const DEFAULT_REGISTRY_PATH = resolve(ROOT, 'registry/testnet/sepolia.registry.json');

export class RecordError extends Error {
  constructor(code, details = {}) {
    super(code);
    this.name = 'RecordError';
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
const fail = (code, details) => { throw new RecordError(code, details); };

async function fsyncDir(directory) {
  let dirHandle;
  try { dirHandle = await open(directory, 'r'); await dirHandle.sync(); }
  catch (error) { if (!['EISDIR', 'EPERM', 'EINVAL', 'EBADF'].includes(error?.code)) throw error; }
  finally { await dirHandle?.close(); }
}

export async function assertOutputPathsWritable(paths) {
  if (!Array.isArray(paths)) fail('OUTPUT_PATH_INVALID');
  for (const targetPath of paths) {
    if (typeof targetPath !== 'string' || targetPath.length === 0) fail('OUTPUT_PATH_INVALID');
    let info = null;
    try { info = await lstat(targetPath); }
    catch (error) { if (error?.code !== 'ENOENT') fail('OUTPUT_PATH_INVALID'); }
    if (info !== null && (info.isSymbolicLink() || !info.isFile())) fail('OUTPUT_PATH_INVALID');
  }
}

export async function writeAtomicNoSymlink(targetPath, data) {
  if (typeof targetPath !== 'string' || targetPath.length === 0) fail('OUTPUT_PATH_INVALID');
  await assertOutputPathsWritable([targetPath]);
  const directory = dirname(targetPath);
  await mkdir(directory, { recursive: true });
  const temporary = `${targetPath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    const handle = await open(temporary, 'wx', 0o644);
    try { await handle.writeFile(data); await handle.sync(); } finally { await handle.close(); }
    await rename(temporary, targetPath);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  await fsyncDir(directory);
}

async function readPendingFile(pendingPath) {
  let handle;
  try { handle = await open(pendingPath, NOFOLLOW_FLAGS); }
  catch (error) {
    if (error?.code === 'ENOENT') return { raw: null, value: null };
    fail('PENDING_RECORD_INVALID');
  }
  let raw;
  try {
    const info = await handle.stat();
    if (!info.isFile()) fail('PENDING_RECORD_INVALID');
    raw = await handle.readFile('utf8');
  } catch (error) {
    if (error instanceof RecordError) throw error;
    fail('PENDING_RECORD_INVALID');
  } finally {
    await handle.close().catch(() => undefined);
  }
  let value;
  try { value = JSON.parse(raw); }
  catch { fail('PENDING_RECORD_INVALID'); }
  if (!isPlainRecord(value)) fail('PENDING_RECORD_INVALID');
  return { raw, value };
}

/** The G11 registry's endpoint rules (https, no userinfo, query or fragment), applied before anything is sent. */
export function checkPublicEndpoint(publicEndpoint) {
  if (typeof publicEndpoint !== 'string') fail('PUBLIC_ENDPOINT_INVALID');
  const probe = {
    version: 1, releaseId: 'endpoint-check',
    networks: [{
      id: 'sepolia', chain: 'evm', chainIdentity: SEPOLIA.chainId.toString(), genesisHash: SEPOLIA.genesisHash,
      endpoints: [{ id: 'sepolia-public', url: publicEndpoint }], finality: { kind: 'evm-finalized-tag' },
      assets: [{ id: 'native', kind: 'native', address: null, decimals: 18, transferPolicy: 'exact-transfer' }],
      deployments: [{
        id: 'endpoint-probe', address: `0x${'11'.repeat(20)}`, protocolVersion: 1, artifactSha256: '0'.repeat(64),
        runtime: { kind: 'evm-code', keccak256: '0'.repeat(64), upgradeable: false }, supportedAssetIds: ['native'],
      }],
      environment: 'testnet',
    }],
  };
  try { parseRegistryBytes(new TextEncoder().encode(JSON.stringify(probe))); } catch { fail('PUBLIC_ENDPOINT_INVALID'); }
}

const HASH = /^0x[0-9a-f]{64}$/, ADDRESS = /^0x[0-9a-f]{40}$/;
const quantity = value => typeof value === 'string' && /^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/.test(value) ? BigInt(value) : fail('DEPLOYMENT_PROOF_INVALID');
function header(raw) {
  if (!isPlainRecord(raw) || typeof raw.hash !== 'string' || !HASH.test(raw.hash)) fail('DEPLOYMENT_PROOF_INVALID');
  return { number: quantity(raw.number), hash: raw.hash };
}
function createAddress(sender, nonce) {
  // RLP([20-byte sender, nonce]); nonce is bounded by the native EVM account width.
  if (nonce >= 1n << 64n) fail('DEPLOYMENT_PROOF_INVALID');
  let encoded = nonce === 0n ? '80' : nonce.toString(16).padStart(Math.ceil(nonce.toString(16).length / 2) * 2, '0');
  if (nonce >= 128n) encoded = (128 + encoded.length / 2).toString(16) + encoded;
  const payload = '94' + sender.slice(2) + encoded;
  return '0x' + keccakHex(hexToBytes('0x' + (192 + payload.length / 2).toString(16) + payload)).slice(-40);
}
/** Native inclusion proof. Early canonical records are permitted; finality is never inferred without inclusion. */
export async function inspectDeployment(rpc, txHash, expectedGenesis, expectedCreation) {
  if (typeof txHash !== 'string' || !HASH.test(txHash)) fail('TX_HASH_INVALID');
  if (typeof expectedGenesis !== 'string' || !HASH.test(expectedGenesis)) fail('WRONG_GENESIS');
  const identity = await chainIdentity(rpc);
  if (identity.chainId !== SEPOLIA.chainId) fail('WRONG_CHAIN');
  if (identity.genesisHash !== expectedGenesis) fail('WRONG_GENESIS');
  const receipt = await rpc('eth_getTransactionReceipt', [txHash]);
  if (!receipt) fail('RECEIPT_MISSING');
  if (!isPlainRecord(receipt) || (receipt.status !== '0x1' && receipt.status !== '0x0')) fail('DEPLOYMENT_PROOF_INVALID');
  const reverted = receipt.status === '0x0';
  const address = reverted ? null : typeof receipt.contractAddress === 'string' ? receipt.contractAddress.toLowerCase() : fail('NOT_A_DEPLOYMENT');
  if (!reverted && (!ADDRESS.test(address) || address === '0x' + '0'.repeat(40))) fail('NOT_A_DEPLOYMENT');
  const from = typeof receipt.from === 'string' ? receipt.from.toLowerCase() : '';
  if (receipt.transactionHash !== txHash || !ADDRESS.test(from) || typeof receipt.blockHash !== 'string' || !HASH.test(receipt.blockHash) || receipt.to !== null) fail('DEPLOYMENT_PROOF_INVALID');
  const height = quantity(receipt.blockNumber), tag = '0x' + height.toString(16);
  const transaction = await rpc('eth_getTransactionByHash', [txHash]);
  if (!isPlainRecord(transaction) || transaction.hash !== txHash || typeof transaction.from !== 'string' || transaction.from.toLowerCase() !== from || transaction.to !== null ||
      transaction.blockHash !== receipt.blockHash || quantity(transaction.blockNumber) !== height || !reverted && createAddress(from, quantity(transaction.nonce)) !== address) fail('DEPLOYMENT_PROOF_INVALID');
  if (expectedCreation !== undefined && (typeof transaction.input !== 'string' || transaction.input.toLowerCase() !== expectedCreation)) fail('DEPLOYMENT_CREATION_MISMATCH');
  const anchor = header(await rpc('eth_getBlockByNumber', [tag, false]));
  if (anchor.number !== height || anchor.hash !== receipt.blockHash) fail('DEPLOYMENT_PROOF_INVALID');
  const createdAddress = createAddress(from, quantity(transaction.nonce));
  // Clients differ: Anvil may return null, while geth derives the CREATE address even on failure.
  // Accept either only after authenticating the transaction and canonical inclusion above.
  if (reverted && receipt.contractAddress !== null && (typeof receipt.contractAddress !== 'string' || receipt.contractAddress.toLowerCase() !== createdAddress)) fail('DEPLOYMENT_PROOF_INVALID');
  const rawCode = await rpc('eth_getCode', [createdAddress, tag]);
  if (typeof rawCode !== 'string' || !EVEN_HEX.test(rawCode)) fail('DEPLOYMENT_PROOF_INVALID');
  const code = hexToBytes(rawCode);
  if (reverted ? code.length !== 0 : code.length === 0) fail(reverted ? 'DEPLOYMENT_PROOF_INVALID' : 'NO_CODE');
  let allowlist = null;
  if (!reverted) {
    const rawAllowlist = await rpc('eth_call', [{ to: address, data: ALLOWLIST_SELECTOR }, tag]);
    if (typeof rawAllowlist !== 'string' || !EVEN_HEX.test(rawAllowlist)) fail('DEPLOYMENT_PROOF_INVALID');
    allowlist = rawAllowlist.toLowerCase();
  }
  const finalizedRaw = await rpc('eth_getBlockByNumber', ['finalized', false]).catch(() => null);
  const finalized = finalizedRaw === null ? null : header(finalizedRaw);
  const check = header(await rpc('eth_getBlockByNumber', [tag, false]));
  if (check.number !== anchor.number || check.hash !== anchor.hash) fail('DEPLOYMENT_PROOF_INVALID');
  if (finalized) {
    const finalCheck = header(await rpc('eth_getBlockByNumber', ['0x' + finalized.number.toString(16), false]));
    if (finalCheck.number !== finalized.number || finalCheck.hash !== finalized.hash) fail('DEPLOYMENT_PROOF_INVALID');
  }
  const identityAfter = await chainIdentity(rpc);
  if (identityAfter.chainId !== identity.chainId || identityAfter.genesisHash !== identity.genesisHash) fail('DEPLOYMENT_PROOF_INVALID');
  // Only a successful exact inclusion proof can authorize the deployer's reverted-attempt cleanup.
  if (reverted) fail('DEPLOY_REVERTED');
  return { identity, receipt, transaction, address, runtimeKeccak: keccakHex(code), allowlist, finalizedBlock: finalized?.number ?? null };
}

/** Both known and hashless attempts need canonical native proof. Known attempts may be recorded before
 * finality; unknown attempts additionally require finalized inclusion and exact account/nonce binding.
 * Failure preserves the guard; no imported record or pending hash alone authorizes clearing it.
 */
export async function clearRecordedAttempt({ pendingPath, txHash, record, rpc, crosscheckRpc }) {
  let initial;
  try { initial = await readPendingFile(pendingPath); } catch { return false; }
  const pending = initial.value;
  if (pending === null) return false;
  const known = pending.tx === txHash;
  const unknown = pending.format === 'p2p-offramp/deployment-attempt/v1' && pending.state === 'broadcast-unknown' && pending.tx === null;
  if (!known && !unknown) return false;
  if (pending.nonce !== undefined && (typeof pending.nonce !== 'string' || !DECIMAL_UINT.test(pending.nonce))) return false;
  try {
    if (!isPlainRecord(record) || record.initializationTx !== txHash || record.chainId !== SEPOLIA.chainId.toString()) return false;
    const proof = await inspectDeployment(rpc, txHash, record.genesisIdentity);
    if (proof.address !== record.contractAddress || proof.receipt.from.toLowerCase() !== record.deployer ||
        proof.receipt.blockHash !== record.deployBlockHash || quantity(proof.receipt.blockNumber).toString() !== record.deployBlock ||
        proof.runtimeKeccak !== record.codeDigest?.runtime) return false;
    if (known && (pending.address !== undefined && pending.address !== proof.address || pending.chainId !== undefined && pending.chainId !== record.chainId ||
        pending.from !== undefined && pending.from !== record.deployer || pending.nonce !== undefined && BigInt(pending.nonce) !== quantity(proof.transaction.nonce))) return false;
    if (unknown) {
      if (pending.chainId !== record.chainId || pending.from !== record.deployer ||
          typeof pending.nonce !== 'string' || BigInt(pending.nonce) !== quantity(proof.transaction.nonce) ||
          proof.finalizedBlock === null || proof.finalizedBlock < quantity(proof.receipt.blockNumber)) return false;
      if (crosscheckRpc) {
        const secondProof = await inspectDeployment(crosscheckRpc, txHash, record.genesisIdentity);
        if (secondProof.address !== proof.address || secondProof.receipt.from.toLowerCase() !== record.deployer ||
            secondProof.receipt.blockHash !== record.deployBlockHash || quantity(secondProof.receipt.blockNumber).toString() !== record.deployBlock ||
            secondProof.runtimeKeccak !== proof.runtimeKeccak || quantity(secondProof.transaction.nonce) !== quantity(proof.transaction.nonce) ||
            secondProof.finalizedBlock === null || secondProof.finalizedBlock < quantity(secondProof.receipt.blockNumber)) return false;
      }
    }
  } catch { return false; }
  // Do not remove a guard replaced while native reads were outstanding.
  let current;
  try { current = await readPendingFile(pendingPath); } catch { return false; }
  if (current.raw !== initial.raw) return false;
  await rm(pendingPath, { force: true });
  return true;
}

/**
 * The registry draft at `registryPath` as raw JSON, null when none exists. It must parse as a G11 registry; its deployments
 * are carried into the next draft unchanged. Unreadable or invalid drafts are REGISTRY_INVALID: nothing is overwritten.
 */
export async function readRegistryDraft(registryPath) {
  let bytes;
  try { bytes = await readFile(registryPath); } catch (error) { if (error?.code === 'ENOENT') return null; fail('REGISTRY_INVALID'); }
  try { parseRegistryBytes(new Uint8Array(bytes)); return JSON.parse(bytes.toString('utf8')); } catch { return fail('REGISTRY_INVALID'); }
}

/** The ids a registry draft already lists (deploy refuses to broadcast a CREATE under one of them). */
export async function recordedDeploymentIds(registryPath) {
  const draft = await readRegistryDraft(registryPath);
  return new Set((draft?.networks ?? []).flatMap(network => network.deployments.map(deployment => deployment.id)));
}

const sameIdentity = (a, b) => a.address === b.address && a.artifactSha256 === b.artifactSha256 && a.runtime?.keccak256 === b.runtime?.keccak256;
/**
 * The next registry draft: `network` (endpoints, finality and assets from this invocation) with the existing draft's
 * deployments kept in order and `deployment` added, or replacing its own entry when the identity is unchanged (a
 * re-recording after finality). `signed` (ledger entries) applies the same rule to every signed id, even one an edited
 * draft no longer lists. Pure: refusals throw before anything is written. This is tool policy; the signer enforces the
 * rule again against the verified ledger (owner-release.mjs, DEPLOYMENT_ID_REBOUND).
 */
export function mergeRegistryDraft(existing, network, deployment, signed = []) {
  if (!isPlainRecord(network) || typeof network.id !== 'string' || typeof network.chainIdentity !== 'string' || typeof network.genesisHash !== 'string' ||
      !isPlainRecord(deployment) || typeof deployment.id !== 'string' || typeof deployment.address !== 'string' ||
      typeof deployment.artifactSha256 !== 'string' || !isPlainRecord(deployment.runtime) || typeof deployment.runtime.keccak256 !== 'string' ||
      !Array.isArray(signed)) fail('REGISTRY_INVALID');
  for (const entry of signed) {
    if (!isPlainRecord(entry) || typeof entry.networkId !== 'string' || typeof entry.id !== 'string' ||
        typeof entry.address !== 'string' || typeof entry.runtimeKeccak !== 'string' || typeof entry.artifactSha256 !== 'string') {
      fail('REGISTRY_INVALID');
    }
  }
  const signedEntry = signed.find(entry => entry.networkId === network.id && entry.id === deployment.id);
  if (signedEntry && (signedEntry.address !== deployment.address || signedEntry.runtimeKeccak !== deployment.runtime.keccak256 ||
      signedEntry.artifactSha256 !== deployment.artifactSha256)) fail('DEPLOYMENT_ID_REBOUND');
  if (signed.some(entry => entry.networkId === network.id && entry.id !== deployment.id && entry.address === deployment.address)) fail('DEPLOYMENT_ADDRESS_REUSED');
  let deployments = [];
  if (existing !== null) {
    if (!isPlainRecord(existing) || !Array.isArray(existing.networks)) fail('REGISTRY_INVALID');
    const [current, ...others] = existing.networks;
    if (!isPlainRecord(current) || others.length !== 0 || current.id !== network.id || current.chainIdentity !== network.chainIdentity || current.genesisHash !== network.genesisHash || !Array.isArray(current.deployments)) fail('REGISTRY_NETWORK_MISMATCH');
    for (const item of current.deployments) {
      if (!isPlainRecord(item) || typeof item.id !== 'string' || typeof item.address !== 'string' ||
          typeof item.artifactSha256 !== 'string' || !isPlainRecord(item.runtime) || typeof item.runtime.keccak256 !== 'string') {
        fail('REGISTRY_INVALID');
      }
    }
    deployments = current.deployments;
  }
  const bound = deployments.find(item => item.id === deployment.id);
  if (bound && !sameIdentity(bound, deployment)) fail('DEPLOYMENT_ID_REBOUND');
  if (deployments.some(item => item.id !== deployment.id && item.address === deployment.address)) fail('DEPLOYMENT_ADDRESS_REUSED');
  const merged = bound ? deployments.map(item => item.id === deployment.id ? deployment : item) : [...deployments, deployment];
  // The release id names the newest listed deployment, so a one-deployment registry keeps its earlier id.
  return { version: 1, releaseId: `sepolia-testnet-${merged.at(-1).address.slice(2, 10)}`, networks: [{ ...network, deployments: merged }] };
}

/** Pure crosscheck parity check between primary and crosscheck deployment inspections. */
export function verifyCrosscheckMatch(primary, second) {
  if (!isPlainRecord(primary) || !isPlainRecord(second) || !isPlainRecord(primary.receipt) || !isPlainRecord(second.receipt) ||
      typeof primary.receipt.from !== 'string' || typeof second.receipt.from !== 'string') {
    fail('CROSSCHECK_MISMATCH');
  }
  if (second.address !== primary.address || second.runtimeKeccak !== primary.runtimeKeccak ||
      second.receipt.blockHash !== primary.receipt.blockHash || second.receipt.blockNumber !== primary.receipt.blockNumber ||
      second.receipt.from.toLowerCase() !== primary.receipt.from.toLowerCase() || second.allowlist !== primary.allowlist) {
    fail('CROSSCHECK_MISMATCH');
  }
}

/** Pure check enforcing pending deploymentId binding for hashless (`broadcast-unknown`) deployment attempts. */
export function assertPendingDeploymentMatch(pending, { from, nonce, deploymentId }) {
  if (pending?.tx === null && pending.from === from &&
      typeof pending.nonce === 'string' && DECIMAL_UINT.test(pending.nonce) &&
      BigInt(pending.nonce) === nonce &&
      pending.deploymentId !== undefined && pending.deploymentId !== deploymentId) {
    fail('DEPLOYMENT_ID_MISMATCH');
  }
}

export async function recordDeployment({ rpcUrl, crosscheckUrl, txHash, publicEndpoint, deploymentId, expectedDeployer, expectGenesis = SEPOLIA.genesisHash,
  outDir = resolve(ROOT, 'docs/deployments/sepolia'), registryPath = DEFAULT_REGISTRY_PATH, root = ROOT, env = process.env }) {
  if (typeof outDir !== 'string' || outDir.length === 0 ||
      typeof registryPath !== 'string' || registryPath.length === 0 ||
      typeof root !== 'string' || root.length === 0) {
    fail('OUTPUT_PATH_INVALID');
  }
  checkPublicEndpoint(publicEndpoint);
  if (!isDeploymentId(deploymentId)) fail('DEPLOYMENT_ID_INVALID');
  // deploy wrote the id it broadcast under into the marker: recording that transaction under another id is refused.
  const pending = (await readPendingFile(resolve(outDir, PENDING_FILE))).value;
  if (pending?.tx === txHash && pending.deploymentId !== undefined && pending.deploymentId !== deploymentId) fail('DEPLOYMENT_ID_MISMATCH');
  if (leaksPrivateRpc(publicEndpoint, [rpcUrl, crosscheckUrl])) fail('PUBLIC_ENDPOINT_IS_PRIVATE_RPC');
  if (typeof txHash !== 'string' || !HASH.test(txHash)) fail('TX_HASH_INVALID');
  if (expectedDeployer !== undefined && (typeof expectedDeployer !== 'string' || !ADDRESS.test(expectedDeployer))) fail('DEPLOYER_INVALID');
  // Provenance: the chain is compared with the committed sources built by the pinned toolchain, nothing else.
  const sourceCommit = await checkCleanSource(root);
  const { toolchain, forgePath } = await inspectToolchain(env);
  try { await run(forgePath, ['build'], { cwd: EVM_DIR, env: forgeEnv(env, { FOUNDRY_OFFLINE: 'true' }), maxBuffer: 16 * 1024 * 1024 }); } catch { fail('BUILD_FAILED'); }
  const artifact = await escrowArtifact();
  const rpc = rpcClient(rpcUrl);
  const primary = await inspectDeployment(rpc, txHash, expectGenesis);
  if (primary.runtimeKeccak !== artifact.runtimeKeccak) fail('RUNTIME_CODE_MISMATCH');
  const expectedCreation = '0x' + Buffer.from(artifact.creation).toString('hex') + '20'.padStart(64, '0') + '0'.repeat(64);
  if (expectedDeployer !== undefined && primary.receipt.from?.toLowerCase() !== expectedDeployer) fail('UNEXPECTED_DEPLOYER');
  // Also enforce pending deploymentId binding on unknown (hashless) attempts that match this account and nonce.
  assertPendingDeploymentMatch(pending, {
    from: primary.receipt.from.toLowerCase(),
    nonce: quantity(primary.transaction.nonce),
    deploymentId,
  });
  // An ABI-encoded empty address[]: offset 0x20, length 0. Native-only deployments must have no ERC-20 allowlist.
  if (primary.allowlist !== '0x' + '20'.padStart(64, '0') + '0'.repeat(64)) fail('ALLOWLIST_NOT_EMPTY');
  if (typeof primary.transaction.input !== 'string' || primary.transaction.input.toLowerCase() !== expectedCreation) fail('DEPLOYMENT_CREATION_MISMATCH');
  let second = null;
  const crosscheckRpc = crosscheckUrl ? rpcClient(crosscheckUrl) : undefined;
  if (crosscheckRpc) {
    try { second = await inspectDeployment(crosscheckRpc, txHash, expectGenesis, expectedCreation); }
    catch (error) { if (error instanceof RecordError) fail('CROSSCHECK_MISMATCH'); throw error; }
    verifyCrosscheckMatch(primary, second);
  }
  const deployBlock = BigInt(primary.receipt.blockNumber);
  const finalizedPrimary = primary.finalizedBlock !== null && primary.finalizedBlock >= deployBlock;
  const finalizedCrosscheck = second === null || (second.finalizedBlock !== null && second.finalizedBlock >= deployBlock);
  const record = {
    format: 'p2p-offramp/deployment-record/v1', network: 'sepolia', environment: 'testnet',
    chainId: primary.identity.chainId.toString(), genesisIdentity: primary.identity.genesisHash,
    contract: 'BasicEscrow', contractAddress: primary.address, authorityModel: 'immutable',
    codeDigest: { algorithm: 'keccak256', runtime: primary.runtimeKeccak },
    artifactSha256: artifact.creationSha256, artifactDefinition: 'sha256 of the creation bytecode built from sourceCommit with contracts/evm/foundry.toml by the toolchain below',
    toolchain, assetAllowlist: [], supportedAssetIds: ['native'],
    initializationTx: txHash, deployBlock: deployBlock.toString(), deployBlockHash: primary.receipt.blockHash,
    deployer: primary.receipt.from.toLowerCase(), deployerVerified: expectedDeployer !== undefined,
    finalizedAtRecording: finalizedPrimary && finalizedCrosscheck,
    crosschecked: Boolean(crosscheckUrl), sourceCommit, sourceTreeClean: true,
    releaseEnabled: 0, reviewEvidence: null,
  };
  const network = {
    id: 'sepolia', chain: 'evm', chainIdentity: record.chainId, genesisHash: record.genesisIdentity,
    endpoints: [{ id: 'sepolia-public', url: publicEndpoint }], finality: { kind: 'evm-finalized-tag' },
    assets: [{ id: 'native', kind: 'native', address: null, decimals: 18, transferPolicy: 'exact-transfer' }],
    environment: 'testnet',
  };
  const deployment = {
    id: deploymentId, address: record.contractAddress, protocolVersion: 1, artifactSha256: record.artifactSha256,
    runtime: { kind: 'evm-code', keccak256: record.codeDigest.runtime, upgradeable: false }, supportedAssetIds: ['native'],
  };
  // Earlier deployments stay listed: dropping one would remove the maintained exit for escrows funded under it.
  const registry = mergeRegistryDraft(await readRegistryDraft(registryPath), network, deployment, await signedDeploymentIdentities(root));
  const registryBytes = new TextEncoder().encode(JSON.stringify(registry, null, 2) + '\n');
  parseRegistryBytes(registryBytes); // the app's own G11 parser must accept it (https endpoint, lowercase address, etc.)
  const recordPath = resolve(outDir, `BasicEscrow-${record.contractAddress}.json`);
  await assertOutputPathsWritable([recordPath, registryPath]);
  await writeAtomicNoSymlink(recordPath, JSON.stringify(record, null, 2) + '\n');
  await writeAtomicNoSymlink(registryPath, registryBytes);
  // The broadcast this record covers is no longer pending.
  await clearRecordedAttempt({ pendingPath: resolve(outDir, PENDING_FILE), txHash, record, rpc, ...(crosscheckRpc ? { crosscheckRpc } : {}) });
  return { record, recordPath, registryPath, deploymentId };
}

if (isMain(import.meta.url)) {
  const { values, repeated } = parseSingleOptions({
    options: {
      tx: { type: 'string' },
      'public-endpoint': { type: 'string' },
      'deployment-id': { type: 'string', default: CLI_DEFAULT_DEPLOYMENT_ID },
      deployer: { type: 'string' },
      'out-dir': { type: 'string' },
      registry: { type: 'string' },
    },
  });
  try {
    if (repeated) throw new KitError('OPTION_REPEATED');
    const result = await recordDeployment({
      rpcUrl: process.env.SEPOLIA_RPC_URL,
      crosscheckUrl: process.env.SEPOLIA_CROSSCHECK_RPC_URL,
      txHash: values.tx,
      publicEndpoint: values['public-endpoint'],
      deploymentId: values['deployment-id'],
      ...(values.deployer !== undefined ? { expectedDeployer: values.deployer.toLowerCase() } : {}),
      ...(values['out-dir'] !== undefined ? { outDir: values['out-dir'].length > 0 ? resolve(values['out-dir']) : '' } : {}),
      ...(values.registry !== undefined ? { registryPath: values.registry.length > 0 ? resolve(values.registry) : '' } : {}),
    });
    console.log(JSON.stringify({ ok: true, deploymentId: result.deploymentId, address: result.record.contractAddress, codeDigest: result.record.codeDigest.runtime, finalized: result.record.finalizedAtRecording, record: result.recordPath, registry: result.registryPath }));
  } catch (error) { console.error(JSON.stringify({ ok: false, code: error?.code ?? 'FAILED' })); process.exitCode = 1; }
}
