import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { RegistryService } from '../../../packages/domain/index.ts';
import { decodeBase64url, encodeBase64url, MAX_BACKUP_BYTES, MAX_REGISTRY_BYTES } from '../../../packages/schemas/index.ts';
import {
  SOLANA_LOCALNET_FORMAT,
  dataFields,
  parseSolanaRpcUrl,
  solanaLocalnetConfigDocument,
  parseSolanaLocalnetConfig,
} from '../src/solana-localnet/config.ts';
import {
  SolanaUiFailure,
  clearVerificationInput,
  fields,
  isLockedCommand,
  parseMigrationReview,
  parseRiskAcknowledgement,
  parseSolanaCommand,
} from '../src/solana-localnet/validation.ts';
import {
  wireBase64,
  wireBytes,
  createSolanaWalletBridge,
} from '../src/solana-localnet/wallet-bridge.ts';
import {
  createSolanaLocalRpc,
  createSolanaLocalSendRpc,
} from '../src/solana-localnet/rpc.ts';
import { createSolanaRecoveryClient } from '../src/solana-localnet/client.ts';
import { discoverSolanaWallets } from '../src/solana-localnet/discovery.ts';
import { GENESIS, rpcUrl as DEFAULT_RPC_URL, configOption } from './solana-localnet-support.mjs';

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng, min, max) {
  return min + Math.floor(rng() * (max - min + 1));
}

function randBytes(rng, len) {
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = Math.floor(rng() * 256);
  return out;
}

function randHex(rng, len) {
  const chars = '0123456789abcdef';
  let out = '';
  for (let i = 0; i < len; i++) out += chars[Math.floor(rng() * 16)];
  return out;
}

function makeSolanaBinding(rng) {
  return {
    chain: 'solana',
    networkId: 'solana-localnet',
    deploymentId: 'escrow-v1',
    tradeId: randHex(rng, 64),
  };
}

function makeMockSolanaWallet(rng, opts = {}) {
  const pubkey = randBytes(rng, 32);
  const address = `SolAddr${randHex(rng, 24)}`;
  const account = {
    address,
    publicKey: pubkey,
    chains: opts.chains ?? ['solana:localnet'],
    features: opts.features ?? ['solana:signTransaction'],
  };
  let changeListeners = [];
  const subscribedEvents = [];
  let offCalls = 0;
  let connectCalls = 0;
  let signCalls = 0;
  const wallet = {
    name: 'SyntheticSolanaWallet',
    accounts: [account],
    features: {
      'standard:events': {
        version: opts.eventsVersion ?? '1.0.0',
        on: opts.on ?? ((eventName, fn) => {
          subscribedEvents.push(eventName);
          changeListeners.push(fn);
          return () => {
            offCalls++;
            if (opts.throwOnOff) throw new Error('off-boom');
            changeListeners = changeListeners.filter(x => x !== fn);
          };
        }),
      },
      'standard:connect': {
        version: '1.0.0',
        connect: async () => {
          connectCalls++;
          if (opts.onConnect) return opts.onConnect(account, wallet);
          return { accounts: wallet.accounts };
        },
      },
      'solana:signTransaction': {
        version: '1.0.0',
        supportedTransactionVersions: opts.supportedVersions ?? ['legacy'],
        signTransaction: async (input) => {
          signCalls++;
          if (opts.onSign) return opts.onSign(input);
          return [{ signedTransaction: new Uint8Array([0xde, 0xad, 0xbe, 0xef, ...input.transaction.subarray(0, 4)]) }];
        },
      },
    },
    emitChange() {
      for (const fn of [...changeListeners]) fn();
    },
    counts: () => ({ offCalls, connectCalls, signCalls, subscribedEvents: [...subscribedEvents] }),
    account,
  };
  return wallet;
}

test('PBT: Solana localnet config URL/margin/document/registry parsing and fail-closed invariants', async () => {
  const SEED = 0x95010001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=solana-config`;

  // 1. parseSolanaRpcUrl accepts valid 127.0.0.1:[1..65535 \ {80}]/ and refuses default port 80 & all bypasses
  for (let i = 0; i < 20; i++) {
    let port = i === 0 ? 1 : i === 1 ? 65535 : randInt(rng, 2, 65534);
    if (port === 80) port = 8899; // HTTP default port 80 is normalized away by WHATWG URL and explicitly rejected by config.ts:36
    const parsed = parseSolanaRpcUrl(`http://127.0.0.1:${port}/`);
    assert.equal(parsed.url, `http://127.0.0.1:${port}/`, `${tag}: port=${port} url`);
    assert.equal(parsed.origin, `http://127.0.0.1:${port}`, `${tag}: port=${port} origin`);
    assert.equal(Object.isFrozen(parsed), true, `${tag}: parsed rpc url frozen`);
  }
  // Port 65536 fails URL parsing in Node's WHATWG URL constructor with TypeError
  assert.throws(() => parseSolanaRpcUrl('http://127.0.0.1:65536/'), err => err instanceof TypeError, `${tag}: port 65536 rejected`);
  const badUrls = [
    '', null, 1234,
    'http://127.0.0.1:0/', 'http://127.0.0.1:80/', 'http://127.0.0.1:08899/',
    'http://localhost:8899/', 'https://127.0.0.1:8899/', 'http://127.0.0.1:8899',
    'http://127.0.0.1:8899/rpc', 'http://127.0.0.1:8899/?x=1', 'http://127.0.0.1:8899/#h',
    'http://[::1]:8899/', 'ws://127.0.0.1:8899/',
  ];
  for (const url of badUrls) {
    assert.throws(() => parseSolanaRpcUrl(url), /SOLANA_LOCALNET_CONFIG_INVALID/, `${tag}: bad url ${String(url)}`);
  }

  // 2. dataFields accepts plain and null-prototype objects; refuses arrays, classes, getters, symbols, unknown keys
  const nullProto = Object.assign(Object.create(null), { a: 1 });
  assert.equal(dataFields(nullProto, ['a', 'b']).a, 1, `${tag}: null-proto allowed`);
  const withGetter = {};
  Object.defineProperty(withGetter, 'a', { enumerable: true, get: () => 1 });
  const withSymbol = { a: 1, [Symbol('k')]: 2 };
  class Custom {}
  for (const [label, bad] of [
    ['null', null], ['array', []], ['class', new Custom()], ['getter', withGetter],
    ['symbol', withSymbol], ['extra-key', { a: 1, c: 2 }],
  ]) {
    assert.throws(() => dataFields(bad, ['a', 'b']), /SOLANA_LOCALNET_CONFIG_INVALID/, `${tag}: dataFields ${label}`);
  }

  // 3. solanaLocalnetConfigDocument XOR registryJson/registryBytes, margin boundaries, and valid parse round-trip
  const validOpt = configOption();
  const docFromJson = solanaLocalnetConfigDocument(validOpt);
  assert.equal(docFromJson.format, SOLANA_LOCALNET_FORMAT, `${tag}: format`);
  assert.equal(docFromJson.ReleaseEnabled, 0, `${tag}: ReleaseEnabled=0`);
  assert.equal(Object.isFrozen(docFromJson), true, `${tag}: doc frozen`);

  const bytesOpt = {
    registryBytes: new TextEncoder().encode(validOpt.registryJson),
    registrySha256: validOpt.registrySha256,
    rpcUrl: validOpt.rpcUrl,
    margins: { submitMarginSeconds: '3600', releaseMarginSeconds: '604800' },
  };
  const docFromBytes = solanaLocalnetConfigDocument(bytesOpt);
  assert.equal(docFromBytes.registry, docFromJson.registry, `${tag}: json and bytes produce identical base64url registry`);

  // Boundary refusals in solanaLocalnetConfigDocument
  const badDocInputs = [
    ['both-json-and-bytes', { ...validOpt, registryBytes: new Uint8Array([1]) }],
    ['neither-json-nor-bytes', { registrySha256: validOpt.registrySha256, rpcUrl: validOpt.rpcUrl, margins: validOpt.margins }],
    ['empty-bytes', { ...bytesOpt, registryBytes: new Uint8Array(0) }],
    ['oversize-bytes', { ...bytesOpt, registryBytes: new Uint8Array(MAX_REGISTRY_BYTES + 1) }],
    ['submit-margin-3601', { ...validOpt, margins: { submitMarginSeconds: '3601', releaseMarginSeconds: '0' } }],
    ['release-margin-604801', { ...validOpt, margins: { submitMarginSeconds: '0', releaseMarginSeconds: '604801' } }],
    ['leading-zero-margin', { ...validOpt, margins: { submitMarginSeconds: '01', releaseMarginSeconds: '0' } }],
    ['bad-digest-upper', { ...validOpt, registrySha256: validOpt.registrySha256.toUpperCase() }],
  ];
  for (const [label, bad] of badDocInputs) {
    assert.throws(() => solanaLocalnetConfigDocument(bad), /SOLANA_LOCALNET_CONFIG_INVALID/, `${tag}: doc ${label}`);
  }

  // 4. parseSolanaLocalnetConfig valid round-trip + unshadowed single-field profile-guard rejections (each pre-verified against RegistryService.load!)
  const parsed = await parseSolanaLocalnetConfig(docFromJson);
  assert.equal(parsed.ReleaseEnabled, 0, `${tag}: parsed ReleaseEnabled=0`);
  assert.equal(parsed.rpcUrl, DEFAULT_RPC_URL, `${tag}: parsed rpcUrl`);
  assert.equal(parsed.rpcOrigin, DEFAULT_RPC_URL.slice(0, -1), `${tag}: parsed rpcOrigin`);
  assert.equal(parsed.network.chain, 'solana', `${tag}: parsed network chain`);
  assert.equal(Object.isFrozen(parsed), true, `${tag}: parsed config frozen`);

  const docMutations = [
    ['ReleaseEnabled=1', { ...docFromJson, ReleaseEnabled: 1 }],
    ['wrong-format', { ...docFromJson, format: 'p2p-offramp/solana-localnet-config/v2' }],
    ['digest-mismatch', { ...docFromJson, registrySha256: '0'.repeat(64) }],
    ['missing-key', { format: docFromJson.format, ReleaseEnabled: 0, registry: docFromJson.registry, registrySha256: docFromJson.registrySha256, rpcUrl: docFromJson.rpcUrl }],
    ['extra-key', { ...docFromJson, extra: true }],
  ];
  for (const [label, bad] of docMutations) {
    await assert.rejects(() => parseSolanaLocalnetConfig(bad), /SOLANA_LOCALNET_CONFIG_INVALID/, `${tag}: parse doc ${label}`);
  }

  const validLocalEvmNetwork = () => ({
    id: 'evm-localnet',
    chain: 'evm',
    chainIdentity: '31337',
    genesisHash: `0x${'11'.repeat(32)}`,
    environment: 'local',
    endpoints: [{ id: 'evm-rpc', url: DEFAULT_RPC_URL }],
    finality: { kind: 'evm-finalized-tag' },
    assets: [{ id: 'eth', kind: 'native', address: null, decimals: 18, transferPolicy: 'exact-transfer' }],
    deployments: [{
      id: 'evm-escrow-v1',
      address: `0x${'22'.repeat(20)}`,
      protocolVersion: 1,
      artifactSha256: '33'.repeat(32),
      runtime: { kind: 'evm-code', keccak256: '44'.repeat(32), upgradeable: false },
      supportedAssetIds: ['eth'],
    }],
  });

  const makeMutatedDoc = mutateRegistry => {
    const base = JSON.parse(validOpt.registryJson);
    mutateRegistry(base);
    const registryJson = JSON.stringify(base);
    const registrySha256 = createHash('sha256').update(registryJson).digest('hex');
    return solanaLocalnetConfigDocument({
      registryJson,
      registrySha256,
      rpcUrl: validOpt.rpcUrl,
      margins: validOpt.margins,
    });
  };

  // Every mutation below passes RegistryService.load() cleanly so rejection MUST come from config.ts:75-81!
  const profileGuardMutations = [
    ['zero-networks', reg => { reg.networks = []; }],
    ['two-networks', reg => { reg.networks.push(validLocalEvmNetwork()); }],
    ['evm-chain', reg => { reg.networks = [validLocalEvmNetwork()]; }],
    ['non-local-env', reg => { reg.networks[0].environment = 'testnet'; reg.networks[0].endpoints[0].url = 'https://127.0.0.1:18999/'; }],
    ['wrong-endpoint-url', reg => { reg.networks[0].endpoints[0].url = 'http://127.0.0.1:19999/'; }],
    ['two-endpoints', reg => { reg.networks[0].endpoints.push({ id: 'extra', url: 'http://127.0.0.1:19000/' }); }],
    ['spl-asset-kind', reg => { reg.networks[0].assets[0].kind = 'spl'; reg.networks[0].assets[0].address = GENESIS; }],
    ['two-assets', reg => { reg.networks[0].assets.push({ id: 'usdc', kind: 'spl', address: GENESIS, decimals: 6, transferPolicy: 'exact-transfer' }); }],
    ['wrong-decimals', reg => { reg.networks[0].assets[0].decimals = 6; }],
    ['zero-deployments', reg => { reg.networks[0].deployments = []; }],
    ['extra-deployment', reg => {
      const second = structuredClone(reg.networks[0].deployments[0]);
      second.id = 'escrow-v2';
      second.address = GENESIS;
      reg.networks[0].deployments.push(second);
    }],
  ];
  for (const [label, mutate] of profileGuardMutations) {
    const mutatedDoc = makeMutatedDoc(mutate);
    const bytes = decodeBase64url(mutatedDoc.registry, 1, MAX_REGISTRY_BYTES);
    const loaded = await new RegistryService().load(bytes, mutatedDoc.registrySha256);
    assert.equal(loaded.ok, true, `${tag}: pre-check RegistryService.load passes for profile guard ${label}`);
    await assert.rejects(
      () => parseSolanaLocalnetConfig(mutatedDoc),
      /SOLANA_LOCALNET_CONFIG_INVALID/,
      `${tag}: profile guard rejects ${label}`,
    );
  }

  // Defense-in-depth schema-rejected registry mutations (fail in RegistryService.load -> config.ts:73)
  const schemaDefenseMutations = [
    ['confirmed-finality', reg => { reg.networks[0].finality.commitment = 'confirmed'; }],
    ['non-null-upgradeAuthority', reg => { reg.networks[0].deployments[0].runtime.upgradeAuthority = GENESIS; }],
    ['supportedAssetIds-mismatch', reg => { reg.networks[0].deployments[0].supportedAssetIds = ['other']; }],
  ];
  for (const [label, mutate] of schemaDefenseMutations) {
    const mutatedDoc = makeMutatedDoc(mutate);
    const bytes = decodeBase64url(mutatedDoc.registry, 1, MAX_REGISTRY_BYTES);
    const loaded = await new RegistryService().load(bytes, mutatedDoc.registrySha256);
    assert.equal(loaded.ok, false, `${tag}: schema defense rejects ${label} at RegistryService.load`);
    await assert.rejects(
      () => parseSolanaLocalnetConfig(mutatedDoc),
      /SOLANA_LOCALNET_CONFIG_INVALID/,
      `${tag}: parseSolanaLocalnetConfig rejects schema mutation ${label}`,
    );
  }
});

