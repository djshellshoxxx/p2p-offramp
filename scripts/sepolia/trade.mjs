#!/usr/bin/env node
/**
 * Two-party Sepolia trade proof (G25; lean-scope "offer -> accept -> fund -> settle/refund on a test network").
 * Runs two native trades against the deployment named in the (owner-signed) Sepolia registry:
 *   - "release": offer -> both parties sign the G16 terms -> seller funds -> seller releases -> buyer is paid;
 *   - "refund":  offer -> sign -> fund -> chain clock passes the deadline -> refund to the seller.
 * Every step is verified from chain state (escrow events, getTrade, balances at the receipt block) and through the
 * domain trade authority. Replay (same trade id, reused seller nonce), amount and expiry controls are exercised with
 * eth_call so they cost nothing. The run is RESUMABLE: terms and signatures are written to the state file before any
 * transaction, and each run reconciles from chain state first (a crash after broadcast is recovered from the logs).
 * The state file is an editable document: on resume every negotiated trade is re-checked (parties, deployment, amount,
 * the app terms review, termsHash and both acceptance signatures) before any transaction is built from it, and the
 * amount comes from this invocation (--amount-wei, default 1e14 wei), never from the file.
 * The refund trade cannot settle before MIN_DURATION (30 min) after funding: rerun later, or pass --wait.
 *
 * Keys: SEPOLIA_SELLER_PRIVATE_KEY (or SEPOLIA_DEPLOYER_PRIVATE_KEY) sends every transaction through Forge;
 * SEPOLIA_BUYER_PRIVATE_KEY only signs the off-chain acceptance and needs no ETH. Keys are held in memory only and are
 * never logged or written. RPC: SEPOLIA_RPC_URL (never logged).
 *
 *   node --import ./scripts/test-support/register-tsx.mjs scripts/sepolia/trade.mjs --run <id> [--amount-wei N] [--wait] [--wait-finalized]
 *     [--deployment-id <id>]   the signed registry deployment to trade against (CLI default escrow-sepolia-v1; library
 *                             callers pass `deploymentId` explicitly). Terms, bindings and the state file are bound to it.
 *     [--unsigned-registry]   G25 pre-acceptance exercise: use the recorded, not yet owner-signed registry (recorded as
 *                             registryTrust.verified: false). Every on-chain identity check still applies.
 */
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { RegistryService, reviewTermsBytes, encodePrivateAgreement, encodeCapabilities, sha256Hex, checkFundingWindow, TERMS_REVIEW_FORMAT } from '../../packages/domain/index.ts';
import { createTradeAuthority } from '../../packages/domain/src/authority.ts';
import { evmTermsHash, verifyEoaAcceptance } from '../../packages/wallet/src/evm-terms.ts';
import {
  buildChainObservation, buildFundNative, buildGetTrade, buildRefund, buildRelease, buildTradeIdOf, decodeEscrowLog, decodeEscrowRevert, decodeTrade, tradeMatchesTerms,
} from '../../packages/wallet/src/evm-escrow.ts';
import { chainIdentity, CLI_DEFAULT_DEPLOYMENT_ID, hexToBytes, isDeploymentId, isMain, keccakHex, parseSingleOptions, ROOT, rpcClient, RpcError, SEPOLIA, sha256Hex as sha } from './lib.mjs';
import { REGISTRY_ASSET } from './owner-release.mjs';
import { loadVerifiedRegistry } from './verify-release.mjs';
import { sellerKeyEnv, sendAsSeller } from './send.mjs';

export const NETWORK_ID = 'sepolia';
const ZERO = `0x${'0'.repeat(40)}`;
const MIN_DURATION = 1800; // BasicEscrow.MIN_DURATION and trade-terms MIN_ESCROW_SECONDS
/** A release sent closer than this to the deadline could be mined after it and revert (DeadlinePassed). */
const RELEASE_MARGIN_SECONDS = 120;
/** Terminal statuses and the escrow state each one stands for; every run re-checks them against the chain. */
const TERMINAL = Object.freeze({ released: 'released', refunded: 'refunded', 'refunded-after-release-deadline': 'refunded', 'expired-unfunded': 'absent' });
const VALID_TRADE_STATUSES = new Set(['planned', 'negotiated', 'funded', 'awaiting-deadline', 'released', 'refunded', 'refunded-after-release-deadline', 'expired-unfunded']);
const ATTEMPT_KINDS = Object.freeze(['fund', 'release', 'refund']);
const possiblySent = code => typeof code === 'string' && /^(?:BROADCAST_|RECEIPT_(?:TIMEOUT|INVALID)$|FORGE_FAILED$|TX_REVERTED$|RPC_)/.test(code);
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const HASH_LOWER = /^0x[0-9a-f]{64}$/;
const ADDRESS_ANY = /^0x[0-9a-fA-F]{40}$/;
const EVEN_HEX = /^0x(?:[0-9a-fA-F]{2})*$/;
const KEY_HEX = /^(?:0x)?[0-9a-fA-F]{64}$/;
const HEX_QUANTITY = /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/;
const DECIMAL_UINT = /^(?:0|[1-9][0-9]{0,77})$/;
const POSITIVE_DECIMAL = /^[1-9][0-9]{0,77}$/;
const UINT256_LIMIT = 1n << 256n;
const NOFOLLOW_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const isPlainRecord = value => typeof value === 'object' && value !== null && !Array.isArray(value);
/** Errors raised by the send boundary carry the action they were sending; read failures carry none. */
const SEND_ACTION = Symbol('sendAction');
export class TradeError extends Error { constructor(code) { super(code); this.name = 'TradeError'; this.code = code; } }
const fail = code => { throw new TradeError(code); };
const hex = bytes => Buffer.from(bytes).toString('hex');
const qty = value => `0x${BigInt(value).toString(16)}`;

function keyFromEnv(value, code) {
  if (typeof value !== 'string' || !KEY_HEX.test(value)) fail(code);
  return hexToBytes(value.toLowerCase());
}
function deriveAddress(key, invalidCode) {
  try {
    return `0x${keccakHex(secp256k1.getPublicKey(key, false).subarray(1)).slice(24)}`;
  } catch {
    key.fill(0);
    fail(invalidCode);
  }
}
/** 65-byte r||s||v (v = 27/28), low-s, over the 32-byte G16 termsHash (no prehash): the EOA acceptance format. */
function signDigest(key, digestHex) {
  const raw = secp256k1.sign(hexToBytes(digestHex), key, { prehash: false, format: 'recovered', lowS: true });
  return Uint8Array.from([...raw.subarray(1), raw[0] + 27]);
}

