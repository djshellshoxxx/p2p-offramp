import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256 } from '@noble/hashes/sha2.js';
import { MAX_BACKUP_BYTES, parseRegistryBytes } from '../../../packages/schemas/index.ts';
import { EVENT_SIGNATURES, topicOf } from '../../../packages/wallet/localnet.ts';
import {
  LOCALNET_CONFIG_FORMAT,
  LOCALNET_CHAIN_ID,
  LocalnetConfigError,
  parseLocalnetRelayUrl,
  localnetConfigDocument,
  parseLocalnetConfig,
} from '../src/localnet/config.ts';
import {
  LocalnetFailure,
  clearVerificationInput,
  parseManualRiskAcknowledgement,
  parseLocalnetCommand,
} from '../src/localnet/validation.ts';
import { nextErc20Approval, erc20FundingReady, readErc20FundingState } from '../src/localnet/erc20-funding.ts';
import { settlementView } from '../src/localnet/settlement.ts';
import { LOCALNET_RELAY_ENDPOINT, createLocalnetRelayRoute } from '../src/localnet/relay-route.ts';
import {
  SolanaUiFailure,
  clearVerificationInput as clearSolanaVerificationInput,
  parseMigrationReview,
  parseRiskAcknowledgement,
  isLockedCommand,
  parseSolanaCommand,
} from '../src/solana-localnet/validation.ts';
import {
  SOLANA_LOCALNET_FORMAT,
  parseSolanaRpcUrl,
  solanaLocalnetConfigDocument,
  parseSolanaLocalnetConfig,
} from '../src/solana-localnet/config.ts';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const HEX = '0123456789abcdef';
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const UINT256_MAX = (1n << 256n) - 1n;
const utf8 = new TextEncoder();
const pick = (rng, list) => list[Math.floor(rng() * list.length)];
const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1));

function randHex(rng, length) {
  let out = '';
  for (let i = 0; i < length; i++) out += HEX[Math.floor(rng() * 16)];
  return out;
}

function randNonZeroAddress(rng) {
  for (;;) {
    const a = `0x${randHex(rng, 40)}`;
    if (a !== ZERO_ADDRESS) return a;
  }
}

function randBase64url32(rng) {
  const bytes = new Uint8Array(32);
  for (let k = 0; k < 32; k++) bytes[k] = Math.floor(rng() * 256);
  return Buffer.from(bytes).toString('base64url');
}

function randUint256(rng) {
  let v = 0n;
  for (let k = 0; k < 8; k++) v = (v << 32n) | BigInt(Math.floor(rng() * 0x1_0000_0000));
  return v;
}

const wordFromBigInt = val => BigInt(val).toString(16).padStart(64, '0');
const wordFromAddr = addr => `000000000000000000000000${addr.slice(2)}`;
const sha256Hex = text => Buffer.from(sha256(utf8.encode(text))).toString('hex');

function assertLocalnetThrows(fn, code, ctx) {
  assert.throws(fn, err => err instanceof LocalnetFailure && err.code === code, ctx);
}

async function assertLocalnetRejects(fn, code, ctx) {
  await assert.rejects(fn, err => err instanceof LocalnetFailure && err.code === code, ctx);
}

function assertLocalnetConfigThrows(fn, code, ctx) {
  assert.throws(fn, err => err instanceof LocalnetConfigError && err.code === code, ctx);
}

async function assertLocalnetConfigRejects(fn, code, ctx) {
  await assert.rejects(fn, err => err instanceof LocalnetConfigError && err.code === code, ctx);
}

function assertSolanaUiThrows(fn, code, ctx) {
  assert.throws(fn, err => err instanceof SolanaUiFailure && err.code === code, ctx);
}

function assertSolanaConfigThrows(fn, ctx) {
  assert.throws(fn, err => err instanceof Error && err.message === 'SOLANA_LOCALNET_CONFIG_INVALID', ctx);
}

async function assertSolanaConfigRejects(fn, ctx) {
  await assert.rejects(fn, err => err instanceof Error && err.message === 'SOLANA_LOCALNET_CONFIG_INVALID', ctx);
}

function assertRouteRefused(fn, ctx) {
  assert.throws(fn, err => err instanceof Error && err.message === 'LOCALNET_ROUTE_REFUSED', ctx);
}

function buildEvmLocalnetRegistry(rng, { port = 8545, host = '127.0.0.1', deploymentCount = 1, chainIdentity = LOCALNET_CHAIN_ID, environment = 'local' } = {}) {
  const deployments = Array.from({ length: deploymentCount }, (_, idx) => ({
    id: `escrow-local-v${idx + 1}`,
    address: randNonZeroAddress(rng),
    protocolVersion: 1,
    artifactSha256: randHex(rng, 64),
    runtime: { kind: 'evm-code', keccak256: randHex(rng, 64), upgradeable: false },
    supportedAssetIds: ['native', 'test-usd'],
  }));
  const endpointUrl = environment === 'local' ? `http://${host}:${port}/` : 'https://rpc.example.invalid/';
  const obj = {
    version: 1,
    releaseId: `local-evm-${port}-${deploymentCount}`,
    networks: [
      {
        id: 'local-evm',
        chain: 'evm',
        chainIdentity,
        genesisHash: `0x${randHex(rng, 64)}`,
        endpoints: [{ id: 'local-node', url: endpointUrl }],
        finality: { kind: 'evm-finalized-tag' },
        assets: [
          { id: 'native', kind: 'native', address: null, decimals: 18, transferPolicy: 'exact-transfer' },
          { id: 'test-usd', kind: 'erc20', address: randNonZeroAddress(rng), decimals: 6, transferPolicy: 'exact-transfer' },
        ],
        deployments,
        environment,
      },
    ],
  };
  return obj;
}

