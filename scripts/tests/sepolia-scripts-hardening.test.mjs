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
import { lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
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
  ABI_ASSET,
  buildManifest,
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
import {
  broadcastPreparedDeployment,
  clearPendingOnRevert,
  deploy,
  DeployError,
  formatDeployCliError,
  writePendingAtomic,
} from '../sepolia/deploy.mjs';
import {
  assertOutputPathsWritable,
  assertPendingDeploymentMatch,
  clearRecordedAttempt,
  inspectDeployment,
  mergeRegistryDraft,
  PENDING_FILE,
  recordDeployment,
  RecordError,
  verifyCrosscheckMatch,
  writeAtomicNoSymlink,
} from '../sepolia/record-deployment.mjs';
import {
  clearForgeCache,
  recordedTransactions,
  sellerKeyEnv,
  sendAsSeller,
  SendError,
  verifyBroadcastTransaction,
  verifySendReceipt,
} from '../sepolia/send.mjs';
import { acquireStateLock, runTrades, tradeStatePath } from '../sepolia/trade.mjs';
import { TESTNET_ACCEPTED_FILE } from '../../apps/web/scripts/testnet-trust.mjs';
import { evmTermsHash } from '../../packages/wallet/src/evm-terms.ts';
import { buildGetTrade, buildRefund, buildRelease } from '../../packages/wallet/src/evm-escrow.ts';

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

test('verify-release: CODES lookup ignores Object.prototype pollution and forwards falsy nowSeconds=0', async t => {
  const root = await tempRoot(t);
  const owner = keygen();
  await mkdir(resolve(root, TRUSTED_KEY_PATH, '..'), { recursive: true });
  await writeFile(resolve(root, TRUSTED_KEY_PATH), JSON.stringify({ keyId: owner.keyId, publicKey: owner.publicKey }));
  await stage(root, registryWith(entry('escrow-sepolia-v1', X)));
  const signed = await signRelease({ privateJwk: owner.privateJwk, sequence: 1, days: 30, now: NOW - 60, root, sourceCommit: 'e'.repeat(40) });
  await writeSignedRelease(root, signed);

  Object.prototype.KEY_UNPINNED = 'HIJACKED_CODE';
  try {
    const unpinned = await loadVerifiedRegistry({ root });
    assert.deepEqual(unpinned, { ok: false, error: { code: 'KEY_UNPINNED' } });
  } finally {
    delete Object.prototype.KEY_UNPINNED;
  }

  // Valid baseline passes before verifying falsy nowSeconds forwarding.
  const baseline = await loadVerifiedRegistry({ root, pinnedKeyId: owner.keyId });
  assert.equal(baseline.ok, true);

  // nowSeconds: () => 0 and numeric 0 must be forwarded (never silently dropped to Date.now()).
  const atEpochZeroFn = await loadVerifiedRegistry({ root, pinnedKeyId: owner.keyId, nowSeconds: () => 0 });
  assert.deepEqual(atEpochZeroFn, { ok: false, error: { code: 'MANIFEST_UNSUPPORTED' } });
  const atNumericZero = await loadVerifiedRegistry({ root, pinnedKeyId: owner.keyId, nowSeconds: 0 });
  assert.deepEqual(atNumericZero, { ok: false, error: { code: 'MANIFEST_UNSUPPORTED' } });
  const expired = await loadVerifiedRegistry({ root, pinnedKeyId: owner.keyId, nowSeconds: () => NOW + 35 * 86_400 });
  assert.deepEqual(expired, { ok: false, error: { code: 'MANIFEST_EXPIRED' } });
});

test('verify-release: acceptSepoliaRelease enforces own properties, strict shape, and refuses symlinks', async t => {
  const root = await tempRoot(t);
  const victim = resolve(root, 'outside-victim.txt');
  await writeFile(victim, 'DO_NOT_OVERWRITE');

  const protoValue = Object.create({ value: { sequence: 1, manifestSha256: 'a'.repeat(64) } });
  protoValue.ok = true;
  const protoFields = { ok: true, value: Object.create({ sequence: 1, manifestSha256: 'a'.repeat(64) }) };

  for (const bad of [
    null,
    undefined,
    protoValue,
    protoFields,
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
  assert.equal((await lstat(target)).isSymbolicLink(), true);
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

test('owner-release: canonical rejects non-JSON/non-finite/undefined/sparse/cyclic values, accepts shared DAGs, and survives Array prototype tampering', () => {
  const cyclic = {};
  cyclic.self = cyclic;
  const cyclicArr = [];
  cyclicArr.push(cyclicArr);
  const sparse = [];
  sparse[1] = 1;

  for (const bad of [undefined, NaN, Infinity, -Infinity, 1n, () => {}, Symbol('x'), { a: undefined }, [undefined], sparse, cyclic, cyclicArr]) {
    assert.throws(() => canonical(bad), { message: 'CANONICAL_INVALID' });
  }

  // Non-cyclic shared object references (DAG) must serialize cleanly.
  const shared = { k: 1 };
  assert.equal(canonical({ b: shared, a: shared }), '{"a":{"k":1},"b":{"k":1}}');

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

test('owner-release: JWK validation rejects off-curve/partial/non-canonical/mismatched keys and zeroes decoded private scalar Buffer', () => {
  const pairA = keygen();
  const pairB = keygen();
  // For 32-byte base64url (256 bits -> 43 chars = 258 bits), canonical 43rd chars have index % 4 === 0;
  // 'B' (index 1) has non-zero trailing pad bits so it is always non-canonical regardless of keygen output.
  const nonCanonicalCoord = `${pairA.publicKey.x.slice(0, 42)}B`;

  for (const bad of [
    null,
    undefined,
    {},
    { kty: 'RSA', crv: 'P-256', x: pairA.publicKey.x, y: pairA.publicKey.y },
    { kty: 'EC', crv: 'P-384', x: pairA.publicKey.x, y: pairA.publicKey.y },
    { kty: 'EC', crv: 'P-256', x: 'short', y: pairA.publicKey.y },
    { kty: 'EC', crv: 'P-256', x: nonCanonicalCoord, y: pairA.publicKey.y },
  ]) {
    assert.throws(() => publicJwk(bad), { message: 'KEY_INVALID' });
    assert.throws(() => keyIdOf(bad), { message: 'KEY_INVALID' });
  }

  // Off-curve P-256 coordinates must fail previousPublicKey even with matching keyId.
  const bogusPub = { kty: 'EC', crv: 'P-256', x: 'A'.repeat(43), y: 'A'.repeat(43) };
  assert.throws(() => previousPublicKey({ keyId: keyIdOf(bogusPub), publicKey: bogusPub }), { message: 'PREVIOUS_KEY_INVALID' });

  // Mismatched x/y vs d, partial x-without-y, and non-canonical d must all fail KEY_INVALID.
  const mismatchedPrivate = { ...pairA.privateJwk, x: pairB.publicKey.x, y: pairB.publicKey.y };
  const halfXY = { kty: 'EC', crv: 'P-256', d: pairA.privateJwk.d, x: pairA.privateJwk.x };
  const nonCanonD = { ...pairA.privateJwk, d: `${pairA.privateJwk.d.slice(0, 42)}B` };
  for (const badPriv of [mismatchedPrivate, halfXY, nonCanonD]) {
    assert.throws(() => signManifest(badPriv, { format: 'p2p-offramp-release', version: 1 }), { message: 'KEY_INVALID' });
    assert.throws(() => signLedger(badPriv, { format: 'p2p-offramp/testnet-signed-deployments/v1' }), { message: 'KEY_INVALID' });
  }

  // Confirm isCanonicalBase64Url zeroes the decoded 32-byte Buffer of `d` during signManifest.
  const rawD = Buffer.from(pairA.privateJwk.d, 'base64url');
  let wipedD = 0;
  const origFill = Buffer.prototype.fill;
  Buffer.prototype.fill = function (value, ...rest) {
    if (value === 0 && this.length === 32 && Buffer.compare(this, rawD) === 0) wipedD++;
    return origFill.call(this, value, ...rest);
  };
  try {
    signManifest(pairA.privateJwk, { format: 'p2p-offramp-release', version: 1 });
  } finally {
    Buffer.prototype.fill = origFill;
    rawD.fill(0);
  }
  assert.ok(wipedD >= 1, 'decoded private scalar buffer must be zeroed after base64url check');
});

test('owner-release: parseSignedDeployments blocks comma-key spoofing (even under prototype pollution), duplicate addresses, and non-canonical signatures', () => {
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

  // Non-canonical trailing bits in 86-char base64url signature ('B' has non-zero lower 4 bits)
  const nonCanonicalSig = validLedger.signature.slice(0, 85) + 'B';
  assert.throws(() => parseSignedDeployments(JSON.stringify({ ...validLedger, signature: nonCanonicalSig })), { message: 'SIGNED_DEPLOYMENTS_INVALID' });

  // Non-vacuous comma-key spoofing: Object.keys(x).sort().join() matches expected key list AND inherited values pass field checks.
  const commaSpoof = {
    'abiSha256,channel': 'ignored',
    deployments: [],
    format: 'p2p-offramp/testnet-signed-deployments/v1',
    keyId: validLedger.keyId,
    lastManifestSha256: validLedger.lastManifestSha256,
    lastSequence: 1,
    signature: validLedger.signature,
  };
  Object.prototype.abiSha256 = 'b'.repeat(64);
  Object.prototype.channel = 'sepolia-testnet';
  try {
    assert.throws(() => parseSignedDeployments(JSON.stringify(commaSpoof)), { message: 'SIGNED_DEPLOYMENTS_INVALID' });
  } finally {
    delete Object.prototype.abiSha256;
    delete Object.prototype.channel;
  }
});

test('owner-release: buildManifest, signRelease, and writeSignedRelease validate inputs, overflow, symlinks, and atomic multi-file pre-checks', async t => {
  const root = await tempRoot(t);
  const owner = keygen();
  await stage(root, registryWith(entry('escrow-sepolia-v1', X)));
  const abiBytes = new Uint8Array(await readFile(resolve(root, ABI_ASSET)));
  const regBytes = new Uint8Array(await readFile(resolve(root, REGISTRY_ASSET)));

  // buildManifest validation: invalid UTF-8, invalid JSON, missing releaseId, expiresAt overflow
  await assert.rejects(
    buildManifest({ registry: new Uint8Array([0xff, 0xfe]), abi: abiBytes, sequence: 1, days: 30, now: NOW, root, sourceCommit: 'e'.repeat(40) }),
    { message: 'REGISTRY_INVALID' },
  );
  await assert.rejects(
    buildManifest({ registry: new TextEncoder().encode('{bad'), abi: abiBytes, sequence: 1, days: 30, now: NOW, root, sourceCommit: 'e'.repeat(40) }),
    { message: 'REGISTRY_INVALID' },
  );
  await assert.rejects(
    buildManifest({ registry: new TextEncoder().encode('{}'), abi: abiBytes, sequence: 1, days: 30, now: NOW, root, sourceCommit: 'e'.repeat(40) }),
    { message: 'REGISTRY_INVALID' },
  );
  await assert.rejects(
    buildManifest({ registry: regBytes, abi: abiBytes, sequence: 1, days: 30, now: Number.MAX_SAFE_INTEGER - 10, root, sourceCommit: 'e'.repeat(40) }),
    { message: 'NOW_INVALID' },
  );

  for (const badNow of [NaN, Infinity, -1, 0, 1.5, '1700000000', Number.MAX_SAFE_INTEGER - 10]) {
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

  const recPath = resolve(root, 'docs/deployments/sepolia', `BasicEscrow-${X}.json`);
  const origRec = await readFile(recPath, 'utf8');
  await writeFile(recPath, 'null\n');
  await assert.rejects(
    signRelease({ privateJwk: owner.privateJwk, sequence: 1, days: 30, now: NOW - 60, root, sourceCommit: 'e'.repeat(40) }),
    { message: 'DEPLOYMENT_RECORD_MISMATCH' },
  );
  await writeFile(recPath, JSON.stringify({ ...JSON.parse(origRec), releaseEnabled: 1 }));
  await assert.rejects(
    signRelease({ privateJwk: owner.privateJwk, sequence: 1, days: 30, now: NOW - 60, root, sourceCommit: 'e'.repeat(40) }),
    { message: 'DEPLOYMENT_RECORD_MISMATCH' },
  );
  await writeFile(recPath, origRec);

  const signed = await signRelease({ privateJwk: owner.privateJwk, sequence: 1, days: 30, now: NOW - 60, root, sourceCommit: 'e'.repeat(40) });

  // Malformed or circular signedDeployments must fail upfront without writing manifest or envelope.
  const cyclicLedger = {};
  cyclicLedger.self = cyclicLedger;
  for (const badLedger of [null, 'bad', [], cyclicLedger]) {
    await assert.rejects(writeSignedRelease(root, { ...signed, signedDeployments: badLedger }), { message: 'RELEASE_INVALID' });
    await assert.rejects(readFile(resolve(root, RELEASE_MANIFEST_FILE)), { code: 'ENOENT' });
    await assert.rejects(readFile(resolve(root, RELEASE_ENVELOPE_FILE)), { code: 'ENOENT' });
  }

  // Pre-checking all paths stops envelope symlink from causing a partial manifest write.
  const victim = resolve(root, 'env-victim.txt');
  await writeFile(victim, 'UNTOUCHED');
  await symlink(victim, resolve(root, RELEASE_ENVELOPE_FILE));
  await assert.rejects(writeSignedRelease(root, signed), { message: 'RELEASE_PATH_INVALID' });
  assert.equal(await readFile(victim, 'utf8'), 'UNTOUCHED');
  await assert.rejects(readFile(resolve(root, RELEASE_MANIFEST_FILE)), { code: 'ENOENT' });
});

test('owner-release CLI: enforces strict sequence/days/command options with exact error codes and never leaks private key snippets', async t => {
  const dir = await mkdtemp(resolve(tmpdir(), 'p2p-owner-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const owner = keygen();
  const validKeyFile = resolve(dir, 'valid.jwk');
  await writeFile(validKeyFile, JSON.stringify(owner.privateJwk));

  const secretMarker = 'SYNTHETIC_PRIVATE_JWK_SECRET_D_VALUE_99887766';
  const badKeyFile = resolve(dir, 'corrupt.jwk');
  await writeFile(badKeyFile, `{"d":"${secretMarker}" CORRUPT`);

  const badKeyRes = runCli('owner-release.mjs', ['sign', '--key', badKeyFile, '--sequence', '1'], { cwd: dir });
  assert.equal(badKeyRes.status, 1);
  assert.doesNotMatch(badKeyRes.stderr + badKeyRes.stdout, new RegExp(secretMarker));
  assert.match(badKeyRes.stderr, /PRIVATE_KEY_INVALID/);

  // Use a VALID key file and assert exact option-validation error messages on stderr.
  for (const [args, expectedPattern] of [
    [['sign', '--key', validKeyFile, '--sequence', '0x1'], /SEQUENCE_INVALID/],
    [['sign', '--key', validKeyFile, '--sequence', '1e1'], /SEQUENCE_INVALID/],
    [['sign', '--key', validKeyFile, '--sequence', '0'], /SEQUENCE_INVALID/],
    [['sign', '--key', validKeyFile, '--sequence', '1', '--days', '0x1e'], /DAYS_INVALID/],
    [['sign', '--key', validKeyFile, '--sequence', '1', '--days', '1.5'], /DAYS_INVALID/],
    [['sign', '--key', validKeyFile, '--sequence', '1', '--days', '31'], /DAYS_INVALID/],
    [['keygen', '--out', dir, '--sequence', '1'], /--out <dir> is required/],
    [['sign', '--key', validKeyFile, '--sequence', '1', '--out', dir], /--out is not allowed/],
  ]) {
    const res = runCli('owner-release.mjs', args, { cwd: dir });
    assert.equal(res.status, 1, args.join(' '));
    assert.match(res.stderr, expectedPattern, args.join(' '));
  }
});

// ---------------------------------------------------------------------------
// 3. deploy.mjs
// ---------------------------------------------------------------------------

test('deploy: DeployError, O_NOFOLLOW pending guard, 0X rejection, eth_getBalance check, broadcastPreparedDeployment validation, and CLI hint precedence', async t => {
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

  // Corrupt JSON, null, false, empty string, 0, or symlink at pending-deploy.json MUST ALL fail closed.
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

  await assert.rejects(deploy({ ...base, expectGenesis: 'bad' }), error => error?.code === 'WRONG_GENESIS');
  await assert.rejects(deploy({ ...base, minBalanceWei: -1n }), error => error?.code === 'MIN_BALANCE_INVALID');

  // Out-of-range secp256k1 keys, uppercase 0X prefix, and malformed eth_getBalance responses.
  let balanceReply = '0xde0b6b3a7640000';
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  globalThis.fetch = async (_url, init) => {
    const req = JSON.parse(init.body);
    const result = req.method === 'eth_chainId' ? '0xaa36a7'
      : req.method === 'eth_getBlockByNumber' ? { number: '0x0', hash: SEPOLIA.genesisHash }
      : req.method === 'eth_getBalance' ? balanceReply
      : null;
    return Response.json({ jsonrpc: '2.0', id: req.id, result });
  };
  await assert.rejects(
    deploy({ ...base, env: { ...base.env, SEPOLIA_DEPLOYER_PRIVATE_KEY: '0X' + '11'.repeat(32) } }),
    error => error instanceof DeployError && error.code === 'DEPLOYER_KEY_MISSING',
  );
  for (const badKey of ['0x' + '00'.repeat(32), '0x' + 'ff'.repeat(32)]) {
    await assert.rejects(
      deploy({ ...base, env: { ...base.env, SEPOLIA_DEPLOYER_PRIVATE_KEY: badKey } }),
      error => error instanceof DeployError && error.code === 'DEPLOYER_KEY_INVALID',
      badKey,
    );
  }
  for (const badBal of ['0X10', 'not-hex', null]) {
    balanceReply = badBal;
    await assert.rejects(deploy(base), error => error instanceof DeployError && error.code === 'RPC_MALFORMED', String(badBal));
  }

  // broadcastPreparedDeployment input validation and Forge run-latest.json parsing.
  await assert.rejects(
    broadcastPreparedDeployment({ env: {}, rpc: async () => '0x7', from: 'NOT_AN_ADDRESS', outDir, runForge: async () => {} }),
    error => error instanceof DeployError && error.code === 'DEPLOYER_INVALID',
  );
  await assert.rejects(
    broadcastPreparedDeployment({ env: {}, rpc: async () => '0x7', from: X, outDir, deploymentId: '../bad', runForge: async () => {} }),
    error => error instanceof DeployError && error.code === 'DEPLOYMENT_ID_INVALID',
  );
  await assert.rejects(
    broadcastPreparedDeployment({ env: {}, rpc: async () => '0X7', from: X, outDir, deploymentId: 'escrow-sepolia-v1', runForge: async () => {} }),
    error => error instanceof DeployError && error.code === 'RPC_MALFORMED',
  );

  // Test Forge broadcast record validation in broadcastPreparedDeployment (malformed tx entries vs valid CREATE).
  const txHash = '0x' + '44'.repeat(32);
  for (const [label, txList] of [
    ['null entry', [null]],
    ['uppercase 0X nonce', [{ transactionType: 'CREATE', contractName: 'BasicEscrow', hash: txHash, transaction: { from: X, nonce: '0X7' } }]],
    ['non-string from', [{ transactionType: 'CREATE', contractName: 'BasicEscrow', hash: txHash, transaction: { from: 42, nonce: '0x7' } }]],
    ['wrong nonce', [{ transactionType: 'CREATE', contractName: 'BasicEscrow', hash: txHash, transaction: { from: X, nonce: '0x8' } }]],
  ]) {
    const subOut = resolve(dir, `bcast-${label.replace(/\s+/g, '-')}`);
    const bcastDir = resolve(subOut, 'bcast');
    await assert.rejects(
      broadcastPreparedDeployment({
        env: {},
        rpc: async () => '0x7',
        from: X,
        outDir: subOut,
        broadcastDir: bcastDir,
        deploymentId: 'escrow-sepolia-v1',
        runForge: async () => {
          const runDir = resolve(bcastDir, 'DeployBasicEscrow.s.sol', SEPOLIA.chainId.toString());
          await mkdir(runDir, { recursive: true });
          await writeFile(resolve(runDir, 'run-latest.json'), JSON.stringify({ transactions: txList }));
        },
      }),
      error => error instanceof DeployError && error.code === 'BROADCAST_UNCERTAIN',
      label,
    );
    assert.equal((await stat(resolve(subOut, PENDING_FILE))).mode & 0o777, 0o600);
  }

  // Reject uppercase 0X transaction.from in Forge broadcast record.
  const badPrefixOut = resolve(dir, 'bcast-upper-0x');
  const badPrefixBcast = resolve(badPrefixOut, 'bcast');
  await assert.rejects(
    broadcastPreparedDeployment({
      env: {},
      rpc: async () => '0x7',
      from: X,
      outDir: badPrefixOut,
      broadcastDir: badPrefixBcast,
      deploymentId: 'escrow-sepolia-v1',
      runForge: async () => {
        const runDir = resolve(badPrefixBcast, 'DeployBasicEscrow.s.sol', SEPOLIA.chainId.toString());
        await mkdir(runDir, { recursive: true });
        await writeFile(
          resolve(runDir, 'run-latest.json'),
          JSON.stringify({
            transactions: [{
              transactionType: 'CREATE',
              contractName: 'BasicEscrow',
              hash: txHash,
              contractAddress: Y,
              transaction: { from: `0X${X.slice(2)}`, nonce: '0x7' },
            }],
          }),
        );
      },
    }),
    error => error instanceof DeployError && error.code === 'BROADCAST_UNCERTAIN',
  );

  // Happy path returns the exact verified CREATE record with valid mixed-case 0x-prefixed addresses.
  const goodOut = resolve(dir, 'bcast-good');
  const goodBcast = resolve(goodOut, 'bcast');
  const created = await broadcastPreparedDeployment({
    env: {},
    rpc: async () => '0x7',
    from: X,
    outDir: goodOut,
    broadcastDir: goodBcast,
    deploymentId: 'escrow-sepolia-v1',
    runForge: async () => {
      const runDir = resolve(goodBcast, 'DeployBasicEscrow.s.sol', SEPOLIA.chainId.toString());
      await mkdir(runDir, { recursive: true });
      await writeFile(
        resolve(runDir, 'run-latest.json'),
        JSON.stringify({
          transactions: [{
            transactionType: 'CREATE',
            contractName: 'BasicEscrow',
            hash: txHash,
            contractAddress: `0x${Y.slice(2).toUpperCase()}`,
            transaction: { from: `0x${X.slice(2).toUpperCase()}`, nonce: '0x7' },
          }],
        }),
      );
    },
  });
  assert.equal(created.hash, txHash);

  // CLI hint precedence (non-vacuous): when an error carries BOTH tx and from, formatDeployCliError prioritizes tx.
  const cliRoot = resolve(dir, 'cli-root');
  const cliRecords = resolve(cliRoot, 'docs/deployments/sepolia');
  await mkdir(cliRecords, { recursive: true });
  await writeFile(resolve(cliRecords, PENDING_FILE), JSON.stringify({ tx: txHash, address: Y, from: X, nonce: '7', deploymentId: 'escrow-sepolia-v1' }));
  let pendingErr;
  try {
    await deploy({ ...base, outDir: cliRecords, root: cliRoot });
    assert.fail('expected UNRECORDED_DEPLOYMENT_PENDING');
  } catch (error) {
    pendingErr = error;
  }
  assert.equal(pendingErr instanceof DeployError, true);
  const formattedBoth = formatDeployCliError(pendingErr);
  assert.equal(formattedBoth.ok, false);
  assert.equal(formattedBoth.code, 'UNRECORDED_DEPLOYMENT_PENDING');
  assert.equal(formattedBoth.tx, txHash);
  assert.equal(formattedBoth.address, Y);
  assert.equal('from' in formattedBoth, false);
  assert.match(formattedBoth.next, /^record it: scripts\/sepolia\/record-deployment\.mjs --tx <tx>.*--deployment-id escrow-sepolia-v1/);
  assert.doesNotMatch(formattedBoth.next, /Deployment outcome is unknown/);

  const formattedUnknown = formatDeployCliError(new DeployError('BROADCAST_UNCERTAIN', { from: X, nonce: '7', deploymentId: 'escrow-sepolia-v1' }));
  assert.equal(formattedUnknown.from, X);
  assert.equal(formattedUnknown.nonce, '7');
  assert.match(formattedUnknown.next, /Deployment outcome is unknown/);

  // writePendingAtomic refuses symlink targets without touching victim file; clearPendingOnRevert preserves altered/symlinked guards.
  const atomicDir = resolve(dir, 'pending-atomic');
  await mkdir(atomicDir, { recursive: true });
  const pendingVictim = resolve(atomicDir, 'victim.json');
  await writeFile(pendingVictim, 'KEEP_PENDING_VICTIM');
  const pendingLink = resolve(atomicDir, PENDING_FILE);
  await symlink(pendingVictim, pendingLink);
  await assert.rejects(
    writePendingAtomic(pendingLink, { tx: txHash, address: Y, deploymentId: 'escrow-sepolia-v1' }),
    error => error instanceof DeployError && error.code === 'UNRECORDED_DEPLOYMENT_PENDING',
  );
  assert.equal(await readFile(pendingVictim, 'utf8'), 'KEEP_PENDING_VICTIM');
  assert.equal((await lstat(pendingLink)).isSymbolicLink(), true);

  // clearPendingOnRevert must leave symlinked guard and victim intact.
  await clearPendingOnRevert(pendingLink, { tx: txHash, address: Y, deploymentId: 'escrow-sepolia-v1' });
  assert.equal((await lstat(pendingLink)).isSymbolicLink(), true);
  assert.equal(await readFile(pendingVictim, 'utf8'), 'KEEP_PENDING_VICTIM');
  await rm(pendingLink);

  // clearPendingOnRevert must preserve an altered regular guard, and remove only an exact match.
  const alteredGuard = { tx: txHash, address: Y, deploymentId: 'escrow-sepolia-v2' };
  await writePendingAtomic(pendingLink, alteredGuard);
  await clearPendingOnRevert(pendingLink, { tx: txHash, address: Y, deploymentId: 'escrow-sepolia-v1' });
  assert.deepEqual(JSON.parse(await readFile(pendingLink, 'utf8')), alteredGuard);
  await clearPendingOnRevert(pendingLink, alteredGuard);
  await assert.rejects(readFile(pendingLink), { code: 'ENOENT' });
});

// ---------------------------------------------------------------------------
// 4. record-deployment.mjs
// ---------------------------------------------------------------------------

test('record-deployment: RecordError, 0X proof rejection, crosscheck parity/finality, in-flight guard swap, pending id binding, mergeRegistryDraft, and CLI --deployer ""', async t => {
  const err = new RecordError('TEST_REC', JSON.parse('{"tx":"0x2","__proto__":{"polluted":true},"code":"BAD"}'));
  assert.equal(err.code, 'TEST_REC');
  assert.equal(({}).polluted, undefined);

  const dir = await mkdtemp(resolve(tmpdir(), 'p2p-record-hardening-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const txHash = '0x' + '34'.repeat(32);
  const blockHash = '0x' + '56'.repeat(32);
  const earlierHash = '0x' + '78'.repeat(32);
  const from = '0x' + '12'.repeat(20);
  const contractAddress = '0x' + keccakHex(Buffer.from('d694' + from.slice(2) + '07', 'hex')).slice(-40);
  const emptyAllowlist = '0x' + '20'.padStart(64, '0') + '0'.repeat(64);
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
    if (method === 'eth_call') return emptyAllowlist;
    throw new Error(`unexpected ${method}`);
  };

  // Non-string transaction.from, uppercase 0X eth_getCode, odd hex eth_getCode, and malformed eth_call allowlist must all throw RecordError('DEPLOYMENT_PROOF_INVALID').
  await assert.rejects(
    inspectDeployment(makeRpc({ eth_getTransactionByHash: () => ({ hash: txHash, from: 123, to: null, nonce: '0x7', blockNumber: '0xa', blockHash, input: '0x6000' }) }), txHash, SEPOLIA.genesisHash),
    error => error instanceof RecordError && error.code === 'DEPLOYMENT_PROOF_INVALID',
  );
  for (const badCode of ['0X6000', '0x123', null]) {
    await assert.rejects(
      inspectDeployment(makeRpc({ eth_getCode: () => badCode }), txHash, SEPOLIA.genesisHash),
      error => error instanceof RecordError && error.code === 'DEPLOYMENT_PROOF_INVALID',
      String(badCode),
    );
  }
  for (const badAllowlist of ['0X20' + '0'.repeat(124), '0x123', null]) {
    await assert.rejects(
      inspectDeployment(makeRpc({ eth_call: () => badAllowlist }), txHash, SEPOLIA.genesisHash),
      error => error instanceof RecordError && error.code === 'DEPLOYMENT_PROOF_INVALID',
      String(badAllowlist),
    );
  }

  // Pure crosscheck parity check catches malformed objects plus allowlist, blockNumber, and deployer discrepancies.
  const primary = await inspectDeployment(makeRpc(), txHash, SEPOLIA.genesisHash);
  assert.doesNotThrow(() => verifyCrosscheckMatch(primary, structuredClone(primary)));
  for (const [badPrimary, badSecond] of [
    [null, primary],
    [primary, null],
    [{}, primary],
    [primary, {}],
    [primary, { ...structuredClone(primary), receipt: null }],
    [primary, { ...structuredClone(primary), receipt: { ...primary.receipt, from: 123 } }],
  ]) {
    assert.throws(() => verifyCrosscheckMatch(badPrimary, badSecond), error => error instanceof RecordError && error.code === 'CROSSCHECK_MISMATCH');
  }
  for (const mutate of [
    s => { s.allowlist = '0x' + '00'.repeat(64); },
    s => { s.receipt.blockNumber = '0xb'; },
    s => { s.receipt.from = Y; },
    s => { s.address = Y; },
    s => { s.runtimeKeccak = 'f'.repeat(64); },
    s => { s.receipt.blockHash = earlierHash; },
  ]) {
    const mutated = structuredClone(primary);
    mutate(mutated);
    assert.throws(() => verifyCrosscheckMatch(primary, mutated), error => error instanceof RecordError && error.code === 'CROSSCHECK_MISMATCH');
  }

  // Output symlink refusal: assertOutputPathsWritable and writeAtomicNoSymlink fail closed with OUTPUT_PATH_INVALID.
  const outVictim = resolve(dir, 'out-victim.json');
  await writeFile(outVictim, 'KEEP_OUTPUT_VICTIM');
  const outLink = resolve(dir, 'record-link.json');
  await symlink(outVictim, outLink);
  await assert.rejects(assertOutputPathsWritable([outLink]), error => error instanceof RecordError && error.code === 'OUTPUT_PATH_INVALID');
  await assert.rejects(writeAtomicNoSymlink(outLink, '{"hijacked":true}\n'), error => error instanceof RecordError && error.code === 'OUTPUT_PATH_INVALID');
  assert.equal(await readFile(outVictim, 'utf8'), 'KEEP_OUTPUT_VICTIM');
  assert.equal((await lstat(outLink)).isSymbolicLink(), true);
  await rm(outLink);

  // Pure hashless pending deploymentId binding check.
  const unknownPending = { format: 'p2p-offramp/deployment-attempt/v1', state: 'broadcast-unknown', chainId: '11155111', from, nonce: '7', tx: null, deploymentId: 'escrow-sepolia-v2' };
  assert.throws(
    () => assertPendingDeploymentMatch(unknownPending, { from, nonce: 7n, deploymentId: 'escrow-sepolia-v1' }),
    error => error instanceof RecordError && error.code === 'DEPLOYMENT_ID_MISMATCH',
  );
  assert.doesNotThrow(() => assertPendingDeploymentMatch(unknownPending, { from, nonce: 7n, deploymentId: 'escrow-sepolia-v2' }));

  // clearRecordedAttempt: corrupt JSON, symlink, malformed nonce, in-flight swap, and crosscheck finality parity (M5).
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
  assert.equal((await lstat(pendingPath)).isSymbolicLink(), true);
  await rm(pendingPath);

  await writeFile(pendingPath, JSON.stringify({ ...unknownPending, nonce: '0x7' }));
  assert.equal(await clearRecordedAttempt({ pendingPath, txHash, record, rpc: makeRpc() }), false);

  // In-flight swap during RPC read must preserve the new guard.
  await writeFile(pendingPath, JSON.stringify({ tx: txHash, address: contractAddress }));
  const swappedContent = JSON.stringify({ tx: txHash, address: contractAddress, deploymentId: 'escrow-sepolia-v9' });
  let swapped = false;
  const swappingRpc = makeRpc({
    eth_getCode: async () => {
      if (!swapped) { swapped = true; await writeFile(pendingPath, swappedContent); }
      return '0x6000';
    },
  });
  assert.equal(await clearRecordedAttempt({ pendingPath, txHash, record, rpc: swappingRpc }), false);
  assert.equal(await readFile(pendingPath, 'utf8'), swappedContent);

  // M5: when crosscheckRpc reports unfinalized while primary reports finalized, unknown guard stays!
  await writeFile(pendingPath, JSON.stringify(unknownPending));
  const unfinalizedCrosscheck = makeRpc({
    eth_getBlockByNumber: params => {
      if (params[0] === '0x0') return { number: '0x0', hash: SEPOLIA.genesisHash };
      if (params[0] === 'finalized' || params[0] === '0x9') return { number: '0x9', hash: earlierHash };
      return { number: '0xa', hash: blockHash };
    },
  });
  assert.equal(await clearRecordedAttempt({ pendingPath, txHash, record, rpc: makeRpc(), crosscheckRpc: unfinalizedCrosscheck }), false);
  assert.equal(JSON.parse(await readFile(pendingPath, 'utf8')).nonce, '7');
  // Once crosscheck also confirms finality, the unknown guard clears.
  assert.equal(await clearRecordedAttempt({ pendingPath, txHash, record, rpc: makeRpc(), crosscheckRpc: makeRpc() }), true);
  await assert.rejects(readFile(pendingPath), { code: 'ENOENT' });

  // recordDeployment refuses empty outDir/registryPath/root before any RPC or pending read.
  for (const override of [{ outDir: '' }, { registryPath: '' }, { root: '' }]) {
    await assert.rejects(
      recordDeployment({
        rpcUrl: 'http://127.0.0.1:9/',
        txHash,
        publicEndpoint: 'https://ethereum-sepolia-rpc.publicnode.com/',
        deploymentId: 'escrow-sepolia-v1',
        outDir: dir,
        registryPath: resolve(dir, 'reg.json'),
        root: dir,
        ...override,
      }),
      error => error instanceof RecordError && error.code === 'OUTPUT_PATH_INVALID',
      JSON.stringify(override),
    );
  }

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

  // mergeRegistryDraft validates malformed elements in `signed` and `existing.networks[0].deployments` (L10).
  const net = { id: 'sepolia', chainIdentity: '11155111', genesisHash: SEPOLIA.genesisHash };
  assert.throws(() => mergeRegistryDraft({}, {}, entry('escrow-sepolia-v1', X)), error => error instanceof RecordError && error.code === 'REGISTRY_INVALID');
  assert.throws(() => mergeRegistryDraft(null, net, entry('escrow-sepolia-v1', X), 'not-array'), error => error instanceof RecordError && error.code === 'REGISTRY_INVALID');
  assert.throws(() => mergeRegistryDraft(null, net, entry('escrow-sepolia-v1', X), [null]), error => error instanceof RecordError && error.code === 'REGISTRY_INVALID');
  assert.throws(() => mergeRegistryDraft({ networks: [{ ...net, deployments: [null] }] }, net, entry('escrow-sepolia-v1', X)), error => error instanceof RecordError && error.code === 'REGISTRY_INVALID');

  // CLI --deployer "", --out-dir "", and --registry "" must fail closed (never silently fall back to defaults).
  const emptyDeployerRes = runCli(
    'record-deployment.mjs',
    ['--tx', txHash, '--public-endpoint', 'https://ethereum-sepolia-rpc.publicnode.com/', '--deployer', '', '--out-dir', resolve(dir, 'cli-out'), '--registry', resolve(dir, 'cli-out/r.json')],
    { cwd: dir },
  );
  assert.equal(emptyDeployerRes.status, 1);
  assert.deepEqual(JSON.parse(emptyDeployerRes.stderr), { ok: false, code: 'DEPLOYER_INVALID' });

  for (const extraArgs of [
    ['--out-dir', '', '--registry', resolve(dir, 'cli-out/r.json')],
    ['--out-dir', resolve(dir, 'cli-out'), '--registry', ''],
  ]) {
    const emptyPathRes = runCli(
      'record-deployment.mjs',
      ['--tx', txHash, '--public-endpoint', 'https://ethereum-sepolia-rpc.publicnode.com/', ...extraArgs],
      { cwd: dir },
    );
    assert.equal(emptyPathRes.status, 1);
    assert.deepEqual(JSON.parse(emptyPathRes.stderr), { ok: false, code: 'OUTPUT_PATH_INVALID' });
  }
});

// ---------------------------------------------------------------------------
// 5. send.mjs
// ---------------------------------------------------------------------------

test('send: SendError, script traversal/symlink cache guard, O_NOFOLLOW broadcast read, 0X/uint256 bounds, and verifyBroadcastTransaction/verifySendReceipt', async t => {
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

  // Isolated temp evmDir tests: clearForgeCache refuses symlinked cache/script/chain dirs and deletes genuine regular cache cleanly without touching checkout EVM_DIR.
  const tempEvm = resolve(dir, 'evm-isolated');
  const cacheRoot = resolve(tempEvm, 'cache');
  const victimDir = resolve(dir, 'victim-cache');
  await mkdir(resolve(victimDir, SEPOLIA.chainId.toString()), { recursive: true });
  await writeFile(resolve(victimDir, SEPOLIA.chainId.toString(), 'keep.txt'), 'KEEP');

  // 1) Empty evmDir refused.
  await assert.rejects(clearForgeCache('SendCall.s.sol', { evmDir: '' }), error => error instanceof SendError && error.code === 'SCRIPT_NAME_INVALID');

  // 2) Symlinked cacheRoot refused.
  await mkdir(tempEvm, { recursive: true });
  await symlink(victimDir, cacheRoot);
  await assert.rejects(clearForgeCache('SendCall.s.sol', { evmDir: tempEvm }), error => error instanceof SendError && error.code === 'SCRIPT_NAME_INVALID');
  await rm(cacheRoot);

  // 3) Symlinked scriptDir refused without touching target.
  await mkdir(cacheRoot, { recursive: true });
  const testScriptName = 'HardeningSymlink.s.sol';
  const testScriptLink = resolve(cacheRoot, testScriptName);
  await symlink(victimDir, testScriptLink);
  await assert.rejects(clearForgeCache(testScriptName, { evmDir: tempEvm }), error => error instanceof SendError && error.code === 'SCRIPT_NAME_INVALID');
  assert.equal(await readFile(resolve(victimDir, SEPOLIA.chainId.toString(), 'keep.txt'), 'utf8'), 'KEEP');
  await rm(testScriptLink);

  // 4) Symlinked chainId target refused without touching target.
  const realScriptDir = resolve(cacheRoot, testScriptName);
  await mkdir(realScriptDir, { recursive: true });
  const chainLink = resolve(realScriptDir, SEPOLIA.chainId.toString());
  await symlink(resolve(victimDir, SEPOLIA.chainId.toString()), chainLink);
  await assert.rejects(clearForgeCache(testScriptName, { evmDir: tempEvm }), error => error instanceof SendError && error.code === 'SCRIPT_NAME_INVALID');
  assert.equal(await readFile(resolve(victimDir, SEPOLIA.chainId.toString(), 'keep.txt'), 'utf8'), 'KEEP');
  await rm(chainLink);

  // 5) Genuine regular cache dir is deleted cleanly.
  await mkdir(chainLink, { recursive: true });
  await writeFile(resolve(chainLink, 'run-latest.json'), '{}');
  await clearForgeCache(testScriptName, { evmDir: tempEvm });
  await assert.rejects(lstat(chainLink), { code: 'ENOENT' });

  // recordedTransactions returns [] on ENOENT, throws BROADCAST_UNREADABLE on corrupt JSON or symlink.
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

  // sendAsSeller validates seller, call, uppercase 0X, uint256 overflow, pollMs, maxPolls BEFORE RPC.
  let rpcCalls = 0;
  const countingRpc = async () => { rpcCalls++; return '0x5208'; };
  const validCall = { to: X, data: '0x1234', value: '5' };
  const env = { SEPOLIA_SELLER_PRIVATE_KEY: '0x' + '11'.repeat(32) };

  for (const [call, seller] of [
    [validCall, `0x${X.slice(2).toUpperCase()}`],
    [{ ...validCall, to: 'bad' }, Y],
    [{ ...validCall, to: '0X' + 'a1'.repeat(20) }, Y],
    [{ ...validCall, data: '0x123' }, Y],
    [{ ...validCall, data: '0X1234' }, Y],
    [{ ...validCall, value: -1n }, Y],
    [{ ...validCall, value: 1n << 256n }, Y],
    [{ ...validCall, value: '9'.repeat(78) }, Y],
    [{ ...validCall, value: '0X1' }, Y],
  ]) {
    await assert.rejects(sendAsSeller({ env, rpc: countingRpc, call, seller }), error => error instanceof SendError && error.code === 'CALL_INVALID');
  }
  await assert.rejects(sendAsSeller({ env, rpc: countingRpc, call: validCall, seller: Y, pollMs: -1 }), error => error instanceof SendError && error.code === 'SEND_OPTION_INVALID');
  await assert.rejects(sendAsSeller({ env, rpc: countingRpc, call: validCall, seller: Y, maxPolls: 0 }), error => error instanceof SendError && error.code === 'SEND_OPTION_INVALID');
  assert.equal(rpcCalls, 0, 'invalid inputs must fail before any RPC call');

  for (const badEst of ['0x0', '0X5208', 'not-hex', null]) {
    await assert.rejects(
      sendAsSeller({ env, rpc: async () => badEst, call: validCall, seller: Y }),
      error => error instanceof SendError && error.code === 'GAS_ESTIMATE_INVALID',
      String(badEst),
    );
  }

  // verifyBroadcastTransaction: validates tx record, body fields (rejecting uppercase 0X), data fallback, value/gas bounds.
  const txHash = '0x' + 'ab'.repeat(32);
  const ctx = { seller: Y, call: { to: X, data: '0x1234', value: '5' }, callValue: 5n, gas: 30_000n };
  assert.throws(() => verifyBroadcastTransaction([null], ctx), error => error instanceof SendError && error.code === 'BROADCAST_UNREADABLE');
  assert.throws(() => verifyBroadcastTransaction([{ hash: '0X' + 'ab'.repeat(32), transaction: {} }], ctx), error => error instanceof SendError && error.code === 'BROADCAST_UNREADABLE');
  for (const badTxBody of [
    { from: Y, to: X, input: '0x1234', value: 'bad', gas: '0x9000' },
    { from: Y, to: X, input: '0x1234', value: '5', gas: '0x10' },
    { from: `0X${Y.slice(2)}`, to: X, input: '0x1234', value: '0x5', gas: '0x8000' },
    { from: Y, to: `0X${X.slice(2)}`, input: '0x1234', value: '0x5', gas: '0x8000' },
    { from: Y, to: X, input: '0X1234', value: '0x5', gas: '0x8000' },
    { from: Y, to: X, input: null, data: '0X1234', value: '0x5', gas: '0x8000' },
  ]) {
    assert.throws(
      () => verifyBroadcastTransaction([{ hash: txHash, transaction: badTxBody }], ctx),
      error => error instanceof SendError && error.code === 'BROADCAST_MISMATCH' && error.hash === txHash,
      JSON.stringify(badTxBody),
    );
  }
  // Falls back from null input to body.data cleanly on valid mixed-case 0x-prefixed addresses.
  assert.equal(
    verifyBroadcastTransaction([{ hash: txHash, transaction: { from: `0x${Y.slice(2).toUpperCase()}`, to: `0x${X.slice(2).toUpperCase()}`, input: null, data: '0x1234', value: '0x5', gas: '0x8000' } }], ctx),
    txHash,
  );

  // verifySendReceipt: rejects wrong hash, invalid status, uppercase 0X quantities; classifies 0x0 as TX_REVERTED and 0x1 as success.
  const blockHash = '0x' + 'cd'.repeat(32);
  const goodReceipt = { transactionHash: txHash, blockHash, status: '0x1', blockNumber: '0x10', gasUsed: '0x5208', effectiveGasPrice: '0x2' };
  for (const badReceipt of [
    null,
    { ...goodReceipt, transactionHash: '0x' + 'ef'.repeat(32) },
    { ...goodReceipt, blockHash: '0X' + 'cd'.repeat(32) },
    { ...goodReceipt, status: '0x2' },
    { ...goodReceipt, blockNumber: '0X10' },
    { ...goodReceipt, gasUsed: 'bad' },
    { ...goodReceipt, effectiveGasPrice: null },
  ]) {
    assert.throws(
      () => verifySendReceipt(badReceipt, txHash),
      error => error instanceof SendError && error.code === 'RECEIPT_INVALID' && error.hash === txHash,
    );
  }
  assert.throws(
    () => verifySendReceipt({ ...goodReceipt, status: '0x0' }, txHash),
    error => error instanceof SendError && error.code === 'TX_REVERTED' && error.hash === txHash && error.block === 16n && error.fee === 42_000n,
  );
  assert.deepEqual(verifySendReceipt(goodReceipt, txHash), { hash: txHash, block: 16n, blockHash, fee: 42_000n });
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

function decodeTerms(data) {
  const tuple = data.slice(74), word = i => tuple.slice(i * 64, (i + 1) * 64);
  const number = i => BigInt(`0x${word(i)}`).toString(), address = i => `0x${word(i).slice(24)}`;
  const text = i => {
    const tail = tuple.slice(Number(BigInt(`0x${word(i)}`)) * 2);
    const length = Number(BigInt(`0x${tail.slice(0, 64)}`));
    return Buffer.from(tail.slice(64, 64 + length * 2), 'hex').toString('utf8');
  };
  return {
    orderId: word(0), revision: number(1), networkId: text(2), deploymentId: text(3), seller: address(4), buyer: address(5),
    assetKind: 'native', asset: address(7), amountBaseUnits: number(8), privateAgreementHash: word(9), capabilitiesHash: word(10),
    sellerNonce: word(11), acceptBeforeSeconds: number(12), escrowExpirySeconds: number(13),
  };
}

function mockTradeRpc(t, s, {
  nativeState = 'absent',
  nowSeconds = 1700000000,
  codeReply = '0x6000',
  tradeIdOverride,
  blockOverride,
  logsOverride,
  receiptOverride,
  fullBlockOverride,
  balanceReply = '0x0',
  eventBlockNum = '0x2',
} = {}) {
  const selector = buildGetTrade(s.escrow, '0'.repeat(64)).data.slice(0, 10);
  const releaseSelector = buildRelease(s.escrow, '0'.repeat(64)).data.slice(0, 10);
  const refundSelector = buildRefund(s.escrow, '0'.repeat(64)).data.slice(0, 10);
  const word = value => BigInt(value).toString(16).padStart(64, '0');
  const padAddr = value => value.slice(2).padStart(64, '0');
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const req = JSON.parse(init.body);
    let stored;
    try { stored = JSON.parse(await readFile(s.statePath, 'utf8')); } catch { stored = undefined; }
    const trade = stored?.trades?.find(item => item.tradeId === (req.params[0]?.data?.slice(10) ?? req.params[0]?.topics?.[1]?.slice(2)));
    const st = typeof nativeState === 'function' ? trade && nativeState(trade) : nativeState;
    const makeEvent = (name, topics, data, blockNum = eventBlockNum) => ({
      address: s.escrow,
      topics: ['0x' + keccakHex(new TextEncoder().encode(name)), ...topics],
      data: '0x' + data,
      transactionHash: '0x' + trade.tradeId,
      blockNumber: blockNum,
      blockHash: '0x' + '22'.repeat(32),
    });
    let result, error;
    switch (req.method) {
      case 'eth_chainId': result = '0xaa36a7'; break;
      case 'eth_getCode': result = codeReply; break;
      case 'eth_getBalance': result = typeof balanceReply === 'function' ? balanceReply(req.params) : balanceReply; break;
      case 'eth_getBlockByNumber':
        if (req.params[0] === '0x0') {
          result = { number: '0x0', hash: SEPOLIA.genesisHash, timestamp: '0x' + nowSeconds.toString(16) };
        } else if (req.params[1] === true && fullBlockOverride) {
          result = fullBlockOverride(req.params[0]);
        } else {
          const baseBlock = { number: '0x2', hash: '0x' + '22'.repeat(32), timestamp: '0x' + nowSeconds.toString(16) };
          result = blockOverride ? blockOverride(req.params[0], baseBlock) : baseBlock;
        }
        break;
      case 'eth_call':
        if (req.params[0].data.startsWith(selector)) {
          result = !st || st === 'absent'
            ? `0x${'0'.repeat(384)}`
            : '0x' + padAddr(trade.terms.seller) + word(trade.terms.escrowExpirySeconds) +
              word({ funded: 1, released: 2, refunded: 3 }[st]) + padAddr(trade.terms.buyer) + word(0) + word(trade.terms.amountBaseUnits);
        } else if (
          Object.hasOwn(req.params[0], 'value') ||
          req.params[0].data.startsWith(releaseSelector) ||
          req.params[0].data.startsWith(refundSelector)
        ) {
          error = {
            code: 3,
            message: 'revert',
            data: '0x' + keccakHex(new TextEncoder().encode('InvalidState(bytes32,uint8)')).slice(0, 8) + (trade?.tradeId ?? '0'.repeat(64)) + word(2),
          };
        } else {
          const computed = evmTermsHash({ chainId: SEPOLIA.chainId.toString(), verifyingContract: s.escrow }, decodeTerms(req.params[0].data));
          result = tradeIdOverride ? tradeIdOverride(computed) : `0x${computed}`;
        }
        break;
      case 'eth_getLogs':
        if (logsOverride) {
          result = logsOverride(trade);
        } else if (st && st !== 'absent') {
          result = [makeEvent('Funded(bytes32,address,address,address,uint256,uint64)', ['0x' + trade.tradeId, '0x' + padAddr(trade.terms.seller), '0x' + padAddr(trade.terms.buyer)],
            word(0) + word(trade.terms.amountBaseUnits) + word(trade.terms.escrowExpirySeconds))];
          if (st === 'released') result.push(makeEvent('Released(bytes32,address,address,uint256)', ['0x' + trade.tradeId, '0x' + padAddr(trade.terms.buyer)], word(0) + word(trade.terms.amountBaseUnits)));
          if (st === 'refunded') result.push(makeEvent('Refunded(bytes32,address,address,address,uint256)', ['0x' + trade.tradeId, '0x' + padAddr(trade.terms.seller), '0x' + padAddr(trade.terms.seller)], word(0) + word(trade.terms.amountBaseUnits)));
        } else {
          result = [];
        }
        break;
      case 'eth_getTransactionReceipt': {
        const baseReceipt = {
          transactionHash: req.params[0], status: '0x1', blockNumber: eventBlockNum, blockHash: '0x' + '22'.repeat(32),
          from: s.seller, gasUsed: '0x1', effectiveGasPrice: '0x1',
        };
        result = receiptOverride ? receiptOverride(req.params[0], baseReceipt) : baseReceipt;
        break;
      }
      default:
        error = { code: -32601, message: `unexpected ${req.method}` };
    }
    return Response.json({ jsonrpc: '2.0', id: req.id, ...(error ? { error } : { result }) });
  });
}

test('trade: runTrades validates statePath/root/amountWei/uint256/logChunk/wait options/expectGenesis/0X code and invalid secp256k1 keys', async t => {
  const s = await makeTradeFixture(t);

  assert.throws(() => tradeStatePath('', 'r'), error => error?.code === 'STATE_PATH_INVALID');
  await assert.rejects(runTrades({ ...s, statePath: '', run: 'r', requireSignedRegistry: false }), error => error?.code === 'STATE_PATH_INVALID');
  await assert.rejects(runTrades({ ...s, statePath: s.statePath, root: '', run: 'r', requireSignedRegistry: false }), error => error?.code === 'STATE_PATH_INVALID');
  await assert.rejects(runTrades({ ...s, statePath: s.statePath, root: 42, run: 'r', requireSignedRegistry: false }), error => error?.code === 'STATE_PATH_INVALID');
  await assert.rejects(acquireStateLock(''), error => error?.code === 'STATE_PATH_INVALID');

  for (const badAmount of [0n, -1n, 1n << 256n, 100, '100', null]) {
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

  // Uppercase 0X in eth_getCode fails cleanly with ESCROW_CODE_MISMATCH (never raw INVALID_HEX).
  mockTradeRpc(t, s, { codeReply: '0X6000' });
  await assert.rejects(runTrades({ ...s, run: 'r', requireSignedRegistry: false }), error => error?.code === 'ESCROW_CODE_MISMATCH');

  // Out-of-range secp256k1 keys fail cleanly with SELLER_KEY_INVALID / BUYER_KEY_INVALID.
  mockTradeRpc(t, s);
  await assert.rejects(
    runTrades({ ...s, run: 'r', env: { ...s.env, SEPOLIA_SELLER_PRIVATE_KEY: '0x' + '00'.repeat(32) }, requireSignedRegistry: false }),
    error => error?.code === 'SELLER_KEY_INVALID',
  );
  await assert.rejects(
    runTrades({ ...s, run: 'r', env: { ...s.env, SEPOLIA_BUYER_PRIVATE_KEY: '0x' + 'ff'.repeat(32) }, requireSignedRegistry: false }),
    error => error?.code === 'BUYER_KEY_INVALID',
  );
});

test('trade: existing corrupt, falsy, or symlinked state files fail closed as STATE_MISMATCH and are never overwritten', async t => {
  const s = await makeTradeFixture(t);
  mockTradeRpc(t, s);

  for (const content of ['null\n', 'false\n', '0\n', '""\n', '{corrupt']) {
    await writeFile(s.statePath, content);
    await assert.rejects(
      runTrades({ ...s, run: 'r', requireSignedRegistry: false }),
      error => error?.code === 'STATE_MISMATCH',
      content,
    );
    assert.equal(await readFile(s.statePath, 'utf8'), content, `must not overwrite ${content}`);
  }

  await rm(s.statePath);
  const victim = resolve(s.base, 'victim.json');
  await writeFile(victim, 'DO_NOT_TOUCH');
  await symlink(victim, s.statePath);
  await assert.rejects(runTrades({ ...s, run: 'r', requireSignedRegistry: false }), error => error?.code === 'STATE_MISMATCH');
  assert.equal(await readFile(victim, 'utf8'), 'DO_NOT_TOUCH');
  assert.equal((await lstat(s.statePath)).isSymbolicLink(), true);
  await rm(s.statePath);

  const baseState = { escrow: s.escrow, seller: s.seller, buyer: s.buyer, genesisHash: SEPOLIA.genesisHash, amountWei: '100000000000000' };
  for (const trades of [
    [{ label: 'release', status: 'bogus', checks: [] }, { label: 'refund', status: 'planned', checks: [] }],
    [{ label: 'release', status: 'planned', checks: 'not-array' }, { label: 'refund', status: 'planned', checks: [] }],
    [{ label: 'release', status: 'planned', checks: [123] }, { label: 'refund', status: 'planned', checks: [] }],
    [{ label: 'release', status: 'planned', checks: [], fromBlock: '-5' }, { label: 'refund', status: 'planned', checks: [] }],
  ]) {
    await writeFile(s.statePath, JSON.stringify({ ...baseState, trades }));
    await assert.rejects(runTrades({ ...s, run: 'r', requireSignedRegistry: false }), error => error?.code === 'STATE_MISMATCH');
  }

  await rm(s.statePath);
  const recPath = resolve(s.directory, `BasicEscrow-${s.escrow}.json`);
  await writeFile(recPath, 'null\n');
  await assert.rejects(runTrades({ ...s, run: 'r', requireSignedRegistry: false }), error => error?.code === 'DEPLOYMENT_RECORD_MISMATCH');
  await writeFile(recPath, JSON.stringify({ contractAddress: s.escrow, codeDigest: { runtime: s.runtime }, deployBlock: '0x10' }));
  await assert.rejects(runTrades({ ...s, run: 'r', requireSignedRegistry: false }), error => error?.code === 'DEPLOYMENT_RECORD_MISMATCH');
});

test('trade: RECEIPT_INVALID requires reconciliation (H1), non-record attempts rejected, malformed RPC/logs/receipts/canonicalBlocks fail closed (H3/M4/L10)', async t => {
  const s = await makeTradeFixture(t);

  // Produce a genuine negotiated state first.
  mockTradeRpc(t, s);
  await assert.rejects(
    runTrades({ ...s, run: 'r', requireSignedRegistry: false, beforeFund() { throw Object.assign(new Error('stop'), { code: 'TEST_STOP' }); } }),
    error => error?.code === 'TEST_STOP',
  );
  const prepared = JSON.parse(await readFile(s.statePath, 'utf8'));

  // H1: legacy attempts-less state with lastError RECEIPT_INVALID must trigger BROADCAST_RECONCILIATION_REQUIRED.
  const legacyReceiptInvalid = structuredClone(prepared);
  for (const trade of legacyReceiptInvalid.trades) {
    delete trade.attempts;
    trade.lastError = { code: 'RECEIPT_INVALID', at: '2026-12-31T00:00:00.000Z' };
  }
  await writeFile(s.statePath, JSON.stringify(legacyReceiptInvalid));
  await assert.rejects(runTrades({ ...s, run: 'r', requireSignedRegistry: false }), error => error?.code === 'BROADCAST_RECONCILIATION_REQUIRED');

  // H1: attempts-present state with send-origin RECEIPT_INVALID retains lastError across read-only terminal check.
  const sendReceiptInvalid = structuredClone(prepared);
  for (const trade of sendReceiptInvalid.trades) {
    trade.status = 'expired-unfunded';
    trade.lastError = { code: 'RECEIPT_INVALID', origin: 'send', action: 'fund', at: '2026-12-31T00:00:00.000Z' };
  }
  await writeFile(s.statePath, JSON.stringify(sendReceiptInvalid));
  const preserved = await runTrades({ ...s, run: 'r', requireSignedRegistry: false });
  assert.equal(preserved.state.trades[0].lastError?.code, 'RECEIPT_INVALID');

  // Non-record attempts entry (`attempts: { fund: null }`) fails closed with BROADCAST_RECONCILIATION_REQUIRED.
  const badAttempts = structuredClone(prepared);
  badAttempts.trades[0].attempts = { fund: null };
  await writeFile(s.statePath, JSON.stringify(badAttempts));
  await assert.rejects(runTrades({ ...s, run: 'r', requireSignedRegistry: false }), error => error?.code === 'BROADCAST_RECONCILIATION_REQUIRED');

  // Uppercase 0X block number or non-array eth_getLogs fails with OBSERVATION_REJECTED.
  await writeFile(s.statePath, JSON.stringify(prepared));
  mockTradeRpc(t, s, { blockOverride: (_tag, b) => ({ ...b, number: '0X2' }) });
  await assert.rejects(runTrades({ ...s, run: 'r', requireSignedRegistry: false }), error => error?.code === 'OBSERVATION_REJECTED');

  mockTradeRpc(t, s, { logsOverride: () => ({ notAnArray: true }) });
  await assert.rejects(runTrades({ ...s, run: 'r', requireSignedRegistry: false }), error => error?.code === 'OBSERVATION_REJECTED');

  // Uppercase 0X tradeIdOf fails with TRADE_ID_MISMATCH on fresh negotiation.
  await rm(s.statePath);
  mockTradeRpc(t, s, { tradeIdOverride: computed => `0X${computed}` });
  await assert.rejects(runTrades({ ...s, run: 'r', requireSignedRegistry: false }), error => error?.code === 'TRADE_ID_MISMATCH');

  // M4: verifySettled refuses receipt with mismatched transactionHash, blockHash, blockNumber, or invalid from.
  const settledBase = structuredClone(prepared);
  for (const trade of settledBase.trades) {
    trade.status = 'funded';
    trade.checks.push('replay: funding the same terms again: reverts TradeIdUsed');
  }
  for (const [name, mutateReceipt] of [
    ['wrong txHash', (_h, r) => ({ ...r, transactionHash: '0x' + 'ee'.repeat(32) })],
    ['wrong blockHash', (_h, r) => ({ ...r, blockHash: '0x' + 'ee'.repeat(32) })],
    ['wrong blockNumber', (_h, r) => ({ ...r, blockNumber: '0x9' })],
    ['invalid from', (_h, r) => ({ ...r, from: 'not-addr' })],
  ]) {
    await writeFile(s.statePath, JSON.stringify(settledBase));
    mockTradeRpc(t, s, {
      nativeState: trade => (trade.label === 'release' ? 'released' : 'refunded'),
      receiptOverride: mutateReceipt,
    });
    await assert.rejects(
      runTrades({ ...s, run: 'r', requireSignedRegistry: false }),
      error => error?.code === 'SETTLEMENT_RECEIPT_MISSING',
      name,
    );
  }

  // L10: balanceCheck handles non-string tx.from/tx.to in full.transactions without throwing TypeError.
  await writeFile(s.statePath, JSON.stringify(settledBase));
  mockTradeRpc(t, s, {
    nativeState: trade => (trade.label === 'release' ? 'released' : 'refunded'),
    balanceReply: () => '0x0', // delta = 0 !== amount, triggers full.transactions scan
    fullBlockOverride: () => ({
      number: '0x2',
      hash: '0x' + '22'.repeat(32),
      transactions: [
        { hash: '0x' + 'aa'.repeat(32), from: 123, to: null },
        { hash: '0x' + 'bb'.repeat(32), from: s.buyer, to: s.seller },
      ],
    }),
  });
  const inconclusive = await runTrades({ ...s, run: 'r', requireSignedRegistry: false });
  assert.ok(inconclusive.state.trades[0].checks.some(c => c.startsWith('balance check inconclusive:')));

  // M4: canonicalBlocks refuses receipt with mismatched transactionHash OR mismatched header.number and preserves prior blockHash.
  const terminalState = structuredClone(prepared);
  const originalBlockHash = '0x' + '11'.repeat(32);
  for (const trade of terminalState.trades) {
    trade.status = trade.label === 'release' ? 'released' : 'refunded';
    trade.fund = { tx: '0x' + trade.tradeId, block: '2', blockHash: originalBlockHash };
    trade.settle = { kind: trade.label, tx: '0x' + trade.tradeId, block: '2', blockHash: originalBlockHash };
  }
  await writeFile(s.statePath, JSON.stringify(terminalState));
  mockTradeRpc(t, s, {
    nativeState: trade => trade.status,
    receiptOverride: (_h, r) => ({ ...r, transactionHash: '0x' + 'ff'.repeat(32), blockHash: '0x' + '99'.repeat(32) }),
  });
  const lyingReceipt = await runTrades({ ...s, run: 'r', requireSignedRegistry: false });
  assert.equal(lyingReceipt.state.finality.allFinalized, false);
  assert.equal(lyingReceipt.state.trades[0].settle.blockHash, originalBlockHash, 'lying receipt must not overwrite recorded blockHash');

  const mismatchedHeaderState = structuredClone(terminalState);
  for (const trade of mismatchedHeaderState.trades) {
    trade.fund.block = '1';
    trade.settle.block = '1';
  }
  await writeFile(s.statePath, JSON.stringify(mismatchedHeaderState));
  mockTradeRpc(t, s, {
    nativeState: trade => trade.status,
    receiptOverride: (_h, r) => ({ ...r, blockNumber: '0x1' }),
    blockOverride: (tag, b) => (tag === '0x1' ? { ...b, number: '0x3' } : b),
  });
  const mismatchedHeaderNum = await runTrades({ ...s, run: 'r', requireSignedRegistry: false });
  assert.equal(mismatchedHeaderNum.state.finality.allFinalized, false);

  // L3: malformed eth_getBalance hex, malformed log entry, and block 0 settlement all fail closed with OBSERVATION_REJECTED.
  await writeFile(s.statePath, JSON.stringify(settledBase));
  mockTradeRpc(t, s, {
    nativeState: trade => (trade.label === 'release' ? 'released' : 'refunded'),
    balanceReply: '0X10',
  });
  await assert.rejects(runTrades({ ...s, run: 'r', requireSignedRegistry: false }), error => error?.code === 'OBSERVATION_REJECTED');

  await writeFile(s.statePath, JSON.stringify(settledBase));
  mockTradeRpc(t, s, {
    nativeState: trade => (trade.label === 'release' ? 'released' : 'refunded'),
    logsOverride: () => [{ topics: null, data: '0x', blockNumber: '0x2', blockHash: '0x' + '22'.repeat(32), transactionHash: '0x' + 'aa'.repeat(32) }],
  });
  await assert.rejects(runTrades({ ...s, run: 'r', requireSignedRegistry: false }), error => error?.code === 'OBSERVATION_REJECTED');

  await writeFile(s.statePath, JSON.stringify(settledBase));
  mockTradeRpc(t, s, {
    nativeState: trade => (trade.label === 'release' ? 'released' : 'refunded'),
    eventBlockNum: '0x0',
  });
  await assert.rejects(runTrades({ ...s, run: 'r', requireSignedRegistry: false }), error => error?.code === 'OBSERVATION_REJECTED');
});

test('trade: acquireStateLock release leaves symlink replacement untouched (non-vacuous), CLI refuses non-decimal/uint256 --amount-wei, and keys wipe on early failure', async t => {
  const dir = await mkdtemp(resolve(tmpdir(), 'p2p-trade-lock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = resolve(dir, 'run.json');
  const lock = await acquireStateLock(statePath);
  const target = resolve(dir, 'target.txt');
  const lockContent = await readFile(lock.lockPath, 'utf8');
  await writeFile(target, lockContent);
  await rm(lock.lockPath);
  await symlink(target, lock.lockPath);
  await lock.release();
  // Non-vacuous check: both the symlink itself AND the target file must remain intact.
  assert.equal((await lstat(lock.lockPath)).isSymbolicLink(), true);
  assert.equal(await readFile(target, 'utf8'), lockContent);

  for (const badAmt of ['0', '-10', '0x10', '1.5', 'abc', (1n << 256n).toString()]) {
    const res = runCli('trade.mjs', ['--run', 'r', `--amount-wei=${badAmt}`], { cwd: dir });
    assert.equal(res.status, 1, badAmt);
    assert.deepEqual(JSON.parse(res.stderr), { ok: false, code: 'AMOUNT_INVALID' }, badAmt);
  }

  // Verify both sellerKey and buyerKey buffers are zeroed on early pre-loop failure (BUYER_EQUALS_SELLER).
  const s = await makeTradeFixture(t);
  mockTradeRpc(t, s);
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
  assert.ok(wipedSellerBuffers >= 2, `expected both key buffers zeroed, got ${wipedSellerBuffers}`);
});
