/**
 * Adversarial hardening tests for the 6 Sepolia kit scripts:
 *   - scripts/sepolia/verify-release.mjs
 *   - scripts/sepolia/owner-release.mjs
 *   - scripts/sepolia/deploy.mjs
 *   - scripts/sepolia/record-deployment.mjs
 *   - scripts/sepolia/send.mjs
 *   - scripts/sepolia/trade.mjs
 * Synthetic keys and local loopback mocks only; never contacts Sepolia or moves funds.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { copySigningInputs, fixtureRegistry } from '../lib/testnet-fixture.mjs';
import { keccakHex, SEPOLIA } from '../sepolia/lib.mjs';
import {
  acceptSepoliaRelease,
  loadVerifiedRegistry,
  TRUSTED_KEY_PATH,
  verifySepoliaRelease,
} from '../sepolia/verify-release.mjs';
import {
  canonical,
  keygen,
  keyIdOf,
  parseSignedDeployments,
  previousPublicKey,
  publicJwk,
  REGISTRY_ASSET,
  RELEASE_ENVELOPE_FILE,
  RELEASE_MANIFEST_FILE,
  SIGNED_DEPLOYMENTS_FILE,
  signLedger,
  signManifest,
  signRelease,
  writeSignedRelease,
} from '../sepolia/owner-release.mjs';
import { broadcastPreparedDeployment, deploy, DeployError } from '../sepolia/deploy.mjs';
import {
  clearRecordedAttempt,
  inspectDeployment,
  mergeRegistryDraft,
  PENDING_FILE,
  recordDeployment,
  RecordError,
} from '../sepolia/record-deployment.mjs';
import {
  clearForgeCache,
  recordedTransactions,
  sellerKeyEnv,
  sendAsSeller,
  SendError,
} from '../sepolia/send.mjs';
import { acquireStateLock, runTrades } from '../sepolia/trade.mjs';
import { TESTNET_ACCEPTED_FILE } from '../../apps/web/scripts/testnet-trust.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const NOW = Math.floor(Date.now() / 1000);
const X = `0x${'a1'.repeat(20)}`;
const Y = `0x${'b2'.repeat(20)}`;

const entry = (id, address, { runtime = 'c'.repeat(64), artifact = 'd'.repeat(64) } = {}) => ({
  id,
  address,
  protocolVersion: 1,
  artifactSha256: artifact,
  runtime: { kind: 'evm-code', keccak256: runtime, upgradeable: false },
  supportedAssetIds: ['native'],
});
const registryWith = (...deployments) => {
  const registry = fixtureRegistry();
  registry.networks[0].deployments = deployments;
  return registry;
};

async function tempRoot(t) {
  const root = await mkdtemp(resolve(tmpdir(), 'p2p-sepolia-hardening-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await copySigningInputs(root);
  await mkdir(resolve(root, 'registry/testnet'), { recursive: true });
  await mkdir(resolve(root, 'docs/deployments/sepolia'), { recursive: true });
  return root;
}

async function stage(root, registry, extraRecord = {}) {
  await writeFile(resolve(root, REGISTRY_ASSET), JSON.stringify(registry, null, 2) + '\n');
  for (const deployment of registry.networks[0].deployments) {
    await writeFile(
      resolve(root, 'docs/deployments/sepolia', `BasicEscrow-${deployment.address}.json`),
      JSON.stringify({
        contractAddress: deployment.address,
        codeDigest: { runtime: deployment.runtime.keccak256 },
        artifactSha256: deployment.artifactSha256,
        chainId: '11155111',
        genesisIdentity: SEPOLIA.genesisHash,
        sourceTreeClean: true,
        finalizedAtRecording: true,
        ...extraRecord,
      }),
    );
  }
}

function runCli(script, args, { cwd, env = {} } = {}) {
  return spawnSync(
    process.execPath,
    ['--import', resolve(ROOT, 'scripts/test-support/register-tsx.mjs'), resolve(ROOT, 'scripts/sepolia', script), ...args],
    { cwd, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', TZ: 'UTC', ...env }, timeout: 30_000 },
  );
}

// ---------------------------------------------------------------------------
// 1. verify-release.mjs
// ---------------------------------------------------------------------------

test('verify-release: CODES lookup ignores Object.prototype pollution and forwards nowSeconds=0', async t => {
  const root = await tempRoot(t);
  const owner = keygen();
  await mkdir(resolve(root, TRUSTED_KEY_PATH, '..'), { recursive: true });
  await writeFile(resolve(root, TRUSTED_KEY_PATH), JSON.stringify({ keyId: owner.keyId, publicKey: owner.publicKey }));
  await stage(root, registryWith(entry('escrow-sepolia-v1', X)));
  const signed = await signRelease({ privateJwk: owner.privateJwk, sequence: 1, days: 30, now: NOW - 60, root, sourceCommit: 'e'.repeat(40) });
  await writeSignedRelease(root, signed);

  // Poison Object.prototype for an error code emitted by verifyTestnetTrust (KEY_UNPINNED)
  Object.prototype.KEY_UNPINNED = 'HIJACKED_CODE';
  try {
    const unpinned = await loadVerifiedRegistry({ root });
    assert.deepEqual(unpinned, { ok: false, error: { code: 'KEY_UNPINNED' } });
  } finally {
    delete Object.prototype.KEY_UNPINNED;
  }

  // nowSeconds: 0 (falsy numeric value) must be forwarded instead of silently dropped.
  const atEpochZero = await loadVerifiedRegistry({ root, pinnedKeyId: owner.keyId, nowSeconds: () => 0 });
  assert.equal(atEpochZero.ok, false);
  const atNumericZero = await loadVerifiedRegistry({ root, pinnedKeyId: owner.keyId, nowSeconds: 0 });
  assert.equal(atNumericZero.ok, false);
});

test('verify-release: acceptSepoliaRelease validates shape strictly and refuses symlinks', async t => {
  const root = await tempRoot(t);
  const victim = resolve(root, 'outside-victim.txt');
  await writeFile(victim, 'DO_NOT_OVERWRITE');

  for (const bad of [
    null,
    undefined,
    { ok: 1, value: { sequence: 1, manifestSha256: 'a'.repeat(64) } },
    { ok: true, value: null },
    { ok: true, value: { sequence: 0, manifestSha256: 'a'.repeat(64) } },
    { ok: true, value: { sequence: -1, manifestSha256: 'a'.repeat(64) } },
    { ok: true, value: { sequence: 1.5, manifestSha256: 'a'.repeat(64) } },
    { ok: true, value: { sequence: '1', manifestSha256: 'a'.repeat(64) } },
    { ok: true, value: { sequence: 1, manifestSha256: 'A'.repeat(64) } },
    { ok: true, value: { sequence: 1, manifestSha256: 'short' } },
  ]) {
    await assert.rejects(acceptSepoliaRelease(bad, { root }), { message: 'NOT_VERIFIED' });
  }

  const target = resolve(root, TESTNET_ACCEPTED_FILE);
  await symlink(victim, target);
  await assert.rejects(
    acceptSepoliaRelease({ ok: true, value: { sequence: 2, manifestSha256: 'b'.repeat(64) } }, { root }),
    { message: 'ACCEPTED_PATH_INVALID' },
  );
  assert.equal(await readFile(victim, 'utf8'), 'DO_NOT_OVERWRITE');
});

test('verify-release: verifySepoliaRelease and loadVerifiedRegistry refuse non-object options and empty root cleanly', async () => {
  for (const bad of [null, [], 'root', 123, { root: '' }, { root: 42 }]) {
    assert.deepEqual(await loadVerifiedRegistry(bad), { ok: false, error: { code: 'INVALID_OPTIONS' } });
    assert.deepEqual(await verifySepoliaRelease(bad), { ok: false, error: { code: 'INVALID_OPTIONS' } });
  }
});

// ---------------------------------------------------------------------------
// 2. owner-release.mjs
// ---------------------------------------------------------------------------

test('owner-release: canonical rejects non-JSON/non-finite/undefined/cyclic values and survives Array prototype tampering', () => {
  const cyclic = {};
  cyclic.self = cyclic;
  const cyclicArr = [];
  cyclicArr.push(cyclicArr);

  for (const bad of [undefined, NaN, Infinity, -Infinity, 1n, () => {}, Symbol('x'), { a: undefined }, [undefined], cyclic, cyclicArr]) {
    assert.throws(() => canonical(bad), { message: 'CANONICAL_INVALID' });
  }

  const origSort = Array.prototype.sort;
  const origMap = Array.prototype.map;
  const origJoin = Array.prototype.join;
  Array.prototype.sort = () => { throw new Error('POISONED_SORT'); };
  Array.prototype.map = () => { throw new Error('POISONED_MAP'); };
  Array.prototype.join = () => { throw new Error('POISONED_JOIN'); };
  try {
    assert.equal(canonical({ b: 2, a: [1, true, null, 'z'] }), '{"a":[1,true,null,"z"],"b":2}');
  } finally {
    Array.prototype.sort = origSort;
    Array.prototype.map = origMap;
    Array.prototype.join = origJoin;
  }
});

test('owner-release: JWK helpers and signManifest/signLedger validate P-256 keys and reject mismatched x/y vs d', () => {
  const pairA = keygen();
  const pairB = keygen();

  for (const bad of [null, undefined, {}, { kty: 'RSA', crv: 'P-256', x: pairA.publicKey.x, y: pairA.publicKey.y }, { kty: 'EC', crv: 'P-384', x: pairA.publicKey.x, y: pairA.publicKey.y }, { kty: 'EC', crv: 'P-256', x: 'short', y: pairA.publicKey.y }]) {
    assert.throws(() => publicJwk(bad), { message: 'KEY_INVALID' });
    assert.throws(() => keyIdOf(bad), { message: 'KEY_INVALID' });
  }

  // Off-curve/malformed P-256 coordinates must fail previousPublicKey even with matching keyId.
  const bogusPub = { kty: 'EC', crv: 'P-256', x: 'A'.repeat(43), y: 'A'.repeat(43) };
  assert.throws(() => previousPublicKey({ keyId: keyIdOf(bogusPub), publicKey: bogusPub }), { message: 'PREVIOUS_KEY_INVALID' });

  // Private JWK whose public coordinates x/y belong to another key than d must be refused.
  const mismatchedPrivate = { ...pairA.privateJwk, x: pairB.publicKey.x, y: pairB.publicKey.y };
  assert.throws(() => signManifest(mismatchedPrivate, { format: 'p2p-offramp-release', version: 1 }), { message: 'KEY_INVALID' });
  assert.throws(() => signLedger(mismatchedPrivate, { format: 'p2p-offramp/testnet-signed-deployments/v1' }), { message: 'KEY_INVALID' });
});

test('owner-release: parseSignedDeployments blocks comma-key spoofing, duplicate addresses, and non-canonical base64url signatures', () => {
  const owner = keygen();
  const validLedger = signLedger(owner.privateJwk, {
    format: 'p2p-offramp/testnet-signed-deployments/v1',
    channel: 'sepolia-testnet',
    lastSequence: 1,
    lastManifestSha256: 'a'.repeat(64),
    abiSha256: 'b'.repeat(64),
    deployments: [
      { networkId: 'sepolia', id: 'escrow-sepolia-v1', address: X, runtimeKeccak: 'c'.repeat(64), artifactSha256: 'd'.repeat(64), firstSequence: 1 },
    ],
  });
  assert.equal(parseSignedDeployments(JSON.stringify(validLedger)).lastSequence, 1);

  // Duplicate address under two distinct deployment ids in the ledger
  const dupAddr = {
    ...validLedger,
    deployments: [
      validLedger.deployments[0],
      { ...validLedger.deployments[0], id: 'escrow-sepolia-v2' },
    ],
  };
  assert.throws(() => parseSignedDeployments(JSON.stringify(dupAddr)), { message: 'SIGNED_DEPLOYMENTS_INVALID' });

  // Non-canonical trailing bits in 86-char base64url signature ('B' has non-zero lower 4 bits vs 'A')
  const nonCanonicalSig = validLedger.signature.slice(0, 85) + 'B';
  assert.throws(() => parseSignedDeployments(JSON.stringify({ ...validLedger, signature: nonCanonicalSig })), { message: 'SIGNED_DEPLOYMENTS_INVALID' });

  // Comma-key spoofing (combining two expected key names into one key)
  const commaSpoof = {
    'abiSha256,channel': 'x',
    deployments: [],
    format: 'p2p-offramp/testnet-signed-deployments/v1',
    keyId: 'a'.repeat(64),
    lastManifestSha256: 'a'.repeat(64),
    lastSequence: 1,
    signature: validLedger.signature,
  };
  assert.throws(() => parseSignedDeployments(JSON.stringify(commaSpoof)), { message: 'SIGNED_DEPLOYMENTS_INVALID' });
});

test('owner-release: signRelease validates now/sourceCommit/record/previousPublicKeys and writeSignedRelease refuses symlinks', async t => {
  const root = await tempRoot(t);
  const owner = keygen();
  await stage(root, registryWith(entry('escrow-sepolia-v1', X)));

  for (const badNow of [NaN, Infinity, -1, 0, 1.5, '1700000000']) {
    await assert.rejects(
      signRelease({ privateJwk: owner.privateJwk, sequence: 1, days: 30, now: badNow, root, sourceCommit: 'e'.repeat(40) }),
      { message: 'NOW_INVALID' },
    );
  }
  for (const badCommit of ['short', 'E'.repeat(40), 'g'.repeat(40), 12345]) {
    await assert.rejects(
      signRelease({ privateJwk: owner.privateJwk, sequence: 1, days: 30, now: NOW - 60, root, sourceCommit: badCommit }),
      { message: 'SOURCE_COMMIT_INVALID' },
    );
  }
  await assert.rejects(
    signRelease({ privateJwk: owner.privateJwk, sequence: 1, days: 30, now: NOW - 60, root, sourceCommit: 'e'.repeat(40), previousPublicKeys: 'not-array' }),
    { message: 'PREVIOUS_KEY_INVALID' },
  );

  // Null deployment record JSON must throw DEPLOYMENT_RECORD_MISMATCH (not TypeError).
  const recPath = resolve(root, 'docs/deployments/sepolia', `BasicEscrow-${X}.json`);
  const origRec = await readFile(recPath, 'utf8');
  await writeFile(recPath, 'null\n');
  await assert.rejects(
    signRelease({ privateJwk: owner.privateJwk, sequence: 1, days: 30, now: NOW - 60, root, sourceCommit: 'e'.repeat(40) }),
    { message: 'DEPLOYMENT_RECORD_MISMATCH' },
  );
  // Explicit non-zero releaseEnabled must also be refused.
  await writeFile(recPath, JSON.stringify({ ...JSON.parse(origRec), releaseEnabled: 1 }));
  await assert.rejects(
    signRelease({ privateJwk: owner.privateJwk, sequence: 1, days: 30, now: NOW - 60, root, sourceCommit: 'e'.repeat(40) }),
    { message: 'DEPLOYMENT_RECORD_MISMATCH' },
  );
  await writeFile(recPath, origRec);

  const signed = await signRelease({ privateJwk: owner.privateJwk, sequence: 1, days: 30, now: NOW - 60, root, sourceCommit: 'e'.repeat(40) });
  const victim = resolve(root, 'victim.txt');
  await writeFile(victim, 'UNTOUCHED');
  await symlink(victim, resolve(root, RELEASE_MANIFEST_FILE));
  await assert.rejects(writeSignedRelease(root, signed), { message: 'RELEASE_PATH_INVALID' });
  assert.equal(await readFile(victim, 'utf8'), 'UNTOUCHED');
});

test('owner-release CLI: refuses non-decimal sequence/days and never leaks private key snippets on corrupt JSON', async t => {
  const dir = await mkdtemp(resolve(tmpdir(), 'p2p-owner-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const secretMarker = 'SYNTHETIC_PRIVATE_JWK_SECRET_D_VALUE_99887766';
  const badKeyFile = resolve(dir, 'corrupt.jwk');
  await writeFile(badKeyFile, `{"d":"${secretMarker}" CORRUPT`);

  const badKeyRes = runCli('owner-release.mjs', ['sign', '--key', badKeyFile, '--sequence', '1'], { cwd: dir });
  assert.equal(badKeyRes.status, 1);
  assert.doesNotMatch(badKeyRes.stderr + badKeyRes.stdout, new RegExp(secretMarker));
  assert.match(badKeyRes.stderr, /PRIVATE_KEY_INVALID/);

  for (const args of [
    ['sign', '--key', badKeyFile, '--sequence', '0x1'],
    ['sign', '--key', badKeyFile, '--sequence', '1e1'],
    ['sign', '--key', badKeyFile, '--sequence', '0'],
    ['sign', '--key', badKeyFile, '--sequence', '1', '--days', '0x1e'],
    ['sign', '--key', badKeyFile, '--sequence', '1', '--days', '1.5'],
    ['keygen', '--out', dir, '--sequence', '1'],
    ['sign', '--key', badKeyFile, '--sequence', '1', '--out', dir],
  ]) {
    const res = runCli('owner-release.mjs', args, { cwd: dir });
    assert.equal(res.status, 1, args.join(' '));
  }
});

// ---------------------------------------------------------------------------
// 3. deploy.mjs
// ---------------------------------------------------------------------------

test('deploy: DeployError sanitizes details; corrupt/falsy/symlink pending marker fails closed as UNRECORDED_DEPLOYMENT_PENDING; invalid key fails closed', async t => {
  const err = new DeployError('TEST_CODE', JSON.parse('{"tx":"0x1","__proto__":{"polluted":true},"code":"SPOOFED"}'));
  assert.equal(err.code, 'TEST_CODE');
  assert.equal(err.tx, '0x1');
  assert.equal(({}).polluted, undefined);

  const dir = await mkdtemp(resolve(tmpdir(), 'p2p-deploy-hardening-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outDir = resolve(dir, 'records');
  await mkdir(outDir, { recursive: true });
  const registryPath = resolve(dir, 'registry.json');
  const base = {
    env: { SEPOLIA_RPC_URL: 'http://127.0.0.1:9/', SEPOLIA_DEPLOYER_PRIVATE_KEY: '0x' + '11'.repeat(32) },
    publicEndpoint: 'https://ethereum-sepolia-rpc.publicnode.com/',
    deploymentId: 'escrow-sepolia-v1',
    outDir,
    registryPath,
    root: dir,
  };

  // Corrupt JSON, null, false, empty string, 0, or symlink at pending-deploy.json MUST ALL fail closed as UNRECORDED_DEPLOYMENT_PENDING.
  for (const content of ['{broken', 'null\n', 'false\n', '0\n', '""\n']) {
    await writeFile(resolve(outDir, PENDING_FILE), content);
    await assert.rejects(deploy(base), error => error?.code === 'UNRECORDED_DEPLOYMENT_PENDING', content);
  }
  await rm(resolve(outDir, PENDING_FILE));
  const externalFile = resolve(dir, 'empty.json');
  await writeFile(externalFile, 'null');
  await symlink(externalFile, resolve(outDir, PENDING_FILE));
  await assert.rejects(deploy(base), error => error?.code === 'UNRECORDED_DEPLOYMENT_PENDING', 'symlink pending marker');
  await rm(resolve(outDir, PENDING_FILE));

  // Invalid expectGenesis and negative minBalanceWei fail before RPC.
  await assert.rejects(deploy({ ...base, expectGenesis: 'bad' }), error => error?.code === 'WRONG_GENESIS');
  await assert.rejects(deploy({ ...base, minBalanceWei: -1n }), error => error?.code === 'MIN_BALANCE_INVALID');

  // Out-of-range secp256k1 private key (0x00..00 or 0xff..ff) fails cleanly with DEPLOYER_KEY_INVALID.
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  globalThis.fetch = async (_url, init) => {
    const req = JSON.parse(init.body);
    const result = req.method === 'eth_chainId' ? '0xaa36a7'
      : req.method === 'eth_getBlockByNumber' ? { number: '0x0', hash: SEPOLIA.genesisHash }
      : null;
    return Response.json({ jsonrpc: '2.0', id: req.id, result });
  };
  for (const badKey of ['0x' + '00'.repeat(32), '0x' + 'ff'.repeat(32)]) {
    await assert.rejects(
      deploy({ ...base, env: { ...base.env, SEPOLIA_DEPLOYER_PRIVATE_KEY: badKey } }),
      error => error?.code === 'DEPLOYER_KEY_INVALID',
      badKey,
    );
  }

  // broadcastPreparedDeployment rejects malformed `from`, invalid `deploymentId`, and malformed nonce RPC response.
  const fakeRpc = async () => 'not-hex';
  await assert.rejects(
    broadcastPreparedDeployment({ env: {}, rpc: fakeRpc, from: 'NOT_AN_ADDRESS', outDir, runForge: async () => {} }),
    error => error?.code === 'DEPLOYER_INVALID',
  );
  await assert.rejects(
    broadcastPreparedDeployment({ env: {}, rpc: fakeRpc, from: X, outDir, deploymentId: '../bad', runForge: async () => {} }),
    error => error?.code === 'DEPLOYMENT_ID_INVALID',
  );
  await assert.rejects(
    broadcastPreparedDeployment({ env: {}, rpc: fakeRpc, from: X, outDir, deploymentId: 'escrow-sepolia-v1', runForge: async () => {} }),
    error => error?.code === 'RPC_MALFORMED',
  );
});

// ---------------------------------------------------------------------------
// 4. record-deployment.mjs
// ---------------------------------------------------------------------------

test('record-deployment: RecordError sanitizes details; inspectDeployment/clearRecordedAttempt/recordDeployment handle malformed RPC, corrupt/symlink pending markers, and mergeRegistryDraft bounds', async t => {
  const err = new RecordError('TEST_REC', JSON.parse('{"tx":"0x2","__proto__":{"polluted":true},"code":"BAD"}'));
  assert.equal(err.code, 'TEST_REC');
  assert.equal(({}).polluted, undefined);

  const dir = await mkdtemp(resolve(tmpdir(), 'p2p-record-hardening-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const txHash = '0x' + '34'.repeat(32);
  const blockHash = '0x' + '56'.repeat(32);
  const from = '0x' + '12'.repeat(20);
  const contractAddress = '0x' + keccakHex(Buffer.from('d694' + from.slice(2) + '07', 'hex')).slice(-40);
  const makeRpc = (overrides = {}) => async (method, params = []) => {
    if (overrides[method]) return overrides[method](params);
    if (method === 'eth_chainId') return '0xaa36a7';
    if (method === 'eth_getBlockByNumber') {
      if (params[0] === '0x0') return { number: '0x0', hash: SEPOLIA.genesisHash };
      return { number: '0xa', hash: blockHash };
    }
    if (method === 'eth_getTransactionReceipt') return { transactionHash: txHash, status: '0x1', contractAddress, from, to: null, blockNumber: '0xa', blockHash };
    if (method === 'eth_getTransactionByHash') return { hash: txHash, from, to: null, nonce: '0x7', blockNumber: '0xa', blockHash, input: '0x6000' };
    if (method === 'eth_getCode') return '0x6000';
    if (method === 'eth_call') return '0x' + '20'.padStart(64, '0') + '0'.repeat(64);
    throw new Error(`unexpected ${method}`);
  };

  // Non-string transaction.from or non-hex eth_getCode must throw RecordError('DEPLOYMENT_PROOF_INVALID'), not TypeError/Error('INVALID_HEX').
  await assert.rejects(
    inspectDeployment(makeRpc({ eth_getTransactionByHash: () => ({ hash: txHash, from: 123, to: null, nonce: '0x7', blockNumber: '0xa', blockHash, input: '0x6000' }) }), txHash, SEPOLIA.genesisHash),
    error => error instanceof RecordError && error.code === 'DEPLOYMENT_PROOF_INVALID',
  );
  await assert.rejects(
    inspectDeployment(makeRpc({ eth_getCode: () => '0x123' }), txHash, SEPOLIA.genesisHash),
    error => error instanceof RecordError && error.code === 'DEPLOYMENT_PROOF_INVALID',
  );
  await assert.rejects(
    inspectDeployment(makeRpc({ eth_getCode: () => null }), txHash, SEPOLIA.genesisHash),
    error => error instanceof RecordError && error.code === 'DEPLOYMENT_PROOF_INVALID',
  );

  // clearRecordedAttempt returns false (never throws SyntaxError) on corrupt JSON or symlinked pending-deploy.json.
  const pendingPath = resolve(dir, PENDING_FILE);
  const record = {
    initializationTx: txHash,
    chainId: '11155111',
    genesisIdentity: SEPOLIA.genesisHash,
    contractAddress,
    deployer: from,
    deployBlock: '10',
    deployBlockHash: blockHash,
    codeDigest: { runtime: keccakHex(Buffer.from('6000', 'hex')) },
    finalizedAtRecording: true,
  };
  await writeFile(pendingPath, '{corrupt json');
  assert.equal(await clearRecordedAttempt({ pendingPath, txHash, record, rpc: makeRpc() }), false);
  await rm(pendingPath);

  const realGuard = resolve(dir, 'real-guard.json');
  await writeFile(realGuard, JSON.stringify({ tx: txHash, address: contractAddress }));
  await symlink(realGuard, pendingPath);
  assert.equal(await clearRecordedAttempt({ pendingPath, txHash, record, rpc: makeRpc() }), false);
  assert.ok(await readFile(realGuard, 'utf8'));
  await rm(pendingPath);

  // Malformed nonce in pending marker returns false cleanly (not SyntaxError).
  await writeFile(pendingPath, JSON.stringify({ format: 'p2p-offramp/deployment-attempt/v1', state: 'broadcast-unknown', chainId: '11155111', from, nonce: '0x7', tx: null }));
  assert.equal(await clearRecordedAttempt({ pendingPath, txHash, record, rpc: makeRpc() }), false);

  // recordDeployment refuses corrupt pending-deploy.json before any RPC with PENDING_RECORD_INVALID.
  await writeFile(pendingPath, '{corrupt');
  await assert.rejects(
    recordDeployment({
      rpcUrl: 'http://127.0.0.1:9/',
      txHash,
      publicEndpoint: 'https://ethereum-sepolia-rpc.publicnode.com/',
      deploymentId: 'escrow-sepolia-v1',
      outDir: dir,
      registryPath: resolve(dir, 'reg.json'),
      root: dir,
    }),
    error => error instanceof RecordError && error.code === 'PENDING_RECORD_INVALID',
  );

  // mergeRegistryDraft validates inputs cleanly.
  assert.throws(() => mergeRegistryDraft({}, {}, entry('escrow-sepolia-v1', X)), error => error instanceof RecordError && error.code === 'REGISTRY_INVALID');
  assert.throws(() => mergeRegistryDraft(null, { id: 'sepolia', chainIdentity: '11155111', genesisHash: SEPOLIA.genesisHash }, entry('escrow-sepolia-v1', X), 'not-array'), error => error instanceof RecordError && error.code === 'REGISTRY_INVALID');
});

// ---------------------------------------------------------------------------
// 5. send.mjs
// ---------------------------------------------------------------------------

test('send: SendError sanitizes details; sellerKeyEnv handles null; clearForgeCache/recordedTransactions block traversal & corrupt JSON; sendAsSeller validates inputs & receipts', async t => {
  const err = new SendError('TEST_SEND', JSON.parse('{"hash":"0x1","__proto__":{"polluted":true},"code":"BAD"}'));
  assert.equal(err.code, 'TEST_SEND');
  assert.equal(({}).polluted, undefined);

  assert.throws(() => sellerKeyEnv(null), error => error instanceof SendError && error.code === 'SELLER_KEY_MISSING');
  assert.throws(() => sellerKeyEnv(undefined), error => error instanceof SendError && error.code === 'SELLER_KEY_MISSING');

  const dir = await mkdtemp(resolve(tmpdir(), 'p2p-send-hardening-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Path traversal & invalid script names refused before touching filesystem.
  for (const badScript of ['', '../escape.s.sol', 'sub/SendCall.s.sol', 'sub\\SendCall.s.sol', 'SendCall.sol', '..']) {
    await assert.rejects(clearForgeCache(badScript), error => error instanceof SendError && error.code === 'SCRIPT_NAME_INVALID', badScript);
    await assert.rejects(recordedTransactions(dir, badScript), error => error instanceof SendError && error.code === 'SCRIPT_NAME_INVALID', badScript);
  }

  // recordedTransactions returns [] on ENOENT, but throws BROADCAST_UNREADABLE on corrupt JSON or symlink.
  assert.deepEqual(await recordedTransactions(dir, 'SendCall.s.sol'), []);
  const txDir = resolve(dir, 'SendCall.s.sol', SEPOLIA.chainId.toString());
  await mkdir(txDir, { recursive: true });
  const runLatest = resolve(txDir, 'run-latest.json');
  await writeFile(runLatest, '{truncated json');
  await assert.rejects(recordedTransactions(dir, 'SendCall.s.sol'), error => error instanceof SendError && error.code === 'BROADCAST_UNREADABLE');
  await rm(runLatest);

  const otherJson = resolve(dir, 'other.json');
  await writeFile(otherJson, JSON.stringify({ transactions: [] }));
  await symlink(otherJson, runLatest);
  await assert.rejects(recordedTransactions(dir, 'SendCall.s.sol'), error => error instanceof SendError && error.code === 'BROADCAST_UNREADABLE');

  // sendAsSeller validates seller, call, pollMs, maxPolls BEFORE calling RPC or Forge.
  let rpcCalls = 0;
  const countingRpc = async () => { rpcCalls++; return '0x5208'; };
  const validCall = { to: X, data: '0x1234', value: '0' };
  const env = { SEPOLIA_SELLER_PRIVATE_KEY: '0x' + '11'.repeat(32) };

  await assert.rejects(sendAsSeller({ env, rpc: countingRpc, call: validCall, seller: X.toUpperCase() }), error => error instanceof SendError && error.code === 'CALL_INVALID');
  await assert.rejects(sendAsSeller({ env, rpc: countingRpc, call: { ...validCall, to: 'bad' }, seller: Y }), error => error instanceof SendError && error.code === 'CALL_INVALID');
  await assert.rejects(sendAsSeller({ env, rpc: countingRpc, call: { ...validCall, data: '0x123' }, seller: Y }), error => error instanceof SendError && error.code === 'CALL_INVALID');
  await assert.rejects(sendAsSeller({ env, rpc: countingRpc, call: { ...validCall, value: -1n }, seller: Y }), error => error instanceof SendError && error.code === 'CALL_INVALID');
  await assert.rejects(sendAsSeller({ env, rpc: countingRpc, call: validCall, seller: Y, pollMs: -1 }), error => error instanceof SendError && error.code === 'SEND_OPTION_INVALID');
  await assert.rejects(sendAsSeller({ env, rpc: countingRpc, call: validCall, seller: Y, maxPolls: 0 }), error => error instanceof SendError && error.code === 'SEND_OPTION_INVALID');
  assert.equal(rpcCalls, 0, 'invalid inputs must fail before any RPC call');

  // Malformed eth_estimateGas response fails cleanly with SendError('GAS_ESTIMATE_INVALID').
  await assert.rejects(
    sendAsSeller({ env, rpc: async () => '0x0', call: validCall, seller: Y }),
    error => error instanceof SendError && error.code === 'GAS_ESTIMATE_INVALID',
  );
  await assert.rejects(
    sendAsSeller({ env, rpc: async () => 'not-hex', call: validCall, seller: Y }),
    error => error instanceof SendError && error.code === 'GAS_ESTIMATE_INVALID',
  );
});

// ---------------------------------------------------------------------------
// 6. trade.mjs
// ---------------------------------------------------------------------------

async function makeTradeFixture(t) {
  const base = await mkdtemp(resolve(tmpdir(), 'p2p-trade-hardening-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = resolve(base, 'root');
  const directory = resolve(root, 'docs/deployments/sepolia');
  const statePath = resolve(directory, 'trades/r.json');
  const escrow = `0x${'66'.repeat(20)}`;
  const runtime = keccakHex(new Uint8Array([0x60, 0x00]));
  const keys = [secp256k1.utils.randomSecretKey(), secp256k1.utils.randomSecretKey()];
  t.after(() => keys.forEach(k => k.fill(0)));
  const address = key => `0x${keccakHex(secp256k1.getPublicKey(key, false).subarray(1)).slice(24)}`;
  const seller = address(keys[0]);
  const buyer = address(keys[1]);
  const registry = {
    version: 1,
    releaseId: 'fixture-hardening',
    networks: [{
      id: 'sepolia',
      chain: 'evm',
      chainIdentity: SEPOLIA.chainId.toString(),
      genesisHash: SEPOLIA.genesisHash,
      environment: 'testnet',
      endpoints: [{ id: 'public', url: 'https://public.invalid/' }],
      finality: { kind: 'evm-finalized-tag' },
      assets: [{ id: 'native', kind: 'native', address: null, decimals: 18, transferPolicy: 'exact-transfer' }],
      deployments: [{
        id: 'escrow-sepolia-v1',
        address: escrow,
        protocolVersion: 1,
        artifactSha256: '0'.repeat(64),
        runtime: { kind: 'evm-code', keccak256: runtime, upgradeable: false },
        supportedAssetIds: ['native'],
      }],
    }],
  };
  await mkdir(resolve(root, 'registry/testnet'), { recursive: true });
  await mkdir(resolve(statePath, '..'), { recursive: true });
  await writeFile(resolve(root, 'registry/testnet/sepolia.registry.json'), JSON.stringify(registry));
  await writeFile(resolve(directory, `BasicEscrow-${escrow}.json`), JSON.stringify({ contractAddress: escrow, codeDigest: { runtime }, deployBlock: '0' }));
  const env = {
    SEPOLIA_RPC_URL: 'http://127.0.0.1:9/',
    SEPOLIA_SELLER_PRIVATE_KEY: Buffer.from(keys[0]).toString('hex'),
    SEPOLIA_BUYER_PRIVATE_KEY: Buffer.from(keys[1]).toString('hex'),
  };
  return { base, root, directory, statePath, escrow, runtime, seller, buyer, env, deploymentId: 'escrow-sepolia-v1' };
}

test('trade: runTrades validates amountWei, logChunk, wait options, expectGenesis, and invalid secp256k1 keys', async t => {
  const s = await makeTradeFixture(t);

  for (const badAmount of [0n, -1n, 100, '100', null]) {
    await assert.rejects(
      runTrades({ ...s, run: 'r', amountWei: badAmount, requireSignedRegistry: false }),
      error => error?.code === 'AMOUNT_INVALID',
      String(badAmount),
    );
  }
  for (const badChunk of [0, -5, 1.5, NaN, Infinity, 'bad']) {
    await assert.rejects(
      runTrades({ ...s, run: 'r', logChunk: badChunk, requireSignedRegistry: false }),
      error => error?.code === 'LOG_CHUNK_INVALID',
      String(badChunk),
    );
  }
  for (const badWait of [{ maxWaitSeconds: -1 }, { maxWaitSeconds: NaN }, { pollSeconds: -1 }, { pollSeconds: Infinity }]) {
    await assert.rejects(
      runTrades({ ...s, run: 'r', ...badWait, requireSignedRegistry: false }),
      error => error?.code === 'WAIT_OPTION_INVALID',
      JSON.stringify(badWait),
    );
  }
  await assert.rejects(
    runTrades({ ...s, run: 'r', expectGenesis: 'bad', requireSignedRegistry: false }),
    error => error?.code === 'WRONG_GENESIS',
  );

  // Out-of-range secp256k1 keys fail cleanly with SELLER_KEY_INVALID / BUYER_KEY_INVALID.
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const req = JSON.parse(init.body);
    const result = req.method === 'eth_chainId' ? '0xaa36a7'
      : req.method === 'eth_getBlockByNumber' ? { number: '0x0', hash: SEPOLIA.genesisHash }
      : req.method === 'eth_getCode' ? '0x6000'
      : null;
    return Response.json({ jsonrpc: '2.0', id: req.id, result });
  });
  await assert.rejects(
    runTrades({ ...s, run: 'r', env: { ...s.env, SEPOLIA_SELLER_PRIVATE_KEY: '0x' + '00'.repeat(32) }, requireSignedRegistry: false }),
    error => error?.code === 'SELLER_KEY_INVALID',
  );
  await assert.rejects(
    runTrades({ ...s, run: 'r', env: { ...s.env, SEPOLIA_BUYER_PRIVATE_KEY: '0x' + 'ff'.repeat(32) }, requireSignedRegistry: false }),
    error => error?.code === 'BUYER_KEY_INVALID',
  );
});

test('trade: existing corrupt, falsy (null/false/0/""), or symlinked state files fail closed as STATE_MISMATCH and are never overwritten', async t => {
  const s = await makeTradeFixture(t);
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const req = JSON.parse(init.body);
    const result = req.method === 'eth_chainId' ? '0xaa36a7'
      : req.method === 'eth_getBlockByNumber' ? { number: '0x0', hash: SEPOLIA.genesisHash }
      : req.method === 'eth_getCode' ? '0x6000'
      : null;
    return Response.json({ jsonrpc: '2.0', id: req.id, result });
  });

  for (const content of ['null\n', 'false\n', '0\n', '""\n', '{corrupt']) {
    await writeFile(s.statePath, content);
    await assert.rejects(
      runTrades({ ...s, run: 'r', requireSignedRegistry: false }),
      error => error?.code === 'STATE_MISMATCH',
      content,
    );
    assert.equal(await readFile(s.statePath, 'utf8'), content, `must not overwrite ${content}`);
  }

  // Symlinked state file must be refused without overwriting target.
  await rm(s.statePath);
  const victim = resolve(s.base, 'victim.json');
  await writeFile(victim, 'DO_NOT_TOUCH');
  await symlink(victim, s.statePath);
  await assert.rejects(
    runTrades({ ...s, run: 'r', requireSignedRegistry: false }),
    error => error?.code === 'STATE_MISMATCH',
  );
  assert.equal(await readFile(victim, 'utf8'), 'DO_NOT_TOUCH');
  await rm(s.statePath);

  // Invalid trade status, non-array checks, malformed fromBlock, and malformed deployment record fail closed.
  const baseState = {
    escrow: s.escrow,
    seller: s.seller,
    buyer: s.buyer,
    genesisHash: SEPOLIA.genesisHash,
    amountWei: '100000000000000',
  };
  for (const trades of [
    [{ label: 'release', status: 'bogus', checks: [] }, { label: 'refund', status: 'planned', checks: [] }],
    [{ label: 'release', status: 'planned', checks: 'not-array' }, { label: 'refund', status: 'planned', checks: [] }],
    [{ label: 'release', status: 'planned', checks: [123] }, { label: 'refund', status: 'planned', checks: [] }],
    [{ label: 'release', status: 'planned', checks: [], fromBlock: '-5' }, { label: 'refund', status: 'planned', checks: [] }],
  ]) {
    await writeFile(s.statePath, JSON.stringify({ ...baseState, trades }));
    await assert.rejects(
      runTrades({ ...s, run: 'r', requireSignedRegistry: false }),
      error => error?.code === 'STATE_MISMATCH',
      JSON.stringify(trades),
    );
  }

  // Null deployment record or non-decimal deployBlock fails with DEPLOYMENT_RECORD_MISMATCH.
  await rm(s.statePath);
  const recPath = resolve(s.directory, `BasicEscrow-${s.escrow}.json`);
  await writeFile(recPath, 'null\n');
  await assert.rejects(
    runTrades({ ...s, run: 'r', requireSignedRegistry: false }),
    error => error?.code === 'DEPLOYMENT_RECORD_MISMATCH',
  );
  await writeFile(recPath, JSON.stringify({ contractAddress: s.escrow, codeDigest: { runtime: s.runtime }, deployBlock: '0x10' }));
  await assert.rejects(
    runTrades({ ...s, run: 'r', requireSignedRegistry: false }),
    error => error?.code === 'DEPLOYMENT_RECORD_MISMATCH',
  );
});

test('trade: acquireStateLock release ignores symlink replacement and CLI refuses non-decimal --amount-wei', async t => {
  const dir = await mkdtemp(resolve(tmpdir(), 'p2p-trade-lock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = resolve(dir, 'run.json');
  const lock = await acquireStateLock(statePath);
  const target = resolve(dir, 'target.txt');
  await writeFile(target, 'KEEP');
  const lockContent = await readFile(lock.lockPath, 'utf8');
  await writeFile(target, lockContent);
  await rm(lock.lockPath);
  await symlink(target, lock.lockPath);
  // Release must NOT follow the symlink or remove it blindly if replaced by a symlink.
  await lock.release();
  assert.equal(await readFile(target, 'utf8'), lockContent);

  for (const badAmt of ['0', '-10', '0x10', '1.5', 'abc']) {
    const res = runCli('trade.mjs', ['--run', 'r', `--amount-wei=${badAmt}`], { cwd: dir });
    assert.equal(res.status, 1, badAmt);
    assert.deepEqual(JSON.parse(res.stderr), { ok: false, code: 'AMOUNT_INVALID' }, badAmt);
  }
});

test('owner-release: writeSignedRelease pre-checks all paths so an envelope symlink prevents partial manifest writes', async t => {
  const root = await tempRoot(t);
  const owner = keygen();
  await stage(root, registryWith(entry('escrow-sepolia-v1', X)));
  const signed = await signRelease({ privateJwk: owner.privateJwk, sequence: 1, days: 30, now: NOW - 60, root, sourceCommit: 'e'.repeat(40) });
  const victim = resolve(root, 'env-victim.txt');
  await writeFile(victim, 'UNTOUCHED');
  await symlink(victim, resolve(root, RELEASE_ENVELOPE_FILE));

  await assert.rejects(writeSignedRelease(root, signed), { message: 'RELEASE_PATH_INVALID' });
  assert.equal(await readFile(victim, 'utf8'), 'UNTOUCHED');
  await assert.rejects(readFile(resolve(root, RELEASE_MANIFEST_FILE)), { code: 'ENOENT' });
});

test('trade: private keys are zeroed even on early pre-loop failure (BUYER_EQUALS_SELLER)', async t => {
  const s = await makeTradeFixture(t);
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const req = JSON.parse(init.body);
    const result = req.method === 'eth_chainId' ? '0xaa36a7'
      : req.method === 'eth_getBlockByNumber' ? { number: '0x0', hash: SEPOLIA.genesisHash }
      : req.method === 'eth_getCode' ? '0x6000'
      : null;
    return Response.json({ jsonrpc: '2.0', id: req.id, result });
  });

  const sellerBytes = Buffer.from(s.env.SEPOLIA_SELLER_PRIVATE_KEY, 'hex');
  let wipedSellerBuffers = 0;
  const origFill = Uint8Array.prototype.fill;
  Uint8Array.prototype.fill = function (value, ...rest) {
    if (value === 0 && this.byteLength === 32 && Buffer.compare(Buffer.from(this), sellerBytes) === 0) {
      wipedSellerBuffers++;
    }
    return origFill.call(this, value, ...rest);
  };
  try {
    await assert.rejects(
      runTrades({
        ...s,
        run: 'r',
        env: { ...s.env, SEPOLIA_BUYER_PRIVATE_KEY: s.env.SEPOLIA_SELLER_PRIVATE_KEY },
        requireSignedRegistry: false,
      }),
      error => error?.code === 'BUYER_EQUALS_SELLER',
    );
  } finally {
    Uint8Array.prototype.fill = origFill;
  }
  assert.ok(wipedSellerBuffers >= 2, `expected both sellerKey and buyerKey copies to be zeroed on early failure, got ${wipedSellerBuffers}`);
});