test('PBT: Solana command validation, migration/risk parsers, locked-command truth table, and verification buffer zeroing', () => {
  const SEED = 0x95020001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=solana-validation`;

  // 1. isLockedCommand exact truth table
  const lockedTypes = new Set(['status', 'profile.lock', 'backup.exportLocked']);
  const allTypes = [
    'status', 'profile.lock', 'backup.exportLocked', 'refresh', 'review.cancel', 'backup.export',
    'profile.create', 'profile.unlock', 'backup.verify', 'backup.restore', 'manualRisk.acknowledge',
    'journal.migration.prepare', 'journal.migration.confirm', 'journal.migration.cancel',
    'funding.proposal.import', 'funding.wallet.connect', 'funding.prepare', 'funding.review.expire',
    'recovery.import', 'recovery.export', 'wallet.connect', 'review.prepare', 'review.confirm',
  ];
  for (const type of allTypes) {
    assert.equal(isLockedCommand(type), lockedTypes.has(type), `${tag}: isLockedCommand(${type})`);
  }

  // 2. clearVerificationInput zeroes owned ArrayBuffer Uint8Array on backup.verify, leaves SharedArrayBuffer/non-verify untouched, never throws
  const verifyBuf = randBytes(rng, 48);
  verifyBuf[0] = 0xfe;
  clearVerificationInput({ type: 'backup.verify', bytes: verifyBuf });
  assert.equal(verifyBuf.every(b => b === 0), true, `${tag}: clearVerificationInput zeroed backup.verify bytes`);

  const sharedBuf = new Uint8Array(new SharedArrayBuffer(8)).fill(0x5a);
  clearVerificationInput({ type: 'backup.verify', bytes: sharedBuf });
  assert.equal(sharedBuf.every(b => b === 0x5a), true, `${tag}: clearVerificationInput leaves SharedArrayBuffer untouched`);

  const restoreBuf = new Uint8Array([1, 2, 3, 4]);
  clearVerificationInput({ type: 'backup.restore', bytes: restoreBuf });
  assert.deepEqual(restoreBuf, new Uint8Array([1, 2, 3, 4]), `${tag}: non-verify bytes untouched`);

  const hostile = {};
  Object.defineProperty(hostile, 'type', { get() { throw new Error('boom'); } });
  clearVerificationInput(hostile);
  clearVerificationInput(null);
  clearVerificationInput('string');

  // 3. parseRiskAcknowledgement valid + single-field negative checks
  const validAck = {
    termsHash: randHex(rng, 64),
    role: 'seller',
    disclosureVersion: 'manual-v1',
    sellerWithholdingAcknowledged: true,
    railReversibilityAcknowledged: true,
    deadlineRiskAcknowledged: true,
  };
  const parsedAck = parseRiskAcknowledgement(validAck);
  assert.equal(Object.isFrozen(parsedAck), true, `${tag}: parsedAck frozen`);
  assert.equal(parseRiskAcknowledgement({ ...validAck, role: 'buyer' }).role, 'buyer', `${tag}: buyer ack valid`);
  for (const [label, bad] of [
    ['role-other', { ...validAck, role: 'arbiter' }],
    ['version', { ...validAck, disclosureVersion: 'manual-v2' }],
    ['withholding-false', { ...validAck, sellerWithholdingAcknowledged: false }],
    ['rail-false', { ...validAck, railReversibilityAcknowledged: false }],
    ['deadline-false', { ...validAck, deadlineRiskAcknowledged: false }],
    ['short-hash', { ...validAck, termsHash: randHex(rng, 62) }],
    ['extra-field', { ...validAck, extra: 1 }],
  ]) {
    assert.throws(
      () => parseRiskAcknowledgement(bad),
      err => err instanceof SolanaUiFailure && err.code === 'INVALID_INPUT',
      `${tag}: bad risk ack ${label}`,
    );
  }

  // 4. parseMigrationReview bounds (recordCount 0..32, revision in [recordCount, MAX_SAFE_INTEGER - recordCount - 1], chain=solana, 64-hex tradeId, no ':' in networkId)
  const binding = makeSolanaBinding(rng);
  const validMig = {
    id: randHex(rng, 32),
    expiresAtMs: 1_800_000_000_000,
    binding,
    revision: 32,
    recordCount: 32,
    fromVersion: 1,
    toVersion: 2,
    requiresUpgradedReader: true,
  };
  assert.equal(Object.isFrozen(parseMigrationReview(validMig)), true, `${tag}: valid migration review at recordCount=32`);
  assert.equal(
    parseMigrationReview({ ...validMig, recordCount: 5, revision: Number.MAX_SAFE_INTEGER - 6 }).revision,
    Number.MAX_SAFE_INTEGER - 6,
    `${tag}: migration review accepts exact max revision bound`,
  );
  for (const [label, bad] of [
    ['fromVersion=2', { ...validMig, fromVersion: 2 }],
    ['toVersion=3', { ...validMig, toVersion: 3 }],
    ['requiresUpgradedReader=false', { ...validMig, requiresUpgradedReader: false }],
    ['recordCount=33', { ...validMig, recordCount: 33, revision: 33 }],
    ['revision<recordCount', { ...validMig, recordCount: 5, revision: 4 }],
    ['revision-above-safe-bound', { ...validMig, recordCount: 5, revision: Number.MAX_SAFE_INTEGER - 5 }],
    ['expiresAtMs=0', { ...validMig, expiresAtMs: 0 }],
    ['networkId-colon', { ...validMig, binding: { ...binding, networkId: 'solana:local' } }],
    ['non-64hex-tradeId', { ...validMig, binding: { ...binding, tradeId: 'short-trade-id' } }],
    ['evm-chain', { ...validMig, binding: { ...binding, chain: 'evm' } }],
  ]) {
    assert.throws(
      () => parseMigrationReview(bad),
      err => err instanceof SolanaUiFailure && err.code === 'INVALID_INPUT',
      `${tag}: bad migration review ${label}`,
    );
  }

  // 5. parseSolanaCommand positive round-trips & exact error codes (INVALID_INPUT vs UNSUPPORTED_COMMAND)
  const profId = randHex(rng, 32);
  const tradeId = binding.tradeId;
  const revId = randHex(rng, 32);
  const pass = 'valid-solana-passphrase-for-pbt-01';
  const origBytes = randBytes(rng, 32);
  origBytes[0] = 0xab;

  const parsedVerify = parseSolanaCommand({ type: 'backup.verify', profileId: profId, bytes: origBytes, passphrase: pass });
  assert.equal(parsedVerify.type, 'backup.verify', `${tag}: backup.verify parsed`);
  origBytes[0] = 0x00;
  assert.equal(parsedVerify.bytes[0], 0xab, `${tag}: backup.verify defensively copies bytes`);
  assert.throws(
    () => parseSolanaCommand({ type: 'backup.verify', profileId: profId, bytes: sharedBuf, passphrase: pass }),
    err => err instanceof SolanaUiFailure && err.code === 'INVALID_INPUT',
    `${tag}: backup.verify rejects SharedArrayBuffer-backed Uint8Array`,
  );

  const parsedExportLocked = parseSolanaCommand({ type: 'backup.exportLocked', profileId: profId, uncheckedAcknowledged: true });
  assert.equal(parsedExportLocked.uncheckedAcknowledged, true, `${tag}: backup.exportLocked ok`);
  assert.throws(
    () => parseSolanaCommand({ type: 'backup.exportLocked', profileId: profId, uncheckedAcknowledged: false }),
    err => err instanceof SolanaUiFailure && err.code === 'INVALID_INPUT',
    `${tag}: backup.exportLocked requires uncheckedAcknowledged=true`,
  );

  // review.prepare valid actions + rebuildOf binding tradeId match/mismatch + invalid intentId + non-boolean fiatReceiptConfirmed + maxRentTopUpLamports bounds
  const intentId = encodeBase64url(randBytes(rng, 32));
  const validRebuildObj = { binding, generation: 1, originProfileId: profId, intentId };
  for (const action of ['release', 'refund', 'payout']) {
    const cmd = parseSolanaCommand({
      type: 'review.prepare',
      tradeId,
      action,
      fiatReceiptConfirmed: action === 'release',
      maxRentTopUpLamports: action === 'payout' ? '0' : '9999999999999999',
      rebuildOf: validRebuildObj,
    });
    assert.equal(cmd.action, action, `${tag}: review.prepare action=${action}`);
  }
  assert.throws(
    () => parseSolanaCommand({ type: 'review.prepare', tradeId, action: 'release', fiatReceiptConfirmed: 'yes' }),
    err => err instanceof SolanaUiFailure && err.code === 'INVALID_INPUT',
    `${tag}: review.prepare non-boolean fiatReceiptConfirmed -> INVALID_INPUT`,
  );
  assert.throws(
    () => parseSolanaCommand({
      type: 'review.prepare',
      tradeId,
      action: 'release',
      rebuildOf: { ...validRebuildObj, intentId: 'not-base64url-32-bytes' },
    }),
    err => err instanceof SolanaUiFailure && err.code === 'INVALID_INPUT',
    `${tag}: review.prepare invalid rebuildOf.intentId -> INVALID_INPUT`,
  );
  assert.throws(
    () => parseSolanaCommand({ type: 'review.prepare', tradeId, action: 'fund' }),
    err => err instanceof SolanaUiFailure && err.code === 'UNSUPPORTED_COMMAND',
    `${tag}: review.prepare unsupported action -> UNSUPPORTED_COMMAND`,
  );
  assert.throws(
    () => parseSolanaCommand({
      type: 'review.prepare',
      tradeId: randHex(rng, 64),
      action: 'release',
      rebuildOf: validRebuildObj,
    }),
    err => err instanceof SolanaUiFailure && err.code === 'INVALID_INPUT',
    `${tag}: review.prepare rebuildOf tradeId mismatch -> INVALID_INPUT`,
  );
  assert.throws(
    () => parseSolanaCommand({ type: 'review.prepare', tradeId, action: 'payout', maxRentTopUpLamports: '01' }),
    err => err instanceof SolanaUiFailure && err.code === 'INVALID_INPUT',
    `${tag}: leading-zero maxRentTopUpLamports -> INVALID_INPUT`,
  );
  const parsedFundingPrepare = parseSolanaCommand({ type: 'funding.prepare', proposalId: revId, rebuildOf: 'ok_rebuild-1' });
  assert.equal(parsedFundingPrepare.type, 'funding.prepare', `${tag}: funding.prepare type`);
  assert.equal(parsedFundingPrepare.proposalId, revId, `${tag}: funding.prepare proposalId`);
  assert.equal(parsedFundingPrepare.rebuildOf, 'ok_rebuild-1', `${tag}: funding.prepare accepts string rebuildOf`);
  assert.throws(
    () => parseSolanaCommand({ type: 'funding.wallet.connect', proposalId: revId, rebuildOf: 'ok_rebuild-1' }),
    err => err instanceof SolanaUiFailure && err.code === 'INVALID_INPUT',
    `${tag}: funding.wallet.connect refuses rebuildOf -> INVALID_INPUT`,
  );
  assert.throws(
    () => parseSolanaCommand({ type: 'unknown.command' }),
    err => err instanceof SolanaUiFailure && err.code === 'UNSUPPORTED_COMMAND',
    `${tag}: unknown command -> UNSUPPORTED_COMMAND`,
  );
  assert.throws(
    () => parseSolanaCommand({ type: 'backup.verify', profileId: profId, bytes: new Uint8Array([1]), passphrase: 'short' }),
    err => err instanceof SolanaUiFailure && err.code === 'INVALID_INPUT',
    `${tag}: backup.verify rejects short passphrase via encodePassphrase`,
  );
  assert.throws(
    () => parseSolanaCommand({ type: 'backup.restore', bytes: new Uint8Array(MAX_BACKUP_BYTES + 1), sourcePassphrase: pass, destinationPassphrase: pass }),
    err => err instanceof SolanaUiFailure && err.code === 'INVALID_INPUT',
    `${tag}: backup.restore > MAX_BACKUP_BYTES refused`,
  );
  assert.throws(
    () => fields({ a: 1 }, ['a', 'b']),
    err => err instanceof SolanaUiFailure && err.code === 'INVALID_INPUT',
    `${tag}: fields rejects missing required key`,
  );
});

test('PBT: Solana wallet-bridge wireBase64/wireBytes bijection, grant exclusivity, deadlines, and change/mutation revocation', async () => {
  const SEED = 0x95030001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=solana-wallet-bridge`;

  // 1. wireBase64 / wireBytes bijection + independent RFC 4648 base64 oracle over randomized sizes (1..1232) (M4)
  for (const len of [1, 2, 3, 17, 64, 512, 1232]) {
    const raw = randBytes(rng, len);
    const b64 = wireBase64(raw);
    assert.equal(b64, Buffer.from(raw).toString('base64'), `${tag}: wireBase64 matches RFC 4648 base64 len=${len}`);
    const back = wireBytes(b64);
    assert.deepEqual(back, raw, `${tag}: wireBase64/wireBytes round-trip len=${len}`);
  }
  const overMaxB64 = wireBase64(randBytes(rng, 1233));
  for (const [label, bad] of [
    ['empty', ''],
    ['non-string', 123],
    ['oversize-1233', overMaxB64],
    ['base64url-dash', 'ab-d'],
    ['whitespace', 'AAAA '],
    ['non-canonical-pad-bits', 'AB=='], // 0x00 with non-zero trailing pad bits -> canonical is 'AA=='
  ]) {
    assert.throws(() => wireBytes(bad), /WALLET_UNAUTHORIZED/, `${tag}: wireBytes rejects ${label}`);
  }

  // 2. Constructor requires standard:events v1.0.0 and function unsubscribe return (L2)
  const badWallet = makeMockSolanaWallet(rng, { eventsVersion: '2.0.0' });
  assert.throws(() => createSolanaWalletBridge(badWallet, () => {}), /WALLET_UNAUTHORIZED/, `${tag}: wrong events version`);
  const nonFnOffWallet = makeMockSolanaWallet(rng, { on: () => 'not-a-function' });
  assert.throws(() => createSolanaWalletBridge(nonFnOffWallet, () => {}), /WALLET_UNAUTHORIZED/, `${tag}: non-function events unsubscribe rejected`);

  // 3. Full connect -> signTransaction -> tampering -> wall-tightened pre-sign deadline -> rollback -> change event -> account mutation -> dispose
  let wallMs = 1_800_000_000_000;
  let monoMs = 50_000;
  let onChangeCalls = 0;
  let onConnectHook = null;
  let onSignHook = null;
  const wallet = makeMockSolanaWallet(rng, {
    throwOnOff: true,
    onConnect: (acct, w) => onConnectHook ? onConnectHook(acct, w) : { accounts: w.accounts },
    onSign: (inp) => onSignHook ? onSignHook(inp) : [{ signedTransaction: new Uint8Array([9, 8, 7, 6]) }],
  });
  const bridge = createSolanaWalletBridge(wallet, () => { onChangeCalls++; }, () => wallMs, () => monoMs);

  try {
    assert.deepEqual(wallet.counts().subscribedEvents, ['change'], `${tag}: subscribed exclusively to change event`);
    const txWire = wireBase64(randBytes(rng, 64));
    const altTxWire = wireBase64(randBytes(rng, 64));
    const signReq = { method: 'signTransaction', account: wallet.account.address, chain: 'solana:localnet', transaction: txWire };
    const makeReview = (extra = {}) => ({
      id: randHex(rng, 32),
      action: 'release',
      expiresAtMs: wallMs + 5000,
      monotonicExpiresAtMs: monoMs + 5000,
      walletRequest: signReq,
      ...extra,
    });

    // Unapproved requests fail without prompting the wallet (H3)
    await assert.rejects(() => bridge.request({ method: 'connect' }), /WALLET_UNAUTHORIZED/, `${tag}: unapproved connect`);
    await assert.rejects(() => bridge.request(signReq), /WALLET_UNAUTHORIZED/, `${tag}: unapproved sign`);
    assert.equal(wallet.counts().connectCalls, 0, `${tag}: unapproved connect never invokes wallet.connect`);
    assert.equal(wallet.counts().signCalls, 0, `${tag}: unapproved sign never invokes wallet.signTransaction`);

    // beginReview rejects non-solana:localnet chain and non-signTransaction method (wallet-bridge.ts:88, H3)
    assert.throws(
      () => bridge.beginReview(makeReview({ walletRequest: { ...signReq, chain: 'solana:mainnet' } })),
      /WALLET_UNAUTHORIZED/,
      `${tag}: beginReview refuses solana:mainnet`,
    );
    assert.throws(
      () => bridge.beginReview(makeReview({ walletRequest: { method: 'connect' } })),
      /WALLET_UNAUTHORIZED/,
      `${tag}: beginReview refuses non-signTransaction method`,
    );

    // beginConnect exclusivity + change event during connect is ignored (wallet-bridge.ts:65)
    const endConnect = bridge.beginConnect();
    assert.throws(() => bridge.beginConnect(), /WALLET_UNAUTHORIZED/, `${tag}: double beginConnect`);
    assert.throws(() => bridge.beginReview(makeReview()), /WALLET_UNAUTHORIZED/, `${tag}: beginReview during connect`);
    onConnectHook = (acct, w) => {
      w.emitChange(); // standard:events change fired during connect must NOT revoke connect!
      return { accounts: [acct] };
    };
    const connected = await bridge.request({ method: 'connect' });
    assert.equal(connected.accounts.length, 1, `${tag}: connect returned 1 account`);
    assert.equal(connected.accounts[0].address, wallet.account.address, `${tag}: connected address matches`);
    assert.equal(wallet.counts().connectCalls, 1, `${tag}: connect invoked wallet.connect once`);
    assert.equal(onChangeCalls, 0, `${tag}: change event during connect ignored`);
    endConnect();
    onConnectHook = null;

    // Duplicate addresses returned from connect refused
    const endDup = bridge.beginConnect();
    onConnectHook = (acct) => ({ accounts: [acct, { ...acct, publicKey: new Uint8Array(acct.publicKey) }] });
    await assert.rejects(() => bridge.request({ method: 'connect' }), /WALLET_UNAUTHORIZED/, `${tag}: duplicate connect addresses refused`);
    endDup();
    onConnectHook = null;

    // Tampered signTransaction payload or account rejected BEFORE invoking wallet.signTransaction (wallet-bridge.ts:114, H3)
    const endTamper = bridge.beginReview(makeReview());
    const signsBeforeTamper = wallet.counts().signCalls;
    await assert.rejects(
      () => bridge.request({ ...signReq, transaction: altTxWire }),
      /WALLET_UNAUTHORIZED/,
      `${tag}: tampered transaction rejected`,
    );
    await assert.rejects(
      () => bridge.request({ ...signReq, account: `SolAddr${randHex(rng, 24)}` }),
      /WALLET_UNAUTHORIZED/,
      `${tag}: tampered account rejected`,
    );
    assert.equal(wallet.counts().signCalls, signsBeforeTamper, `${tag}: tampered sign never prompts wallet`);
    endTamper();

    // Valid signTransaction succeeds once and consumes approval (replay never prompts wallet)
    const endSign = bridge.beginReview(makeReview());
    const signed = await bridge.request(signReq);
    assert.equal(signed.signedTransaction, wireBase64(new Uint8Array([9, 8, 7, 6])), `${tag}: signedTransaction exact`);
    assert.equal(wallet.counts().signCalls, 1, `${tag}: approved sign invoked wallet once`);
    await assert.rejects(() => bridge.request(signReq), /WALLET_UNAUTHORIZED/, `${tag}: approval single-use`);
    assert.equal(wallet.counts().signCalls, 1, `${tag}: replayed sign never invokes wallet`);
    endSign();

    // Wall-tightened monotonic deadline: expiresAtMs = wallMs + 400 (< monoMs + 5000), wall stalled, monoMs += 400 -> rejects BEFORE prompting wallet (wallet-bridge.ts:129, H3)!
    const endTight = bridge.beginReview(makeReview({ expiresAtMs: wallMs + 400, monotonicExpiresAtMs: monoMs + 5000 }));
    monoMs += 400;
    const signsBeforeExpired = wallet.counts().signCalls;
    await assert.rejects(() => bridge.request(signReq), /WALLET_UNAUTHORIZED/, `${tag}: wall-tightened monotonic deadline enforced`);
    assert.equal(wallet.counts().signCalls, signsBeforeExpired, `${tag}: expired pre-sign deadline never prompts wallet`);
    endTight();

    // Monotonic clock rollback during async sign -> rejects!
    const endRollback = bridge.beginReview(makeReview());
    onSignHook = async () => {
      monoMs -= 10;
      return [{ signedTransaction: new Uint8Array([1, 2, 3]) }];
    };
    await assert.rejects(() => bridge.request(signReq), /WALLET_UNAUTHORIZED/, `${tag}: monotonic rollback during sign rejected`);
    monoMs += 10;
    endRollback();
    onSignHook = null;

    // Mid-flight wallet account publicKey mutation during sign -> currentAccount check rejects!
    const endMutate = bridge.beginReview(makeReview());
    onSignHook = async () => {
      wallet.account.publicKey[0] ^= 0xff;
      return [{ signedTransaction: new Uint8Array([1, 2, 3]) }];
    };
    await assert.rejects(() => bridge.request(signReq), /WALLET_UNAUTHORIZED/, `${tag}: mid-flight account mutation rejected`);
    wallet.account.publicKey[0] ^= 0xff;
    endMutate();
    onSignHook = null;

    // Mid-flight change event during sign revokes authority and fires onChange! (L3: attach catch to pendingSign immediately)
    const signEntered = Promise.withResolvers();
    const releaseSign = Promise.withResolvers();
    const endRevoke = bridge.beginReview(makeReview());
    onSignHook = async () => {
      signEntered.resolve();
      await releaseSign.promise;
      return [{ signedTransaction: new Uint8Array([1, 2, 3]) }];
    };
    const pendingSign = bridge.request(signReq);
    pendingSign.catch(() => {});
    await signEntered.promise;
    try {
      wallet.emitChange();
      assert.equal(onChangeCalls, 1, `${tag}: change during sign fires onChange`);
      assert.throws(() => bridge.beginConnect(), /WALLET_UNAUTHORIZED/, `${tag}: physical=sign blocks beginConnect`);
    } finally {
      releaseSign.resolve();
    }
    await assert.rejects(() => pendingSign, /WALLET_UNAUTHORIZED/, `${tag}: change event during sign rejects pending sign`);
    endRevoke();
    onSignHook = null;
  } finally {
    // dispose swallows throwing off() without preventing revocation
    bridge.dispose();
  }
  assert.equal(wallet.counts().offCalls, 1, `${tag}: dispose invoked unsubscribe once`);
  assert.throws(() => bridge.beginConnect(), /WALLET_UNAUTHORIZED/, `${tag}: disposed bridge refuses beginConnect`);

  // 4. Account chain/feature capabilities and legacy transaction version gates (wallet-bridge.ts:125, 127, H3, L2)
  for (const [label, walletOpts] of [
    ['missing-localnet-chain', { chains: ['solana:mainnet'] }],
    ['missing-signTransaction-feature', { features: ['solana:signMessage'] }],
    ['missing-legacy-version', { supportedVersions: [0] }],
  ]) {
    const capWallet = makeMockSolanaWallet(rng, walletOpts);
    const capBridge = createSolanaWalletBridge(capWallet, () => {}, () => wallMs, () => monoMs);
    try {
      const endC = capBridge.beginConnect();
      await capBridge.request({ method: 'connect' });
      endC();
      const capReq = { method: 'signTransaction', account: capWallet.account.address, chain: 'solana:localnet', transaction: wireBase64(randBytes(rng, 32)) };
      const endR = capBridge.beginReview({
        id: randHex(rng, 32),
        action: 'release',
        expiresAtMs: wallMs + 5000,
        monotonicExpiresAtMs: monoMs + 5000,
        walletRequest: capReq,
      });
      await assert.rejects(() => capBridge.request(capReq), /WALLET_UNAUTHORIZED/, `${tag}: ${label} rejected`);
      assert.equal(capWallet.counts().signCalls, 0, `${tag}: ${label} never prompts wallet`);
      endR();
    } finally {
      capBridge.dispose();
    }
  }
});

