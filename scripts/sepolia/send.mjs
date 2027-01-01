/**
 * Send one escrow call as the seller through contracts/evm/script/SendCall.s.sol (G25 trade proof). The key is read by
 * Forge from SEPOLIA_SELLER_PRIVATE_KEY (falling back to SEPOLIA_DEPLOYER_PRIVATE_KEY, set here in the child
 * environment only) and the RPC URL from SEPOLIA_RPC_URL via foundry.toml; neither appears in argv or output. The
 * broadcast transaction is checked against the exact call that was requested before its hash is trusted.
 *
 * Gas: BasicEscrow pays out only with gasleft() >= MIN_PAYOUT_GAS (120k), so Forge's own estimate (simulated gas used
 * x 1.3) is too low for release/refund and the transaction reverts on chain. The limit is therefore taken from the
 * node's eth_estimateGas (a binary search that finds the gas at which the call succeeds, as wallets do) plus a margin,
 * and passed to the script, which forwards it as the call's gas.
 *
 * Forge stores the RPC URL (possibly with a provider API key) under contracts/evm/cache/<script>/<chain>; that
 * directory is deleted after every run. Forge runs offline (FOUNDRY_OFFLINE) so trace decoding never sends call data
 * to third-party signature services, and writes its broadcast record to a per-send directory (FOUNDRY_BROADCAST), so
 * a stale record from another run is never read and local proofs never touch the checkout's records.
 *
 * Outcomes. Nothing broadcast: SIMULATION_REVERTED (the node or Forge's simulation reverted; the caller re-observes),
 * FORGE_FAILED (any other Forge failure) or an RPC error code. Something broadcast: success, or TX_REVERTED /
 * RECEIPT_TIMEOUT / BROADCAST_MISMATCH carrying `hash`, so the caller can record what was actually sent. A nonce change
 * without a readable record is BROADCAST_UNCERTAIN. Only SIMULATION_REVERTED may be treated as "nothing happened".
 */
import { execFile } from 'node:child_process';
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { EVM_DIR, forgeEnv, forgeKey, KitError, SEPOLIA, verifiedForgePath } from './lib.mjs';

const run = promisify(execFile);
const RESERVED_ERROR_KEYS = new Set(['name', 'code', 'message', 'stack', '__proto__', 'constructor', 'prototype']);
const SCRIPT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.s\.sol$/;
const ADDRESS_LOWER = /^0x[0-9a-f]{40}$/;
const ADDRESS_ANY = /^0x[0-9a-f]{40}$/i;
const CALL_DATA = /^0x(?:[0-9a-f]{2})*$/i;
const HASH_LOWER = /^0x[0-9a-f]{64}$/;
const HEX_QUANTITY = /^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/i;
const DECIMAL_UINT = /^(?:0|[1-9][0-9]{0,77})$/;

export class SendError extends Error {
  constructor(code, details = {}) {
    super(code);
    this.name = 'SendError';
    this.code = code;
    if (details !== null && typeof details === 'object' && !Array.isArray(details)) {
      for (const key of Object.keys(details)) {
        if (!RESERVED_ERROR_KEYS.has(key)) {
          Object.defineProperty(this, key, { value: details[key], enumerable: true, writable: true, configurable: true });
        }
      }
    }
  }
}
const fail = (code, details) => { throw new SendError(code, details); };

function assertScriptName(script) {
  if (typeof script !== 'string' || !SCRIPT_NAME.test(script)) fail('SCRIPT_NAME_INVALID');
  return script;
}

function parseNonNegativeQuantity(value, errorCode, details) {
  if (typeof value === 'bigint') {
    if (value < 0n) fail(errorCode, details);
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) fail(errorCode, details);
    return BigInt(value);
  }
  if (typeof value === 'string') {
    if (HEX_QUANTITY.test(value) || DECIMAL_UINT.test(value)) return BigInt(value);
  }
  return fail(errorCode, details);
}

function parseStrictHexQuantity(value, errorCode, details) {
  if (typeof value !== 'string' || !HEX_QUANTITY.test(value)) fail(errorCode, details);
  return BigInt(value);
}

/** The seller key in the form Forge reads (0x-prefixed); wallets often export it without the prefix. */
export function sellerKeyEnv(env) {
  return forgeKey(env?.SEPOLIA_SELLER_PRIVATE_KEY || env?.SEPOLIA_DEPLOYER_PRIVATE_KEY) ?? fail('SELLER_KEY_MISSING');
}

