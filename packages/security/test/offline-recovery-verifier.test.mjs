import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { generateKeyPairSync, sign } from 'node:crypto';
import {
  DEPLOYMENT_ARCHIVE_FORMAT,
  OFFLINE_RECOVERY_BUNDLE_FORMAT,
  OFFLINE_RECOVERY_REPORT_FORMAT,
  computeArtifactDigests,
  createTrustedRegistryAnchor,
  verifyDeploymentArchive,
  verifyOfflineRecoveryBundle,
} from '../index.ts';
import {
  encodeCapabilities,
  encodePrivateAgreement,
  encodeSolanaTerms,
} from '../../domain/index.ts';
import {
  canonicalEnvelopeBytes,
  encodeBackup,
  encodeBase64url,
} from '../../schemas/index.ts';
import { canonical, encode, sha } from './lib/release-fixture.mjs';

const rawEvmAbi = new Uint8Array(readFileSync(new URL('../../../contracts/evm/abi/BasicEscrow.json', import.meta.url)));
const rawSolanaIdl = new Uint8Array(readFileSync(new URL('../../../contracts/solana/idl/basic_escrow.json', import.meta.url)));
const solanaIdlObj = JSON.parse(new TextDecoder().decode(rawSolanaIdl));

const SEPOLIA_GENESIS = '0x25a5cc106eea7138acab33231d7160d69cb777ee0c2c553fcddf5138993e6dd9';
const SOLANA_GENESIS = '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY';
const ESCROW_EVM = '0x1111111111111111111111111111111111111111';
const SELLER_EVM = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const BUYER_EVM = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const THIRD_EVM = '0xcccccccccccccccccccccccccccccccccccccccc';
const SELLER_SOL = '3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy1111111111';
const BUYER_SOL = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const THIRD_SOL = 'BPFLoaderUpgradeab1e11111111111111111111111';
const INTENT_ID = encodeBase64url(new Uint8Array(32).fill(7));

function makeSigner() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const exported = publicKey.export({ format: 'jwk' });
  const key = { kty: 'EC', crv: 'P-256', x: exported.x, y: exported.y, key_ops: ['verify'], ext: true };
  const keyId = sha(encode(canonical({ crv: key.crv, kty: key.kty, x: key.x, y: key.y })));
  return { privateKey, key, keyId };
}

function makeSignedArchive({ signer = makeSigner(), channel, sequence = 1, epoch = 1, createdAt = 10_000, expiresAt = 20_000, registryPath, networks, artifacts, releaseId = `rel-${sequence}` }) {
  const registryBytes = encode(canonical({ version: 1, releaseId, networks }));
  const assetMap = new Map([[registryPath, registryBytes]]);
  for (const art of artifacts) assetMap.set(art.path, art.bytes);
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
    predecessorDigest: null,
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
  return {
    signer,
    archive: {
      format: DEPLOYMENT_ARCHIVE_FORMAT,
      epoch,
      manifestBytes,
      manifestEnvelope,
      registryPath,
      registryBytes,
      artifacts,
    },
    trustRoot: { pinnedKeyId: signer.keyId, trustedKeys: [signer.key], expectedChannel: channel },
  };
}

function makeBackupAndReceipt(revision = 5) {
  const envelope = {
    format: 'p2p-offramp-vault',
    version: 1,
    profileId: 'a'.repeat(32),
    keyId: 'b'.repeat(32),
    revision,
    wrappedKey: {
      kdf: 'PBKDF2-SHA256',
      iterations: 600000,
      salt: encodeBase64url(new Uint8Array(32).fill(1)),
      cipher: 'AES-256-GCM',
      nonce: encodeBase64url(new Uint8Array(12).fill(2)),
      ciphertext: encodeBase64url(new Uint8Array(48).fill(3)),
    },
    snapshot: {
      nonce: encodeBase64url(new Uint8Array(12).fill(4)),
      ciphertext: encodeBase64url(new Uint8Array(4112).fill(5)),
    },
  };
  const envelopeSha256 = sha(canonicalEnvelopeBytes(envelope));
  const backupBytes = encodeBackup({ format: 'p2p-offramp-backup', version: 1, envelope, checksum: envelopeSha256 });
  const backupSha256 = sha(backupBytes);
  const backupReceipt = {
    profileId: envelope.profileId,
    revision: envelope.revision,
    scope: 'complete-profile-v1',
    envelopeSha256,
    backupSha256,
  };
  return { backupBytes, backupReceipt, envelope };
}