function parseLogChunk(raw) {
  if (typeof raw === 'bigint') {
    if (raw < 1n) fail('LOG_CHUNK_INVALID');
    return raw;
  }
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 1) fail('LOG_CHUNK_INVALID');
    return BigInt(raw);
  }
  return fail('LOG_CHUNK_INVALID');
}

function validateRunOptions({ amountWei = 10n ** 14n, expectGenesis = SEPOLIA.genesisHash, maxWaitSeconds = 3600, pollSeconds = 15, logChunk = 2000 }) {
  if (typeof amountWei !== 'bigint' || amountWei <= 0n || amountWei >= UINT256_LIMIT) fail('AMOUNT_INVALID');
  const chunk = parseLogChunk(logChunk);
  if (typeof maxWaitSeconds !== 'number' || !Number.isFinite(maxWaitSeconds) || maxWaitSeconds < 0 ||
      typeof pollSeconds !== 'number' || !Number.isFinite(pollSeconds) || pollSeconds < 0) fail('WAIT_OPTION_INVALID');
  if (typeof expectGenesis !== 'string' || !HASH_LOWER.test(expectGenesis)) fail('WRONG_GENESIS');
  return chunk;
}

async function readRegularUtf8NoFollow(filePath) {
  let handle;
  try { handle = await open(filePath, NOFOLLOW_FLAGS); }
  catch (error) {
    if (error?.code === 'ENOENT') return null;
    fail('STATE_MISMATCH');
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) fail('STATE_MISMATCH');
    return await handle.readFile('utf8');
  } catch (error) {
    if (error instanceof TradeError) throw error;
    fail('STATE_MISMATCH');
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function loadTrust({ root, requireSignedRegistry, nowSeconds, expectGenesis, pinnedKeyId }) {
  const registryBytes = new Uint8Array(await readFile(resolve(root, REGISTRY_ASSET)));
  let signed;
  try { signed = await loadVerifiedRegistry({ root, expectGenesis, ...(nowSeconds !== undefined ? { nowSeconds } : {}), ...(pinnedKeyId !== undefined ? { pinnedKeyId } : {}) }); }
  catch (error) { signed = { ok: false, error: { code: error?.code === 'ENOENT' ? 'RELEASE_MISSING' : 'RELEASE_UNREADABLE' } }; }
  if (signed.ok) return { lookup: signed.value.registry, trust: { verified: true, keyId: signed.value.keyId, sequence: signed.value.sequence, manifestSha256: signed.value.manifestSha256 } };
  if (requireSignedRegistry) fail(`REGISTRY_NOT_VERIFIED_${signed.error.code}`);
  const service = new RegistryService();
  const loaded = await service.load(registryBytes, sha(registryBytes));
  if (!loaded.ok) fail('REGISTRY_INVALID');
  return { lookup: service, trust: { verified: false, reason: signed.error.code } };
}

/**
 * Durable atomic replacement: exclusive temp file (never inherits an old file's mode, never follows a planted symlink),
 * fsync before rename, then fsync the directory. The pre-broadcast attempt record is the write-ahead guard against a
 * second send, so it must survive a host crash that happens after Forge hands the transaction to the RPC.
 */
async function writeDurable(path, text) {
  let existing = null;
  try { existing = await lstat(path); }
  catch (error) { if (error?.code !== 'ENOENT') fail('STATE_MISMATCH'); }
  if (existing !== null && (existing.isSymbolicLink() || !existing.isFile())) fail('STATE_MISMATCH');
  const directory = resolve(path, '..');
  await mkdir(directory, { recursive: true });
  const temporary = `${path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    const handle = await open(temporary, 'wx', 0o600); // holds payment instructions and signatures
    try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
    await rename(temporary, path);
  } catch (error) { await rm(temporary, { force: true }).catch(() => undefined); throw error; }
  let dir;
  try { dir = await open(directory, 'r'); await dir.sync(); }
  catch (error) { if (!['EISDIR', 'EPERM', 'EINVAL', 'EBADF'].includes(error?.code)) throw error; } // platforms without directory fsync
  finally { await dir?.close(); }
}

const saveState = (path, state) => writeDurable(path, JSON.stringify(state, null, 2) + '\n');

/**
 * Exclusive cross-process lock beside the state file, held for the whole run, so two invocations can never both pass the
 * attempt-history check and reach the send boundary. An existing lock is never taken over automatically: it may belong to
 * a running process, so the run fails closed and the operator removes it only after verifying no trade process is running.
 */
export async function acquireStateLock(path) {
  if (typeof path !== 'string' || path.length === 0) fail('STATE_PATH_INVALID');
  const lockPath = `${path}.lock`, token = randomBytes(16).toString('hex');
  await mkdir(resolve(path, '..'), { recursive: true });
  let handle;
  try { handle = await open(lockPath, 'wx', 0o600); }
  catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    throw Object.assign(new TradeError('STATE_LOCKED'), {
      lockPath,
      hint: 'Another sepolia:trade run may be using this state file. Verify that no such process is running, then remove the lock file.',
    });
  }
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), token }) + '\n');
    await handle.sync();
  } catch (error) { await handle.close().catch(() => undefined); await rm(lockPath, { force: true }); throw error; }
  await handle.close();
  return {
    lockPath,
    async release() {
      // Remove only our own regular lock file: never follow a symlink or remove one an operator replaced.
      let lockHandle;
      try { lockHandle = await open(lockPath, NOFOLLOW_FLAGS); } catch { return; }
      let raw;
      try {
        const info = await lockHandle.stat();
        if (!info.isFile()) return;
        raw = await lockHandle.readFile('utf8');
      } catch { return; }
      finally { await lockHandle.close().catch(() => undefined); }
      let held;
      try { held = JSON.parse(raw); } catch { return; }
      if (isPlainRecord(held) && held.token === token) await rm(lockPath, { force: true });
    },
  };
}

/**
 * The CLI's state file is derived only from a validated run id and must stay inside the committed trades directory.
 * A programmatic `statePath` (tests, operator tooling) is an explicit trusted choice and is used as given.
 */
export function tradeStatePath(root, run) {
  if (typeof root !== 'string' || root.length === 0) throw new TradeError('STATE_PATH_INVALID');
  if (typeof run !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(run)) throw new TradeError('RUN_ID_INVALID');
  const directory = resolve(root, 'docs/deployments/sepolia/trades');
  const path = resolve(directory, `${run}.json`);
  if (dirname(path) !== directory || !path.startsWith(directory + sep)) throw new TradeError('RUN_ID_INVALID'); // containment, independent of the pattern
  return path;
}

export async function runTrades(options) {
  const opts = isPlainRecord(options) ? options : {};
  const { root = ROOT, run, statePath, deploymentId } = opts;
  if (typeof root !== 'string' || root.length === 0) throw new TradeError('STATE_PATH_INVALID');
  if (statePath !== undefined && (typeof statePath !== 'string' || statePath.length === 0)) throw new TradeError('STATE_PATH_INVALID');
  const path = statePath ?? tradeStatePath(root, run);
  if (statePath !== undefined && (typeof run !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(run))) throw new TradeError('RUN_ID_INVALID');
  // Selection and options are validated before any lock, state file or RPC.
  if (!isDeploymentId(deploymentId)) throw new TradeError('DEPLOYMENT_ID_INVALID');
  validateRunOptions(opts);
  const lock = await acquireStateLock(path);
  try { return await runLockedTrades({ ...opts, statePath: path }); }
  finally { await lock.release(); }
}

async function runLockedTrades({
  env = process.env, root = ROOT, run, statePath, deploymentId, amountWei = 10n ** 14n, expectGenesis = SEPOLIA.genesisHash, requireSignedRegistry = true, pinnedKeyId,
  wait = false, waitFinalized = false, maxWaitSeconds = 3600, pollSeconds = 15, advanceTime, nowSeconds, log = () => {},
  /** eth_getLogs range per request: hosted providers cap the span, so wide ranges are paged. */
  logChunk = 2000,
  /** Test hooks: before each funding decision and before each settlement (the local proof interrupts or moves time there). */
  beforeFund, beforeSettle,
}) {
  if (typeof run !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(run)) fail('RUN_ID_INVALID');
  if (!isDeploymentId(deploymentId)) fail('DEPLOYMENT_ID_INVALID');
  const chunk = validateRunOptions({ amountWei, expectGenesis, maxWaitSeconds, pollSeconds, logChunk });
  if (statePath !== undefined && (typeof statePath !== 'string' || statePath.length === 0)) fail('STATE_PATH_INVALID');
  const path = statePath ?? tradeStatePath(root, run);
  const rpc = rpcClient(env?.SEPOLIA_RPC_URL);
  const identity = await chainIdentity(rpc);
  if (identity.chainId !== SEPOLIA.chainId) fail('WRONG_CHAIN');
  if (identity.genesisHash !== expectGenesis) fail('WRONG_GENESIS');

  const { lookup, trust } = await loadTrust({ root, requireSignedRegistry, nowSeconds, expectGenesis, pinnedKeyId });
  const network = lookup.network(NETWORK_ID), deployment = lookup.deployment(NETWORK_ID, deploymentId);
  if (!network || !deployment || network.chainIdentity !== SEPOLIA.chainId.toString() || network.genesisHash !== identity.genesisHash) fail('REGISTRY_NETWORK_MISMATCH');
  if (!deployment.supportedAssetIds.includes('native')) fail('REGISTRY_ASSET_UNSUPPORTED');
  const escrow = deployment.address;
  const rawCode = await rpc('eth_getCode', [escrow, 'latest']);
  if (typeof rawCode !== 'string' || !EVEN_HEX.test(rawCode)) fail('ESCROW_CODE_MISMATCH');
  const code = hexToBytes(rawCode);
  if (code.length === 0 || keccakHex(code) !== deployment.runtime.keccak256) fail('ESCROW_CODE_MISMATCH');
  let record;
  try { record = JSON.parse(await readFile(resolve(root, 'docs/deployments/sepolia', `BasicEscrow-${escrow}.json`), 'utf8')); }
  catch { fail('DEPLOYMENT_RECORD_MISMATCH'); }
  if (!isPlainRecord(record) || !isPlainRecord(record.codeDigest) ||
      record.contractAddress !== escrow || record.codeDigest.runtime !== deployment.runtime.keccak256 ||
      typeof record.deployBlock !== 'string' || !DECIMAL_UINT.test(record.deployBlock)) fail('DEPLOYMENT_RECORD_MISMATCH');
  const deployBlock = BigInt(record.deployBlock);

  const sellerKey = keyFromEnv(sellerKeyEnv(env), 'SELLER_KEY_MISSING');
  let buyerKey;
  try {
    buyerKey = keyFromEnv(env?.SEPOLIA_BUYER_PRIVATE_KEY, 'BUYER_KEY_MISSING');
  } catch (error) {
    sellerKey.fill(0);
    throw error;
  }

  let state;
  const failures = [];
  try {
    const seller = deriveAddress(sellerKey, 'SELLER_KEY_INVALID');
    const buyer = deriveAddress(buyerKey, 'BUYER_KEY_INVALID');
    if (seller === buyer) fail('BUYER_EQUALS_SELLER');
    const domain = { chainId: SEPOLIA.chainId.toString(), verifyingContract: escrow };

    /** A stored trade must be exactly what both keys accepted for this deployment and amount. */
    async function checkStoredTrade(trade) {
      const { terms, privateAgreement, acceptance } = trade ?? {};
      if (!isPlainRecord(terms) || !isPlainRecord(privateAgreement) || !isPlainRecord(acceptance) ||
          terms.seller !== seller || terms.buyer !== buyer || terms.networkId !== NETWORK_ID ||
          terms.deploymentId !== deploymentId || terms.assetKind !== 'native' || terms.asset !== ZERO || terms.amountBaseUnits !== amountWei.toString()) fail('STATE_MISMATCH');
      const reviewed = await reviewTermsBytes(lookup, new TextEncoder().encode(JSON.stringify({ format: TERMS_REVIEW_FORMAT, terms, privateAgreement })));
      let accepted = false;
      try {
        accepted = reviewed.ok && evmTermsHash(domain, terms) === trade.tradeId &&
          verifyEoaAcceptance(domain, terms, 'seller', hexToBytes(acceptance.seller)) && verifyEoaAcceptance(domain, terms, 'buyer', hexToBytes(acceptance.buyer));
      } catch { accepted = false; }
      if (!accepted) fail('STATE_MISMATCH');
    }

    const rawState = await readRegularUtf8NoFollow(path);
    if (rawState !== null) {
      try { state = JSON.parse(rawState); }
      catch { fail('STATE_MISMATCH'); }
      if (!isPlainRecord(state)) fail('STATE_MISMATCH');
      // States written before deployment ids were parameterized carry no id; their escrow and terms still bind them.
      if (state.escrow !== escrow || (state.deploymentId !== undefined && state.deploymentId !== deploymentId) || state.seller !== seller || state.buyer !== buyer || state.genesisHash !== identity.genesisHash ||
          state.amountWei !== amountWei.toString() || !Array.isArray(state.trades)) fail('STATE_MISMATCH');
      // Labels are protocol slots, never output path components supplied by an editable saved state.
      // Check even planned trades before negotiation can write a terms-review document.
      if (state.trades.length !== 2 || state.trades.some(trade => !isPlainRecord(trade) || (trade.label !== 'release' && trade.label !== 'refund')) ||
          new Set(state.trades.map(trade => trade.label)).size !== 2) fail('STATE_MISMATCH');
      for (const trade of state.trades) {
        if (!VALID_TRADE_STATUSES.has(trade.status) || !Array.isArray(trade.checks) || trade.checks.some(entry => typeof entry !== 'string') ||
            (trade.fromBlock !== undefined && (typeof trade.fromBlock !== 'string' || !DECIMAL_UINT.test(trade.fromBlock)))) {
          fail('STATE_MISMATCH');
        }
        if (trade.status !== 'planned') await checkStoredTrade(trade);
      }
    } else {
      state = {
        format: 'p2p-offramp/sepolia-trade-run/v1', run, network: NETWORK_ID, deploymentId, chainId: domain.chainId, genesisHash: identity.genesisHash, escrow,
        runtimeKeccak: deployment.runtime.keccak256, deploymentRecord: `docs/deployments/sepolia/BasicEscrow-${escrow}.json`, registryTrust: trust, seller, buyer,
        amountWei: amountWei.toString(), releaseEnabled: 0,
        trades: [{ label: 'release', status: 'planned', checks: [], attempts: {} }, { label: 'refund', status: 'planned', checks: [], attempts: {} }],
      };
      await saveState(path, state);
    }
    state.registryTrust = trust;

    const latestBlock = async (tag = 'latest') => {
      const block = await rpc('eth_getBlockByNumber', [tag, false]);
      if (!isPlainRecord(block) || typeof block.number !== 'string' || !HEX_QUANTITY.test(block.number) ||
          typeof block.hash !== 'string' || !HASH_LOWER.test(block.hash) ||
          typeof block.timestamp !== 'string' || !HEX_QUANTITY.test(block.timestamp)) {
        fail('OBSERVATION_REJECTED');
      }
      const ts = BigInt(block.timestamp);
      if (ts > BigInt(Number.MAX_SAFE_INTEGER)) fail('OBSERVATION_REJECTED');
      return { number: BigInt(block.number), hash: block.hash, timestamp: Number(ts) };
    };
    const chainTime = async () => (await latestBlock()).timestamp;
    const balanceAt = async (account, block) => {
      const raw = await rpc('eth_getBalance', [account, qty(block)]);
      if (typeof raw !== 'string' || !HEX_QUANTITY.test(raw)) fail('OBSERVATION_REJECTED');
      return BigInt(raw);
    };
    const pushOnce = (trade, check) => { if (!trade.checks.includes(check)) trade.checks.push(check); };
    /** eth_call as the seller at `blockTag`; returns the decoded escrow error. Fails when the call does not revert. */
    async function revertOf(call, blockTag = 'latest') {
      try {
        await rpc('eth_call', [{ from: seller, to: call.to, data: call.data, value: qty(call.value) }, blockTag], { includeRevertData: true });
      } catch (error) {
        if (!(error instanceof RpcError)) fail('RPC_UNREACHABLE');
        if (typeof error.revertData === 'string') return decodeEscrowRevert(error.revertData);
        if (/^RPC_ERROR_-?\d+$/.test(error.code)) fail(`CALL_FAILED_${error.code.slice('RPC_ERROR_'.length)}`); // e.g. no historical state
        throw error;
      }
      return fail('EXPECTED_REVERT');
    }
    const expectRevert = async (trade, call, name, label, blockTag) => {
      const reverted = await revertOf(call, blockTag);
      if (reverted.name !== name) fail(`UNEXPECTED_REVERT_${reverted.name}`);
      pushOnce(trade, `${label}: reverts ${name}`);
    };
    /** This trade's escrow logs up to `toBlock`, from its own lower bound, in ranges no wider than `logChunk` blocks. */
    async function tradeLogs(trade, toBlock) {
      const to = toBlock ?? (await latestBlock()).number, entries = [];
      for (let start = trade.fromBlock ? BigInt(trade.fromBlock) : deployBlock; start <= to; start += chunk) {
        const end = start + chunk - 1n < to ? start + chunk - 1n : to;
        const page = await rpc('eth_getLogs', [{ address: escrow, fromBlock: qty(start), toBlock: qty(end), topics: [null, `0x${trade.tradeId}`] }]);
        if (!Array.isArray(page)) fail('OBSERVATION_REJECTED');
        entries.push(...page);
      }
      return entries;
    }
    const decodedLogs = entries => entries.map(entry => {
      if (!isPlainRecord(entry) || typeof entry.transactionHash !== 'string' || !HASH_LOWER.test(entry.transactionHash) ||
          typeof entry.blockNumber !== 'string' || !HEX_QUANTITY.test(entry.blockNumber) ||
          typeof entry.blockHash !== 'string' || !HASH_LOWER.test(entry.blockHash)) {
        fail('OBSERVATION_REJECTED');
      }
      return { ...decodeEscrowLog(escrow, entry), tx: entry.transactionHash, block: BigInt(entry.blockNumber).toString(), blockHash: entry.blockHash };
    });
    const binding = tradeId => ({ chain: 'evm', networkId: NETWORK_ID, deploymentId, tradeId });
    /** One consistent snapshot: escrow state and logs read at the same block, returned with that block. */
    async function observe(trade) {
      let at;
      const authority = createTradeAuthority({
        binding: binding(trade.tradeId), generation: 0, walletGeneration: 0,
        readValidated: async (_binding, request) => {
          at = await latestBlock();
          const logs = await tradeLogs(trade, at.number);
          const getTradeReturn = await rpc('eth_call', [{ to: escrow, data: buildGetTrade(escrow, trade.tradeId).data }, qty(at.number)]);
          // Numbered state/log reads may straddle a reorg. Never label replacement
          // state with the original header or use its old timestamp to fund.
          const rechecked = await latestBlock(qty(at.number));
          if (rechecked.number !== at.number || rechecked.hash !== at.hash || rechecked.timestamp !== at.timestamp) fail('OBSERVATION_REJECTED');
          return {
            ok: true,
            value: buildChainObservation(escrow, {
              binding: binding(trade.tradeId), generation: request.generation, requestSequence: request.requestSequence,
              getTradeReturn, logs, anchor: { height: at.number.toString(), hash: at.hash }, finality: 'confirmed', observedAt: Date.now(),
            }),
          };
        },
      });
      const result = await authority.refresh(binding(trade.tradeId));
      authority.dispose?.();
      if (!result.ok || !at) fail('OBSERVATION_REJECTED');
      const observed = result.value.state;
      trade.observations = [...(trade.observations ?? []), { state: observed, height: result.value.anchor?.height ?? null }].slice(-12);
      return { state: observed, at };
    }
    /** At most one attempt per fixed action kind; imported history only restricts actions. */
    function attemptHistory(trade) {
      const recorded = Object.hasOwn(trade, 'attempts'), previous = recorded ? trade.attempts : {};
      if (!isPlainRecord(previous) || Object.keys(previous).some(kind => !ATTEMPT_KINDS.includes(kind) || !isPlainRecord(previous[kind]))) {
        fail('BROADCAST_RECONCILIATION_REQUIRED');
      }
      const attempts = { ...previous };
      const remember = (kind, record) => {
        if (!ATTEMPT_KINDS.includes(kind) || !isPlainRecord(record)) fail('BROADCAST_RECONCILIATION_REQUIRED');
        if (!Object.hasOwn(attempts, kind)) attempts[kind] = { ...record };
      };
      if (Object.hasOwn(trade, 'fund')) remember('fund', trade.fund);
      if (Object.hasOwn(trade, 'settle')) remember(trade.settle?.kind, trade.settle);
      if (Object.hasOwn(trade, 'failedSends')) {
        if (!Array.isArray(trade.failedSends)) fail('BROADCAST_RECONCILIATION_REQUIRED');
        for (const failed of trade.failedSends) remember(failed?.kind, failed);
      }
      // Old hashless settlement errors did not name their kind. They cannot be
      // converted into permission for a new exit merely because the trade is funded.
      // A possibly-sent legacy error only counts as accounted for when it names an action already recorded above, or is the
      // outcome of a hash-bearing failed send. Otherwise it may belong to another action, which must not be sent again.
      if (!recorded && possiblySent(trade.lastError?.code)) {
        const { code, action } = trade.lastError;
        const accounted = (ATTEMPT_KINDS.includes(action) && Object.hasOwn(attempts, action)) ||
          (Array.isArray(trade.failedSends) && trade.failedSends.some(failed => TX_HASH.test(failed?.tx ?? '') && failed.outcome === code));
        if (!accounted) fail('BROADCAST_RECONCILIATION_REQUIRED');
      }
      trade.attempts = attempts;
      return attempts;
    }
    /** Sends one call as the seller and records what was actually sent, including a broadcast that failed. */
    async function sendRecorded(trade, kind, call) {
      const attempts = attemptHistory(trade);
      if (Object.hasOwn(attempts, kind)) fail('BROADCAST_RECONCILIATION_REQUIRED');
      const attempt = { requestedAt: new Date().toISOString(), tx: null };
      const hadPreviousSettle = kind !== 'fund' && Object.hasOwn(trade, 'settle');
      const previousSettle = hadPreviousSettle ? trade.settle : undefined;
      attempts[kind] = attempt;
      if (kind === 'fund') trade.fund = { ...attempt }; else trade.settle = { kind, ...attempt };
      // Persist before gas estimation/Forge. Neither a failed read nor current
      // absence can establish that this attempt is safe to submit again.
      await saveState(path, state);
      try {
        const sent = await sendAsSeller({ env, rpc, call, seller });
        const sentRecord = { tx: sent.hash, block: sent.block.toString(), blockHash: sent.blockHash, fee: sent.fee.toString() };
        Object.assign(attempt, sentRecord);
        if (kind === 'fund') trade.fund = { ...trade.fund, ...sentRecord }; else trade.settle = { kind, ...sentRecord };
        return sent;
      } catch (error) {
        if (error?.code === 'TOOLCHAIN_MISSING' || error?.code === 'TOOLCHAIN_MISMATCH') {
          delete attempts[kind];
          if (kind === 'fund') delete trade.fund;
          else if (hadPreviousSettle) trade.settle = previousSettle;
          else delete trade.settle;
          throw error;
        }
        try { Object.defineProperty(error, SEND_ACTION, { value: kind }); } catch { /* a primitive throw stays unattributed (fail closed) */ }
        if (error?.hash) {
          Object.assign(attempt, { tx: error.hash, outcome: error.code, ...(error.block === undefined ? {} : { block: error.block.toString() }) });
          trade.failedSends = [...(trade.failedSends ?? []), { kind, tx: error.hash, outcome: error.code, ...(error.block === undefined ? {} : { block: error.block.toString() }) }];
        }
        throw error;
      } finally { await saveState(path, state); }
    }

    async function negotiate(trade) {
      const head = await latestBlock(), now = head.timestamp;
      const orderId = hex(randomBytes(32));
      const agreement = {
        v: 1, orderId, revision: '1', fiatCurrency: 'EUR', fiatMinorUnits: '100', fiatScale: 2,
        paymentInstructions: 'SEPOLIA TESTNET PROOF. No fiat payment is made or expected.', capabilities: [], agreementSalt: hex(randomBytes(32)),
      };
      const expiry = trade.label === 'release' ? now + 7200 : now + MIN_DURATION + 900;
      const terms = {
        orderId, revision: '1', networkId: NETWORK_ID, deploymentId, seller, buyer, assetKind: 'native', asset: ZERO,
        amountBaseUnits: amountWei.toString(), privateAgreementHash: await sha256Hex(encodePrivateAgreement(agreement)), capabilitiesHash: await sha256Hex(encodeCapabilities([])),
        sellerNonce: hex(randomBytes(32)), acceptBeforeSeconds: String(now + 900), escrowExpirySeconds: String(expiry),
      };
      // The app's own terms review must accept exactly these terms against the verified registry.
      const document = { format: TERMS_REVIEW_FORMAT, terms, privateAgreement: agreement };
      const reviewed = await reviewTermsBytes(lookup, new TextEncoder().encode(JSON.stringify(document)));
      if (!reviewed.ok) fail(`TERMS_REVIEW_${reviewed.code}`);
      const tradeId = evmTermsHash(domain, terms);
      const sellerSig = signDigest(sellerKey, tradeId), buyerSig = signDigest(buyerKey, tradeId);
      if (!verifyEoaAcceptance(domain, terms, 'seller', sellerSig) || !verifyEoaAcceptance(domain, terms, 'buyer', buyerSig)) fail('ACCEPTANCE_INVALID');
      if (verifyEoaAcceptance(domain, terms, 'buyer', sellerSig)) fail('ACCEPTANCE_ROLE_CONFUSION');
      // Acceptance is bound to this chain and this deployment: it must not verify anywhere else.
      if (verifyEoaAcceptance({ ...domain, chainId: '1' }, terms, 'buyer', buyerSig) ||
          verifyEoaAcceptance({ ...domain, verifyingContract: `0x${'11'.repeat(20)}` }, terms, 'buyer', buyerSig)) fail('ACCEPTANCE_NOT_BOUND');
      const onChainRaw = await rpc('eth_call', [{ to: escrow, data: buildTradeIdOf(domain, terms).data }, 'latest']);
      if (typeof onChainRaw !== 'string' || !TX_HASH.test(onChainRaw) || onChainRaw.slice(2).toLowerCase() !== tradeId) fail('TRADE_ID_MISMATCH');
      // A planned trade has never reached the send boundary: its attempt history starts empty, so a failed read before
      // any send (kept as lastError) is never mistaken for an unrecorded legacy broadcast.
      if (!Object.hasOwn(trade, 'attempts')) trade.attempts = {};
      // No log of this fresh tradeId can predate negotiation, so observation starts here instead of at the deployment.
      Object.assign(trade, { status: 'negotiated', terms, privateAgreement: agreement, tradeId, fromBlock: head.number.toString(), acceptance: { seller: hex(sellerSig), buyer: hex(buyerSig) } });
      trade.checks.push('terms pass the app terms review against the registry', 'seller and buyer acceptances verify; not across roles, chains or deployments', 'on-chain tradeIdOf equals the off-chain termsHash');
      await mkdir(resolve(path, '..'), { recursive: true });
      await writeDurable(resolve(path, '..', `${run}.${trade.label}.terms-review.json`), JSON.stringify(document, null, 2) + '\n');
    }

    async function fund(trade) {
      checkFundingWindow(trade.terms.acceptBeforeSeconds, trade.terms.escrowExpirySeconds, String(await chainTime()));
      const call = buildFundNative(domain, trade.terms);
      if (call.tradeId !== trade.tradeId) fail('FUND_CALL_MISMATCH');
      await expectRevert(trade, { ...call, value: (BigInt(call.value) - 1n).toString() }, 'IncorrectDeposit', 'amount control (one wei short)');
      await sendRecorded(trade, 'fund', call);
    }

    async function verifyFunded(trade) {
      const onChain = decodeTrade(await rpc('eth_call', [{ to: escrow, data: buildGetTrade(escrow, trade.tradeId).data }, 'latest']));
      if (!tradeMatchesTerms(onChain, trade.terms)) fail('ESCROW_TERMS_MISMATCH');
      const funded = decodedLogs(await tradeLogs(trade)).find(event => event.kind === 'Funded');
      if (!funded || funded.seller !== seller || funded.buyer !== buyer || funded.token !== ZERO || funded.amount !== trade.terms.amountBaseUnits || funded.deadline !== trade.terms.escrowExpirySeconds) fail('FUNDED_EVENT_MISMATCH');
      // The chain is authoritative for the funding transaction (it also recovers a hash lost in a crash).
      trade.fund = { ...(trade.fund ?? {}), tx: funded.tx, block: funded.block, blockHash: funded.blockHash };
      pushOnce(trade, 'escrow record and Funded event match the signed terms');
      await saveState(path, state);
      if (trade.checks.some(check => check.startsWith('replay: funding the same terms again'))) return;
      // Replay controls run at the funding block: the trade is Funded there and chain time is still before acceptBefore.
      // At a later block AcceptanceExpired, which BasicEscrow checks first, would mask TradeIdUsed and SellerNonceUsed.
      const at = qty(BigInt(funded.block));
      try {
        await expectRevert(trade, buildFundNative(domain, trade.terms), 'TradeIdUsed', 'replay: funding the same terms again', at);
        await expectRevert(trade, buildFundNative(domain, { ...trade.terms, orderId: hex(randomBytes(32)) }), 'SellerNonceUsed', 'replay: new terms reusing the seller nonce', at);
      } catch (error) {
        if (!/^CALL_FAILED_/.test(error?.code ?? '')) throw error;
        pushOnce(trade, 'replay controls not evaluated: the RPC node keeps no state for the funding block');
      }
    }

    async function settle(trade) {
      const deadline = Number(trade.terms.escrowExpirySeconds);
      let now = await chainTime();
      if (trade.label === 'release' && now < deadline - RELEASE_MARGIN_SECONDS) { await sendRecorded(trade, 'release', buildRelease(escrow, trade.tradeId)); return; }
      // A refund trade, or a release trade that missed its release window: only the refund after the deadline can settle it.
      if (trade.label === 'release') pushOnce(trade, 'release window missed (deadline too close or passed): settled by refund after the deadline');
      if (now < deadline) {
        if (!trade.checks.some(check => check.startsWith('expiry control (before deadline)'))) await expectRevert(trade, buildRefund(escrow, trade.tradeId), 'DeadlineNotReached', 'expiry control (before deadline): refund');
        if (!wait) { trade.status = 'awaiting-deadline'; trade.refundableAt = new Date(deadline * 1000).toISOString(); return; }
        const started = now;
        while (now < deadline) {
          if (now - started > maxWaitSeconds) { trade.status = 'awaiting-deadline'; trade.refundableAt = new Date(deadline * 1000).toISOString(); return; }
          log(`${trade.label} trade: waiting for chain time ${deadline} (now ${now})`);
          if (advanceTime) await advanceTime(Math.min(deadline - now + 1, 600)); else await new Promise(done => setTimeout(done, pollSeconds * 1000));
          now = await chainTime();
        }
      }
      await expectRevert(trade, buildRelease(escrow, trade.tradeId), 'DeadlinePassed', 'expiry control (after deadline): release');
      await sendRecorded(trade, 'refund', buildRefund(escrow, trade.tradeId));
    }

    /** Exact balance change across the settlement block; inconclusive (and said so) when other transactions there touch the account. */
    async function balanceCheck(trade, kind, event, receipt) {
      const account = kind === 'Released' ? buyer : seller;
      const label = kind === 'Released' ? 'buyer balance rose by exactly the principal in the release block' : 'seller balance rose by exactly the principal minus the refund fee in the refund block';
      if (trade.checks.includes(label) || trade.checks.some(check => check.startsWith('balance check'))) return;
      const block = BigInt(event.block);
      if (block <= 0n) fail('OBSERVATION_REJECTED');
      // The refund may be triggered by anyone after the deadline; only a sender pays the fee.
      const fee = receipt.from.toLowerCase() === account ? BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice) : 0n;
      let delta;
      try { delta = (await balanceAt(account, block)) - (await balanceAt(account, block - 1n)); }
      catch (error) { if (!/^RPC_ERROR_/.test(error?.code ?? '')) throw error; trade.checks.push('balance check not evaluated: the RPC node keeps no state for the settlement block'); return; }
      if (delta === BigInt(trade.terms.amountBaseUnits) - fee) { trade.checks.push(label); return; }
      const full = await rpc('eth_getBlockByNumber', [qty(block), true]);
      const others = (Array.isArray(full?.transactions) ? full.transactions : []).filter(tx =>
        isPlainRecord(tx) && tx.hash !== event.tx && (
          (typeof tx.from === 'string' && tx.from.toLowerCase() === account) ||
          (typeof tx.to === 'string' && tx.to.toLowerCase() === account)
        ));
      if (others.length === 0) fail(kind === 'Released' ? 'BUYER_NOT_PAID_EXACTLY' : 'SELLER_NOT_REFUNDED_EXACTLY');
      trade.checks.push(`balance check inconclusive: ${others.length} other transaction(s) in the settlement block touch the ${kind === 'Released' ? 'buyer' : 'seller'}; the ${kind} event is the evidence`);
    }

    async function verifySettled(trade, observed) {
      const events = decodedLogs(await tradeLogs(trade));
      const kind = observed === 'released' ? 'Released' : 'Refunded';
      const event = events.find(entry => entry.kind === kind);
      if (!event || event.amount !== trade.terms.amountBaseUnits || event.token !== ZERO) fail(`${kind.toUpperCase()}_EVENT_MISMATCH`);
      if (kind === 'Released' && event.buyer !== buyer) fail('RELEASED_TO_WRONG_BUYER');
      if (kind === 'Refunded' && event.seller !== seller) fail('REFUNDED_TO_WRONG_SELLER');
      if (events.some(entry => entry.kind === 'PayoutDeferred')) fail('PAYOUT_DEFERRED_UNEXPECTEDLY');
      const receipt = await rpc('eth_getTransactionReceipt', [event.tx]);
      if (!isPlainRecord(receipt) || receipt.status !== '0x1' ||
          receipt.transactionHash !== event.tx || receipt.blockHash !== event.blockHash ||
          typeof receipt.blockNumber !== 'string' || !HEX_QUANTITY.test(receipt.blockNumber) ||
          BigInt(receipt.blockNumber).toString() !== event.block ||
          typeof receipt.from !== 'string' || !ADDRESS_ANY.test(receipt.from) ||
          typeof receipt.gasUsed !== 'string' || !HEX_QUANTITY.test(receipt.gasUsed) ||
          typeof receipt.effectiveGasPrice !== 'string' || !HEX_QUANTITY.test(receipt.effectiveGasPrice)) {
        fail('SETTLEMENT_RECEIPT_MISSING');
      }
      trade.settle = {
        kind: kind === 'Released' ? 'release' : 'refund', tx: event.tx, block: event.block, blockHash: event.blockHash,
        fee: (BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice)).toString(), sender: receipt.from.toLowerCase(),
      };
      await balanceCheck(trade, kind, event, receipt);
      if (!trade.checks.includes(`${kind} event pays the right party the exact principal`)) {
        trade.checks.push(`${kind} event pays the right party the exact principal`);
        await expectRevert(trade, buildRelease(escrow, trade.tradeId), 'InvalidState', 'settled trade: release again');
        await expectRevert(trade, buildRefund(escrow, trade.tradeId), 'InvalidState', 'settled trade: refund again');
      }
      trade.status = trade.label === 'release' && kind === 'Refunded' ? 'refunded-after-release-deadline' : observed;
    }

    async function processTrade(trade) {
      // Recorded attempts are the send evidence; a lastError only stands for a possible send when it came from the send
      // boundary, or (legacy state without attempts) when its origin is unknown.
      if (!possiblySent(trade.lastError?.code) || (Object.hasOwn(trade, 'attempts') && trade.lastError.origin !== 'send')) delete trade.lastError;
      let observed, at;
      if (Object.hasOwn(TERMINAL, trade.status)) {
        // Terminal outcomes are re-checked against the chain on every run (a reorg or a wrong earlier read is never final).
        ({ state: observed, at } = await observe(trade));
        if (observed === TERMINAL[trade.status]) return;
        trade.checks.push(`re-observed ${observed} for a trade recorded as ${trade.status}: processing again`);
        trade.status = observed === 'absent' ? 'negotiated' : observed;
      } else {
        if (trade.status === 'planned') { await negotiate(trade); await saveState(path, state); }
        ({ state: observed, at } = await observe(trade));
      }
      if (observed === 'absent') {
        if (Object.keys(attemptHistory(trade)).length > 0) fail('BROADCAST_RECONCILIATION_REQUIRED');
        if (beforeFund) { await beforeFund(trade); ({ state: observed, at } = await observe(trade)); }
      }
      if (observed === 'absent') {
        // Decided from the same block as the absence: once a block at or after acceptBefore shows no funding, none can follow.
        if (at.timestamp >= Number(trade.terms.acceptBeforeSeconds)) { trade.status = 'expired-unfunded'; await saveState(path, state); return; }
        log(`${trade.label} trade: funding`);
        try { await fund(trade); } catch (error) { if (error?.code !== 'SIMULATION_REVERTED') throw error; }
        ({ state: observed } = await observe(trade));
        if (observed === 'absent') fail('FUND_NOT_OBSERVED');
      }
      if (observed === 'funded') {
        await verifyFunded(trade); trade.status = 'funded'; await saveState(path, state);
        if (beforeSettle) await beforeSettle(trade);
        log(`${trade.label} trade: settling`);
        try { await settle(trade); } catch (error) { if (error?.code !== 'SIMULATION_REVERTED') throw error; }
        await saveState(path, state);
        ({ state: observed } = await observe(trade));
      }
      if (observed === 'released' || observed === 'refunded') {
        if (trade.label === 'refund' && observed === 'released') fail('UNEXPECTED_SETTLEMENT');
        await verifyFunded(trade); await verifySettled(trade, observed);
      }
      await saveState(path, state);
    }

    // Each trade is processed on its own: one trade's failure never stops the other from settling.
    for (const trade of state.trades) {
      try { await processTrade(trade); }
      catch (error) {
        const action = error?.[SEND_ACTION];
        trade.lastError = { code: error?.code ?? 'FAILED', at: new Date().toISOString(), ...(action ? { origin: 'send', action } : {}) };
        failures.push(error); await saveState(path, state);
      }
    }

    // Finality of every recorded transaction, re-checked against the canonical chain (Sepolia finalizes ~13-15 min after inclusion).
    const finalizedNumber = async () => {
      const block = await rpc('eth_getBlockByNumber', ['finalized', false]).catch(() => null);
      return isPlainRecord(block) && typeof block.number === 'string' && HEX_QUANTITY.test(block.number) ? BigInt(block.number) : -1n;
    };
    const recorded = state.trades.flatMap(trade => [trade.fund, trade.settle, ...(Array.isArray(trade.failedSends) ? trade.failedSends : [])]).filter(item => item?.tx);
    const canonicalBlocks = () => Promise.all(recorded.map(async item => {
      if (typeof item.tx !== 'string' || !HASH_LOWER.test(item.tx)) return null;
      const receipt = await rpc('eth_getTransactionReceipt', [item.tx]);
      if (!isPlainRecord(receipt) || receipt.transactionHash !== item.tx ||
          typeof receipt.blockNumber !== 'string' || !HEX_QUANTITY.test(receipt.blockNumber) ||
          typeof receipt.blockHash !== 'string' || !HASH_LOWER.test(receipt.blockHash)) return null;
      const blockNum = BigInt(receipt.blockNumber);
      const header = await rpc('eth_getBlockByNumber', [qty(blockNum), false]);
      if (!isPlainRecord(header) || header.hash !== receipt.blockHash ||
          typeof header.number !== 'string' || !HEX_QUANTITY.test(header.number) || BigInt(header.number) !== blockNum) {
        return null;
      }
      if (item.blockHash !== undefined && item.blockHash !== receipt.blockHash) item.reincluded = true;
      item.block = blockNum.toString();
      item.blockHash = receipt.blockHash;
      return blockNum;
    }));
    const settled = (blocks, finalized) => blocks.length > 0 && blocks.every(block => block !== null && block <= finalized);
    let finalized = await finalizedNumber(), blocks = await canonicalBlocks();
    const started = Date.now();
    while (waitFinalized && !settled(blocks, finalized) && Date.now() - started < maxWaitSeconds * 1000) {
      log('waiting for finality');
      await new Promise(done => setTimeout(done, pollSeconds * 1000));
      finalized = await finalizedNumber(); blocks = await canonicalBlocks();
    }
    state.finality = { finalizedBlock: finalized.toString(), allFinalized: settled(blocks, finalized) };
    await saveState(path, state);
  } finally {
    sellerKey.fill(0);
    buyerKey.fill(0);
  }
  if (failures.length > 0) { try { failures[0].statePath = path; } catch { /* the code still reaches the caller */ } throw failures[0]; }
  return { state, path };
}

if (isMain(import.meta.url)) {
  const { values, repeated } = parseSingleOptions({
    options: {
      run: { type: 'string' },
      'deployment-id': { type: 'string', default: CLI_DEFAULT_DEPLOYMENT_ID },
      'amount-wei': { type: 'string' },
      wait: { type: 'boolean' },
      'wait-finalized': { type: 'boolean' },
      'unsigned-registry': { type: 'boolean' },
    },
  });
  try {
    if (repeated) fail('OPTION_REPEATED');
    let amountWei;
    if (values['amount-wei'] !== undefined) {
      if (!POSITIVE_DECIMAL.test(values['amount-wei'])) fail('AMOUNT_INVALID');
      amountWei = BigInt(values['amount-wei']);
      if (amountWei <= 0n || amountWei >= UINT256_LIMIT) fail('AMOUNT_INVALID');
    }
    const { state, path } = await runTrades({
      run: values.run,
      deploymentId: values['deployment-id'],
      requireSignedRegistry: !values['unsigned-registry'],
      ...(amountWei !== undefined ? { amountWei } : {}),
      wait: Boolean(values.wait),
      waitFinalized: Boolean(values['wait-finalized']),
      log: message => console.error(message),
    });
    console.log(JSON.stringify({ ok: true, state: path, trades: state.trades.map(trade => ({ label: trade.label, status: trade.status, tradeId: trade.tradeId, fund: trade.fund?.tx ?? null, settle: trade.settle?.tx ?? null })), finality: state.finality }));
  } catch (error) {
    console.error(JSON.stringify({
      ok: false,
      code: error?.code ?? 'FAILED',
      ...(error?.statePath ? { state: error.statePath } : {}),
      ...(error?.lockPath ? { lock: error.lockPath, hint: error.hint } : {}),
    }));
    process.exitCode = 1;
  }
}