test('PBT: Solana local read/send HTTP RPC ports enforce method allowlist, send options, 2MiB cap, strict JSON-RPC, and zero retries', async () => {
  const SEED = 0x95040001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=solana-rpc`;

  const origFetch = globalThis.fetch;
  let fetchCalls = [];
  let nextFetchImpl = null;

  const makeStreamResponse = (chunks, { ok = true, contentLength = null, onCancel = null, stats = null } = {}) => {
    let idx = 0;
    return {
      ok,
      headers: { get: name => (name.toLowerCase() === 'content-length' ? contentLength : null) },
      body: {
        getReader() {
          if (stats) stats.readerOpened = true;
          return {
            async read() {
              if (idx >= chunks.length) return { done: true, value: undefined };
              if (stats) stats.chunksRead++;
              return { done: false, value: chunks[idx++] };
            },
            async cancel() { onCancel?.(); },
          };
        },
      },
    };
  };

  let readRpc = null;
  let sendRpc = null;

  try {
    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url, init, body: JSON.parse(init.body) });
      return nextFetchImpl(url, init);
    };
    readRpc = createSolanaLocalRpc(DEFAULT_RPC_URL);
    sendRpc = createSolanaLocalSendRpc(DEFAULT_RPC_URL);

    // 1. All 8 allowed read methods succeed with strict fetch init; disallowed methods fail without calling fetch
    const allowedReads = [
      'getGenesisHash', 'getMultipleAccounts', 'getBlock', 'getLatestBlockhash',
      'getSignatureStatuses', 'getBlockHeight', 'isBlockhashValid', 'getFirstAvailableBlock',
    ];
    for (let i = 0; i < allowedReads.length; i++) {
      const method = allowedReads[i];
      const expectedId = i + 1;
      nextFetchImpl = async (_url, init) => {
        const req = JSON.parse(init.body);
        const bytes = new TextEncoder().encode(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { okMethod: method } }));
        return makeStreamResponse([bytes]);
      };
      const result = await readRpc.request({ method, params: [] });
      assert.deepEqual(result, { okMethod: method }, `${tag}: read ${method} result`);
      const last = fetchCalls.at(-1);
      assert.equal(last.body.id, expectedId, `${tag}: monotonic id=${expectedId}`);
      assert.equal(last.init.credentials, 'omit', `${tag}: credentials omit`);
      assert.equal(last.init.redirect, 'error', `${tag}: redirect error`);
      assert.equal(last.init.cache, 'no-store', `${tag}: cache no-store`);
      assert.equal(last.init.referrerPolicy, 'no-referrer', `${tag}: referrerPolicy no-referrer`);
    }

    const callsBeforeDisallowed = fetchCalls.length;
    for (const badMethod of ['sendTransaction', 'getBalance', 'requestAirdrop']) {
      await assert.rejects(() => readRpc.request({ method: badMethod }), /RPC_UNAVAILABLE/, `${tag}: read refuses ${badMethod}`);
    }
    assert.equal(fetchCalls.length, callsBeforeDisallowed, `${tag}: disallowed read methods never call fetch`);

    // Pre-aborted or non-AbortSignal caller signal refused before fetch (rpc.ts:73, M2)
    const preAbortedRead = new AbortController();
    preAbortedRead.abort();
    await assert.rejects(() => readRpc.request({ method: 'getBlockHeight', signal: preAbortedRead.signal }), /RPC_UNAVAILABLE/, `${tag}: pre-aborted read signal refused`);
    await assert.rejects(() => readRpc.request({ method: 'getBlockHeight', signal: { aborted: false } }), /RPC_UNAVAILABLE/, `${tag}: non-AbortSignal read signal refused`);
    assert.equal(fetchCalls.length, callsBeforeDisallowed, `${tag}: invalid/aborted read signals never call fetch`);

    // 2. Oversized request (>16384B), unshadowed Content-Length > 2MiB, unshadowed streamed > 2MiB, !response.ok, bad JSON-RPC replies all refuse RPC_UNAVAILABLE
    await assert.rejects(() => readRpc.request({ method: 'getBlock', params: ['x'.repeat(17000)] }), /RPC_UNAVAILABLE/, `${tag}: >16KB body refused`);
    assert.equal(fetchCalls.length, callsBeforeDisallowed, `${tag}: >16KB body refused before fetch`);

    // Unshadowed Content-Length > 2MiB: valid JSON-RPC body, reader MUST NOT even be opened (rpc.ts:44, H2)
    const clStats = { readerOpened: false, chunksRead: 0 };
    nextFetchImpl = async (_u, init) => {
      const req = JSON.parse(init.body);
      const validBody = new TextEncoder().encode(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: 1 }));
      return makeStreamResponse([validBody], { contentLength: String(2 * 1024 * 1024 + 1), stats: clStats });
    };
    await assert.rejects(() => readRpc.request({ method: 'getBlockHeight' }), /RPC_UNAVAILABLE/, `${tag}: Content-Length > 2MiB rejected`);
    assert.equal(clStats.readerOpened, false, `${tag}: Content-Length > 2MiB refused before opening body reader`);

    // Unshadowed streamed > 2MiB: valid 4-chunk JSON-RPC response exceeding 2MiB on chunk 3 -> aborts BEFORE chunk 4 (rpc.ts:51, H2)
    let cancelCount = 0;
    const streamStats = { readerOpened: false, chunksRead: 0 };
    nextFetchImpl = async (_u, init) => {
      const req = JSON.parse(init.body);
      const enc = new TextEncoder();
      const prefix = enc.encode(`{"jsonrpc":"2.0","id":${req.id},"result":"`);
      const chunk1 = new Uint8Array(1024 * 1024);
      chunk1.fill(0x61); // 'a'
      chunk1.set(prefix, 0);
      const chunk2 = new Uint8Array(1024 * 1024).fill(0x62); // 'b' -> total exactly 2MiB
      const chunk3 = enc.encode('c'); // pushes total to 2MiB + 1 > CAP
      const chunk4 = enc.encode('"}'); // valid closing JSON never read if CAP enforced!
      return makeStreamResponse([chunk1, chunk2, chunk3, chunk4], { onCancel: () => { cancelCount++; }, stats: streamStats });
    };
    await assert.rejects(() => readRpc.request({ method: 'getBlockHeight' }), /RPC_UNAVAILABLE/, `${tag}: streamed > 2MiB rejected`);
    assert.equal(cancelCount, 1, `${tag}: oversized stream cancels reader`);
    assert.equal(streamStats.chunksRead, 3, `${tag}: oversized stream aborted immediately on chunk 3 (< 4)`);

    // HTTP !response.ok with valid JSON-RPC body still rejected before opening reader (rpc.ts:43, M2)
    const httpErrStats = { readerOpened: false, chunksRead: 0 };
    nextFetchImpl = async (_u, init) => {
      const req = JSON.parse(init.body);
      return makeStreamResponse(
        [new TextEncoder().encode(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: 1 }))],
        { ok: false, stats: httpErrStats },
      );
    };
    await assert.rejects(() => readRpc.request({ method: 'getBlockHeight' }), /RPC_UNAVAILABLE/, `${tag}: !response.ok rejected despite valid JSON body`);
    assert.equal(httpErrStats.readerOpened, false, `${tag}: !response.ok refused before opening reader`);

    // Strict JSON-RPC reply validation: wrong id, wrong version, extra key, error reply, and UNSHADOWED fatal UTF-8 (0xff inside valid JSON string, M2)
    const badReplies = [
      ['wrong-id', req => new TextEncoder().encode(JSON.stringify({ jsonrpc: '2.0', id: req.id + 1, result: 1 }))],
      ['wrong-version', req => new TextEncoder().encode(JSON.stringify({ jsonrpc: '1.0', id: req.id, result: 1 }))],
      ['extra-key', req => new TextEncoder().encode(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: 1, extra: 2 }))],
      ['jsonrpc-error', req => new TextEncoder().encode(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'fail' } }))],
      ['invalid-utf8-in-valid-json', req => {
        const pre = new TextEncoder().encode(`{"jsonrpc":"2.0","id":${req.id},"result":"`);
        const suf = new TextEncoder().encode('"}');
        const out = new Uint8Array(pre.length + 1 + suf.length);
        out.set(pre, 0);
        out[pre.length] = 0xff;
        out.set(suf, pre.length + 1);
        return out;
      }],
    ];
    for (const [label, makeBytes] of badReplies) {
      nextFetchImpl = async (_u, init) => makeStreamResponse([makeBytes(JSON.parse(init.body))]);
      await assert.rejects(() => readRpc.request({ method: 'getBlockHeight' }), /RPC_UNAVAILABLE/, `${tag}: bad reply ${label}`);
    }

    // Mid-flight caller AbortSignal cancels active fetch (rpc.ts:37, M2)
    {
      const midEntered = Promise.withResolvers();
      let abortedByCaller = false;
      const callerAc = new AbortController();
      nextFetchImpl = (_u, init) => new Promise((_res, rej) => {
        midEntered.resolve();
        init.signal.addEventListener('abort', () => { abortedByCaller = true; rej(new Error('caller-abort')); }, { once: true });
      });
      const reqP = readRpc.request({ method: 'getGenesisHash', signal: callerAc.signal });
      reqP.catch(() => {});
      await midEntered.promise;
      callerAc.abort();
      await assert.rejects(() => reqP, /RPC_UNAVAILABLE/, `${tag}: mid-flight caller abort rejects RPC_UNAVAILABLE`);
      assert.equal(abortedByCaller, true, `${tag}: caller AbortSignal propagated to fetch signal`);
    }

    // 3. sendRpc enforces exact SendOptions & single-attempt zero-retry semantics (asserted outside fetch mock)
    const wire = wireBase64(randBytes(rng, 48));
    let observedSendBody = null;
    nextFetchImpl = async (_u, init) => {
      const req = JSON.parse(init.body);
      observedSendBody = req;
      return makeStreamResponse([new TextEncoder().encode(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: 'sig123' }))]);
    };
    const sig = await sendRpc.sendTransaction(wire, { encoding: 'base64', skipPreflight: true, maxRetries: 0 });
    assert.equal(sig, 'sig123', `${tag}: sendTransaction succeeds`);
    assert.equal(observedSendBody?.method, 'sendTransaction', `${tag}: sendTransaction method`);
    assert.deepEqual(
      observedSendBody?.params,
      [wire, { encoding: 'base64', skipPreflight: true, maxRetries: 0 }],
      `${tag}: exact sendTransaction params`,
    );

    const callsBeforeBadSend = fetchCalls.length;
    const getterOpt = { encoding: 'base64', skipPreflight: true, maxRetries: 0 };
    Object.defineProperty(getterOpt, 'signal', { enumerable: true, get: () => undefined });
    const abortedCtrl = new AbortController();
    abortedCtrl.abort();
    const badSendCases = [
      ['empty-wire', '', { encoding: 'base64', skipPreflight: true, maxRetries: 0 }],
      ['oversize-wire', 'A'.repeat(1645), { encoding: 'base64', skipPreflight: true, maxRetries: 0 }],
      ['skipPreflight-false', wire, { encoding: 'base64', skipPreflight: false, maxRetries: 0 }],
      ['maxRetries-1', wire, { encoding: 'base64', skipPreflight: true, maxRetries: 1 }],
      ['wrong-encoding', wire, { encoding: 'base58', skipPreflight: true, maxRetries: 0 }],
      ['extra-key', wire, { encoding: 'base64', skipPreflight: true, maxRetries: 0, preflightCommitment: 'finalized' }],
      ['getter-signal', wire, getterOpt],
      ['aborted-signal', wire, { encoding: 'base64', skipPreflight: true, maxRetries: 0, signal: abortedCtrl.signal }],
    ];
    for (const [label, w, opt] of badSendCases) {
      await assert.rejects(() => sendRpc.sendTransaction(w, opt), /RPC_UNAVAILABLE/, `${tag}: bad send ${label}`);
    }
    assert.equal(fetchCalls.length, callsBeforeBadSend, `${tag}: invalid send options never invoke fetch`);

    // Failed fetch on sendTransaction is NEVER retried (exact 1 attempt)
    nextFetchImpl = async () => { throw new Error('network down'); };
    await assert.rejects(
      () => sendRpc.sendTransaction(wire, { encoding: 'base64', skipPreflight: true, maxRetries: 0 }),
      /RPC_UNAVAILABLE/,
      `${tag}: network error -> RPC_UNAVAILABLE`,
    );
    assert.equal(fetchCalls.length, callsBeforeBadSend + 1, `${tag}: sendTransaction makes strictly 1 attempt (zero retry)`);

    // sendRpc.dispose() aborts in-flight sendTransaction and refuses post-dispose sends before fetch (rpc.ts:87, 93, M2)
    {
      const sendEntered = Promise.withResolvers();
      let sendAborted = false;
      nextFetchImpl = (_u, init) => new Promise((_res, rej) => {
        sendEntered.resolve();
        init.signal.addEventListener('abort', () => { sendAborted = true; rej(new Error('send-disposed')); }, { once: true });
      });
      const inFlightSend = sendRpc.sendTransaction(wire, { encoding: 'base64', skipPreflight: true, maxRetries: 0 });
      inFlightSend.catch(() => {});
      await sendEntered.promise;
      sendRpc.dispose();
      await assert.rejects(() => inFlightSend, /RPC_UNAVAILABLE/, `${tag}: disposed sendRpc rejects in-flight send`);
      assert.equal(sendAborted, true, `${tag}: sendRpc.dispose aborted active fetch signal`);
      const callsAfterSendDispose = fetchCalls.length;
      await assert.rejects(
        () => sendRpc.sendTransaction(wire, { encoding: 'base64', skipPreflight: true, maxRetries: 0 }),
        /RPC_UNAVAILABLE/,
        `${tag}: post-dispose sendRpc refused`,
      );
      assert.equal(fetchCalls.length, callsAfterSendDispose, `${tag}: post-dispose sendRpc never invokes fetch`);
    }

    // readRpc.dispose() aborts in-flight read and refuses future requests
    const entered = Promise.withResolvers();
    let abortedByDispose = false;
    nextFetchImpl = (_u, init) => new Promise((_res, rej) => {
      entered.resolve();
      init.signal.addEventListener('abort', () => { abortedByDispose = true; rej(new Error('aborted')); }, { once: true });
    });
    const inFlight = readRpc.request({ method: 'getGenesisHash' });
    inFlight.catch(() => {});
    await entered.promise;
    readRpc.dispose();
    await assert.rejects(() => inFlight, /RPC_UNAVAILABLE/, `${tag}: disposed read rejects`);
    assert.equal(abortedByDispose, true, `${tag}: dispose aborted active fetch signal`);
    await assert.rejects(() => readRpc.request({ method: 'getGenesisHash' }), /RPC_UNAVAILABLE/, `${tag}: post-dispose read refused`);
  } finally {
    readRpc?.dispose();
    sendRpc?.dispose();
    globalThis.fetch = origFetch;
  }
});