/** Removes Forge's per-run "sensitive values" cache (it holds the RPC URL) for one script on this chain. */
export async function clearForgeCache(script) {
  assertScriptName(script);
  const cacheRoot = resolve(EVM_DIR, 'cache');
  const target = resolve(cacheRoot, script, SEPOLIA.chainId.toString());
  if (!target.startsWith(cacheRoot + sep)) fail('SCRIPT_NAME_INVALID');
  await rm(target, { recursive: true, force: true });
}

/** The transactions Forge recorded for `script` under `dir`, or [] when it wrote no record. */
export async function recordedTransactions(dir, script) {
  assertScriptName(script);
  if (typeof dir !== 'string' || dir.length === 0) fail('BROADCAST_UNREADABLE');
  const baseDir = resolve(dir);
  const target = resolve(baseDir, script, SEPOLIA.chainId.toString(), 'run-latest.json');
  if (!target.startsWith(baseDir + sep)) fail('SCRIPT_NAME_INVALID');
  let info;
  try { info = await lstat(target); }
  catch (error) {
    if (error?.code === 'ENOENT') return [];
    fail('BROADCAST_UNREADABLE');
  }
  if (info.isSymbolicLink() || !info.isFile()) fail('BROADCAST_UNREADABLE');
  let record;
  try { record = JSON.parse(await readFile(target, 'utf8')); }
  catch { fail('BROADCAST_UNREADABLE'); }
  return record !== null && typeof record === 'object' && !Array.isArray(record) && Array.isArray(record.transactions)
    ? record.transactions
    : fail('BROADCAST_UNREADABLE');
}

async function receiptOf(rpc, hash, pollMs, maxPolls) {
  for (let attempt = 0; attempt < maxPolls; attempt++) {
    const receipt = await rpc('eth_getTransactionReceipt', [hash]);
    if (receipt) return receipt;
    await new Promise(done => setTimeout(done, pollMs));
  }
  return fail('RECEIPT_TIMEOUT', { hash });
}

/**
 * Broadcasts `call` ({to, data, value}) from the seller and waits for its receipt. `broadcastDir` keeps Forge's record
 * (tests inspect it); by default a temporary directory is used and removed.
 */
