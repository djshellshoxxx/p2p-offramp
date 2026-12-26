import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { generateKeyPairSync, sign } from 'node:crypto';
import {
  DEPLOYMENT_ARCHIVE_FORMAT,
  canonicalJsonSha256,
  createTrustedRegistryAnchor,
  extractDeploymentFingerprints,
  verifyDeploymentArchive,
  verifyRecoveryBinding,
  verifyRegistryContinuity,
} from '../index.ts';
import { canonical, encode, sha } from './lib/release-fixture.mjs';

const rawEvmAbi = new Uint8Array(readFileSync(new URL('../../../contracts/evm/abi/BasicEscrow.json', import.meta.url)));
const rawSolanaIdl = new Uint8Array(readFileSync(new URL('../../../contracts/solana/idl/basic_escrow.json', import.meta.url)));
const solanaIdlObj = JSON.parse(new TextDecoder().decode(rawSolanaIdl));

const SEPOLIA_GENESIS = '0x25a5cc106eea7138acab33231d7160d69cb777ee0c2c553fcddf5138993e6dd9';
const SOLANA_GENESIS = '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY';
const SELLER_EVM = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const BUYER_EVM = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const THIRD_EVM = '0xcccccccccccccccccccccccccccccccccccccccc';
const ESCROW_EVM_1 = '0x1111111111111111111111111111111111111111';
const ESCROW_EVM_2 = '0x2222222222222222222222222222222222222222';
const SELLER_SOL = '3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy1111111111';
const BUYER_SOL = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const THIRD_SOL = 'BPFLoaderUpgradeab1e11111111111111111111111';

function makeKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const exported = publicKey.export({ format: 'jwk' });
  const key = { kty: 'EC', crv: 'P-256', x: exported.x, y: exported.y, key_ops: ['verify'], ext: true };
  const keyId = sha(encode(canonical({ crv: key.crv, kty: key.kty, x: key.x, y: key.y })));
  return { privateKey, key, keyId };
}

function buildSignedArchive({
  signer = makeKeyPair(),
  channel = 'sepolia-testnet',
  sequence = 1,
  epoch = 1,
  createdAt = 10_000,
  expiresAt = 20_000,
  predecessorDigest = null,
  releaseId = `rel-${sequence}`,
  registryPath = 'registry/testnet/sepolia.registry.json',
  networks,
  artifacts,
}) {
  const registryObj = { version: 1, releaseId, networks };
  const registryBytes = encode(canonical(registryObj));
  const assetMap = new Map([[registryPath, registryBytes]]);
  for (const art of artifacts) {
    if (!assetMap.has(art.path)) assetMap.set(art.path, art.bytes);
  }
  const manifestAssets = [...assetMap.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, bytes]) => ({ path, bytes: bytes.length, sha256: sha(bytes) }));

  const manifest = {
    format: 'p2p-offramp-release',
    version: 1,
    channel,
    sequence,
    releaseId,
    sourceCommit: '1'.repeat(40),
    buildRecipeDigest: '2'.repeat(64),
    lockfileDigest: '3'.repeat(64),
    sbomDigest: '4'.repeat(64),
    createdAt,
    expiresAt,
    minStorageSchema: 1,
    maxStorageSchema: 1,
    assets: manifestAssets,
    deployments: [],
    predecessorDigest,
  };
  const manifestBytes = encode(canonical(manifest));
  const manifestEnvelope = {
    v: 1,
    keyId: signer.keyId,
    alg: 'ES256-P1363',
    manifestSha256: sha(manifestBytes),
    signature: sign(
      'sha256',
      Buffer.concat([Buffer.from('p2p-offramp/release/v1\n'), Buffer.from(manifestBytes)]),
      { key: signer.privateKey, dsaEncoding: 'ieee-p1363' },
    ).toString('base64url'),
  };
  const archive = {
    format: DEPLOYMENT_ARCHIVE_FORMAT,
    epoch,
    manifestBytes,
    manifestEnvelope,
    registryPath,
    registryBytes,
    artifacts,
  };
  const trustRoot = {
    pinnedKeyId: signer.keyId,
    trustedKeys: [signer.key],
    expectedChannel: channel,
  };
  return { signer, manifest, manifestBytes, manifestEnvelope, registryBytes, archive, trustRoot };
}