function buildSolanaLocalnetRegistry(port, {
  commitment = 'finalized',
  environment = 'local',
  rpcUrl = environment === 'local' ? `http://127.0.0.1:${port}/` : 'https://rpc.example.invalid/',
  upgradeAuthority = null,
  asset = { id: 'sol', kind: 'native', address: null, decimals: 9, transferPolicy: 'exact-transfer' },
  extraDeployment = false,
  extraNetwork = false,
  extraEndpoint = false,
  extraAsset = false,
} = {}) {
  const baseDeploy = {
    id: 'escrow-v1',
    address: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
    protocolVersion: 1,
    artifactSha256: 'a'.repeat(64),
    runtime: { kind: 'solana-program', programDataSha256: 'b'.repeat(64), upgradeAuthority },
    supportedAssetIds: [asset.id],
  };
  const baseNet = {
    id: 'solana-localnet',
    chain: 'solana',
    chainIdentity: '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY',
    genesisHash: '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY',
    endpoints: extraEndpoint
      ? [{ id: 'rpc1', url: rpcUrl }, { id: 'rpc2', url: `http://127.0.0.1:${port === 8899 ? 8898 : 8899}/` }]
      : [{ id: 'rpc', url: rpcUrl }],
    finality: { kind: 'solana-commitment', commitment },
    assets: extraAsset
      ? [asset, { id: 'usdc', kind: 'spl', address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6, transferPolicy: 'exact-transfer' }]
      : [asset],
    deployments: extraDeployment
      ? [baseDeploy, { ...baseDeploy, id: 'escrow-v2', address: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr' }]
      : [baseDeploy],
    environment,
  };
  return {
    version: 1,
    releaseId: `sol-local-${port}`,
    networks: extraNetwork
      ? [baseNet, { ...baseNet, id: 'solana-localnet-2', chainIdentity: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', genesisHash: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr' }]
      : [baseNet],
  };
}

test('PBT: EVM localnet config, command validation, ERC-20 approval & RPC reader, settlementView integrity, and stateful loopback relay-route brokerage', async () => {
  const rng = mulberry32(0x10ca0001);

  // 1) apps/web/src/localnet/config.ts: randomized localnetConfigDocument / parseLocalnetConfig / parseLocalnetRelayUrl round-trips & all 5 LocalnetConfigCode edges.
  for (let i = 0; i < 12; i++) {
    const ctx = `seed=0x10ca0001 tag=web-evm-cfg iter=${i}`;
    const port = i === 0 ? 1 : i === 1 ? 65535 : randInt(rng, 1024, 60000);
    const useIpv6 = i % 3 === 1;
    const relayHost = useIpv6 ? '[::1]' : '127.0.0.1';
    const relayUrl = `ws://${relayHost}:${port}/`;
    const parsedRelay = parseLocalnetRelayUrl(relayUrl);
    assert.deepEqual(parsedRelay, { url: relayUrl, origin: `ws://${relayHost}:${port}` }, `${ctx} parseLocalnetRelayUrl`);
    assert.equal(Object.isFrozen(parsedRelay), true, `${ctx} relay parsed frozen`);

    const deploymentCount = randInt(rng, 1, 4);
    const regObj = buildEvmLocalnetRegistry(rng, { port: randInt(rng, 1024, 60000), host: relayHost, deploymentCount });
    const registryJson = JSON.stringify(regObj);
    const registrySha256 = sha256Hex(registryJson);
    const escrowLayouts = Object.fromEntries(
      regObj.networks[0].deployments.map(d => [d.runtime.keccak256, 'canonical-get-trade-v1']),
    );
    const doc = localnetConfigDocument(
      i % 2 === 0
        ? { registryJson, registrySha256, escrowLayouts, relayUrl }
        : { registryBytes: utf8.encode(registryJson), registrySha256, escrowLayouts, relayUrl },
    );
    assert.equal(doc.format, LOCALNET_CONFIG_FORMAT, `${ctx} doc format`);
    assert.equal(doc.ReleaseEnabled, 0, `${ctx} doc ReleaseEnabled=0`);
    assert.equal(Object.isFrozen(doc), true, `${ctx} doc frozen`);

    const cfg = await parseLocalnetConfig(JSON.parse(JSON.stringify(doc)));
    assert.equal(cfg.ReleaseEnabled, 0, `${ctx} cfg ReleaseEnabled=0`);
    assert.equal(cfg.registrySha256, registrySha256, `${ctx} cfg sha256`);
    assert.equal(cfg.relayUrl, relayUrl, `${ctx} cfg relayUrl`);
    assert.equal(cfg.relayOrigin, `ws://${relayHost}:${port}`, `${ctx} cfg relayOrigin`);
    assert.equal(cfg.network.chainIdentity, LOCALNET_CHAIN_ID, `${ctx} cfg chainId 31337`);
    assert.deepEqual(cfg.escrowLayouts, escrowLayouts, `${ctx} cfg escrowLayouts`);
    assert.equal(Object.isFrozen(cfg), true, `${ctx} cfg frozen`);
  }

  // Exact negative edges for ALL 5 LocalnetConfigCode values + zero-getter reflection.
  {
    const edgeRng = mulberry32(0x10ca00fe);
    const ctx = 'seed=0x10ca00fe tag=web-evm-cfg-edges';
    for (const badRelay of [
      'ws://127.0.0.1:0/',
      'ws://127.0.0.1:80/',
      'ws://127.0.0.1:65536/',
      'ws://127.0.0.1:7777',
      'ws://127.0.0.1:7777/relay',
      'ws://localhost:7777/',
      'wss://127.0.0.1:7777/',
      'ws://user@127.0.0.1:7777/',
      'ws://127.0.0.1:7777/?a=1',
      'ws://127.0.0.1:7777/#frag',
      `ws://127.0.0.1:7777/${'a'.repeat(50)}`,
    ]) {
      assertLocalnetConfigThrows(() => parseLocalnetRelayUrl(badRelay), 'LOCALNET_RELAY_URL', `${ctx} badRelay=${badRelay}`);
    }

    const baseReg = buildEvmLocalnetRegistry(edgeRng, { port: 8545, deploymentCount: 1 });
    const baseJson = JSON.stringify(baseReg);
    const baseSha = sha256Hex(baseJson);
    const runtimeKey = baseReg.networks[0].deployments[0].runtime.keccak256;
    const baseLayouts = { [runtimeKey]: 'canonical-get-trade-v1' };
    const baseDoc = localnetConfigDocument({
      registryJson: baseJson,
      registrySha256: baseSha,
      escrowLayouts: baseLayouts,
      relayUrl: 'ws://127.0.0.1:18501/',
    });

    // LOCALNET_CONFIG_INVALID: ReleaseEnabled variants, wrong format, both/neither registry input, extra key, hostile getter.
    for (const badRel of [1, '0', false, null]) {
      await assertLocalnetConfigRejects(() => parseLocalnetConfig({ ...baseDoc, ReleaseEnabled: badRel }), 'LOCALNET_CONFIG_INVALID', `${ctx} ReleaseEnabled=${String(badRel)}`);
    }
    await assertLocalnetConfigRejects(() => parseLocalnetConfig({ ...baseDoc, format: 'p2p-offramp/localnet-config/v2' }), 'LOCALNET_CONFIG_INVALID', `${ctx} bad format`);
    await assertLocalnetConfigRejects(() => parseLocalnetConfig({ ...baseDoc, extra: 1 }), 'LOCALNET_CONFIG_INVALID', `${ctx} extra key`);
    assertLocalnetConfigThrows(() => localnetConfigDocument({ registryJson: baseJson, registryBytes: utf8.encode(baseJson), registrySha256: baseSha, escrowLayouts: baseLayouts, relayUrl: 'ws://127.0.0.1:18501/' }), 'LOCALNET_CONFIG_INVALID', `${ctx} both json & bytes`);
    assertLocalnetConfigThrows(() => localnetConfigDocument({ registrySha256: baseSha, escrowLayouts: baseLayouts, relayUrl: 'ws://127.0.0.1:18501/' }), 'LOCALNET_CONFIG_INVALID', `${ctx} neither json nor bytes`);

    let cfgGetterHits = 0;
    const getterDoc = { ...baseDoc };
    Object.defineProperty(getterDoc, 'ReleaseEnabled', { enumerable: true, get() { cfgGetterHits++; return 0; } });
    await assertLocalnetConfigRejects(() => parseLocalnetConfig(getterDoc), 'LOCALNET_CONFIG_INVALID', `${ctx} getter ReleaseEnabled refused`);
    assert.equal(cfgGetterHits, 0, `${ctx} getter never invoked`);

    // LOCALNET_REGISTRY: empty bytes, bad digest, mismatched digest, corrupt base64url.
    assertLocalnetConfigThrows(() => localnetConfigDocument({ registryJson: '', registrySha256: baseSha, escrowLayouts: baseLayouts, relayUrl: 'ws://127.0.0.1:18501/' }), 'LOCALNET_REGISTRY', `${ctx} empty registry`);
    await assertLocalnetConfigRejects(() => parseLocalnetConfig({ ...baseDoc, registrySha256: '0'.repeat(64) }), 'LOCALNET_REGISTRY', `${ctx} sha256 mismatch`);
    await assertLocalnetConfigRejects(() => parseLocalnetConfig({ ...baseDoc, registry: '***bad***' }), 'LOCALNET_REGISTRY', `${ctx} bad base64url`);

    // LOCALNET_NETWORK: wrong chainId, wrong environment, non-loopback RPC, 2 networks.
    const makeDocFromReg = reg => {
      const json = JSON.stringify(reg);
      parseRegistryBytes(utf8.encode(json)); // Prove mutation passes registry schema so parseLocalnetConfig enforces LOCALNET_NETWORK directly.
      const layouts = Object.fromEntries(reg.networks[0].deployments.map(d => [d.runtime.keccak256, 'canonical-get-trade-v1']));
      return localnetConfigDocument({ registryJson: json, registrySha256: sha256Hex(json), escrowLayouts: layouts, relayUrl: 'ws://127.0.0.1:18501/' });
    };
    await assertLocalnetConfigRejects(() => parseLocalnetConfig(makeDocFromReg(buildEvmLocalnetRegistry(edgeRng, { chainIdentity: '1' }))), 'LOCALNET_NETWORK', `${ctx} mainnet chainId refused`);
    await assertLocalnetConfigRejects(() => parseLocalnetConfig(makeDocFromReg(buildEvmLocalnetRegistry(edgeRng, { environment: 'testnet' }))), 'LOCALNET_NETWORK', `${ctx} testnet env refused`);
    const nonLoopbackReg = buildEvmLocalnetRegistry(edgeRng);
    nonLoopbackReg.networks[0].endpoints[0].url = 'https://rpc.example.invalid/';
    await assertLocalnetConfigRejects(() => parseLocalnetConfig(makeDocFromReg(nonLoopbackReg)), 'LOCALNET_NETWORK', `${ctx} non-loopback RPC refused`);
    const twoNetReg = buildEvmLocalnetRegistry(edgeRng);
    twoNetReg.networks.push({ ...structuredClone(twoNetReg.networks[0]), id: 'local-evm-2', chainIdentity: '31338' });
    await assertLocalnetConfigRejects(() => parseLocalnetConfig(makeDocFromReg(twoNetReg)), 'LOCALNET_NETWORK', `${ctx} 2 networks refused`);

    // LOCALNET_ESCROW_LAYOUTS: empty, >16 keys, unknown layout value, extra/missing runtime key mismatch.
    assertLocalnetConfigThrows(() => localnetConfigDocument({ registryJson: baseJson, registrySha256: baseSha, escrowLayouts: {}, relayUrl: 'ws://127.0.0.1:18501/' }), 'LOCALNET_ESCROW_LAYOUTS', `${ctx} empty layouts`);
    assertLocalnetConfigThrows(() => localnetConfigDocument({ registryJson: baseJson, registrySha256: baseSha, escrowLayouts: { [runtimeKey]: 'other-layout' }, relayUrl: 'ws://127.0.0.1:18501/' }), 'LOCALNET_ESCROW_LAYOUTS', `${ctx} bad layout value`);
    const tooManyLayouts = Object.fromEntries(Array.from({ length: 17 }, (_, k) => [k.toString(16).padStart(64, '0'), 'canonical-get-trade-v1']));
    assertLocalnetConfigThrows(() => localnetConfigDocument({ registryJson: baseJson, registrySha256: baseSha, escrowLayouts: tooManyLayouts, relayUrl: 'ws://127.0.0.1:18501/' }), 'LOCALNET_ESCROW_LAYOUTS', `${ctx} >16 layouts refused`);
    await assertLocalnetConfigRejects(
      () => parseLocalnetConfig({ ...baseDoc, escrowLayouts: { ...baseLayouts, [randHex(edgeRng, 64)]: 'canonical-get-trade-v1' } }),
      'LOCALNET_ESCROW_LAYOUTS',
      `${ctx} extra unmapped layout key refused`,
    );
  }

  // 2) Randomized EVM parseLocalnetCommand + parseManualRiskAcknowledgement + full deepEqual & exact boundaries.
  for (let i = 0; i < 20; i++) {
    const ctx = `seed=0x10ca0001 tag=web-evm-cmd iter=${i}`;
    const amountDigits = i === 0 ? 1 : i === 1 ? 38 : randInt(rng, 1, 38);
    const amount = String(randInt(rng, 1, 9)) + Array.from({ length: amountDigits - 1 }, () => randInt(rng, 0, 9)).join('');
    const currency = Array.from({ length: 3 }, () => String.fromCharCode(65 + randInt(rng, 0, 25))).join('');
    const assetId = `asset-${randHex(rng, 8)}`;
    const adCmd = parseLocalnetCommand({ type: 'ad.publish', assetId, amountBaseUnits: amount, currency });
    assert.deepEqual(adCmd, { type: 'ad.publish', assetId, amountBaseUnits: amount, currency }, `${ctx} ad.publish full match`);

    const acceptFor = i === 0 ? 180 : i === 1 ? 1800 : randInt(rng, 180, 1800);
    const escrowFor = i === 0 ? 2100 : i === 1 ? 604800 : randInt(rng, 2100, 604800);
    const fiatScale = randInt(rng, 0, 6);
    const offerIn = {
      type: 'review.prepare',
      action: 'offer',
      sessionId: `sess-${randHex(rng, 16)}`,
      fiatMinorUnits: amount,
      fiatScale,
      paymentInstructions: `SEPA ref ${i}`,
      acceptForSeconds: acceptFor,
      escrowForSeconds: escrowFor,
    };
    const offerCmd = parseLocalnetCommand(offerIn);
    assert.deepEqual(offerCmd, offerIn, `${ctx} offer full match`);

    const termsHash = randHex(rng, 64);
    const role = i % 2 === 0 ? 'buyer' : 'seller';
    const ackIn = {
      termsHash,
      role,
      disclosureVersion: 'manual-v1',
      sellerWithholdingAcknowledged: true,
      railReversibilityAcknowledged: true,
      deadlineRiskAcknowledged: true,
    };
    assert.deepEqual(parseManualRiskAcknowledgement(ackIn), ackIn, `${ctx} manualRisk full match`);

    const p1 = randHex(rng, 32);
    const p2 = randHex(rng, 32);
    if (p1 !== p2) {
      const adoptIn = { type: 'profile.adoptRestored', profileId: p1, sourceProfileId: p2, passphrase: 'valid local passphrase', confirmed: true };
      assert.deepEqual(parseLocalnetCommand(adoptIn), adoptIn, `${ctx} adoptRestored full match`);
    }

    // Cover session.cancel (null tradeId allowed) vs session.reject (non-null tradeId), ad.withdraw, receipt.check, approval.recover, backup.exportLocked.
    const endId = randHex(rng, 32);
    const cancelNull = { type: 'session.cancel', sessionId: `s-${i}`, endId, tradeId: null };
    assert.deepEqual(parseLocalnetCommand(cancelNull), cancelNull, `${ctx} session.cancel null tradeId`);
    const rejectCmd = { type: 'session.reject', sessionId: `s-${i}`, endId, tradeId: termsHash };
    assert.deepEqual(parseLocalnetCommand(rejectCmd), rejectCmd, `${ctx} session.reject tradeId`);
    const withdrawIn = { type: 'ad.withdraw', adKey: `${randHex(rng, 64)}:p2p-offramp:v1:${randHex(rng, 64)}`, eventId: randHex(rng, 64) };
    assert.deepEqual(parseLocalnetCommand(withdrawIn), withdrawIn, `${ctx} ad.withdraw`);
    const txHash = `0x${randHex(rng, 64)}`;
    assert.deepEqual(parseLocalnetCommand({ type: 'receipt.check', tradeId: termsHash, hash: txHash }), { type: 'receipt.check', tradeId: termsHash, hash: txHash }, `${ctx} receipt.check`);
    const intentId = randBase64url32(rng);
    assert.deepEqual(parseLocalnetCommand({ type: 'approval.recover', tradeId: termsHash, intentId, hash: txHash }), { type: 'approval.recover', tradeId: termsHash, intentId, hash: txHash }, `${ctx} approval.recover`);
    assert.deepEqual(parseLocalnetCommand({ type: 'backup.exportLocked', profileId: p1, uncheckedAcknowledged: true }), { type: 'backup.exportLocked', profileId: p1, uncheckedAcknowledged: true }, `${ctx} backup.exportLocked`);
  }

  // Exact EVM boundary & security-trap refusals: risk-ack flags, LyingBackup overriding BOTH byteLength & length, SharedArrayBuffer, 0/1/MAX_BACKUP_BYTES, session.reject null tradeId, review.prepare invalid action.
  {
    const ctx = 'seed=0x10ca00ff tag=web-evm-cmd-edges';
    const validTid = 'a'.repeat(64);
    const validAck = {
      termsHash: validTid,
      role: 'buyer',
      disclosureVersion: 'manual-v1',
      sellerWithholdingAcknowledged: true,
      railReversibilityAcknowledged: true,
      deadlineRiskAcknowledged: true,
    };
    assertLocalnetThrows(() => parseManualRiskAcknowledgement({ ...validAck, sellerWithholdingAcknowledged: false }), 'INVALID_INPUT', `${ctx} risk sellerWithholding=false`);
    assertLocalnetThrows(() => parseManualRiskAcknowledgement({ ...validAck, railReversibilityAcknowledged: false }), 'INVALID_INPUT', `${ctx} risk railReversibility=false`);
    assertLocalnetThrows(() => parseManualRiskAcknowledgement({ ...validAck, deadlineRiskAcknowledged: false }), 'INVALID_INPUT', `${ctx} risk deadlineRisk=false`);
    assertLocalnetThrows(() => parseManualRiskAcknowledgement({ ...validAck, disclosureVersion: 'manual-v2' }), 'INVALID_INPUT', `${ctx} risk bad disclosureVersion`);
    assertLocalnetThrows(() => parseManualRiskAcknowledgement({ ...validAck, role: 'arbiter' }), 'INVALID_INPUT', `${ctx} risk bad role`);
    assertLocalnetThrows(() => parseManualRiskAcknowledgement({ ...validAck, termsHash: 'not-64-hex' }), 'INVALID_INPUT', `${ctx} risk bad termsHash`);
    assertLocalnetThrows(() => parseManualRiskAcknowledgement({ ...validAck, extra: 1 }), 'INVALID_INPUT', `${ctx} risk extra key`);
    let riskGetterHits = 0;
    const riskGetterObj = { ...validAck };
    Object.defineProperty(riskGetterObj, 'role', { enumerable: true, get() { riskGetterHits++; return 'buyer'; } });
    assertLocalnetThrows(() => parseManualRiskAcknowledgement(riskGetterObj), 'INVALID_INPUT', `${ctx} risk getter refused`);
    assert.equal(riskGetterHits, 0, `${ctx} risk getter never invoked`);

    assertLocalnetThrows(() => parseLocalnetCommand({ type: 'ad.publish', assetId: 'eth', amountBaseUnits: '9'.repeat(39), currency: 'USD' }), 'INVALID_INPUT', `${ctx} 39-digit refused`);
    assertLocalnetThrows(() => parseLocalnetCommand({ type: 'ad.publish', assetId: 'eth', amountBaseUnits: '0123', currency: 'USD' }), 'INVALID_INPUT', `${ctx} leading zero refused`);
    assertLocalnetThrows(() => parseLocalnetCommand({ type: 'ad.publish', assetId: 'eth', amountBaseUnits: '100', currency: 'usd' }), 'INVALID_INPUT', `${ctx} lowercase currency refused`);
    assertLocalnetThrows(() => parseLocalnetCommand({ type: 'review.prepare', action: 'offer', sessionId: 's', fiatMinorUnits: '10', fiatScale: 7, paymentInstructions: 'x' }), 'INVALID_INPUT', `${ctx} fiatScale 7 refused`);
    assertLocalnetThrows(() => parseLocalnetCommand({ type: 'review.prepare', action: 'offer', sessionId: 's', fiatMinorUnits: '10', fiatScale: 2, paymentInstructions: 'x', acceptForSeconds: 179 }), 'INVALID_INPUT', `${ctx} acceptFor 179 refused`);
    assertLocalnetThrows(() => parseLocalnetCommand({ type: 'review.prepare', action: 'offer', sessionId: 's', fiatMinorUnits: '10', fiatScale: 2, paymentInstructions: 'x', acceptForSeconds: 1801 }), 'INVALID_INPUT', `${ctx} acceptFor 1801 refused`);
    assertLocalnetThrows(() => parseLocalnetCommand({ type: 'review.prepare', action: 'offer', sessionId: 's', fiatMinorUnits: '10', fiatScale: 2, paymentInstructions: 'x', escrowForSeconds: 2099 }), 'INVALID_INPUT', `${ctx} escrowFor 2099 refused`);
    assertLocalnetThrows(() => parseLocalnetCommand({ type: 'review.prepare', action: 'offer', sessionId: 's', fiatMinorUnits: '10', fiatScale: 2, paymentInstructions: 'x', escrowForSeconds: 604801 }), 'INVALID_INPUT', `${ctx} escrowFor 604801 refused`);
    assertLocalnetThrows(() => parseLocalnetCommand({ type: 'review.prepare', action: 'steal', tradeId: validTid }), 'UNSUPPORTED_COMMAND', `${ctx} invalid review.prepare action`);
    assertLocalnetThrows(() => parseLocalnetCommand({ type: 'session.reject', sessionId: 's', endId: 'b'.repeat(32), tradeId: null }), 'INVALID_INPUT', `${ctx} session.reject null tradeId refused`);
    assertLocalnetThrows(() => parseLocalnetCommand({ type: 'profile.adoptRestored', profileId: 'a'.repeat(32), sourceProfileId: 'a'.repeat(32), passphrase: 'pw', confirmed: true }), 'INVALID_INPUT', `${ctx} self-adopt refused`);
    assertLocalnetThrows(() => parseLocalnetCommand({ type: 'chat.send', tradeId: validTid, text: 'x'.repeat(4097) }), 'INVALID_INPUT', `${ctx} chat > 4096 refused`);
    assertLocalnetThrows(() => parseLocalnetCommand({ type: 'unknown.op' }), 'UNSUPPORTED_COMMAND', `${ctx} unknown command`);

    // Hostile getter trap MUST NOT execute getter!
    let getterHits = 0;
    const trap = { type: 'chat.send', tradeId: validTid };
    Object.defineProperty(trap, 'text', { enumerable: true, get() { getterHits++; return 'hi'; } });
    assertLocalnetThrows(() => parseLocalnetCommand(trap), 'INVALID_INPUT', `${ctx} getter field refused`);
    assert.equal(getterHits, 0, `${ctx} getter never invoked`);

    // Exact backup boundaries (0 refused, 1 accepted, MAX_BACKUP_BYTES accepted), LyingBackup overriding BOTH byteLength & length, and SharedArrayBuffer!
    assertLocalnetThrows(() => parseLocalnetCommand({ type: 'backup.verify', profileId: 'b'.repeat(32), bytes: new Uint8Array(0), passphrase: 'valid passphrase here' }), 'INVALID_INPUT', `${ctx} 0-byte backup.verify refused`);
    assertLocalnetThrows(() => parseLocalnetCommand({ type: 'backup.restore', bytes: new Uint8Array(0), sourcePassphrase: 'p1', destinationPassphrase: 'p2' }), 'INVALID_INPUT', `${ctx} 0-byte backup.restore refused`);
    const v1 = parseLocalnetCommand({ type: 'backup.verify', profileId: 'b'.repeat(32), bytes: new Uint8Array([0x11]), passphrase: 'valid passphrase here' });
    assert.equal(v1.bytes.byteLength, 1, `${ctx} 1-byte backup.verify accepted`);
    const vMax = parseLocalnetCommand({ type: 'backup.verify', profileId: 'b'.repeat(32), bytes: new Uint8Array(MAX_BACKUP_BYTES).fill(0x22), passphrase: 'valid passphrase here' });
    assert.equal(vMax.bytes.byteLength, MAX_BACKUP_BYTES, `${ctx} MAX_BACKUP_BYTES backup.verify accepted`);
    const rMax = parseLocalnetCommand({ type: 'backup.restore', bytes: new Uint8Array(MAX_BACKUP_BYTES).fill(0x22), sourcePassphrase: 'p1', destinationPassphrase: 'p2' });
    assert.equal(rMax.bytes.byteLength, MAX_BACKUP_BYTES, `${ctx} MAX_BACKUP_BYTES backup.restore accepted`);

    class LyingBackup extends Uint8Array {
      get byteLength() { return 16; }
      get length() { return 16; }
    }
    const lying = new LyingBackup(MAX_BACKUP_BYTES + 1);
    assertLocalnetThrows(
      () => parseLocalnetCommand({ type: 'backup.verify', profileId: 'b'.repeat(32), bytes: lying, passphrase: 'valid passphrase here' }),
      'INVALID_INPUT',
      `${ctx} lying Uint8Array subclass overriding byteLength & length refused`,
    );

    const sharedBytes = new Uint8Array(new SharedArrayBuffer(16)).fill(0x5a);
    assertLocalnetThrows(
      () => parseLocalnetCommand({ type: 'backup.verify', profileId: 'b'.repeat(32), bytes: sharedBytes, passphrase: 'valid passphrase here' }),
      'INVALID_INPUT',
      `${ctx} SharedArrayBuffer-backed backup.verify refused`,
    );
    clearVerificationInput({ type: 'backup.verify', bytes: sharedBytes });
    assert.equal(sharedBytes.every(b => b === 0x5a), true, `${ctx} clearVerificationInput MUST NOT wipe SharedArrayBuffer`);

    const clearTarget = new Uint8Array(32).fill(0xcc);
    clearVerificationInput({ type: 'backup.verify', bytes: clearTarget });
    assert.equal(clearTarget.every(b => b === 0), true, `${ctx} clearVerificationInput zeroes local ArrayBuffer`);
    const untouched = new Uint8Array(8).fill(0xaa);
    clearVerificationInput({ type: 'other', bytes: untouched });
    assert.equal(untouched.every(b => b === 0xaa), true, `${ctx} non-verify input untouched`);
  }

  // 3) Independent ERC-20 approval state-machine axioms across full uint256 boundary + random inputs (NO copy-paste formula!).
  {
    const boundaryAmounts = [1n, 2n, 10n ** 18n, UINT256_MAX - 1n, UINT256_MAX];
    for (let i = 0; i < 65; i++) {
      const ctx = `seed=0x10ca0001 tag=web-erc20-sm iter=${i}`;
      const amount = i < boundaryAmounts.length ? boundaryAmounts[i] : (randUint256(rng) || 1n);
      const balance = pick(rng, [0n, amount - 1n, amount, amount < UINT256_MAX ? amount + 1n : UINT256_MAX, UINT256_MAX]);
      const allowance = pick(rng, [0n, 1n, amount - 1n, amount, amount < UINT256_MAX ? amount + 1n : UINT256_MAX, UINT256_MAX]);
      const settled = i < 15 ? true : rng() < 0.75;
      const amountStr = amount.toString();
      const state = { allowanceBaseUnits: allowance.toString(), balanceBaseUnits: balance.toString(), settled };

      const ready = erc20FundingReady(amountStr, state);
      const next = nextErc20Approval(amountStr, state);

      // Axiom 1: Mutual exclusion — never both ready and requesting another approval.
      assert.equal(ready && next !== null, false, `${ctx} mutual exclusion`);
      // Axiom 2: Closed action set — next is strictly null, '0', or exact amountStr.
      assert.equal(next === null || next === '0' || next === amountStr, true, `${ctx} closed action set`);
      // Axiom 3: Unconditional veto — unsettled or insufficient balance can NEVER be ready or emit an approval!
      if (!settled || balance < amount) {
        assert.equal(ready, false, `${ctx} veto blocks ready`);
        assert.equal(next, null, `${ctx} veto blocks approval`);
      } else {
        // Axiom 4: Exact <= 2-step convergence without ANY direct non-zero -> non-zero allowance jump!
        let cur = state;
        let steps = 0;
        while (!erc20FundingReady(amountStr, cur)) {
          const proposal = nextErc20Approval(amountStr, cur);
          assert.notEqual(proposal, null, `${ctx} non-ready fundable state must emit proposal`);
          assert.notEqual(proposal, cur.allowanceBaseUnits, `${ctx} proposal must strictly change allowance`);
          if (cur.allowanceBaseUnits !== '0' && proposal !== '0') {
            assert.fail(`${ctx} unsafe direct non-zero->non-zero allowance jump ${cur.allowanceBaseUnits}->${proposal}`);
          }
          cur = { ...cur, allowanceBaseUnits: proposal };
          steps++;
          assert.ok(steps <= 2, `${ctx} must converge in <= 2 steps`);
        }
        assert.equal(cur.allowanceBaseUnits, amountStr, `${ctx} converged to exact principal`);
        assert.equal(nextErc20Approval(amountStr, cur), null, `${ctx} converged state emits null`);
      }
    }
  }

  // 4) Seeded PBT for readErc20FundingState: min(finalized, latest) balance, allowance/code divergence veto, same-block optimization, and exact WRONG_CHAIN / INTEGRITY_FAILURE / CANCELLED errors.
  {
    const token = randNonZeroAddress(rng);
    const seller = randNonZeroAddress(rng);
    const spender = randNonZeroAddress(rng);
    const genesisHash = `0x${randHex(rng, 64)}`;
    for (let i = 0; i < 20; i++) {
      const ctx = `seed=0x10ca0001 tag=web-erc20-rpc iter=${i}`;
      const anchorHeight = 100 + i;
      const sameBlock = i % 4 === 0;
      const latestHeight = sameBlock ? anchorHeight : anchorHeight + randInt(rng, 1, 5);
      const anchorHash = `0x${randHex(rng, 64)}`;
      const latestHash = sameBlock ? anchorHash : `0x${randHex(rng, 64)}`;
      const anchor = { height: String(anchorHeight), hash: anchorHash, timestampSeconds: String(1_700_000_000 + i * 12) };
      const latest = { height: String(latestHeight), hash: latestHash, timestampSeconds: String(1_700_000_000 + i * 12 + (sameBlock ? 0 : 12)) };
      const finAllow = randUint256(rng);
      const curAllow = sameBlock || rng() < 0.6 ? finAllow : randUint256(rng);
      const finBal = randUint256(rng);
      const curBal = sameBlock ? finBal : randUint256(rng);
      const finCode = `0x6080${randHex(rng, 16)}`;
      const curCode = sameBlock || rng() < 0.8 ? finCode : `0x6080${randHex(rng, 16)}`;
      let codeCalls = 0;

      const request = async ({ method, params }) => {
        if (method === 'eth_getBlockByNumber') {
          const tag = params[0];
          if (tag === 'latest') return { number: `0x${BigInt(latest.height).toString(16)}`, hash: latest.hash, timestamp: `0x${BigInt(latest.timestampSeconds).toString(16)}` };
          if (tag === '0x0') return { number: '0x0', hash: genesisHash, timestamp: '0x0' };
          if (tag === `0x${BigInt(anchor.height).toString(16)}`) return { number: tag, hash: anchor.hash, timestamp: `0x${BigInt(anchor.timestampSeconds).toString(16)}` };
          if (tag === `0x${BigInt(latest.height).toString(16)}`) return { number: tag, hash: latest.hash, timestamp: `0x${BigInt(latest.timestampSeconds).toString(16)}` };
        }
        if (method === 'eth_getCode') {
          codeCalls++;
          return params[1].blockHash === anchorHash ? finCode : curCode;
        }
        if (method === 'eth_call') {
          const isFin = params[1].blockHash === anchorHash;
          const isBalance = params[0].data.startsWith('0x70a08231');
          const v = isBalance ? (isFin ? finBal : curBal) : (isFin ? finAllow : curAllow);
          return `0x${wordFromBigInt(v)}`;
        }
        if (method === 'eth_chainId') return '0x7a69';
        throw new Error(`unexpected ${method}`);
      };

      const res = await readErc20FundingState({
        request,
        anchor,
        genesisHash,
        token,
        seller,
        spender,
        signal: new AbortController().signal,
        assertCurrent: () => {},
      });
      const expectedMinBal = finBal < curBal ? finBal : curBal;
      assert.deepEqual(
        res,
        {
          allowanceBaseUnits: finAllow.toString(),
          balanceBaseUnits: expectedMinBal.toString(),
          settled: finAllow === curAllow && finCode === curCode,
        },
        `${ctx} min balance & divergence veto`,
      );
      assert.equal(codeCalls, sameBlock ? 1 : 2, `${ctx} same-block reads state once`);
    }

    // Negative RPC integrity/chain/cancel guards for readErc20FundingState.
    const ctxRpc = 'seed=0x10ca00fe tag=web-erc20-rpc-edges';
    const anchor = { height: '50', hash: `0x${'1'.repeat(64)}`, timestampSeconds: '1700000500' };
    const baseRpc = (overrides = {}) => async ({ method, params }) => {
      if (overrides[method]) return overrides[method](params);
      if (method === 'eth_getBlockByNumber') {
        if (params[0] === 'latest' || params[0] === '0x32') return { number: '0x32', hash: anchor.hash, timestamp: '0x6553f2f4' };
        if (params[0] === '0x0') return { number: '0x0', hash: genesisHash, timestamp: '0x0' };
      }
      if (method === 'eth_getCode') return '0x6000';
      if (method === 'eth_call') return `0x${wordFromBigInt(100n)}`;
      if (method === 'eth_chainId') return '0x7a69';
      return null;
    };
    const callRpc = (req, signal = new AbortController().signal) =>
      readErc20FundingState({ request: req, anchor, genesisHash, token, seller, spender, signal, assertCurrent: () => {} });

    await assertLocalnetRejects(() => callRpc(baseRpc({ eth_chainId: () => '0x1' })), 'WRONG_CHAIN', `${ctxRpc} wrong chainId`);
    await assertLocalnetRejects(() => callRpc(baseRpc({ eth_getBlockByNumber: ([t]) => t === '0x0' ? { number: '0x0', hash: `0x${'f'.repeat(64)}`, timestamp: '0x0' } : { number: '0x32', hash: anchor.hash, timestamp: '0x6553f2f4' } })), 'WRONG_CHAIN', `${ctxRpc} wrong genesisHash`);
    await assertLocalnetRejects(() => callRpc(baseRpc({ eth_getBlockByNumber: ([t]) => t === 'latest' ? { number: '0x31', hash: `0x${'2'.repeat(64)}`, timestamp: '0x6553f2f4' } : { number: '0x0', hash: genesisHash, timestamp: '0x0' } })), 'INTEGRITY_FAILURE', `${ctxRpc} latest height < anchor`);
    await assertLocalnetRejects(() => callRpc(baseRpc({ eth_getBlockByNumber: ([t]) => t === 'latest' ? { number: '0x32', hash: `0x${'2'.repeat(64)}`, timestamp: '0x6553f2f4' } : { number: '0x0', hash: genesisHash, timestamp: '0x0' } })), 'INTEGRITY_FAILURE', `${ctxRpc} same height different hash`);
    await assertLocalnetRejects(() => callRpc(baseRpc({ eth_getCode: () => '0x' })), 'INTEGRITY_FAILURE', `${ctxRpc} empty token code`);
    await assertLocalnetRejects(() => callRpc(baseRpc({ eth_call: () => '0x1234' })), 'INTEGRITY_FAILURE', `${ctxRpc} truncated ABI word`);
    let seenLatest = false;
    await assertLocalnetRejects(() => callRpc(baseRpc({
      eth_getBlockByNumber: ([t]) => {
        if (t === '0x0') return { number: '0x0', hash: genesisHash, timestamp: '0x0' };
        if (t === 'latest') { seenLatest = true; return { number: '0x32', hash: anchor.hash, timestamp: '0x6553f2f4' }; }
        // Re-read of anchor height returns reorged hash!
        return { number: '0x32', hash: seenLatest ? `0x${'9'.repeat(64)}` : anchor.hash, timestamp: '0x6553f2f4' };
      },
    })), 'INTEGRITY_FAILURE', `${ctxRpc} anchor reorg detected on re-read`);
    const preAborted = new AbortController();
    preAborted.abort();
    await assertLocalnetRejects(() => callRpc(baseRpc(), preAborted.signal), 'CANCELLED', `${ctxRpc} pre-aborted signal`);
  }

  // 5) settlementView: full deepEqual parity, no `delivered` field, deferred vs immediate, and comprehensive log/reorg/immutability INTEGRITY_FAILURE tests.
  const releasedTopic = `0x${topicOf(EVENT_SIGNATURES.Released)}`;
  const refundedTopic = `0x${topicOf(EVENT_SIGNATURES.Refunded)}`;
  const deferredTopic = `0x${topicOf(EVENT_SIGNATURES.PayoutDeferred)}`;

  for (let i = 0; i < 20; i++) {
    const ctx = `seed=0x10ca0001 tag=web-settlement iter=${i}`;
    const state = i % 2 === 0 ? 'released' : 'refunded';
    const deferred = i % 3 === 0;
    const trade = {
      id: randHex(rng, 64),
      state,
      escrow: randNonZeroAddress(rng),
      seller: randNonZeroAddress(rng),
      buyer: randNonZeroAddress(rng),
      token: i % 4 === 0 ? ZERO_ADDRESS : randNonZeroAddress(rng),
      amount: String(randInt(rng, 1, 10_000_000)),
    };
    const recipient = state === 'released' ? trade.buyer : trade.seller;
    const payer = state === 'released' ? trade.seller : randNonZeroAddress(rng);

    const exitLog = state === 'released'
      ? { address: trade.escrow, topics: [releasedTopic, `0x${trade.id}`, `0x${wordFromAddr(trade.buyer)}`], data: `0x${wordFromAddr(trade.token)}${wordFromBigInt(trade.amount)}` }
      : { address: trade.escrow, topics: [refundedTopic, `0x${trade.id}`, `0x${wordFromAddr(trade.seller)}`, `0x${wordFromAddr(payer)}`], data: `0x${wordFromAddr(trade.token)}${wordFromBigInt(trade.amount)}` };
    const creditLog = {
      address: trade.escrow,
      topics: [deferredTopic, `0x${trade.id}`, `0x${wordFromAddr(recipient)}`],
      data: `0x${wordFromAddr(trade.token)}${wordFromBigInt(trade.amount)}`,
    };
    const evidence = {
      transactionHash: `0x${randHex(rng, 64)}`,
      height: String(100 + i),
      blockHash: `0x${randHex(rng, 64)}`,
      payer,
      feeWei: String(randInt(rng, 21000, 500000)),
      aggregateCredit: String(randInt(rng, 0, 1000)),
      anchor: { height: String(110 + i), hash: `0x${randHex(rng, 64)}` },
      logs: deferred ? [exitLog, creditLog] : [exitLog],
    };

    const view1 = settlementView(trade, evidence);
    assert.deepEqual(
      view1,
      {
        state: trade.state,
        recipient,
        deferred,
        hash: evidence.transactionHash,
        payer: evidence.payer,
        feeWei: evidence.feeWei,
        block: evidence.height,
        blockHash: evidence.blockHash,
        aggregateCredit: evidence.aggregateCredit,
        observedBlock: evidence.anchor.height,
        observedHash: evidence.anchor.hash,
      },
      `${ctx} full settlementView deepEqual`,
    );
    assert.equal('delivered' in view1, false, `${ctx} settlementView never claims delivered`);
    assert.equal(Object.isFrozen(view1), true, `${ctx} view1 frozen`);

    // Same observedBlock with changed aggregateCredit OR changed observedHash MUST fail INTEGRITY_FAILURE!
    assertLocalnetThrows(
      () => settlementView(trade, { ...evidence, aggregateCredit: String(BigInt(evidence.aggregateCredit) + 1n) }, view1),
      'INTEGRITY_FAILURE',
      `${ctx} same-block credit change refused`,
    );
    assertLocalnetThrows(
      () => settlementView(trade, { ...evidence, anchor: { height: evidence.anchor.height, hash: `0x${randHex(rng, 64)}` } }, view1),
      'INTEGRITY_FAILURE',
      `${ctx} same-block anchor reorg refused`,
    );
    // Later observedBlock may legally change aggregateCredit!
    const later = settlementView(
      trade,
      { ...evidence, aggregateCredit: '0', anchor: { height: String(111 + i), hash: `0x${randHex(rng, 64)}` } },
      view1,
    );
    assert.equal(later.aggregateCredit, '0', `${ctx} later-block credit update allowed`);

    // Immutable exit field mutations vs previous MUST fail INTEGRITY_FAILURE!
    assertLocalnetThrows(() => settlementView(trade, { ...evidence, transactionHash: `0x${randHex(rng, 64)}` }, view1), 'INTEGRITY_FAILURE', `${ctx} changed txHash refused`);
    assertLocalnetThrows(() => settlementView(trade, { ...evidence, feeWei: String(BigInt(evidence.feeWei) + 1n) }, view1), 'INTEGRITY_FAILURE', `${ctx} changed feeWei refused`);

    // Comprehensive log integrity refusals: empty logs, 3 logs, wrong escrow, wrong amount/token/tradeId/payer, cross-state exit, reordered logs!
    assertLocalnetThrows(() => settlementView(trade, { ...evidence, logs: [] }), 'INTEGRITY_FAILURE', `${ctx} empty logs refused`);
    assertLocalnetThrows(() => settlementView(trade, { ...evidence, logs: [exitLog, creditLog, creditLog] }), 'INTEGRITY_FAILURE', `${ctx} >2 logs refused`);
    assert.throws(
      () => settlementView(trade, { ...evidence, logs: [{ ...exitLog, address: randNonZeroAddress(rng) }] }),
      err => err instanceof Error && err.name === 'EvmEscrowError' && err.code === 'INTEGRITY_FAILURE',
      `${ctx} wrong escrow address refused`,
    );
    assertLocalnetThrows(() => settlementView(trade, { ...evidence, payer: randNonZeroAddress(rng) }), 'INTEGRITY_FAILURE', `${ctx} mismatched payer refused`);
    assertLocalnetThrows(() => settlementView({ ...trade, state: state === 'released' ? 'refunded' : 'released' }, evidence), 'INTEGRITY_FAILURE', `${ctx} cross-state exit log refused`);
    assertLocalnetThrows(() => settlementView({ ...trade, amount: String(BigInt(trade.amount) + 1n) }, evidence), 'INTEGRITY_FAILURE', `${ctx} amount mismatch refused`);
    assertLocalnetThrows(() => settlementView({ ...trade, token: randNonZeroAddress(rng) }, evidence), 'INTEGRITY_FAILURE', `${ctx} token mismatch refused`);
    assertLocalnetThrows(() => settlementView({ ...trade, id: randHex(rng, 64) }, evidence), 'INTEGRITY_FAILURE', `${ctx} tradeId mismatch refused`);
    if (deferred) {
      assertLocalnetThrows(() => settlementView(trade, { ...evidence, logs: [creditLog, exitLog] }), 'INTEGRITY_FAILURE', `${ctx} reordered [credit, exit] refused`);
      const badCreditRecipient = { ...creditLog, topics: [deferredTopic, `0x${trade.id}`, `0x${wordFromAddr(randNonZeroAddress(rng))}`] };
      assertLocalnetThrows(() => settlementView(trade, { ...evidence, logs: [exitLog, badCreditRecipient] }), 'INTEGRITY_FAILURE', `${ctx} mismatched credit recipient refused`);
    }
  }

  // 6) Seeded stateful PBT for createLocalnetRelayRoute: 8-slot permit+scope ceiling, slot reclamation via dispose & signal abort, live=false revocation, error path, connect isolation, and route.dispose().
  {
    const relayRng = mulberry32(0x10ca0002);
    const ctx = 'seed=0x10ca0002 tag=web-relay-route';
    assertLocalnetConfigThrows(() => createLocalnetRelayRoute('ws://127.0.0.1:7777', () => true, () => ({})), 'LOCALNET_RELAY_URL', `${ctx} non-canonical missing slash`);
    assertLocalnetConfigThrows(() => createLocalnetRelayRoute('ws://localhost:7777/', () => true, () => ({})), 'LOCALNET_RELAY_URL', `${ctx} localhost refused`);
    assertLocalnetConfigThrows(() => createLocalnetRelayRoute('wss://127.0.0.1:7777/', () => true, () => ({})), 'LOCALNET_RELAY_URL', `${ctx} wss refused`);

    let live = true;
    const connectedUrls = [];
    const route = createLocalnetRelayRoute('ws://127.0.0.1:7777/', () => live, (url, signal) => {
      connectedUrls.push(url);
      return { url, signal };
    });
    try {
      assert.equal(route.broker.authorize({ channel: 'http', endpointId: LOCALNET_RELAY_ENDPOINT.endpointId, method: 'read' }), 'POLICY_BLOCKED', `${ctx} wrong channel`);
      assert.equal(route.broker.authorize({ channel: 'relay', endpointId: 'other', method: 'read' }), 'POLICY_BLOCKED', `${ctx} wrong endpoint`);
      assert.equal(route.broker.authorize({ channel: 'relay', endpointId: LOCALNET_RELAY_ENDPOINT.endpointId, method: 'delete' }), 'POLICY_BLOCKED', `${ctx} invalid method`);

      // Seeded 40-step stateful campaign maintaining exact oracle of permits + scopes (0 <= permits + scopes <= 8)!
      const openPermits = [];
      const openScopes = [];
      let hitLimit = 0;
      let freedByDispose = 0;
      let freedByAbort = 0;

      for (let step = 0; step < 40; step++) {
        const sctx = `${ctx} step=${step}`;
        const op = randInt(relayRng, 0, 5);
        if (op <= 2) {
          // Authorize
          const res = route.broker.authorize({
            channel: 'relay',
            endpointId: LOCALNET_RELAY_ENDPOINT.endpointId,
            method: step % 2 === 0 ? 'read' : 'publish',
          });
          if (openPermits.length + openScopes.length >= 8) {
            assert.equal(res, 'LIMIT_EXCEEDED', `${sctx} ceiling 8 enforced`);
            hitLimit++;
          } else {
            assert.equal(typeof res === 'object' && Object.isFrozen(res), true, `${sctx} permit issued`);
            openPermits.push(res);
          }
        } else if (op === 3 && openPermits.length > 0) {
          // Capture valid permit with AbortController option
          const p = openPermits.shift();
          const sigAc = new AbortController();
          const scope = route.broker.capture(p, { expectedURL: LOCALNET_RELAY_ENDPOINT.url, signal: sigAc.signal });
          assert.equal(typeof scope, 'object', `${sctx} scope captured`);
          assert.equal(route.broker.capture(p, { expectedURL: LOCALNET_RELAY_ENDPOINT.url }), 'CANCELLED', `${sctx} permit single-use`);
          openScopes.push({ scope, sigAc, ran: false });
        } else if (op === 4 && openScopes.length > 0) {
          // Run scope operation (ok vs throw -> ROUTE_UNAVAILABLE) + 2nd run -> CANCELLED
          const entry = openScopes[0];
          if (!entry.ran) {
            entry.ran = true;
            if (step % 2 === 0) {
              assert.deepEqual(await entry.scope.run(async () => step), { ok: true, value: step }, `${sctx} scope.run ok`);
            } else {
              assert.deepEqual(await entry.scope.run(async () => { throw new Error('BOOM'); }), { ok: false, error: 'ROUTE_UNAVAILABLE' }, `${sctx} scope.run error mapped`);
            }
            assert.deepEqual(await entry.scope.run(async () => 99), { ok: false, error: 'CANCELLED' }, `${sctx} scope.run single-use`);
          } else {
            openScopes.shift();
            if (step % 2 === 0) {
              entry.scope.dispose();
              freedByDispose++;
            } else {
              entry.sigAc.abort();
              freedByAbort++;
            }
            assert.equal(entry.scope.signal.aborted, true, `${sctx} released scope aborted`);
          }
        } else if (op === 5 && openScopes.length > 0) {
          const entry = openScopes.pop();
          entry.sigAc.abort();
          freedByAbort++;
          assert.equal(entry.scope.signal.aborted, true, `${sctx} aborted via options.signal`);
        }
        assert.ok(openPermits.length + openScopes.length <= 8, `${sctx} invariant slots <= 8`);
      }

      // Saturate exact 8 slots cleanly, assert 9th returns LIMIT_EXCEEDED, and verify reclamation happened.
      while (openPermits.length + openScopes.length < 8) {
        const p = route.broker.authorize({ channel: 'relay', endpointId: LOCALNET_RELAY_ENDPOINT.endpointId, method: 'read' });
        assert.equal(typeof p, 'object', `${ctx} saturate`);
        openPermits.push(p);
      }
      assert.equal(route.broker.authorize({ channel: 'relay', endpointId: LOCALNET_RELAY_ENDPOINT.endpointId, method: 'publish' }), 'LIMIT_EXCEEDED', `${ctx} 9th slot refused`);
      hitLimit++;
      assert.ok(hitLimit >= 1 && freedByDispose + freedByAbort >= 1, `${ctx} limit and reclamation exercised hitLimit=${hitLimit} freed=${freedByDispose + freedByAbort}`);

      // Wrong expectedURL consumes permit and returns INVALID_ENDPOINT; aborted options.signal consumes permit and returns CANCELLED!
      const badUrlPermit = openPermits.pop();
      assert.equal(typeof badUrlPermit, 'object', `${ctx} permit available for INVALID_ENDPOINT check`);
      assert.equal(route.broker.capture(badUrlPermit, { expectedURL: 'wss://evil.invalid/relay' }), 'INVALID_ENDPOINT', `${ctx} wrong expectedURL`);
      assert.equal(route.broker.capture(badUrlPermit, { expectedURL: LOCALNET_RELAY_ENDPOINT.url }), 'CANCELLED', `${ctx} consumed after INVALID_ENDPOINT`);
      const abortedOpt = new AbortController();
      abortedOpt.abort();
      const abortPermit = openPermits.pop();
      assert.equal(typeof abortPermit, 'object', `${ctx} permit available for pre-aborted capture check`);
      assert.equal(route.broker.capture(abortPermit, { expectedURL: LOCALNET_RELAY_ENDPOINT.url, signal: abortedOpt.signal }), 'CANCELLED', `${ctx} pre-aborted capture`);

      // Authorize TWO fresh permits while live=true: capture one to test mid-flight live=false, keep the second to test unconditional capture() under live=false!
      const livePermit = route.broker.authorize({ channel: 'relay', endpointId: LOCALNET_RELAY_ENDPOINT.endpointId, method: 'read' });
      const pendingWhileRevoked = route.broker.authorize({ channel: 'relay', endpointId: LOCALNET_RELAY_ENDPOINT.endpointId, method: 'publish' });
      assert.equal(typeof livePermit, 'object', `${ctx} livePermit issued`);
      assert.equal(typeof pendingWhileRevoked, 'object', `${ctx} pendingWhileRevoked issued`);
      const liveScope = route.broker.capture(livePermit, { expectedURL: LOCALNET_RELAY_ENDPOINT.url });
      assert.equal(liveScope.current(), true, `${ctx} scope current while live=true`);
      const midFlight = await liveScope.run(async () => {
        live = false;
        return 'should-cancel';
      });
      assert.deepEqual(midFlight, { ok: false, error: 'CANCELLED' }, `${ctx} mid-flight live=false cancels run`);
      assert.equal(liveScope.current(), false, `${ctx} scope.current() false when live=false`);
      assert.equal(route.broker.authorize({ channel: 'relay', endpointId: LOCALNET_RELAY_ENDPOINT.endpointId, method: 'read' }), 'CANCELLED', `${ctx} live=false authorize CANCELLED`);
      assert.equal(route.broker.capture(pendingWhileRevoked, { expectedURL: LOCALNET_RELAY_ENDPOINT.url }), 'CANCELLED', `${ctx} live=false capture CANCELLED unconditionally`);
      assertRouteRefused(() => route.connect(LOCALNET_RELAY_ENDPOINT.url, new AbortController().signal), `${ctx} live=false connect refused`);

      // Restore live = true to test connect() happy path, foreign URL, and aborted signal.
      live = true;
      const ac = new AbortController();
      route.connect(LOCALNET_RELAY_ENDPOINT.url, ac.signal);
      assert.deepEqual(connectedUrls, ['ws://127.0.0.1:7777/'], `${ctx} mapped to loopback destination`);
      assertRouteRefused(() => route.connect('wss://attacker.invalid/', ac.signal), `${ctx} foreign URL refused`);
      const deadSig = new AbortController();
      deadSig.abort();
      assertRouteRefused(() => route.connect(LOCALNET_RELAY_ENDPOINT.url, deadSig.signal), `${ctx} aborted signal connect refused`);

      // dispose() permanently aborts live scopes and cancels future authorize/connect even while live=true.
      route.dispose();
      assert.equal(liveScope.signal.aborted, true, `${ctx} dispose aborted liveScope`);
      assert.equal(route.broker.authorize({ channel: 'relay', endpointId: LOCALNET_RELAY_ENDPOINT.endpointId, method: 'read' }), 'CANCELLED', `${ctx} post-dispose authorize CANCELLED`);
      assertRouteRefused(() => route.connect(LOCALNET_RELAY_ENDPOINT.url, new AbortController().signal), `${ctx} post-dispose connect refused`);
    } finally {
      route.dispose();
    }
  }
});

test('PBT: Solana localnet command/migration/risk validation and config/RPC parsing enforce D5 finality, ReleaseEnabled=0, loopback isolation, and zero-getter reflection', async () => {
  const rng = mulberry32(0x501e0001);

  // 1) Exhaustive isLockedCommand partition across ALL 23 SolanaCommand types.
  const allSolanaCommandTypes = [
    'manualRisk.acknowledge',
    'journal.migration.prepare',
    'journal.migration.confirm',
    'journal.migration.cancel',
    'status',
    'profile.lock',
    'refresh',
    'review.cancel',
    'backup.export',
    'profile.create',
    'profile.unlock',
    'backup.exportLocked',
    'backup.verify',
    'backup.restore',
    'funding.proposal.import',
    'funding.wallet.connect',
    'funding.prepare',
    'recovery.import',
    'recovery.export',
    'wallet.connect',
    'review.prepare',
    'review.confirm',
    'funding.review.expire',
  ];
  assert.equal(allSolanaCommandTypes.length, 23, 'seed=0x0 tag=web-sol-locked exact 23 SolanaCommand types');
  const lockedSet = new Set(['status', 'profile.lock', 'backup.exportLocked']);
  for (const cmdType of allSolanaCommandTypes) {
    assert.equal(isLockedCommand(cmdType), lockedSet.has(cmdType), `seed=0x0 tag=web-sol-locked type=${cmdType}`);
  }

  // 2) Randomized Solana parseMigrationReview, parseRiskAcknowledgement, and parseSolanaCommand with full deepEqual assertions.
  for (let i = 0; i < 20; i++) {
    const ctx = `seed=0x501e0001 tag=web-sol-cmd iter=${i}`;
    const tradeId = randHex(rng, 64);
    const shortId = randHex(rng, 32);
    const binding = { chain: 'solana', networkId: 'solana-localnet', deploymentId: 'escrow-v1', tradeId };
    const recCount = i === 0 ? 0 : i === 1 ? 32 : randInt(rng, 0, 32);
    const maxAllowedRevision = Number.MAX_SAFE_INTEGER - recCount - 1;
    const revInput = {
      id: shortId,
      expiresAtMs: randInt(rng, 1, 1_000_000),
      binding,
      revision: i === 2 ? maxAllowedRevision : recCount + randInt(rng, 0, 50),
      recordCount: recCount,
      fromVersion: 1,
      toVersion: 2,
      requiresUpgradedReader: true,
    };
    const rev = parseMigrationReview(revInput);
    assert.deepEqual(rev, revInput, `${ctx} migration review full match`);
    assert.equal(Object.isFrozen(rev), true, `${ctx} migration review frozen`);

    const ackIn = {
      termsHash: tradeId,
      role: i % 2 === 0 ? 'seller' : 'buyer',
      disclosureVersion: 'manual-v1',
      sellerWithholdingAcknowledged: true,
      railReversibilityAcknowledged: true,
      deadlineRiskAcknowledged: true,
    };
    const ack = parseRiskAcknowledgement(ackIn);
    assert.deepEqual(ack, ackIn, `${ctx} risk ack full match`);
    assert.equal(Object.isFrozen(ack), true, `${ctx} risk ack frozen`);

    const maxRent = i === 0 ? '0' : i === 1 ? '9'.repeat(16) : String(randInt(rng, 1, 1_000_000));
    const intentId = randBase64url32(rng);
    const useStringRebuild = i % 3 === 0;
    const rebuildOf = useStringRebuild
      ? `legacy_rebuild_${randHex(rng, 16)}`
      : { binding, generation: randInt(rng, 1, 20), originProfileId: shortId, intentId };
    const prepIn = {
      type: 'review.prepare',
      tradeId,
      action: pick(rng, ['release', 'refund', 'payout']),
      fiatReceiptConfirmed: i % 2 === 0,
      maxRentTopUpLamports: maxRent,
      rebuildOf,
    };
    const prep = parseSolanaCommand(prepIn);
    assert.deepEqual(prep, prepIn, `${ctx} review.prepare full match`);

    const fundPrepIn = { type: 'funding.prepare', proposalId: shortId, rebuildOf };
    assert.deepEqual(parseSolanaCommand(fundPrepIn), fundPrepIn, `${ctx} funding.prepare full match`);
  }

  // 3) Exact Solana validation negative edges: risk-ack flags, parseMigrationReview upper ceiling & ':' networkId, LyingSolBackup (byteLength & length), SharedArrayBuffer, 0/1/MAX_BACKUP_BYTES, hostile getters.
  const ctxSolE = 'seed=0x501e00ff tag=web-sol-cmd-edges';
  const tid = 'a'.repeat(64);
  const sid = 'b'.repeat(32);
  const validIntentId = Buffer.alloc(32, 0x5a).toString('base64url');
  const solBind = { chain: 'solana', networkId: 'solana-localnet', deploymentId: 'escrow-v1', tradeId: tid };

  // Solana risk acknowledgement negative mutations
  const validSolAck = {
    termsHash: tid,
    role: 'seller',
    disclosureVersion: 'manual-v1',
    sellerWithholdingAcknowledged: true,
    railReversibilityAcknowledged: true,
    deadlineRiskAcknowledged: true,
  };
  assertSolanaUiThrows(() => parseRiskAcknowledgement({ ...validSolAck, sellerWithholdingAcknowledged: false }), 'INVALID_INPUT', `${ctxSolE} sol risk sellerWithholding=false`);
  assertSolanaUiThrows(() => parseRiskAcknowledgement({ ...validSolAck, railReversibilityAcknowledged: false }), 'INVALID_INPUT', `${ctxSolE} sol risk railReversibility=false`);
  assertSolanaUiThrows(() => parseRiskAcknowledgement({ ...validSolAck, deadlineRiskAcknowledged: false }), 'INVALID_INPUT', `${ctxSolE} sol risk deadlineRisk=false`);
  assertSolanaUiThrows(() => parseRiskAcknowledgement({ ...validSolAck, disclosureVersion: 'manual-v2' }), 'INVALID_INPUT', `${ctxSolE} sol risk bad disclosureVersion`);
  assertSolanaUiThrows(() => parseRiskAcknowledgement({ ...validSolAck, role: 'other' }), 'INVALID_INPUT', `${ctxSolE} sol risk bad role`);
  assertSolanaUiThrows(() => parseRiskAcknowledgement({ ...validSolAck, termsHash: 'bad' }), 'INVALID_INPUT', `${ctxSolE} sol risk bad termsHash`);
  assertSolanaUiThrows(() => parseRiskAcknowledgement({ ...validSolAck, extra: true }), 'INVALID_INPUT', `${ctxSolE} sol risk extra key`);

  // Solana migration review boundary & binding guards
  const baseMig = { id: sid, expiresAtMs: 1, binding: solBind, revision: 10, recordCount: 5, fromVersion: 1, toVersion: 2, requiresUpgradedReader: true };
  assertSolanaUiThrows(() => parseMigrationReview({ ...baseMig, recordCount: 33, revision: 33 }), 'INVALID_INPUT', `${ctxSolE} recordCount 33 > 32`);
  assertSolanaUiThrows(() => parseMigrationReview({ ...baseMig, revision: 4, recordCount: 5 }), 'INVALID_INPUT', `${ctxSolE} revision < recordCount`);
  assertSolanaUiThrows(() => parseMigrationReview({ ...baseMig, revision: Number.MAX_SAFE_INTEGER - 5, recordCount: 5 }), 'INVALID_INPUT', `${ctxSolE} revision > MAX_SAFE_INTEGER - recordCount - 1`);
  assertSolanaUiThrows(() => parseMigrationReview({ ...baseMig, binding: { ...solBind, networkId: 'solana:localnet' } }), 'INVALID_INPUT', `${ctxSolE} binding.networkId with colon refused`);
  assertSolanaUiThrows(() => parseMigrationReview({ ...baseMig, binding: { ...solBind, chain: 'evm' } }), 'INVALID_INPUT', `${ctxSolE} binding.chain !== solana refused`);
  assertSolanaUiThrows(() => parseMigrationReview({ ...baseMig, fromVersion: 2 }), 'INVALID_INPUT', `${ctxSolE} fromVersion !== 1`);
  assertSolanaUiThrows(() => parseMigrationReview({ ...baseMig, toVersion: 3 }), 'INVALID_INPUT', `${ctxSolE} toVersion !== 2`);
  assertSolanaUiThrows(() => parseMigrationReview({ ...baseMig, requiresUpgradedReader: false }), 'INVALID_INPUT', `${ctxSolE} requiresUpgradedReader=false`);
  assertSolanaUiThrows(() => parseMigrationReview({ ...baseMig, expiresAtMs: 0 }), 'INVALID_INPUT', `${ctxSolE} expiresAtMs=0`);

  assertSolanaUiThrows(() => parseSolanaCommand({ type: 'review.prepare', tradeId: tid, action: 'release', maxRentTopUpLamports: '9'.repeat(17) }), 'INVALID_INPUT', `${ctxSolE} 17-digit rent refused`);
  assertSolanaUiThrows(() => parseSolanaCommand({ type: 'review.prepare', tradeId: tid, action: 'release', maxRentTopUpLamports: '01' }), 'INVALID_INPUT', `${ctxSolE} leading-zero rent refused`);
  assertSolanaUiThrows(() => parseSolanaCommand({ type: 'review.prepare', tradeId: tid, action: 'fund' }), 'UNSUPPORTED_COMMAND', `${ctxSolE} unsupported review.prepare action`);
  assertSolanaUiThrows(
    () => parseSolanaCommand({
      type: 'review.prepare',
      tradeId: tid,
      action: 'release',
      rebuildOf: { binding: { ...solBind, tradeId: 'c'.repeat(64) }, generation: 1, originProfileId: sid, intentId: validIntentId },
    }),
    'INVALID_INPUT',
    `${ctxSolE} rebuildOf mismatched tradeId refused`,
  );
  assertSolanaUiThrows(
    () => parseSolanaCommand({
      type: 'review.prepare',
      tradeId: tid,
      action: 'release',
      rebuildOf: { binding: solBind, generation: 1, originProfileId: sid, intentId: 'not-a-32-byte-base64url-id' },
    }),
    'INVALID_INPUT',
    `${ctxSolE} rebuildOf bad intentId refused`,
  );
  assertSolanaUiThrows(() => parseSolanaCommand({ type: 'funding.proposal.import', text: 'x'.repeat(4097) }), 'INVALID_INPUT', `${ctxSolE} proposal > 4096`);
  assertSolanaUiThrows(() => parseSolanaCommand({ type: 'recovery.import', text: 'x'.repeat(16385), role: 'buyer' }), 'INVALID_INPUT', `${ctxSolE} recovery > 16384`);

  // Hostile getter MUST NOT execute!
  let solGetterHits = 0;
  const solTrap = { type: 'recovery.import', role: 'buyer' };
  Object.defineProperty(solTrap, 'text', { enumerable: true, get() { solGetterHits++; return 'ok'; } });
  assertSolanaUiThrows(() => parseSolanaCommand(solTrap), 'INVALID_INPUT', `${ctxSolE} getter field refused`);
  assert.equal(solGetterHits, 0, `${ctxSolE} getter never executed`);

  // Exact Solana backup boundaries (0 refused, 1 accepted, MAX_BACKUP_BYTES accepted), LyingSolBackup overriding BOTH byteLength & length, and SharedArrayBuffer!
  assertSolanaUiThrows(() => parseSolanaCommand({ type: 'backup.verify', profileId: sid, bytes: new Uint8Array(0), passphrase: 'valid passphrase here' }), 'INVALID_INPUT', `${ctxSolE} 0-byte sol backup.verify refused`);
  assertSolanaUiThrows(() => parseSolanaCommand({ type: 'backup.restore', bytes: new Uint8Array(0), sourcePassphrase: 'p1', destinationPassphrase: 'p2' }), 'INVALID_INPUT', `${ctxSolE} 0-byte sol backup.restore refused`);
  const sv1 = parseSolanaCommand({ type: 'backup.verify', profileId: sid, bytes: new Uint8Array([0x11]), passphrase: 'valid passphrase here' });
  assert.equal(sv1.bytes.byteLength, 1, `${ctxSolE} 1-byte sol backup.verify accepted`);
  const svMax = parseSolanaCommand({ type: 'backup.verify', profileId: sid, bytes: new Uint8Array(MAX_BACKUP_BYTES).fill(0x22), passphrase: 'valid passphrase here' });
  assert.equal(svMax.bytes.byteLength, MAX_BACKUP_BYTES, `${ctxSolE} MAX_BACKUP_BYTES sol backup.verify accepted`);
  const srMax = parseSolanaCommand({ type: 'backup.restore', bytes: new Uint8Array(MAX_BACKUP_BYTES).fill(0x22), sourcePassphrase: 'p1', destinationPassphrase: 'p2' });
  assert.equal(srMax.bytes.byteLength, MAX_BACKUP_BYTES, `${ctxSolE} MAX_BACKUP_BYTES sol backup.restore accepted`);

  class LyingSolBackup extends Uint8Array {
    get byteLength() { return 16; }
    get length() { return 16; }
  }
  const lyingSol = new LyingSolBackup(MAX_BACKUP_BYTES + 1);
  assertSolanaUiThrows(
    () => parseSolanaCommand({ type: 'backup.verify', profileId: sid, bytes: lyingSol, passphrase: 'valid passphrase here' }),
    'INVALID_INPUT',
    `${ctxSolE} lying Uint8Array subclass overriding byteLength & length refused`,
  );

  const sharedSolBytes = new Uint8Array(new SharedArrayBuffer(16)).fill(0x6b);
  assertSolanaUiThrows(
    () => parseSolanaCommand({ type: 'backup.verify', profileId: sid, bytes: sharedSolBytes, passphrase: 'valid passphrase here' }),
    'INVALID_INPUT',
    `${ctxSolE} SharedArrayBuffer-backed sol backup.verify refused`,
  );
  clearSolanaVerificationInput({ type: 'backup.verify', bytes: sharedSolBytes });
  assert.equal(sharedSolBytes.every(b => b === 0x6b), true, `${ctxSolE} clearSolanaVerificationInput MUST NOT wipe SharedArrayBuffer`);

  const solBuf = new Uint8Array(24).fill(0xdd);
  clearSolanaVerificationInput({ type: 'backup.verify', bytes: solBuf });
  assert.equal(solBuf.every(b => b === 0), true, `${ctxSolE} clearSolanaVerificationInput zeroes local ArrayBuffer`);

  // 4) Solana RPC URL + solanaLocalnetConfigDocument + parseSolanaLocalnetConfig positive round-trips AND non-shadowed D5 finality / immutability / native-SOL / ReleaseEnabled=0 / zero-getter negative tests!
  for (let i = 0; i < 12; i++) {
    const ctx = `seed=0x501e0001 tag=web-sol-cfg iter=${i}`;
    const port = i === 0 ? 1 : i === 1 ? 65535 : randInt(rng, 1024, 60000);
    const rpcUrl = `http://127.0.0.1:${port}/`;
    const parsedUrl = parseSolanaRpcUrl(rpcUrl);
    assert.deepEqual(parsedUrl, { url: rpcUrl, origin: `http://127.0.0.1:${port}` }, `${ctx} parseSolanaRpcUrl`);
    assert.equal(Object.isFrozen(parsedUrl), true, `${ctx} parsedUrl frozen`);

    const subMargin = i === 0 ? '0' : i === 1 ? '3600' : String(randInt(rng, 0, 3600));
    const relMargin = i === 0 ? '0' : i === 1 ? '604800' : String(randInt(rng, 0, 604800));
    const regJson = JSON.stringify(buildSolanaLocalnetRegistry(port));
    const regSha = sha256Hex(regJson);
    const doc = solanaLocalnetConfigDocument(
      i % 2 === 0
        ? { registryJson: regJson, registrySha256: regSha, rpcUrl, margins: { submitMarginSeconds: subMargin, releaseMarginSeconds: relMargin } }
        : { registryBytes: utf8.encode(regJson), registrySha256: regSha, rpcUrl, margins: { submitMarginSeconds: subMargin, releaseMarginSeconds: relMargin } },
    );
    assert.equal(doc.format, SOLANA_LOCALNET_FORMAT, `${ctx} format`);
    assert.equal(doc.ReleaseEnabled, 0, `${ctx} doc ReleaseEnabled=0`);
    const cfg = await parseSolanaLocalnetConfig(doc);
    assert.equal(cfg.ReleaseEnabled, 0, `${ctx} cfg ReleaseEnabled=0`);
    assert.equal(cfg.rpcOrigin, `http://127.0.0.1:${port}`, `${ctx} rpcOrigin`);
    assert.deepEqual(cfg.margins, { submitMarginSeconds: subMargin, releaseMarginSeconds: relMargin }, `${ctx} margins`);
    assert.equal(Object.isFrozen(cfg), true, `${ctx} cfg frozen`);
  }

  // Non-shadowed Solana config security gate mutations (each with freshly computed matching registrySha256!).
  const wrapSolReg = (regObj, rpcUrl = 'http://127.0.0.1:8899/', expectSchemaValid = true) => {
    const json = JSON.stringify(regObj);
    if (expectSchemaValid) parseRegistryBytes(utf8.encode(json)); // Prove config.ts rejects it directly, not shadowed by registry schema.
    return solanaLocalnetConfigDocument({
      registryJson: json,
      registrySha256: sha256Hex(json),
      rpcUrl,
      margins: { submitMarginSeconds: '60', releaseMarginSeconds: '600' },
    });
  };
  const validSolDoc = wrapSolReg(buildSolanaLocalnetRegistry(8899));

  // D5 finality & immutability enforcement (defense-in-depth at both registry schema and config parser):
  await assertSolanaConfigRejects(() => parseSolanaLocalnetConfig(wrapSolReg(buildSolanaLocalnetRegistry(8899, { commitment: 'confirmed' }), 'http://127.0.0.1:8899/', false)), `${ctxSolE} D5 commitment=confirmed refused`);
  await assertSolanaConfigRejects(() => parseSolanaLocalnetConfig(wrapSolReg(buildSolanaLocalnetRegistry(8899, { commitment: 'processed' }), 'http://127.0.0.1:8899/', false)), `${ctxSolE} D5 commitment=processed refused`);
  await assertSolanaConfigRejects(() => parseSolanaLocalnetConfig(wrapSolReg(buildSolanaLocalnetRegistry(8899, { upgradeAuthority: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' }), 'http://127.0.0.1:8899/', false)), `${ctxSolE} mutable upgradeAuthority refused`);

  // Config-level gates proven non-shadowed via parseRegistryBytes: wrong chain (EVM), non-local env, mismatched endpoint URL, SPL asset, native decimals != 9, multiple networks/deployments/endpoints/assets!
  const solEdgeRng = mulberry32(0x501e00ff);
  await assertSolanaConfigRejects(() => parseSolanaLocalnetConfig(wrapSolReg(buildEvmLocalnetRegistry(solEdgeRng, { port: 8899 }))), `${ctxSolE} EVM chain registry refused`);
  await assertSolanaConfigRejects(() => parseSolanaLocalnetConfig(wrapSolReg(buildSolanaLocalnetRegistry(8899, { environment: 'testnet' }))), `${ctxSolE} non-local environment refused`);
  await assertSolanaConfigRejects(() => parseSolanaLocalnetConfig(wrapSolReg(buildSolanaLocalnetRegistry(8899, { rpcUrl: 'http://127.0.0.1:8898/' }), 'http://127.0.0.1:8899/')), `${ctxSolE} mismatched endpoint url refused`);
  await assertSolanaConfigRejects(() => parseSolanaLocalnetConfig(wrapSolReg(buildSolanaLocalnetRegistry(8899, { asset: { id: 'usdc', kind: 'spl', address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6, transferPolicy: 'exact-transfer' } }))), `${ctxSolE} SPL asset refused`);
  await assertSolanaConfigRejects(() => parseSolanaLocalnetConfig(wrapSolReg(buildSolanaLocalnetRegistry(8899, { asset: { id: 'sol', kind: 'native', address: null, decimals: 8, transferPolicy: 'exact-transfer' } }))), `${ctxSolE} native decimals != 9 refused`);
  await assertSolanaConfigRejects(() => parseSolanaLocalnetConfig(wrapSolReg(buildSolanaLocalnetRegistry(8899, { extraDeployment: true }))), `${ctxSolE} multiple deployments refused`);
  await assertSolanaConfigRejects(() => parseSolanaLocalnetConfig(wrapSolReg(buildSolanaLocalnetRegistry(8899, { extraNetwork: true }))), `${ctxSolE} multiple networks refused`);
  await assertSolanaConfigRejects(() => parseSolanaLocalnetConfig(wrapSolReg(buildSolanaLocalnetRegistry(8899, { extraEndpoint: true }))), `${ctxSolE} multiple endpoints refused`);
  await assertSolanaConfigRejects(() => parseSolanaLocalnetConfig(wrapSolReg(buildSolanaLocalnetRegistry(8899, { extraAsset: true }))), `${ctxSolE} multiple assets refused`);

  // ReleaseEnabled non-0 variants, wrong digest, and zero-getter reflection on BOTH config builders/parsers!
  for (const badRel of [1, '0', false, null]) {
    await assertSolanaConfigRejects(() => parseSolanaLocalnetConfig({ ...validSolDoc, ReleaseEnabled: badRel }), `${ctxSolE} sol ReleaseEnabled=${String(badRel)} refused`);
  }
  await assertSolanaConfigRejects(() => parseSolanaLocalnetConfig({ ...validSolDoc, registrySha256: '0'.repeat(64) }), `${ctxSolE} wrong registrySha256 refused`);

  let solCfgGetterHits = 0;
  const solCfgTrap = { ...validSolDoc };
  Object.defineProperty(solCfgTrap, 'ReleaseEnabled', { enumerable: true, get() { solCfgGetterHits++; return 0; } });
  await assertSolanaConfigRejects(() => parseSolanaLocalnetConfig(solCfgTrap), `${ctxSolE} parseSolanaLocalnetConfig getter refused`);
  const solDocTrap = { registryJson: '{}', registrySha256: 'a'.repeat(64), rpcUrl: 'http://127.0.0.1:8899/' };
  Object.defineProperty(solDocTrap, 'margins', { enumerable: true, get() { solCfgGetterHits++; return { submitMarginSeconds: '0', releaseMarginSeconds: '0' }; } });
  assertSolanaConfigThrows(() => solanaLocalnetConfigDocument(solDocTrap), `${ctxSolE} solanaLocalnetConfigDocument getter refused`);
  assert.equal(solCfgGetterHits, 0, `${ctxSolE} zero config getter invocations`);

  // Exact RPC URL and margin boundary refusals (including default HTTP port :80!).
  for (const badUrl of [
    'http://127.0.0.1:0/',
    'http://127.0.0.1:80/',
    'http://127.0.0.1:100000/',
    'http://localhost:8899/',
    'https://127.0.0.1:8899/',
    'http://127.0.0.1:8899',
    'http://127.0.0.1:8899/rpc',
    'http://[::1]:8899/',
    'http://127.0.0.1:8899/?q=1',
  ]) {
    assertSolanaConfigThrows(() => parseSolanaRpcUrl(badUrl), `${ctxSolE} badUrl=${badUrl}`);
  }
  // 5-digit port > 65535 (e.g. 65536..99999) passes the port-length regex and fails closed inside `new URL(input)` with TypeError.
  for (const overPortUrl of ['http://127.0.0.1:65536/', 'http://127.0.0.1:99999/']) {
    assert.throws(() => parseSolanaRpcUrl(overPortUrl), TypeError, `${ctxSolE} overPortUrl=${overPortUrl} fails closed`);
  }
  const baseOpt = {
    registryJson: '{}',
    registrySha256: 'a'.repeat(64),
    rpcUrl: 'http://127.0.0.1:8899/',
  };
  assertSolanaConfigThrows(
    () => solanaLocalnetConfigDocument({ ...baseOpt, margins: { submitMarginSeconds: '3601', releaseMarginSeconds: '0' } }),
    `${ctxSolE} submitMargin 3601 refused`,
  );
  assertSolanaConfigThrows(
    () => solanaLocalnetConfigDocument({ ...baseOpt, margins: { submitMarginSeconds: '0', releaseMarginSeconds: '604801' } }),
    `${ctxSolE} releaseMargin 604801 refused`,
  );
});
