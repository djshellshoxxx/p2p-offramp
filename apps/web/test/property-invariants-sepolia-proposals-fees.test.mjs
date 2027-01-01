import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { sha256 } from '@noble/hashes/sha2.js';
import { encodeSolanaTerms } from '../../../packages/domain/index.ts';
import { loadTestnetTrust } from '../scripts/testnet-trust.mjs';
import { writeTestnetTrust } from '../../../scripts/lib/testnet-fixture.mjs';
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
const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1));

function randHex(rng, length) {
  let out = '';
  for (let i = 0; i < length; i++) out += HEX[Math.floor(rng() * 16)];
  return out;
}

function randNonZeroAddr(rng) {
  for (;;) {
    const a = `0x${randHex(rng, 40)}`;
    if (a !== ZERO_ADDR) return a;
  }
}

const sha256Hex = bytes => Buffer.from(sha256(bytes)).toString('hex');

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
    // D2 invariant: default SEPOLIA_RELEASE_KEY_ID MUST remain null (KEY_UNPINNED fail-closed)!
    assert.equal(SEPOLIA_RELEASE_KEY_ID, null, `${ctx} D2 default pin must be null`);
    assert.equal(SEPOLIA_RELEASE_CHANNEL, 'sepolia-testnet', `${ctx} channel`);
    assert.deepEqual(SEPOLIA_RELEASE_ASSETS, {
      abi: 'contracts/evm/abi/BasicEscrow.json',
      registry: 'registry/testnet/sepolia.registry.json',
    }, `${ctx} exact 2-asset set`);

    for (let i = 0; i < 20; i++) {
      const k = randHex(rng, 64);
      assert.equal(isPinnedReleaseKey(k), false, `${ctx} iter=${i} default null pin always false`);
      assert.equal(isPinnedReleaseKey(k, k), true, `${ctx} iter=${i} exact 64-hex pin matches`);
      assert.equal(isPinnedReleaseKey(k, randHex(rng, 64)), false, `${ctx} iter=${i} different pin false`);
    }
    for (const badPin of [null, '', 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64)]) {
      assert.equal(isPinnedReleaseKey('a'.repeat(64), badPin), false, `${ctx} badPin=${String(badPin)}`);
    }

    // isSepolia & isSepoliaOnly exact identity checks (every single field mutation refused!).
    assert.equal(isSepolia(SEPOLIA_NETWORK), true, `${ctx} canonical SEPOLIA_NETWORK accepted`);
    assert.equal(isSepoliaOnly({ networks: [SEPOLIA_NETWORK] }), true, `${ctx} single-network Sepolia accepted`);
    assert.equal(isSepoliaOnly({ networks: [] }), false, `${ctx} empty registry refused`);
    assert.equal(isSepoliaOnly({ networks: [SEPOLIA_NETWORK, SEPOLIA_NETWORK] }), false, `${ctx} 2-network registry refused`);
    for (const mutation of [
      { id: 'mainnet' },
      { chain: 'solana' },
      { chainIdentity: '1' },
      { genesisHash: `0x${'1'.repeat(64)}` },
      { environment: 'mainnet' },
    ]) {
      assert.equal(isSepolia({ ...SEPOLIA_NETWORK, ...mutation }), false, `${ctx} mutated field refused ${Object.keys(mutation)[0]}`);
    }

    // End-to-end signed P-256 sepoliaRegistrySource verification in temp dir with guaranteed cleanup!
    const root = await mkdtemp(resolve(tmpdir(), 'p2p-pbt-sepolia-'));
    try {
      const { keyId, expiresAt } = await writeTestnetTrust(root);
      const { bundle } = await loadTestnetTrust(root, { pinnedKeyId: keyId });
      const nowBefore = expiresAt - 60;

      // Default null pin MUST refuse even a cryptographically valid signed bundle!
      assert.deepEqual(await sepoliaRegistrySource(structuredClone(bundle), () => nowBefore)(), { kind: 'failed' }, `${ctx} default null pin fails closed`);

      // Explicit matching pin succeeds (both ordinary and localProof labels)!
      const ready = await sepoliaRegistrySource(structuredClone(bundle), () => nowBefore, keyId, false)();
      assert.equal(ready.kind, 'ready', `${ctx} valid pinned bundle ready`);
      assert.equal(ready.label, 'sepolia-testnet', `${ctx} ordinary label`);
      assert.deepEqual(ready.samples, [], `${ctx} no synthetic samples`);
      assert.deepEqual(ready.trust, { keyId, sequence: 1, expiresAt }, `${ctx} exact trust metadata`);
      assert.equal(Object.isFrozen(ready.trust) && Object.isFrozen(ready.registry), true, `${ctx} frozen registry & trust`);

      const readyLocal = await sepoliaRegistrySource(structuredClone(bundle), () => nowBefore, keyId, true)();
      assert.equal(readyLocal.kind, 'ready', `${ctx} localProof bundle ready`);
      assert.equal(readyLocal.label, 'sepolia-local-proof', `${ctx} localProof label`);

      // Exact expiry boundary (now === expiresAt - 1 valid vs now === expiresAt failed)!
      assert.equal((await sepoliaRegistrySource(structuredClone(bundle), () => expiresAt - 1, keyId)()).kind, 'ready', `${ctx} expiresAt-1 ready`);
      assert.deepEqual(await sepoliaRegistrySource(structuredClone(bundle), () => expiresAt, keyId)(), { kind: 'failed' }, `${ctx} expiresAt expired`);

      // Legacy v1 format, tampered ABI, tampered registry, wrong keyId, extra/missing keys, and hostile getters MUST ALL fail closed!
      for (const legacyFmt of LEGACY_TESTNET_TRUST_FORMATS) {
        assert.deepEqual(await sepoliaRegistrySource({ ...bundle, format: legacyFmt }, () => nowBefore, keyId)(), { kind: 'failed' }, `${ctx} legacy ${legacyFmt} refused`);
      }
      assert.equal(TESTNET_TRUST_FORMAT, 'p2p-offramp/testnet-trust/v2', `${ctx} v2 format constant`);
      const badAbi = Buffer.from(bundle.abi, 'base64url');
      badAbi[0] ^= 0xff;
      assert.deepEqual(await sepoliaRegistrySource({ ...bundle, abi: badAbi.toString('base64url') }, () => nowBefore, keyId)(), { kind: 'failed' }, `${ctx} tampered ABI refused`);
      const badReg = Buffer.from(bundle.registry, 'base64url');
      badReg[badReg.length - 2] ^= 0xff;
      assert.deepEqual(await sepoliaRegistrySource({ ...bundle, registry: badReg.toString('base64url') }, () => nowBefore, keyId)(), { kind: 'failed' }, `${ctx} tampered registry refused`);
      assert.deepEqual(await sepoliaRegistrySource(structuredClone(bundle), () => nowBefore, 'f'.repeat(64))(), { kind: 'failed' }, `${ctx} wrong pinnedKeyId refused`);

      let bundleGetterHits = 0;
      const getterBundle = { ...bundle };
      Object.defineProperty(getterBundle, 'keyId', { enumerable: true, get() { bundleGetterHits++; return keyId; } });
      assert.deepEqual(await sepoliaRegistrySource(getterBundle, () => nowBefore, keyId)(), { kind: 'failed' }, `${ctx} getter bundle refused`);
      assert.equal(bundleGetterHits, 0, `${ctx} getter never invoked`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  // 2) Solana funding-proposal parsing, binary termsHash binding, record creation/decoding, WRONG_CHAIN & INTEGRITY_FAILURE guards!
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

    for (let i = 0; i < 12; i++) {
      const ctx = `seed=0x5e010002 tag=web-sol-prop iter=${i}`;
      const acceptBefore = 1_700_000_000 + i * 100;
      const terms = {
        acceptBeforeSeconds: String(acceptBefore),
        amountBaseUnits: String(randInt(rng, 1, 10_000_000_000)),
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
      assert.deepEqual(parsed.document, propDoc, `${ctx} parsed document parity`);
      assert.equal(Object.isFrozen(parsed) && Object.isFrozen(parsed.document) && Object.isFrozen(parsed.document.terms), true, `${ctx} frozen`);

      const rawOrigin = randHex(rng, 32);
      const originProfileId = rawOrigin === '0'.repeat(32) ? '1'.repeat(32) : rawOrigin;
      const created = await createSolanaFundingProposalRecord(propBytes, installedCfg, originProfileId);
      assert.equal(created.record.kind, 'trade', `${ctx} record kind trade`);
      assert.equal(created.record.schemaVersion, 1, `${ctx} record schemaVersion 1`);
      assert.equal(created.value.format, SOLANA_FUNDING_PROPOSAL_RECORD_FORMAT, `${ctx} record format`);
      assert.equal(created.value.binding.tradeId, expectedTermsHash, `${ctx} binding.tradeId matches termsHash`);
      assert.equal(created.value.role, 'seller', `${ctx} seller role`);

      const decoded = await decodeSolanaFundingProposalRecord(created.record);
      assert.deepEqual(decoded, created.value, `${ctx} create->decode round-trip exact`);

      // Tampering outer record.id OR inner binding.tradeId MUST fail INTEGRITY_FAILURE!
      const badId = created.record.id === 'a'.repeat(32) ? 'b'.repeat(32) : 'a'.repeat(32);
      await assertSolanaRejects(() => decodeSolanaFundingProposalRecord({ ...created.record, id: badId }), 'INTEGRITY_FAILURE', `${ctx} tampered record.id -> INTEGRITY_FAILURE`);
      const tamperedPayloadObj = { ...created.value, binding: { ...created.value.binding, tradeId: randHex(rng, 64) } };
      const tamperedPayload = Buffer.from(JSON.stringify(tamperedPayloadObj)).toString('base64url');
      await assertSolanaRejects(() => decodeSolanaFundingProposalRecord({ ...created.record, payload: tamperedPayload }), 'INTEGRITY_FAILURE', `${ctx} tampered tradeId -> INTEGRITY_FAILURE`);
    }

    // Negative proposal edges: WRONG_CHAIN on genesis/program mismatch, non-native SPL refused, UNSUPPORTED_VERSION, all-zero originProfileId refused!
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
    const validBytes = utf8.encode(JSON.stringify({ format: SOLANA_FUNDING_PROPOSAL_FORMAT, terms: baseTerms }));
    const wrongGenBytes = utf8.encode(JSON.stringify({ format: SOLANA_FUNDING_PROPOSAL_FORMAT, terms: { ...baseTerms, genesisHash: sellerKey } }));
    const wrongProgBytes = utf8.encode(JSON.stringify({ format: SOLANA_FUNDING_PROPOSAL_FORMAT, terms: { ...baseTerms, programId: sellerKey } }));
    const splBytes = utf8.encode(JSON.stringify({ format: SOLANA_FUNDING_PROPOSAL_FORMAT, terms: { ...baseTerms, assetKind: 'spl', mint: buyerKey, tokenProgram: programId } }));
    const badVerBytes = utf8.encode(JSON.stringify({ format: 'p2p-offramp/solana-local-funding-proposal/v2', terms: baseTerms }));

    await assertSolanaRejects(() => createSolanaFundingProposalRecord(wrongGenBytes, installedCfg, 'a'.repeat(32)), 'WRONG_CHAIN', `${ctxP} genesis mismatch -> WRONG_CHAIN`);
    await assertSolanaRejects(() => createSolanaFundingProposalRecord(wrongProgBytes, installedCfg, 'a'.repeat(32)), 'WRONG_CHAIN', `${ctxP} programId mismatch -> WRONG_CHAIN`);
    await assertSolanaRejects(() => parseSolanaFundingProposal(splBytes), 'INVALID_INPUT', `${ctxP} non-native SPL proposal refused`);
    await assertSolanaRejects(() => parseSolanaFundingProposal(badVerBytes), 'UNSUPPORTED_VERSION', `${ctxP} wrong format version refused`);
    await assertSolanaRejects(() => createSolanaFundingProposalRecord(validBytes, installedCfg, '0'.repeat(32)), 'INVALID_INPUT', `${ctxP} all-zero originProfileId refused`);
  }

  // 3) Solana manual-risk records & discoverSolanaWallets (16-wallet cap, dedupe, hostile getter isolation, cleanup)!
  {
    const rng = mulberry32(0x5e010003);
    const ctx = 'seed=0x5e010003 tag=web-sol-risk-disc';
    for (let i = 0; i < 12; i++) {
      const termsHash = randHex(rng, 64);
      const role = i % 2 === 0 ? 'seller' : 'buyer';
      const profileId = randHex(rng, 32);
      const key = riskKey(termsHash, role);
      assert.equal(key, `${role}:${termsHash}`, `${ctx} iter=${i} riskKey`);
      const id1 = await riskRecordId(profileId, key);
      const id2 = await riskRecordId(randHex(rng, 32), key);
      assert.match(id1, /^[0-9a-f]{32}$/, `${ctx} iter=${i} 32-hex recordId`);
      assert.notEqual(id1, id2, `${ctx} iter=${i} distinct profiles produce distinct riskRecordIds`);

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
      assert.equal(validRiskRecord(rec, riskKey(termsHash, role === 'seller' ? 'buyer' : 'seller')), false, `${ctx} iter=${i} cross-role key refused`);
      assert.equal(validRiskRecord(rec, riskKey(randHex(rng, 64), role)), false, `${ctx} iter=${i} cross-trade key refused`);
      assert.equal(validRiskRecord({ ...rec, kind: 'trade' }, key), false, `${ctx} iter=${i} wrong kind refused`);
      assert.equal(validRiskRecord({ ...rec, schemaVersion: 2 }, key), false, `${ctx} iter=${i} wrong schemaVersion refused`);
    }
    assert.throws(
      () => riskRecord('a'.repeat(32), { termsHash: 'a'.repeat(64), role: 'seller', disclosureVersion: 'manual-v1', sellerWithholdingAcknowledged: true, railReversibilityAcknowledged: true, deadlineRiskAcknowledged: true }, -1),
      err => err instanceof SolanaUiFailure && err.code === 'INVALID_INPUT',
      `${ctx} negative acceptedAtLocalMs refused`,
    );

    // discoverSolanaWallets with safe try/finally global window/CustomEvent restoration!
    const prevWindow = globalThis.window;
    const prevCustomEvent = globalThis.CustomEvent;
    let cleanup;
    try {
      const listeners = new Map();
      const dispatched = [];
      globalThis.CustomEvent = class MockCustomEvent {
        constructor(type, init) { this.type = type; this.detail = init?.detail; }
      };
      globalThis.window = {
        addEventListener(type, fn) { listeners.set(type, fn); },
        removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type); },
        dispatchEvent(ev) { dispatched.push(ev); },
      };
      const snapshots = [];
      cleanup = discoverSolanaWallets(list => snapshots.push(list));
      assert.equal(listeners.has('wallet-standard:register-wallet'), true, `${ctx} register listener installed`);
      assert.equal(dispatched.length, 1, `${ctx} app-ready dispatched once`);
      const regApi = dispatched[0].detail;
      assert.equal(Object.isFrozen(regApi), true, `${ctx} register api frozen`);

      // Register hostile getter wallet, oversized >80-char name, duplicate wallet, AND 20 distinct valid wallets -> capped strictly at 16!
      const hostileWallet = {};
      Object.defineProperty(hostileWallet, 'name', { enumerable: true, get() { throw new Error('HOSTILE'); } });
      const longNameWallet = { name: 'W'.repeat(81) };
      const dupWallet = { name: 'PhantomLocal' };
      const unregFirst = regApi.register(hostileWallet, longNameWallet, dupWallet, dupWallet);
      assert.equal(snapshots.at(-1).length, 1, `${ctx} hostile/long/dup filtered to 1`);
      assert.equal(snapshots.at(-1)[0].name, 'PhantomLocal', `${ctx} valid wallet registered`);

      const batch1 = Array.from({ length: 16 }, (_, k) => ({ name: `Wallet-${k}` }));
      regApi.register(...batch1);
      assert.equal(snapshots.at(-1).length, 16, `${ctx} exact 16-wallet cap enforced`);
      const batch2 = Array.from({ length: 4 }, (_, k) => ({ name: `Overflow-${k}` }));
      regApi.register(...batch2);
      assert.equal(snapshots.at(-1).length, 16, `${ctx} overflow wallets beyond 16 dropped`);

      // Unregister callback removes its own wallet cleanly!
      unregFirst();
      assert.equal(snapshots.at(-1).length, 15, `${ctx} unregister callback removed dupWallet`);

      // Cleanup removes listener and silences future registrations!
      cleanup();
      cleanup = undefined;
      assert.equal(listeners.size, 0, `${ctx} cleanup removed window listener`);
      const snapCountAfterClose = snapshots.length;
      regApi.register({ name: 'AfterClose' });
      assert.equal(snapshots.length, snapCountAfterClose, `${ctx} post-cleanup register emits nothing`);
    } finally {
      cleanup?.();
      if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
      if (prevCustomEvent === undefined) delete globalThis.CustomEvent; else globalThis.CustomEvent = prevCustomEvent;
    }
  }
});