function makeSolanaRecoveryFixture() {
  const signer = makeSigner();
  const dep = {
    id: 'solana-escrow-v1',
    address: solanaIdlObj.address,
    protocolVersion: 1,
    artifactSha256: sha(rawSolanaIdl),
    runtime: { kind: 'solana-program', programDataSha256: 'c'.repeat(64), upgradeAuthority: null },
    supportedAssetIds: ['sol'],
  };
  const network = {
    id: 'solana-localnet',
    chain: 'solana',
    chainIdentity: SOLANA_GENESIS,
    genesisHash: SOLANA_GENESIS,
    endpoints: [{ id: 'local', url: 'http://127.0.0.1:8899/' }],
    finality: { kind: 'solana-commitment', commitment: 'finalized' },
    assets: [{ id: 'sol', kind: 'native', address: null, decimals: 9, transferPolicy: 'exact-transfer' }],
    deployments: [dep],
    environment: 'local',
  };
  const signed = makeSignedArchive({
    signer,
    channel: 'solana-localnet',
    registryPath: 'registry/localnet/solana.registry.json',
    networks: [network],
    artifacts: [{ path: 'contracts/solana/idl/basic_escrow.json', networkId: 'solana-localnet', deploymentId: 'solana-escrow-v1', bytes: rawSolanaIdl }],
  });

  const privateAgreement = {
    v: 1,
    orderId: '1'.repeat(64),
    revision: '1',
    fiatCurrency: 'USD',
    fiatMinorUnits: '10000',
    fiatScale: 2,
    paymentInstructions: 'Bank transfer ref #42',
    capabilities: [],
    agreementSalt: '9'.repeat(64),
  };
  const privateAgreementHash = sha(encodePrivateAgreement(privateAgreement));
  const capabilitiesHash = sha(encodeCapabilities(privateAgreement.capabilities));
  const terms = {
    genesisHash: SOLANA_GENESIS,
    programId: solanaIdlObj.address,
    orderId: privateAgreement.orderId,
    seller: SELLER_SOL,
    buyer: BUYER_SOL,
    assetKind: 'native',
    mint: null,
    tokenProgram: null,
    privateAgreementHash,
    capabilitiesHash,
    sellerNonce: '2'.repeat(64),
    revision: privateAgreement.revision,
    amountBaseUnits: '1000000000',
    acceptBeforeSeconds: '1700000000',
    escrowExpirySeconds: '1700003600',
  };
  const termsHash = sha(encodeSolanaTerms(terms));
  const tradeBinding = { chain: 'solana', networkId: 'solana-localnet', deploymentId: 'solana-escrow-v1', tradeId: termsHash };
  const { backupBytes, backupReceipt } = makeBackupAndReceipt(5);
  const recoveryReferencesBytes = encode(JSON.stringify({
    format: 'p2p-offramp/offline-recovery-references/v1',
    authority: 'unverified-offline-reference',
    localSnapshotRevision: 4,
    items: [{
      recordId: 'f'.repeat(32),
      intentId: INTENT_ID,
      binding: tradeBinding,
      account: SELLER_SOL,
      action: 'release',
      storedState: 'finalized',
      chainReference: '1'.repeat(88),
      nonce: null,
    }],
  }));

  const bundle = {
    format: OFFLINE_RECOVERY_BUNDLE_FORMAT,
    bundleVersion: 1,
    protocolVersion: 1,
    deploymentArchive: signed.archive,
    tradeBinding,
    termsHash,
    expectedChainIdentity: SOLANA_GENESIS,
    expectedGenesisHash: SOLANA_GENESIS,
    expectedDeploymentAddress: solanaIdlObj.address,
    expectedRuntimeDigest: 'c'.repeat(64),
    expectedArtifactSha256: sha(rawSolanaIdl),
    walletAddress: SELLER_SOL,
    expectedRole: 'seller',
    terms,
    privateAgreement,
    backupBytes,
    backupReceipt,
    recoveryReferencesBytes,
  };
  return { bundle, trustRoot: signed.trustRoot, signer, network, dep };
}