function evmNetwork(deployments) {
  return {
    id: 'sepolia',
    chain: 'evm',
    chainIdentity: '11155111',
    genesisHash: SEPOLIA_GENESIS,
    endpoints: [{ id: 'rpc-1', url: 'https://rpc.example.invalid/' }],
    finality: { kind: 'evm-finalized-tag' },
    assets: [{ id: 'native', kind: 'native', address: null, decimals: 18, transferPolicy: 'exact-transfer' }],
    deployments,
    environment: 'testnet',
  };
}

function solanaNetwork(deployments) {
  return {
    id: 'solana-localnet',
    chain: 'solana',
    chainIdentity: SOLANA_GENESIS,
    genesisHash: SOLANA_GENESIS,
    endpoints: [{ id: 'sol-1', url: 'http://127.0.0.1:8899/' }],
    finality: { kind: 'solana-commitment', commitment: 'finalized' },
    assets: [{ id: 'sol', kind: 'native', address: null, decimals: 9, transferPolicy: 'exact-transfer' }],
    deployments,
    environment: 'local',
  };
}

test('D2 boundary: fails closed with KEY_UNPINNED whenever trust root or pinned key is absent', async () => {
  const dep = {
    id: 'escrow-sepolia-v1',
    address: ESCROW_EVM_1,
    protocolVersion: 1,
    artifactSha256: sha(rawEvmAbi),
    runtime: { kind: 'evm-code', keccak256: 'a'.repeat(64), upgradeable: false },
    supportedAssetIds: ['native'],
  };
  const { archive, signer } = buildSignedArchive({
    networks: [evmNetwork([dep])],
    artifacts: [{ path: 'contracts/evm/abi/BasicEscrow.json', networkId: 'sepolia', deploymentId: 'escrow-sepolia-v1', bytes: rawEvmAbi }],
  });

  for (const unpinned of [
    null,
    undefined,
    { pinnedKeyId: null, trustedKeys: [signer.key], expectedChannel: 'sepolia-testnet' },
    { pinnedKeyId: signer.keyId, trustedKeys: [], expectedChannel: 'sepolia-testnet' },
  ]) {
    const res = await verifyDeploymentArchive(archive, unpinned, { nowSeconds: () => 15_000 });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'KEY_UNPINNED');
  }

  // Wrong pinned key fails with KEY_UNTRUSTED.
  const other = makeKeyPair();
  const untrusted = await verifyDeploymentArchive(
    archive,
    { pinnedKeyId: other.keyId, trustedKeys: [signer.key, other.key], expectedChannel: 'sepolia-testnet' },
    { nowSeconds: () => 15_000 },
  );
  assert.equal(untrusted.ok, false);
  assert.equal(untrusted.error.code, 'KEY_UNTRUSTED');
});

