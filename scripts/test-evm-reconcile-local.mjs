#!/usr/bin/env node
/**
 * LOCAL/TEST G12 reconciliation evidence against a real BasicEscrow on a private anvil (loopback, dev accounts,
 * no real funds). The submit path is packages/domain/src/tx-lifecycle.ts with the EIP-1193 reader and calldata from
 * packages/wallet/src/evm-submit.ts; the journal is the encrypted G02 vault over a file-backed store, so it survives
 * a real process kill. Cases:
 *   1. unknown outcome: a child "client" process records send-started, its wallet broadcasts, and the child is
 *      SIGKILLed before the hash returns; a fresh process reconciles to confirmed and then finalized.
 *   2. replaced: a higher-gas same-nonce transaction from the same dev account replaces the pending fund; the
 *      intent reconciles to replaced and an explicit successor at the next nonce confirms.
 *   3. dropped twice: a same-nonce successor confirms after two expired attempts. The seller can still release.
 *   4. Anvil consumes the nonce and funds the escrow. Hiding that receipt must keep the intent pending.
 *      Restoring the receipt allows finalization, then a separate release pays the buyer.
 *   5. A rejecting receiver defers payout. A withdrawal and a second trade change its shared credit
 *      without changing either trade's finalized settlement evidence.
 *   6. A finalized receipt disappears on an alternate chain. A read-only observer loses terminal verification,
 *      and fresh clients durably reconcile the original journal to reorged without sending.
 *   7. Early refund, late release and late fund revert. An explicit timeout refund succeeds.
 * DATA01 retention checks exercise read-only native reconciliation and delete only reviewed copies. The payout
 * authority is test-only. A zero aggregate and finalized terminal escrow are required for the test closure, while
 * a nonzero aggregate alone cannot attribute outstanding credit to a particular trade. A second, deliberately
 * permissive closure isolates the product's own refusal of deletion on non-terminal escrows.
 * Run: npm run test:evm:reconcile  (needs Foundry in ~/.foundry/bin or on PATH).
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { checkToolchain, forgeEnv, rpcClient } from './sepolia/lib.mjs';
import { settlementView } from '../apps/web/src/localnet/settlement.ts';
import { EvmChainReader } from '../packages/chain-evm/localnet.ts';
import { RegistryService } from '../packages/domain/index.ts';
import { decodeIntentPayload } from '../packages/schemas/index.ts';
import { EncryptedVaultService } from '../packages/storage/src/vault-service.ts';
import { JournalNativeRetentionAuthority, RETENTION_REVIEW_AGE_MS, RetentionService } from '../packages/storage/src/retention-service.ts';
import { VaultStorageError } from '../packages/storage/src/idb-vault-store.ts';
import { createLifecycleJournal } from '../packages/domain/src/intent-journal.ts';
import { createEvmTxLifecycle, evmFinalityPolicy } from '../packages/domain/src/tx-lifecycle.ts';
import {
  buildGetTrade, buildPendingWithdrawals, buildSetAccept, buildWithdraw, decodeEscrowLog, decodeTrade, tradeMatchesTerms,
} from '../packages/wallet/src/evm-escrow.ts';
import { createEip1193ChainReader, escrowCallFor } from '../packages/wallet/src/evm-submit.ts';
import { evmTermsHash, keccak256 } from '../packages/wallet/src/evm-terms.ts';

const run = promisify(execFile);
const FOUNDRY = process.env.FOUNDRY_BIN ?? `${homedir()}/.foundry/bin`;
const ANVIL = existsSync(`${FOUNDRY}/anvil`) ? `${FOUNDRY}/anvil` : 'anvil';
const EVM_DIR = fileURLToPath(new URL('../contracts/evm/', import.meta.url));
const ENV = { ...process.env, PATH: `${FOUNDRY}:${process.env.PATH ?? ''}` };
// Anvil's documented deterministic development accounts (public, worthless): 0 seller, 1 buyer, 2 third party.
const SELLER_KEY = 'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const PASS = 'local reconcile fixture passphrase';
const POLICY = evmFinalityPolicy({ chain: 'evm', finality: { kind: 'evm-finalized-tag' } }, 2, 3);

/** File-backed G02 envelope store: atomic rename + fsync, so a SIGKILLed writer leaves the last committed envelope. */
class FileStore {
  /** Committed envelope writes through this instance (evidence that a review or reconciliation wrote nothing). */
  writes = 0;
  constructor(path) { this.path = path; }
  #load() { return existsSync(this.path) ? JSON.parse(readFileSync(this.path, 'utf8')) : {}; }
  #save(rows) {
    const temp = `${this.path}.tmp`, fd = openSync(temp, 'w');
    try { writeSync(fd, JSON.stringify(rows)); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temp, this.path);
    this.writes++;
  }
  async get(id) { return this.#load()[id]; }
  async listProfileIds() { return Object.keys(this.#load()); }
  async add(row, options) {
    options?.assertCurrent?.();
    const rows = this.#load(); if (rows[row.profileId]) throw new VaultStorageError('ALREADY_EXISTS');
    rows[row.profileId] = row; this.#save(rows);
  }
  async compareAndSwap(expected, next, options) {
    options?.assertCurrent?.();
    if (options?.signal?.aborted) throw new VaultStorageError('CANCELLED');
    const rows = this.#load();
    if (JSON.stringify(rows[expected.profileId]) !== JSON.stringify(expected)) throw new VaultStorageError('CONFLICT');
    rows[next.profileId] = next; this.#save(rows);
  }
  async addWithSource() { throw new VaultStorageError('STORAGE_UNAVAILABLE'); }
  subscribeInvalidation() { return () => undefined; }
}

let rpcUrl, rpc;
function connect(port) {
  assert.ok(Number.isSafeInteger(port) && port > 0 && port <= 65535, 'local Anvil port required');
  rpcUrl = `http://127.0.0.1:${port}`;
  rpc = rpcClient(rpcUrl, { timeoutMs: 5000 });
}
/** EIP-1193 request over the anvil node. Anvil's dev accounts are unlocked, so this is the "wallet" too. */
const request = ({ method, params }) => rpc(method, params ?? []);

/** Suppress exactly one receipt in the reader while keeping native nonce, block and state reads intact. */
function receiptOmission(hash) {
  const control = {
    hash,
    hidden: null,
    async read(args) {
      const result = await request(args);
      if (args.method !== 'eth_getTransactionReceipt' || args.params[0] !== control.hash) return result;
      control.hidden = result;
      return null;
    },
    assertHidden() {
      assert.deepEqual([control.hidden?.transactionHash, control.hidden?.status], [control.hash, '0x1']);
    },
  };
  return control;
}

/** Journal view of a vault that refuses every mutation; the journal's empty freshness commit still runs. */
const readOnlyVault = vault => Object.freeze({
  read: vault.read.bind(vault), list: vault.list.bind(vault), captureSession: vault.captureSession.bind(vault),
  commit: (sessionId, revision, mutations, signal, assertCurrent) => mutations.length
    ? Promise.resolve({ ok: false, error: { code: 'CONFLICT', retryable: false, message: 'Read-only retention review.' } })
    : vault.commit(sessionId, revision, [], signal, assertCurrent),
});
/**
 * One "process": an unlocked vault session, lifecycle journal and lifecycle over the shared file store. A read-only
 * client's journal can never persist a transition (retention review must not write reconciliation results).
 */
async function openClient(storePath, profileId, escrow, wallet = request, readOnly = false, readRequest = request) {
  const nativeUrl = rpcUrl;
  let closed = false;
  const store = new FileStore(storePath);
  const vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
  const unlocked = await vault.unlock(profileId, PASS);
  assert.equal(unlocked.ok, true, 'vault unlocks');
  const journal = createLifecycleJournal({ vault: readOnly ? readOnlyVault(vault) : vault, session: unlocked.value,
    validateCanonical: () => ({ ok: true, value: undefined }) });
  const base = createEip1193ChainReader({ request: readRequest, escrow });
  const reader = process.env.DEBUG_RECONCILE ? Object.fromEntries(Object.entries(base).map(([name, fn]) => [name, async (...args) => { const r = await fn(...args); console.error('READ', name, JSON.stringify(args.filter(a => !(a instanceof AbortSignal) && !(a?.signal))), JSON.stringify(r)); return r; }])) : base;
  const life = createEvmTxLifecycle({ journal, reader, wallet, policy: POLICY });
  const [account] = await rpc('eth_accounts');
  await life.walletChanged({ account: account.toLowerCase(), chainId: String(BigInt(await rpc('eth_chainId'))), generation: 1 });
  return { store, vault, journal, life, session: unlocked.value, nativeSourceCurrent: () => !closed && rpcUrl === nativeUrl,
    close() { closed = true; life.dispose(); journal.dispose(); vault.dispose(); } };
}
const val = (result, label) => { assert.equal(result.ok, true, `${label}: ${JSON.stringify(result)}`); return result.value; };
/**
 * Test-only NativePayoutClosureAuthority (none ships in product code). Its identity-bound lease is minted only from
 * actual ABI reads at one finalized canonical anchor (EIP-1898 block hash); no receipt, status label or JSON grants
 * it. pendingWithdrawals(recipient, asset) aggregates every trade paying that recipient, so the lease needs this
 * trade terminal AND a zero aggregate at the same anchor: credit only leaves the bucket through a successful withdraw
 * to the fixed recipient. A non-zero aggregate withholds the lease; it is not read as this trade being unpaid.
 * With readChain false it is the isolation control: the same exact-scope, session-bound lease minted with no
 * native read at all, so it grants whatever the escrow state is and only the product's own gates can refuse.
 */
function payoutClosureFor(client, domain, terms, { readChain = true } = {}) {
  const stableDomain = Object.freeze({ ...domain }), stableTerms = Object.freeze({ ...terms });
  const tradeId = evmTermsHash(stableDomain, stableTerms);
  return {
    async reviewPayoutClosure(scope, intents, signal) {
      let disposed = false, revoked = false;
      const started = performance.now();
      const lease = val(client.vault.captureSession(client.session, () => { revoked = true; }), 'capture native payout scope');
      const current = () => {
        const session = lease.current();
        return !disposed && !revoked && !signal.aborted && client.nativeSourceCurrent() && !!session && session.profileId === scope.profileId &&
          session.revision === scope.revision && performance.now() - started < 30_000;
      };
      const guard = () => { if (!current()) throw new Error('Native payout closure unavailable.'); };
      const dispose = () => { if (disposed) return; disposed = true; lease.dispose(); };
      try {
        guard();
        if (!Object.isFrozen(intents) || intents.some(intent => intent.binding.chain !== 'evm' || intent.binding.tradeId !== tradeId ||
          intent.binding.networkId !== stableTerms.networkId || intent.binding.deploymentId !== stableTerms.deploymentId)) {
          throw new Error('Native payout binding unavailable.');
        }
        if (!readChain) return Object.freeze({ scope, intents, current, dispose });
        const head = await rpc('eth_getBlockByNumber', ['finalized', false]); guard();
        const anchor = { blockHash: head.hash, requireCanonical: true };
        const getTrade = buildGetTrade(stableDomain.verifyingContract, tradeId);
        const trade = decodeTrade(await rpc('eth_call', [{ to: getTrade.to, data: getTrade.data }, anchor])); guard();
        if (!['released', 'refunded'].includes(trade.state) || !tradeMatchesTerms(trade, stableTerms)) {
          throw new Error('Native escrow is not terminal.');
        }
        const recipient = trade.state === 'released' ? stableTerms.buyer : stableTerms.seller;
        const credit = buildPendingWithdrawals(stableDomain.verifyingContract, recipient, stableTerms.asset);
        const aggregate = await rpc('eth_call', [{ to: credit.to, data: credit.data }, anchor]); guard();
        if (!/^0x[0-9a-f]{64}$/.test(aggregate) || BigInt(aggregate) !== 0n) throw new Error('Recipient credit is not closed.');
        const repeated = await rpc('eth_getBlockByNumber', [head.number, false]); guard();
        if (repeated?.hash !== head.hash || repeated.number !== head.number) throw new Error('Native payout anchor changed.');
        return Object.freeze({ scope, intents, current, dispose });
      } catch (error) { dispose(); throw error; }
    },
  };
}
/**
 * Exact copies of one trade's encrypted journal records (only the listed intents when intentIds is given) in a new,
 * distinct profile; the source is never written.
 */
async function copyTradeJournal(client, storePath, tradeId, intentIds) {
  const records = val(await client.vault.list(client.session.sessionId), 'source journal snapshot')
    .filter(record => record.kind === 'journal' && decodeIntentPayload(record.payload).binding.tradeId === tradeId &&
      (intentIds === undefined || intentIds.includes(decodeIntentPayload(record.payload).intentId)));
  const copier = new EncryptedVaultService(new FileStore(storePath), crypto, { lifecycle: false });
  try {
    const fresh = val(await copier.create(PASS), 'create distinct retention profile');
    val(await copier.commit(fresh.sessionId, fresh.revision, records.map(record => ({ op: 'put', record }))), 'copy journal records');
    return { profileId: fresh.profileId, records };
  } finally { copier.dispose(); }
}
/** The product retention pair over one client; without a payout closure it is the old journal-only construction. */
const retentionFor = (client, payoutClosure) => {
  const authority = new JournalNativeRetentionAuthority({
    vault: client.vault, session: client.session, journal: client.journal, reconciler: client.life,
    ...(payoutClosure ? { payoutClosure } : {}), currentScope: client.nativeSourceCurrent, maxAgeMs: 30_000 });
  const retention = new RetentionService(client.vault, client.session, authority);
  return { retention, dispose() { retention.dispose(); authority.dispose(); } };
};
const consentFor = plan => ({ version: 1, expectedRevision: plan.revision, consentRevision: plan.revision, reviewed: true, logicalOnly: true,
  backupAndRemoteLimitsAcknowledged: true });
const refused = (result, label) => assert.deepEqual([result.ok, result.error?.code], [false, 'NATIVE_PROOF_REQUIRED'], label);

// ---------- child mode: the client that is killed after send-started ----------
if (process.argv[2] === '--client') {
  const config = JSON.parse(process.argv[3]);
  connect(config.port);
  assert.equal(await rpc('eth_chainId'), '0x7a69', 'child client uses the local development chain');
  const wallet = async args => {
    if (args.method !== 'eth_sendTransaction') return request(args);
    await request(args); // the wallet broadcasts ...
    process.stdout.write('BROADCAST\n'); // ... and the client dies before the hash reaches the journal
    setInterval(() => undefined, 1000); // stay alive until the parent's SIGKILL
    return new Promise(() => {});
  };
  const client = await openClient(config.storePath, config.profileId, config.escrow, wallet);
  const prepared = val(await client.life.prepare(config.input), 'child prepare');
  process.stdout.write(`PREPARED ${prepared.intentId}\n`);
  await client.life.submit(prepared);
  process.exit(3); // unreachable: the parent kills this process first
}

// ---------- parent ----------
async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}
async function deploy(contract, args) {
  const { stdout } = await run('forge', ['create', contract, '--rpc-url', rpcUrl, '--private-key', `0x${SELLER_KEY}`, '--broadcast', '--json', ...(args ? ['--constructor-args', ...args] : [])],
    { cwd: EVM_DIR, env: forgeEnv(ENV, { FOUNDRY_OFFLINE: 'true' }), timeout: 30000, killSignal: 'SIGKILL', maxBuffer: 1 << 24 });
  return JSON.parse(stdout.slice(stdout.indexOf('{'))).deployedTo.toLowerCase();
}
const mine = (blocks = 1) => rpc('anvil_mine', [`0x${blocks.toString(16)}`]);
const sha = label => createHash('sha256').update(label).digest('hex');
/** Pin the layout and runtime to the local Forge build, independently of the RPC's code response. */
async function settlementReader(escrow, token) {
  const document = JSON.parse(readFileSync(new URL('../packages/domain/test/fixtures/local-evm-scenario/registry.json', import.meta.url)));
  const network = document.networks[0], deployment = network.deployments[0];
  const artifact = JSON.parse(readFileSync(join(EVM_DIR, 'out/BasicEscrow.sol/BasicEscrow.json')));
  const runtime = Buffer.from(keccak256(Buffer.from(artifact.deployedBytecode.object.slice(2), 'hex'))).toString('hex');
  network.genesisHash = (await rpc('eth_getBlockByNumber', ['0x0', false])).hash;
  network.endpoints[0].url = `${rpcUrl}/`;
  Object.assign(network.assets.find(asset => asset.kind === 'erc20'), { address: token, decimals: 18 });
  deployment.address = escrow;
  deployment.artifactSha256 = sha(Buffer.from(artifact.bytecode.object.slice(2), 'hex'));
  deployment.runtime.keccak256 = runtime;
  const registry = new RegistryService(), bytes = new TextEncoder().encode(JSON.stringify(document));
  val(await registry.load(bytes, sha(bytes)), 'local settlement registry');
  const reads = new Set(['eth_chainId', 'eth_getBlockByNumber', 'eth_getCode', 'eth_call', 'eth_getTransactionByHash', 'eth_getTransactionReceipt']);
  return new EvmChainReader({ registry, escrowLayouts: { [runtime]: 'canonical-get-trade-v1' },
    rpc: { request(input) { assert.ok(reads.has(input.method), 'settlement inspection is read-only'); return request(input); } } });
}
let counter = 0;
async function makeTerms(domain, seller, buyer, amount) {
  const label = `reconcile-${++counter}`, now = Number(BigInt((await rpc('eth_getBlockByNumber', ['latest', false])).timestamp));
  return { orderId: Buffer.from(keccak256(new TextEncoder().encode(`${label}-order`))).toString('hex'), revision: '1', networkId: 'local-evm', deploymentId: 'escrow-local-v1',
    seller, buyer, assetKind: 'native', asset: `0x${'0'.repeat(40)}`, amountBaseUnits: String(amount), privateAgreementHash: sha(`${label}-private`),
    capabilitiesHash: sha(`${label}-caps`), sellerNonce: Buffer.from(keccak256(new TextEncoder().encode(`${label}-nonce`))).toString('hex'),
    acceptBeforeSeconds: String(now + 3600), escrowExpirySeconds: String(now + 7200) };
}
const results = [];
const pass = name => { results.push(name); console.log(`ok - ${name}`); };
async function reconcileUntil(life, intentId, wanted, label, maxBlocks = 80) {
  for (let mined = 0; ; mined++) {
    const result = val(await life.reconcile(intentId), label);
    if (result.outcome === wanted) return result;
    assert.ok(mined < maxBlocks, `${label}: still ${result.outcome} after ${mined} blocks`);
    await mine();
  }
}

let anvil, workDir;
async function main() {
  await checkToolchain(ENV);
  const port = await freePort();
  connect(port);
  // One slot per epoch keeps anvil's `finalized` tag a few blocks behind `latest`.
  anvil = spawn(ANVIL, ['--host', '127.0.0.1', '--port', String(port), '--silent', '--chain-id', '31337', '--slots-in-an-epoch', '1'], { env: forgeEnv(ENV), stdio: ['ignore', 'ignore', 'inherit'] });
  anvil.once('error', error => { throw error; });
  for (let attempt = 0; ; attempt++) {
    try { await rpc('eth_chainId'); break; } catch (error) { if (attempt > 100) throw error; await new Promise(resolve => setTimeout(resolve, 100)); }
  }
  assert.equal(await rpc('eth_chainId'), '0x7a69', 'local development chain');
  const [seller, buyer, third] = (await rpc('eth_accounts')).map(account => account.toLowerCase());
  const token = await deploy('test/mocks/Mocks.sol:MockERC20', ['Test USD', 'TUSD']);
  const escrow = await deploy('src/BasicEscrow.sol:BasicEscrow', [`[${token}]`]);
  // Rejects native payments until setAccept(true): a release to it is terminal but defers the payout (case 5).
  const receiver = await deploy('test/mocks/Mocks.sol:RevertingReceiver');
  const domain = { chainId: '31337', verifyingContract: escrow };
  const bindingOf = tradeId => ({ chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-local-v1', tradeId });
  const fundInput = terms => { const tradeId = evmTermsHash(domain, terms), { call, expectedEscrowState } = escrowCallFor({ action: 'fund', domain, terms });
    return { binding: bindingOf(tradeId), action: 'fund', expectedEscrowState, call }; };
  await rpc('evm_setAutomine', [false]); // transactions now wait in the pool until this script mines
  workDir = mkdtempSync(join(tmpdir(), 'g12-reconcile-'));
  const storePath = join(workDir, 'vault.json');
  const creator = new EncryptedVaultService(new FileStore(storePath), crypto, { lifecycle: false });
  const profileId = val(await creator.create(PASS), 'create vault').profileId;
  creator.dispose();
  pass('deployed BasicEscrow on private anvil (chain 31337, loopback); automine off; file-backed encrypted journal');

  // A fresh read-only client reviews a distinct-profile copy of exactly these intents under the exact-scope
  // granting closure (no native read), so the refusal is the product's, not the closure's.
  const refusedCopy = async (client, reviewTerms, intentIds, label) => {
    const copy = await copyTradeJournal(client, storePath, evmTermsHash(domain, reviewTerms), intentIds);
    assert.deepEqual(copy.records.map(record => decodeIntentPayload(record.payload).intentId).sort(), [...intentIds].sort(),
      `${label}: exactly these intents are copied`);
    const reviewWallet = [];
    const reviewer = await openClient(storePath, copy.profileId, escrow, args => { reviewWallet.push(args.method); return request(args); }, true);
    try {
      const revision = reviewer.journal.currentRevision(), writes = reviewer.store.writes, envelope = await reviewer.store.get(copy.profileId);
      const sourceEnvelope = await client.store.get(client.session.profileId), nonce = await rpc('eth_getTransactionCount', [seller, 'pending']);
      const { retention, dispose } = retentionFor(reviewer, payoutClosureFor(reviewer, domain, reviewTerms, { readChain: false }));
      try {
        refused(await retention.reviewRetention(Date.now() + RETENTION_REVIEW_AGE_MS), `exact-scope granting closure: ${label} is not deletable`);
      } finally { dispose(); }
      assert.equal(reviewer.journal.currentRevision(), revision, `${label}: the rejected review writes no journal marker`);
      assert.equal(reviewer.store.writes, writes, `${label}: the rejected review writes no envelope`);
      assert.deepEqual(await reviewer.store.get(copy.profileId), envelope, `${label}: the stored copy envelope is unchanged`);
      assert.equal(val(await reviewer.vault.list(reviewer.session.sessionId), `${label} retained copy`).length, intentIds.length,
        `${label}: nothing was deleted`);
      assert.deepEqual(await client.store.get(client.session.profileId), sourceEnvelope, `${label}: the source envelope is unchanged`);
      assert.equal(await rpc('eth_getTransactionCount', [seller, 'pending']), nonce, `${label}: the rejected review cannot send`);
      assert.deepEqual(reviewWallet, [], `${label}: the review never calls the wallet`);
    } finally { reviewer.close(); }
  };

  // ---- 1. unknown outcome: kill the client after send-started ----
  {
    const terms = await makeTerms(domain, seller, buyer, 10n ** 17n), input = fundInput(terms);
    const child = spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), '--client', JSON.stringify({ port, storePath, profileId, escrow, input })],
      { env: forgeEnv(ENV), stdio: ['ignore', 'pipe', 'inherit'], timeout: 30000, killSignal: 'SIGKILL' });
    let output = '';
    const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
    await new Promise((resolve, reject) => {
      child.stdout.on('data', chunk => { output += chunk; if (output.includes('BROADCAST')) { child.kill('SIGKILL'); resolve(); } });
      child.once('exit', () => (output.includes('BROADCAST') ? resolve() : reject(new Error(`client exited early: ${output}`))));
    });
    assert.equal((await exited).signal, 'SIGKILL', 'client was killed');
    const intentId = /PREPARED (\S+)/.exec(output)[1];
    assert.ok(Object.keys((await rpc('txpool_content')).pending).some(key => key.toLowerCase() === seller), 'the broadcast is in the pool');
    const client = await openClient(storePath, profileId, escrow);
    const recovered = val(await client.life.recover(), 'recover');
    assert.deepEqual(recovered.map(intent => [intent.intentId, intent.state, intent.submission.hash]), [[intentId, 'broadcast-unknown', null]], 'durable send-started, hash never recorded');
    assert.equal(val(await client.life.reconcile(intentId), 'reconcile').outcome, 'pending', 'in the pool: still pending, never resent');
    const before = BigInt(await rpc('eth_getTransactionCount', [seller, 'pending']));
    await mine();
    const confirmed = await reconcileUntil(client.life, intentId, 'confirmed', 'unknown outcome');
    assert.deepEqual([confirmed.evidence, confirmed.intent.state, confirmed.escrowState], ['escrow-effect', 'confirmed', 'funded']);
    const finalized = await reconcileUntil(client.life, intentId, 'finalized', 'unknown outcome finality');
    assert.deepEqual([finalized.evidence, finalized.intent.state, finalized.intent.submission.hash, finalized.escrowState],
      ['escrow-effect', 'finalized', null, 'funded'], 'finalized from the escrow effect; no hash, so no receipt');
    assert.equal(BigInt(await rpc('eth_getTransactionCount', [seller, 'latest'])), before, 'exactly one transaction was ever sent');
    pass('unknown outcome: client SIGKILLed after send-started and broadcast; fresh process reconciles confirmed -> finalized without resending');
    client.close();
    // DATA01: a hashless fund finalized from the escrow effect is not payout closure while the native escrow is
    // still funded. JournalRetentionOptions (retention-service.ts) requires a read-only vault for the review's
    // reconciliation, so a fresh read-only client reviews this profile.
    const reviewWallet = [];
    const reviewer = await openClient(storePath, profileId, escrow, args => { reviewWallet.push(args.method); return request(args); }, true);
    try {
      const revision = reviewer.journal.currentRevision(), writes = reviewer.store.writes, envelope = await reviewer.store.get(profileId);
      // The second closure grants this exact trade scope without reading the escrow, so there the refusal comes from
      // JournalNativeRetentionAuthority, not from the closure (which of its checks refuses is not observable here).
      for (const [closure, label] of [[payoutClosureFor(reviewer, domain, terms), 'chain-reading payout closure'],
        [payoutClosureFor(reviewer, domain, terms, { readChain: false }), 'exact-scope granting closure (product authority alone)']]) {
        const { retention, dispose } = retentionFor(reviewer, closure);
        try {
          refused(await retention.reviewRetention(Date.now() + RETENTION_REVIEW_AGE_MS),
            `${label}: a finalized fund intent does not make a funded escrow deletable`);
        } finally { dispose(); }
        assert.equal(reviewer.journal.currentRevision(), revision, `${label}: the rejected review writes no journal marker`);
        assert.equal(reviewer.store.writes, writes, `${label}: the rejected review writes no envelope`);
        assert.deepEqual(await reviewer.store.get(profileId), envelope, `${label}: the stored envelope is unchanged`);
        assert.equal(val(await reviewer.vault.list(reviewer.session.sessionId), 'retained fund record').length, 1, `${label}: nothing was deleted`);
        assert.equal(BigInt(await rpc('eth_getTransactionCount', [seller, 'pending'])), before, `${label}: the rejected review cannot resend`);
        assert.deepEqual(reviewWallet, [], `${label}: the review never calls the wallet`);
      }
    } finally { reviewer.close(); }
    pass('retention: read-only review of a hashless finalized fund, escrow still funded -> NATIVE_PROOF_REQUIRED even under a granting closure');
  }

  // A successor that actually funded the escrow must remain distinguishable from an unexplained missing receipt.
  // Re-open the journal so no in-memory verification can admit the exit.
  const exitAfterSuccessor = async (binding, originals, successorId, hiddenHash) => {
    if (hiddenHash) {
      // A temporary omission of the final successor's receipt revokes authority over its predecessors.
      // Once the provider recovers, repeated reads during exit preparation must remain consistent.
      const omission = receiptOmission(hiddenHash);
      const interrupted = await openClient(storePath, profileId, escrow, request, false, omission.read);
      try {
        const firstId = originals[0][0];
        const unresolved = val(await interrupted.life.reconcile(firstId), 'successor receipt missing');
        omission.assertHidden();
        assert.equal(unresolved.escrowState, 'funded');
        assert.equal(interrupted.journal.isTerminalVerified(firstId), false);
      } finally { interrupted.close(); }
    }
    const client = await openClient(storePath, profileId, escrow);
    try {
      await reconcileUntil(client.life, successorId, 'finalized', 'successor finality after restart');
      for (const [originalId, expectedState] of originals) {
        const original = val(await client.life.reconcile(originalId), 'reconcile superseded original');
        assert.equal(original.intent.state, expectedState, 'verified successor explains the funding effect');
        assert.equal(client.journal.isTerminalVerified(originalId), true);
      }
      const release = escrowCallFor({ action: 'release', escrow, tradeId: binding.tradeId });
      const prepared = val(await client.life.prepare({ binding, action: 'release', expectedEscrowState: release.expectedEscrowState,
        call: release.call }), 'a verified successor must not strand a funded exit');
      val(await client.life.submit(prepared), 'successor exit submit');
      await mine();
      const settled = await reconcileUntil(client.life, prepared.intentId, 'finalized', 'successor exit finality');
      assert.equal(settled.escrowState, 'released');
    } finally { client.close(); }
  };

  // ---- 2. replaced by a higher-gas same-nonce transaction ----
  {
    const client = await openClient(storePath, profileId, escrow);
    const input = fundInput(await makeTerms(domain, seller, buyer, 10n ** 17n));
    const prepared = val(await client.life.prepare(input), 'prepare');
    const sent = val(await client.life.submit(prepared), 'submit');
    const original = await rpc('eth_getTransactionByHash', [sent.hash]);
    const bump = value => `0x${(BigInt(value) * 3n).toString(16)}`;
    const replacement = await rpc('eth_sendTransaction', [{ from: seller, to: third, value: '0x1', nonce: original.nonce, gas: '0x5208',
      maxFeePerGas: bump(original.maxFeePerGas ?? original.gasPrice), maxPriorityFeePerGas: bump(original.maxPriorityFeePerGas ?? original.gasPrice) }]);
    assert.notEqual(replacement, sent.hash);
    await mine(2);
    const result = val(await client.life.reconcile(prepared.intentId), 'reconcile replaced');
    assert.deepEqual([result.outcome, result.intent.state, result.intent.submission.hash, result.escrowState], ['replaced', 'replaced', sent.hash, 'absent']);
    assert.equal((await rpc('eth_getTransactionReceipt', [replacement])).status, '0x1');
    assert.equal((await client.life.prepare(input)).error.code, 'CONFLICT', 'a replaced intent is not silently re-prepared');
    const successor = val(await client.life.prepare({ ...input, supersedes: prepared.intentId }), 'successor');
    assert.equal(BigInt(successor.request.nonce), BigInt(original.nonce) + 1n);
    val(await client.life.submit(successor), 'successor submit');
    await mine();
    const done = await reconcileUntil(client.life, successor.intentId, 'confirmed', 'successor');
    assert.deepEqual([done.evidence, done.escrowState], ['receipt', 'funded']);
    client.close();
    await exitAfterSuccessor(input.binding, [[prepared.intentId, 'replaced']], successor.intentId);
    pass('replaced: a higher-gas replacement and explicit next-nonce successor allow release after restart');
  }

  // ---- 3. dropped from the pool ----
  {
    // Fixed wallet fees reproduce two byte-identical signed transactions. Distinct journal entries can
    // legitimately refer to the same hash after an explicit retry of a dropped call at the same nonce.
    let gasPrice = '0x2540be400', firstHash;
    const fixedFeeWallet = args => request(args.method === 'eth_sendTransaction'
      ? { method: args.method, params: [{ ...args.params[0], gas: '0x7a120', gasPrice }] } : args);
    const client = await openClient(storePath, profileId, escrow, fixedFeeWallet);
    const input = fundInput(await makeTerms(domain, seller, buyer, 10n ** 17n));
    let prepared = val(await client.life.prepare(input), 'prepare');
    const originals = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const sent = val(await client.life.submit(prepared), 'submit');
      if (attempt === 0) firstHash = sent.hash;
      else {
        assert.equal(sent.hash, firstHash, 'an identical signed transaction has the same hash');
        const prior = val(await client.life.reconcile(originals[0][0]), 'original while identical retry is pending');
        assert.equal(prior.intent.state, 'expired');
      }
      await rpc('anvil_dropTransaction', [sent.hash]);
      assert.equal(val(await client.life.reconcile(prepared.intentId), 'reconcile').outcome, 'pending', 'not dropped before the expiry');
      const dropped = await reconcileUntil(client.life, prepared.intentId, 'dropped', 'dropped', 10);
      assert.equal(dropped.intent.state, 'expired');
      originals.push([prepared.intentId, 'expired']);
      const successor = val(await client.life.prepare({ ...input, supersedes: prepared.intentId }), 'same-nonce successor');
      assert.equal(successor.request.nonce, prepared.request.nonce);
      prepared = successor;
    }
    gasPrice = '0x4a817c800';
    const funded = val(await client.life.submit(prepared), 'successor submit');
    assert.notEqual(funded.hash, firstHash, 'the final fee bump produces a distinct hash');
    await mine();
    await reconcileUntil(client.life, prepared.intentId, 'confirmed', 'dropped successor');
    client.close();
    await exitAfterSuccessor(input.binding, originals, prepared.intentId, funded.hash);
    pass('dropped twice: identical retry, then fee bump and missing receipt recover to release after restart');
  }

  // ---- 4. Known-hash omission, then receipt finality and a separate release ----
  {
    const omission = receiptOmission();
    const walletCalls = [];
    const client = await openClient(storePath, profileId, escrow, args => { walletCalls.push(args.method); return request(args); }, false, omission.read);
    const terms = await makeTerms(domain, seller, buyer, 10n ** 17n), input = fundInput(terms);
    const prepared = val(await client.life.prepare(input), 'prepare');
    const sent = val(await client.life.submit(prepared), 'submit');
    await mine();
    // Only the receipt is suppressed. Nonce consumption, state and the eventual receipt are from the same Anvil.
    omission.hash = sent.hash;
    walletCalls.length = 0;
    const held = val(await client.life.reconcile(prepared.intentId), 'omitted receipt');
    omission.assertHidden();
    assert.equal(BigInt(await rpc('eth_getTransactionCount', [seller, 'latest'])), BigInt(prepared.request.nonce) + 1n);
    assert.deepEqual([held.outcome, held.intent.state, held.intent.submission.hash, held.escrowState],
      ['pending', 'pending', sent.hash, 'funded']);
    assert.equal(client.journal.isTerminalVerified(prepared.intentId), false);
    const release = escrowCallFor({ action: 'release', escrow, tradeId: input.binding.tradeId });
    const releaseInput = { binding: input.binding, action: 'release', expectedEscrowState: release.expectedEscrowState, call: release.call };
    assert.equal((await client.life.prepare(releaseInput)).error?.code, 'CONFLICT', 'no exit while funding remains unresolved');
    assert.deepEqual(walletCalls, [], 'an omitted receipt never prompts the wallet');
    omission.hash = undefined;
    pass('omitted receipt: consumed nonce and funded escrow keep the known hash pending with no exit or resend');
    const fundFinal = await reconcileUntil(client.life, prepared.intentId, 'finalized', 'fund finality');
    assert.deepEqual([fundFinal.evidence, fundFinal.intent.state, fundFinal.intent.submission.hash, fundFinal.escrowState],
      ['receipt', 'finalized', sent.hash, 'funded'], 'the fund is finalized from its own receipt; the escrow is still funded');

    // DATA01: a receipt-backed finalized fund (recorded hash) on a still-funded escrow is not deletable either. A
    // fresh read-only client reviews a copy holding only this fund intent under the exact-scope granting closure (no
    // native read), so the refusal is the product's, not the closure's. Case 1 is the hashless escrow-effect variant.
    {
      const tradeCall = buildGetTrade(escrow, input.binding.tradeId);
      for (const tag of ['latest', 'finalized']) {
        assert.equal(decodeTrade(await rpc('eth_call', [{ to: tradeCall.to, data: tradeCall.data }, tag])).state, 'funded',
          `the escrow is still funded at the ${tag} head`);
      }
      await refusedCopy(client, terms, [prepared.intentId], 'a receipt-backed finalized fund on a funded escrow');
      pass('retention: read-only review of a receipt-backed finalized fund, escrow still funded -> NATIVE_PROOF_REQUIRED under a granting closure');
    }

    const releasing = val(await client.life.prepare(releaseInput), 'prepare release');
    const buyerBefore = BigInt(await rpc('eth_getBalance', [buyer, 'latest']));
    val(await client.life.submit(releasing), 'submit release');
    await mine();
    const released = await reconcileUntil(client.life, releasing.intentId, 'confirmed', 'release');
    assert.equal(released.escrowState, 'released');
    assert.equal(BigInt(await rpc('eth_getBalance', [buyer, 'latest'])), buyerBefore + 10n ** 17n);
    pass('receipt path: fund -> finalized (anvil finalized tag), then release via the lifecycle -> confirmed; buyer paid');

    // DATA01: with the release finalized too, only this trade's native fund/release pair is deleted, from a copy.
    await reconcileUntil(client.life, releasing.intentId, 'finalized', 'release finality for retention');
    const sourceRevision = client.journal.currentRevision(), sourceEnvelope = await client.store.get(profileId);
    const sourceRecords = val(await client.vault.list(client.session.sessionId), 'retention source snapshot');
    const copy = await copyTradeJournal(client, storePath, input.binding.tradeId);
    assert.deepEqual(copy.records.map(record => decodeIntentPayload(record.payload).intentId).sort(), [prepared.intentId, releasing.intentId].sort(),
      'only this trade\'s native fund/release pair is copied');
    assert.ok(sourceRecords.length > copy.records.length, 'the source profile also holds other trades\' records');
    const scoped = await openClient(storePath, copy.profileId, escrow, request, true);
    try {
      // Intent v2 (D9): the copies keep their origin profile and send marker, so the copy holds no local preparation.
      assert.ok(copy.records.map(record => decodeIntentPayload(record.payload)).every(intent => intent.version === 2 && intent.originProfileId === profileId &&
        Number.isSafeInteger(intent.sendMarkedAt) && intent.state === 'finalized' && !scoped.journal.hasLocalPreparation(intent)), 'copied v2 provenance');
      const unqualified = retentionFor(scoped);
      try {
        const writes = scoped.store.writes;
        refused(await unqualified.retention.reviewRetention(Date.now() + RETENTION_REVIEW_AGE_MS), 'no live payout closure: no deletion');
        assert.equal(scoped.store.writes, writes, 'the refused review writes nothing');
      } finally { unqualified.dispose(); }
      pass('retention: journal-only authority without a live payout closure refuses all deletion');
      const { retention, dispose } = retentionFor(scoped, payoutClosureFor(scoped, domain, terms));
      try {
        const nonceBefore = await rpc('eth_getTransactionCount', [seller, 'pending']), writes = scoped.store.writes;
        const plan = val(await retention.reviewRetention(Date.now() + RETENTION_REVIEW_AGE_MS), 'native terminal retention review');
        assert.deepEqual([plan.reviewedDeleteCount, plan.archiveReviewCount, plan.protectedCount], [2, 2, 0]);
        assert.equal(scoped.store.writes, writes, 'the review itself writes nothing');
        const receipt = val(await retention.deleteReviewedRecords(plan, consentFor(plan)), 'native terminal retention delete');
        assert.deepEqual([receipt.deletedCount, receipt.revision, scoped.store.writes], [2, plan.revision + 1, writes + 1], 'one reviewed CAS');
        assert.equal(val(await scoped.vault.list(scoped.session.sessionId), 'retention readback').length, 0);
        assert.equal(await rpc('eth_getTransactionCount', [seller, 'pending']), nonceBefore, 'retention only reads the chain; no wallet send');
        assert.equal(client.journal.currentRevision(), sourceRevision, 'the source profile revision is unchanged');
        assert.deepEqual(await client.store.get(profileId), sourceEnvelope, 'the source envelope is unchanged');
        assert.deepEqual(val(await client.vault.list(client.session.sessionId), 'retained source'), sourceRecords);
      } finally { dispose(); }
    } finally { scoped.close(); client.close(); }
    pass('retention: released escrow, zero recipient credit -> one reviewed CAS deletes the copied pair');
  }

  // ---- 5. terminal escrow still owing a deferred native payout ----
  {
    const reader = await settlementReader(escrow, token);
    const client = await openClient(storePath, profileId, escrow);
    try {
      const setReceiver = async accept => {
        const call = buildSetAccept(receiver, accept);
        const hash = await rpc('eth_sendTransaction', [{ from: third, to: call.to, data: call.data, value: '0x0', gas: '0x7a120' }]);
        await mine();
        assert.equal((await rpc('eth_getTransactionReceipt', [hash])).status, '0x1');
      };
      let sequence = 0;
      const deferPayout = async principal => {
        const terms = await makeTerms(domain, seller, receiver, principal), input = fundInput(terms);
        const credit = buildPendingWithdrawals(escrow, receiver, terms.asset);
        const aggregateAt = async tag => BigInt(await rpc('eth_call', [{ to: credit.to, data: credit.data }, tag]));
        const funding = val(await client.life.prepare(input), 'deferred fund prepare');
        val(await client.life.submit(funding), 'deferred fund submit');
        await mine();
        await reconcileUntil(client.life, funding.intentId, 'finalized', 'deferred fund finality');
        const aggregateBefore = await aggregateAt('finalized');
        assert.equal(aggregateBefore, 0n, 'the receiver starts with zero credit for this asset');
        const release = escrowCallFor({ action: 'release', escrow, tradeId: input.binding.tradeId });
        const releasing = val(await client.life.prepare({ binding: input.binding, action: 'release', expectedEscrowState: release.expectedEscrowState,
          call: release.call }), 'deferred release prepare');
        const released = val(await client.life.submit(releasing), 'deferred release submit');
        await mine();
        assert.equal((await reconcileUntil(client.life, releasing.intentId, 'finalized', 'deferred release finality')).escrowState, 'released');
        // Per-trade deferral evidence is this trade's own PayoutDeferred event in its finalized release receipt. The
        // recipient/asset aggregate is shared by every trade paying the receiver and is only observed here.
        const releaseReceipt = await rpc('eth_getTransactionReceipt', [released.hash]);
        assert.equal(releaseReceipt.status, '0x1');
        assert.ok(BigInt(releaseReceipt.blockNumber) <= BigInt((await rpc('eth_getBlockByNumber', ['finalized', false])).number));
        const deferred = releaseReceipt.logs.filter(log => log.address.toLowerCase() === escrow).map(log => decodeEscrowLog(escrow, log))
          .filter(event => event.kind === 'PayoutDeferred');
        assert.deepEqual(deferred, [{ kind: 'PayoutDeferred', tradeId: input.binding.tradeId, recipient: receiver, token: terms.asset,
          amount: terms.amountBaseUnits }], 'this trade\'s own finalized release deferred its payout');
        assert.equal(await aggregateAt('finalized'), aggregateBefore + BigInt(terms.amountBaseUnits),
          'the release credited the shared recipient/asset aggregate');
        // Match the Worker's receipt path using real finalized state, fee data and escrow events.
        const expected = { seller, buyer: receiver, asset: terms.asset, amountBaseUnits: terms.amountBaseUnits, expirySeconds: terms.escrowExpirySeconds };
        const trade = { id: input.binding.tradeId, state: 'released', escrow, seller, buyer: receiver, token: terms.asset, amount: terms.amountBaseUnits };
        let previous, view;
        const check = async aggregate => {
          const observed = val(await reader.read(input.binding, { generation: 1, requestSequence: ++sequence,
            signal: new AbortController().signal }, expected), 'finalized escrow').anchor;
          const evidence = val(await reader.settlement(input.binding, expected, { to: release.call.to, data: release.call.data, state: 'released', hash: released.hash,
            creditData: credit.data, observed, previous: previous ?? observed }), 'deferred settlement');
          view = settlementView(trade, evidence, view);
          previous = evidence.anchor;
          assert.deepEqual([view.hash, view.blockHash, view.deferred, view.recipient, view.payer, view.feeWei, view.aggregateCredit],
            [released.hash, releaseReceipt.blockHash, true, receiver, seller,
              (BigInt(releaseReceipt.gasUsed) * BigInt(releaseReceipt.effectiveGasPrice)).toString(), String(aggregate)]);
          const other = buildPendingWithdrawals(escrow, receiver, token);
          assert.equal(BigInt(await rpc('eth_call', [{ to: escrow, data: other.data },
            { blockHash: view.observedHash, requireCanonical: true }])), 0n, 'same recipient, independent token credit');
        };
        await check(principal);
        return { input, terms, aggregateAt, funding, releasing, check };
      };
      const { input, terms, aggregateAt, funding, releasing, check } = await deferPayout(10n ** 16n);
      const sourceEnvelope = await client.store.get(profileId);
      const copy = await copyTradeJournal(client, storePath, input.binding.tradeId);
      assert.deepEqual(copy.records.map(record => decodeIntentPayload(record.payload).intentId).sort(),
        [funding.intentId, releasing.intentId].sort(), 'only this trade\'s native fund/release pair is copied');
      const scoped = await openClient(storePath, copy.profileId, escrow, request, true);
      const { retention, dispose } = retentionFor(scoped, payoutClosureFor(scoped, domain, terms));
      try {
        const writes = scoped.store.writes, nonce = await rpc('eth_getTransactionCount', [seller, 'pending']);
        refused(await retention.reviewRetention(Date.now()), 'terminal escrow with a non-zero recipient credit: no payout-closure lease');
        assert.equal(scoped.store.writes, writes, 'the refused review writes nothing');
        assert.equal(val(await scoped.vault.list(scoped.session.sessionId), 'protected copy').length, 2, 'nothing was deleted');
        assert.equal(await rpc('eth_getTransactionCount', [seller, 'pending']), nonce, 'the refused review cannot send');
        assert.deepEqual(await client.store.get(profileId), sourceEnvelope);
        // Positive control for the granting-closure refusals in cases 1, 4 and 7: the same closure does grant this
        // finalized fund/release pair on the released escrow. The plan is only reviewed, never consumed, and writes
        // nothing.
        const control = retentionFor(scoped, payoutClosureFor(scoped, domain, terms, { readChain: false }));
        try {
          const granted = val(await control.retention.reviewRetention(Date.now()), 'granting closure on a released escrow');
          assert.deepEqual([granted.reviewedDeleteCount, granted.protectedCount], [2, 0], 'the granting closure does grant this exact pair');
          assert.equal(scoped.store.writes, writes, 'the unconsumed control review writes nothing');
        } finally { control.dispose(); }

        // Delivery to the fixed recipient: it starts accepting, and a third party (not the lifecycle wallet) withdraws.
        const balanceBefore = BigInt(await rpc('eth_getBalance', [receiver, 'latest']));
        await setReceiver(true);
        const aggregateBeforeWithdraw = await aggregateAt('latest');
        const withdraw = buildWithdraw(escrow, receiver, terms.asset);
        const withdrawn = await rpc('eth_sendTransaction', [{ from: third, to: withdraw.to, data: withdraw.data, value: '0x0', gas: '0x7a120' }]);
        await mine();
        const withdrawal = await rpc('eth_getTransactionReceipt', [withdrawn]);
        assert.equal(withdrawal.status, '0x1');
        for (let mined = 0; BigInt((await rpc('eth_getBlockByNumber', ['finalized', false])).number) < BigInt(withdrawal.blockNumber); mined++) {
          assert.ok(mined < 80, 'the withdrawal finalizes within the bounded window'); await mine();
        }
        // Withdrawn names recipient/asset/amount, never a trade: it drains the whole aggregate bucket.
        const drained = withdrawal.logs.filter(log => log.address.toLowerCase() === escrow).map(log => decodeEscrowLog(escrow, log));
        assert.deepEqual(drained, [{ kind: 'Withdrawn', recipient: receiver, caller: third, token: terms.asset,
          amount: aggregateBeforeWithdraw.toString() }], 'the withdrawal drains the whole recipient/asset aggregate');
        assert.equal(BigInt(await rpc('eth_getBalance', [receiver, 'latest'])), balanceBefore + aggregateBeforeWithdraw,
          'the receiver actually received the drained credit');
        assert.equal(await aggregateAt('finalized'), 0n, 'zero recipient/asset aggregate at the finalized head');
        await check(0n);

        const nonceBefore = await rpc('eth_getTransactionCount', [seller, 'pending']), beforeWrites = scoped.store.writes;
        const plan = val(await retention.reviewRetention(Date.now()), 'withdrawn zero-credit payout review');
        assert.equal(plan.reviewedDeleteCount, 2);
        assert.equal(scoped.store.writes, beforeWrites, 'an already terminal review persists no transition');
        const receipt = val(await retention.deleteReviewedRecords(plan, consentFor(plan)), 'withdrawn zero-credit payout delete');
        assert.deepEqual([receipt.deletedCount, scoped.store.writes], [2, beforeWrites + 1], 'one reviewed CAS');
        assert.equal(val(await scoped.vault.list(scoped.session.sessionId), 'deferred copy deletion readback').length, 0);
        assert.equal(await rpc('eth_getTransactionCount', [seller, 'pending']), nonceBefore, 'retention never sends');
        assert.deepEqual(await client.store.get(profileId), sourceEnvelope, 'the source envelope is unchanged');
      } finally { dispose(); scoped.close(); }

      // A different trade fills the same bucket again. The first receipt still describes its original exit.
      await setReceiver(false);
      const second = await deferPayout(2n * 10n ** 16n);
      assert.notEqual(second.input.binding.tradeId, input.binding.tradeId);
      await check(BigInt(second.terms.amountBaseUnits));
      pass('settlement: finalized deferred receipts keep their fees and recipients through withdrawal and re-credit');
    } finally { reader.dispose(); client.close(); }
    pass('retention: deferred payout kept while recipient credit is non-zero; finalized withdraw to zero -> deleted');
  }

  // ---- 6. a finalized fund is reorganized away: the chain rolls back, the encrypted journal never does ----
  {
    const walletMethods = [];
    const trackedWallet = args => { walletMethods.push(args.method); return request(args); };
    const sortedIds = intents => intents.map(intent => intent.intentId).sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
    let client = await openClient(storePath, profileId, escrow, trackedWallet), observer;
    try {
      const terms = await makeTerms(domain, seller, buyer, 10n ** 16n), input = fundInput(terms);
      const tradeCall = buildGetTrade(escrow, input.binding.tradeId);
      const tradeAt = async tag => decodeTrade(await rpc('eth_call', [{ to: tradeCall.to, data: tradeCall.data }, tag]));
      const beforeHead = await rpc('eth_getBlockByNumber', ['latest', false]);
      const nonceBefore = BigInt(await rpc('eth_getTransactionCount', [seller, 'latest']));
      const escrowBalanceBefore = BigInt(await rpc('eth_getBalance', [escrow, 'latest']));
      const runtimeBefore = await rpc('eth_getCode', [escrow, 'latest']);
      assert.notEqual(runtimeBefore, '0x');
      assert.equal((await tradeAt('latest')).state, 'absent', 'this distinct trade does not exist before the explicit fund');
      const snapshot = await rpc('evm_snapshot');
      const prepared = val(await client.life.prepare(input), 'rollback fund prepare');
      assert.equal(BigInt(prepared.request.nonce), nonceBefore);
      const sent = val(await client.life.submit(prepared), 'rollback fund submit');
      const walletCallsAfterSubmit = [...walletMethods];
      assert.deepEqual(walletCallsAfterSubmit, ['eth_accounts', 'eth_chainId', 'eth_sendTransaction'],
        'one explicit send and no separate signing request');
      await mine();
      const finalized = await reconcileUntil(client.life, prepared.intentId, 'finalized', 'rollback fund finality');
      assert.deepEqual([finalized.evidence, finalized.intent.state, finalized.intent.submission.hash, finalized.escrowState],
        ['receipt', 'finalized', sent.hash, 'funded']);
      const receipt = await rpc('eth_getTransactionReceipt', [sent.hash]);
      const includedBlock = await rpc('eth_getBlockByNumber', [receipt.blockNumber, false]);
      const fundedHead = await rpc('eth_getBlockByNumber', ['latest', false]);
      const finalizedHead = await rpc('eth_getBlockByNumber', ['finalized', false]);
      assert.equal(receipt.status, '0x1'); assert.equal(receipt.transactionHash, sent.hash);
      assert.equal(receipt.blockHash, includedBlock.hash); assert.ok(BigInt(receipt.blockNumber) <= BigInt(finalizedHead.number));
      const fundedAtFinalized = await tradeAt('finalized');
      assert.equal(fundedAtFinalized.state, 'funded'); assert.equal(tradeMatchesTerms(fundedAtFinalized, terms), true);
      assert.equal(BigInt(await rpc('eth_getTransactionCount', [seller, 'latest'])), nonceBefore + 1n);
      // The consumed nonce belongs to the named block, whatever the node's latest block is.
      const consumedAt = block => createEip1193ChainReader({ request, escrow }).transactionCount(seller, { blockHash: block.hash }, new AbortController().signal);
      assert.equal(val(await consumedAt(beforeHead), 'nonce before the fund'), nonceBefore.toString());
      assert.equal(val(await consumedAt(fundedHead), 'nonce after the fund'), (nonceBefore + 1n).toString());
      assert.equal(BigInt(await rpc('eth_getBalance', [escrow, 'latest'])), escrowBalanceBefore + BigInt(terms.amountBaseUnits));
      assert.equal(client.journal.isTerminalVerified(prepared.intentId), true);
      const intentIds = sortedIds(val(await client.journal.list(), 'rollback original journal'));
      client.close(); client = undefined;
      // A fresh read-only observer verifies the finalized fund before the rollback and stays open across it; the same
      // journal is checked again after its own post-rollback reconcile (whose reorged write its vault refuses).
      observer = await openClient(storePath, profileId, escrow, trackedWallet, true);
      const observedFinal = val(await observer.life.reconcile(prepared.intentId), 'observer reconcile before the rollback');
      assert.deepEqual([observedFinal.outcome, observedFinal.evidence, observedFinal.intent.submission.hash], ['finalized', 'receipt', sent.hash]);
      assert.equal(observer.journal.isTerminalVerified(prepared.intentId), true, 'the observer journal verified the finalized fund');

      assert.equal(await rpc('evm_revert', [snapshot]), true, 'the owned snapshot restores the pre-fund native chain');
      assert.equal((await rpc('eth_getBlockByNumber', ['latest', false])).hash, beforeHead.hash);
      assert.equal(await rpc('eth_getTransactionReceipt', [sent.hash]), null, 'the original finalized receipt is gone on the native node');
      const alternateBlocks = Number(BigInt(fundedHead.number) - BigInt(beforeHead.number));
      assert.ok(alternateBlocks > 0 && alternateBlocks <= 80, 'the alternate chain stays inside the existing bounded finality window');
      await rpc('evm_setNextBlockTimestamp', [Number(BigInt(includedBlock.timestamp) + 1n)]);
      await mine(alternateBlocks);
      const alternateBlock = await rpc('eth_getBlockByNumber', [receipt.blockNumber, false]);
      const alternateFinalized = await rpc('eth_getBlockByNumber', ['finalized', false]);
      assert.notEqual(alternateBlock.hash, receipt.blockHash, 'the original inclusion height now has a different canonical block');
      assert.ok(BigInt(alternateFinalized.number) >= BigInt(receipt.blockNumber));
      assert.equal(await rpc('eth_getTransactionReceipt', [sent.hash]), null);
      assert.equal(await rpc('eth_getTransactionByHash', [sent.hash]), null);
      assert.equal((await tradeAt('latest')).state, 'absent'); assert.equal((await tradeAt('finalized')).state, 'absent');
      assert.equal(BigInt(await rpc('eth_getTransactionCount', [seller, 'latest'])), nonceBefore, 'the canonical account nonce rolled back');
      const orphaned = await consumedAt(fundedHead);
      assert.deepEqual([orphaned.ok, orphaned.error?.code], [false, 'UNAVAILABLE'], 'a block that left the chain gives no nonce evidence and no tag fallback');
      assert.equal(BigInt(await rpc('eth_getTransactionCount', [seller, 'pending'])), nonceBefore, 'no wallet resend waits in the pool');
      assert.equal(BigInt(await rpc('eth_getBalance', [escrow, 'latest'])), escrowBalanceBefore);
      assert.equal(await rpc('eth_getCode', [escrow, 'latest']), runtimeBefore, 'the BasicEscrow deployment survives the funding rollback');

      const observerRevision = observer.journal.currentRevision(), observerWrites = observer.store.writes;
      const observerReorg = await observer.life.reconcile(prepared.intentId);
      assert.deepEqual([observerReorg.ok, observerReorg.error?.code], [false, 'CONFLICT'],
        'the observer journal reconciles the rollback, but its read-only vault refuses the reorged write');
      assert.equal(observer.journal.isTerminalVerified(prepared.intentId), false,
        'the journal that verified the finalized fund before the rollback is no longer terminal-verified after it');
      assert.deepEqual([observer.journal.currentRevision(), observer.store.writes], [observerRevision, observerWrites],
        'the observer session is still current and wrote nothing');
      observer.close(); observer = undefined;

      client = await openClient(storePath, profileId, escrow, trackedWallet);
      const recovered = val(await client.life.recover(), 'rollback fresh-client recover').find(intent => intent.intentId === prepared.intentId);
      assert.deepEqual([recovered.state, recovered.submission.hash], ['finalized', sent.hash],
        'the encrypted finalized journal survived the native rollback');
      const revisionBefore = client.journal.currentRevision(), writesBefore = client.store.writes;
      // The receipt is missing here; a stale receipt whose blockHash is no longer canonical is not exercised.
      const reorged = val(await client.life.reconcile(prepared.intentId), 'rollback fresh-client reconcile');
      assert.deepEqual([reorged.outcome, reorged.evidence, reorged.intent.state, reorged.intent.submission.hash, reorged.escrowState],
        ['reorged', 'receipt', 'reorged', sent.hash, 'absent']);
      assert.equal(reorged.intent.preparedRequest, finalized.intent.preparedRequest);
      assert.equal(reorged.intent.submission.nonce, finalized.intent.submission.nonce);
      assert.equal(client.journal.isTerminalVerified(prepared.intentId), false, 'the reorged result grants this fresh client no terminal verification');
      assert.equal(client.journal.currentRevision(), revisionBefore + 1);
      assert.equal(client.store.writes, writesBefore + 1, 'one encrypted CAS durably records reorged');
      const reorgWrites = client.store.writes - writesBefore;
      assert.deepEqual(sortedIds(val(await client.journal.list(), 'rollback reconciled journal')), intentIds,
        'reconciliation creates no replacement preparation');
      client.close(); client = await openClient(storePath, profileId, escrow, trackedWallet);
      const durable = val(await client.life.recover(), 'rollback durable fresh-client recover').find(intent => intent.intentId === prepared.intentId);
      assert.deepEqual([durable.state, durable.submission.hash, durable.preparedRequest], ['reorged', sent.hash, finalized.intent.preparedRequest]);
      const stored = val(await client.vault.list(client.session.sessionId), 'rollback encrypted journal readback')
        .filter(record => record.kind === 'journal').map(record => decodeIntentPayload(record.payload))
        .find(intent => intent.intentId === prepared.intentId);
      assert.deepEqual([stored.state, stored.submission.hash], ['reorged', sent.hash]);
      const reopenedIds = sortedIds(val(await client.journal.list(), 'rollback reopened journal'));
      assert.deepEqual(reopenedIds, intentIds);
      assert.deepEqual(walletMethods, walletCallsAfterSubmit,
        'finality, rollback, reconciliation and both fresh recoveries never call the wallet again');
      const nonceAfterRollback = BigInt(await rpc('eth_getTransactionCount', [seller, 'latest']));
      assert.equal(nonceAfterRollback, nonceBefore);
      assert.equal(BigInt(await rpc('eth_getTransactionCount', [seller, 'pending'])), nonceBefore);
      // Machine-readable fixture summary (evidence output, not an assertion). Values are read or counted in this case;
      // freshClientReopens (the two writable clients opened after the rollback; the read-only observer is not counted)
      // and the last three flags are fixed facts of this loopback, dev-account harness.
      console.log(JSON.stringify({ fixture: 'g12-native-finalized-receipt-rollback', chainId: String(BigInt(await rpc('eth_chainId'))),
        intentId: prepared.intentId, originalHash: sent.hash, originalReceiptBlock: receipt.blockNumber, originalReceiptBlockHash: receipt.blockHash,
        alternateCanonicalBlockHash: alternateBlock.hash, alternateBlocks, nonceBefore: nonceBefore.toString(),
        nonceAfterRollback: nonceAfterRollback.toString(), walletSendCalls: walletMethods.filter(method => method === 'eth_sendTransaction').length,
        walletCallsAfterInitialSubmit: walletMethods.length - walletCallsAfterSubmit.length, durableState: stored.state, freshClientReopens: 2,
        originalHashRetained: durable.submission.hash === sent.hash && stored.submission.hash === sent.hash,
        receiptAbsentAfterRollback: (await rpc('eth_getTransactionReceipt', [sent.hash])) === null,
        canonicalFundingAbsent: (await tradeAt('latest')).state === 'absent' && (await tradeAt('finalized')).state === 'absent',
        encryptedReorgTransitionWrites: reorgWrites, replacementPreparations: reopenedIds.filter(id => !intentIds.includes(id)).length,
        escrowRuntimeSha256: sha(Buffer.from(runtimeBefore.slice(2), 'hex')), anvilPid: anvil.pid, ownedTemporaryDirectory: workDir,
        externalNetwork: false, tradingEnabled: false, realFunds: false }));
    } finally { observer?.close(); client?.close(); }
    pass('finalized-fund rollback: alternate chain drops the receipt; fresh clients record reorged, no resend');
  }

  // ---- 7. reverted exits on a still-funded escrow, and a reverted fund that leaves no escrow ----
  // Last case: it moves the chain clock past this trade's deadline. It runs in its own profile: case 6 leaves a reorged
  // intent at the seller's next nonce in the first profile, and that journal refuses a new reservation at that nonce.
  // The lifecycle request names no gas limit; this wallet adds one so anvil mines a reverting call (receipt status
  // 0x0) instead of refusing it at gas estimation.
  {
    const profileCreator = new EncryptedVaultService(new FileStore(storePath), crypto, { lifecycle: false });
    const ownProfileId = val(await profileCreator.create(PASS), 'create reverted-exit profile').profileId;
    profileCreator.dispose();
    const gasLimit = 0x7a120n;
    const gasWallet = args => request(args.method === 'eth_sendTransaction'
      ? { method: args.method, params: [{ ...args.params[0], gas: `0x${gasLimit.toString(16)}` }] } : args);
    const client = await openClient(storePath, ownProfileId, escrow, gasWallet);
    try {
      const terms = await makeTerms(domain, seller, buyer, 10n ** 16n), input = fundInput(terms);
      // Made now but funded only after its acceptance window has closed (below), so that fund itself reverts.
      const lateTerms = await makeTerms(domain, seller, buyer, 10n ** 16n), lateInput = fundInput(lateTerms);
      const stateAt = async (tradeId, tag) => { const call = buildGetTrade(escrow, tradeId); return decodeTrade(await rpc('eth_call', [{ to: call.to, data: call.data }, tag])).state; };
      const finalizeBlock = async (blockNumber, label) => {
        for (let mined = 0; BigInt((await rpc('eth_getBlockByNumber', ['finalized', false])).number) < BigInt(blockNumber); mined++) {
          assert.ok(mined < 80, `${label}: finalizes within the bounded window`); await mine();
        }
      };
      /**
       * Sends through the lifecycle; the receipt reverts below the gas limit (not out of gas) and is reconciled to
       * reverted/failed at the finalized head. Returns the escrow state and the timestamp of the including block.
       */
      const revertedIntent = async (prepareInput, label) => {
        const prepared = val(await client.life.prepare(prepareInput), `${label} prepare`);
        const sent = val(await client.life.submit(prepared), `${label} submit`);
        await mine();
        await reconcileUntil(client.life, prepared.intentId, 'reverted', label);
        const receipt = await rpc('eth_getTransactionReceipt', [sent.hash]);
        assert.equal(receipt.status, '0x0', `${label}: the receipt status is reverted`);
        assert.ok(BigInt(receipt.gasUsed) < gasLimit, `${label}: a contract revert, not an out-of-gas stop`);
        await finalizeBlock(receipt.blockNumber, `${label} revert`);
        const settled = val(await client.life.reconcile(prepared.intentId), `${label} finalized revert`);
        assert.deepEqual([settled.outcome, settled.evidence, settled.intent.state, settled.intent.submission.hash], ['reverted', 'receipt', 'failed', sent.hash],
          `${label}: reconciled to a reverted, failed intent from its own receipt`);
        assert.equal(client.journal.isTerminalVerified(prepared.intentId), true, `${label}: the finalized revert is terminal-verified`);
        const included = BigInt((await rpc('eth_getBlockByNumber', [receipt.blockNumber, false])).timestamp);
        return { intentId: prepared.intentId, escrowState: settled.escrowState, included };
      };
      const funding = val(await client.life.prepare(input), 'reverted-exit fund prepare');
      const funded = val(await client.life.submit(funding), 'reverted-exit fund submit');
      await mine();
      const fundFinal = await reconcileUntil(client.life, funding.intentId, 'finalized', 'reverted-exit fund finality');
      assert.deepEqual([fundFinal.evidence, fundFinal.intent.submission.hash, fundFinal.escrowState], ['receipt', funded.hash, 'funded']);

      // Refund before the deadline: BasicEscrow's refund requires block.timestamp >= deadline, so it reverts and the
      // escrow stays funded.
      const refund = escrowCallFor({ action: 'refund', escrow, tradeId: input.binding.tradeId });
      const refunding = await revertedIntent({ binding: input.binding, action: 'refund', expectedEscrowState: refund.expectedEscrowState, call: refund.call },
        'early refund');
      assert.ok(refunding.included < BigInt(terms.escrowExpirySeconds), 'the refund was included before the deadline');
      assert.equal(refunding.escrowState, 'funded', 'the reverted refund left the escrow funded');
      for (const tag of ['latest', 'finalized']) assert.equal(await stateAt(input.binding.tradeId, tag), 'funded', `funded at the ${tag} head after the refund`);
      await refusedCopy(client, terms, [funding.intentId, refunding.intentId], 'a finalized fund + reverted refund pair on a funded escrow');
      pass('retention: fund + reverted refund, escrow still funded -> NATIVE_PROOF_REQUIRED under a granting closure');

      // Release at or after the deadline: BasicEscrow's release requires block.timestamp < deadline, so it reverts and
      // the escrow stays funded.
      await rpc('evm_setNextBlockTimestamp', [Number(terms.escrowExpirySeconds)]);
      await mine();
      const release = escrowCallFor({ action: 'release', escrow, tradeId: input.binding.tradeId });
      const releasing = await revertedIntent({ binding: input.binding, action: 'release', expectedEscrowState: release.expectedEscrowState,
        call: release.call }, 'late release');
      assert.ok(releasing.included >= BigInt(terms.escrowExpirySeconds), 'the release was included at or after the deadline');
      assert.equal(releasing.escrowState, 'funded', 'the reverted release left the escrow funded');
      for (const tag of ['latest', 'finalized']) assert.equal(await stateAt(input.binding.tradeId, tag), 'funded', `funded at the ${tag} head after the release`);
      await refusedCopy(client, terms, [funding.intentId, releasing.intentId], 'a finalized fund + reverted release pair on a funded escrow');
      pass('retention: fund + reverted release, escrow still funded -> NATIVE_PROOF_REQUIRED under a granting closure');

      // Neither failed exit may prevent an explicit refund to the fixed seller after expiry.
      const timeout = val(await client.life.prepare({ binding: input.binding, action: 'refund',
        expectedEscrowState: refund.expectedEscrowState, call: refund.call }), 'timeout refund prepare');
      const sellerBefore = BigInt(await rpc('eth_getBalance', [seller, 'latest']));
      const sent = val(await client.life.submit(timeout), 'timeout refund submit');
      await mine();
      const refunded = await reconcileUntil(client.life, timeout.intentId, 'finalized', 'timeout refund finality');
      assert.deepEqual([refunded.evidence, refunded.intent.submission.hash, refunded.escrowState], ['receipt', sent.hash, 'refunded']);
      const receipt = await rpc('eth_getTransactionReceipt', [sent.hash]);
      const fee = BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice);
      assert.equal(BigInt(await rpc('eth_getBalance', [seller, 'latest'])), sellerBefore + BigInt(terms.amountBaseUnits) - fee);
      assert.equal((await client.life.prepare({ binding: input.binding, action: 'refund',
        expectedEscrowState: refund.expectedEscrowState, call: refund.call })).error?.code, 'CONFLICT', 'no duplicate refund');
      const copy = await copyTradeJournal(client, storePath, input.binding.tradeId);
      const reviewer = await openClient(storePath, copy.profileId, escrow, request, true);
      try {
        const { retention, dispose } = retentionFor(reviewer, payoutClosureFor(reviewer, domain, terms));
        try {
          const writes = reviewer.store.writes;
          const plan = val(await retention.reviewRetention(Date.now() + RETENTION_REVIEW_AGE_MS), 'refunded retention review');
          assert.deepEqual([plan.reviewedDeleteCount, plan.protectedCount], [4, 0], 'fund, two reverted exits and final refund');
          assert.equal(reviewer.store.writes, writes, 'review alone never deletes refunded records');
        } finally { dispose(); }
      } finally { reviewer.close(); }
      pass('timeout refund: full principal less gas to the seller, duplicate refused, retention review succeeds after finality');

      // Fund after the acceptance window: BasicEscrow's fund requires block.timestamp < acceptBeforeSeconds, so it
      // reverts and no escrow exists.
      const lateFund = await revertedIntent(lateInput, 'late fund');
      assert.ok(lateFund.included >= BigInt(lateTerms.acceptBeforeSeconds), 'the fund was included after its acceptance window');
      assert.equal(lateFund.escrowState, 'absent', 'the reverted fund left no escrow');
      for (const tag of ['latest', 'finalized']) assert.equal(await stateAt(lateInput.binding.tradeId, tag), 'absent', `absent at the ${tag} head`);
      await refusedCopy(client, lateTerms, [lateFund.intentId], 'a reverted fund with no escrow');
      pass('retention: a reverted fund, escrow absent (neither funded nor released/refunded) -> NATIVE_PROOF_REQUIRED under a granting closure');
    } finally { client.close(); }
  }
  console.log(`\n${results.length} reconcile checks passed`);
}

let failed = false;
try { await main(); }
catch (error) { failed = true; console.error(error); }
finally {
  if (anvil && anvil.exitCode === null) {
    anvil.kill('SIGKILL');
    await new Promise(resolve => anvil.once('exit', resolve));
  }
  if (workDir) rmSync(workDir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