test('PBT: localnet fee-preview, reviewedTermsRequest/TransactionRequest, runLocalnetUiCommand buffer wiping, and exhaustive capturePendingMetadata invariants', async () => {
  // 1) transactionFeeFields & readFeePreview: privacy (never exposes full balance), uint256 overflow -> null, WRONG_CHAIN, CANCELLED!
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
      const value = BigInt(randInt(rng, 0, 10_000_000));
      const fee = gas * gasPrice;
      const total = value + fee;
      const balMode = i % 4;
      const secretBalance = balMode === 0
        ? (total + 999_999_999_999n).toString() // sufficient
        : balMode === 1
          ? (value > 0n ? (value - 1n).toString() : '0') // below value
          : balMode === 2
            ? (fee > 0n ? (total - 1n).toString() : total.toString()) // below total
            : null; // unavailable balance

      const prepared = { ...preparedBase, value: value.toString() };
      const req = async ({ method }) => {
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

      const fields = transactionFeeFields(prepared, quote);
      const rendered = JSON.stringify(fields);
      // Full account balance MUST NEVER be exposed in displayed fields!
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

    // Edge refusals: non-31337 prepared -> WRONG_CHAIN; provider switches chain mid-read -> WRONG_CHAIN; uint256 overflow -> null; pre-aborted -> CANCELLED; null quote display!
    const ctxF = 'seed=0x5e020001 tag=web-fee-edges';
    assert.equal(transactionFeeFields(preparedBase, null).some(f => f.value.includes('Estimate unavailable.')), true, `${ctxF} null quote display`);
    await assertLocalnetRejects(
      () => readFeePreview({ request: async () => '0x7a69', prepared: { ...preparedBase, chainId: '1' }, signal: new AbortController().signal, assertCurrent: () => {} }),
      'WRONG_CHAIN',
      `${ctxF} non-31337 prepared -> WRONG_CHAIN`,
    );
    await assertLocalnetRejects(
      () => readFeePreview({ request: async () => '0x1', prepared: preparedBase, signal: new AbortController().signal, assertCurrent: () => {} }),
      'WRONG_CHAIN',
      `${ctxF} provider wrong chainId -> WRONG_CHAIN`,
    );
    const ac = new AbortController();
    ac.abort();
    await assertLocalnetRejects(
      () => readFeePreview({ request: async () => '0x7a69', prepared: preparedBase, signal: ac.signal, assertCurrent: () => {} }),
      'CANCELLED',
      `${ctxF} pre-aborted -> CANCELLED`,
    );
    // uint256 overflow (gas * gasPrice >= 2^256) returns null cleanly instead of wrapping!
    const halfMax = (UINT256_LIMIT >> 1n).toString(16);
    const overflowQuote = await readFeePreview({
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
    assert.equal(overflowQuote, null, `${ctxF} uint256 fee overflow returns null`);
  }

  // 2) reviewedTermsRequest & reviewedTransactionRequest + runLocalnetUiCommand buffer wiping!
  {
    const rng = mulberry32(0x5e020002);
    const ctx = 'seed=0x5e020002 tag=web-review-ui';
    const seller = randNonZeroAddr(rng);
    const buyer = randNonZeroAddr(rng);
    const verifyingContract = randNonZeroAddr(rng);
    const token = randNonZeroAddr(rng);
    const domain = { chainId: '31337', verifyingContract };
    const terms = {
      orderId: randHex(rng, 64),
      revision: '3',
      networkId: 'local-evm',
      deploymentId: 'escrow-local-v1',
      seller,
      buyer,
      assetKind: 'erc20',
      asset: token,
      amountBaseUnits: '123456789',
      privateAgreementHash: randHex(rng, 64),
      capabilitiesHash: '0'.repeat(64),
      acceptBeforeSeconds: '1700000600',
      escrowExpirySeconds: '1700003600',
      sellerNonce: randHex(rng, 64),
    };
    const typedReq = reviewedTermsRequest(seller, domain, terms);
    assert.equal(typedReq.method, 'eth_signTypedData_v4', `${ctx} method`);
    assert.equal(typedReq.params[0], seller, `${ctx} account`);
    const parsedTyped = JSON.parse(typedReq.params[1]);
    assert.equal(parsedTyped.primaryType, 'TradeTerms', `${ctx} primaryType`);
    assert.equal(parsedTyped.domain.chainId, '31337', `${ctx} domain chainId`);
    assert.equal(parsedTyped.domain.verifyingContract, verifyingContract, `${ctx} verifyingContract`);
    assert.equal(parsedTyped.message.v, 1, `${ctx} message.v`);
    assert.equal(parsedTyped.message.mode, 0, `${ctx} message.mode`);
    assert.equal(parsedTyped.message.assetKind, 1, `${ctx} erc20 assetKind=1`);
    assert.equal(parsedTyped.message.orderId, `0x${terms.orderId}`, `${ctx} 0x-prefixed orderId`);

    const txReq = reviewedTransactionRequest({ chainId: '31337', from: seller, to: verifyingContract, data: '0xabcd', value: '255', nonce: '16' });
    assert.deepEqual(txReq, {
      method: 'eth_sendTransaction',
      params: [{ from: seller, to: verifyingContract, data: '0xabcd', value: '0xff', nonce: '0x10', chainId: '0x7a69' }],
    }, `${ctx} exact hex-encoded tx request`);

    // runLocalnetUiCommand wipes backup.restore and backup.verify buffers across ok, error, and stale current()!
    const restoreBuf = new Uint8Array(16).fill(0xaa);
    const out1 = await runLocalnetUiCommand(
      { type: 'backup.restore', bytes: restoreBuf, sourcePassphrase: 'p1', destinationPassphrase: 'p2' },
      () => true,
      async () => ({ ok: true }),
    );
    assert.deepEqual(out1, { ok: true }, `${ctx} restore returned`);
    assert.equal(restoreBuf.every(b => b === 0), true, `${ctx} restore buffer wiped on ok`);

    const verifyBuf = new Uint8Array(16).fill(0xbb);
    await assert.rejects(
      () => runLocalnetUiCommand(
        async () => ({ type: 'backup.verify', profileId: 'a'.repeat(32), bytes: verifyBuf, passphrase: 'p1' }),
        () => true,
        async () => { throw new Error('FAIL'); },
      ),
      /FAIL/,
      `${ctx} verify error propagates`,
    );
    assert.equal(verifyBuf.every(b => b === 0), true, `${ctx} verify buffer wiped on error`);

    const staleVerifyBuf = new Uint8Array(16).fill(0xcc);
    let requestCalls = 0;
    const staleRes = await runLocalnetUiCommand(
      { type: 'backup.verify', profileId: 'a'.repeat(32), bytes: staleVerifyBuf, passphrase: 'p1' },
      () => false,
      async () => { requestCalls++; return { ok: true }; },
    );
    assert.equal(staleRes, undefined, `${ctx} stale current() returns undefined`);
    assert.equal(requestCalls, 0, `${ctx} stale current() skips request`);
    assert.equal(staleVerifyBuf.every(b => b === 0), true, `${ctx} stale direct verify buffer STILL wiped`);
  }

  // 3) Exhaustive capturePendingMetadata over ALL 23 RuntimeOperations: exact profile-bound partition, frozen primitive-only projection, zero secret/payload copying!
  {
    const ctx = 'seed=0x5e020003 tag=web-pending-meta';
    const profileBoundOps = [
      'unlock', 'exportEncrypted', 'saveTermsReview', 'listTermsReviews', 'deleteTermsReview',
      'listRecoveryReferences', 'listFavoriteReviews', 'setReviewFavorite', 'loadTradeTemplates',
      'previewTradeTemplateChange', 'commitTradeTemplateChange', 'cancelTradeTemplateChange',
      'verifyBackup', 'checkBackupVerification', 'planRetention',
    ];
    const globalOps = ['init', 'create', 'restore', 'status', 'listProfiles', 'lock', 'dispose', 'activity'];
    assert.equal(profileBoundOps.length + globalOps.length, 23, `${ctx} exact 23 RuntimeOperations`);

    for (let idx = 0; idx < profileBoundOps.length; idx++) {
      const op = profileBoundOps[idx];
      const profileId = idx.toString(16).padStart(32, '0');
      const meta = capturePendingMetadata({
        version: 1,
        requestId: 900 + idx,
        generation: idx + 1,
        operation: op,
        profileId,
        passphrase: 'TOP_SECRET_PASSPHRASE',
        bytes: new Uint8Array([1, 2, 3]),
      });
      assert.deepEqual(meta, { operation: op, generation: idx + 1, profileId }, `${ctx} profile-bound ${op}`);
      assert.equal(Object.isFrozen(meta), true, `${ctx} frozen ${op}`);
      assert.deepEqual(Object.keys(meta).sort(), ['generation', 'operation', 'profileId'], `${ctx} closed keys ${op}`);
    }
    for (let idx = 0; idx < globalOps.length; idx++) {
      const op = globalOps[idx];
      const meta = capturePendingMetadata({
        version: 1,
        requestId: 100 + idx,
        generation: idx + 10,
        operation: op,
        passphrase: 'TOP_SECRET_PASSPHRASE',
        sourcePassphrase: 'SECRET_SRC',
        destinationPassphrase: 'SECRET_DST',
        bytes: new Uint8Array([4, 5, 6]),
      });
      assert.deepEqual(meta, { operation: op, generation: idx + 10 }, `${ctx} global ${op}`);
      assert.equal(Object.isFrozen(meta), true, `${ctx} frozen ${op}`);
      assert.deepEqual(Object.keys(meta).sort(), ['generation', 'operation'], `${ctx} closed keys ${op}`);
    }
  }
});