test('verifies offline immutable EVM & Solana archives, shared D3 Option A ABI paths, and historical-offline mode', async () => {
  const dep1 = {
    id: 'escrow-sepolia-v1',
    address: ESCROW_EVM_1,
    protocolVersion: 1,
    artifactSha256: sha(rawEvmAbi),
    runtime: { kind: 'evm-code', keccak256: 'a'.repeat(64), upgradeable: false },
    supportedAssetIds: ['native'],
  };
  const dep2 = {
    id: 'escrow-sepolia-v2',
    address: ESCROW_EVM_2,
    protocolVersion: 1,
    artifactSha256: sha(rawEvmAbi),
    runtime: { kind: 'evm-code', keccak256: 'b'.repeat(64), upgradeable: false },
    supportedAssetIds: ['native'],
  };
  const built = buildSignedArchive({
    networks: [evmNetwork([dep1, dep2])],
    artifacts: [
      { path: 'contracts/evm/abi/BasicEscrow.json', networkId: 'sepolia', deploymentId: 'escrow-sepolia-v1', bytes: rawEvmAbi },
      { path: 'contracts/evm/abi/BasicEscrow.json', networkId: 'sepolia', deploymentId: 'escrow-sepolia-v2', bytes: rawEvmAbi },
    ],
  });

  const current = await verifyDeploymentArchive(built.archive, built.trustRoot, { nowSeconds: () => 15_000 });
  assert.equal(current.ok, true, JSON.stringify(current));
  assert.equal(current.value.offlineVerified, true);
  assert.equal(current.value.releaseEnabled, false);
  assert.equal(current.value.historicalOnly, false);
  assert.equal(current.value.deployments.length, 2);
  assert.equal(current.value.verifiedArtifacts.length, 2);

  // Confirm expectedArchiveSha256 binds exact offline bundle digest.
  const bound = await verifyDeploymentArchive(
    { ...built.archive, expectedArchiveSha256: current.value.archiveSha256 },
    built.trustRoot,
    { nowSeconds: () => 15_000 },
  );
  assert.equal(bound.ok, true);

  const wrongArchiveDigest = await verifyDeploymentArchive(
    { ...built.archive, expectedArchiveSha256: '0'.repeat(64) },
    built.trustRoot,
    { nowSeconds: () => 15_000 },
  );
  assert.equal(wrongArchiveDigest.ok, false);
  assert.equal(wrongArchiveDigest.error.code, 'ARCHIVE_DIGEST_MISMATCH');

  // Expired manifest refuses in 'current' mode, succeeds in 'historical-offline' mode with historicalOnly: true.
  const expired = await verifyDeploymentArchive(built.archive, built.trustRoot, { mode: 'current', nowSeconds: () => 25_000 });
  assert.equal(expired.ok, false);
  assert.equal(expired.error.code, 'MANIFEST_EXPIRED');

  const historical = await verifyDeploymentArchive(built.archive, built.trustRoot, { mode: 'historical-offline' });
  assert.equal(historical.ok, true);
  assert.equal(historical.value.historicalOnly, true);
  assert.equal(historical.value.releaseEnabled, false);

  // Solana archive verification.
  const solDep = {
    id: 'solana-escrow-v1',
    address: solanaIdlObj.address,
    protocolVersion: 1,
    artifactSha256: sha(rawSolanaIdl),
    runtime: { kind: 'solana-program', programDataSha256: 'c'.repeat(64), upgradeAuthority: null },
    supportedAssetIds: ['sol'],
  };
  const solBuilt = buildSignedArchive({
    channel: 'solana-localnet',
    registryPath: 'registry/localnet/solana.registry.json',
    networks: [solanaNetwork([solDep])],
    artifacts: [{ path: 'contracts/solana/idl/basic_escrow.json', networkId: 'solana-localnet', deploymentId: 'solana-escrow-v1', bytes: rawSolanaIdl }],
  });
  const solVerified = await verifyDeploymentArchive(solBuilt.archive, solBuilt.trustRoot, { nowSeconds: () => 15_000 });
  assert.equal(solVerified.ok, true, JSON.stringify(solVerified));
  assert.equal(solVerified.value.deployments[0].chain, 'solana');
  assert.equal(solVerified.value.verifiedArtifacts[0].identity.programAddress, solanaIdlObj.address);
});