function makeEvmRecoveryFixture() {
  const signer = makeSigner();
  const dep = {
    id: 'escrow-sepolia-v1',
    address: ESCROW_EVM,
    protocolVersion: 1,
    artifactSha256: sha(rawEvmAbi),
    runtime: { kind: 'evm-code', keccak256: 'a'.repeat(64), upgradeable: false },
    supportedAssetIds: ['native'],
  };
  const network = {
    id: 'sepolia',
    chain: 'evm',
    chainIdentity: '11155111',
    genesisHash: SEPOLIA_GENESIS,
    endpoints: [{ id: 'rpc-1', url: 'https://rpc.example.invalid/' }],
    finality: { kind: 'evm-finalized-tag' },
    assets: [{ id: 'native', kind: 'native', address: null, decimals: 18, transferPolicy: 'exact-transfer' }],
    deployments: [dep],
    environment: 'testnet',
  };
  const signed = makeSignedArchive({
    signer,
    channel: 'sepolia-testnet',
    registryPath: 'registry/testnet/sepolia.registry.json',
    networks: [network],
    artifacts: [{ path: 'contracts/evm/abi/BasicEscrow.json', networkId: 'sepolia', deploymentId: 'escrow-sepolia-v1', bytes: rawEvmAbi }],
  });

  const privateAgreement = {
    v: 1,
    orderId: '3'.repeat(64),
    revision: '1',
    fiatCurrency: 'EUR',
    fiatMinorUnits: '25000',
    fiatScale: 2,
    paymentInstructions: 'SEPA ref #88',
    capabilities: [],
    agreementSalt: '8'.repeat(64),
  };
  const terms = {
    orderId: privateAgreement.orderId,
    revision: privateAgreement.revision,
    networkId: 'sepolia',
    deploymentId: 'escrow-sepolia-v1',
    seller: SELLER_EVM,
    buyer: BUYER_EVM,
    assetKind: 'native',
    asset: `0x${'0'.repeat(40)}`,
    amountBaseUnits: '500000000000000000',
    privateAgreementHash: sha(encodePrivateAgreement(privateAgreement)),
    capabilitiesHash: sha(encodeCapabilities(privateAgreement.capabilities)),
    sellerNonce: '4'.repeat(64),
    acceptBeforeSeconds: '1700000000',
    escrowExpirySeconds: '1700003600',
  };
  const syntheticEvmTradeId = '7'.repeat(64);
  const tradeBinding = { chain: 'evm', networkId: 'sepolia', deploymentId: 'escrow-sepolia-v1', tradeId: syntheticEvmTradeId };
  const { backupBytes, backupReceipt } = makeBackupAndReceipt(3);
  const recoveryReferencesBytes = encode(JSON.stringify({
    format: 'p2p-offramp/offline-recovery-references/v1',
    authority: 'unverified-offline-reference',
    localSnapshotRevision: 3,
    items: [{
      recordId: 'e'.repeat(32),
      intentId: INTENT_ID,
      binding: tradeBinding,
      account: BUYER_EVM,
      action: 'release',
      storedState: 'finalized',
      chainReference: `0x${'5'.repeat(64)}`,
      nonce: '0',
    }],
  }));

  const bundle = {
    format: OFFLINE_RECOVERY_BUNDLE_FORMAT,
    bundleVersion: 1,
    protocolVersion: 1,
    deploymentArchive: signed.archive,
    tradeBinding,
    termsHash: syntheticEvmTradeId,
    expectedChainIdentity: '11155111',
    expectedGenesisHash: SEPOLIA_GENESIS,
    expectedDeploymentAddress: ESCROW_EVM,
    expectedRuntimeDigest: 'a'.repeat(64),
    expectedArtifactSha256: sha(rawEvmAbi),
    walletAddress: BUYER_EVM,
    expectedRole: 'buyer',
    terms,
    privateAgreement,
    backupBytes,
    backupReceipt,
    recoveryReferencesBytes,
  };
  return { bundle, trustRoot: signed.trustRoot, syntheticEvmTradeId };
}