test('PBT: createSolanaRecoveryClient exportOnly gating, manual-risk enforcement, backup.verify zeroing, migration & wallet-change barriers', async () => {
  const SEED = 0x95050001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=solana-client`;

  const cfg = await parseSolanaLocalnetConfig(solanaLocalnetConfigDocument(configOption()));
  // ReleaseEnabled !== 0 refused before Worker construction
  assert.throws(
    () => createSolanaRecoveryClient({ ...cfg, ReleaseEnabled: 1 }, null),
    /LOCAL_PROFILE_REQUIRED/,
    `${tag}: ReleaseEnabled !== 0 refused`,
  );

  const origWorker = globalThis.Worker;
  const origAddListener = globalThis.addEventListener;
  const origRemoveListener = globalThis.removeEventListener;
  const globalTarget = new EventTarget();
  const activeGlobalListeners = new Map();
  const workers = [];
  class FakeWorker extends EventTarget {
    sent = [];
    terminated = 0;
    constructor(_url, opts) {
      super();
      this.name = opts?.name;
      workers.push(this);
    }
    postMessage(msg) {
      this.sent.push(structuredClone(msg));
      this.onPost?.(msg, this);
    }
    emit(data) {
      this.dispatchEvent(new MessageEvent('message', { data }));
    }
    terminate() { this.terminated++; }
  }

  try {
    globalThis.Worker = FakeWorker;
    globalThis.addEventListener = (type, fn, opts) => {
      if (!activeGlobalListeners.has(type)) activeGlobalListeners.set(type, new Set());
      activeGlobalListeners.get(type).add(fn);
      return globalTarget.addEventListener(type, fn, opts);
    };
    globalThis.removeEventListener = (type, fn, opts) => {
      activeGlobalListeners.get(type)?.delete(fn);
      if (activeGlobalListeners.get(type)?.size === 0) activeGlobalListeners.delete(type);
      return globalTarget.removeEventListener(type, fn, opts);
    };

    // 0. Constructor terminates Worker if createSolanaWalletBridge throws (client.ts:53, M3)
    const badWalletForClient = makeMockSolanaWallet(rng, { eventsVersion: '2.0.0' });
    assert.throws(
      () => createSolanaRecoveryClient(cfg, badWalletForClient),
      /WALLET_UNAUTHORIZED/,
      `${tag}: bad wallet throws in createSolanaRecoveryClient`,
    );
    assert.equal(workers.at(-1).terminated, 1, `${tag}: failed wallet bridge terminates constructed Worker`);

    // 1. Export-only mode (wallet === null) uses 'solana-locked-export' and rejects non-locked commands with WALLET_REQUIRED
    const exportClient = createSolanaRecoveryClient(cfg, null);
    try {
      assert.equal(activeGlobalListeners.get('pagehide')?.size, 1, `${tag}: pagehide listener attached`);
      assert.equal(exportClient.exportOnly, true, `${tag}: exportOnly=true`);
      assert.equal(workers.at(-1).name, 'solana-locked-export', `${tag}: worker name solana-locked-export`);
      const blocked = await exportClient.request({ type: 'profile.create', passphrase: 'valid-solana-passphrase-for-pbt-01' });
      assert.equal(blocked.ok, false, `${tag}: exportOnly refuses profile.create`);
      assert.equal(blocked.code, 'WALLET_REQUIRED', `${tag}: exportOnly returns WALLET_REQUIRED`);
      // backup.verify in exportOnly mode ALSO zeroes caller bytes before returning WALLET_REQUIRED!
      const vBuf = new Uint8Array([9, 8, 7, 6]);
      const vRes = await exportClient.request({
        type: 'backup.verify',
        profileId: randHex(rng, 32),
        bytes: vBuf,
        passphrase: 'valid-solana-passphrase-for-pbt-01',
      });
      assert.equal(vRes.code, 'WALLET_REQUIRED', `${tag}: exportOnly backup.verify -> WALLET_REQUIRED`);
      assert.equal(vBuf.every(b => b === 0), true, `${tag}: exportOnly backup.verify still zeroes input bytes`);
    } finally { exportClient.dispose(); }
    assert.equal(workers.at(-1).terminated, 1, `${tag}: exportClient dispose terminates Worker`);

    // 2. Full wallet mode: locked privacy stripping, unlock, cross-profile/unsolicited strips, manualRisk gate, isWalletRefusal,
    //    positive backup.verify + BUSY exclusivity, expired fund vs non-fund review.confirm, migration barrier, profile.lock, wallet change, cap 8, messageerror dispose
    let nextConnectRejection = null;
    const wallet = makeMockSolanaWallet(rng, {
      onConnect: (acct, w) => {
        if (nextConnectRejection) {
          const err = nextConnectRejection;
          nextConnectRejection = null;
          throw err;
        }
        return { accounts: w.accounts };
      },
    });
    const client = createSolanaRecoveryClient(cfg, wallet);
    const worker = workers.at(-1);
    const profileId = randHex(rng, 32);
    const tradeId = randHex(rng, 64);
    const proposalId = randHex(rng, 32);
    const reviewId = randHex(rng, 32);
    const migId = randHex(rng, 32);
    const binding = { chain: 'solana', networkId: 'solana-localnet', deploymentId: 'escrow-v1', tradeId };

    const readySnapshot = (extra = {}) => ({
      version: 1,
      phase: 'ready',
      profileIds: [profileId],
      profileId,
      wallet: { address: wallet.account.address, tradeId },
      trades: [{
        id: tradeId,
        manualRiskAcknowledged: false,
        canRelease: true,
        canRefund: true,
        canPayout: false,
        intents: [{ id: 'i1', canRebuild: true }],
      }],
      proposals: [{
        id: proposalId,
        manualRiskAcknowledged: false,
        walletConnected: true,
      }],
      tradeCapacity: { used: 1, limit: 8 },
      review: null,
      migrationReview: null,
      error: null,
      ...extra,
    });

    try {
      assert.equal(client.exportOnly, false, `${tag}: exportOnly=false`);
      assert.equal(worker.name, 'solana-localnet', `${tag}: worker name solana-localnet`);

      // While locked (privateBlocked=true), backup.verify returns LOCKED and still zeroes bytes; unsolicited snapshot is stripped
      const lockedBuf = new Uint8Array([3, 1, 4, 1]);
      assert.equal((await client.request({
        type: 'backup.verify', profileId, bytes: lockedBuf, passphrase: 'valid-solana-passphrase-for-pbt-01',
      })).code, 'LOCKED', `${tag}: locked backup.verify -> LOCKED`);
      assert.equal(lockedBuf.every(b => b === 0), true, `${tag}: locked backup.verify zeroes input bytes`);

      worker.emit({ kind: 'snapshot', snapshot: readySnapshot() });
      assert.equal(client.snapshot().phase, 'locked', `${tag}: locked barrier strips unsolicited ready snapshot`);
      assert.deepEqual(client.snapshot().trades, [], `${tag}: locked barrier strips trades`);
      assert.deepEqual(client.snapshot().proposals, [], `${tag}: locked barrier strips proposals`);

      // Unlock profile -> privateBlocked becomes false, walletBlocked remains true until wallet.connect
      worker.onPost = (msg, w) => {
        if (msg.kind === 'command' && msg.command.type === 'profile.unlock') {
          queueMicrotask(() => w.emit({ kind: 'result', id: msg.id, result: { ok: true, snapshot: readySnapshot() } }));
        }
      };
      const unlocked = await client.request({ type: 'profile.unlock', profileId, passphrase: 'valid-solana-passphrase-for-pbt-01' });
      assert.equal(unlocked.ok, true, `${tag}: unlock ok`);
      assert.equal(unlocked.snapshot.wallet, null, `${tag}: walletBlocked masks wallet before wallet.connect`);
      assert.equal(unlocked.snapshot.trades[0].canRelease, false, `${tag}: walletBlocked masks canRelease`);
      assert.equal(unlocked.snapshot.trades[0].intents[0].canRebuild, false, `${tag}: walletBlocked masks canRebuild`);
      assert.equal(unlocked.snapshot.proposals[0].walletConnected, false, `${tag}: walletBlocked masks proposal walletConnected`);

      // Cross-profile unsolicited snapshot is dropped without replacing active profile (client.ts:32, M3)
      worker.emit({ kind: 'snapshot', snapshot: readySnapshot({ profileId: '9'.repeat(32), trades: [] }) });
      assert.equal(client.snapshot().profileId, profileId, `${tag}: cross-profile snapshot ignored`);
      assert.equal(client.snapshot().trades.length, 1, `${tag}: cross-profile snapshot preserves active trades`);

      // Unsolicited Worker snapshot injecting review or migrationReview is stripped while blocked (client.ts:34-37, M3)
      const spoofedReview = {
        id: reviewId,
        action: 'release',
        expiresAtMs: Date.now() + 60_000,
        monotonicExpiresAtMs: performance.timeOrigin + performance.now() + 60_000,
        walletRequest: { method: 'signTransaction', account: wallet.account.address, chain: 'solana:localnet', transaction: wireBase64(randBytes(rng, 32)) },
      };
      const spoofedMig = {
        id: migId,
        expiresAtMs: Date.now() + 60_000,
        binding,
        revision: 2,
        recordCount: 1,
        fromVersion: 1,
        toVersion: 2,
        requiresUpgradedReader: true,
      };
      worker.emit({ kind: 'snapshot', snapshot: readySnapshot({ review: spoofedReview, migrationReview: spoofedMig }) });
      assert.equal(client.snapshot().review, null, `${tag}: unsolicited review stripped while reviewBlocked`);
      assert.equal(client.snapshot().migrationReview, null, `${tag}: unsolicited migrationReview stripped without validated prepare`);

      // backup.exportLocked refused UNAUTHORIZED while unlocked
      const lockedExportWhileOpen = await client.request({ type: 'backup.exportLocked', profileId, uncheckedAcknowledged: true });
      assert.equal(lockedExportWhileOpen.code, 'UNAUTHORIZED', `${tag}: backup.exportLocked refused while unlocked`);

      // manualRiskAcknowledged=false refuses wallet.connect and funding.wallet.connect with MANUAL_RISK_REQUIRED
      const wcBlocked = await client.request({ type: 'wallet.connect', tradeId });
      assert.equal(wcBlocked.code, 'MANUAL_RISK_REQUIRED', `${tag}: wallet.connect requires manualRiskAcknowledged`);
      const fcBlocked = await client.request({ type: 'funding.wallet.connect', proposalId });
      assert.equal(fcBlocked.code, 'MANUAL_RISK_REQUIRED', `${tag}: funding.wallet.connect requires manualRiskAcknowledged`);

      // isWalletRefusal: plain { code: 4001 } maps to USER_REJECTED, getter code omits code!
      const ackSnap = readySnapshot({
        trades: [{ id: tradeId, manualRiskAcknowledged: true, canRelease: true, canRefund: true, canPayout: false, intents: [] }],
      });
      worker.emit({ kind: 'snapshot', snapshot: ackSnap });
      for (const [label, errObj, expectUserRejected] of [
        ['code-4001', { code: 4001 }, true],
        ['getter-4001', Object.defineProperty({}, 'code', { enumerable: true, get: () => 4001 }), false],
      ]) {
        nextConnectRejection = errObj;
        const walletResultReady = Promise.withResolvers();
        let capturedWalletResult = null;
        worker.onPost = (msg, w) => {
          if (msg.kind === 'command' && msg.command.type === 'wallet.connect') {
            queueMicrotask(() => w.emit({ kind: 'wallet.request', id: 101, request: { method: 'connect' } }));
          } else if (msg.kind === 'wallet.result') {
            capturedWalletResult = msg;
            walletResultReady.resolve();
          }
        };
        const wcPromise = client.request({ type: 'wallet.connect', tradeId });
        await walletResultReady.promise;
        assert.equal(capturedWalletResult.ok, false, `${tag}: ${label} wallet.result ok=false`);
        assert.equal(capturedWalletResult.code, expectUserRejected ? 'USER_REJECTED' : undefined, `${tag}: ${label} USER_REJECTED mapping`);
        const wcCmd = worker.sent.findLast(m => m.kind === 'command' && m.command.type === 'wallet.connect');
        worker.emit({ kind: 'result', id: wcCmd.id, result: { ok: false, code: 'WALLET_REJECTED', snapshot: ackSnap } });
        assert.equal((await wcPromise).ok, false, `${tag}: ${label} connect settled`);
      }

      // backup.verify: wrong profileId -> UNAUTHORIZED + zeroes; in-flight BUSY exclusivity (both verify & refresh); positive receipt -> ok: true; spoofed receipt -> LOCKED (M3)
      const wrongProfBytes = new Uint8Array([11, 22, 33, 44]);
      const wrongProfRes = await client.request({
        type: 'backup.verify',
        profileId: 'f'.repeat(32),
        bytes: wrongProfBytes,
        passphrase: 'valid-solana-passphrase-for-pbt-01',
      });
      assert.equal(wrongProfRes.code, 'UNAUTHORIZED', `${tag}: backup.verify wrong profile -> UNAUTHORIZED`);
      assert.equal(wrongProfBytes.every(b => b === 0), true, `${tag}: wrong profile still zeroes input bytes`);

      // Hold valid backup.verify in-flight to test BUSY exclusivity + positive receipt path (client.ts:74-85, 122, 145-146)
      worker.onPost = () => {};
      const validVerifyBuf = new Uint8Array([21, 22, 23, 24]);
      const inFlightVerify = client.request({
        type: 'backup.verify',
        profileId,
        bytes: validVerifyBuf,
        passphrase: 'valid-solana-passphrase-for-pbt-01',
      });
      assert.equal(validVerifyBuf.every(b => b === 0), true, `${tag}: in-flight backup.verify zeroes caller buffer immediately`);
      const concurrentVerifyBuf = new Uint8Array([31, 32, 33, 34]);
      assert.equal((await client.request({
        type: 'backup.verify', profileId, bytes: concurrentVerifyBuf, passphrase: 'valid-solana-passphrase-for-pbt-01',
      })).code, 'BUSY', `${tag}: concurrent backup.verify -> BUSY`);
      assert.equal(concurrentVerifyBuf.every(b => b === 0), true, `${tag}: BUSY backup.verify still zeroes caller bytes`);
      assert.equal((await client.request({ type: 'refresh' })).code, 'BUSY', `${tag}: refresh blocked with BUSY during backup.verify`);

      const verifyCmd = worker.sent.findLast(m => m.kind === 'command' && m.command.type === 'backup.verify');
      const expectedReceipt = {
        profileId,
        revision: 3,
        scope: 'complete-profile-v1',
        envelopeSha256: 'a'.repeat(64),
        backupSha256: 'b'.repeat(64),
      };
      worker.emit({
        kind: 'result',
        id: verifyCmd.id,
        result: { ok: true, backupVerification: expectedReceipt, snapshot: readySnapshot() },
      });
      const verifiedOk = await inFlightVerify;
      assert.equal(verifiedOk.ok, true, `${tag}: matching backup.verify receipt returns ok=true`);
      assert.deepEqual(verifiedOk.backupVerification, expectedReceipt, `${tag}: exact backupVerification receipt preserved`);

      // backup.verify with spoofed receipt profileId fails closed with LOCKED
      worker.onPost = (msg, w) => {
        if (msg.kind === 'command' && msg.command.type === 'backup.verify') {
          queueMicrotask(() => w.emit({
            kind: 'result',
            id: msg.id,
            result: {
              ok: true,
              backupVerification: {
                profileId: 'e'.repeat(32),
                revision: 0,
                scope: 'complete-profile-v1',
                envelopeSha256: '1'.repeat(64),
                backupSha256: '2'.repeat(64),
              },
              snapshot: readySnapshot(),
            },
          }));
        }
      };
      const goodBuf = new Uint8Array([55, 66, 77, 88]);
      const spoofedVerify = await client.request({
        type: 'backup.verify',
        profileId,
        bytes: goodBuf,
        passphrase: 'valid-solana-passphrase-for-pbt-01',
      });
      assert.equal(spoofedVerify.code, 'LOCKED', `${tag}: mismatched receipt profileId rejected fail-closed as LOCKED`);
      assert.equal(goodBuf.every(b => b === 0), true, `${tag}: backup.verify zeroes input buffer on dispatch`);

      // review.confirm manualRiskAcknowledged=false -> MANUAL_RISK_REQUIRED; expired non-fund ('release') -> UNAUTHORIZED (client.ts:177-182, M3)
      const txWire = wireBase64(randBytes(rng, 32));
      const releaseReviewId = randHex(rng, 32);
      const unackReleaseSnap = readySnapshot({
        trades: [{ id: tradeId, manualRiskAcknowledged: false, canRelease: true, canRefund: true, canPayout: false, intents: [] }],
        review: {
          id: releaseReviewId,
          action: 'release',
          expiresAtMs: Date.now() + 60_000,
          monotonicExpiresAtMs: performance.timeOrigin + performance.now() + 60_000,
          walletRequest: { method: 'signTransaction', account: wallet.account.address, chain: 'solana:localnet', transaction: txWire },
        },
      });
      // First connect wallet so snapshot.wallet is unmasked for review.confirm tradeId lookup
      worker.onPost = (msg, w) => {
        if (msg.kind === 'command' && msg.command.type === 'wallet.connect') {
          queueMicrotask(() => w.emit({ kind: 'result', id: msg.id, result: { ok: true, snapshot: ackSnap } }));
        } else if (msg.kind === 'command' && msg.command.type === 'review.prepare') {
          queueMicrotask(() => w.emit({ kind: 'result', id: msg.id, result: { ok: true, snapshot: unackReleaseSnap } }));
        }
      };
      worker.emit({ kind: 'snapshot', snapshot: ackSnap });
      assert.equal((await client.request({ type: 'wallet.connect', tradeId })).ok, true, `${tag}: wallet.connect unblocks wallet`);
      assert.equal((await client.request({ type: 'review.prepare', tradeId, action: 'release', fiatReceiptConfirmed: true })).ok, true, `${tag}: review.prepare unblocks review`);
      assert.equal((await client.request({ type: 'review.confirm', reviewId: releaseReviewId })).code, 'MANUAL_RISK_REQUIRED', `${tag}: review.confirm without manualRisk -> MANUAL_RISK_REQUIRED`);

      // Expired non-fund ('release') review.confirm MUST NOT rewrite to funding.review.expire; returns UNAUTHORIZED!
      const expiredReleaseSnap = readySnapshot({
        trades: [{ id: tradeId, manualRiskAcknowledged: true, canRelease: true, canRefund: true, canPayout: false, intents: [] }],
        review: {
          id: releaseReviewId,
          action: 'release',
          expiresAtMs: Date.now() - 1000,
          monotonicExpiresAtMs: performance.timeOrigin + performance.now() - 1000,
          walletRequest: { method: 'signTransaction', account: wallet.account.address, chain: 'solana:localnet', transaction: txWire },
        },
      });
      worker.onPost = (msg, w) => {
        if (msg.kind === 'command' && msg.command.type === 'review.prepare') {
          queueMicrotask(() => w.emit({ kind: 'result', id: msg.id, result: { ok: true, snapshot: expiredReleaseSnap } }));
        }
      };
      assert.equal((await client.request({ type: 'review.prepare', tradeId, action: 'release', fiatReceiptConfirmed: true })).ok, true, `${tag}: expired release prepare ok`);
      const sentBeforeExpiredRelease = worker.sent.length;
      assert.equal((await client.request({ type: 'review.confirm', reviewId: releaseReviewId })).code, 'UNAUTHORIZED', `${tag}: expired non-fund review.confirm -> UNAUTHORIZED`);
      assert.equal(worker.sent.length, sentBeforeExpiredRelease, `${tag}: expired non-fund review.confirm never posts funding.review.expire`);

      // Expired fund review in review.confirm rewrites command to funding.review.expire!
      const expiredFundSnap = readySnapshot({
        proposals: [{ id: proposalId, manualRiskAcknowledged: true, walletConnected: true }],
        review: {
          id: reviewId,
          action: 'fund',
          proposalId,
          expiresAtMs: Date.now() - 1000,
          monotonicExpiresAtMs: performance.timeOrigin + performance.now() - 1000,
          walletRequest: { method: 'signTransaction', account: wallet.account.address, chain: 'solana:localnet', transaction: txWire },
        },
      });
      worker.onPost = (msg, w) => {
        if (msg.kind === 'command' && msg.command.type === 'funding.prepare') {
          queueMicrotask(() => w.emit({ kind: 'result', id: msg.id, result: { ok: true, snapshot: expiredFundSnap } }));
        } else if (msg.kind === 'command' && msg.command.type === 'funding.review.expire') {
          queueMicrotask(() => w.emit({ kind: 'result', id: msg.id, result: { ok: true, snapshot: readySnapshot() } }));
        }
      };
      assert.equal((await client.request({ type: 'funding.prepare', proposalId })).ok, true, `${tag}: funding.prepare ok`);
      // Active review blocks backup.verify with REVIEW_PENDING and still zeroes bytes
      const revPendingBuf = new Uint8Array([7, 7, 7, 7]);
      assert.equal((await client.request({
        type: 'backup.verify', profileId, bytes: revPendingBuf, passphrase: 'valid-solana-passphrase-for-pbt-01',
      })).code, 'REVIEW_PENDING', `${tag}: active review blocks backup.verify`);
      assert.equal(revPendingBuf.every(b => b === 0), true, `${tag}: REVIEW_PENDING still zeroes backup.verify bytes`);

      const confirmExpired = await client.request({ type: 'review.confirm', reviewId });
      assert.equal(confirmExpired.ok, true, `${tag}: expired fund review rewritten cleanly`);
      assert.equal(worker.sent.at(-1).command.type, 'funding.review.expire', `${tag}: expired fund confirm sent funding.review.expire`);

      // Migration review barrier: wrong tradeId -> REVIEW_EXPIRED; valid -> blocks refresh with REVIEW_ACTIVE; wallet.emitChange cancels pending jobs & posts wallet.changed
      const validMigSnap = readySnapshot({
        migrationReview: {
          id: migId,
          expiresAtMs: Date.now() + 60_000,
          binding,
          revision: 2,
          recordCount: 1,
          fromVersion: 1,
          toVersion: 2,
          requiresUpgradedReader: true,
        },
      });
      worker.onPost = (msg, w) => {
        if (msg.kind === 'command' && msg.command.type === 'journal.migration.prepare') {
          queueMicrotask(() => w.emit({ kind: 'result', id: msg.id, result: { ok: true, snapshot: validMigSnap } }));
        }
      };
      assert.equal((await client.request({ type: 'journal.migration.prepare', tradeId: randHex(rng, 64) })).code, 'REVIEW_EXPIRED', `${tag}: wrong migration tradeId -> REVIEW_EXPIRED`);
      assert.equal((await client.request({ type: 'journal.migration.prepare', tradeId })).ok, true, `${tag}: migration prepare ok`);
      assert.equal((await client.request({ type: 'refresh' })).code, 'REVIEW_ACTIVE', `${tag}: migration review blocks refresh with REVIEW_ACTIVE`);

      // Hold journal.migration.cancel in-flight and emit wallet change -> job cancelled + wallet.changed posted!
      worker.onPost = () => {};
      const pendingCancel = client.request({ type: 'journal.migration.cancel', reviewId: migId });
      wallet.emitChange();
      const cancelRes = await pendingCancel;
      assert.equal(cancelRes.code, 'CANCELLED', `${tag}: wallet change cancels in-flight job`);
      assert.equal(worker.sent.at(-1).kind, 'wallet.changed', `${tag}: wallet change notifies Worker`);

      // Jobs cap of 8: 9th returns BUSY, review.cancel cancels all 8 with CANCELLED
      const eight = [];
      for (let i = 0; i < 8; i++) eight.push(client.request({ type: 'status' }));
      assert.equal((await client.request({ type: 'status' })).code, 'BUSY', `${tag}: 9th concurrent job -> BUSY`);
      const cancelAllP = client.request({ type: 'review.cancel' });
      for (const p of eight) assert.equal((await p).code, 'CANCELLED', `${tag}: review.cancel cancelled pending job`);
      const rcCmd = worker.sent.at(-1);
      worker.emit({ kind: 'result', id: rcCmd.id, result: { ok: true, snapshot: readySnapshot() } });
      assert.equal((await cancelAllP).ok, true, `${tag}: review.cancel completed`);

      // profile.lock while unlocked cancels pending jobs with CANCELLED and synchronously masks snapshot to locked (client.ts:147, M3)
      const pendingBeforeLock = client.request({ type: 'refresh' });
      const lockP = client.request({ type: 'profile.lock' });
      assert.equal((await pendingBeforeLock).code, 'CANCELLED', `${tag}: profile.lock cancels in-flight refresh`);
      assert.equal(client.snapshot().phase, 'locked', `${tag}: profile.lock masks snapshot to locked synchronously`);
      const lockCmd = worker.sent.at(-1);
      worker.emit({ kind: 'result', id: lockCmd.id, result: { ok: true, snapshot: { ...readySnapshot(), phase: 'locked', profileId: null, trades: [], proposals: [] } } });
      assert.equal((await lockP).ok, true, `${tag}: profile.lock settled ok`);

      // messageerror disposes client and terminates Worker
      worker.dispatchEvent(new Event('messageerror'));
      assert.equal(worker.terminated, 1, `${tag}: messageerror terminated Worker`);
    } finally {
      client.dispose();
    }
    assert.equal(activeGlobalListeners.has('pagehide'), false, `${tag}: dispose removed pagehide listener`);
    const afterDispose = await client.request({ type: 'status' });
    assert.equal(afterDispose.code, 'LOCKED', `${tag}: post-dispose request returns LOCKED`);

    // 3. pagehide event disposes client, terminates Worker, and removes its pagehide listener
    const pagehideClient = createSolanaRecoveryClient(cfg, null);
    const pagehideWorker = workers.at(-1);
    try {
      assert.equal(activeGlobalListeners.get('pagehide')?.size, 1, `${tag}: pagehide client registered listener`);
      globalTarget.dispatchEvent(new Event('pagehide'));
      assert.equal(pagehideWorker.terminated, 1, `${tag}: pagehide terminated Worker`);
      assert.equal(activeGlobalListeners.has('pagehide'), false, `${tag}: pagehide removed its own listener`);
    } finally {
      pagehideClient.dispose();
    }
  } finally {
    if (origWorker === undefined) delete globalThis.Worker; else globalThis.Worker = origWorker;
    if (origAddListener === undefined) delete globalThis.addEventListener; else globalThis.addEventListener = origAddListener;
    if (origRemoveListener === undefined) delete globalThis.removeEventListener; else globalThis.removeEventListener = origRemoveListener;
  }
});

test('PBT: discoverSolanaWallets enforces 16-wallet cap, slice(0,16) input bound, unregister scoping, monotonic IDs, and listener removal', () => {
  const SEED = 0x95060001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=solana-discovery`;
  const origWindow = globalThis.window;

  const mockWindow = new EventTarget();
  const activeListeners = new Map();
  const origAdd = mockWindow.addEventListener.bind(mockWindow);
  const origRemove = mockWindow.removeEventListener.bind(mockWindow);
  mockWindow.addEventListener = (type, fn, opts) => {
    if (!activeListeners.has(type)) activeListeners.set(type, new Set());
    activeListeners.get(type).add(fn);
    return origAdd(type, fn, opts);
  };
  mockWindow.removeEventListener = (type, fn, opts) => {
    activeListeners.get(type)?.delete(fn);
    if (activeListeners.get(type)?.size === 0) activeListeners.delete(type);
    return origRemove(type, fn, opts);
  };

  let appReadyApi = null;
  mockWindow.addEventListener('wallet-standard:app-ready', ev => { appReadyApi = ev.detail; });

  const emissions = [];
  let stop = null;
  try {
    globalThis.window = mockWindow;
    stop = discoverSolanaWallets(list => emissions.push(list.map(w => ({ id: w.id, name: w.name }))));

    assert.ok(appReadyApi && typeof appReadyApi.register === 'function', `${tag}: app-ready dispatched frozen register api`);
    assert.equal(Object.isFrozen(appReadyApi), true, `${tag}: register api frozen`);
    assert.equal(activeListeners.get('wallet-standard:register-wallet')?.size, 1, `${tag}: register-wallet listener attached`);
    assert.deepEqual(emissions.at(-1), [], `${tag}: initial emission empty`);

    // Hostile CustomEvent detail & throwing callback contained safely
    mockWindow.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', { detail: 'not-a-fn' }));
    mockWindow.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', { detail: () => { throw new Error('rogue'); } }));

    // Keep an independently registered wallet active to prove unregister scoping & non-hijack (L1)
    const wKeep = { name: `Keep-${randHex(rng, 8)}`, features: {}, accounts: [] };
    const unregKeep = appReadyApi.register(wKeep);
    const keepId = emissions.at(-1)[0].id;
    assert.equal(keepId, 1, `${tag}: first wallet receives id=1`);

    // Duplicate registration of wKeep returns a no-op unregister that CANNOT hijack/remove wKeep (discovery.ts:17, L1)
    const dupUnreg = appReadyApi.register(wKeep);
    dupUnreg();
    assert.deepEqual(emissions.at(-1), [{ id: keepId, name: wKeep.name }], `${tag}: duplicate register cannot hijack existing wallet`);

    // Hostile wallet entries (null, empty name, >80 chars, throwing getter) ignored while valid wallets register with monotonic IDs
    const throwingWallet = {};
    Object.defineProperty(throwingWallet, 'name', { get() { throw new Error('name-boom'); } });
    const w1 = { name: `Wallet-${randHex(rng, 8)}`, features: {}, accounts: [] };
    const wMax = { name: 'A'.repeat(80), features: {}, accounts: [] };
    const wOver = { name: 'B'.repeat(81), features: {}, accounts: [] };
    let unreg = null;
    mockWindow.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', {
      detail: api => {
        unreg = api.register(null, { name: '' }, wOver, throwingWallet, w1, w1, wMax);
      },
    }));
    const afterAdd = emissions.at(-1);
    assert.deepEqual(
      afterAdd.map(w => w.name),
      [wKeep.name, w1.name, wMax.name],
      `${tag}: valid wallets registered without duplicates or invalid entries`,
    );
    assert.deepEqual(afterAdd.map(w => w.id), [1, 2, 3], `${tag}: strictly monotonic IDs assigned`);

    // Unregister removes ONLY its own added wallets (w1 & wMax), leaving wKeep intact (L1)
    unreg();
    assert.deepEqual(emissions.at(-1), [{ id: keepId, name: wKeep.name }], `${tag}: unregister preserves unrelated wallets`);
    unregKeep();
    assert.deepEqual(emissions.at(-1), [], `${tag}: unregistering wKeep leaves list empty`);

    // Isolate inputs.slice(0, 16) (discovery.ts:9) from wallets.size >= 16 (discovery.ts:10): 4 nulls + 16 valid -> only 12 admitted! (L1)
    const sliceBatch = [
      null, null, null, null,
      ...Array.from({ length: 16 }, (_, i) => ({ name: `S-${i}`, features: {}, accounts: [] })),
    ];
    appReadyApi.register(...sliceBatch);
    const afterSlice = emissions.at(-1);
    assert.equal(afterSlice.length, 12, `${tag}: inputs.slice(0, 16) drops args beyond index 15 even when wallets.size < 16`);
    // IDs never reuse removed IDs (1..3) -> must start at 4 and strictly increase to 15!
    assert.deepEqual(
      afterSlice.map(w => w.id),
      Array.from({ length: 12 }, (_, i) => i + 4),
      `${tag}: monotonic IDs never reused after unregister`,
    );

    // Cumulative cap of 16 enforced across subsequent calls (4 more admitted -> total 16, 17th refused)
    const fillBatch = Array.from({ length: 6 }, (_, i) => ({ name: `F-${i}`, features: {}, accounts: [] }));
    appReadyApi.register(...fillBatch);
    assert.equal(emissions.at(-1).length, 16, `${tag}: cumulative wallet set capped at 16`);
    assert.equal(emissions.at(-1).at(-1).id, 19, `${tag}: 16th cumulative wallet receives monotonic id=19`);

    // stop() removes register-wallet listener and suppresses further emissions
    const emissionsBeforeStop = emissions.length;
    stop();
    stop = null;
    assert.equal(activeListeners.has('wallet-standard:register-wallet'), false, `${tag}: stop removed register-wallet listener`);
    appReadyApi.register({ name: 'PostStop', features: {}, accounts: [] });
    assert.equal(emissions.length, emissionsBeforeStop, `${tag}: post-stop register emits nothing`);
  } finally {
    stop?.();
    if (origWindow === undefined) delete globalThis.window; else globalThis.window = origWindow;
  }
});