test('detects rollback attacks (sequence regression, epoch regression, timestamp regression, same-sequence equivocation, broken predecessor)', async () => {
  const signer = makeKeyPair();
  const dep1 = {
    id: 'escrow-sepolia-v1',
    address: ESCROW_EVM_1,
    protocolVersion: 1,
    artifactSha256: sha(rawEvmAbi),
    runtime: { kind: 'evm-code', keccak256: 'a'.repeat(64), upgradeable: false },
    supportedAssetIds: ['native'],
  };
  const v2 = buildSignedArchive({
    signer,
    sequence: 2,
    epoch: 2,
    createdAt: 20_000,
    expiresAt: 30_000,
    networks: [evmNetwork([dep1])],
    artifacts: [{ path: 'contracts/evm/abi/BasicEscrow.json', networkId: 'sepolia', deploymentId: 'escrow-sepolia-v1', bytes: rawEvmAbi }],
  });
  const verifiedV2 = await verifyDeploymentArchive(v2.archive, v2.trustRoot, { nowSeconds: () => 25_000 });
  assert.equal(verifiedV2.ok, true);
  const anchor = createTrustedRegistryAnchor(verifiedV2.value);

  // Idempotent repeat of exact same v2 archive passes.
  const idempotent = await verifyDeploymentArchive(v2.archive, v2.trustRoot, { nowSeconds: () => 25_000, previousAnchor: anchor });
  assert.equal(idempotent.ok, true);
  assert.equal(idempotent.value.continuity.isIdempotentRepeat, true);

  // Older sequence rollback refused.
  const v1Rollback = buildSignedArchive({
    signer,
    sequence: 1,
    epoch: 2,
    createdAt: 20_000,
    expiresAt: 30_000,
    networks: [evmNetwork([dep1])],
    artifacts: [{ path: 'contracts/evm/abi/BasicEscrow.json', networkId: 'sepolia', deploymentId: 'escrow-sepolia-v1', bytes: rawEvmAbi }],
  });
  const resSeqRollback = await verifyDeploymentArchive(v1Rollback.archive, v1Rollback.trustRoot, { nowSeconds: () => 25_000, previousAnchor: anchor });
  assert.equal(resSeqRollback.ok, false);
  assert.equal(resSeqRollback.error.code, 'ROLLBACK_DETECTED');

  // Epoch regression refused even with higher sequence.
  const v3EpochRollback = buildSignedArchive({
    signer,
    sequence: 3,
    epoch: 1,
    createdAt: 21_000,
    expiresAt: 31_000,
    networks: [evmNetwork([dep1])],
    artifacts: [{ path: 'contracts/evm/abi/BasicEscrow.json', networkId: 'sepolia', deploymentId: 'escrow-sepolia-v1', bytes: rawEvmAbi }],
  });
  const resEpochRollback = await verifyDeploymentArchive(v3EpochRollback.archive, v3EpochRollback.trustRoot, { nowSeconds: () => 25_000, previousAnchor: anchor });
  assert.equal(resEpochRollback.ok, false);
  assert.equal(resEpochRollback.error.code, 'ROLLBACK_DETECTED');

  // Timestamp regression refused even with higher sequence & epoch.
  const v3TimeRollback = buildSignedArchive({
    signer,
    sequence: 3,
    epoch: 3,
    createdAt: 19_999,
    expiresAt: 31_000,
    networks: [evmNetwork([dep1])],
    artifacts: [{ path: 'contracts/evm/abi/BasicEscrow.json', networkId: 'sepolia', deploymentId: 'escrow-sepolia-v1', bytes: rawEvmAbi }],
  });
  const resTimeRollback = await verifyDeploymentArchive(v3TimeRollback.archive, v3TimeRollback.trustRoot, { nowSeconds: () => 25_000, previousAnchor: anchor });
  assert.equal(resTimeRollback.ok, false);
  assert.equal(resTimeRollback.error.code, 'ROLLBACK_DETECTED');

  // Equivocation at same sequence with different manifest digest refused.
  const v2Equiv = buildSignedArchive({
    signer,
    sequence: 2,
    epoch: 2,
    createdAt: 20_000,
    expiresAt: 30_000,
    releaseId: 'rel-2-alt',
    networks: [evmNetwork([dep1])],
    artifacts: [{ path: 'contracts/evm/abi/BasicEscrow.json', networkId: 'sepolia', deploymentId: 'escrow-sepolia-v1', bytes: rawEvmAbi }],
  });
  const resEquiv = await verifyDeploymentArchive(v2Equiv.archive, v2Equiv.trustRoot, { nowSeconds: () => 25_000, previousAnchor: anchor });
  assert.equal(resEquiv.ok, false);
  assert.equal(resEquiv.error.code, 'ROLLBACK_DETECTED');

  // Broken predecessor digest refused; exact predecessor digest passes.
  const v3WrongPred = buildSignedArchive({
    signer,
    sequence: 3,
    epoch: 3,
    createdAt: 21_000,
    expiresAt: 31_000,
    predecessorDigest: '9'.repeat(64),
    networks: [evmNetwork([dep1])],
    artifacts: [{ path: 'contracts/evm/abi/BasicEscrow.json', networkId: 'sepolia', deploymentId: 'escrow-sepolia-v1', bytes: rawEvmAbi }],
  });
  const resWrongPred = await verifyDeploymentArchive(v3WrongPred.archive, v3WrongPred.trustRoot, { nowSeconds: () => 25_000, previousAnchor: anchor });
  assert.equal(resWrongPred.ok, false);
  assert.equal(resWrongPred.error.code, 'ROLLBACK_DETECTED');

  const v3Chained = buildSignedArchive({
    signer,
    sequence: 3,
    epoch: 3,
    createdAt: 21_000,
    expiresAt: 31_000,
    predecessorDigest: anchor.manifestSha256,
    networks: [evmNetwork([dep1])],
    artifacts: [{ path: 'contracts/evm/abi/BasicEscrow.json', networkId: 'sepolia', deploymentId: 'escrow-sepolia-v1', bytes: rawEvmAbi }],
  });
  const resChained = await verifyDeploymentArchive(v3Chained.archive, v3Chained.trustRoot, {
    nowSeconds: () => 25_000,
    previousAnchor: anchor,
    requirePredecessorDigest: true,
  });
  assert.equal(resChained.ok, true);
  assert.equal(resChained.value.continuity.d3ContinuityVerified, true);
});