test('verifies complete Solana offline recovery bundle with full auditable report and non-authority warnings', async () => {
  const { bundle, trustRoot } = makeSolanaRecoveryFixture();
  const idlDigests = await computeArtifactDigests(rawSolanaIdl);
  assert.equal(idlDigests.ok, true);

  const report = await verifyOfflineRecoveryBundle(
    { ...bundle, expectedArtifactCanonicalSha256: idlDigests.value.canonicalSha256 },
    trustRoot,
  );
  assert.equal(report.format, OFFLINE_RECOVERY_REPORT_FORMAT);
  assert.equal(report.verified, true, JSON.stringify(report));
  assert.equal(report.independentDirectChainRecoveryViable, true);
  assert.equal(report.originIndependent, true);
  assert.equal(report.releaseEnabled, false);
  assert.equal(report.liveChainVerified, false);
  assert.equal(report.signingAuthorityGranted, false);
  assert.equal(report.termsHashVerification, 'local-sha256');
  assert.equal(report.chain, 'solana');
  assert.equal(report.matchedRole, 'seller');
  assert.equal(report.backupProfileId, 'a'.repeat(32));
  assert.equal(report.backupRevision, 5);
  assert.deepEqual([...report.failedCheckIds], []);
  assert.deepEqual([...report.blockingFailureCodes], []);
  assert.ok(report.passedCheckIds.includes('deployment-archive'));
  assert.ok(report.passedCheckIds.includes('abi-idl-identity'));
  assert.ok(report.passedCheckIds.includes('trade-terms-binding'));
  assert.ok(report.passedCheckIds.includes('wallet-chain-binding'));
  assert.ok(report.passedCheckIds.includes('backup-consistency'));
  assert.ok(report.passedCheckIds.includes('recovery-references'));
  assert.ok(report.nonAuthorityWarnings.some(w => w.includes('liveChainVerified=false')));
  assert.ok(report.nonAuthorityWarnings.some(w => w.includes('unverified-offline-reference')));
  assert.ok(Object.isFrozen(report));
});

test('verifies complete EVM offline recovery bundle both with and without injected EIP-712 tradeId hook', async () => {
  const { bundle, trustRoot, syntheticEvmTradeId } = makeEvmRecoveryFixture();

  // Without injected EIP-712 hook: verifies structure + agreement SHA-256 and explicitly warns about tradeIdOf(terms).
  const reportWithoutHook = await verifyOfflineRecoveryBundle(bundle, trustRoot);
  assert.equal(reportWithoutHook.verified, true, JSON.stringify(reportWithoutHook));
  assert.equal(reportWithoutHook.independentDirectChainRecoveryViable, true);
  assert.equal(reportWithoutHook.termsHashVerification, 'agreement-and-structure-only');
  assert.equal(reportWithoutHook.matchedRole, 'buyer');
  assert.ok(reportWithoutHook.nonAuthorityWarnings.some(w => w.includes('tradeIdOf(terms)')));

  // With matching injected EIP-712 hook: upgrades termsHashVerification to 'injected-eip712'.
  const reportWithHook = await verifyOfflineRecoveryBundle(bundle, trustRoot, {
    computeEvmTradeId: () => syntheticEvmTradeId,
  });
  assert.equal(reportWithHook.verified, true);
  assert.equal(reportWithHook.termsHashVerification, 'injected-eip712');

  // With mismatching EIP-712 tradeId: fails closed.
  const reportMismatch = await verifyOfflineRecoveryBundle(bundle, trustRoot, {
    computeEvmTradeId: () => '0'.repeat(64),
  });
  assert.equal(reportMismatch.verified, false);
  assert.equal(reportMismatch.independentDirectChainRecoveryViable, false);
  assert.ok(reportMismatch.failedCheckIds.includes('trade-terms-binding'));
  assert.ok(reportMismatch.blockingFailureCodes.includes('TERMS_HASH_MISMATCH'));
});