export async function sendAsSeller({ env, rpc, call, seller, pollMs = 3000, maxPolls = 200, broadcastDir }) {
  if (typeof seller !== 'string' || !ADDRESS_LOWER.test(seller)) fail('CALL_INVALID');
  if (call === null || typeof call !== 'object' || Array.isArray(call)) fail('CALL_INVALID');
  if (typeof call.to !== 'string' || !ADDRESS_ANY.test(call.to) || typeof call.data !== 'string' || !CALL_DATA.test(call.data)) {
    fail('CALL_INVALID');
  }
  const callValue = parseNonNegativeQuantity(call.value, 'CALL_INVALID');
  if (typeof pollMs !== 'number' || !Number.isFinite(pollMs) || pollMs < 0 || !Number.isSafeInteger(maxPolls) || maxPolls < 1) {
    fail('SEND_OPTION_INVALID');
  }
  let estimateRaw;
  try {
    estimateRaw = await rpc('eth_estimateGas', [{ from: seller, to: call.to, data: call.data, value: `0x${callValue.toString(16)}` }]);
  } catch (error) {
    if (error?.code === 'RPC_ERROR_3') fail('SIMULATION_REVERTED');
    throw error; // JSON-RPC 3 = execution reverted
  }
  const estimate = parseStrictHexQuantity(estimateRaw, 'GAS_ESTIMATE_INVALID');
  if (estimate <= 0n) fail('GAS_ESTIMATE_INVALID');
  const gas = estimate + estimate / 5n + 10_000n;
  if (gas > 2_000_000n) fail('GAS_LIMIT_UNREASONABLE');
  const forgePath = await verifiedForgePath(env);
  const sellerKey = sellerKeyEnv(env);
  const dir = broadcastDir ?? await mkdtemp(resolve(tmpdir(), 'p2p-sepolia-send-'));
  const childEnv = forgeEnv(env, {
    SEPOLIA_SELLER_PRIVATE_KEY: sellerKey,
    FOUNDRY_OFFLINE: 'true',
    FOUNDRY_BROADCAST: dir,
    CALL_TO: call.to,
    CALL_DATA: call.data,
    CALL_VALUE: callValue.toString(),
    CALL_GAS: gas.toString(),
  });
  try {
    const nonceBefore = parseStrictHexQuantity(await rpc('eth_getTransactionCount', [seller, 'pending']), 'RPC_MALFORMED');
    // Recheck after the asynchronous RPC read, before handing any key to Forge.
    if (await verifiedForgePath(env) !== forgePath) throw new KitError('TOOLCHAIN_MISMATCH');
    let forgeFailure;
    try {
      await run(forgePath, ['script', 'script/SendCall.s.sol:SendCall', '--rpc-url', 'sepolia', '--broadcast'], { cwd: EVM_DIR, env: childEnv, maxBuffer: 16 * 1024 * 1024 });
    } catch (error) { forgeFailure = `${error?.stdout ?? ''}\n${error?.stderr ?? ''}`; } // Forge output may echo RPC details: matched, never relayed
    finally {
      childEnv.SEPOLIA_SELLER_PRIVATE_KEY = '';
      await clearForgeCache('SendCall.s.sol');
    }
    const sent = await recordedTransactions(dir, 'SendCall.s.sol');
    if (sent.length === 0) {
      // No record: before reporting "nothing sent", make sure no transaction left this account.
      const nonceAfter = parseStrictHexQuantity(await rpc('eth_getTransactionCount', [seller, 'pending']), 'BROADCAST_UNCERTAIN');
      if (nonceAfter !== nonceBefore) fail('BROADCAST_UNCERTAIN');
      fail(forgeFailure === undefined ? 'BROADCAST_UNREADABLE' : /script failed: CallReverted\(/.test(forgeFailure) ? 'SIMULATION_REVERTED' : 'FORGE_FAILED');
    }
    if (sent.length !== 1) fail('BROADCAST_UNREADABLE');
    const tx = sent[0];
    if (tx === null || typeof tx !== 'object' || Array.isArray(tx)) fail('BROADCAST_UNREADABLE');
    const body = tx.transaction !== null && typeof tx.transaction === 'object' && !Array.isArray(tx.transaction) ? tx.transaction : {};
    if (typeof tx.hash !== 'string' || !HASH_LOWER.test(tx.hash)) fail('BROADCAST_UNREADABLE');
    // The transaction Forge broadcast must be exactly the requested call from the seller.
    const bodyFrom = typeof body.from === 'string' ? body.from.toLowerCase() : '';
    const bodyTo = typeof body.to === 'string' ? body.to.toLowerCase() : '';
    const rawInput = body.input !== undefined && body.input !== null ? body.input : body.data;
    const bodyInput = typeof rawInput === 'string' ? rawInput : '';
    const bodyValue = parseNonNegativeQuantity(body.value ?? '0x0', 'BROADCAST_MISMATCH', { hash: tx.hash });
    const bodyGas = parseNonNegativeQuantity(body.gas ?? '0x0', 'BROADCAST_MISMATCH', { hash: tx.hash });
    if (bodyFrom !== seller || bodyTo !== call.to.toLowerCase() || bodyInput.toLowerCase() !== call.data.toLowerCase() ||
        bodyValue !== callValue || bodyGas < gas) {
      fail('BROADCAST_MISMATCH', { hash: tx.hash });
    }
    const receipt = await receiptOf(rpc, tx.hash, pollMs, maxPolls);
    if (receipt === null || typeof receipt !== 'object' || Array.isArray(receipt) ||
        receipt.transactionHash !== tx.hash || typeof receipt.blockHash !== 'string' || !HASH_LOWER.test(receipt.blockHash) ||
        (receipt.status !== '0x1' && receipt.status !== '0x0')) {
      fail('RECEIPT_INVALID', { hash: tx.hash });
    }
    const block = parseStrictHexQuantity(receipt.blockNumber, 'RECEIPT_INVALID', { hash: tx.hash });
    const gasUsed = parseStrictHexQuantity(receipt.gasUsed, 'RECEIPT_INVALID', { hash: tx.hash });
    const effectiveGasPrice = parseStrictHexQuantity(receipt.effectiveGasPrice, 'RECEIPT_INVALID', { hash: tx.hash });
    const result = { hash: tx.hash, block, blockHash: receipt.blockHash, fee: gasUsed * effectiveGasPrice };
    if (receipt.status !== '0x1') fail('TX_REVERTED', result);
    return result;
  } finally {
    childEnv.SEPOLIA_SELLER_PRIVATE_KEY = '';
    if (!broadcastDir) await rm(dir, { recursive: true, force: true });
  }
}