test('D3 substitution & rebinding detection refuses address rebinding, runtime/artifact mutation, address reuse, chain mutation, and dropped deployments', () => {
  const fp1 = {
    chain: 'evm',
    networkId: 'sepolia',
    chainIdentity: '11155111',
    genesisHash: SEPOLIA_GENESIS,
    deploymentId: 'escrow-sepolia-v1',
    address: ESCROW_EVM_1,
    protocolVersion: 1,
    runtimeKind: 'evm-code',
    runtimeDigest: 'a'.repeat(64),
    artifactSha256: sha(rawEvmAbi),
  };
  const anchor = {
    channel: 'sepolia-testnet',
    keyId: '1'.repeat(64),
    sequence: 1,
    epoch: 1,
    createdAt: 1000,
    manifestSha256: '2'.repeat(64),
    registrySha256: '3'.repeat(64),
    deployments: [fp1],
  };
  const baseCandidate = {
    channel: 'sepolia-testnet',
    sequence: 2,
    epoch: 2,
    createdAt: 2000,
    manifestSha256: '4'.repeat(64),
    registrySha256: '5'.repeat(64),
    predecessorDigest: '2'.repeat(64),
    deployments: [fp1],
  };

  // Valid additive D3 evolution (keeps fp1, adds new deploymentId at new address).
  const fp2 = { ...fp1, deploymentId: 'escrow-sepolia-v2', address: ESCROW_EVM_2, runtimeDigest: 'b'.repeat(64) };
  const added = verifyRegistryContinuity(anchor, { ...baseCandidate, deployments: [fp1, fp2] });
  assert.equal(added.ok, true);
  assert.deepEqual([...added.value.newlyAddedDeploymentIds], ['sepolia/escrow-sepolia-v2']);
  assert.equal(added.value.preservedDeploymentCount, 1);

  // Rebinding deploymentId to another address.
  const reboundAddr = verifyRegistryContinuity(anchor, { ...baseCandidate, deployments: [{ ...fp1, address: ESCROW_EVM_2 }] });
  assert.equal(reboundAddr.ok, false);
  assert.equal(reboundAddr.error.code, 'DEPLOYMENT_ID_REBOUND');

  // Rebinding deploymentId to another runtime bytecode hash.
  const reboundRuntime = verifyRegistryContinuity(anchor, { ...baseCandidate, deployments: [{ ...fp1, runtimeDigest: 'f'.repeat(64) }] });
  assert.equal(reboundRuntime.ok, false);
  assert.equal(reboundRuntime.error.code, 'DEPLOYMENT_ID_REBOUND');

  // Rebinding deploymentId to another ABI/IDL artifact digest.
  const reboundArtifact = verifyRegistryContinuity(anchor, { ...baseCandidate, deployments: [{ ...fp1, artifactSha256: 'e'.repeat(64) }] });
  assert.equal(reboundArtifact.ok, false);
  assert.equal(reboundArtifact.error.code, 'DEPLOYMENT_ID_REBOUND');

  // Reusing an existing contract address under a different deploymentId.
  const reusedAddr = verifyRegistryContinuity(anchor, {
    ...baseCandidate,
    deployments: [fp1, { ...fp1, deploymentId: 'escrow-sepolia-v2' }],
  });
  assert.equal(reusedAddr.ok, false);
  assert.equal(reusedAddr.error.code, 'DEPLOYMENT_ADDRESS_REUSED');

  // Silently dropping a previously signed deployment.
  const dropped = verifyRegistryContinuity(anchor, { ...baseCandidate, deployments: [fp2] });
  assert.equal(dropped.ok, false);
  assert.equal(dropped.error.code, 'DEPLOYMENT_DROPPED');

  // Mutating chain genesis hash / chain identity.
  const mutatedGenesis = verifyRegistryContinuity(anchor, {
    ...baseCandidate,
    deployments: [{ ...fp1, genesisHash: `0x${'9'.repeat(64)}` }],
  });
  assert.equal(mutatedGenesis.ok, false);
  assert.equal(mutatedGenesis.error.code, 'CHAIN_IDENTITY_MUTATED');
});