test('fails closed with structured blocking failures on D2 unpinned key, rollback, tampered terms, wrong wallet, and backup/reference tampering', async () => {
  const { bundle, trustRoot, signer, network, dep } = makeSolanaRecoveryFixture();

  // 1. D2 unpinned trust root fails closed with KEY_UNPINNED.
  const unpinned = await verifyOfflineRecoveryBundle(bundle, null);
  assert.equal(unpinned.verified, false);
  assert.equal(unpinned.independentDirectChainRecoveryViable, false);
  assert.ok(unpinned.blockingFailureCodes.includes('KEY_UNPINNED'));

  // 2. Rollback against newer trusted anchor fails closed with ROLLBACK_DETECTED.
  const newerArchive = makeSignedArchive({
    signer,
    channel: 'solana-localnet',
    sequence: 5,
    epoch: 5,
    createdAt: 50_000,
    expiresAt: 60_000,
    registryPath: 'registry/localnet/solana.registry.json',
    networks: [network],
    artifacts: [{ path: 'contracts/solana/idl/basic_escrow.json', networkId: 'solana-localnet', deploymentId: 'solana-escrow-v1', bytes: rawSolanaIdl }],
  });
  const verifiedNewer = await verifyDeploymentArchive(newerArchive.archive, newerArchive.trustRoot, { mode: 'historical-offline' });
  assert.equal(verifiedNewer.ok, true);
  const anchor = createTrustedRegistryAnchor(verifiedNewer.value);

  const rolledBack = await verifyOfflineRecoveryBundle(bundle, trustRoot, { previousAnchor: anchor });
  assert.equal(rolledBack.verified, false);
  assert.ok(rolledBack.failedCheckIds.includes('registry-continuity'));
  assert.ok(rolledBack.blockingFailureCodes.includes('ROLLBACK_DETECTED'));

  // 3. Mutated trade terms amount disagrees with termsHash.
  const badAmount = await verifyOfflineRecoveryBundle(
    { ...bundle, terms: { ...bundle.terms, amountBaseUnits: '9999999999' } },
    trustRoot,
  );
  assert.equal(badAmount.verified, false);
  assert.ok(badAmount.blockingFailureCodes.includes('TERMS_HASH_MISMATCH'));

  // 4. Tampered private agreement fails SHA-256 check.
  const badAgreement = await verifyOfflineRecoveryBundle(
    { ...bundle, privateAgreement: { ...bundle.privateAgreement, paymentInstructions: 'Attacker IBAN' } },
    trustRoot,
  );
  assert.equal(badAgreement.verified, false);
  assert.ok(badAgreement.blockingFailureCodes.includes('AGREEMENT_HASH_MISMATCH'));

  // 5. Wrong wallet address fails wallet-chain-binding.
  const badWallet = await verifyOfflineRecoveryBundle({ ...bundle, walletAddress: THIRD_SOL }, trustRoot);
  assert.equal(badWallet.verified, false);
  assert.ok(badWallet.failedCheckIds.includes('wallet-chain-binding'));
  assert.ok(badWallet.blockingFailureCodes.includes('RECOVERY_BINDING_MISMATCH'));

  // 6. Corrupted backup checksum fails backup-consistency.
  const tamperedBackupJson = JSON.parse(new TextDecoder().decode(bundle.backupBytes));
  tamperedBackupJson.checksum = '0'.repeat(64);
  const badBackup = await verifyOfflineRecoveryBundle(
    { ...bundle, backupBytes: encode(JSON.stringify(tamperedBackupJson)) },
    trustRoot,
  );
  assert.equal(badBackup.verified, false);
  assert.ok(badBackup.failedCheckIds.includes('backup-consistency'));
  assert.ok(badBackup.blockingFailureCodes.includes('BACKUP_CHECKSUM_MISMATCH'));

  // 7. Mismatched backup receipt fails backup-consistency.
  const badReceipt = await verifyOfflineRecoveryBundle(
    { ...bundle, backupReceipt: { ...bundle.backupReceipt, revision: 99 } },
    trustRoot,
  );
  assert.equal(badReceipt.verified, false);
  assert.ok(badReceipt.blockingFailureCodes.includes('BACKUP_METADATA_MISMATCH'));

  // 8. Recovery references newer than encrypted backup fails with BACKUP_STALE_RELATIVE_TO_REFERENCES.
  const newerRefs = JSON.parse(new TextDecoder().decode(bundle.recoveryReferencesBytes));
  newerRefs.localSnapshotRevision = 10;
  const staleBackup = await verifyOfflineRecoveryBundle(
    { ...bundle, recoveryReferencesBytes: encode(JSON.stringify(newerRefs)) },
    trustRoot,
  );
  assert.equal(staleBackup.verified, false);
  assert.ok(staleBackup.failedCheckIds.includes('recovery-references'));
  assert.ok(staleBackup.blockingFailureCodes.includes('BACKUP_STALE_RELATIVE_TO_REFERENCES'));

  // 9. Unsupported bundle version fails cleanly without throwing.
  const badVersion = await verifyOfflineRecoveryBundle({ ...bundle, bundleVersion: 2 }, trustRoot);
  assert.equal(badVersion.verified, false);
  assert.ok(badVersion.blockingFailureCodes.includes('UNSUPPORTED_VERSION'));

  // 10. Hostile getter input never invokes accessors and never throws.
  let getterHits = 0;
  const hostile = Object.defineProperty({ ...bundle }, 'walletAddress', {
    enumerable: true,
    get() { getterHits++; return THIRD_EVM; },
  });
  const hostileReport = await verifyOfflineRecoveryBundle(hostile, trustRoot);
  assert.equal(hostileReport.verified, false);
  assert.equal(getterHits, 0);
  assert.ok(hostileReport.blockingFailureCodes.includes('MALFORMED_BUNDLE'));
  assert.equal(dep.id, 'solana-escrow-v1');
});

