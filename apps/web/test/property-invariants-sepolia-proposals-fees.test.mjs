import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { sha256 } from '@noble/hashes/sha2.js';
import { encodeSolanaTerms } from '../../../packages/domain/index.ts';
import { ValidationError } from '../../../packages/schemas/index.ts';
import { EvmTermsError } from '../../../packages/wallet/localnet.ts';
import { TESTNET_TRUST_FILES, loadTestnetTrust } from '../scripts/testnet-trust.mjs';
import { fixtureRegistry, writeTestnetTrust } from '../../../scripts/lib/testnet-fixture.mjs';
import {
  SEPOLIA_NETWORK,
  SEPOLIA_RELEASE_ASSETS,
  SEPOLIA_RELEASE_CHANNEL,
  SEPOLIA_RELEASE_KEY_ID,
  isPinnedReleaseKey,
  isSepolia,
  isSepoliaOnly,
} from '../src/testnet/sepolia-network.ts';
import {
  LEGACY_TESTNET_TRUST_FORMATS,
  TESTNET_TRUST_FORMAT,
  sepoliaRegistrySource,
} from '../src/testnet/sepolia-source.ts';
import {
  MAX_SOLANA_FUNDING_PROPOSAL_BYTES,
  MAX_SOLANA_FUNDING_PROPOSAL_RECORD_BYTES,
  SOLANA_FUNDING_PROPOSAL_FORMAT,
  SOLANA_FUNDING_PROPOSAL_RECORD_FORMAT,
  createSolanaFundingProposalRecord,
  decodeSolanaFundingProposalRecord,
  parseSolanaFundingProposal,
} from '../src/solana-localnet/funding-proposal.ts';
import {
  parseSolanaLocalnetConfig,
  solanaLocalnetConfigDocument,
} from '../src/solana-localnet/config.ts';
import { SolanaUiFailure } from '../src/solana-localnet/validation.ts';
import { riskKey, riskRecord, riskRecordId, validRiskRecord } from '../src/solana-localnet/manual-risk.ts';
import { discoverSolanaWallets } from '../src/solana-localnet/discovery.ts';
import { readFeePreview, transactionFeeFields } from '../src/localnet/fee-preview.ts';
import { reviewedTermsRequest, reviewedTransactionRequest } from '../src/localnet/review-requests.ts';
import { runLocalnetUiCommand } from '../src/localnet/ui-command.ts';
import { LocalnetFailure } from '../src/localnet/validation.ts';
import { capturePendingMetadata } from '../src/runtime/pending-metadata.ts';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const utf8 = new TextEncoder();
const HEX = '0123456789abcdef';
const UINT256_LIMIT = 1n << 256n;
const ZERO_ADDR = `0x${'0'.repeat(40)}`;
const FIXED_NOW = 1_700_000_000;
const CANONICAL_SEPOLIA_GENESIS = '0x25a5cc106eea7138acab33231d7160d69cb777ee0c2c553fcddf5138993e6dd9';
const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1));

function randHex(rng, length) {
  let out = '';
  for (let i = 0; i < length; i++) out += HEX[Math.floor(rng() * 16)];
  return out;
}

function distinctHex(rng, notEqual, length) {
  for (;;) {
    const candidate = randHex(rng, length);
    if (candidate !== notEqual) return candidate;
  }
}

function randNonZeroAddr(rng) {
  for (;;) {
    const a = `0x${randHex(rng, 40)}`;
    if (a !== ZERO_ADDR) return a;
  }
}

const sha256Hex = bytes => Buffer.from(sha256(bytes)).toString('hex');

async function readRawTrustBundle(root) {
  const [keyBuf, regBuf, abiBuf, manBuf, envBuf] = await Promise.all([
    TESTNET_TRUST_FILES.key,
    TESTNET_TRUST_FILES.registry,
    TESTNET_TRUST_FILES.abi,
    TESTNET_TRUST_FILES.manifest,
    TESTNET_TRUST_FILES.envelope,
  ].map(rel => readFile(resolve(root, rel))));
  const keyJson = JSON.parse(keyBuf.toString('utf8'));
  const envelope = JSON.parse(envBuf.toString('utf8'));
  return {
    format: TESTNET_TRUST_FORMAT,
    keyId: keyJson.keyId,
    publicKey: keyJson.publicKey,
    registry: regBuf.toString('base64url'),
    abi: abiBuf.toString('base64url'),
    manifest: manBuf.toString('base64url'),
    envelope,
  };
}

async function assertSolanaRejects(fn, code, ctx) {
  await assert.rejects(fn, err => err instanceof SolanaUiFailure && err.code === code, ctx);
}

async function assertLocalnetRejects(fn, code, ctx) {
  await assert.rejects(fn, err => err instanceof LocalnetFailure && err.code === code, ctx);
}