test('verifyRecoveryBinding enforces strict original wallet, role, chain, genesis, and deployment binding and refuses cross-chain/cross-deployment replay', async () => {
  const evmDep = {
    id: 'escrow-sepolia-v1',
    address: ESCROW_EVM_1,
    protocolVersion: 1,
    artifactSha256: sha(rawEvmAbi),
    runtime: { kind: 'evm-code', keccak256: 'a'.repeat(64), upgradeable: false },
    supportedAssetIds: ['native'],
  };
  const solDep = {
    id: 'solana-escrow-v1',
    address: solanaIdlObj.address,
    protocolVersion: 1,
    artifactSha256: sha(rawSolanaIdl),
    runtime: { kind: 'solana-program', programDataSha256: 'c'.repeat(64), upgradeAuthority: null },
    supportedAssetIds: ['sol'],
  };
  const multi = buildSignedArchive({
    channel: 'multi-test',
    networks: [evmNetwork([evmDep]), solanaNetwork([solDep])],
    artifacts: [
      { path: 'contracts/evm/abi/BasicEscrow.json', networkId: 'sepolia', deploymentId: 'escrow-sepolia-v1', bytes: rawEvmAbi },
      { path: 'contracts/solana/idl/basic_escrow.json', networkId: 'solana-localnet', deploymentId: 'solana-escrow-v1', bytes: rawSolanaIdl },
    ],
  });
  const verified = await verifyDeploymentArchive(multi.archive, multi.trustRoot, { nowSeconds: () => 15_000 });
  assert.equal(verified.ok, true);
  assert.equal(extractDeploymentFingerprints(verified.value.registry).length, 2);

  const validEvmRecord = {
    binding: { chain: 'evm', networkId: 'sepolia', deploymentId: 'escrow-sepolia-v1', tradeId: 'd'.repeat(64) },
    expectedChain: 'evm',
    expectedChainIdentity: '11155111',
    expectedGenesisHash: SEPOLIA_GENESIS,
    expectedDeploymentAddress: ESCROW_EVM_1,
    walletAddress: SELLER_EVM,
    sellerAddress: SELLER_EVM,
    buyerAddress: BUYER_EVM,
    expectedRole: 'seller',
    expectedRuntimeDigest: 'a'.repeat(64),
    expectedArtifactSha256: sha(rawEvmAbi),
  };
  const okEvm = verifyRecoveryBinding(verified.value, validEvmRecord);
  assert.equal(okEvm.ok, true);
  assert.equal(okEvm.value.matchedRole, 'seller');
  assert.equal(okEvm.value.originalDeploymentBound, true);
  assert.equal(okEvm.value.releaseEnabled, false);

  const validSolRecord = {
    binding: { chain: 'solana', networkId: 'solana-localnet', deploymentId: 'solana-escrow-v1', tradeId: 'e'.repeat(64) },
    expectedChain: 'solana',
    expectedChainIdentity: SOLANA_GENESIS,
    expectedGenesisHash: SOLANA_GENESIS,
    expectedDeploymentAddress: solanaIdlObj.address,
    walletAddress: BUYER_SOL,
    sellerAddress: SELLER_SOL,
    buyerAddress: BUYER_SOL,
    expectedRole: 'buyer',
    expectedRuntimeDigest: 'c'.repeat(64),
    expectedArtifactSha256: sha(rawSolanaIdl),
  };
  const okSol = verifyRecoveryBinding(verified.value, validSolRecord);
  assert.equal(okSol.ok, true);
  assert.equal(okSol.value.matchedRole, 'buyer');

  // Attack cases: cross-chain, cross-deployment, wrong genesis, wrong runtime, wrong wallet, wrong role.
  const attacks = [
    { ...validEvmRecord, expectedChain: 'solana' },
    { ...validEvmRecord, binding: { ...validEvmRecord.binding, deploymentId: 'escrow-sepolia-v2' } },
    { ...validEvmRecord, expectedDeploymentAddress: ESCROW_EVM_2 },
    { ...validEvmRecord, expectedGenesisHash: `0x${'0'.repeat(64)}` },
    { ...validEvmRecord, expectedRuntimeDigest: 'f'.repeat(64) },
    { ...validEvmRecord, walletAddress: THIRD_EVM },
    { ...validEvmRecord, expectedRole: 'buyer' },
    { ...validEvmRecord, buyerAddress: SELLER_EVM },
    { ...validSolRecord, walletAddress: SELLER_EVM },
    { ...validSolRecord, walletAddress: THIRD_SOL },
  ];
  for (const attack of attacks) {
    const res = verifyRecoveryBinding(verified.value, attack);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'RECOVERY_BINDING_MISMATCH');
  }

  // Also ensure canonicalJsonSha256 helper agrees with archiveSha256 structure.
  assert.match(verified.value.archiveSha256, /^[0-9a-f]{64}$/);
  assert.equal((await canonicalJsonSha256({ a: 1 })).ok, true);
});

