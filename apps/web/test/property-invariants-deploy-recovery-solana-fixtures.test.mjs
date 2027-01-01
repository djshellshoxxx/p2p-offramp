/**
 * Deterministic seeded property-based invariant suite for Sepolia Deploy, EVM Recovery Builder,
 * Solana Independent Vector Derivation, Solana Localnet Harness & Vault/Reader Fixtures, and
 * Localnet / Solana Manual-Risk, Send-Evidence, Payout-Diagnostics & Withheld-Send Oracles.
 *
 * Production & harness targets covered (12 modules, zero production edits, zero external network):
 *   1. scripts/sepolia/deploy.mjs
 *   2. scripts/recovery/build-evm.mjs
 *   3. contracts/solana/vectors/derive.mjs
 *   4. contracts/solana/localnet/tool-path.mjs
 *   5. contracts/solana/localnet/client-vault.mjs
 *   6. contracts/solana/localnet/reader-check.mjs
 *   7. scripts/lib/localnet-manual-risk.mjs
 *   8. scripts/lib/localnet-send-evidence.mjs
 *   9. scripts/lib/solana-localnet-manual-risk.mjs
 *  10. scripts/lib/solana-localnet-payout-diagnostics.mjs
 *  11. scripts/lib/solana-localnet-withheld-send.mjs
 *  12. scripts/lib/solana-withheld-transport-qualification.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { accessSync, constants as fsConstants, existsSync, readFileSync } from 'node:fs';
import fsPromises, { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ed25519 } from '@noble/curves/ed25519.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';

import { DeployError, broadcastPreparedDeployment, deploy } from '../../../scripts/sepolia/deploy.mjs';
import { hexToBytes, keccakHex, SEPOLIA } from '../../../scripts/sepolia/lib.mjs';
import { PENDING_FILE } from '../../../scripts/sepolia/record-deployment.mjs';
import {
  buildConfiguredEvmRecovery,
  buildEvmRecoveryPackage,
  readAcceptedEvmRecoveryRelease,
} from '../../../scripts/recovery/build-evm.mjs';
import { registryFixture } from '../../../packages/security/test/lib/release-registry-fixture.mjs';
import { verifyRelease } from '../../../packages/security/src/release-manifest.ts';
import {
  ATA_PROGRAM_ID,
  FIXTURE_PATH,
  FORMAT as SOLANA_VECTOR_FORMAT,
  MINTS,
  MINT_ASCII,
  PROGRAM_ID,
  PROGRAM_ID_ASCII,
  SPL_PROGRAM_ID,
  base58Decode,
  base58Encode,
  buildFixture,
  createProgramAddress,
  decodeKey,
  discriminator,
  findAta,
  findProgramAddress,
  isOnCurve,
  render as renderSolanaVectors,
  sha256 as deriveSha256,
  toHex,
} from '../../../contracts/solana/vectors/derive.mjs';
import { confinedPath, resolveTool as resolveSolanaTool } from '../../../contracts/solana/localnet/tool-path.mjs';
import {
  createEncryptedClientJournal,
  migrateClientJournal,
  prepareWithCancellationRetirement,
} from '../../../contracts/solana/localnet/client-vault.mjs';
import {
  DEPLOYMENT_ID as READER_DEPLOYMENT_ID,
  NETWORK_ID as READER_NETWORK_ID,
  createReaderCheck,
  termsOf,
} from '../../../contracts/solana/localnet/reader-check.mjs';
import { createSolanaEscrowClient } from '../../../packages/chain-solana/src/compose.ts';
import { SOLANA_VAULT_JOURNAL_FORMAT_V2, solanaJournalRecordId } from '../../../packages/chain-solana/src/vaultjournal.ts';
import { encodeSolanaTerms } from '../../../packages/domain/index.ts';
import {
  CHAIN_TIME,
  COMPILED_GENESIS,
  MINT as SUPPORT_MINT,
  PIN as SUPPORT_PIN,
  PROGRAM as SUPPORT_PROGRAM,
  SPL_PROGRAM,
  bindingOf,
  escrowPda,
  makeRegistry,
  makeTerms,
  makeWorld,
  vaultPda,
} from '../../../packages/chain-solana/test/support.mjs';
import {
  BUYER as SOL_BUYER,
  CHAIN as SOL_CHAIN,
  MARGINS as SOL_MARGINS,
  SELLER as SOL_SELLER,
  makeCluster,
  makeWallet,
} from '../../../packages/chain-solana/test/lifecycle-support.mjs';
import { confirmManualRisk } from '../../../scripts/lib/localnet-manual-risk.mjs';
import { assertLocalnetSendMarked } from '../../../scripts/lib/localnet-send-evidence.mjs';
import {
  acknowledgeAndConnect,
  acknowledgeSolanaRisk,
  acknowledgeSolanaRiskInBrowser,
  assertSolanaRiskRecord,
} from '../../../scripts/lib/solana-localnet-manual-risk.mjs';
import {
  assertPayoutJournalTerminal,
  withSolanaPayoutDiagnostics,
} from '../../../scripts/lib/solana-localnet-payout-diagnostics.mjs';
import { rejectWithheldSolanaSend } from '../../../scripts/lib/solana-localnet-withheld-send.mjs';
import {
  MAX_TRANSPORT_TRIALS,
  WARM_READS,
  qualifyWarmedSolanaTransport,
} from '../../../scripts/lib/solana-withheld-transport-qualification.mjs';

const ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const TSX_IMPORT = resolve(ROOT, 'scripts/test-support/register-tsx.mjs');
const ENC = new TextEncoder();

const FIXED_GIT_ENV = Object.freeze({
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'PBT Fixture',
  GIT_AUTHOR_EMAIL: 'pbt@example.invalid',
  GIT_COMMITTER_NAME: 'PBT Fixture',
  GIT_COMMITTER_EMAIL: 'pbt@example.invalid',
  GIT_AUTHOR_DATE: '2027-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2027-01-01T00:00:00Z',
});

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randHex(rng, bytes) {
  let out = '';
  for (let i = 0; i < bytes; i++) out += Math.floor(rng() * 256).toString(16).padStart(2, '0');
  return out;
}

function randBytes(rng, len) {
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = Math.floor(rng() * 256);
  return out;
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

async function withTempDir(prefix, fn) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function writeTree(base, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(base, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content);
  }
}

function gitRun(cwd, args) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
    cwd,
    env: FIXED_GIT_ENV,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30_000,
  }).trim();
}

async function withLoopbackServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', ok);
  });
  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}/`;
  try {
    return await fn(url, server);
  } finally {
    await new Promise(ok => server.close(ok));
  }
}

function deriveEvmAddress(privHex) {
  const key = hexToBytes(privHex);
  try {
    return '0x' + keccakHex(secp256k1.getPublicKey(key, false).subarray(1)).slice(24);
  } finally {
    key.fill(0);
  }
}

// ============================================================================
// TEST 1: scripts/sepolia/deploy.mjs
// ============================================================================
test('PBT: sepolia/deploy.mjs attempt-guard persistence, broadcast uncertainty, pre-broadcast guards & CLI', async () => {
  const seed = 0x10910001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=sepolia-deploy`;

  // 1. DeployError preserves code and details.
  const de = new DeployError('BROADCAST_UNCERTAIN', { from: '0x' + '11'.repeat(20), nonce: '7', deploymentId: 'escrow-sepolia-v1' });
  assert.equal(de instanceof Error && de.name === 'DeployError' && de.code === 'BROADCAST_UNCERTAIN', true, `${tag}: DeployError sets name and code`);
  assert.equal(de.nonce, '7', `${tag}: DeployError attaches details`);

  const privKeyHex = randHex(rng, 32);
  const deployer = deriveEvmAddress(privKeyHex);
  const txHash = '0x' + randHex(rng, 32);
  const contractAddr = '0x' + randHex(rng, 20);
  const validPubEndpoint = 'https://rpc.sepolia.example/';

  await withTempDir('pbt-sepolia-deploy-', async base => {
    // 2. broadcastPreparedDeployment: writes durable attempt guard BEFORE runForge executes & validates recorded tx!
    const okOutDir = join(base, 'ok-out');
    const okBroadcastDir = join(base, 'ok-broadcast');
    let guardObservedBeforeForge = null;
    let forgeInvocation = null;

    const created = await broadcastPreparedDeployment({
      env: { SEPOLIA_DEPLOYER_PRIVATE_KEY: privKeyHex, PATH: '/usr/bin', HOME: base },
      rpc: async (method, params) => {
        if (method === 'eth_getTransactionCount') {
          assert.deepEqual(params, [deployer, 'pending'], `${tag}: queries pending nonce for exact deployer`);
          return '0x5';
        }
        throw new Error(`unexpected rpc ${method}`);
      },
      from: deployer,
      outDir: okOutDir,
      broadcastDir: okBroadcastDir,
      deploymentId: 'escrow-sepolia-v9',
      runForge: async (bin, args, opts) => {
        // Attempt guard MUST ALREADY be persisted on disk BEFORE Forge broadcasts!
        guardObservedBeforeForge = JSON.parse(await readFile(join(okOutDir, PENDING_FILE), 'utf8'));
        forgeInvocation = { bin, args, cwd: opts.cwd, env: opts.env };
        await writeTree(okBroadcastDir, {
          'DeployBasicEscrow.s.sol/11155111/run-latest.json': JSON.stringify({
            transactions: [
              { transactionType: 'CALL', contractName: 'Other', hash: '0x' + 'aa'.repeat(32) },
              {
                transactionType: 'CREATE',
                contractName: 'BasicEscrow',
                hash: txHash,
                contractAddress: contractAddr.toUpperCase(),
                transaction: { from: deployer.toUpperCase(), nonce: '0x5' },
              },
            ],
          }),
        });
      },
    });
    assert.equal(guardObservedBeforeForge.format, 'p2p-offramp/deployment-attempt/v1', `${tag}: pre-broadcast attempt guard format exact`);
    assert.equal(guardObservedBeforeForge.state, 'broadcast-unknown', `${tag}: pre-broadcast attempt guard state is broadcast-unknown`);
    assert.equal(guardObservedBeforeForge.chainId, SEPOLIA.chainId.toString(), `${tag}: attempt guard binds Sepolia chainId`);
    assert.equal(guardObservedBeforeForge.from, deployer, `${tag}: attempt guard binds deployer address`);
    assert.equal(guardObservedBeforeForge.nonce, '5', `${tag}: attempt guard binds decimal nonce`);
    assert.equal(guardObservedBeforeForge.tx, null, `${tag}: pre-broadcast attempt guard tx is null`);
    assert.equal(guardObservedBeforeForge.address, null, `${tag}: pre-broadcast attempt guard address is null`);
    assert.equal(guardObservedBeforeForge.deploymentId, 'escrow-sepolia-v9', `${tag}: attempt guard names deploymentId`);
    assert.match(guardObservedBeforeForge.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, `${tag}: attempt guard records ISO-8601 at timestamp`);
    assert.equal(resolve(forgeInvocation.cwd), resolve(ROOT, 'contracts/evm'), `${tag}: runForge executes in contracts/evm directory (kills N1.01)`);
    assert.equal(forgeInvocation.env.FOUNDRY_OFFLINE, 'true', `${tag}: runForge runs with FOUNDRY_OFFLINE=true`);
    assert.equal(forgeInvocation.env.FOUNDRY_BROADCAST, okBroadcastDir, `${tag}: runForge receives isolated FOUNDRY_BROADCAST dir`);
    assert.equal(forgeInvocation.env.SEPOLIA_DEPLOYER_PRIVATE_KEY, '0x' + privKeyHex, `${tag}: runForge receives 0x-normalized deployer key`);
    assert.deepEqual(
      forgeInvocation.args,
      ['script', 'script/DeployBasicEscrow.s.sol:DeployBasicEscrow', '--rpc-url', 'sepolia', '--broadcast', '--slow'],
      `${tag}: runForge receives exact Forge script, sepolia rpc alias, --broadcast, and --slow arguments`,
    );
    assert.equal(created.hash, txHash, `${tag}: broadcastPreparedDeployment returns matching BasicEscrow CREATE tx`);

    // Second broadcastPreparedDeployment against same outDir (existing attempt guard) MUST refuse BEFORE invoking runForge!
    let secondForgeCalls = 0;
    await assert.rejects(
      () => broadcastPreparedDeployment({
        env: { SEPOLIA_DEPLOYER_PRIVATE_KEY: privKeyHex, PATH: '/usr/bin', HOME: base },
        rpc: async () => '0x6',
        from: deployer,
        outDir: okOutDir,
        broadcastDir: join(base, 'ok-broadcast-2'),
        deploymentId: 'escrow-sepolia-v9',
        runForge: async () => { secondForgeCalls++; },
      }),
      err => err instanceof DeployError && err.code === 'UNRECORDED_DEPLOYMENT_PENDING' && err.from === deployer && err.nonce === '6' && err.deploymentId === 'escrow-sepolia-v9',
      `${tag}: existing attempt guard fails closed with UNRECORDED_DEPLOYMENT_PENDING`,
    );
    assert.equal(secondForgeCalls, 0, `${tag}: EEXIST attempt guard prevents second Forge invocation`);

    // Non-EEXIST filesystem error on open(..., 'wx') MUST rethrow raw FS error, NOT UNRECORDED_DEPLOYMENT_PENDING (root-independent via fsPromises.open fault injection)!
    const eioOutDir = join(base, 'eio-out');
    const eioPendingPath = resolve(eioOutDir, PENDING_FILE);
    const origOpen = fsPromises.open;
    let injectedOpenCalls = 0;
    fsPromises.open = async function (targetPath, ...rest) {
      if (targetPath === eioPendingPath) {
        injectedOpenCalls++;
        throw Object.assign(new Error('synthetic EIO on attempt guard open'), { code: 'EIO' });
      }
      return origOpen.call(this, targetPath, ...rest);
    };
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        () => broadcastPreparedDeployment({
          env: { SEPOLIA_DEPLOYER_PRIVATE_KEY: privKeyHex, PATH: '/usr/bin', HOME: base },
          rpc: async () => '0x6',
          from: deployer,
          outDir: eioOutDir,
          broadcastDir: join(base, 'eio-bc'),
          deploymentId: 'escrow-sepolia-v9',
          runForge: async () => { throw new Error('must not run'); },
        }),
        err => !(err instanceof DeployError) && err?.code === 'EIO',
        `${tag}: non-EEXIST open failure rethrows raw EIO rather than UNRECORDED_DEPLOYMENT_PENDING`,
      );
      assert.equal(injectedOpenCalls, 1, `${tag}: deterministic EIO fault injected on attempt guard open`);
    } finally {
      fsPromises.open = origOpen;
      syncBuiltinESMExports();
    }

    // Omitting deploymentId omits deploymentId field from attempt guard!
    const unnamedOutDir = join(base, 'unnamed-out');
    await assert.rejects(
      () => broadcastPreparedDeployment({
        env: { SEPOLIA_DEPLOYER_PRIVATE_KEY: privKeyHex, PATH: '/usr/bin', HOME: base },
        rpc: async () => '0x0',
        from: deployer,
        outDir: unnamedOutDir,
        runForge: async () => { throw new Error('forge crashed'); },
      }),
      err => err instanceof DeployError && err.code === 'BROADCAST_UNCERTAIN' && !Object.hasOwn(err, 'deploymentId'),
      `${tag}: unnamed broadcast error omits deploymentId and keeps guard`,
    );
    const unnamedGuard = JSON.parse(await readFile(join(unnamedOutDir, PENDING_FILE), 'utf8'));
    assert.equal(Object.hasOwn(unnamedGuard, 'deploymentId'), false, `${tag}: unnamed attempt guard omits deploymentId property`);

    // Exhaustive BROADCAST_UNCERTAIN matrix (all preserve durable attempt guard on disk!):
    for (const [label, txs, shouldThrowForge] of [
      ['forge-throws-no-artifact', null, true],
      ['non-array-transactions', 'not-an-array', false],
      ['zero-matching-create', [{ transactionType: 'CALL', contractName: 'BasicEscrow', hash: txHash, transaction: { from: deployer, nonce: '0x5' } }], false],
      ['wrong-contract-name', [{ transactionType: 'CREATE', contractName: 'OtherContract', hash: txHash, transaction: { from: deployer, nonce: '0x5' } }], false],
      ['two-creates', [
        { transactionType: 'CREATE', contractName: 'BasicEscrow', hash: txHash, transaction: { from: deployer, nonce: '0x5' } },
        { transactionType: 'CREATE', contractName: 'BasicEscrow', hash: '0x' + 'bb'.repeat(32), transaction: { from: deployer, nonce: '0x5' } },
      ], false],
      ['bad-hash-format', [{ transactionType: 'CREATE', contractName: 'BasicEscrow', hash: '0x1234', transaction: { from: deployer, nonce: '0x5' } }], false],
      ['uppercase-hash', [{ transactionType: 'CREATE', contractName: 'BasicEscrow', hash: '0x' + txHash.slice(2).toUpperCase(), transaction: { from: deployer, nonce: '0x5' } }], false],
      ['wrong-sender', [{ transactionType: 'CREATE', contractName: 'BasicEscrow', hash: txHash, transaction: { from: '0x' + '99'.repeat(20), nonce: '0x5' } }], false],
      ['wrong-nonce', [{ transactionType: 'CREATE', contractName: 'BasicEscrow', hash: txHash, transaction: { from: deployer, nonce: '0x6' } }], false],
      ['unparseable-nonce', [{ transactionType: 'CREATE', contractName: 'BasicEscrow', hash: txHash, transaction: { from: deployer, nonce: 'not-a-num' } }], false],
    ]) {
      const subOut = join(base, `uncertain-${label}`);
      const subBroadcast = join(base, `uncertain-bc-${label}`);
      await assert.rejects(
        () => broadcastPreparedDeployment({
          env: { SEPOLIA_DEPLOYER_PRIVATE_KEY: privKeyHex, PATH: '/usr/bin', HOME: base },
          rpc: async () => '0x5',
          from: deployer,
          outDir: subOut,
          broadcastDir: subBroadcast,
          deploymentId: 'escrow-sepolia-v9',
          runForge: async () => {
            if (txs !== null) {
              await writeTree(subBroadcast, { 'DeployBasicEscrow.s.sol/11155111/run-latest.json': JSON.stringify({ transactions: txs }) });
            }
            if (shouldThrowForge) throw new Error('simulated forge failure');
          },
        }),
        err => err instanceof DeployError && err.code === 'BROADCAST_UNCERTAIN' && err.from === deployer && err.nonce === '5' && err.deploymentId === 'escrow-sepolia-v9',
        `${tag} uncertain=${label}: throws BROADCAST_UNCERTAIN with details`,
      );
      const retainedGuard = JSON.parse(await readFile(join(subOut, PENDING_FILE), 'utf8'));
      assert.equal(retainedGuard.state, 'broadcast-unknown', `${tag} uncertain=${label}: durable attempt guard remains on disk`);
    }

    // 3. deploy() pre-broadcast guards against a real loopback JSON-RPC server (zero external network)!
    const rpcState = {
      chainIdHex: '0xaa36a7',
      genesisHash: SEPOLIA.genesisHash,
      balanceWei: 10n ** 15n,
      nonceCalls: 0,
      lastBalanceAddr: null,
      lastBalanceBlockTag: null,
    };
    const regFixture = registryFixture();
    const regObj = JSON.parse(Buffer.from(regFixture.registryBytes).toString('utf8'));
    regObj.networks[0].deployments[0].id = 'escrow-sepolia-already-listed';
    const registryPath = join(base, 'sepolia.registry.json');
    await writeFile(registryPath, JSON.stringify(regObj));

    const dirtyRoot = join(base, 'dirty-repo');
    await mkdir(dirtyRoot, { recursive: true });
    gitRun(dirtyRoot, ['init', '-b', 'main']);
    await writeTree(dirtyRoot, {
      'contracts/evm/src/BasicEscrow.sol': '// base\n',
      'registry/testnet/sepolia.signed-deployments.json': JSON.stringify({
        format: 'p2p-offramp/testnet-signed-deployments/v1',
        channel: 'sepolia-testnet',
        lastSequence: 1,
        lastManifestSha256: randHex(rng, 32),
        abiSha256: randHex(rng, 32),
        deployments: [
          {
            networkId: 'sepolia',
            id: 'escrow-sepolia-signed',
            address: contractAddr,
            runtimeKeccak: randHex(rng, 32),
            artifactSha256: randHex(rng, 32),
            firstSequence: 1,
          },
        ],
        keyId: randHex(rng, 32),
        signature: 'A'.repeat(86),
      }),
    });
    gitRun(dirtyRoot, ['add', '-A']);
    gitRun(dirtyRoot, ['commit', '-m', 'init']);
    // Make working tree dirty under contracts/evm so checkCleanSource fails with DIRTY_SOURCE!
    await writeFile(join(dirtyRoot, 'contracts/evm/src/BasicEscrow.sol'), '// modified\n');

    await withLoopbackServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        let result;
        if (body.method === 'eth_chainId') result = rpcState.chainIdHex;
        else if (body.method === 'eth_getBlockByNumber') result = { number: '0x0', hash: rpcState.genesisHash };
        else if (body.method === 'eth_getBalance') {
          rpcState.lastBalanceAddr = body.params[0];
          rpcState.lastBalanceBlockTag = body.params[1];
          result = '0x' + rpcState.balanceWei.toString(16);
        } else if (body.method === 'eth_getTransactionCount') {
          rpcState.nonceCalls++;
          result = '0x0';
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
      });
    }, async rpcUrl => {
      const baseOpts = () => ({
        env: { SEPOLIA_RPC_URL: rpcUrl, SEPOLIA_DEPLOYER_PRIVATE_KEY: privKeyHex, PATH: '/usr/bin', HOME: base },
        publicEndpoint: validPubEndpoint,
        deploymentId: 'escrow-sepolia-fresh',
        outDir: join(base, 'fresh-deploy-out'),
        registryPath,
        root: dirtyRoot,
      });

      // (a) Invalid public endpoint
      await assert.rejects(() => deploy({ ...baseOpts(), publicEndpoint: 'http://insecure.invalid/' }), err => err.code === 'PUBLIC_ENDPOINT_INVALID', `${tag}: http publicEndpoint refused`);

      // (b1) Public endpoint leaks credential/key-like label from SEPOLIA_RPC_URL (with no crosscheck URL) -> PUBLIC_ENDPOINT_IS_PRIVATE_RPC!
      await assert.rejects(
        () => deploy({
          ...baseOpts(),
          publicEndpoint: 'https://sepoliaprivateprimary1234.example/',
          env: { SEPOLIA_RPC_URL: 'https://sepoliaprivateprimary1234.example/v2/key', SEPOLIA_DEPLOYER_PRIVATE_KEY: privKeyHex, PATH: '/usr/bin', HOME: base },
        }),
        err => err instanceof DeployError && err.code === 'PUBLIC_ENDPOINT_IS_PRIVATE_RPC',
        `${tag}: publicEndpoint leaking SEPOLIA_RPC_URL host label refused with PUBLIC_ENDPOINT_IS_PRIVATE_RPC`,
      );

      // (b2) Public endpoint leaks credential/key-like label from SEPOLIA_CROSSCHECK_RPC_URL -> PUBLIC_ENDPOINT_IS_PRIVATE_RPC!
      await assert.rejects(
        () => deploy({
          ...baseOpts(),
          publicEndpoint: 'https://sepoliaprivatekeyhost1234.example/',
          env: { ...baseOpts().env, SEPOLIA_CROSSCHECK_RPC_URL: 'https://sepoliaprivatekeyhost1234.example/v2/key' },
        }),
        err => err instanceof DeployError && err.code === 'PUBLIC_ENDPOINT_IS_PRIVATE_RPC',
        `${tag}: publicEndpoint leaking private crosscheck RPC host label refused with PUBLIC_ENDPOINT_IS_PRIVATE_RPC`,
      );

      // (c) Invalid deploymentId
      for (const badId of [undefined, '', 'BAD!', 'has space', '../escape']) {
        await assert.rejects(
          () => deploy({ ...baseOpts(), deploymentId: badId }),
          err => err instanceof DeployError && err.code === 'DEPLOYMENT_ID_INVALID',
          `${tag} badId=${String(badId)}: refused with DEPLOYMENT_ID_INVALID`,
        );
      }

      // (d) Existing pending-deploy.json blocks second deploy and surfaces tx/address/from/nonce/deploymentId!
      const blockedOut = join(base, 'blocked-out');
      await writeTree(blockedOut, {
        [PENDING_FILE]: JSON.stringify({ tx: txHash, address: contractAddr, from: deployer, nonce: '9', deploymentId: 'escrow-sepolia-prev' }),
      });
      await assert.rejects(
        () => deploy({ ...baseOpts(), outDir: blockedOut }),
        err => err instanceof DeployError && err.code === 'UNRECORDED_DEPLOYMENT_PENDING' && err.tx === txHash && err.address === contractAddr && err.from === deployer && err.nonce === '9' && err.deploymentId === 'escrow-sepolia-prev',
        `${tag}: existing pending-deploy.json blocks deploy and preserves all pending metadata`,
      );

      // (e1) Rebound deploymentId in registryPath -> DEPLOYMENT_ID_REBOUND
      await assert.rejects(
        () => deploy({ ...baseOpts(), deploymentId: 'escrow-sepolia-already-listed' }),
        err => err instanceof DeployError && err.code === 'DEPLOYMENT_ID_REBOUND',
        `${tag}: deploymentId already in registry refused with DEPLOYMENT_ID_REBOUND`,
      );

      // (e2) Rebound deploymentId in signed deployment ledger (registry/testnet/sepolia.signed-deployments.json) -> DEPLOYMENT_ID_REBOUND
      await assert.rejects(
        () => deploy({ ...baseOpts(), deploymentId: 'escrow-sepolia-signed' }),
        err => err instanceof DeployError && err.code === 'DEPLOYMENT_ID_REBOUND',
        `${tag}: deploymentId already in signed-deployments ledger refused with DEPLOYMENT_ID_REBOUND`,
      );

      // (f) Wrong chainId -> WRONG_CHAIN
      rpcState.chainIdHex = '0x1';
      await assert.rejects(
        () => deploy(baseOpts()),
        err => err instanceof DeployError && err.code === 'WRONG_CHAIN',
        `${tag}: wrong chainId refused with WRONG_CHAIN`,
      );
      rpcState.chainIdHex = '0xaa36a7';

      // (g1) Wrong genesisHash -> WRONG_GENESIS
      rpcState.genesisHash = '0x' + '00'.repeat(32);
      await assert.rejects(
        () => deploy(baseOpts()),
        err => err instanceof DeployError && err.code === 'WRONG_GENESIS',
        `${tag}: wrong genesisHash refused with WRONG_GENESIS`,
      );

      // (g2) Custom expectGenesis matching custom RPC genesis passes genesis guard and reaches balance guard!
      const customGenesis = '0x' + randHex(rng, 32);
      rpcState.genesisHash = customGenesis;
      rpcState.balanceWei = 0n;
      await assert.rejects(
        () => deploy({ ...baseOpts(), expectGenesis: customGenesis }),
        err => err instanceof DeployError && err.code === 'DEPLOYER_UNFUNDED',
        `${tag}: custom expectGenesis matches custom RPC genesis and advances to balance check`,
      );
      rpcState.genesisHash = SEPOLIA.genesisHash;

      // (h) Missing or malformed deployer private key -> DEPLOYER_KEY_MISSING
      for (const badKey of [undefined, '', '0x1234', 'z'.repeat(64)]) {
        await assert.rejects(
          () => deploy({ ...baseOpts(), env: { ...baseOpts().env, SEPOLIA_DEPLOYER_PRIVATE_KEY: badKey } }),
          err => err instanceof DeployError && err.code === 'DEPLOYER_KEY_MISSING',
          `${tag} badKey=${String(badKey)}: refused with DEPLOYER_KEY_MISSING`,
        );
      }

      // (i) Unfunded deployer with 0x-prefixed UPPERCASE hex key -> DEPLOYER_UNFUNDED, exact address & 'latest' block tag!
      rpcState.balanceWei = 10n ** 15n - 1n;
      rpcState.lastBalanceAddr = null;
      rpcState.lastBalanceBlockTag = null;
      await assert.rejects(
        () => deploy({ ...baseOpts(), env: { ...baseOpts().env, SEPOLIA_DEPLOYER_PRIVATE_KEY: '0x' + privKeyHex.toUpperCase() } }),
        err => err instanceof DeployError && err.code === 'DEPLOYER_UNFUNDED',
        `${tag}: 0x-prefixed uppercase private key accepted and unfunded balance refused with DEPLOYER_UNFUNDED`,
      );
      assert.equal(rpcState.lastBalanceAddr, deployer, `${tag}: deploy derives exact secp256k1 deployer address before balance check`);
      assert.equal(rpcState.lastBalanceBlockTag, 'latest', `${tag}: deploy queries eth_getBalance at latest block tag`);

      // (j) Exact minBalanceWei passes balance check and reaches checkCleanSource -> DIRTY_SOURCE!
      rpcState.balanceWei = 10n ** 15n;
      await assert.rejects(
        () => deploy(baseOpts()),
        err => err.code === 'DIRTY_SOURCE',
        `${tag}: funded deployer on dirty contracts/evm fails checkCleanSource with DIRTY_SOURCE`,
      );
      assert.equal(rpcState.nonceCalls, 0, `${tag}: no pre-broadcast guard ever reaches nonce/broadcast phase`);
    });

    // 4. CLI isMain tests (spawnSync with register-tsx)!
    const cliDeploy = resolve(ROOT, 'scripts/sepolia/deploy.mjs');
    const cleanCliEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: base };
    for (const [label, args, expectedCode] of [
      ['repeated-option', ['--public-endpoint', validPubEndpoint, '--deployment-id', 'escrow-sepolia-v1', '--deployment-id', 'escrow-sepolia-v2'], 'OPTION_REPEATED'],
      ['bad-endpoint', ['--public-endpoint', 'http://insecure.invalid/'], 'PUBLIC_ENDPOINT_INVALID'],
      ['bad-deployment-id', ['--public-endpoint', validPubEndpoint, '--deployment-id', 'INVALID!'], 'DEPLOYMENT_ID_INVALID'],
      ['default-deployment-id-reaches-rpc', ['--public-endpoint', validPubEndpoint], 'RPC_URL_MISSING'],
    ]) {
      const r = spawnSync(process.execPath, ['--import', TSX_IMPORT, cliDeploy, ...args], {
        cwd: ROOT,
        env: cleanCliEnv,
        encoding: 'utf8',
        timeout: 30_000,
      });
      assert.equal(r.status, 1, `${tag} cli=${label}: exits 1`);
      const errJson = JSON.parse(r.stderr);
      assert.equal(errJson.ok, false, `${tag} cli=${label}: stderr JSON ok=false`);
      assert.equal(errJson.code, expectedCode, `${tag} cli=${label}: stderr JSON code=${expectedCode}`);
    }
  });
});

// ============================================================================
// TEST 2: scripts/recovery/build-evm.mjs
// ============================================================================
test('PBT: recovery/build-evm.mjs rollback floor, KEY_UNPINNED fail-closed, Vite SSR package checksums & CLI', async () => {
  const seed = 0x10920001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=recovery-build-evm`;

  const abiPath = 'contracts/evm/abi/BasicEscrow.json';
  const abiBytes = new Uint8Array(await readFile(resolve(ROOT, abiPath)));
  const readmeBytes = await readFile(resolve(ROOT, 'docs/recovery/CANONICAL-EVM.md'));

  await withTempDir('pbt-build-evm-', async base => {
    // 1. readAcceptedEvmRecoveryRelease: missing -> null; valid -> frozen; tamper/symlink/dir/size/dup -> RELEASE_ROLLBACK!
    const accRoot = join(base, 'accepted-root');
    const accDir = join(accRoot, 'registry/testnet');
    const accFile = join(accDir, 'sepolia.accepted.json');
    await mkdir(accDir, { recursive: true });
    assert.equal(await readAcceptedEvmRecoveryRelease(accRoot), null, `${tag}: missing sepolia.accepted.json returns null`);

    const validSha = randHex(rng, 32);
    // sequence=1 lower bound and exact 8192-byte upper bound MUST both pass!
    await writeFile(accFile, JSON.stringify({ sequence: 1, manifestSha256: validSha }));
    const accMin = await readAcceptedEvmRecoveryRelease(accRoot);
    assert.deepEqual(accMin, { sequence: 1, manifestSha256: validSha }, `${tag}: accepted-release sequence=1 lower bound accepted`);
    assert.equal(Object.isFrozen(accMin), true, `${tag}: accepted-release object is frozen`);

    const exactPayload = JSON.stringify({ sequence: 7, manifestSha256: validSha });
    const padded8192 = exactPayload + ' '.repeat(8192 - Buffer.byteLength(exactPayload));
    assert.equal(Buffer.byteLength(padded8192), 8192, `${tag}: padded payload is exact 8192 bytes`);
    await writeFile(accFile, padded8192);
    const acc = await readAcceptedEvmRecoveryRelease(accRoot);
    assert.deepEqual(acc, { sequence: 7, manifestSha256: validSha }, `${tag}: exact 8192-byte accepted-release parsed accurately`);
    assert.equal(Object.isFrozen(acc), true, `${tag}: 8192-byte accepted-release object is frozen`);

    // Non-ENOENT lstat failure (regular file at <root>/registry -> ENOTDIR) MUST fail closed with RELEASE_ROLLBACK!
    const enotdirRoot = join(base, 'enotdir-root');
    await mkdir(enotdirRoot, { recursive: true });
    await writeFile(join(enotdirRoot, 'registry'), 'not-a-directory');
    await assert.rejects(
      () => readAcceptedEvmRecoveryRelease(enotdirRoot),
      err => err.code === 'RELEASE_ROLLBACK',
      `${tag}: non-ENOENT lstat failure (ENOTDIR) throws RELEASE_ROLLBACK`,
    );

    for (const [label, content] of [
      ['null', 'null'],
      ['array', '[]'],
      ['missing-sha', '{"sequence":1}'],
      ['extra-key', `{"sequence":1,"manifestSha256":"${validSha}","extra":1}`],
      ['dup-key', `{"sequence":1,"sequence":2,"manifestSha256":"${validSha}"}`],
      ['zero-seq', `{"sequence":0,"manifestSha256":"${validSha}"}`],
      ['float-seq', `{"sequence":1.5,"manifestSha256":"${validSha}"}`],
      ['uppercase-hex', `{"sequence":1,"manifestSha256":"${validSha.toUpperCase()}"}`],
      ['short-hex', `{"sequence":1,"manifestSha256":"${'a'.repeat(63)}"}`],
      ['over-8192', ' '.repeat(8193)],
      ['malformed', '{bad'],
    ]) {
      await writeFile(accFile, content);
      await assert.rejects(() => readAcceptedEvmRecoveryRelease(accRoot), err => err.code === 'RELEASE_ROLLBACK', `${tag} accBad=${label}: throws RELEASE_ROLLBACK`);
    }

    // Symlink & directory refusal on sepolia.accepted.json!
    const symTarget = join(base, 'valid-target.json');
    await writeFile(symTarget, JSON.stringify({ sequence: 9, manifestSha256: validSha }));
    await rm(accFile);
    await symlink(symTarget, accFile);
    await assert.rejects(() => readAcceptedEvmRecoveryRelease(accRoot), err => err.code === 'RELEASE_ROLLBACK', `${tag}: symlinked accepted-release throws RELEASE_ROLLBACK`);
    await rm(accFile);
    await mkdir(accFile);
    await assert.rejects(() => readAcceptedEvmRecoveryRelease(accRoot), err => err.code === 'RELEASE_ROLLBACK', `${tag}: directory accepted-release throws RELEASE_ROLLBACK`);

    // 2. buildConfiguredEvmRecovery: D2 fail-closed KEY_UNPINNED before reading any files or checking deploymentId!
    await assert.rejects(
      () => buildConfiguredEvmRecovery({ outDir: join(base, 'unpinned-out'), root: join(base, 'nonexistent'), deploymentId: 'INVALID!' }),
      err => err.code === 'KEY_UNPINNED',
      `${tag}: buildConfiguredEvmRecovery refuses KEY_UNPINNED before reading files`,
    );

    // 3. buildEvmRecoveryPackage: snapshot/proof/ABI/provider refusals AND full real Vite SSR packaging!
    const makeSignedFixture = (manifestAbiBytes, isCurrent) => {
      const fx = registryFixture({
        editManifest: m => {
          m.assets.push({ path: abiPath, bytes: manifestAbiBytes.length, sha256: sha256Hex(manifestAbiBytes) });
          m.assets.sort((a, b) => (a.path < b.path ? -1 : 1));
        },
      });
      fx.assets.push({ path: abiPath, bytes: manifestAbiBytes });
      const opts = isCurrent ? { ...fx.options, isCurrent } : fx.options;
      return { fx, opts };
    };

    let mainCurrentCalls = 0;
    const { fx: f, opts: fOpts } = makeSignedFixture(abiBytes, () => { mainCurrentCalls++; return true; });
    const checked = await verifyRelease(f.bytes, f.envelope, [f.key], 0, fOpts);
    assert.equal(checked.ok, true, `${tag}: synthetic release fixture verifies cleanly`);

    const pkgBaseOpts = {
      verifiedRelease: checked.value,
      registryPath: f.registryPath,
      registryBytes: f.registryBytes,
      abiPath,
      abiBytes,
      networkId: 'local-evm',
      deploymentId: 'escrow-fixture',
    };

    // Snapshot & guard refusal matrix!
    for (const [label, patch, expectedCode] of [
      ['buffer-subclass-registry', { registryBytes: Buffer.from(f.registryBytes) }, 'INVALID_INPUT'],
      ['empty-abi', { abiBytes: new Uint8Array(0) }, 'INVALID_INPUT'],
      ['over-1MiB-abi', { abiBytes: new Uint8Array(1024 * 1024 + 1) }, 'INVALID_INPUT'],
      ['cloned-proof-forged', { verifiedRelease: { ...checked.value } }, 'MANIFEST_UNSUPPORTED'],
      ['wrong-abi-path', { abiPath: 'contracts/evm/abi/Other.json' }, 'ASSET_MISMATCH'],
      ['wrong-abi-bytes', { abiBytes: new Uint8Array([1, 2, 3]) }, 'ASSET_MISMATCH'],
      ['unknown-network', { networkId: 'mainnet' }, 'UNSUPPORTED_PROVIDER'],
      ['unknown-deployment', { deploymentId: 'escrow-other' }, 'UNSUPPORTED_PROVIDER'],
    ]) {
      const badDir = join(base, `bad-pkg-${label}`);
      await assert.rejects(
        () => buildEvmRecoveryPackage({ ...pkgBaseOpts, ...patch, outDir: badDir }),
        err => err.code === expectedCode,
        `${tag} pkgBad=${label}: throws ${expectedCode}`,
      );
    }

    // Unshadowed manifest ABI sha256 check (kills M2.07): manifest pins a same-length modified ABI while caller passes real committed abiBytes!
    const sameLenModifiedAbi = new Uint8Array(abiBytes);
    sameLenModifiedAbi[sameLenModifiedAbi.length - 1] = sameLenModifiedAbi[sameLenModifiedAbi.length - 1] === 0x0a ? 0x20 : 0x0a;
    assert.equal(sameLenModifiedAbi.length, abiBytes.length, `${tag}: modified ABI has identical byte length`);
    assert.notEqual(sha256Hex(sameLenModifiedAbi), sha256Hex(abiBytes), `${tag}: modified ABI has distinct sha256`);
    const { fx: fSameLen, opts: fSameLenOpts } = makeSignedFixture(sameLenModifiedAbi);
    const checkedSameLen = await verifyRelease(fSameLen.bytes, fSameLen.envelope, [fSameLen.key], 0, fSameLenOpts);
    assert.equal(checkedSameLen.ok, true, `${tag}: same-length modified ABI manifest verifies`);
    await assert.rejects(
      () => buildEvmRecoveryPackage({
        verifiedRelease: checkedSameLen.value,
        registryPath: fSameLen.registryPath,
        registryBytes: fSameLen.registryBytes,
        abiPath,
        abiBytes,
        networkId: 'local-evm',
        deploymentId: 'escrow-fixture',
        outDir: join(base, 'bad-manifest-abi-sha'),
      }),
      err => err.code === 'ASSET_MISMATCH',
      `${tag}: real committed abiBytes mismatched against same-length manifest ABI sha256 refused with ASSET_MISMATCH`,
    );

    // Manifest pinning a modified ABI that does NOT match committed contracts/evm/abi/BasicEscrow.json -> ASSET_MISMATCH!
    const fakeAbiBytes = new Uint8Array(Buffer.from('{"abi":[]}\n'));
    const { fx: fBadAbi, opts: fBadAbiOpts } = makeSignedFixture(fakeAbiBytes);
    const checkedBadAbi = await verifyRelease(fBadAbi.bytes, fBadAbi.envelope, [fBadAbi.key], 0, fBadAbiOpts);
    assert.equal(checkedBadAbi.ok, true, `${tag}: signed manifest with non-committed ABI verifies`);
    await assert.rejects(
      () => buildEvmRecoveryPackage({
        verifiedRelease: checkedBadAbi.value,
        registryPath: fBadAbi.registryPath,
        registryBytes: fBadAbi.registryBytes,
        abiPath,
        abiBytes: fakeAbiBytes,
        networkId: 'local-evm',
        deploymentId: 'escrow-fixture',
        outDir: join(base, 'bad-committed-abi'),
      }),
      err => err.code === 'ASSET_MISMATCH',
      `${tag}: ABI diverging from committed contracts/evm/abi/BasicEscrow.json refused with ASSET_MISMATCH`,
    );

    // Full end-to-end Vite SSR build of portable recovery package WITH synchronous post-call caller buffer mutation (kills M2.04) & isCurrent calibration!
    const outDir = join(base, 'recovery-pkg');
    const mutableReg = new Uint8Array(f.registryBytes);
    const mutableAbi = new Uint8Array(abiBytes);
    const callsBeforeBuild = mainCurrentCalls;
    const buildPromise = buildEvmRecoveryPackage({
      ...pkgBaseOpts,
      registryBytes: mutableReg,
      abiBytes: mutableAbi,
      outDir,
    });
    // Synchronously mutate caller buffers immediately after invoking buildEvmRecoveryPackage (snapshot() must have defensively copied them!)
    mutableReg[0] ^= 0xff;
    mutableAbi[0] ^= 0xff;
    const built = await buildPromise;
    const buildCurrentCalls = mainCurrentCalls - callsBeforeBuild;
    assert.equal(buildCurrentCalls >= 12, true, `${tag}: buildEvmRecoveryPackage checks proof liveness across setup, pre-mkdir, and post-copy`);

    const emittedNames = (await readdir(outDir)).sort();
    assert.deepEqual(
      emittedNames,
      ['BasicEscrow.json', 'README.md', 'checksums.json', 'profile.json', 'recover.mjs', 'registry.json'],
      `${tag}: recovery package contains exact 6 files`,
    );
    assert.equal(built.profile.historicalOnly, true, `${tag}: profile.historicalOnly === true`);
    assert.equal(built.profile.releaseEnabled, false, `${tag}: profile.releaseEnabled === false`);
    assert.equal(built.profile.networkId, 'local-evm', `${tag}: profile binds networkId`);
    assert.equal(built.profile.deploymentId, 'escrow-fixture', `${tag}: profile binds deploymentId`);
    assert.equal((await readFile(join(outDir, 'BasicEscrow.json'))).equals(Buffer.from(abiBytes)), true, `${tag}: BasicEscrow.json matches original unmutated committed ABI bit-for-bit`);
    assert.equal((await readFile(join(outDir, 'registry.json'))).equals(Buffer.from(f.registryBytes)), true, `${tag}: registry.json matches original unmutated registry bit-for-bit`);
    assert.equal((await readFile(join(outDir, 'README.md'))).equals(readmeBytes), true, `${tag}: README.md matches CANONICAL-EVM.md bit-for-bit`);
    const checksums = JSON.parse(await readFile(join(outDir, 'checksums.json'), 'utf8'));
    assert.equal(checksums.format, 'p2p-offramp/recovery-checksums/v1', `${tag}: checksums.json format exact`);
    assert.equal(checksums.files.length, 5, `${tag}: checksums.json covers all 5 non-checksum artifacts`);
    for (const entry of checksums.files) {
      const diskBytes = await readFile(join(outDir, entry.path));
      assert.equal(entry.bytes, diskBytes.length, `${tag} file=${entry.path}: checksum byte length exact`);
      assert.equal(entry.sha256, sha256Hex(diskBytes), `${tag} file=${entry.path}: checksum sha256 exact`);
    }

    // Proof liveness cancellation at BOTH pre-mkdir (L60 -> M2.12) AND post-copy (L65 -> M2.13 + L68 cleanup), non-circular!
    {
      // (a) Pre-mkdir (L60): target ALREADY-EXISTING outDir ('recovery-pkg'); L34 uses 4 isCurrent calls and L40 uses 8 (12 total),
      // so call 13 flips false at L60 -> CANCELLED BEFORE mkdir(outDir). If L60 is deleted, mkdir hits EEXIST -> UNAVAILABLE (kills M2.12)!
      let count = 0;
      let limit = Number.MAX_SAFE_INTEGER;
      const { fx: cFx, opts: cOpts } = makeSignedFixture(abiBytes, () => {
        count++;
        return count <= limit;
      });
      const cVerified = await verifyRelease(cFx.bytes, cFx.envelope, [cFx.key], 0, cOpts);
      assert.equal(cVerified.ok, true, `${tag} cancel=pre-mkdir: proof verified before cancellation`);
      limit = count + 12;
      await assert.rejects(
        () => buildEvmRecoveryPackage({
          verifiedRelease: cVerified.value,
          registryPath: cFx.registryPath,
          registryBytes: cFx.registryBytes,
          abiPath,
          abiBytes,
          networkId: 'local-evm',
          deploymentId: 'escrow-fixture',
          outDir,
        }),
        err => err.code === 'CANCELLED',
        `${tag} cancel=pre-mkdir: proof expiry at L60 cancels with CANCELLED before mkdir(existing outDir)`,
      );
      assert.equal((await readdir(outDir)).length, 6, `${tag} cancel=pre-mkdir: existing recovery-pkg files remain untouched`);
    }
    {
      // (b) Post-copy (L65): isCurrent stays true through L34, L40, and L60 and flips false ONLY once mkdir+cp creates cancelOutDir,
      // forcing L65 to throw CANCELLED and L68 to remove cancelOutDir (kills M2.13 and L68 cleanup)!
      const cancelOutDir = join(base, 'cancel-post-copy');
      const { fx: cFx, opts: cOpts } = makeSignedFixture(abiBytes, () => !existsSync(cancelOutDir));
      const cVerified = await verifyRelease(cFx.bytes, cFx.envelope, [cFx.key], 0, cOpts);
      assert.equal(cVerified.ok, true, `${tag} cancel=post-copy: proof verified before cancellation`);
      await assert.rejects(
        () => buildEvmRecoveryPackage({
          verifiedRelease: cVerified.value,
          registryPath: cFx.registryPath,
          registryBytes: cFx.registryBytes,
          abiPath,
          abiBytes,
          networkId: 'local-evm',
          deploymentId: 'escrow-fixture',
          outDir: cancelOutDir,
        }),
        err => err.code === 'CANCELLED',
        `${tag} cancel=post-copy: proof expiry after mkdir+cp cancels at L65 with CANCELLED`,
      );
      await assert.rejects(
        () => stat(cancelOutDir),
        err => err?.code === 'ENOENT',
        `${tag} cancel=post-copy: L68 cleanup removes partial cancelOutDir on disk`,
      );
    }

    // Bundled recover.mjs executes offline, passes baked-in sidecar checksum checks, and returns structured JSON on missing --trade-id!
    const runBuilt = spawnSync(process.execPath, [built.executable, 'inspect', '--endpoint', 'loopback-fixture'], { cwd: base, encoding: 'utf8', timeout: 30_000 });
    assert.equal(runBuilt.status, 1, `${tag}: bundled recover.mjs exits 1 on missing --trade-id`);
    assert.deepEqual(JSON.parse(runBuilt.stdout), { ok: false, error: { code: 'INVALID_INPUT' } }, `${tag}: bundled recover.mjs verifies sidecars and emits INVALID_INPUT JSON`);

    // Building again into existing outDir MUST refuse with UNAVAILABLE and preserve existing files untouched (L2)!
    await assert.rejects(
      () => buildEvmRecoveryPackage({ ...pkgBaseOpts, outDir }),
      err => err.code === 'UNAVAILABLE',
      `${tag}: existing outDir refused with UNAVAILABLE without clobbering`,
    );
    assert.equal((await readdir(outDir)).length, 6, `${tag}: existing outDir files remain intact after refusal`);

    // 4. CLI isMain tests for scripts/recovery/build-evm.mjs!
    const cliBuild = resolve(ROOT, 'scripts/recovery/build-evm.mjs');
    for (const helpFlag of ['--help', '-h']) {
      const rHelp = spawnSync(process.execPath, ['--import', TSX_IMPORT, cliBuild, helpFlag], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
      assert.equal(rHelp.status, 0, `${tag} cli=${helpFlag}: exits 0`);
      assert.equal(rHelp.stdout.includes('scripts/recovery/build-evm.mjs --out'), true, `${tag} cli=${helpFlag}: prints Usage`);
    }
    for (const [label, args, expectedCode] of [
      ['missing-out', [], 'INVALID_INPUT'],
      ['empty-out', ['--out', ''], 'INVALID_INPUT'],
      ['help-with-out', ['--help', '--out', join(base, 'x')], 'INVALID_INPUT'],
      ['repeated-out', ['--out', join(base, 'a'), '--out', join(base, 'b')], 'INVALID_INPUT'],
      ['unknown-flag', ['--bogus', '1'], 'INVALID_INPUT'],
      ['bad-deployment-id', ['--out', join(base, 'c'), '--deployment-id', 'BAD!'], 'INVALID_INPUT'],
      ['valid-args-key-unpinned', ['--out', join(base, 'd')], 'KEY_UNPINNED'],
      ['explicit-valid-deployment-id', ['--out', join(base, 'e'), '--deployment-id', 'escrow-sepolia-v2'], 'KEY_UNPINNED'],
    ]) {
      const r = spawnSync(process.execPath, ['--import', TSX_IMPORT, cliBuild, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
      assert.equal(r.status, 1, `${tag} cli=${label}: exits 1`);
      assert.deepEqual(JSON.parse(r.stdout), { ok: false, error: { code: expectedCode } }, `${tag} cli=${label}: prints exact error JSON ${expectedCode}`);
    }
  });
});

// ============================================================================
// TEST 3: contracts/solana/vectors/derive.mjs
// ============================================================================
test('PBT: contracts/solana/vectors/derive.mjs base58, ed25519 curve, PDA canonical bump, discriminators & CLI', () => {
  const seed = 0x10930001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=solana-vectors-derive`;

  // 1. Constants & helper identity!
  assert.equal(SOLANA_VECTOR_FORMAT, 'p2p-offramp/solana-independent-vectors/v1', `${tag}: vector format constant exact`);
  assert.equal(PROGRAM_ID, '7q2EChqznfQea58ZfUvBzRd97Bc28kwHaey1tYy7ADjq', `${tag}: PROGRAM_ID exact`);
  assert.deepEqual(decodeKey(PROGRAM_ID), ENC.encode(PROGRAM_ID_ASCII), `${tag}: PROGRAM_ID decodes to ASCII constant`);
  assert.equal(MINTS.length, 2, `${tag}: two fixture mints pinned`);
  for (let i = 0; i < MINTS.length; i++) {
    assert.deepEqual(decodeKey(MINTS[i]), ENC.encode(MINT_ASCII[i]), `${tag} mint=${i}: mint base58 matches ASCII`);
  }
  const sampleBytes = randBytes(rng, 24);
  assert.equal(toHex(deriveSha256(sampleBytes)), sha256Hex(sampleBytes), `${tag}: derive sha256+toHex matches node:crypto`);

  // 2. Seeded base58 round-trip across lengths 1..64 including leading-zero runs & all-zero / all-0xff!
  for (let i = 0; i < 40; i++) {
    const len = 1 + (i % 48);
    const bytes = randBytes(rng, len);
    const zeroPrefix = i % 5;
    for (let z = 0; z < Math.min(zeroPrefix, len); z++) bytes[z] = 0;
    const encoded = base58Encode(bytes);
    const decoded = base58Decode(encoded, len);
    assert.deepEqual(decoded, bytes, `${tag} b58=${i}: round-trip exact`);
    let leadingOnes = 0;
    while (leadingOnes < encoded.length && encoded[leadingOnes] === '1') leadingOnes++;
    let leadingZeros = 0;
    while (leadingZeros < bytes.length && bytes[leadingZeros] === 0) leadingZeros++;
    assert.equal(leadingOnes, leadingZeros, `${tag} b58=${i}: leading '1' count equals leading 0x00 count`);
  }
  assert.deepEqual(base58Decode(base58Encode(new Uint8Array(32)), 32), new Uint8Array(32), `${tag}: 32 all-zero bytes round-trip`);
  assert.deepEqual(base58Decode(base58Encode(new Uint8Array(32).fill(0xff)), 32), new Uint8Array(32).fill(0xff), `${tag}: 32 all-0xff bytes round-trip`);
  // Default expectedLength=null preserves exact arbitrary byte length without forcing 32 bytes (kills M3.05)!
  const arbitrary17 = randBytes(rng, 17);
  assert.deepEqual(base58Decode(base58Encode(arbitrary17)), arbitrary17, `${tag}: base58Decode with omitted expectedLength preserves 17-byte payload`);

  // Base58 refusals!
  for (const [label, fn, pattern] of [
    ['empty', () => base58Decode(''), /empty input/],
    ['non-string', () => base58Decode(123), /empty input/],
    ['char-0', () => base58Decode('0abc'), /invalid character/],
    ['char-O', () => base58Decode('Oabc'), /invalid character/],
    ['char-I', () => base58Decode('Iabc'), /invalid character/],
    ['char-l', () => base58Decode('labc'), /invalid character/],
    ['len-31', () => decodeKey(base58Encode(new Uint8Array(31).fill(1))), /expected 32 bytes/],
    ['len-33', () => decodeKey(base58Encode(new Uint8Array(33).fill(1))), /expected 32 bytes/],
  ]) {
    assert.throws(fn, pattern, `${tag} b58Bad=${label}: throws matching ${pattern}`);
  }

  // 3. isOnCurve, createProgramAddress, findProgramAddress canonical bump, findAta & Anchor discriminators!
  const pid = decodeKey(PROGRAM_ID);
  for (let i = 0; i < 10; i++) {
    const pub = ed25519.getPublicKey(randBytes(rng, 32));
    assert.equal(isOnCurve(pub), true, `${tag} ed25519=${i}: valid ed25519 pubkey is on curve`);
  }
  assert.throws(() => createProgramAddress(Array.from({ length: 17 }, () => Uint8Array.of(1)), pid), /max 16 seeds/, `${tag}: >16 seeds refused`);
  assert.throws(() => createProgramAddress([new Uint8Array(33)], pid), /longer than 32 bytes/, `${tag}: >32-byte seed refused`);
  assert.throws(() => createProgramAddress([], new Uint8Array(31)), /must be 32 bytes/, `${tag}: 31-byte programId refused`);
  assert.throws(() => createProgramAddress([], new Uint8Array(33)), /must be 32 bytes/, `${tag}: 33-byte programId refused`);
  assert.throws(() => findProgramAddress(Array.from({ length: 16 }, () => Uint8Array.of(1)), pid), /max 16 seeds/, `${tag}: findProgramAddress with 16 user seeds fails (bump makes 17)`);
  const exact15 = findProgramAddress(Array.from({ length: 15 }, (_, k) => Uint8Array.of(k)), pid);
  assert.equal(exact15.address.length === 32 && isOnCurve(exact15.address) === false, true, `${tag}: findProgramAddress with 15 user seeds succeeds off-curve`);

  // Canonical bump invariant across 15 seeded escrow PDAs (highest bump downward; every higher bump is on-curve)!
  let sawSub255 = false;
  for (let i = 0; i < 15; i++) {
    const seller = randBytes(rng, 32);
    const nonce = randBytes(rng, 32);
    const seeds = [ENC.encode('p2p-offramp-escrow-v1'), seller, nonce];
    const found = findProgramAddress(seeds, pid);
    assert.equal(isOnCurve(found.address), false, `${tag} pda=${i}: derived address is off-curve`);
    assert.deepEqual(found.address, createProgramAddress([...seeds, Uint8Array.of(found.bump)], pid), `${tag} pda=${i}: matches createProgramAddress at canonical bump`);
    if (found.bump < 255) sawSub255 = true;
    for (let b = 255; b > found.bump; b--) {
      assert.throws(() => createProgramAddress([...seeds, Uint8Array.of(b)], pid), /on curve/, `${tag} pda=${i} bump=${b}: higher bump is on curve`);
    }
  }
  assert.equal(sawSub255, true, `${tag}: seeded sweep exercises canonical bump < 255`);

  const owner = randBytes(rng, 32);
  const mint = decodeKey(MINTS[0]);
  assert.deepEqual(
    findAta(owner, mint),
    findProgramAddress([owner, decodeKey(SPL_PROGRAM_ID), mint], decodeKey(ATA_PROGRAM_ID)),
    `${tag}: findAta matches exact ATA PDA derivation`,
  );

  for (const [ns, name] of [
    ['account', 'EscrowV1'],
    ['global', 'fund_native'],
    ['global', 'fund_spl'],
    ['global', 'release'],
    ['global', 'refund'],
    ['global', 'payout_native'],
    ['global', 'payout_spl'],
    ['event', 'Funded'],
    ['event', 'Released'],
    ['event', 'Refunded'],
    ['event', 'PaidOut'],
  ]) {
    const expectedDisc = sha256Hex(`${ns}:${name}`).slice(0, 16);
    assert.equal(discriminator(ns, name), expectedDisc, `${tag} disc=${ns}:${name}: equals first 8 bytes of sha256`);
  }

  // 4. Regenerated fixture matches committed contracts/solana/vectors/solana-independent.json BIT-FOR-BIT + CLI checks!
  const committedText = readFileSync(FIXTURE_PATH, 'utf8');
  assert.equal(renderSolanaVectors(), committedText, `${tag}: render() matches committed solana-independent.json bit-for-bit`);
  const builtObj = buildFixture();
  assert.equal(builtObj.negativeCases.every(c => c.expectError === true), true, `${tag}: all fixture negativeCases expectError=true`);

  const deriveCli = resolve(ROOT, 'contracts/solana/vectors/derive.mjs');
  const cOk = spawnSync(process.execPath, [deriveCli, '--check'], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
  assert.equal(cOk.status, 0, `${tag}: derive.mjs --check exits 0: ${cOk.stderr}`);
  const cUsage = spawnSync(process.execPath, [deriveCli], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
  assert.equal(cUsage.status, 2, `${tag}: derive.mjs with no flags exits 2`);
  assert.equal(cUsage.stderr.includes('usage: derive.mjs --write | --check'), true, `${tag}: derive.mjs prints usage on stderr`);
});

// ============================================================================
// TEST 4: contracts/solana/localnet/tool-path.mjs
// ============================================================================
test('PBT: contracts/solana/localnet/tool-path.mjs resolveTool & confinedPath symlink/root confinement', async () => {
  const seed = 0x10940001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=solana-localnet-tool-path`;

  for (const bad of [undefined, null, 99, '', '-sol', '.sol', '_sol', 'a/b', 'a b', 'a'.repeat(65)]) {
    assert.throws(() => resolveSolanaTool(bad, '/usr/bin'), /^Error: TOOL_NAME_INVALID$/, `${tag} badTool=${JSON.stringify(bad)}: throws TOOL_NAME_INVALID`);
  }

  await withTempDir('pbt-sol-tp-', async base => {
    const safe1 = join(base, 'safe1');
    const safe2 = join(base, 'safe2');
    const worldDir = join(base, 'world-dir');
    const groupDir = join(base, 'group-dir');
    const outsideDir = join(base, 'outside');
    const rootA = join(base, 'root-a');
    const rootB = join(base, 'root-b');
    const rootASibling = join(base, 'root-a-evil');
    for (const d of [safe1, safe2, worldDir, groupDir, outsideDir, rootA, rootB, rootASibling]) {
      await mkdir(d, { recursive: true, mode: 0o755 });
      await chmod(d, 0o755);
    }
    await chmod(worldDir, 0o757); // world-writable only
    await chmod(groupDir, 0o775); // group-writable only -> allowed!

    const tName = `sol-tool-${randHex(rng, 4)}`;
    const gName = `sol-grp-${randHex(rng, 4)}`;
    await writeFile(join(worldDir, tName), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await chmod(join(worldDir, tName), 0o755);
    await writeFile(join(safe1, tName), '#!/bin/sh\nexit 0\n', { mode: 0o757 });
    await chmod(join(safe1, tName), 0o757);
    await writeFile(join(groupDir, gName), '#!/bin/sh\nexit 0\n', { mode: 0o775 });
    await chmod(join(groupDir, gName), 0o775);
    const validExec = join(safe2, tName);
    await writeFile(validExec, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await chmod(validExec, 0o755);
    await mkdir(join(safe1, 'dir-as-tool'), { mode: 0o755 });
    await writeFile(join(safe1, 'nonexec'), '#!/bin/sh\nexit 0\n', { mode: 0o644 });
    await chmod(join(safe1, 'nonexec'), 0o644);

    // Valid grammar boundary tool names: 1-char uppercase, digit-start + underscore/dot/dash/upper, and exact 64-char max (kills M4.02..M4.05)!
    for (const boundaryTool of ['A', '0tool_1.2-Z', 'a'.repeat(64)]) {
      const p = join(safe2, boundaryTool);
      await writeFile(p, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      await chmod(p, 0o755);
      assert.equal(resolveSolanaTool(boundaryTool, safe2), p, `${tag} boundaryTool=${boundaryTool.slice(0, 12)}: resolves valid boundary tool name`);
    }

    // Unshadowed relative directory skipped!
    const existingRel = relative(process.cwd(), safe2);
    assert.equal(existingRel.startsWith('/'), false, `${tag}: existingRel is relative`);
    assert.throws(() => resolveSolanaTool(tName, existingRel), new RegExp(`^Error: TOOL_NOT_FOUND: ${tName}$`), `${tag}: existing relative PATH dir skipped`);

    const search = [existingRel, worldDir, safe1, safe2].join(delimiter);
    assert.equal(resolveSolanaTool(tName, search), validExec, `${tag}: skips relative, world-writable dir & file to find safe2`);
    assert.equal(resolveSolanaTool(gName, groupDir), join(groupDir, gName), `${tag}: accepts group-writable (0o775) dir & binary`);
    assert.throws(() => resolveSolanaTool('dir-as-tool', search), /^Error: TOOL_NOT_FOUND: dir-as-tool$/, `${tag}: directory named as tool skipped`);
    assert.throws(() => resolveSolanaTool('nonexec', search), /^Error: TOOL_NOT_FOUND: nonexec$/, `${tag}: non-executable regular file skipped`);

    const shPath = resolveSolanaTool('sh');
    assert.equal(shPath.startsWith('/') && shPath.endsWith('/sh'), true, `${tag}: ambient PATH resolves sh`);
    assert.doesNotThrow(() => accessSync(shPath, fsConstants.X_OK), `${tag}: resolved sh is executable`);

    // confinedPath invariants!
    const insideA = join(rootA, 'nested/file.json');
    await writeTree(rootA, { 'nested/file.json': '{}\n' });
    await writeTree(rootB, { 'b.txt': 'b\n' });
    await writeTree(outsideDir, { 'secret.txt': 'no\n' });
    await writeTree(rootASibling, { 'evil.txt': 'no\n' });
    await symlink(outsideDir, join(rootA, 'sym-out'));
    await symlink(join(outsideDir, 'secret.txt'), join(rootA, 'sym-file'));
    const rootALink = join(base, 'root-a-link');
    await symlink(rootA, rootALink);

    assert.equal(confinedPath(rootA, [rootA]), rootA, `${tag}: exact root itself is confined`);
    assert.equal(confinedPath(insideA, [rootA]), insideA, `${tag}: existing file inside rootA is confined`);
    assert.equal(confinedPath(insideA, [rootALink]), insideA, `${tag}: symlinked allowed root canonicalizes via realpathSync (kills M4.13)`);
    assert.equal(confinedPath(join(rootA, '..legit'), [rootA]), join(rootA, '..legit'), `${tag}: child starting with ..legit stays confined (kills M4.16)`);
    assert.equal(confinedPath(join(rootA, 'future/deep/child.json'), [rootA]), join(rootA, 'future/deep/child.json'), `${tag}: nonexistent nested child under rootA is confined`);
    assert.equal(confinedPath(join(rootB, 'b.txt'), [rootA, rootB]), join(rootB, 'b.txt'), `${tag}: secondary allowed rootB accepted`);
    const defaultTmpProbe = join(await realpath(tmpdir()), `pbt-default-root-${randHex(rng, 4)}`);
    assert.equal(confinedPath(defaultTmpProbe), defaultTmpProbe, `${tag}: default roots=[tmpdir()] accepts child inside tmpdir (kills M4.12)`);

    for (const [label, badPath] of [
      ['direct-parent', dirname(rootA)],
      ['outside-direct', join(outsideDir, 'secret.txt')],
      ['dotdot-escape', join(rootA, '../outside/secret.txt')],
      ['sibling-prefix-trick', join(rootASibling, 'evil.txt')],
      ['symlink-file-escape', join(rootA, 'sym-file')],
      ['symlink-dir-existing', join(rootA, 'sym-out/secret.txt')],
      ['symlink-dir-nonexistent-child', join(rootA, 'sym-out/new-dir/future.txt')],
    ]) {
      assert.throws(() => confinedPath(badPath, [rootA]), /^Error: PATH_OUTSIDE_ALLOWED_ROOTS$/, `${tag} confinedBad=${label}: throws PATH_OUTSIDE_ALLOWED_ROOTS`);
    }
  });
});

// ============================================================================
// TEST 5: contracts/solana/localnet/client-vault.mjs
// ============================================================================
test('PBT: contracts/solana/localnet/client-vault.mjs encrypted v1->v2 migration & 32-record cancellation retirement', async () => {
  const seed = 0x10950001;
  const tag = `seed=0x${seed.toString(16)} tag=solana-localnet-client-vault`;

  const encrypted = await createEncryptedClientJournal();
  try {
    assert.match(encrypted.profileId, /^[0-9a-f]{32}$/, `${tag}: createEncryptedClientJournal creates 32-hex profileId`);
    assert.equal(encrypted.writes, 1, `${tag}: initial vault creation performs exactly 1 write`);

    // Build an offline real SolanaEscrowClient backed by encrypted.journal + deterministic mock cluster!
    const terms = makeTerms('native', { seller: SOL_SELLER.address, buyer: SOL_BUYER.address });
    const binding = bindingOf(terms);
    const cluster = makeCluster(terms, { absent: true });
    const { wallet, calls: walletCalls } = makeWallet([SOL_SELLER, SOL_BUYER]);
    const registry = makeRegistry();
    let seq = 1;
    let now = 1_000;
    const detRandom = len => {
      const out = new Uint8Array(len);
      const n = seq++;
      out[0] = (n >>> 24) & 0xff;
      out[1] = (n >>> 16) & 0xff;
      out[2] = (n >>> 8) & 0xff;
      out[3] = n & 0xff;
      return out;
    };

    const client = createSolanaEscrowClient({
      rpc: cluster.rpc,
      sendRpc: cluster.sendRpc,
      wallet,
      journal: encrypted.journal,
      registry,
      clock: { now: () => now++ },
      margins: SOL_MARGINS,
      walletChain: SOL_CHAIN,
      random: detRandom,
      timeoutMs: 2_000,
    });
    try {
      const bound = client.bind(binding, terms);
      assert.equal(bound.ok, true, `${tag}: client.bind succeeds`);
      const trade = bound.value;

      // Connect seller wallet and execute a real v1 native fund -> finalized reconcile on mock cluster!
      const sessionRes = await client.connect(trade, 'seller');
      assert.equal(sessionRes.ok, true, `${tag}: seller wallet session connects cleanly`);
      const fundedSub = await client.fund(trade, sessionRes.value);
      assert.equal(fundedSub.ok, true, `${tag}: real client.fund creates encrypted v1 fund record: ${fundedSub.ok ? '' : fundedSub.error.code}`);
      cluster.advance(2);
      cluster.land(fundedSub.value.signature, { level: 'finalized' });
      cluster.setEscrow({ state: 0, paid: 0 });
      cluster.advance(1);
      const reconciled = await client.reconcile(trade);
      assert.equal(reconciled.ok, true, `${tag}: client.reconcile finalizes v1 fund record: ${reconciled.ok ? '' : reconciled.error.code}`);

      const measure = () => ({
        connects: walletCalls.connect,
        signs: walletCalls.sign.length,
        sends: cluster.sendCalls.length,
        reads: cluster.calls.length,
      });
      const checks = [];
      const must = (name, ok) => {
        checks.push({ name, ok });
        assert.equal(ok, true, `${tag} check=${name}: mandatory invariant holds`);
      };

      // 1. Run ALL 9 mandatory checks in migrateClientJournal!
      const migrated = await migrateClientJournal({ client, trade, encrypted, label: 'native', measure, must });
      assert.equal(checks.length, 9, `${tag}: migrateClientJournal executed all 9 mandatory checks`);
      assert.equal(migrated.before.version, 1, `${tag}: before migration version was 1`);
      assert.equal(migrated.after.version, 2, `${tag}: after migration version is 2`);
      assert.equal(migrated.after.entries.length, 1, `${tag}: migrated entry count preserved`);

      // 2. Run ALL 9 mandatory checks in prepareWithCancellationRetirement!
      const checksBeforeRetire = checks.length;
      const admitted = await prepareWithCancellationRetirement({
        client,
        trade,
        session: sessionRes.value,
        encrypted,
        label: 'native',
        measure,
        must,
      });
      assert.equal(checks.length - checksBeforeRetire, 9, `${tag}: prepareWithCancellationRetirement executed all 9 mandatory checks`);
      assert.equal(admitted.review.action, 'release', `${tag}: admitted review at capacity is release`);
      assert.equal(admitted.retiredIntentId !== admitted.protectedHeadIntentId, true, `${tag}: oldest cancellation retired while latest head protected`);
      assert.equal(admitted.identity.intentId, admitted.review.intentId, `${tag}: admitted reservation identity matches review intentId`);
    } finally {
      client.dispose();
    }

    // 3. Negative-oracle & tiebreak matrix for client-vault.mjs: kills unwrap (M5.01), actionOrder tiebreak (M5.02), and ALL 18 must() predicates (M5.05..M5.22)!
    const mockBinding = bindingOf(terms);
    const mockTrade = { binding: mockBinding };
    const mockRecordId = solanaJournalRecordId(mockBinding);
    const mockProfile = 'b'.repeat(32);
    const b64Json = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
    const makeMockIntent = (intentId, overrides = {}) => ({
      intentId,
      binding: mockBinding,
      action: 'fund',
      state: 'finalized',
      createdAt: 1000,
      signature: 'sig-fund',
      sendMarkedAt: 1001,
      outcome: 'confirmed',
      replacementOf: null,
      originProfileId: mockProfile,
      ...overrides,
    });

    // (a) unwrap throws on { ok: false, error: { code } } (kills M5.01)!
    await assert.rejects(
      () => migrateClientJournal({
        client: { journalState: async () => ({ ok: false, error: { code: 'MOCK_STATE_ERR' } }) },
        trade: mockTrade,
        encrypted: { writes: 0 },
        label: 'fault',
        measure: () => ({ connects: 0, signs: 0, sends: 0, reads: 0 }),
        must: () => {},
      }),
      /^Error: fault inspect v1: MOCK_STATE_ERR$/,
      `${tag}: unwrap throws exact label and error code when client result is !ok`,
    );

    // (b) All 9 migrateClientJournal must() predicates individually falsified (kills M5.05..M5.13)!
    const runMigrateFault = async fault => {
      let stateCall = 0;
      let recordCall = 0;
      let writes = 1;
      let reads = 0;
      const baseRec = makeMockIntent('fund-01');
      const beforeState = {
        version: 1,
        revision: 3,
        migrationSupported: true,
        entries: [{ record: baseRec, identity: null }],
      };
      const reviewObj = {
        revision: fault === 1 ? 99 : 3,
        recordCount: 1,
        fromVersion: 1,
        toVersion: 2,
        requiresUpgradedReader: true,
        binding: mockBinding,
      };
      const afterRec = fault === 3 ? { ...baseRec, createdAt: 9999 } : baseRec;
      const afterRev = fault === 2 ? 99 : 5;
      const afterState = {
        version: 2,
        revision: afterRev,
        migrationSupported: false,
        entries: [
          {
            record: afterRec,
            identity: {
              generation: fault === 4 ? 99 : 4,
              originProfileId: mockProfile,
              intentId: baseRec.intentId,
              binding: mockBinding,
            },
          },
        ],
      };
      const badLocator = fault === '5-locator' ? 'wrong-locator' : mockRecordId;
      const v1Record = { id: badLocator, schemaVersion: fault === 0 ? 2 : 1, payload: b64Json({ revision: 3 }) };
      const v2Record = {
        id: badLocator,
        schemaVersion: fault === 5 ? 1 : 2,
        payload: b64Json({
          format: fault === '5-format' ? 'p2p-offramp/solana/vault-journal/wrong' : SOLANA_VAULT_JOURNAL_FORMAT_V2,
          revision: afterRev,
        }),
      };
      const nativeAgg = { version: 2, revision: afterRev, entries: afterState.entries };
      const reopenedAgg = fault === 6 ? { version: 2, revision: 0, entries: [] } : nativeAgg;
      const mockClient = {
        journalState: async () => ({ ok: true, value: stateCall++ === 0 ? beforeState : afterState }),
        prepareJournalMigration: async () => ({ ok: true, value: reviewObj }),
        confirmJournalMigration: async () => {
          if (fault !== 7) writes++;
          if (fault === 8) reads++;
          return { ok: true, value: afterState };
        },
      };
      const mockEncrypted = {
        profileId: mockProfile,
        get writes() { return writes; },
        record: async () => ({ ok: true, value: recordCall++ === 0 ? v1Record : v2Record }),
        journal: { read: async () => ({ ok: true, value: nativeAgg }) },
        reopened: async () => ({ ok: true, value: reopenedAgg }),
      };
      const observed = [];
      await migrateClientJournal({
        client: mockClient,
        trade: mockTrade,
        encrypted: mockEncrypted,
        label: `mig-${fault}`,
        measure: () => ({ connects: 0, signs: 0, sends: 0, reads }),
        must: (_name, ok) => { observed.push(ok); },
      });
      return observed;
    };
    assert.deepEqual(await runMigrateFault(-1), Array(9).fill(true), `${tag}: baseline mock migrateClientJournal passes all 9 checks`);
    for (let fault = 0; fault < 9; fault++) {
      const observed = await runMigrateFault(fault);
      assert.equal(observed.length, 9, `${tag} migFault=${fault}: runs all 9 checks`);
      assert.equal(observed[fault], false, `${tag} migFault=${fault}: trips exact predicate #${fault}`);
      for (let j = 0; j < 9; j++) {
        if (j !== fault && !(fault === 2 && j === 5)) {
          assert.equal(observed[j], true, `${tag} migFault=${fault} other=${j}: non-targeted predicate stays true`);
        }
      }
    }
    for (const subFault of ['5-locator', '5-format']) {
      const observed = await runMigrateFault(subFault);
      assert.equal(observed.length, 9, `${tag} migFault=${subFault}: runs all 9 checks`);
      assert.equal(observed[5], false, `${tag} migFault=${subFault}: trips exact predicate #5 (kills N5.02/N5.03)`);
      for (let j = 0; j < 9; j++) {
        if (j !== 5) assert.equal(observed[j], true, `${tag} migFault=${subFault} other=${j}: non-targeted predicate stays true`);
      }
    }

    // (c) All 9 prepareWithCancellationRetirement must() predicates + equal-createdAt actionOrder tiebreak (kills M5.02, M5.14..M5.22)!
    const runRetireScenario = async fault => {
      // Unsorted intentIds with IDENTICAL createdAt=500 so actionOrder MUST tiebreak by intentId:
      // 'c-00' is lexicographically smallest (oldest -> retired), 'c-30' is largest (head -> protected)!
      const orderedIds = Array.from({ length: 31 }, (_, i) => `c-${String(i).padStart(2, '0')}`);
      const insertOrder = [...orderedIds.slice(0, 16).reverse(), ...orderedIds.slice(16)];
      let prepIdx = 0;
      let writes = 10;
      let sends = 0;
      const fundEntry = {
        record: makeMockIntent('fund-01', { action: 'fund', state: fault === 0 ? 'sent' : 'finalized', createdAt: 100 }),
        identity: { generation: 1, originProfileId: mockProfile, intentId: 'fund-01', binding: mockBinding },
      };
      let currentRevision = 2;
      let entries = [fundEntry];
      let retiredId = null;
      const mockClient = {
        journalState: async () => ({
          ok: true,
          value: { version: 2, revision: currentRevision, entries: structuredClone(entries) },
        }),
        prepare: async () => {
          if (prepIdx < 31) {
            const id = insertOrder[prepIdx++];
            if (fault === 7 && prepIdx === 1) sends++;
            const rec = makeMockIntent(id, {
              action: 'release',
              state: 'prepared',
              createdAt: 500,
              signature: fault === 1 && id === 'c-05' ? 'unexpected-sig' : null,
              sendMarkedAt: null,
              outcome: null,
              replacementOf: null,
            });
            currentRevision++;
            writes++;
            entries.push({
              record: rec,
              identity: { generation: currentRevision, originProfileId: mockProfile, intentId: id, binding: mockBinding },
            });
            return { ok: true, value: { intentId: id, action: 'release' } };
          }
          // Capacity admission (32 -> 32): retire c-00 (or wrong intent c-01 for fault=3)!
          retiredId = fault === 3 ? 'c-01' : 'c-00';
          const admittedId = 'admit-release-01';
          entries = entries.filter(e => e.record.intentId !== retiredId);
          if (fault === 4) {
            const retained = entries.find(e => e.record.intentId === 'c-02');
            retained.record.createdAt = 9999;
          }
          currentRevision = fault === 2 ? currentRevision + 5 : currentRevision + 1;
          writes += fault === 6 ? 2 : 1;
          entries.push({
            record: makeMockIntent(admittedId, {
              action: 'release',
              state: 'prepared',
              createdAt: 600,
              signature: null,
              sendMarkedAt: null,
              outcome: null,
              replacementOf: null,
            }),
            identity: {
              generation: fault === 5 ? currentRevision + 9 : currentRevision,
              originProfileId: mockProfile,
              intentId: admittedId,
              binding: mockBinding,
            },
          });
          return { ok: true, value: { intentId: admittedId, action: 'release' } };
        },
        cancel: async rev => {
          const target = entries.find(e => e.record.intentId === rev.intentId);
          target.record.state = 'cancelled';
          currentRevision++;
          writes++;
          return { ok: true, value: target.record };
        },
      };
      const mockEncrypted = {
        profileId: mockProfile,
        get writes() { return writes; },
        journal: { read: async () => ({ ok: true, value: { revision: currentRevision, entries: structuredClone(entries) } }) },
        reopened: async () => ({
          ok: true,
          value: fault === 8 ? { revision: 0, entries: [] } : { revision: currentRevision, entries: structuredClone(entries) },
        }),
      };
      const observed = [];
      const result = await prepareWithCancellationRetirement({
        client: mockClient,
        trade: mockTrade,
        session: {},
        encrypted: mockEncrypted,
        label: `retire-${fault}`,
        measure: () => ({ connects: 0, signs: 0, sends, reads: 0 }),
        must: (_name, ok) => { observed.push(ok); },
      });
      return { observed, result };
    };

    // Baseline equal-createdAt run proves actionOrder tiebreaks by intentId ('c-00' retired, 'c-30' head)!
    const tiebreakRun = await runRetireScenario(-1);
    assert.deepEqual(tiebreakRun.observed, Array(9).fill(true), `${tag}: equal-createdAt mock retirement passes all 9 checks`);
    assert.equal(tiebreakRun.result.retiredIntentId, 'c-00', `${tag}: equal-createdAt actionOrder tiebreaks to smallest intentId c-00`);
    assert.equal(tiebreakRun.result.protectedHeadIntentId, 'c-30', `${tag}: equal-createdAt actionOrder protects largest intentId c-30`);

    for (let fault = 0; fault < 9; fault++) {
      const { observed } = await runRetireScenario(fault);
      assert.equal(observed.length, 9, `${tag} retireFault=${fault}: runs all 9 checks`);
      assert.equal(observed[fault], false, `${tag} retireFault=${fault}: trips exact predicate #${fault}`);
      for (let j = 0; j < 9; j++) {
        if (j !== fault && !(fault === 3 && j === 4)) {
          assert.equal(observed[j], true, `${tag} retireFault=${fault} other=${j}: non-targeted predicate stays true`);
        }
      }
    }
  } finally {
    encrypted.dispose();
  }
});

// ============================================================================
// TEST 6: contracts/solana/localnet/reader-check.mjs
// ============================================================================
test('PBT: contracts/solana/localnet/reader-check.mjs termsOf, genesis translation & transient retry invariants', async t => {
  const seed = 0x10960001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=solana-localnet-reader-check`;

  assert.equal(READER_NETWORK_ID, 'solana-localnet', `${tag}: NETWORK_ID exact`);
  assert.equal(READER_DEPLOYMENT_ID, 'escrow-v1', `${tag}: DEPLOYMENT_ID exact`);

  // 1. termsOf native & SPL encoding — assert ALL 14 fields (kills M6.04..M6.12)!
  const orderBytes = randBytes(rng, 32);
  const agreementBytes = randBytes(rng, 32);
  const capsBytes = randBytes(rng, 32);
  const nonceBytes = randBytes(rng, 32);
  const args = {
    orderId: orderBytes,
    buyer: SOL_BUYER.address,
    privateAgreementHash: agreementBytes,
    capabilitiesHash: capsBytes,
    sellerNonce: nonceBytes,
    revision: 3n,
    amount: 500_000_000n,
    acceptBefore: BigInt(CHAIN_TIME + 600),
    expiry: BigInt(CHAIN_TIME + 3600),
  };
  // Pass tokenProgram without mint to prove native termsOf forces tokenProgram=null!
  const nativeTerms = termsOf({ compiledGenesis: COMPILED_GENESIS, programId: SUPPORT_PROGRAM, seller: SOL_SELLER.address, args, tokenProgram: SPL_PROGRAM });
  assert.deepEqual(
    nativeTerms,
    {
      genesisHash: COMPILED_GENESIS,
      programId: SUPPORT_PROGRAM,
      orderId: Buffer.from(orderBytes).toString('hex'),
      seller: SOL_SELLER.address,
      buyer: SOL_BUYER.address,
      assetKind: 'native',
      mint: null,
      tokenProgram: null,
      privateAgreementHash: Buffer.from(agreementBytes).toString('hex'),
      capabilitiesHash: Buffer.from(capsBytes).toString('hex'),
      sellerNonce: Buffer.from(nonceBytes).toString('hex'),
      revision: '3',
      amountBaseUnits: '500000000',
      acceptBeforeSeconds: String(CHAIN_TIME + 600),
      escrowExpirySeconds: String(CHAIN_TIME + 3600),
    },
    `${tag}: native termsOf populates all 15 fields accurately and nulls tokenProgram when mint is omitted`,
  );

  const splTerms = termsOf({ compiledGenesis: COMPILED_GENESIS, programId: SUPPORT_PROGRAM, seller: SOL_SELLER.address, args, mint: SUPPORT_MINT, tokenProgram: SPL_PROGRAM });
  assert.deepEqual(
    splTerms,
    {
      ...nativeTerms,
      assetKind: 'spl',
      mint: SUPPORT_MINT,
      tokenProgram: SPL_PROGRAM,
    },
    `${tag}: spl termsOf sets assetKind=spl and preserves mint & tokenProgram`,
  );

  // 2. localRegistry failure propagation (kills M6.03)!
  const validatorGenesis = base58Encode(randBytes(rng, 32));
  await assert.rejects(
    () => createReaderCheck({
      rpc: { call: async () => validatorGenesis },
      validatorGenesis,
      compiledGenesis: COMPILED_GENESIS,
      rpcUrl: 'http://127.0.0.1:8899',
      programId: SUPPORT_PROGRAM,
      programDataSha256: SUPPORT_PIN,
      soSha256: 'not-valid-hex',
      mints: [],
      sleep: async () => {},
    }),
    /^Error: local registry refused: /,
    `${tag}: invalid localRegistry inputs throw local registry refused`,
  );

  // 3. createReaderCheck: exact validatorGenesis -> compiledGenesis translation, validateLive, observe, UNAVAILABLE + TIMEOUT retries & non-transient immediate fail!
  const terms = makeTerms('native', { seller: SOL_SELLER.address, buyer: SOL_BUYER.address });
  const tradeId = sha256Hex(encodeSolanaTerms(terms));
  const world = makeWorld(terms);
  let transientFailuresRemaining = 2;
  let forceTimeoutOnce = false;
  let forceWrongGenesis = false;
  let forceNonTransient = false;
  const sleeps = [];

  const mockRpc = {
    async call(method, params) {
      if (forceTimeoutOnce) {
        forceTimeoutOnce = false;
        t.mock.timers.tick(30_000);
        return new Promise(() => {});
      }
      if (forceWrongGenesis && method === 'getGenesisHash') return base58Encode(new Uint8Array(32).fill(9));
      if (transientFailuresRemaining > 0) {
        transientFailuresRemaining--;
        throw new Error('transient network unavailable');
      }
      if (method === 'getGenesisHash') return validatorGenesis;
      if (method === 'getMultipleAccounts') {
        if (forceNonTransient) return { context: { apiVersion: '4.1.2', slot: world.slot }, value: params[0].map(() => null) };
        const value = params[0].map(addr => (world.accounts.has(addr) ? structuredClone(world.accounts.get(addr)) : null));
        return { context: { apiVersion: '4.1.2', slot: world.slot }, value };
      }
      if (method === 'getBlock') return { ...world.block };
      throw new Error(`unexpected method ${method}`);
    },
  };

  const rc = await createReaderCheck({
    rpc: mockRpc,
    validatorGenesis,
    compiledGenesis: COMPILED_GENESIS,
    rpcUrl: 'http://127.0.0.1:8899',
    programId: SUPPORT_PROGRAM,
    programDataSha256: SUPPORT_PIN,
    soSha256: '0'.repeat(64),
    mints: [{ id: 'usd6', address: SUPPORT_MINT }],
    sleep: async ms => { sleeps.push(ms); },
  });
  try {
    // 2 transient UNAVAILABLE failures -> retries twice with sleep(1000), succeeds on attempt 3!
    await rc.validateLive();
    assert.deepEqual(sleeps, [1000, 1000], `${tag}: validateLive retried exactly 2 transient UNAVAILABLE errors`);

    // Transient TIMEOUT failure -> retries once with sleep(1000) and succeeds on attempt 2 (kills M6.14)!
    sleeps.length = 0;
    t.mock.timers.enable();
    try {
      forceTimeoutOnce = true;
      await rc.validateLive();
    } finally {
      t.mock.timers.reset();
    }
    assert.deepEqual(sleeps, [1000], `${tag}: validateLive retried transient TIMEOUT error with sleep(1000)`);

    const observed = await rc.observe(terms, tradeId);
    assert.equal(observed.snapshot.escrow.state, 'funded', `${tag}: observe returns funded snapshot`);
    assert.equal(observed.observation.state, 'funded', `${tag}: observe returns validated funded observation`);
    assert.equal(observed.payout.snapshot.escrow.paidOut, false, `${tag}: observe returns payout.snapshot.escrow.paidOut=false`);
    assert.equal(
      observed.snapshot.observation.requestSequence < observed.observation.requestSequence &&
        observed.observation.requestSequence < observed.payout.snapshot.observation.requestSequence,
      true,
      `${tag}: observe assigns strictly increasing requestSequence across read, readValidated, and readPayout (kills N6.02)`,
    );

    // Unexpected validator genesis throws immediately (wrapped as UNAVAILABLE by reader, retried up to RETRIES=10 -> 9 sleeps)!
    sleeps.length = 0;
    forceWrongGenesis = true;
    await assert.rejects(() => rc.validateLive(), /^Error: reader validateLive: UNAVAILABLE$/, `${tag}: mismatched validator genesis fails after exhausting retries`);
    assert.equal(sleeps.length, 9, `${tag}: transient error exhausts RETRIES=10 (9 sleeps)`);
    forceWrongGenesis = false;

    // Non-transient error (missing program account -> DEPLOYMENT_MISMATCH / NOT_FOUND) MUST NOT retry (0 sleeps)!
    sleeps.length = 0;
    forceNonTransient = true;
    await assert.rejects(() => rc.validateLive(), /^Error: reader validateLive: /, `${tag}: non-transient deployment error rejects`);
    assert.equal(sleeps.length, 0, `${tag}: non-transient error fails immediately with 0 retry sleeps`);
  } finally {
    rc.dispose();
  }

  // 4. freezeAuthorityPermits forwarding: absent SPL escrow with freeze-authority mint succeeds WITH permit and fails WITHOUT permit (kills M6.13)!
  const freezer = base58Encode(randBytes(rng, 32));
  const splTradeTerms = makeTerms('spl', { seller: SOL_SELLER.address, buyer: SOL_BUYER.address });
  const splTradeId = sha256Hex(encodeSolanaTerms(splTradeTerms));
  const splWorld = makeWorld(splTradeTerms, { mint: { freeze: freezer } });
  const splEscrowAddr = escrowPda(splTradeTerms.seller, splTradeTerms.sellerNonce).address;
  const splVaultAddr = vaultPda(splEscrowAddr).address;
  splWorld.accounts.delete(splEscrowAddr);
  splWorld.accounts.delete(splVaultAddr);
  const splRpc = {
    async call(method, params) {
      if (method === 'getGenesisHash') return validatorGenesis;
      if (method === 'getMultipleAccounts') {
        const value = params[0].map(addr => (splWorld.accounts.has(addr) ? structuredClone(splWorld.accounts.get(addr)) : null));
        return { context: { apiVersion: '4.1.2', slot: splWorld.slot }, value };
      }
      if (method === 'getBlock') return { ...splWorld.block };
      throw new Error(`unexpected method ${method}`);
    },
  };
  const rcNoPermit = await createReaderCheck({
    rpc: splRpc,
    validatorGenesis,
    compiledGenesis: COMPILED_GENESIS,
    rpcUrl: 'http://127.0.0.1:8899',
    programId: SUPPORT_PROGRAM,
    programDataSha256: SUPPORT_PIN,
    soSha256: '0'.repeat(64),
    mints: [{ id: 'usd6', address: SUPPORT_MINT }],
    sleep: async () => {},
  });
  const rcWithPermit = await createReaderCheck({
    rpc: splRpc,
    validatorGenesis,
    compiledGenesis: COMPILED_GENESIS,
    rpcUrl: 'http://127.0.0.1:8899',
    programId: SUPPORT_PROGRAM,
    programDataSha256: SUPPORT_PIN,
    soSha256: '0'.repeat(64),
    mints: [{ id: 'usd6', address: SUPPORT_MINT }],
    freezeAuthorityPermits: [{ mint: SUPPORT_MINT, freezeAuthority: freezer }],
    sleep: async () => {},
  });
  try {
    await assert.rejects(
      () => rcNoPermit.observe(splTradeTerms, splTradeId),
      /^Error: reader read: UNSUPPORTED_PROVIDER$/,
      `${tag}: absent SPL trade with freeze authority refused when freezeAuthorityPermits omitted`,
    );
    const splObs = await rcWithPermit.observe(splTradeTerms, splTradeId);
    assert.equal(splObs.snapshot.escrow, null, `${tag}: freezeAuthorityPermits forwarded to reader so absent SPL read succeeds`);
    assert.equal(splObs.snapshot.mint.freezeAuthority, freezer, `${tag}: snapshot records permitted freezeAuthority`);
  } finally {
    rcNoPermit.dispose();
    rcWithPermit.dispose();
  }
});

// ============================================================================
// TEST 7: scripts/lib/localnet-manual-risk.mjs, localnet-send-evidence.mjs & solana-localnet-manual-risk.mjs
// ============================================================================
test('PBT: localnet-manual-risk, localnet-send-evidence & solana-localnet-manual-risk exact evidence oracles', async () => {
  const seed = 0x10970001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=manual-risk-and-send-evidence`;

  const termsHash = randHex(rng, 32);
  const profileId = randHex(rng, 16);

  // 1. confirmManualRisk (scripts/lib/localnet-manual-risk.mjs) — kills M7.01..M7.05!
  for (const role of ['seller', 'buyer']) {
    const review = {
      id: `rev-${role}`,
      // Prepend decoy field before 'Trade ID' so label === 'Trade ID' predicate is unshadowed (kills M7.01)!
      fields: [
        { label: 'Order', value: 'decoy-not-trade-id' },
        { label: 'Trade ID', value: termsHash },
      ],
      manualRisk: { disclosureVersion: 'manual-v1', termsHash, role },
    };
    assert.deepEqual(
      confirmManualRisk(review, role),
      {
        type: 'review.confirm',
        reviewId: `rev-${role}`,
        manualRisk: {
          disclosureVersion: 'manual-v1',
          termsHash,
          role,
          sellerWithholdingAcknowledged: true,
          railReversibilityAcknowledged: true,
          deadlineRiskAcknowledged: true,
        },
      },
      `${tag} role=${role}: confirmManualRisk builds exact confirmation payload`,
    );
  }
  for (const [label, badReview, role] of [
    ['non-hex', { id: 'r1', fields: [{ label: 'Trade ID', value: 'not-hex' }], manualRisk: { disclosureVersion: 'manual-v1', termsHash: 'not-hex', role: 'seller' } }, 'seller'],
    ['uppercase-64-hex', { id: 'r1', fields: [{ label: 'Trade ID', value: termsHash.toUpperCase() }], manualRisk: { disclosureVersion: 'manual-v1', termsHash: termsHash.toUpperCase(), role: 'seller' } }, 'seller'],
    ['short-63-hex', { id: 'r1', fields: [{ label: 'Trade ID', value: termsHash.slice(0, 63) }], manualRisk: { disclosureVersion: 'manual-v1', termsHash: termsHash.slice(0, 63), role: 'seller' } }, 'seller'],
    ['long-65-hex', { id: 'r1', fields: [{ label: 'Trade ID', value: termsHash + 'a' }], manualRisk: { disclosureVersion: 'manual-v1', termsHash: termsHash + 'a', role: 'seller' } }, 'seller'],
    ['prefixed-hex', { id: 'r1', fields: [{ label: 'Trade ID', value: '0x' + termsHash }], manualRisk: { disclosureVersion: 'manual-v1', termsHash: '0x' + termsHash, role: 'seller' } }, 'seller'],
    ['wrong-role', { id: 'r1', fields: [{ label: 'Trade ID', value: termsHash }], manualRisk: { disclosureVersion: 'manual-v1', termsHash, role: 'buyer' } }, 'seller'],
    ['wrong-disclosureVersion', { id: 'r1', fields: [{ label: 'Trade ID', value: termsHash }], manualRisk: { disclosureVersion: 'manual-v2', termsHash, role: 'seller' } }, 'seller'],
    ['mismatched-termsHash', { id: 'r1', fields: [{ label: 'Trade ID', value: termsHash }], manualRisk: { disclosureVersion: 'manual-v1', termsHash: randHex(rng, 32), role: 'seller' } }, 'seller'],
    ['extra-manualRisk-key', { id: 'r1', fields: [{ label: 'Trade ID', value: termsHash }], manualRisk: { disclosureVersion: 'manual-v1', termsHash, role: 'seller', extra: true } }, 'seller'],
  ]) {
    assert.throws(() => confirmManualRisk(badReview, role), assert.AssertionError, `${tag} manualRiskBad=${label}: throws AssertionError`);
  }

  // 2. assertLocalnetSendMarked (scripts/lib/localnet-send-evidence.mjs) — kills M8.03..M8.16!
  const fromAddr = '0x' + randHex(rng, 20);
  const toAddr = '0x' + randHex(rng, 20);
  const callData = '0x' + randHex(rng, 36);
  const walletTx = { from: fromAddr, to: toAddr, data: callData, value: '0x0', nonce: '0x7', chainId: '0x7a69' };
  const makePrepared = (overrides = {}) => JSON.stringify({
    v: 1,
    chainId: '31337',
    from: fromAddr,
    to: toAddr,
    data: callData,
    value: '0',
    nonce: '7',
    preparedAtBlock: '42',
    ...overrides,
  });
  const makeIntent = (overrides = {}) => ({
    version: 2,
    state: 'broadcast-unknown',
    originProfileId: profileId,
    account: fromAddr,
    createdAt: 1000,
    sendMarkedAt: 1005,
    updatedAt: 1010,
    binding: { chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-v1', tradeId: termsHash },
    submission: { chain: 'evm', nonce: '7', hash: null },
    preparedRequest: makePrepared(),
    ...overrides,
  });

  const validMarker = assertLocalnetSendMarked([makeIntent()], walletTx, profileId);
  assert.equal(validMarker.sendMarkedAt, 1005, `${tag}: assertLocalnetSendMarked returns verified v2 marker`);
  // Inclusive timestamp boundaries: sendMarkedAt === createdAt and sendMarkedAt === updatedAt (kills M8.15, M8.16)!
  assert.equal(assertLocalnetSendMarked([makeIntent({ sendMarkedAt: 1000 })], walletTx, profileId).sendMarkedAt, 1000, `${tag}: sendMarkedAt === createdAt boundary passes`);
  assert.equal(assertLocalnetSendMarked([makeIntent({ sendMarkedAt: 1010 })], walletTx, profileId).sendMarkedAt, 1010, `${tag}: sendMarkedAt === updatedAt boundary passes`);
  assert.equal(assertLocalnetSendMarked([makeIntent({ createdAt: 0, sendMarkedAt: 0, updatedAt: 0 })], walletTx, profileId).sendMarkedAt, 0, `${tag}: zero timestamp boundary passes`);

  for (const [label, intents, txOverride] of [
    ['empty', [], walletTx],
    ['duplicate-markers', [makeIntent(), makeIntent()], walletTx],
    ['legacy-v1', [makeIntent({ version: 1 })], walletTx],
    ['wrong-profile', [makeIntent({ originProfileId: randHex(rng, 16) })], walletTx],
    ['sendMarkedAt-before-created', [makeIntent({ sendMarkedAt: 999 })], walletTx],
    ['sendMarkedAt-after-updated', [makeIntent({ sendMarkedAt: 1011 })], walletTx],
    // Unshadowed negative & float sendMarkedAt within [createdAt, updatedAt] (kills M8.14)!
    ['sendMarkedAt-negative-in-range', [makeIntent({ createdAt: -10, sendMarkedAt: -5, updatedAt: 0 })], walletTx],
    ['sendMarkedAt-float-in-range', [makeIntent({ createdAt: 1000, sendMarkedAt: 1005.5, updatedAt: 1010 })], walletTx],
    ['wrong-account', [makeIntent({ account: '0x' + 'aa'.repeat(20) })], walletTx],
    ['wrong-submission-chain', [makeIntent({ submission: { chain: 'solana', nonce: '7', hash: null } })], walletTx],
    ['wrong-submission-nonce', [makeIntent({ submission: { chain: 'evm', nonce: '8', hash: null } })], walletTx],
    ['non-null-hash', [makeIntent({ submission: { chain: 'evm', nonce: '7', hash: '0x' + '11'.repeat(32) } })], walletTx],
    ['wrong-state', [makeIntent({ state: 'prepared' })], walletTx],
    ['wrong-chain', [makeIntent({ binding: { chain: 'solana', networkId: 'x', deploymentId: 'y', tradeId: termsHash } })], walletTx],
    ['prepared-wrong-v', [makeIntent({ preparedRequest: makePrepared({ v: 2 }) })], walletTx],
    ['prepared-extra-key', [makeIntent({ preparedRequest: makePrepared({ gas: '21000' }) })], walletTx],
    // Unshadowed address/data/decimal checks: txOverride matches bad value so ONLY the regex guard catches it (kills M8.03..M8.06)!
    ['prepared-bad-from-unshadowed', [makeIntent({ account: '0x123', preparedRequest: makePrepared({ from: '0x123' }) })], { ...walletTx, from: '0x123' }],
    ['prepared-bad-to-unshadowed', [makeIntent({ preparedRequest: makePrepared({ to: '0x123' }) })], { ...walletTx, to: '0x123' }],
    ['prepared-uppercase-address-unshadowed', [makeIntent({ preparedRequest: makePrepared({ to: toAddr.toUpperCase() }) })], { ...walletTx, to: toAddr.toUpperCase() }],
    ['prepared-odd-hex-data-unshadowed', [makeIntent({ preparedRequest: makePrepared({ data: '0xabc' }) })], { ...walletTx, data: '0xabc' }],
    ['prepared-uppercase-data-unshadowed', [makeIntent({ preparedRequest: makePrepared({ data: callData.toUpperCase() }) })], { ...walletTx, data: callData.toUpperCase() }],
    ['prepared-nonhex-data-unshadowed', [makeIntent({ preparedRequest: makePrepared({ data: 'abcd' }) })], { ...walletTx, data: 'abcd' }],
    ['prepared-leading-zero-block', [makeIntent({ preparedRequest: makePrepared({ preparedAtBlock: '07' }) })], walletTx],
    ['prepared-leading-zero-value', [makeIntent({ preparedRequest: makePrepared({ value: '00' }) })], walletTx],
    ['prepared-leading-zero-nonce', [makeIntent({ preparedRequest: makePrepared({ nonce: '07' }) })], walletTx],
    ['prepared-leading-zero-chainId', [makeIntent({ preparedRequest: makePrepared({ chainId: '031337' }) })], walletTx],
    ['prepared-79-digit-block', [makeIntent({ preparedRequest: makePrepared({ preparedAtBlock: '1' + '0'.repeat(78) }) })], walletTx],
    ['prepared-mismatched-value', [makeIntent({ preparedRequest: makePrepared({ value: '1' }) })], walletTx],
  ]) {
    assert.throws(() => assertLocalnetSendMarked(intents, txOverride, profileId), assert.AssertionError, `${tag} evmMarkerBad=${label}: throws AssertionError`);
  }

  // 3. acknowledgeSolanaRisk, acknowledgeAndConnect, acknowledgeSolanaRiskInBrowser & assertSolanaRiskRecord (scripts/lib/solana-localnet-manual-risk.mjs) — kills C5 + H4!
  const dispatched = [];
  const state = {
    proposals: [{ id: 'prop-1', binding: { tradeId: termsHash }, manualRiskAcknowledged: false }],
    trades: [{ id: termsHash, role: 'buyer', manualRiskAcknowledged: false }],
  };
  let nextAckResult = { ok: true };
  const fakeController = {
    snapshot: () => state,
    dispatch: async action => {
      dispatched.push(action);
      if (action.type === 'manualRisk.acknowledge') {
        if (!nextAckResult.ok) return nextAckResult;
        if (action.acknowledgement.role === 'seller') state.proposals[0].manualRiskAcknowledged = true;
        else state.trades[0].manualRiskAcknowledged = true;
        return nextAckResult;
      }
      return { ok: true, connectedAction: action };
    },
  };

  const propConnectRes = await acknowledgeAndConnect(fakeController, { proposalId: 'prop-1' });
  assert.deepEqual(
    dispatched,
    [
      {
        type: 'manualRisk.acknowledge',
        acknowledgement: {
          termsHash,
          role: 'seller',
          disclosureVersion: 'manual-v1',
          sellerWithholdingAcknowledged: true,
          railReversibilityAcknowledged: true,
          deadlineRiskAcknowledged: true,
        },
      },
      { type: 'funding.wallet.connect', proposalId: 'prop-1' },
    ],
    `${tag}: proposal acknowledgeAndConnect dispatches exact acknowledge payload and funding.wallet.connect with selection`,
  );
  assert.deepEqual(propConnectRes, { ok: true, connectedAction: { type: 'funding.wallet.connect', proposalId: 'prop-1' } }, `${tag}: acknowledgeAndConnect returns connect dispatch result`);

  // Already acknowledged proposal skips duplicate acknowledge!
  dispatched.length = 0;
  await acknowledgeSolanaRisk(fakeController, { proposalId: 'prop-1' });
  assert.equal(dispatched.length, 0, `${tag}: already acknowledged proposal skips dispatch`);

  // Failed manualRisk.acknowledge dispatch MUST throw AssertionError (kills M9.06)!
  nextAckResult = { ok: false, code: 'DENIED' };
  await assert.rejects(
    () => acknowledgeSolanaRisk(fakeController, { tradeId: termsHash }),
    assert.AssertionError,
    `${tag}: failed manualRisk.acknowledge dispatch fails closed with AssertionError`,
  );
  nextAckResult = { ok: true };
  dispatched.length = 0;

  const tradeConnectRes = await acknowledgeAndConnect(fakeController, { tradeId: termsHash });
  assert.deepEqual(
    dispatched,
    [
      {
        type: 'manualRisk.acknowledge',
        acknowledgement: {
          termsHash,
          role: 'buyer',
          disclosureVersion: 'manual-v1',
          sellerWithholdingAcknowledged: true,
          railReversibilityAcknowledged: true,
          deadlineRiskAcknowledged: true,
        },
      },
      { type: 'wallet.connect', tradeId: termsHash },
    ],
    `${tag}: trade acknowledgeAndConnect dispatches exact buyer acknowledge payload and wallet.connect with tradeId`,
  );
  assert.deepEqual(tradeConnectRes, { ok: true, connectedAction: { type: 'wallet.connect', tradeId: termsHash } }, `${tag}: trade acknowledgeAndConnect returns connect dispatch result`);

  await assert.rejects(() => acknowledgeSolanaRisk(fakeController, { tradeId: 'missing' }), assert.AssertionError, `${tag}: missing selection fails assertion`);

  // 3b. acknowledgeSolanaRiskInBrowser(section) against deterministic fake Playwright locator (kills C5 / M9.08)!
  const makeFakeRiskSection = ({ attr = 'pending', checkboxCount = 3, preCheckedIndex = -1, preEnabledAt = -1 } = {}) => {
    const events = [];
    const checked = Array.from({ length: checkboxCount }, (_, i) => i === preCheckedIndex);
    let currentAttr = attr;
    let clicked = false;
    const riskLocator = {
      waitFor: async () => { events.push('risk.waitFor'); },
      getAttribute: async name => {
        events.push(`risk.getAttribute:${name}`);
        assert.equal(name, 'data-manual-risk', `${tag}: browser risk checks data-manual-risk attribute`);
        return currentAttr;
      },
      getByRole: (role, opts) => {
        if (role === 'button') {
          events.push(`button:${opts?.name}:exact=${opts?.exact}`);
          assert.equal(opts?.name, 'Acknowledge settlement risks', `${tag}: exact acknowledge button label`);
          assert.equal(opts?.exact, true, `${tag}: exact button match enabled`);
          return {
            isDisabled: async () => {
              const checkedCount = checked.filter(Boolean).length;
              if (preEnabledAt === checkedCount) return false;
              return checkedCount < checkboxCount;
            },
            click: async () => {
              events.push('button.click');
              clicked = true;
              currentAttr = 'acknowledged';
            },
          };
        }
        if (role === 'checkbox') {
          return {
            count: async () => checkboxCount,
            nth: i => ({
              isChecked: async () => checked[i],
              check: async () => {
                events.push(`check:${i}`);
                checked[i] = true;
              },
            }),
          };
        }
        throw new Error(`unexpected role ${role}`);
      },
    };
    const section = {
      locator: sel => {
        events.push(`locator:${sel}`);
        if (sel === '[data-manual-risk]') return riskLocator;
        if (sel === '[data-manual-risk="acknowledged"]') {
          return {
            waitFor: async () => {
              events.push('ack.waitFor');
              assert.equal(currentAttr, 'acknowledged', `${tag}: acknowledged locator waits until acknowledged`);
            },
          };
        }
        throw new Error(`unexpected selector ${sel}`);
      },
    };
    return { section, events, getClicked: () => clicked };
  };

  // Already acknowledged early return!
  const alreadyAck = makeFakeRiskSection({ attr: 'acknowledged' });
  await acknowledgeSolanaRiskInBrowser(alreadyAck.section);
  assert.deepEqual(alreadyAck.events, ['locator:[data-manual-risk]', 'risk.waitFor', 'risk.getAttribute:data-manual-risk'], `${tag}: already acknowledged browser section returns early without clicking`);

  // Pending happy path: checks 3 boxes sequentially while disabled, clicks button, waits for acknowledged!
  const pendingAck = makeFakeRiskSection({ attr: 'pending' });
  await acknowledgeSolanaRiskInBrowser(pendingAck.section);
  assert.equal(pendingAck.getClicked(), true, `${tag}: browser risk acknowledgement clicks button after checking all 3 boxes`);
  assert.deepEqual(
    pendingAck.events,
    [
      'locator:[data-manual-risk]',
      'risk.waitFor',
      'risk.getAttribute:data-manual-risk',
      'button:Acknowledge settlement risks:exact=true',
      'check:0',
      'check:1',
      'check:2',
      'button.click',
      'locator:[data-manual-risk="acknowledged"]',
      'ack.waitFor',
    ],
    `${tag}: browser risk acknowledgement follows exact ordered UI interaction sequence`,
  );

  // Refusal cases: wrong checkbox count (both too few and too many -> kills N9.04), pre-checked box, pre-enabled button!
  for (const [label, opts] of [
    ['wrong-checkbox-count', { checkboxCount: 2 }],
    ['too-many-checkboxes', { checkboxCount: 4 }],
    ['pre-checked-box', { preCheckedIndex: 1 }],
    ['pre-enabled-button', { preEnabledAt: 0 }],
  ]) {
    const badSec = makeFakeRiskSection(opts);
    await assert.rejects(() => acknowledgeSolanaRiskInBrowser(badSec.section), assert.AssertionError, `${tag} browserRiskBad=${label}: throws AssertionError`);
  }

  // 3c. assertSolanaRiskRecord deterministic ID & strict payload verification (kills M9.12, M9.14, M9.15)!
  const expectedRiskId = sha256Hex(`p2p-offramp/solana-local-manual-risk/v1:manual-v1:${profileId}:seller:${termsHash}`).slice(0, 32);
  const encodeConsent = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const validConsent = {
    version: 1,
    termsHash,
    role: 'seller',
    disclosureVersion: 'manual-v1',
    sellerWithholdingAcknowledged: true,
    railReversibilityAcknowledged: true,
    deadlineRiskAcknowledged: true,
    acceptedAtLocalMs: 1_700_000_000_000,
  };
  const validRecord = { id: expectedRiskId, kind: 'preference', schemaVersion: 1, payload: encodeConsent(validConsent) };
  assert.doesNotThrow(() => assertSolanaRiskRecord({ records: [validRecord] }, profileId, termsHash, 'seller'), `${tag}: valid Solana risk record passes`);
  // acceptedAtLocalMs === 0 lower bound MUST pass (kills M9.12)!
  assert.doesNotThrow(
    () => assertSolanaRiskRecord({ records: [{ ...validRecord, payload: encodeConsent({ ...validConsent, acceptedAtLocalMs: 0 }) }] }, profileId, termsHash, 'seller'),
    `${tag}: acceptedAtLocalMs === 0 boundary passes`,
  );

  for (const [label, recs] of [
    ['missing-record', []],
    ['wrong-kind', [{ ...validRecord, kind: 'trade' }]],
    ['wrong-schemaVersion', [{ ...validRecord, schemaVersion: 2 }]],
    ['wrong-version', [{ ...validRecord, payload: encodeConsent({ ...validConsent, version: 2 }) }]],
    ['wrong-termsHash', [{ ...validRecord, payload: encodeConsent({ ...validConsent, termsHash: randHex(rng, 32) }) }]],
    ['wrong-role', [{ ...validRecord, payload: encodeConsent({ ...validConsent, role: 'buyer' }) }]],
    ['wrong-disclosureVersion', [{ ...validRecord, payload: encodeConsent({ ...validConsent, disclosureVersion: 'manual-v2' }) }]],
    ['false-withholding-ack', [{ ...validRecord, payload: encodeConsent({ ...validConsent, sellerWithholdingAcknowledged: false }) }]],
    ['false-reversibility-ack', [{ ...validRecord, payload: encodeConsent({ ...validConsent, railReversibilityAcknowledged: false }) }]],
    ['false-deadline-ack', [{ ...validRecord, payload: encodeConsent({ ...validConsent, deadlineRiskAcknowledged: false }) }]],
    ['extra-field', [{ ...validRecord, payload: encodeConsent({ ...validConsent, extra: 1 }) }]],
    ['string-timestamp', [{ ...validRecord, payload: encodeConsent({ ...validConsent, acceptedAtLocalMs: '123' }) }]],
  ]) {
    assert.throws(() => assertSolanaRiskRecord({ records: recs }, profileId, termsHash, 'seller'), assert.AssertionError, `${tag} solRiskBad=${label}: throws AssertionError`);
  }
  assert.throws(
    () => assertSolanaRiskRecord({ records: [{ ...validRecord, payload: encodeConsent({ ...validConsent, acceptedAtLocalMs: -1 }) }] }, profileId, termsHash, 'seller'),
    err => err.name === 'ValidationError',
    `${tag} solRiskBad=neg-timestamp: refused by parseStrictJsonBytes ValidationError`,
  );
});

// ============================================================================
// TEST 8: scripts/lib/solana-localnet-payout-diagnostics.mjs
// ============================================================================
test('PBT: solana-localnet-payout-diagnostics failure-only sanitization, DOM readUi, bounds & terminal predecessor oracle', async t => {
  const seed = 0x10980001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=solana-payout-diagnostics`;

  const tradeId = randHex(rng, 32);
  const otherTradeId = randHex(rng, 32);
  const seller = base58Encode(randBytes(rng, 32));

  const makeFixture = (overrides = {}) => ({
    chain: { seller, summary: { appSends: [] } },
    prompts: [],
    walletConnects: 0,
    page: {
      evaluate: async () => ({
        mainPresent: true,
        profilePresent: true,
        cardPresent: true,
        phase: 'ready',
        busy: false,
        walletTradeMatched: true,
        walletAccountMatched: true,
        chainState: 'released',
        paidOut: false,
        payoutPresent: true,
        payoutEnabled: true,
        reviewPresent: false,
        alertPresent: false,
        intentCount: 35,
        intentsTruncated: true,
        intents: Array.from({ length: 35 }, (_, i) => ({ action: i === 0 ? 'release' : 'secret-leak', state: i === 0 ? 'finalized' : 'bogus-state' })),
        conditions: ['rent-shortfall', 'PRIVATE_SECRET_TEXT', 'vault-frozen', 'c4', 'c5', 'c6', 'c7', 'c8', 'c9'],
      }),
    },
    vault: async () => ({
      intents: [
        { binding: { tradeId: otherTradeId }, action: 'release', state: 'sendMarked' },
        { binding: { tradeId }, action: 'release', state: 'finalized' },
        { binding: { tradeId }, action: 'payout', state: 'prepared' },
      ],
    }),
    ...overrides,
  });

  // 1. Success path returns exact value, does NOT invoke log, and enforces zero sends/prompts/connects!
  const logs = [];
  const okFixture = makeFixture();
  const ret = await withSolanaPayoutDiagnostics(
    { fixture: okFixture, tradeId, scenario: 'initial-release', precedingAction: 'release' },
    async setStage => { setStage('review-visible'); return 'admitted-ok'; },
    { log: rec => logs.push(rec) },
  );
  assert.equal(ret, 'admitted-ok', `${tag}: success path returns operation value`);
  assert.equal(logs.length, 0, `${tag}: success path emits zero diagnostic logs`);

  // Mutating sends/prompts/walletConnects during operation MUST fail & emit diagnostic record (and default stage='payout-click', kills M10.16)!
  for (const [label, mutate, expectedFlag] of [
    ['unexpected-send', f => f.chain.summary.appSends.push('tx1'), 'sendsUnchanged'],
    ['unexpected-prompt', f => f.prompts.push('p1'), 'promptsUnchanged'],
    ['unexpected-connect', f => { f.walletConnects++; }, 'walletConnectsUnchanged'],
  ]) {
    logs.length = 0;
    const f = makeFixture();
    await assert.rejects(
      () => withSolanaPayoutDiagnostics(
        { fixture: f, tradeId, scenario: 'initial-release', precedingAction: 'release' },
        async () => { mutate(f); return 'should-fail'; },
        { log: rec => logs.push(rec) },
      ),
      assert.AssertionError,
      `${tag} sideEffect=${label}: fails admission assertion`,
    );
    assert.equal(logs.length, 1, `${tag} sideEffect=${label}: emits diagnostic record`);
    assert.equal(logs[0].stage, 'payout-click', `${tag} sideEffect=${label}: omitted stage defaults to payout-click`);
    assert.equal(logs[0].counts[expectedFlag], false, `${tag} sideEffect=${label}: diagnostic marks ${expectedFlag}=false`);
  }

  // 2. Failure capture sanitizes unknown categories (including phase/chainState/coercion helpers), filters foreign tradeId, bounds intents<=32 & conditions<=8!
  logs.length = 0;
  const origErr = new Error('ORIGINAL_FAILURE_MUST_PROPAGATE');
  const failFixture = makeFixture();
  await assert.rejects(
    () => withSolanaPayoutDiagnostics(
      { fixture: failFixture, tradeId, scenario: 'unknown-scenario', stage: 'unknown-stage', precedingAction: 'release' },
      async setStage => { setStage('review-assertions'); throw origErr; },
      { log: rec => logs.push(rec) },
    ),
    err => err === origErr,
    `${tag}: rethrows exact original error identity`,
  );
  assert.equal(logs.length, 1, `${tag}: failure emits exactly 1 diagnostic record`);
  const diag = logs[0];
  assert.equal(diag.kind, 'SOLANA_PAYOUT_ADMISSION_DIAGNOSTIC', `${tag}: diagnostic kind exact`);
  assert.equal(diag.version, 1, `${tag}: diagnostic version === 1`);
  assert.equal(diag.ReleaseEnabled, 0, `${tag}: diagnostic pins ReleaseEnabled=0`);
  assert.equal(diag.scenario, 'unrecognized', `${tag}: unknown scenario sanitized to unrecognized`);
  assert.equal(diag.stage, 'review-assertions', `${tag}: setStage updates reported stage`);
  assert.equal(diag.ui.status, 'available', `${tag}: ui status available`);
  assert.equal(diag.ui.intents.length, 32, `${tag}: ui intents truncated to MAX_INTENTS=32`);
  assert.equal(diag.ui.intentsTruncated, true, `${tag}: ui intentsTruncated=true`);
  assert.equal(diag.ui.intents[1].action, 'unrecognized', `${tag}: unknown intent action sanitized`);
  assert.equal(diag.ui.intents[1].state, 'unrecognized', `${tag}: unknown intent state sanitized`);
  assert.equal(diag.ui.conditions.length, 8, `${tag}: ui conditions truncated to MAX_CONDITIONS=8`);
  assert.equal(diag.ui.conditions[1], 'unrecognized', `${tag}: unknown condition string sanitized (no secret leak)`);
  assert.equal(JSON.stringify(diag).includes('PRIVATE_SECRET_TEXT'), false, `${tag}: raw secret never appears in diagnostic JSON`);
  // Foreign-tradeId intent MUST be excluded (kills M10.12), plus exact count/truncated/intents (kills M10.13)!
  assert.deepEqual(
    diag.journal,
    {
      status: 'available',
      count: 2,
      truncated: false,
      intents: [
        { action: 'release', state: 'finalized' },
        { action: 'payout', state: 'prepared' },
      ],
      precedingFinalized: true,
      precedingUnresolved: false,
      otherUnresolved: true,
    },
    `${tag}: journal filters foreign tradeId and projects exact count, truncated, intents & flags`,
  );

  // 2b. Coercion/sanitization edge cases: non-boolean/negative/null/unknown phase & chainState + precedingUnresolved=true / otherUnresolved=false (kills M10.01..M10.03, M10.09..M10.10, M10.14..M10.15)!
  logs.length = 0;
  const edgeFixture = makeFixture({
    page: {
      evaluate: async () => ({
        mainPresent: 1,
        profilePresent: 'yes',
        cardPresent: null,
        phase: 'SECRET_PHASE',
        busy: null,
        walletTradeMatched: false,
        walletAccountMatched: false,
        chainState: 'SECRET_CHAIN_STATE',
        paidOut: undefined,
        payoutPresent: false,
        payoutEnabled: null,
        reviewPresent: false,
        alertPresent: false,
        intentCount: -5,
        intentsTruncated: false,
        intents: [],
        conditions: [],
      }),
    },
    vault: async () => ({
      intents: [
        { binding: { tradeId }, action: 'release', state: 'sendMarked' },
        { binding: { tradeId }, action: 'fund', state: 'finalized' },
      ],
    }),
  });
  await assert.rejects(
    () => withSolanaPayoutDiagnostics(
      { fixture: edgeFixture, tradeId, scenario: null, stage: null, precedingAction: 'release' },
      async () => { throw origErr; },
      { log: rec => logs.push(rec) },
    ),
    err => err === origErr,
    `${tag}: edge coercion fixture rethrows original error`,
  );
  assert.equal(logs[0].scenario, null, `${tag}: null scenario stays null (not unrecognized, kills M10.01)`);
  assert.equal(logs[0].stage, null, `${tag}: explicit null stage stays null`);
  assert.equal(logs[0].ui.mainPresent, null, `${tag}: non-boolean truthy mainPresent coerces to null (kills M10.02)`);
  assert.equal(logs[0].ui.profilePresent, null, `${tag}: non-boolean string profilePresent coerces to null`);
  assert.equal(logs[0].ui.phase, 'unrecognized', `${tag}: unknown phase sanitized to unrecognized (kills M10.09)`);
  assert.equal(logs[0].ui.chainState, 'unrecognized', `${tag}: unknown chainState sanitized to unrecognized (kills M10.10)`);
  assert.equal(logs[0].ui.intentCount, null, `${tag}: negative intentCount coerces to null (kills M10.03)`);
  assert.equal(logs[0].journal.precedingFinalized, false, `${tag}: journal precedingFinalized=false`);
  assert.equal(logs[0].journal.precedingUnresolved, true, `${tag}: journal precedingUnresolved=true (kills M10.14)`);
  assert.equal(logs[0].journal.otherUnresolved, false, `${tag}: journal otherUnresolved=false (kills M10.15)`);

  // 3. Execute browser-side readUi directly against synthetic document with decoys, unshadowed nodeType===3, true flags & absent-DOM nulls (kills C6 + M10.04..M10.08)!
  const prevDoc = globalThis.document;
  try {
    const decoyCard = {
      getAttribute: k => ({ 'data-trade-id': otherTradeId, 'data-chain-state': 'funded', 'data-paid-out': 'false' }[k] ?? null),
      querySelectorAll: () => [],
    };
    const decoyBtn = { textContent: 'Cancel trade', disabled: true };
    const payoutBtn = { textContent: 'Review separate payout', disabled: false };
    const liClean = { childNodes: [{ nodeType: 3, textContent: 'release: finalized ' }, { nodeType: 1, textContent: 'SECRET_SIG_IN_CODE_NODE' }] };
    // Unshadowed nodeType===3 check (kills M10.08): text node ends at 'release: ', element node supplies 'finalized'!
    // When nodeType===3 is enforced, prefix is 'release: ' so state is undefined -> null; if unfiltered, it parses 'finalized'!
    const liElementLeak = { childNodes: [{ nodeType: 3, textContent: 'release: ' }, { nodeType: 1, textContent: 'finalized' }] };
    const decoyP = { textContent: 'Status notice: vault-frozen' };
    const condP = { textContent: 'Payout condition: rent-shortfall, secret-raw-text' };
    const card = {
      getAttribute: k => ({ 'data-trade-id': tradeId, 'data-chain-state': 'released', 'data-paid-out': 'true' }[k] ?? null),
      querySelectorAll: sel => (sel === 'button' ? [decoyBtn, payoutBtn] : sel === 'ul > li' ? [liClean, liElementLeak] : sel === 'p' ? [decoyP, condP] : []),
    };
    const main = {
      getAttribute: k => ({ 'data-profile-id': 'p1', 'data-phase': 'ready', 'aria-busy': 'true', 'data-wallet-trade': tradeId, 'data-wallet-account': seller }[k] ?? null),
    };
    globalThis.document = {
      querySelector: sel => (sel === 'main' ? main : null),
      querySelectorAll: sel => (sel === '[data-trade-id]' ? [decoyCard, card] : []),
    };
    logs.length = 0;
    const domFixture = makeFixture({
      page: { evaluate: async (fn, arg) => fn(arg) },
      vault: async () => { throw new Error('vault locked'); },
    });
    await assert.rejects(
      () => withSolanaPayoutDiagnostics(
        { fixture: domFixture, tradeId, scenario: 'refund', precedingAction: 'refund' },
        async () => { throw origErr; },
        { log: rec => logs.push(rec) },
      ),
      err => err === origErr,
      `${tag}: DOM readUi + unavailable vault still rethrows original error`,
    );
    assert.equal(logs[0].ui.cardPresent, true, `${tag}: readUi selects exact matching data-trade-id card past decoy (kills M10.04)`);
    assert.equal(logs[0].ui.busy, true, `${tag}: readUi flag('true') parses aria-busy='true' -> true (kills M10.07)`);
    assert.equal(logs[0].ui.paidOut, true, `${tag}: readUi flag('true') parses data-paid-out='true' -> true`);
    assert.equal(logs[0].ui.payoutEnabled, true, `${tag}: readUi selects Review separate payout button past disabled decoy (kills M10.05)`);
    assert.deepEqual(
      logs[0].ui.intents,
      [
        { action: 'release', state: 'finalized' },
        { action: null, state: null },
      ],
      `${tag}: readUi ignores element childNodes (unshadowed kill of M10.08)`,
    );
    assert.deepEqual(logs[0].ui.conditions, ['rent-shortfall', 'unrecognized'], `${tag}: readUi filters only 'Payout condition:' <p> nodes past decoy (kills M10.06)`);
    assert.equal(JSON.stringify(logs[0]).includes('SECRET_SIG_IN_CODE_NODE'), false, `${tag}: <code> element content never leaked`);
    assert.deepEqual(logs[0].journal, { status: 'unavailable' }, `${tag}: throwing vault yields status=unavailable`);

    // Real DOM readUi >32 <li> truncation flag check (kills N10.04: readUi slices to 32 before sanitizeUi)!
    const manyLis = Array.from({ length: 33 }, () => ({ childNodes: [{ nodeType: 3, textContent: 'release: cancelled' }] }));
    const bigCard = {
      getAttribute: k => ({ 'data-trade-id': tradeId, 'data-chain-state': 'released', 'data-paid-out': 'false' }[k] ?? null),
      querySelectorAll: sel => (sel === 'ul > li' ? manyLis : []),
    };
    globalThis.document = {
      querySelector: sel => (sel === 'main' ? main : null),
      querySelectorAll: sel => (sel === '[data-trade-id]' ? [bigCard] : []),
    };
    logs.length = 0;
    await assert.rejects(
      () => withSolanaPayoutDiagnostics(
        { fixture: domFixture, tradeId, scenario: 'initial-release', precedingAction: 'release' },
        async () => { throw origErr; },
        { log: rec => logs.push(rec) },
      ),
      err => err === origErr,
      `${tag}: 33-li DOM readUi still rethrows original error`,
    );
    assert.equal(logs[0].ui.intentCount, 33, `${tag}: real DOM readUi reports exact intentCount=33`);
    assert.equal(logs[0].ui.intents.length, 32, `${tag}: real DOM readUi slices intents to 32`);
    assert.equal(logs[0].ui.intentsTruncated, true, `${tag}: real DOM readUi flags intentsTruncated=true for >32 <li> nodes (kills N10.04)`);

    // Absent DOM main & card: phase/chainState/busy/paidOut stay null (kills M10.01)!
    globalThis.document = { querySelector: () => null, querySelectorAll: () => [] };
    logs.length = 0;
    await assert.rejects(
      () => withSolanaPayoutDiagnostics(
        { fixture: domFixture, tradeId, scenario: 'refund', precedingAction: 'refund' },
        async () => { throw origErr; },
        { log: rec => logs.push(rec) },
      ),
      err => err === origErr,
      `${tag}: absent DOM still rethrows original error`,
    );
    assert.equal(logs[0].ui.mainPresent, false, `${tag}: absent DOM sets mainPresent=false`);
    assert.equal(logs[0].ui.phase, null, `${tag}: absent DOM keeps phase=null`);
    assert.equal(logs[0].ui.chainState, null, `${tag}: absent DOM keeps chainState=null`);
    assert.equal(logs[0].ui.busy, null, `${tag}: absent DOM keeps busy=null`);
    assert.equal(logs[0].ui.paidOut, null, `${tag}: absent DOM keeps paidOut=null`);
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }

  // Hung observers hit captureTimeoutMs cleanly & invalid/oversized captureTimeoutMs clamps to 2000ms (kills M10.20)!
  logs.length = 0;
  const hungFixture = makeFixture({
    page: { evaluate: () => new Promise(() => {}) },
    vault: () => new Promise(() => {}),
  });
  await assert.rejects(
    () => withSolanaPayoutDiagnostics(
      { fixture: hungFixture, tradeId, scenario: 'initial-release', precedingAction: 'release' },
      async () => { throw origErr; },
      { captureTimeoutMs: 25, log: rec => { logs.push(rec); throw new Error('logger broken'); } },
    ),
    err => err === origErr,
    `${tag}: timed-out observers and throwing logger never hide original error`,
  );
  assert.deepEqual(logs[0].ui, { status: 'timed-out' }, `${tag}: hung UI observer resolves timed-out`);
  assert.deepEqual(logs[0].journal, { status: 'timed-out' }, `${tag}: hung vault observer resolves timed-out`);

  // Verify captureTimeoutMs validation (-1 / NaN -> fallback 2000ms; 50_000 -> clamped to 2000ms) deterministically via t.mock.timers!
  t.mock.timers.enable();
  try {
    for (const [label, badTimeout] of [['negative', -1], ['nan', Number.NaN]]) {
      logs.length = 0;
      const tickFixture = makeFixture({
        page: {
          evaluate: async () => {
            t.mock.timers.tick(50);
            return { mainPresent: true };
          },
        },
        vault: async () => ({ intents: [] }),
      });
      await assert.rejects(
        () => withSolanaPayoutDiagnostics(
          { fixture: tickFixture, tradeId, scenario: 'initial-release', precedingAction: 'release' },
          async () => { throw origErr; },
          { captureTimeoutMs: badTimeout, log: rec => logs.push(rec) },
        ),
        err => err === origErr,
        `${tag} timeoutFallback=${label}: rethrows original error`,
      );
      assert.equal(logs[0].ui.status, 'available', `${tag} timeoutFallback=${label}: invalid captureTimeoutMs falls back to 2000ms instead of firing at 50ms`);
    }

    // Oversized captureTimeoutMs=50_000 MUST clamp to <= 2000ms!
    logs.length = 0;
    const clampFixture = makeFixture({
      page: {
        evaluate: () => {
          t.mock.timers.tick(2000);
          return new Promise(() => {});
        },
      },
      vault: () => new Promise(() => {}),
    });
    await assert.rejects(
      () => withSolanaPayoutDiagnostics(
        { fixture: clampFixture, tradeId, scenario: 'initial-release', precedingAction: 'release' },
        async () => { throw origErr; },
        { captureTimeoutMs: 50_000, log: rec => logs.push(rec) },
      ),
      err => err === origErr,
      `${tag} timeoutClamp: rethrows original error`,
    );
    assert.deepEqual(logs[0].ui, { status: 'timed-out' }, `${tag} timeoutClamp: captureTimeoutMs=50_000 clamped to 2000ms`);
  } finally {
    t.mock.timers.reset();
  }

  // 4. assertPayoutJournalTerminal — covers release, refund, failed/dropped terminals, and unrelated unresolved actions (kills M10.21..M10.23)!
  const goodIntents = [
    { binding: { tradeId }, action: 'release', state: 'cancelled', intentId: 'id-1' },
    { binding: { tradeId }, action: 'release', state: 'failed', intentId: 'id-f' },
    { binding: { tradeId }, action: 'release', state: 'dropped', intentId: 'id-d' },
    { binding: { tradeId }, action: 'release', state: 'finalized', intentId: 'id-2' },
    { binding: { tradeId }, action: 'payout', state: 'prepared', intentId: 'id-p' },
  ];
  assert.doesNotThrow(
    () => assertPayoutJournalTerminal(goodIntents, tradeId, 'release', 'id-2'),
    `${tag}: terminal release with cancelled/failed/dropped history and unrelated unresolved payout passes`,
  );
  const refundIntents = [
    { binding: { tradeId }, action: 'refund', state: 'failed', intentId: 'ref-1' },
    { binding: { tradeId }, action: 'refund', state: 'dropped', intentId: 'ref-2' },
    { binding: { tradeId }, action: 'refund', state: 'finalized', intentId: 'ref-3' },
  ];
  assert.doesNotThrow(
    () => assertPayoutJournalTerminal(refundIntents, tradeId, 'refund', 'ref-3'),
    `${tag}: terminal finalized refund with failed/dropped predecessors passes`,
  );
  for (const [label, intents, act, expId] of [
    ['bad-action-fund', goodIntents, 'fund', null],
    ['bad-action-payout', goodIntents, 'payout', null],
    ['no-finalized', [{ binding: { tradeId }, action: 'release', state: 'cancelled', intentId: 'id-1' }], 'release', null],
    ['unresolved-alongside-finalized', [...goodIntents, { binding: { tradeId }, action: 'release', state: 'sendMarked', intentId: 'id-3' }], 'release', 'id-2'],
    ['wrong-expected-id', goodIntents, 'release', 'id-1'],
    ['wrong-trade-id', [{ binding: { tradeId: 'other' }, action: 'release', state: 'finalized', intentId: 'id-2' }], 'release', 'id-2'],
  ]) {
    assert.throws(() => assertPayoutJournalTerminal(intents, tradeId, act, expId), assert.AssertionError, `${tag} payoutTermBad=${label}: throws AssertionError`);
  }
});

// ============================================================================
// TEST 9: scripts/lib/solana-localnet-withheld-send.mjs & solana-withheld-transport-qualification.mjs
// ============================================================================
test('PBT: solana withheld-send HTTP 503 response & warmed transport qualification trial invariants', async () => {
  const seed = 0x10990001;
  const tag = `seed=0x${seed.toString(16)} tag=solana-withheld-send-transport`;

  // 1. rejectWithheldSolanaSend over a REAL loopback HTTP server — fixed headers MUST override caller headers (kills M11.03)!
  await withLoopbackServer((_req, res) => {
    rejectWithheldSolanaSend(res, {
      'Content-Type': 'application/json',
      'Cache-Control': 'public',
      'Content-Length': '999',
      'X-Custom-Fixture': 'withheld-1',
      'Access-Control-Allow-Origin': '*',
    });
  }, async url => {
    const resp = await fetch(url);
    const body = await resp.text();
    assert.equal(resp.status, 503, `${tag}: rejectWithheldSolanaSend returns HTTP 503`);
    assert.equal(resp.headers.get('content-type'), 'text/plain', `${tag}: fixed Content-Type=text/plain overrides caller header`);
    assert.equal(resp.headers.get('cache-control'), 'no-store', `${tag}: fixed Cache-Control=no-store overrides caller header`);
    assert.equal(resp.headers.get('content-length'), String(Buffer.byteLength('Acknowledgment unavailable.')), `${tag}: fixed exact Content-Length overrides caller header`);
    assert.equal(resp.headers.get('x-custom-fixture'), 'withheld-1', `${tag}: preserves non-conflicting caller headers`);
    assert.equal(body, 'Acknowledgment unavailable.', `${tag}: exact HTTP 503 body`);
  });

  // 2. qualifyWarmedSolanaTransport constants, warm window [0..WARM_READS-1] vs warm[WARM_READS], trials[] payloads, totals, exhaustion & non-retryable failures (kills H2)!
  assert.equal(WARM_READS, 8, `${tag}: WARM_READS === 8`);
  assert.equal(MAX_TRANSPORT_TRIALS, 8, `${tag}: MAX_TRANSPORT_TRIALS === 8`);

  const makeTrial = (sendSocket, overrides = {}) => ({
    observed: { applicationCalls: 1, fetchCalls: 1, fetchFailures: 0, statuses: [503], refusal: 'RPC_UNAVAILABLE' },
    warm: Array.from({ length: WARM_READS + 1 }, (_, i) => ({ socket: 10 + i })),
    sends: [{ socket: sendSocket }],
    completed: [503],
    errors: [],
    pageErrors: [],
    unexpected: [],
    ...overrides,
  });

  // Trial 1: sendSocket === warm[WARM_READS].socket (18, 9th read) -> MUST remain cold (kills M12.11)!
  // Trial 2: sendSocket === 99 (unseen) -> cold!
  // Trial 3: sendSocket === warm[0].socket (10, 1st warm read) -> MUST qualify as warmed (kills M12.12)!
  const seenNumbers = [];
  const qualified = await qualifyWarmedSolanaTransport(async num => {
    seenNumbers.push(num);
    if (num === 1) return makeTrial(10 + WARM_READS);
    if (num === 2) return makeTrial(99);
    return makeTrial(10);
  });
  assert.deepEqual(seenNumbers, [1, 2, 3], `${tag}: runs sequential trials 1..3 until warmed`);
  assert.equal(qualified.qualifiedTrial, 3, `${tag}: qualifiedTrial === 3`);
  assert.deepEqual(
    qualified.trials,
    [
      {
        number: 1,
        applicationCalls: 1,
        fetchCalls: 1,
        fetchFailures: 0,
        statuses: [503],
        refusal: 'RPC_UNAVAILABLE',
        warmedConnection: false,
        warmSockets: [10, 11, 12, 13, 14, 15, 16, 17],
        sendSocket: 18,
        physicalSendPosts: 1,
        completedStatuses: [503],
        unexpectedRequests: 0,
        fixtureErrors: 0,
      },
      {
        number: 2,
        applicationCalls: 1,
        fetchCalls: 1,
        fetchFailures: 0,
        statuses: [503],
        refusal: 'RPC_UNAVAILABLE',
        warmedConnection: false,
        warmSockets: [10, 11, 12, 13, 14, 15, 16, 17],
        sendSocket: 99,
        physicalSendPosts: 1,
        completedStatuses: [503],
        unexpectedRequests: 0,
        fixtureErrors: 0,
      },
      {
        number: 3,
        applicationCalls: 1,
        fetchCalls: 1,
        fetchFailures: 0,
        statuses: [503],
        refusal: 'RPC_UNAVAILABLE',
        warmedConnection: true,
        warmSockets: [10, 11, 12, 13, 14, 15, 16, 17],
        sendSocket: 10,
        physicalSendPosts: 1,
        completedStatuses: [503],
        unexpectedRequests: 0,
        fixtureErrors: 0,
      },
    ],
    `${tag}: retains exact per-trial socket window and telemetry records (kills M12.11..M12.14)`,
  );
  assert.deepEqual(
    qualified.totals,
    {
      applicationCalls: 3,
      fetchCalls: 3,
      fetchFailures: 0,
      statuses: [503, 503, 503],
      physicalSendPosts: 3,
      unexpectedRequests: 0,
      fixtureErrors: 0,
    },
    `${tag}: aggregates exact totals across all trials`,
  );

  // 8 consecutive cold trials -> throws with .trials.length === 8!
  await assert.rejects(
    () => qualifyWarmedSolanaTransport(async () => makeTrial(99)),
    err => err.message.includes('No actual warmed connection in 8') && Array.isArray(err.trials) && err.trials.length === 8,
    `${tag}: 8 cold trials exhausts MAX_TRANSPORT_TRIALS and attaches all 8 trial records`,
  );

  // Invariant violations (including bad sockets inside warm[], kills M12.09) MUST fail IMMEDIATELY on trial 1 without retrying!
  const warmWithZero = Array.from({ length: WARM_READS + 1 }, (_, i) => ({ socket: i === 2 ? 0 : 10 + i }));
  const warmWithFloat = Array.from({ length: WARM_READS + 1 }, (_, i) => ({ socket: i === 0 ? 1.5 : 10 + i }));
  for (const [label, override] of [
    ['two-app-calls', { observed: { applicationCalls: 2, fetchCalls: 1, fetchFailures: 0, statuses: [503], refusal: 'RPC_UNAVAILABLE' } }],
    ['wrong-refusal', { observed: { applicationCalls: 1, fetchCalls: 1, fetchFailures: 0, statuses: [503], refusal: 'TIMEOUT' } }],
    ['wrong-warm-count', { warm: Array.from({ length: WARM_READS }, (_, i) => ({ socket: 10 + i })) }],
    ['warm-zero-socket-id', { warm: warmWithZero }],
    ['warm-float-socket-id', { warm: warmWithFloat }],
    ['two-physical-sends', { sends: [{ socket: 10 }, { socket: 10 }] }],
    ['wrong-completed', { completed: [200] }],
    ['fixture-error', { errors: ['err'] }],
    ['page-error', { pageErrors: ['perr'] }],
    ['unexpected-request', { unexpected: ['req'] }],
    ['zero-socket-id', { sends: [{ socket: 0 }] }],
    ['float-socket-id', { sends: [{ socket: 1.5 }] }],
  ]) {
    let attempts = 0;
    await assert.rejects(
      () => qualifyWarmedSolanaTransport(async () => { attempts++; return makeTrial(10, override); }),
      assert.AssertionError,
      `${tag} transportBad=${label}: fails invariant immediately`,
    );
    assert.equal(attempts, 1, `${tag} transportBad=${label}: never retries invariant violation`);
  }

  // Runtime error thrown by runTrial propagates immediately without retry!
  let errAttempts = 0;
  await assert.rejects(
    () => qualifyWarmedSolanaTransport(async () => { errAttempts++; throw new Error('BOOM'); }),
    /^Error: BOOM$/,
    `${tag}: runtime error propagates immediately`,
  );
  assert.equal(errAttempts, 1, `${tag}: runtime error is never retried`);
});