test('PBT: Sepolia D2 trust pinning & sepoliaRegistrySource, Solana funding proposals, manual-risk records, and wallet discovery invariants', async () => {
  // 1) Sepolia D2 trust root & sepoliaRegistrySource end-to-end cryptographic verification!
  {
    const rng = mulberry32(0x5e010001);
    const ctx = 'seed=0x5e010001 tag=web-sepolia';
    // D2 invariant & independent spec assertions on SEPOLIA_NETWORK / constants:
    assert.equal(SEPOLIA_RELEASE_KEY_ID, null, `${ctx} D2 default pin must be null`);
    assert.equal(SEPOLIA_RELEASE_CHANNEL, 'sepolia-testnet', `${ctx} channel`);
    assert.equal(Object.isFrozen(SEPOLIA_NETWORK), true, `${ctx} SEPOLIA_NETWORK frozen`);
    assert.deepEqual(SEPOLIA_NETWORK, {
      id: 'sepolia',
      chain: 'evm',
      chainIdentity: '11155111',
      genesisHash: CANONICAL_SEPOLIA_GENESIS,
      environment: 'testnet',
    }, `${ctx} literal SEPOLIA_NETWORK spec`);
    assert.deepEqual(SEPOLIA_RELEASE_ASSETS, {
      abi: 'contracts/evm/abi/BasicEscrow.json',
      registry: 'registry/testnet/sepolia.registry.json',
    }, `${ctx} exact 2-asset set`);
    assert.deepEqual(LEGACY_TESTNET_TRUST_FORMATS, ['p2p-offramp/testnet-trust/v1'], `${ctx} exact legacy formats`);

    for (let i = 0; i < 20; i++) {
      const k = randHex(rng, 64);
      const other = distinctHex(rng, k, 64);
      assert.equal(isPinnedReleaseKey(k), false, `${ctx} iter=${i} default null pin always false`);
      assert.equal(isPinnedReleaseKey(k, k), true, `${ctx} iter=${i} exact 64-hex pin matches`);
      assert.equal(isPinnedReleaseKey(k, other), false, `${ctx} iter=${i} different pin false`);
    }
    // Non-shadowed pin-format check: keyId === badPin so only the type/64-lower-hex regex can reject!
    for (const badPin of [null, '', 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64)]) {
      assert.equal(isPinnedReleaseKey(badPin, badPin), false, `${ctx} self-equal badPin=${String(badPin)} refused`);
      assert.equal(isPinnedReleaseKey('a'.repeat(64), badPin), false, `${ctx} mismatched badPin=${String(badPin)} refused`);
    }

    // isSepolia & isSepoliaOnly exact identity checks (including null/undefined & custom genesisHash override).
    const canonicalNet = {
      id: 'sepolia',
      chain: 'evm',
      chainIdentity: '11155111',
      genesisHash: CANONICAL_SEPOLIA_GENESIS,
      environment: 'testnet',
    };
    assert.equal(isSepolia(canonicalNet), true, `${ctx} canonical Sepolia accepted`);
    assert.equal(isSepolia(null), false, `${ctx} null refused`);
    assert.equal(isSepolia(undefined), false, `${ctx} undefined refused`);
    const altGenesis = `0x${distinctHex(rng, CANONICAL_SEPOLIA_GENESIS.slice(2), 64)}`;
    assert.equal(isSepolia({ ...canonicalNet, genesisHash: altGenesis }), false, `${ctx} alt genesis refused without override`);
    assert.equal(isSepolia({ ...canonicalNet, genesisHash: altGenesis }, altGenesis), true, `${ctx} alt genesis accepted with override`);
    assert.equal(isSepoliaOnly({ networks: [{ ...canonicalNet, genesisHash: altGenesis }] }, altGenesis), true, `${ctx} isSepoliaOnly accepts override`);
    assert.equal(isSepoliaOnly({ networks: [canonicalNet] }), true, `${ctx} single-network Sepolia accepted`);
    assert.equal(isSepoliaOnly({ networks: [] }), false, `${ctx} empty registry refused`);
    assert.equal(isSepoliaOnly({ networks: [canonicalNet, canonicalNet] }), false, `${ctx} 2-network registry refused`);
    for (const mutation of [
      { id: 'mainnet' },
      { chain: 'solana' },
      { chainIdentity: '1' },
      { genesisHash: `0x${'1'.repeat(64)}` },
      { environment: 'mainnet' },
    ]) {
      assert.equal(isSepolia({ ...canonicalNet, ...mutation }), false, `${ctx} mutated field refused ${Object.keys(mutation)[0]}`);
    }

    // End-to-end signed P-256 sepoliaRegistrySource verification with fixed clock and guaranteed temp cleanup!
    const root = await mkdtemp(resolve(tmpdir(), 'p2p-pbt-sepolia-'));
    try {
      const { keyId, expiresAt } = await writeTestnetTrust(root, { now: FIXED_NOW });
      const createdAt = FIXED_NOW - 60;
      const { bundle } = await loadTestnetTrust(root, { pinnedKeyId: keyId, nowSeconds: () => FIXED_NOW });

      // Default null pin and malformed pins MUST refuse even a cryptographically valid signed bundle!
      assert.deepEqual(await sepoliaRegistrySource(structuredClone(bundle), () => FIXED_NOW)(), { kind: 'failed' }, `${ctx} default null pin fails closed`);
      for (const badPin of ['', 'A'.repeat(64), 'a'.repeat(63), 'g'.repeat(64)]) {
        assert.deepEqual(await sepoliaRegistrySource(structuredClone(bundle), () => FIXED_NOW, badPin)(), { kind: 'failed' }, `${ctx} malformed pin ${badPin} fails closed`);
      }

      // Explicit matching pin succeeds (both ordinary and localProof labels) and exposes guarded registry lookups!
      const ready = await sepoliaRegistrySource(structuredClone(bundle), () => FIXED_NOW, keyId, false)();
      assert.equal(ready.kind, 'ready', `${ctx} valid pinned bundle ready`);
      assert.equal(ready.label, 'sepolia-testnet', `${ctx} ordinary label`);
      assert.deepEqual(ready.samples, [], `${ctx} no synthetic samples`);
      assert.deepEqual(ready.trust, { keyId, sequence: 1, expiresAt }, `${ctx} exact trust metadata`);
      assert.equal(Object.isFrozen(ready.trust) && Object.isFrozen(ready.registry), true, `${ctx} frozen registry & trust`);
      const sepNet = ready.registry.network('sepolia');
      assert.equal(sepNet?.id, 'sepolia', `${ctx} guarded registry.network('sepolia')`);
      assert.equal(sepNet?.chainIdentity, '11155111', `${ctx} guarded registry.network chainIdentity`);
      assert.equal(ready.registry.network('mainnet'), null, `${ctx} guarded registry.network('mainnet') null`);
      const sepDep = ready.registry.deployment('sepolia', 'escrow-sepolia-v1');
      assert.equal(sepDep?.id, 'escrow-sepolia-v1', `${ctx} guarded registry.deployment('sepolia', 'escrow-sepolia-v1')`);
      assert.equal(ready.registry.deployment('mainnet', 'escrow-sepolia-v1'), null, `${ctx} guarded registry.deployment wrong net null`);
      assert.equal(ready.registry.deployment('sepolia', 'unknown-dep'), null, `${ctx} guarded registry.deployment unknown dep null`);

      const readyLocal = await sepoliaRegistrySource(structuredClone(bundle), () => FIXED_NOW, keyId, true)();
      assert.equal(readyLocal.kind, 'ready', `${ctx} localProof bundle ready`);
      assert.equal(readyLocal.label, 'sepolia-local-proof', `${ctx} localProof label`);

      // Exact validity window boundaries: [createdAt, expiresAt - 1] ready; createdAt - 1 & expiresAt failed!
      assert.deepEqual(await sepoliaRegistrySource(structuredClone(bundle), () => createdAt - 1, keyId)(), { kind: 'failed' }, `${ctx} createdAt-1 refused`);
      assert.equal((await sepoliaRegistrySource(structuredClone(bundle), () => createdAt, keyId)()).kind, 'ready', `${ctx} exact createdAt ready`);
      assert.equal((await sepoliaRegistrySource(structuredClone(bundle), () => expiresAt - 1, keyId)()).kind, 'ready', `${ctx} expiresAt-1 ready`);
      assert.deepEqual(await sepoliaRegistrySource(structuredClone(bundle), () => expiresAt, keyId)(), { kind: 'failed' }, `${ctx} expiresAt expired`);

      // Early legacy v1 refusal BEFORE plainObject() or keyId getter evaluation!
      for (const legacyFmt of LEGACY_TESTNET_TRUST_FORMATS) {
        let legacyGetterHits = 0;
        const legacyBundle = { format: legacyFmt };
        Object.defineProperty(legacyBundle, 'keyId', { enumerable: true, get() { legacyGetterHits++; return keyId; } });
        assert.deepEqual(await sepoliaRegistrySource(legacyBundle, () => FIXED_NOW, keyId)(), { kind: 'failed' }, `${ctx} legacy ${legacyFmt} refused early`);
        assert.equal(legacyGetterHits, 0, `${ctx} legacy early check did not touch keyId getter`);
      }
      assert.equal(TESTNET_TRUST_FORMAT, 'p2p-offramp/testnet-trust/v2', `${ctx} v2 format constant`);

      // Bundle tampering, keyId mismatch, extra/missing keys, non-plain prototype, bad base64url, and hostile getters!
      const badAbi = Buffer.from(bundle.abi, 'base64url');
      badAbi[0] ^= 0xff;
      assert.deepEqual(await sepoliaRegistrySource({ ...bundle, abi: badAbi.toString('base64url') }, () => FIXED_NOW, keyId)(), { kind: 'failed' }, `${ctx} tampered ABI refused`);
      const badReg = Buffer.from(bundle.registry, 'base64url');
      badReg[badReg.length - 2] ^= 0xff;
      assert.deepEqual(await sepoliaRegistrySource({ ...bundle, registry: badReg.toString('base64url') }, () => FIXED_NOW, keyId)(), { kind: 'failed' }, `${ctx} tampered registry refused`);
      const otherPin = distinctHex(rng, keyId, 64);
      assert.deepEqual(await sepoliaRegistrySource(structuredClone(bundle), () => FIXED_NOW, otherPin)(), { kind: 'failed' }, `${ctx} wrong pinnedKeyId refused`);
      assert.deepEqual(await sepoliaRegistrySource({ ...bundle, keyId: otherPin }, () => FIXED_NOW, keyId)(), { kind: 'failed' }, `${ctx} mismatched bundle.keyId refused`);
      assert.deepEqual(await sepoliaRegistrySource({ ...bundle, extra: 1 }, () => FIXED_NOW, keyId)(), { kind: 'failed' }, `${ctx} extra key refused`);
      const missingAbi = { ...bundle };
      delete missingAbi.abi;
      assert.deepEqual(await sepoliaRegistrySource(missingAbi, () => FIXED_NOW, keyId)(), { kind: 'failed' }, `${ctx} missing abi refused`);
      const missingEnv = { ...bundle };
      delete missingEnv.envelope;
      assert.deepEqual(await sepoliaRegistrySource(missingEnv, () => FIXED_NOW, keyId)(), { kind: 'failed' }, `${ctx} missing envelope refused`);
      const protoBundle = Object.assign(Object.create({ inherited: 1 }), bundle);
      assert.deepEqual(await sepoliaRegistrySource(protoBundle, () => FIXED_NOW, keyId)(), { kind: 'failed' }, `${ctx} non-plain prototype refused`);
      assert.deepEqual(await sepoliaRegistrySource({ ...bundle, registry: 'bad!base64' }, () => FIXED_NOW, keyId)(), { kind: 'failed' }, `${ctx} malformed base64url refused`);
      assert.deepEqual(await sepoliaRegistrySource({ ...bundle, format: 'p2p-offramp/testnet-trust/v3' }, () => FIXED_NOW, keyId)(), { kind: 'failed' }, `${ctx} unknown format v3 refused`);

      let bundleGetterHits = 0;
      const getterBundle = { ...bundle };
      Object.defineProperty(getterBundle, 'keyId', { enumerable: true, get() { bundleGetterHits++; return keyId; } });
      assert.deepEqual(await sepoliaRegistrySource(getterBundle, () => FIXED_NOW, keyId)(), { kind: 'failed' }, `${ctx} getter bundle refused`);
      assert.equal(bundleGetterHits, 0, `${ctx} getter never invoked`);

      // Cryptographically valid signed bundles with non-Sepolia registries MUST still fail closed at sepolia-source.ts:67!
      const sepBase = fixtureRegistry();
      const mainnetNet = {
        ...sepBase.networks[0],
        id: 'mainnet',
        chainIdentity: '1',
        genesisHash: `0x${'2'.repeat(64)}`,
        environment: 'mainnet',
      };
      const nonSepoliaCases = [
        ['mainnet-only', { ...sepBase, networks: [mainnetNet] }],
        ['two-networks', { ...sepBase, networks: [sepBase.networks[0], mainnetNet] }],
        ['wrong-chainId', { ...sepBase, networks: [{ ...sepBase.networks[0], chainIdentity: '1' }] }],
        ['wrong-genesis', { ...sepBase, networks: [{ ...sepBase.networks[0], genesisHash: `0x${'3'.repeat(64)}` }] }],
        ['wrong-env', fixtureRegistry({ environment: 'mainnet' })],
      ];
      for (const [label, badRegistry] of nonSepoliaCases) {
        const sub = await mkdtemp(resolve(root, `nonsep-${label}-`));
        const signedNonSep = await writeTestnetTrust(sub, { now: FIXED_NOW, registry: badRegistry });
        const rawNonSepBundle = await readRawTrustBundle(sub);
        assert.deepEqual(
          await sepoliaRegistrySource(rawNonSepBundle, () => FIXED_NOW, signedNonSep.keyId)(),
          { kind: 'failed' },
          `${ctx} cryptographically signed non-Sepolia (${label}) must fail closed`,
        );
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  // 2) Solana funding-proposal parsing, binary termsHash binding, record creation/decoding, single()/fields()/installed() & INTEGRITY_FAILURE guards!
  {
    const rng = mulberry32(0x5e010002);
    const genesisHash = '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY';
    const programId = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
    const sellerKey = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
    const buyerKey = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
    const regObj = {
      version: 1,
      releaseId: 'sol-prop-local',
      networks: [{
        id: 'solana-localnet',
        chain: 'solana',
        chainIdentity: genesisHash,
        genesisHash,
        endpoints: [{ id: 'rpc', url: 'http://127.0.0.1:8899/' }],
        finality: { kind: 'solana-commitment', commitment: 'finalized' },
        assets: [{ id: 'sol', kind: 'native', address: null, decimals: 9, transferPolicy: 'exact-transfer' }],
        deployments: [{
          id: 'escrow-v1',
          address: programId,
          protocolVersion: 1,
          artifactSha256: 'a'.repeat(64),
          runtime: { kind: 'solana-program', programDataSha256: 'b'.repeat(64), upgradeAuthority: null },
          supportedAssetIds: ['sol'],
        }],
        environment: 'local',
      }],
    };
    const regJson = JSON.stringify(regObj);
    const installedCfg = await parseSolanaLocalnetConfig(solanaLocalnetConfigDocument({
      registryJson: regJson,
      registrySha256: sha256Hex(utf8.encode(regJson)),
      rpcUrl: 'http://127.0.0.1:8899/',
      margins: { submitMarginSeconds: '60', releaseMarginSeconds: '600' },
    }));
    const cloneInstalledCfg = () => ({
      document: installedCfg.document,
      ReleaseEnabled: installedCfg.ReleaseEnabled,
      registry: installedCfg.registry,
      network: {
        ...installedCfg.network,
        assets: installedCfg.network.assets.map(a => ({ ...a })),
        deployments: installedCfg.network.deployments.map(d => ({ ...d, runtime: { ...d.runtime } })),
      },
      registrySha256: installedCfg.registrySha256,
      rpcUrl: installedCfg.rpcUrl,
      rpcOrigin: installedCfg.rpcOrigin,
      margins: { ...installedCfg.margins },
    });
    const independentRecordId = tradeId =>
      sha256Hex(utf8.encode(JSON.stringify([
        SOLANA_FUNDING_PROPOSAL_RECORD_FORMAT,
        'solana',
        'solana-localnet',
        'escrow-v1',
        tradeId,
      ]))).slice(0, 32);

    for (let i = 0; i < 12; i++) {
      const ctx = `seed=0x5e010002 tag=web-sol-prop iter=${i}`;
      const acceptBefore = FIXED_NOW + i * 100;
      const amount = randInt(rng, 1, 10_000_000_000);
      const terms = {
        acceptBeforeSeconds: String(acceptBefore),
        amountBaseUnits: String(amount),
        assetKind: 'native',
        buyer: buyerKey,
        capabilitiesHash: '0'.repeat(64),
        escrowExpirySeconds: String(acceptBefore + 3600),
        genesisHash,
        mint: null,
        orderId: randHex(rng, 64),
        privateAgreementHash: randHex(rng, 64),
        programId,
        revision: String(randInt(rng, 1, 100)),
        seller: sellerKey,
        sellerNonce: randHex(rng, 64),
        tokenProgram: null,
      };
      const propDoc = { format: SOLANA_FUNDING_PROPOSAL_FORMAT, terms };
      const propBytes = utf8.encode(JSON.stringify(propDoc));
      const expectedTermsHash = sha256Hex(encodeSolanaTerms(terms));

      const parsed = await parseSolanaFundingProposal(propBytes);
      assert.equal(parsed.termsHash, expectedTermsHash, `${ctx} termsHash equals sha256(encodeSolanaTerms)`);
      assert.notEqual(parsed.termsHash, sha256Hex(propBytes), `${ctx} termsHash is binary encoding hash, not JSON hash`);
      assert.deepEqual(parsed.document, propDoc, `${ctx} parsed document parity`);
      assert.equal(Object.isFrozen(parsed) && Object.isFrozen(parsed.document) && Object.isFrozen(parsed.document.terms), true, `${ctx} frozen`);

      // JSON key-order invariance: reversed top-level and terms keys yield identical termsHash!
      const reversedTerms = Object.fromEntries(Object.entries(terms).reverse());
      const reversedParsed = await parseSolanaFundingProposal(utf8.encode(JSON.stringify({ terms: reversedTerms, format: SOLANA_FUNDING_PROPOSAL_FORMAT })));
      assert.equal(reversedParsed.termsHash, expectedTermsHash, `${ctx} key-order invariant termsHash`);

      const originProfileId = distinctHex(rng, '0'.repeat(32), 32);
      const created = await createSolanaFundingProposalRecord(propBytes, installedCfg, originProfileId);
      assert.equal(created.record.id, independentRecordId(expectedTermsHash), `${ctx} independent record.id check`);
      assert.equal(created.record.kind, 'trade', `${ctx} record kind trade`);
      assert.equal(created.record.schemaVersion, 1, `${ctx} record schemaVersion 1`);
      assert.equal(created.value.format, SOLANA_FUNDING_PROPOSAL_RECORD_FORMAT, `${ctx} record format`);
      assert.equal(created.value.binding.tradeId, expectedTermsHash, `${ctx} binding.tradeId matches termsHash`);
      assert.equal(created.value.role, 'seller', `${ctx} seller role`);

      const decoded = await decodeSolanaFundingProposalRecord(created.record);
      assert.deepEqual(decoded, created.value, `${ctx} create->decode round-trip exact`);

      // 1) Tampering outer record.id alone -> INTEGRITY_FAILURE
      const badId = distinctHex(rng, created.record.id, 32);
      await assertSolanaRejects(() => decodeSolanaFundingProposalRecord({ ...created.record, id: badId }), 'INTEGRITY_FAILURE', `${ctx} tampered record.id -> INTEGRITY_FAILURE`);

      // 2) Non-shadowed termsHash guard (case A): mutate proposal.terms.amountBaseUnits while keeping binding and outer.id identical!
      const alteredTermsVal = {
        ...created.value,
        proposal: {
          ...created.value.proposal,
          terms: { ...created.value.proposal.terms, amountBaseUnits: String(amount + 1) },
        },
      };
      const alteredTermsPayload = Buffer.from(JSON.stringify(alteredTermsVal)).toString('base64url');
      await assertSolanaRejects(
        () => decodeSolanaFundingProposalRecord({ ...created.record, payload: alteredTermsPayload }),
        'INTEGRITY_FAILURE',
        `${ctx} tampered proposal.terms with valid outer.id -> INTEGRITY_FAILURE`,
      );

      // 3) Non-shadowed termsHash guard (case B): mutate binding.tradeId AND recompute outer.id to match tampered binding!
      const tamperedTradeId = distinctHex(rng, expectedTermsHash, 64);
      const tamperedBindingVal = { ...created.value, binding: { ...created.value.binding, tradeId: tamperedTradeId } };
      const tamperedBindingPayload = Buffer.from(JSON.stringify(tamperedBindingVal)).toString('base64url');
      await assertSolanaRejects(
        () => decodeSolanaFundingProposalRecord({ ...created.record, id: independentRecordId(tamperedTradeId), payload: tamperedBindingPayload }),
        'INTEGRITY_FAILURE',
        `${ctx} tampered binding.tradeId with matching recomputed outer.id -> INTEGRITY_FAILURE`,
      );
    }

    // Negative proposal edges, bounds, single()/fields() getters, installed() invariants, and decode refusals!
    const ctxP = 'seed=0x5e010002 tag=web-sol-prop-edges';
    const baseTerms = {
      acceptBeforeSeconds: '1700000000',
      amountBaseUnits: '1000',
      assetKind: 'native',
      buyer: buyerKey,
      capabilitiesHash: '0'.repeat(64),
      escrowExpirySeconds: '1700003600',
      genesisHash,
      mint: null,
      orderId: '1'.repeat(64),
      privateAgreementHash: '2'.repeat(64),
      programId,
      revision: '1',
      seller: sellerKey,
      sellerNonce: '3'.repeat(64),
      tokenProgram: null,
    };
    const validJson = JSON.stringify({ format: SOLANA_FUNDING_PROPOSAL_FORMAT, terms: baseTerms });
    const validBytes = utf8.encode(validJson);
    assert.equal(MAX_SOLANA_FUNDING_PROPOSAL_BYTES, 4096, `${ctxP} MAX_SOLANA_FUNDING_PROPOSAL_BYTES`);
    assert.equal(MAX_SOLANA_FUNDING_PROPOSAL_RECORD_BYTES, 8192, `${ctxP} MAX_SOLANA_FUNDING_PROPOSAL_RECORD_BYTES`);

    // Exact 4096-byte proposal accepted; 4097-byte proposal rejected; duplicate JSON keys rejected!
    const exact4096 = utf8.encode(validJson + ' '.repeat(MAX_SOLANA_FUNDING_PROPOSAL_BYTES - validBytes.byteLength));
    assert.equal(exact4096.byteLength, 4096, `${ctxP} exact 4096 bytes`);
    assert.equal((await parseSolanaFundingProposal(exact4096)).document.terms.amountBaseUnits, '1000', `${ctxP} 4096-byte proposal accepted`);
    const over4096 = utf8.encode(validJson + ' '.repeat(MAX_SOLANA_FUNDING_PROPOSAL_BYTES - validBytes.byteLength + 1));
    await assert.rejects(() => parseSolanaFundingProposal(over4096), err => err instanceof ValidationError && err.code === 'LIMIT_EXCEEDED', `${ctxP} 4097-byte proposal rejected`);
    const dupKeyBytes = utf8.encode(`{"format":"${SOLANA_FUNDING_PROPOSAL_FORMAT}","format":"${SOLANA_FUNDING_PROPOSAL_FORMAT}","terms":${JSON.stringify(baseTerms)}}`);
    await assert.rejects(() => parseSolanaFundingProposal(dupKeyBytes), err => err instanceof ValidationError && err.code === 'INVALID_INPUT', `${ctxP} duplicate JSON key rejected`);

    // WRONG_CHAIN on genesis/program mismatch & installed() security invariants!
    const wrongGenBytes = utf8.encode(JSON.stringify({ format: SOLANA_FUNDING_PROPOSAL_FORMAT, terms: { ...baseTerms, genesisHash: sellerKey } }));
    const wrongProgBytes = utf8.encode(JSON.stringify({ format: SOLANA_FUNDING_PROPOSAL_FORMAT, terms: { ...baseTerms, programId: sellerKey } }));
    const splBytes = utf8.encode(JSON.stringify({ format: SOLANA_FUNDING_PROPOSAL_FORMAT, terms: { ...baseTerms, assetKind: 'spl', mint: buyerKey, tokenProgram: programId } }));
    const badVerBytes = utf8.encode(JSON.stringify({ format: 'p2p-offramp/solana-local-funding-proposal/v2', terms: baseTerms }));
    await assertSolanaRejects(() => createSolanaFundingProposalRecord(wrongGenBytes, installedCfg, 'a'.repeat(32)), 'WRONG_CHAIN', `${ctxP} genesis mismatch -> WRONG_CHAIN`);
    await assertSolanaRejects(() => createSolanaFundingProposalRecord(wrongProgBytes, installedCfg, 'a'.repeat(32)), 'WRONG_CHAIN', `${ctxP} programId mismatch -> WRONG_CHAIN`);
    await assertSolanaRejects(() => parseSolanaFundingProposal(splBytes), 'INVALID_INPUT', `${ctxP} non-native SPL proposal refused`);
    await assertSolanaRejects(() => parseSolanaFundingProposal(badVerBytes), 'UNSUPPORTED_VERSION', `${ctxP} wrong format version refused`);
    await assertSolanaRejects(() => createSolanaFundingProposalRecord(validBytes, installedCfg, '0'.repeat(32)), 'INVALID_INPUT', `${ctxP} all-zero originProfileId refused`);

    // installed() security invariants (ReleaseEnabled, upgradeAuthority, environment, decimals -> WRONG_CHAIN)
    for (const [label, mutate] of [
      ['ReleaseEnabled=1', c => { c.ReleaseEnabled = 1; }],
      ['upgradeAuthority!=null', c => { c.network.deployments[0].runtime.upgradeAuthority = sellerKey; }],
      ['env=mainnet', c => { c.network.environment = 'mainnet'; }],
      ['decimals=6', c => { c.network.assets[0].decimals = 6; }],
    ]) {
      const cfg = cloneInstalledCfg();
      mutate(cfg);
      await assertSolanaRejects(() => createSolanaFundingProposalRecord(validBytes, cfg, 'a'.repeat(32)), 'WRONG_CHAIN', `${ctxP} installed ${label} -> WRONG_CHAIN`);
    }

    // single() & fields() hostile getters and array shape invariants (0 getter hits!)
    let propGetterHits = 0;
    const depElemGetterCfg = cloneInstalledCfg();
    const depArr = [];
    Object.defineProperty(depArr, '0', { enumerable: true, get() { propGetterHits++; return installedCfg.network.deployments[0]; } });
    depElemGetterCfg.network.deployments = depArr;
    await assertSolanaRejects(() => createSolanaFundingProposalRecord(validBytes, depElemGetterCfg, 'a'.repeat(32)), 'INVALID_INPUT', `${ctxP} deployments[0] getter refused`);

    const assetElemGetterCfg = cloneInstalledCfg();
    const assetArr = [];
    Object.defineProperty(assetArr, '0', { enumerable: true, get() { propGetterHits++; return installedCfg.network.assets[0]; } });
    assetElemGetterCfg.network.assets = assetArr;
    await assertSolanaRejects(() => createSolanaFundingProposalRecord(validBytes, assetElemGetterCfg, 'a'.repeat(32)), 'INVALID_INPUT', `${ctxP} assets[0] getter refused`);

    for (const [label, mutate] of [
      ['cfg.registrySha256 getter', c => Object.defineProperty(c, 'registrySha256', { enumerable: true, get() { propGetterHits++; return installedCfg.registrySha256; } })],
      ['cfg.margins getter', c => Object.defineProperty(c.margins, 'submitMarginSeconds', { enumerable: true, get() { propGetterHits++; return '60'; } })],
      ['cfg.network getter', c => Object.defineProperty(c, 'network', { enumerable: true, get() { propGetterHits++; return installedCfg.network; } })],
      ['runtime getter', c => Object.defineProperty(c.network.deployments[0].runtime, 'programDataSha256', { enumerable: true, get() { propGetterHits++; return 'b'.repeat(64); } })],
      ['deployments extra prop', c => { const a = [...c.network.deployments]; a.extra = 1; c.network.deployments = a; }],
      ['deployments empty', c => { c.network.deployments = []; }],
      ['deployments len 2', c => { c.network.deployments = [c.network.deployments[0], { ...c.network.deployments[0] }]; }],
      ['deployments Array subclass', c => { class SubArr extends Array {} c.network.deployments = SubArr.from(c.network.deployments); }],
    ]) {
      const cfg = cloneInstalledCfg();
      mutate(cfg);
      await assertSolanaRejects(() => createSolanaFundingProposalRecord(validBytes, cfg, 'a'.repeat(32)), 'INVALID_INPUT', `${ctxP} ${label} -> INVALID_INPUT`);
    }
    assert.equal(propGetterHits, 0, `${ctxP} installedConfig/single() getters never invoked`);

    // decodeSolanaFundingProposalRecord bounds, getters, schema/format/role/configuration refusals!
    const baselineCreated = await createSolanaFundingProposalRecord(validBytes, installedCfg, 'a'.repeat(32));
    let recGetterHits = 0;
    const recIdGetter = { ...baselineCreated.record };
    Object.defineProperty(recIdGetter, 'id', { enumerable: true, get() { recGetterHits++; return baselineCreated.record.id; } });
    await assertSolanaRejects(() => decodeSolanaFundingProposalRecord(recIdGetter), 'INVALID_INPUT', `${ctxP} record.id getter refused`);
    const recPayloadGetter = { ...baselineCreated.record };
    Object.defineProperty(recPayloadGetter, 'payload', { enumerable: true, get() { recGetterHits++; return baselineCreated.record.payload; } });
    await assertSolanaRejects(() => decodeSolanaFundingProposalRecord(recPayloadGetter), 'INVALID_INPUT', `${ctxP} record.payload getter refused`);
    assert.equal(recGetterHits, 0, `${ctxP} record getters never invoked`);

    await assertSolanaRejects(() => decodeSolanaFundingProposalRecord({ ...baselineCreated.record, schemaVersion: 2 }), 'UNSUPPORTED_VERSION', `${ctxP} schemaVersion 2 -> UNSUPPORTED_VERSION`);
    const badRecFmt = Buffer.from(JSON.stringify({ ...baselineCreated.value, format: 'p2p-offramp/solana-local-funding-proposal-record/v2' })).toString('base64url');
    await assertSolanaRejects(() => decodeSolanaFundingProposalRecord({ ...baselineCreated.record, payload: badRecFmt }), 'UNSUPPORTED_VERSION', `${ctxP} bad record format -> UNSUPPORTED_VERSION`);
    const buyerRole = Buffer.from(JSON.stringify({ ...baselineCreated.value, role: 'buyer' })).toString('base64url');
    await assertSolanaRejects(() => decodeSolanaFundingProposalRecord({ ...baselineCreated.record, payload: buyerRole }), 'INVALID_INPUT', `${ctxP} buyer role -> INVALID_INPUT`);
    const badSubmitMargin = Buffer.from(JSON.stringify({ ...baselineCreated.value, configuration: { ...baselineCreated.value.configuration, margins: { submitMarginSeconds: '3601', releaseMarginSeconds: '600' } } })).toString('base64url');
    await assertSolanaRejects(() => decodeSolanaFundingProposalRecord({ ...baselineCreated.record, payload: badSubmitMargin }), 'INVALID_INPUT', `${ctxP} submitMargin>3600 -> INVALID_INPUT`);
    const badReleaseMargin = Buffer.from(JSON.stringify({ ...baselineCreated.value, configuration: { ...baselineCreated.value.configuration, margins: { submitMarginSeconds: '60', releaseMarginSeconds: '604801' } } })).toString('base64url');
    await assertSolanaRejects(() => decodeSolanaFundingProposalRecord({ ...baselineCreated.record, payload: badReleaseMargin }), 'INVALID_INPUT', `${ctxP} releaseMargin>604800 -> INVALID_INPUT`);
    const remoteRpc = Buffer.from(JSON.stringify({ ...baselineCreated.value, configuration: { ...baselineCreated.value.configuration, rpcUrl: 'https://example.com/' } })).toString('base64url');
    await assertSolanaRejects(() => decodeSolanaFundingProposalRecord({ ...baselineCreated.record, payload: remoteRpc }), 'INVALID_INPUT', `${ctxP} non-loopback rpcUrl -> INVALID_INPUT`);
    // Exact 8192-byte record payload accepted vs 8193-byte rejected
    const baseRecJson = JSON.stringify(baselineCreated.value);
    const exact8192Payload = Buffer.from(baseRecJson + ' '.repeat(MAX_SOLANA_FUNDING_PROPOSAL_RECORD_BYTES - Buffer.byteLength(baseRecJson))).toString('base64url');
    assert.deepEqual(await decodeSolanaFundingProposalRecord({ ...baselineCreated.record, payload: exact8192Payload }), baselineCreated.value, `${ctxP} 8192-byte record accepted`);
    const over8192Payload = Buffer.from(baseRecJson + ' '.repeat(MAX_SOLANA_FUNDING_PROPOSAL_RECORD_BYTES - Buffer.byteLength(baseRecJson) + 1)).toString('base64url');
    await assert.rejects(() => decodeSolanaFundingProposalRecord({ ...baselineCreated.record, payload: over8192Payload }), err => err instanceof ValidationError && err.code === 'LIMIT_EXCEEDED', `${ctxP} 8193-byte record rejected`);
  }

  // 3) Solana manual-risk records & discoverSolanaWallets (event handler, 16-wallet cap, slicing, idempotent unregister, cleanup)!
  {
    const rng = mulberry32(0x5e010003);
    const ctx = 'seed=0x5e010003 tag=web-sol-risk-disc';
    assert.equal(validRiskRecord(null, 'seller:' + 'a'.repeat(64)), false, `${ctx} null risk record returns false`);

    for (let i = 0; i < 12; i++) {
      const termsHash = randHex(rng, 64);
      const otherTermsHash = distinctHex(rng, termsHash, 64);
      const role = i % 2 === 0 ? 'seller' : 'buyer';
      const otherRole = role === 'seller' ? 'buyer' : 'seller';
      const profileId = randHex(rng, 32);
      const otherProfileId = distinctHex(rng, profileId, 32);
      const key = riskKey(termsHash, role);
      assert.equal(key, `${role}:${termsHash}`, `${ctx} iter=${i} riskKey`);
      const id1 = await riskRecordId(profileId, key);
      const expectedId = sha256Hex(utf8.encode(`p2p-offramp/solana-local-manual-risk/v1:manual-v1:${profileId}:${key}`)).slice(0, 32);
      assert.equal(id1, expectedId, `${ctx} iter=${i} independent sha256 riskRecordId oracle`);
      assert.equal(await riskRecordId(profileId, key), id1, `${ctx} iter=${i} riskRecordId deterministic`);
      assert.notEqual(id1, await riskRecordId(otherProfileId, key), `${ctx} iter=${i} distinct profileId`);
      assert.notEqual(id1, await riskRecordId(profileId, riskKey(termsHash, otherRole)), `${ctx} iter=${i} distinct role`);
      assert.notEqual(id1, await riskRecordId(profileId, riskKey(otherTermsHash, role)), `${ctx} iter=${i} distinct termsHash`);

      const ack = {
        termsHash,
        role,
        disclosureVersion: 'manual-v1',
        sellerWithholdingAcknowledged: true,
        railReversibilityAcknowledged: true,
        deadlineRiskAcknowledged: true,
      };
      const rec = riskRecord(id1, ack, i * 1000);
      assert.equal(validRiskRecord(rec, key), true, `${ctx} iter=${i} validRiskRecord round-trip`);
      assert.equal(validRiskRecord(rec, riskKey(termsHash, otherRole)), false, `${ctx} iter=${i} cross-role key refused`);
      assert.equal(validRiskRecord(rec, riskKey(otherTermsHash, role)), false, `${ctx} iter=${i} cross-trade key refused`);
      assert.equal(validRiskRecord({ ...rec, kind: 'trade' }, key), false, `${ctx} iter=${i} wrong kind refused`);
      assert.equal(validRiskRecord({ ...rec, schemaVersion: 2 }, key), false, `${ctx} iter=${i} wrong schemaVersion refused`);

      // Payload-level tampering must all return false!
      const basePayload = { version: 1, ...ack, acceptedAtLocalMs: i * 1000 };
      const encodeRec = obj => ({ ...rec, payload: Buffer.from(JSON.stringify(obj)).toString('base64url') });
      for (const [label, mutated] of [
        ['version=2', { ...basePayload, version: 2 }],
        ['disclosureVersion=v0', { ...basePayload, disclosureVersion: 'manual-v0' }],
        ['sellerWithholding=false', { ...basePayload, sellerWithholdingAcknowledged: false }],
        ['railReversibility=false', { ...basePayload, railReversibilityAcknowledged: false }],
        ['deadlineRisk=false', { ...basePayload, deadlineRiskAcknowledged: false }],
        ['acceptedAt=-1', { ...basePayload, acceptedAtLocalMs: -1 }],
        ['acceptedAt=1.5', { ...basePayload, acceptedAtLocalMs: 1.5 }],
        ['acceptedAt=unsafe', { ...basePayload, acceptedAtLocalMs: Number.MAX_SAFE_INTEGER + 1 }],
        ['extraKey', { ...basePayload, extra: true }],
      ]) {
        assert.equal(validRiskRecord(encodeRec(mutated), key), false, `${ctx} iter=${i} tampered ${label} refused`);
      }
      const paddedOver1024 = Buffer.from(JSON.stringify(basePayload) + ' '.repeat(1025)).toString('base64url');
      assert.equal(validRiskRecord({ ...rec, payload: paddedOver1024 }, key), false, `${ctx} iter=${i} >1024B payload refused`);
    }
    const baseAck = { termsHash: 'a'.repeat(64), role: 'seller', disclosureVersion: 'manual-v1', sellerWithholdingAcknowledged: true, railReversibilityAcknowledged: true, deadlineRiskAcknowledged: true };
    for (const badTs of [-1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(
        () => riskRecord('a'.repeat(32), baseAck, badTs),
        err => err instanceof SolanaUiFailure && err.code === 'INVALID_INPUT',
        `${ctx} bad acceptedAtLocalMs=${String(badTs)} refused`,
      );
    }

    // discoverSolanaWallets with inner try/finally so cleanup errors can never skip global restoration!
    const prevWindow = globalThis.window;
    const prevCustomEvent = globalThis.CustomEvent;
    let cleanup;
    let cleanup2;
    try {
      const listeners = new Map();
      const dispatched = [];
      globalThis.CustomEvent = class MockCustomEvent {
        constructor(type, init) { this.type = type; this.detail = init?.detail; }
      };
      globalThis.window = {
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type).add(fn);
        },
        removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
        dispatchEvent(ev) { dispatched.push(ev); },
      };
      const snapshots = [];
      cleanup = discoverSolanaWallets(list => snapshots.push(list));
      const regListeners = [...(listeners.get('wallet-standard:register-wallet') ?? [])];
      assert.equal(regListeners.length, 1, `${ctx} register listener installed`);
      assert.equal(dispatched.length, 1, `${ctx} app-ready dispatched once`);
      assert.equal(dispatched[0].type, 'wallet-standard:app-ready', `${ctx} exact app-ready event type`);
      const regApi = dispatched[0].detail;
      assert.equal(Object.isFrozen(regApi), true, `${ctx} register api frozen`);

      // Exercise the window 'wallet-standard:register-wallet' event listener directly (valid, throwing, getter, non-fn)!
      const onRegister = regListeners[0];
      let unregEventWallet;
      onRegister(new globalThis.CustomEvent('wallet-standard:register-wallet', {
        detail: api => { unregEventWallet = api.register({ name: 'ViaEventWallet' }); },
      }));
      assert.equal(snapshots.at(-1).some(w => w.name === 'ViaEventWallet'), true, `${ctx} register-wallet event callback registered wallet`);
      assert.doesNotThrow(() => onRegister(new globalThis.CustomEvent('wallet-standard:register-wallet', {
        detail: () => { throw new Error('BAD_CALLBACK'); },
      })), `${ctx} throwing register-wallet callback contained`);
      const throwingDetailEvent = {};
      Object.defineProperty(throwingDetailEvent, 'detail', { enumerable: true, get() { throw new Error('BAD_DETAIL'); } });
      assert.doesNotThrow(() => onRegister(throwingDetailEvent), `${ctx} throwing detail getter contained`);
      for (const nonFn of [null, undefined, 'x', {}, 42]) {
        assert.doesNotThrow(() => onRegister({ detail: nonFn }), `${ctx} non-fn detail=${String(nonFn)} ignored`);
      }

      // Hostile getter, >80-char name, empty/non-object/primitive inputs, exact 80-char acceptance, duplicates, and 16-wallet cap!
      const hostileWallet = {};
      Object.defineProperty(hostileWallet, 'name', { enumerable: true, get() { throw new Error('HOSTILE'); } });
      const longNameWallet = { name: 'W'.repeat(81) };
      const exact80Wallet = { name: 'E'.repeat(80) };
      const dupWallet = { name: 'PhantomLocal' };
      const unregFirst = regApi.register(hostileWallet, longNameWallet, null, undefined, 'str', 123, { name: '' }, { name: 99 }, exact80Wallet, dupWallet, dupWallet);
      assert.equal(snapshots.at(-1).length, 3, `${ctx} ViaEventWallet + exact80Wallet + dupWallet registered`);
      assert.equal(snapshots.at(-1).some(w => w.name === 'E'.repeat(80)), true, `${ctx} exact 80-char name accepted`);

      const batch1 = Array.from({ length: 16 }, (_, k) => ({ name: `Wallet-${k}` }));
      regApi.register(...batch1);
      assert.equal(snapshots.at(-1).length, 16, `${ctx} exact 16-wallet cap enforced`);
      const batch2 = Array.from({ length: 4 }, (_, k) => ({ name: `Overflow-${k}` }));
      regApi.register(...batch2);
      assert.equal(snapshots.at(-1).length, 16, `${ctx} overflow wallets beyond 16 dropped`);

      // Unregister idempotence: removes its own added wallets once; second call leaves remaining wallets intact!
      unregFirst();
      assert.equal(snapshots.at(-1).length, 14, `${ctx} unregister callback removed exact80 + dupWallet`);
      const namesAfterFirstUnreg = snapshots.at(-1).map(w => w.name);
      unregFirst();
      assert.deepEqual(snapshots.at(-1).map(w => w.name), namesAfterFirstUnreg, `${ctx} unregister is idempotent`);

      // Single-call >16-arg slicing on a fresh discovery instance: inputs.slice(0, 16) happens BEFORE filtering!
      const sliceSnaps = [];
      cleanup2 = discoverSolanaWallets(list => sliceSnaps.push(list));
      const regApi2 = dispatched[1].detail;
      const mixed18 = [null, { name: '' }, ...Array.from({ length: 16 }, (_, k) => ({ name: `Slice-${k}` }))];
      regApi2.register(...mixed18);
      assert.equal(sliceSnaps.at(-1).length, 14, `${ctx} single-call inputs.slice(0, 16) drops args beyond index 15`);
      assert.equal(sliceSnaps.at(-1).some(w => w.name === 'Slice-14' || w.name === 'Slice-15'), false, `${ctx} args 16..17 sliced off`);
      cleanup2();
      cleanup2 = undefined;

      // Cleanup removes listener and silences both future registrations AND saved unregister callbacks!
      cleanup();
      cleanup = undefined;
      assert.equal(listeners.get('wallet-standard:register-wallet').size, 0, `${ctx} cleanup removed window listener`);
      const snapCountAfterClose = snapshots.length;
      regApi.register({ name: 'AfterClose' });
      unregEventWallet();
      assert.equal(snapshots.length, snapCountAfterClose, `${ctx} post-cleanup register & unregister emit nothing`);
    } finally {
      try {
        try { cleanup2?.(); } finally { cleanup?.(); }
      } finally {
        if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
        if (prevCustomEvent === undefined) delete globalThis.CustomEvent; else globalThis.CustomEvent = prevCustomEvent;
      }
    }
  }
});

test('PBT: localnet fee-preview, reviewedTermsRequest/TransactionRequest, runLocalnetUiCommand buffer wiping, and exhaustive capturePendingMetadata invariants', async () => {
  // 1) transactionFeeFields & readFeePreview: privacy, param verification, trailing chain switch, mid-flight abort, assertCurrent, and uint256 boundaries!
  {
    const rng = mulberry32(0x5e020001);
    const preparedBase = {
      chainId: '31337',
      from: randNonZeroAddr(rng),
      to: randNonZeroAddr(rng),
      data: '0x1234',
      value: '1000',
      nonce: '7',
    };

    for (let i = 0; i < 16; i++) {
      const ctx = `seed=0x5e020001 tag=web-fee iter=${i}`;
      const gas = BigInt(randInt(rng, 21_000, 300_000));
      const gasPrice = BigInt(randInt(rng, 1, 50)) * 10n ** 9n;
      const value = i === 0 ? 1000n : BigInt(randInt(rng, 1, 10_000_000));
      const fee = gas * gasPrice;
      const total = value + fee;
      const balMode = i % 6;
      const secretBalance = balMode === 0
        ? (total + 999_999_999_999n).toString() // strictly sufficient
        : balMode === 1
          ? total.toString() // exact boundary: balance === total -> NO warning
          : balMode === 2
            ? value.toString() // exact boundary: balance === value < total -> gas warning (NOT "even before gas")
            : balMode === 3
              ? (value - 1n).toString() // exact boundary: balance === value - 1 -> "even before gas"
              : balMode === 4
                ? (total - 1n).toString() // below total
                : null; // unavailable balance

      const prepared = { ...preparedBase, value: value.toString() };
      const calls = [];
      const req = async ({ method, params }) => {
        calls.push({ method, params });
        if (method === 'eth_chainId') return '0x7a69';
        if (method === 'eth_estimateGas') return `0x${gas.toString(16)}`;
        if (method === 'eth_gasPrice') return `0x${gasPrice.toString(16)}`;
        if (method === 'eth_getBalance') return secretBalance === null ? 'not-hex' : `0x${BigInt(secretBalance).toString(16)}`;
        throw new Error(`unexpected ${method}`);
      };
      const quote = await readFeePreview({ request: req, prepared, signal: new AbortController().signal, assertCurrent: () => {} });
      assert.deepEqual(quote, {
        gas: gas.toString(),
        gasPriceWei: gasPrice.toString(),
        feeWei: fee.toString(),
        totalWei: total.toString(),
        balanceWei: secretBalance,
      }, `${ctx} exact fee preview arithmetic`);
      assert.equal(calls.filter(c => c.method === 'eth_chainId').length, 2, `${ctx} 2 eth_chainId calls (entry + trailing)`);
      assert.deepEqual(calls.find(c => c.method === 'eth_estimateGas').params, reviewedTransactionRequest(prepared).params, `${ctx} canonical estimateGas params`);
      assert.deepEqual(calls.find(c => c.method === 'eth_getBalance').params, [prepared.from, 'latest'], `${ctx} canonical getBalance params`);

      const fields = transactionFeeFields(prepared, quote);
      const rendered = JSON.stringify(fields);
      if (secretBalance !== null && secretBalance.length >= 6 && secretBalance !== value.toString() && secretBalance !== total.toString()) {
        assert.equal(rendered.includes(secretBalance), false, `${ctx} full account balance kept private`);
      }
      const warnField = fields.find(f => f.label === 'Balance warning');
      const expectWarn = secretBalance !== null && BigInt(secretBalance) < total;
      assert.equal(warnField !== undefined, expectWarn, `${ctx} exact balance warning trigger`);
      if (expectWarn) {
        assert.equal(
          warnField.value.includes('even before gas'),
          BigInt(secretBalance) < value,
          `${ctx} exact warning distinction (below value vs below total)`,
        );
      }
    }

    const ctxF = 'seed=0x5e020001 tag=web-fee-edges';
    assert.equal(transactionFeeFields(preparedBase, null).some(f => f.value.includes('Estimate unavailable.')), true, `${ctxF} null quote display`);

    // Non-31337 prepared and pre-aborted signal MUST reject with 0 provider calls!
    let zeroCallCount = 0;
    const countingReq = async () => { zeroCallCount++; return '0x7a69'; };
    await assertLocalnetRejects(
      () => readFeePreview({ request: countingReq, prepared: { ...preparedBase, chainId: '1' }, signal: new AbortController().signal, assertCurrent: () => {} }),
      'WRONG_CHAIN',
      `${ctxF} non-31337 prepared -> WRONG_CHAIN`,
    );
    const preAc = new AbortController();
    preAc.abort();
    await assertLocalnetRejects(
      () => readFeePreview({ request: countingReq, prepared: preparedBase, signal: preAc.signal, assertCurrent: () => {} }),
      'CANCELLED',
      `${ctxF} pre-aborted -> CANCELLED`,
    );
    await assert.rejects(
      () => readFeePreview({ request: countingReq, prepared: preparedBase, signal: new AbortController().signal, assertCurrent: () => { throw new LocalnetFailure('LOCKED'); } }),
      err => err instanceof LocalnetFailure && err.code === 'LOCKED',
      `${ctxF} pre-call assertCurrent failure`,
    );
    assert.equal(zeroCallCount, 0, `${ctxF} zero RPC calls on pre-call refusals`);

    // Entry WRONG_CHAIN AND real mid-flight trailing chainId switch (both with valid gas and with throwing estimateGas)!
    await assertLocalnetRejects(
      () => readFeePreview({ request: async () => '0x1', prepared: preparedBase, signal: new AbortController().signal, assertCurrent: () => {} }),
      'WRONG_CHAIN',
      `${ctxF} entry wrong chainId -> WRONG_CHAIN`,
    );
    for (const gasThrows of [false, true]) {
      let chainCalls = 0;
      await assertLocalnetRejects(
        () => readFeePreview({
          request: async ({ method }) => {
            if (method === 'eth_chainId') return ++chainCalls === 1 ? '0x7a69' : '0x1';
            if (method === 'eth_estimateGas') {
              if (gasThrows) throw new Error('REVERT');
              return '0x5208';
            }
            if (method === 'eth_gasPrice') return '0x1';
            if (method === 'eth_getBalance') return '0x10000';
            return null;
          },
          prepared: preparedBase,
          signal: new AbortController().signal,
          assertCurrent: () => {},
        }),
        'WRONG_CHAIN',
        `${ctxF} trailing eth_chainId switch (gasThrows=${gasThrows}) -> WRONG_CHAIN`,
      );
      assert.equal(chainCalls, 2, `${ctxF} trailing chainId switch reached 2nd eth_chainId call (gasThrows=${gasThrows})`);
    }

    // Mid-flight signal abort during pending RPC -> CANCELLED!
    const midAc = new AbortController();
    const started = Promise.withResolvers();
    let releaseStuck;
    const midFlightAbort = readFeePreview({
      request: async ({ method }) => {
        if (method === 'eth_chainId') return '0x7a69';
        if (method === 'eth_estimateGas') {
          return new Promise(resolve => {
            releaseStuck = () => resolve('0x5208');
            started.resolve();
          });
        }
        return '0x1';
      },
      prepared: preparedBase,
      signal: midAc.signal,
      assertCurrent: () => {},
    });
    await started.promise;
    assert.equal(typeof releaseStuck, 'function', `${ctxF} eth_estimateGas is genuinely pending before abort`);
    midAc.abort();
    try {
      await assertLocalnetRejects(() => midFlightAbort, 'CANCELLED', `${ctxF} mid-flight abort -> CANCELLED`);
    } finally {
      releaseStuck();
    }

    // Mid-flight assertCurrent failure (during RPC) AND finally assertCurrent failure (on exit)!
    let stillCurrent = true;
    await assert.rejects(
      () => readFeePreview({
        request: async ({ method }) => {
          if (method === 'eth_chainId') return '0x7a69';
          if (method === 'eth_estimateGas') { stillCurrent = false; return '0x5208'; }
          return '0x1';
        },
        prepared: preparedBase,
        signal: new AbortController().signal,
        assertCurrent: () => { if (!stillCurrent) throw new LocalnetFailure('LOCKED'); },
      }),
      err => err instanceof LocalnetFailure && err.code === 'LOCKED',
      `${ctxF} mid-flight assertCurrent throws LOCKED`,
    );
    let chainCountFin = 0;
    let finGuardCalls = 0;
    await assert.rejects(
      () => readFeePreview({
        request: async ({ method }) => {
          if (method === 'eth_chainId') {
            chainCountFin++;
            return '0x7a69';
          }
          if (method === 'eth_estimateGas') return '0x5208';
          if (method === 'eth_gasPrice') return '0x1';
          if (method === 'eth_getBalance') return '0x10000';
          return null;
        },
        prepared: preparedBase,
        signal: new AbortController().signal,
        assertCurrent: () => {
          finGuardCalls++;
          // Throws only on the final guard() inside finally (after 2nd eth_chainId has returned)!
          if (chainCountFin === 2 && finGuardCalls >= 12) throw new LocalnetFailure('LOCKED');
        },
      }),
      err => err instanceof LocalnetFailure && err.code === 'LOCKED',
      `${ctxF} finally guard() enforces assertCurrent`,
    );

    // uint256 overflow boundaries: (1) fee >= UINT256_LIMIT -> null, (2) fee < UINT256_LIMIT && total >= UINT256_LIMIT -> null!
    const halfMax = (UINT256_LIMIT >> 1n).toString(16);
    const feeOverflowQuote = await readFeePreview({
      request: async ({ method }) => {
        if (method === 'eth_chainId') return '0x7a69';
        if (method === 'eth_estimateGas') return `0x${halfMax}`;
        if (method === 'eth_gasPrice') return '0x2';
        if (method === 'eth_getBalance') return '0x0';
        return null;
      },
      prepared: preparedBase,
      signal: new AbortController().signal,
      assertCurrent: () => {},
    });
    assert.equal(feeOverflowQuote, null, `${ctxF} fee >= 2^256 returns null`);

    const maxMinusOneHex = (UINT256_LIMIT - 1n).toString(16);
    const totalOverflowQuote = await readFeePreview({
      request: async ({ method }) => {
        if (method === 'eth_chainId') return '0x7a69';
        if (method === 'eth_estimateGas') return '0x1';
        if (method === 'eth_gasPrice') return `0x${maxMinusOneHex}`;
        if (method === 'eth_getBalance') return '0x0';
        return null;
      },
      prepared: { ...preparedBase, value: '1' },
      signal: new AbortController().signal,
      assertCurrent: () => {},
    });
    assert.equal(totalOverflowQuote, null, `${ctxF} fee < 2^256 but total === 2^256 returns null`);

    // gas === 0n -> null; gasPrice === 0n -> valid feeWei='0'; malformed hex & provider throws -> null!
    const zeroGasQuote = await readFeePreview({
      request: async ({ method }) => (method === 'eth_chainId' ? '0x7a69' : method === 'eth_estimateGas' ? '0x0' : '0x1'),
      prepared: preparedBase,
      signal: new AbortController().signal,
      assertCurrent: () => {},
    });
    assert.equal(zeroGasQuote, null, `${ctxF} gas=0 returns null`);

    const zeroPriceQuote = await readFeePreview({
      request: async ({ method }) => (method === 'eth_chainId' ? '0x7a69' : method === 'eth_estimateGas' ? '0x5208' : method === 'eth_gasPrice' ? '0x0' : '0x3e8'),
      prepared: { ...preparedBase, value: '1000' },
      signal: new AbortController().signal,
      assertCurrent: () => {},
    });
    assert.deepEqual(zeroPriceQuote, {
      gas: '21000',
      gasPriceWei: '0',
      feeWei: '0',
      totalWei: '1000',
      balanceWei: '1000',
    }, `${ctxF} gasPrice=0 returns valid quote`);

    for (const [label, handler] of [
      ['leading-zero-hex', ({ method }) => (method === 'eth_chainId' ? '0x7a69' : '0x01')],
      ['provider-throw-chainId', () => { throw new Error('RPC_DOWN'); }],
      ['provider-throw-gasPrice', ({ method }) => { if (method === 'eth_chainId') return '0x7a69'; if (method === 'eth_estimateGas') return '0x5208'; throw new Error('RPC_ERR'); }],
    ]) {
      const q = await readFeePreview({ request: async args => handler(args), prepared: preparedBase, signal: new AbortController().signal, assertCurrent: () => {} });
      assert.equal(q, null, `${ctxF} ${label} returns null`);
    }
  }

  // 2) reviewedTermsRequest (native + erc20, full EIP-712 schema, hostile getters) & reviewedTransactionRequest (>53-bit/uint256) + runLocalnetUiCommand!
  {
    const rng = mulberry32(0x5e020002);
    const ctx = 'seed=0x5e020002 tag=web-review-ui';
    const expectedEip712DomainTypes = [
      { name: 'name', type: 'string' },
      { name: 'version', type: 'string' },
      { name: 'chainId', type: 'uint256' },
      { name: 'verifyingContract', type: 'address' },
    ];
    const expectedTradeTermsTypes = [
      { name: 'v', type: 'uint8' },
      { name: 'orderId', type: 'bytes32' },
      { name: 'revision', type: 'uint64' },
      { name: 'networkId', type: 'string' },
      { name: 'deploymentId', type: 'string' },
      { name: 'seller', type: 'address' },
      { name: 'buyer', type: 'address' },
      { name: 'assetKind', type: 'uint8' },
      { name: 'asset', type: 'address' },
      { name: 'amountBaseUnits', type: 'uint256' },
      { name: 'privateAgreementHash', type: 'bytes32' },
      { name: 'capabilitiesHash', type: 'bytes32' },
      { name: 'sellerNonce', type: 'bytes32' },
      { name: 'acceptBeforeSeconds', type: 'uint64' },
      { name: 'escrowExpirySeconds', type: 'uint64' },
      { name: 'mode', type: 'uint8' },
    ];

    let sampleSeller, sampleDomain, sampleTerms;
    for (let i = 0; i < 8; i++) {
      const isNative = i % 2 === 0;
      const seller = randNonZeroAddr(rng);
      const buyer = randNonZeroAddr(rng);
      const verifyingContract = randNonZeroAddr(rng);
      const asset = isNative ? ZERO_ADDR : randNonZeroAddr(rng);
      const domain = { chainId: '31337', verifyingContract };
      const terms = {
        orderId: randHex(rng, 64),
        revision: String(randInt(rng, 1, 999)),
        networkId: 'local-evm',
        deploymentId: 'escrow-local-v1',
        seller,
        buyer,
        assetKind: isNative ? 'native' : 'erc20',
        asset,
        amountBaseUnits: isNative ? String(randInt(rng, 1, 10_000_000)) : ((1n << 80n) + BigInt(i)).toString(),
        privateAgreementHash: randHex(rng, 64),
        capabilitiesHash: '0'.repeat(64),
        acceptBeforeSeconds: String(FIXED_NOW + 600),
        escrowExpirySeconds: String(FIXED_NOW + 3600),
        sellerNonce: randHex(rng, 64),
      };
      if (i === 0) { sampleSeller = seller; sampleDomain = domain; sampleTerms = terms; }
      const typedReq = reviewedTermsRequest(seller, domain, terms);
      assert.equal(typedReq.method, 'eth_signTypedData_v4', `${ctx} iter=${i} method`);
      assert.equal(typedReq.params[0], seller, `${ctx} iter=${i} account`);
      const parsedTyped = JSON.parse(typedReq.params[1]);
      assert.deepEqual(parsedTyped.types, {
        EIP712Domain: expectedEip712DomainTypes,
        TradeTerms: expectedTradeTermsTypes,
      }, `${ctx} iter=${i} exact EIP-712 types`);
      assert.equal(parsedTyped.primaryType, 'TradeTerms', `${ctx} iter=${i} primaryType`);
      assert.deepEqual(parsedTyped.domain, {
        name: 'P2POfframp',
        version: '1',
        chainId: '31337',
        verifyingContract,
      }, `${ctx} iter=${i} exact EIP-712 domain`);
      assert.deepEqual(parsedTyped.message, {
        v: 1,
        orderId: `0x${terms.orderId}`,
        revision: terms.revision,
        networkId: terms.networkId,
        deploymentId: terms.deploymentId,
        seller,
        buyer,
        assetKind: isNative ? 0 : 1,
        asset,
        amountBaseUnits: terms.amountBaseUnits,
        privateAgreementHash: `0x${terms.privateAgreementHash}`,
        capabilitiesHash: `0x${terms.capabilitiesHash}`,
        sellerNonce: `0x${terms.sellerNonce}`,
        acceptBeforeSeconds: terms.acceptBeforeSeconds,
        escrowExpirySeconds: terms.escrowExpirySeconds,
        mode: 0,
      }, `${ctx} iter=${i} all 16 EIP-712 message fields`);
    }

    // Hostile getters & extra keys on domain/terms -> EvmTermsError('INVALID_INPUT') with 0 getter hits!
    let evmGetterHits = 0;
    const getterDomain = { ...sampleDomain };
    Object.defineProperty(getterDomain, 'chainId', { enumerable: true, get() { evmGetterHits++; return '31337'; } });
    assert.throws(
      () => reviewedTermsRequest(sampleSeller, getterDomain, sampleTerms),
      err => err instanceof EvmTermsError && err.code === 'INVALID_INPUT',
      `${ctx} domain getter refused`,
    );
    const getterTerms = { ...sampleTerms };
    Object.defineProperty(getterTerms, 'orderId', { enumerable: true, get() { evmGetterHits++; return sampleTerms.orderId; } });
    assert.throws(
      () => reviewedTermsRequest(sampleSeller, sampleDomain, getterTerms),
      err => err instanceof EvmTermsError && err.code === 'INVALID_INPUT',
      `${ctx} terms getter refused`,
    );
    assert.throws(
      () => reviewedTermsRequest(sampleSeller, { ...sampleDomain, extra: 1 }, sampleTerms),
      err => err instanceof EvmTermsError && err.code === 'INVALID_INPUT',
      `${ctx} domain extra key refused`,
    );
    assert.throws(
      () => reviewedTermsRequest(sampleSeller, sampleDomain, { ...sampleTerms, extra: 1 }),
      err => err instanceof EvmTermsError && err.code === 'INVALID_INPUT',
      `${ctx} terms extra key refused`,
    );
    assert.equal(evmGetterHits, 0, `${ctx} EvmTerms getters never invoked`);

    // reviewedTransactionRequest with '0', >53-bit, and uint256 max values!
    const u256Max = (UINT256_LIMIT - 1n).toString();
    const over53 = '9007199254740993';
    for (const [val, non, expVal, expNon] of [
      ['0', '0', '0x0', '0x0'],
      ['255', '16', '0xff', '0x10'],
      [over53, '18446744073709551615', `0x${BigInt(over53).toString(16)}`, '0xffffffffffffffff'],
      [u256Max, '1', `0x${'f'.repeat(64)}`, '0x1'],
    ]) {
      assert.deepEqual(
        reviewedTransactionRequest({ chainId: '31337', from: sampleSeller, to: sampleDomain.verifyingContract, data: '0xabcd', value: val, nonce: non }),
        {
          method: 'eth_sendTransaction',
          params: [{ from: sampleSeller, to: sampleDomain.verifyingContract, data: '0xabcd', value: expVal, nonce: expNon, chainId: '0x7a69' }],
        },
        `${ctx} reviewedTransactionRequest val=${val} nonce=${non}`,
      );
    }

    // runLocalnetUiCommand: exhaustive ok/error/stale/factory/SharedArrayBuffer/non-backup coverage!
    const restoreBufOk = new Uint8Array(16).fill(0xaa);
    assert.deepEqual(
      await runLocalnetUiCommand(
        { type: 'backup.restore', bytes: restoreBufOk, sourcePassphrase: 'p1', destinationPassphrase: 'p2' },
        () => true,
        async () => ({ ok: true }),
      ),
      { ok: true },
      `${ctx} restore ok returned`,
    );
    assert.equal(restoreBufOk.every(b => b === 0), true, `${ctx} restore buffer wiped on ok`);

    const restoreBufErr = new Uint8Array(16).fill(0xa1);
    await assert.rejects(
      () => runLocalnetUiCommand(
        { type: 'backup.restore', bytes: restoreBufErr, sourcePassphrase: 'p1', destinationPassphrase: 'p2' },
        () => true,
        async () => { throw new Error('RESTORE_ERR'); },
      ),
      /RESTORE_ERR/,
      `${ctx} restore error propagates`,
    );
    assert.equal(restoreBufErr.every(b => b === 0), true, `${ctx} restore buffer wiped on error`);

    const verifyBufOk = new Uint8Array(16).fill(0xb1);
    assert.deepEqual(
      await runLocalnetUiCommand(
        { type: 'backup.verify', profileId: 'a'.repeat(32), bytes: verifyBufOk, passphrase: 'p1' },
        () => true,
        async () => ({ ok: true }),
      ),
      { ok: true },
      `${ctx} verify ok returned`,
    );
    assert.equal(verifyBufOk.every(b => b === 0), true, `${ctx} verify buffer wiped on ok`);

    const verifyBufErr = new Uint8Array(16).fill(0xbb);
    await assert.rejects(
      () => runLocalnetUiCommand(
        async () => ({ type: 'backup.verify', profileId: 'a'.repeat(32), bytes: verifyBufErr, passphrase: 'p1' }),
        () => true,
        async () => { throw new Error('FAIL'); },
      ),
      /FAIL/,
      `${ctx} verify error propagates`,
    );
    assert.equal(verifyBufErr.every(b => b === 0), true, `${ctx} verify buffer wiped on error`);

    const staleVerifyBuf = new Uint8Array(16).fill(0xcc);
    let requestCalls = 0;
    assert.equal(
      await runLocalnetUiCommand(
        { type: 'backup.verify', profileId: 'a'.repeat(32), bytes: staleVerifyBuf, passphrase: 'p1' },
        () => false,
        async () => { requestCalls++; return { ok: true }; },
      ),
      undefined,
      `${ctx} stale direct verify returns undefined`,
    );
    assert.equal(staleVerifyBuf.every(b => b === 0), true, `${ctx} stale direct verify buffer wiped`);

    // Async factory turning stale mid-flight (both backup.restore and backup.verify)!
    for (const kind of ['backup.restore', 'backup.verify']) {
      const buf = new Uint8Array(16).fill(0xd1);
      let isCurr = true;
      const out = await runLocalnetUiCommand(
        async () => {
          isCurr = false;
          return kind === 'backup.restore'
            ? { type: 'backup.restore', bytes: buf, sourcePassphrase: 'p1', destinationPassphrase: 'p2' }
            : { type: 'backup.verify', profileId: 'a'.repeat(32), bytes: buf, passphrase: 'p1' };
        },
        () => isCurr,
        async () => { requestCalls++; return { ok: true }; },
      );
      assert.equal(out, undefined, `${ctx} mid-flight stale factory (${kind}) returns undefined`);
      assert.equal(buf.every(b => b === 0), true, `${ctx} mid-flight stale factory (${kind}) buffer wiped`);
    }

    // Pre-stale factory never called; throwing factory propagates without calling request!
    let factoryCalls = 0;
    assert.equal(
      await runLocalnetUiCommand(
        async () => { factoryCalls++; return { type: 'status' }; },
        () => false,
        async () => { requestCalls++; return { ok: true }; },
      ),
      undefined,
      `${ctx} pre-stale factory returns undefined`,
    );
    assert.equal(factoryCalls, 0, `${ctx} pre-stale factory never invoked`);
    await assert.rejects(
      () => runLocalnetUiCommand(
        async () => { throw new Error('FACTORY_BOOM'); },
        () => true,
        async () => { requestCalls++; return { ok: true }; },
      ),
      /FACTORY_BOOM/,
      `${ctx} throwing factory propagates`,
    );
    assert.equal(requestCalls, 0, `${ctx} none of stale/throwing cases invoked request()`);

    // SharedArrayBuffer-backed Uint8Array in backup.verify remains un-erased (ArrayBuffer check in clearVerificationInput)!
    const sab = new SharedArrayBuffer(16);
    const sabView = new Uint8Array(sab).fill(0xdd);
    await runLocalnetUiCommand(
      { type: 'backup.verify', profileId: 'a'.repeat(32), bytes: sabView, passphrase: 'p1' },
      () => true,
      async () => ({ ok: true }),
    );
    assert.equal(sabView.every(b => b === 0xdd), true, `${ctx} SharedArrayBuffer verify view left untouched`);

    // Non-backup command passthrough
    assert.deepEqual(
      await runLocalnetUiCommand({ type: 'status' }, () => true, async cmd => ({ echoed: cmd.type })),
      { echoed: 'status' },
      `${ctx} non-backup command passthrough`,
    );
  }

  // 3) Exhaustive capturePendingMetadata over ALL 23 RuntimeOperations with seeded PRNG, realistic command fields, Reflect.ownKeys, and non-mutation!
  {
    const rng = mulberry32(0x5e020003);
    const ctx = 'seed=0x5e020003 tag=web-pending-meta';
    const profileBoundOps = [
      'unlock', 'exportEncrypted', 'saveTermsReview', 'listTermsReviews', 'deleteTermsReview',
      'listRecoveryReferences', 'listFavoriteReviews', 'setReviewFavorite', 'loadTradeTemplates',
      'previewTradeTemplateChange', 'commitTradeTemplateChange', 'cancelTradeTemplateChange',
      'verifyBackup', 'checkBackupVerification', 'planRetention',
    ];
    const globalOps = ['init', 'create', 'restore', 'status', 'listProfiles', 'lock', 'dispose', 'activity'];
    assert.equal(new Set([...profileBoundOps, ...globalOps]).size, 23, `${ctx} 23 disjoint RuntimeOperations`);
    assert.equal(profileBoundOps.length + globalOps.length, 23, `${ctx} exact 23 count`);

    for (let idx = 0; idx < profileBoundOps.length; idx++) {
      const op = profileBoundOps[idx];
      const profileId = randHex(rng, 32);
      const generation = randInt(rng, 1, 100_000);
      const requestId = randInt(rng, 1, 100_000);
      const bytes = new Uint8Array([randInt(rng, 1, 255), randInt(rng, 1, 255), randInt(rng, 1, 255)]);
      const bytesCopy = new Uint8Array(bytes);
      const cmd = {
        version: 1,
        requestId,
        generation,
        operation: op,
        profileId,
        passphrase: `SECRET_${randHex(rng, 16)}`,
        bytes,
        source: { kind: 'file' },
        recordId: randHex(rng, 32),
        favorite: idx % 2 === 0,
        expectedRevision: randInt(rng, 1, 50),
        offset: randInt(rng, 0, 10),
        change: { kind: 'upsert' },
        previewId: randHex(rng, 16),
        consent: true,
        nowMs: FIXED_NOW * 1000,
      };
      const meta = capturePendingMetadata(cmd);
      const meta2 = capturePendingMetadata(cmd);
      assert.notEqual(meta, cmd, `${ctx} fresh object identity ${op}`);
      assert.notEqual(meta, meta2, `${ctx} fresh object per call ${op}`);
      assert.deepEqual(meta, { operation: op, generation, profileId }, `${ctx} profile-bound ${op}`);
      assert.equal(Object.isFrozen(meta), true, `${ctx} frozen ${op}`);
      assert.deepEqual(Reflect.ownKeys(meta).sort(), ['generation', 'operation', 'profileId'], `${ctx} Reflect.ownKeys ${op}`);
      assert.equal(Object.values(meta).every(v => typeof v === 'string' || typeof v === 'number'), true, `${ctx} primitive-only ${op}`);
      assert.equal(Buffer.compare(bytes, bytesCopy), 0, `${ctx} input bytes unmutated ${op}`);
    }

    for (let idx = 0; idx < globalOps.length; idx++) {
      const op = globalOps[idx];
      const generation = randInt(rng, 1, 100_000);
      const requestId = randInt(rng, 1, 100_000);
      const bytes = new Uint8Array([randInt(rng, 1, 255), randInt(rng, 1, 255), randInt(rng, 1, 255)]);
      const bytesCopy = new Uint8Array(bytes);
      const cmd = {
        version: 1,
        requestId,
        generation,
        operation: op,
        profileId: randHex(rng, 32),
        ...(op === 'init' ? { config: { version: 1, ReleaseEnabled: 0, connectOrigins: [] } } : {}),
        passphrase: `SECRET_${randHex(rng, 16)}`,
        sourcePassphrase: `SRC_${randHex(rng, 16)}`,
        destinationPassphrase: `DST_${randHex(rng, 16)}`,
        bytes,
        nowMs: FIXED_NOW * 1000,
      };
      const meta = capturePendingMetadata(cmd);
      const meta2 = capturePendingMetadata(cmd);
      assert.notEqual(meta, cmd, `${ctx} fresh object identity ${op}`);
      assert.notEqual(meta, meta2, `${ctx} fresh object per call ${op}`);
      assert.deepEqual(meta, { operation: op, generation }, `${ctx} global ${op} never projects profileId or secrets`);
      assert.equal(Object.isFrozen(meta), true, `${ctx} frozen ${op}`);
      assert.deepEqual(Reflect.ownKeys(meta).sort(), ['generation', 'operation'], `${ctx} Reflect.ownKeys ${op}`);
      assert.equal(Object.values(meta).every(v => typeof v === 'string' || typeof v === 'number'), true, `${ctx} primitive-only ${op}`);
      assert.equal(Buffer.compare(bytes, bytesCopy), 0, `${ctx} input bytes unmutated ${op}`);
    }
  }
});