test('supports minimal public-only offline recovery bundle and refuses D3 deployment rebinding against prior anchor', async () => {
  const { bundle, trustRoot, signer, network, dep } = makeSolanaRecoveryFixture();
  const { privateAgreement: _pa, backupBytes: _bb, backupReceipt: _br, recoveryReferencesBytes: _rr, ...publicOnly } = bundle;
  const pubReport = await verifyOfflineRecoveryBundle(publicOnly, trustRoot);
  assert.equal(pubReport.verified, true, JSON.stringify(pubReport));
  assert.equal(pubReport.independentDirectChainRecoveryViable, true);
  assert.ok(pubReport.skippedCheckIds.includes('backup-consistency'));
  assert.ok(pubReport.skippedCheckIds.includes('recovery-references'));

  // Prior anchor recorded deployment with different programDataSha256 -> D3 DEPLOYMENT_ID_REBOUND refusal.
  const priorDep = { ...dep, runtime: { ...dep.runtime, programDataSha256: '1'.repeat(64) } };
  const priorSigned = makeSignedArchive({
    signer,
    channel: 'solana-localnet',
    sequence: 1,
    epoch: 1,
    createdAt: 5_000,
    expiresAt: 15_000,
    registryPath: 'registry/localnet/solana.registry.json',
    networks: [{ ...network, deployments: [priorDep] }],
    artifacts: [{ path: 'contracts/solana/idl/basic_escrow.json', networkId: 'solana-localnet', deploymentId: 'solana-escrow-v1', bytes: rawSolanaIdl }],
  });
  const verifiedPrior = await verifyDeploymentArchive(priorSigned.archive, priorSigned.trustRoot, { mode: 'historical-offline' });
  assert.equal(verifiedPrior.ok, true);
  const priorAnchor = createTrustedRegistryAnchor(verifiedPrior.value);

  const nextSigned = makeSignedArchive({
    signer,
    channel: 'solana-localnet',
    sequence: 2,
    epoch: 2,
    createdAt: 10_000,
    expiresAt: 20_000,
    registryPath: 'registry/localnet/solana.registry.json',
    networks: [network],
    artifacts: [{ path: 'contracts/solana/idl/basic_escrow.json', networkId: 'solana-localnet', deploymentId: 'solana-escrow-v1', bytes: rawSolanaIdl }],
  });
  const reboundReport = await verifyOfflineRecoveryBundle(
    { ...publicOnly, deploymentArchive: nextSigned.archive },
    nextSigned.trustRoot,
    { previousAnchor: priorAnchor },
  );
  assert.equal(reboundReport.verified, false);
  assert.equal(reboundReport.independentDirectChainRecoveryViable, false);
  assert.deepEqual([...reboundReport.blockingFailureCodes], ['DEPLOYMENT_ID_REBOUND']);
  assert.ok(reboundReport.failedCheckIds.includes('registry-continuity'));
});