test('signed archive containing a backdoored ABI or IDL still fails closed with ARTIFACT_IDENTITY_INVALID', async () => {
  const backdoorAbi = JSON.parse(new TextDecoder().decode(rawEvmAbi));
  backdoorAbi.push({ type: 'function', name: 'upgradeTo', inputs: [{ name: 'impl', type: 'address', internalType: 'address' }], outputs: [], stateMutability: 'nonpayable' });
  const backdoorBytes = encode(JSON.stringify(backdoorAbi));
  const dep = {
    id: 'escrow-sepolia-v1',
    address: ESCROW_EVM_1,
    protocolVersion: 1,
    artifactSha256: sha(backdoorBytes),
    runtime: { kind: 'evm-code', keccak256: 'a'.repeat(64), upgradeable: false },
    supportedAssetIds: ['native'],
  };
  const built = buildSignedArchive({
    networks: [evmNetwork([dep])],
    artifacts: [{ path: 'contracts/evm/abi/BasicEscrow.json', networkId: 'sepolia', deploymentId: 'escrow-sepolia-v1', bytes: backdoorBytes }],
  });
  const res = await verifyDeploymentArchive(built.archive, built.trustRoot, { nowSeconds: () => 15_000 });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'ARTIFACT_IDENTITY_INVALID');
});
