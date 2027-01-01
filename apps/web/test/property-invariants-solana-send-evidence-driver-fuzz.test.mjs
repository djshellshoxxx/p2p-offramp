/**
 * Deterministic seeded property-based invariant suite for Solana Send-Evidence Oracles,
 * Solana Localnet Driver, EVM Agreement Input Fuzzer, Testnet/QR/Nostr Fixtures,
 * Chromium Path, isMain Entry Guard, and Local Backup Browser Verification.
 *
 * Production & harness targets covered (9 modules, zero production edits, zero external network):
 *   1. scripts/lib/solana-localnet-send-evidence.mjs
 *   2. contracts/solana/localnet/driver.mjs
 *   3. scripts/fuzz-evm-agreement-input.mjs
 *   4. scripts/lib/testnet-fixture.mjs
 *   5. scripts/lib/qr-browser-fixture.mjs (sha256, upload, readPublicEnvelope, noQrAuthority)
 *   6. scripts/lib/nostr-relay-fixture.mjs (NAK_PIN, verifyNak)
 *   7. scripts/lib/chromium-path.mjs
 *   8. scripts/lib/is-main.mjs
 *   9. scripts/lib/verify-local-backup-browser.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, createHash, createPrivateKey, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ed25519 } from '@noble/curves/ed25519.js';

import {
  assertSolanaFundingSendMarked,
  assertSolanaSendMarked,
  readSolanaBrowserVaultRecords,
  readSolanaVaultRecords,
} from '../../../scripts/lib/solana-localnet-send-evidence.mjs';
import {
  ACCOUNT_ORDER,
  ATA_PROGRAM_ID,
  ESCROW_ACCOUNT_LEN,
  FREEZABLE_MINT,
  GENESIS_HASH_ASCII,
  LOADER_V3_ID,
  MAX_TX_BYTES,
  OPEN_MINT,
  PROGRAMDATA_HEADER_LEN,
  PROGRAM_ID,
  Rpc,
  RpcError,
  SPL_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  SYSVAR_CLOCK_ID,
  SYSVAR_RENT_ID,
  ataAddress,
  base58Encode,
  compileLegacyMessage,
  concat,
  createAtaIdempotentIx,
  decodeEscrow,
  decodeKey,
  decodeProgramAccount,
  decodeProgramDataHeader,
  decodeTokenAccount,
  encodeFundArgs,
  equalBytes,
  escrowAddress,
  freezeAccountIx,
  fundNativeIx,
  fundSplIx,
  getAccount,
  getBalance,
  getTransactionLogs,
  ixDiscriminator,
  keypairFromSeed,
  loadKeypairFile,
  loaderUpgradeIx,
  meta,
  mintAccountFile,
  mintToIx,
  payoutNativeIx,
  payoutSplIx,
  programDataAddress,
  readClock,
  refundIx,
  releaseIx,
  sendTx,
  sha256 as driverSha256,
  signTransaction,
  termsHash as driverTermsHash,
  thawAccountIx,
  toHex,
  transferIx,
  u64le,
  utf8,
  vaultAddress,
  waitForSignature,
  writeKeypairFile,
  compactU16,
} from '../../../contracts/solana/localnet/driver.mjs';
import {
  FAMILIES,
  MAPPING_VERSION,
  evaluateCase,
  generateCase,
  main as fuzzMain,
  realParser,
  runCampaign,
  validateParams,
} from '../../../scripts/fuzz-evm-agreement-input.mjs';
import { CoreSchemaError } from '../../../packages/schemas/src/core.ts';
import {
  FIXTURE_BUYER,
  FIXTURE_ESCROW,
  FIXTURE_SELLER,
  SIGNING_INPUTS,
  copySigningInputs,
  fixtureRegistry,
  fixtureTermsDocument,
  writeTestnetTrust,
} from '../../../scripts/lib/testnet-fixture.mjs';
import { verifyRelease } from '../../../packages/security/src/release-manifest.ts';
import { keyIdOf, publicJwk } from '../../../scripts/sepolia/owner-release.mjs';
import { TRUSTED_KEY_PATH } from '../../../scripts/sepolia/verify-release.mjs';
import {
  noQrAuthority,
  readPublicEnvelope,
  sha256 as qrSha256,
  upload as qrUpload,
} from '../../../scripts/lib/qr-browser-fixture.mjs';
import { NAK_PIN, verifyNak } from '../../../scripts/lib/nostr-relay-fixture.mjs';
import { resolveChromiumPath } from '../../../scripts/lib/chromium-path.mjs';
import { isMain } from '../../../scripts/lib/is-main.mjs';
import { verifyLocalBackup } from '../../../scripts/lib/verify-local-backup-browser.mjs';

import {
  encodeCapabilities,
  encodePrivateAgreement,
  encodeSolanaTerms,
  sha256Hex as domainSha256Hex,
  TERMS_REVIEW_FORMAT,
} from '../../../packages/domain/index.ts';
import { createSolanaEscrowClient } from '../../../packages/chain-solana/src/compose.ts';
import { bindTrade } from '../../../packages/chain-solana/src/bind.ts';
import { createRecoveryDocument } from '../../../packages/chain-solana/src/recovery.ts';
import { SOLANA_VAULT_JOURNAL_FORMAT_V2 } from '../../../packages/chain-solana/src/vaultjournal.ts';
import {
  COMPILED_GENESIS,
  PIN as SUPPORT_PIN,
  PROGRAM as SUPPORT_PROGRAM,
  bindingOf,
  makeRegistry,
  makeTerms,
} from '../../../packages/chain-solana/test/support.mjs';
import {
  BUYER as SOL_BUYER,
  CHAIN as SOL_CHAIN,
  MARGINS as SOL_MARGINS,
  SELLER as SOL_SELLER,
  makeCluster,
  makeJournal,
  makeWallet,
} from '../../../packages/chain-solana/test/lifecycle-support.mjs';
import {
  parseSolanaLocalnetConfig,
  solanaLocalnetConfigDocument,
} from '../../../apps/web/src/solana-localnet/config.ts';
import {
  SOLANA_FUNDING_PROPOSAL_FORMAT,
  createSolanaFundingProposalRecord,
} from '../../../apps/web/src/solana-localnet/funding-proposal.ts';

const ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const TSX_IMPORT = resolve(ROOT, 'scripts/test-support/register-tsx.mjs');
const ENC = new TextEncoder();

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

function b64urlJson(value) {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

async function withTempDir(prefix, fn) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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

function deterministicP256Owner(seed32) {
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(Buffer.from(seed32));
  const uncompressed = ecdh.getPublicKey();
  const x = uncompressed.subarray(1, 33).toString('base64url');
  const y = uncompressed.subarray(33, 65).toString('base64url');
  const d = Buffer.from(seed32).toString('base64url');
  const privateJwk = { kty: 'EC', crv: 'P-256', x, y, d, key_ops: ['sign'], ext: true };
  const pub = publicJwk(privateJwk);
  return { privateJwk, publicKey: pub, keyId: keyIdOf(pub) };
}

function encodeBase45(bytes) {
  const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';
  let out = '';
  for (let i = 0; i < bytes.length; i += 2) {
    if (i + 1 < bytes.length) {
      const x = (bytes[i] << 8) | bytes[i + 1];
      const c = Math.floor(x / 2025);
      const rem = x % 2025;
      const b = Math.floor(rem / 45);
      const a = rem % 45;
      out += alphabet[a] + alphabet[b] + alphabet[c];
    } else {
      const x = bytes[i];
      out += alphabet[x % 45] + alphabet[Math.floor(x / 45)];
    }
  }
  return out;
}

function canonicalJson(value) {
  if (value && typeof value === 'object') {
    if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
    return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}

// ============================================================================
// TEST 1: scripts/lib/solana-localnet-send-evidence.mjs
// ============================================================================
test('PBT: solana-localnet-send-evidence vault v1/v2 records, funding proposals & OpenSSL Ed25519 wire oracles', async () => {
  const seed = 0x11010001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=solana-send-evidence`;

  const profileId = randHex(rng, 16);
  const otherProfileId = randHex(rng, 16);
  const terms = makeTerms('native', { seller: SOL_SELLER.address, buyer: SOL_BUYER.address });
  const binding = bindingOf(terms);
  const registry = makeRegistry();
  const boundTrade = bindTrade(registry, binding, terms);
  const recoveryDocRes = createRecoveryDocument(boundTrade);
  assert.equal(recoveryDocRes.ok, true, `${tag}: createRecoveryDocument succeeds`);
  const recoveryDoc = recoveryDocRes.value;

  const pins = {
    genesisHash: COMPILED_GENESIS,
    programId: SUPPORT_PROGRAM,
    programDataSha256: SUPPORT_PIN,
  };

  // Capture REAL cryptographically signed sendMarked fund & release intents + wireBase64 from SolanaEscrowClient!
  async function captureRealSend(kind) {
    const cluster = makeCluster(terms, { absent: kind === 'fund' });
    const journalFake = makeJournal({ profileId });
    const walletFake = makeWallet([SOL_SELLER, SOL_BUYER]);
    let seq = kind === 'fund' ? 10 : 50;
    let now = 2_000;
    let capturedWire = null;
    let capturedRecords = null;
    const sendRpc = {
      async sendTransaction(wireBase64) {
        capturedWire = wireBase64;
        capturedRecords = journalFake.records(binding);
        return cluster.sendRpc.sendTransaction(wireBase64, { encoding: 'base64', skipPreflight: false, maxRetries: 0 });
      },
    };
    const client = createSolanaEscrowClient({
      rpc: cluster.rpc,
      sendRpc,
      wallet: walletFake.wallet,
      journal: journalFake.journal,
      registry,
      clock: { now: () => now++ },
      margins: SOL_MARGINS,
      walletChain: SOL_CHAIN,
      random: len => {
        const out = new Uint8Array(len);
        const n = seq++;
        out[0] = (n >>> 24) & 0xff;
        out[1] = (n >>> 16) & 0xff;
        out[2] = (n >>> 8) & 0xff;
        out[3] = n & 0xff;
        return out;
      },
      timeoutMs: 2_000,
    });
    try {
      const bound = client.bind(binding, terms);
      assert.equal(bound.ok, true, `${tag} cap=${kind}: client.bind succeeds`);
      const sess = await client.connect(bound.value, 'seller');
      assert.equal(sess.ok, true, `${tag} cap=${kind}: seller connects`);
      const submitted = kind === 'fund'
        ? await client.fund(bound.value, sess.value)
        : await client.release(bound.value, sess.value);
      assert.equal(submitted.ok, true, `${tag} cap=${kind}: real client.${kind} succeeds`);
      return { wireBase64: capturedWire, marker: capturedRecords[0] };
    } finally {
      client.dispose();
    }
  }

  const fundCap = await captureRealSend('fund');
  const releaseCap = await captureRealSend('release');

  // Build installed SolanaLocalnetConfig matching `registry` pins so createSolanaFundingProposalRecord works end-to-end!
  const rpcUrl = 'http://127.0.0.1:8899/';
  const localRegObj = {
    version: 1,
    releaseId: 'solana-send-evidence-pbt',
    networks: [
      {
        id: binding.networkId,
        chain: 'solana',
        chainIdentity: COMPILED_GENESIS,
        genesisHash: COMPILED_GENESIS,
        endpoints: [{ id: 'local', url: rpcUrl }],
        finality: { kind: 'solana-commitment', commitment: 'finalized' },
        assets: [{ id: 'sol', kind: 'native', address: null, decimals: 9, transferPolicy: 'exact-transfer' }],
        deployments: [
          {
            id: binding.deploymentId,
            address: SUPPORT_PROGRAM,
            protocolVersion: 1,
            artifactSha256: boundTrade.deployment.artifactSha256,
            runtime: { kind: 'solana-program', programDataSha256: SUPPORT_PIN, upgradeAuthority: null },
            supportedAssetIds: ['sol'],
          },
        ],
        environment: 'local',
      },
    ],
  };
  const localRegJson = JSON.stringify(localRegObj);
  const localConfigDoc = solanaLocalnetConfigDocument({
    registryJson: localRegJson,
    registrySha256: sha256Hex(localRegJson),
    rpcUrl,
    margins: SOL_MARGINS,
  });
  const installedConfig = await parseSolanaLocalnetConfig(localConfigDoc);
  const proposalBytes = ENC.encode(JSON.stringify({ format: SOLANA_FUNDING_PROPOSAL_FORMAT, terms }));
  const proposalCreated = await createSolanaFundingProposalRecord(proposalBytes, installedConfig, profileId);

  // 1. readSolanaVaultRecords: v1 journal, v2 journal, recovery trade doc, ignoring unrelated record kinds!
  const locator = 'p2p-offramp/solana/vault-journal/v1';
  const expectedJournalId = sha256Hex(JSON.stringify([locator, binding.chain, binding.networkId, binding.deploymentId, binding.tradeId])).slice(0, 32);
  const expectedDocId = sha256Hex(`p2p-offramp/solana-local-recovery/v1\0${recoveryDoc.termsHash}`).slice(0, 32);

  const v1JournalRec = {
    kind: 'journal',
    schemaVersion: 1,
    id: expectedJournalId,
    payload: b64urlJson({ format: locator, binding, revision: 1, records: [releaseCap.marker] }),
  };
  const v2JournalRec = {
    kind: 'journal',
    schemaVersion: 2,
    id: expectedJournalId,
    payload: b64urlJson({
      format: SOLANA_VAULT_JOURNAL_FORMAT_V2,
      binding,
      revision: 2,
      entries: [
        {
          generation: 2,
          intent: releaseCap.marker,
          replaces: null,
        },
      ],
    }),
  };
  const docRec = {
    kind: 'trade',
    schemaVersion: 1,
    id: expectedDocId,
    payload: b64urlJson({
      format: 'p2p-offramp/solana-local-recovery/v1',
      document: recoveryDoc,
      originProfileId: profileId,
      role: 'seller',
    }),
  };
  const ignoredPrefRec = { kind: 'preference', schemaVersion: 1, id: '1'.repeat(32), payload: 'not-even-read' };

  const parsedV1 = readSolanaVaultRecords({ records: [ignoredPrefRec, v1JournalRec, docRec] });
  assert.equal(parsedV1.intents.length, 1, `${tag}: v1 vault snapshot parses 1 intent`);
  assert.equal(parsedV1.intents[0].intentId, releaseCap.marker.intentId, `${tag}: v1 intentId preserved`);
  assert.equal(parsedV1.documents.length, 1, `${tag}: v1 vault snapshot parses 1 recovery document`);
  assert.equal(parsedV1.documents[0].role, 'seller', `${tag}: recovery document role preserved`);
  assert.equal(parsedV1.documents[0].originProfileId, profileId, `${tag}: recovery document originProfileId preserved`);

  const parsedV2 = readSolanaVaultRecords({ records: [v2JournalRec, docRec] });
  assert.equal(parsedV2.intents.length, 1, `${tag}: v2 vault snapshot parses 1 reservation intent`);
  assert.equal(parsedV2.intents[0].intentId, releaseCap.marker.intentId, `${tag}: v2 intentId preserved`);

  // readSolanaBrowserVaultRecords separates funding proposals from journal & recovery trade records!
  const browserParsed = await readSolanaBrowserVaultRecords({
    records: [ignoredPrefRec, v2JournalRec, docRec, proposalCreated.record],
  });
  assert.equal(browserParsed.intents.length, 1, `${tag}: browser snapshot retains journal intent`);
  assert.equal(browserParsed.documents.length, 1, `${tag}: browser snapshot retains recovery document`);
  assert.equal(browserParsed.proposals.length, 1, `${tag}: browser snapshot separates funding proposal record`);
  assert.equal(browserParsed.proposals[0].record.id, proposalCreated.record.id, `${tag}: separated proposal keeps exact record id`);
  assert.equal(Object.isFrozen(browserParsed.proposals[0].record), true, `${tag}: retained proposal record is frozen`);

  // readSolanaVaultRecords refusal matrix!
  const secondIntentHigher = {
    ...releaseCap.marker,
    intentId: 'z' + releaseCap.marker.intentId.slice(1),
  };
  const secondIntentLower = {
    ...releaseCap.marker,
    intentId: '0' + releaseCap.marker.intentId.slice(1),
  };
  const badBinding = { ...binding, tradeId: randHex(rng, 32) };
  const expectedBadBindingId = sha256Hex(JSON.stringify([locator, badBinding.chain, badBinding.networkId, badBinding.deploymentId, badBinding.tradeId])).slice(0, 32);

  for (const [label, recs] of [
    ['bad-schemaVersion-3', [{ ...v1JournalRec, schemaVersion: 3 }]],
    ['extra-journal-key', [{ ...v1JournalRec, extra: 1 }]],
    ['wrong-v1-format', [{ ...v1JournalRec, payload: b64urlJson({ format: SOLANA_VAULT_JOURNAL_FORMAT_V2, binding, revision: 1, records: [releaseCap.marker] }) }]],
    ['wrong-v2-format', [{ ...v2JournalRec, payload: b64urlJson({ format: locator, binding, revision: 2, entries: [] }) }]],
    ['wrong-journal-id', [{ ...v1JournalRec, id: 'f'.repeat(32) }]],
    ['empty-v1-records', [{ ...v1JournalRec, payload: b64urlJson({ format: locator, binding, revision: 1, records: [] }) }]],
    ['revision-below-len', [{ ...v1JournalRec, payload: b64urlJson({ format: locator, binding, revision: 0, records: [releaseCap.marker] }) }]],
    ['unsorted-v1-intentIds', [{ ...v1JournalRec, payload: b64urlJson({ format: locator, binding, revision: 2, records: [secondIntentHigher, secondIntentLower] }) }]],
    ['two-open-v1-intents', [{ ...v1JournalRec, payload: b64urlJson({ format: locator, binding, revision: 2, records: [secondIntentLower, secondIntentHigher] }) }]],
    ['mismatched-intent-binding', [{ kind: 'journal', schemaVersion: 1, id: expectedBadBindingId, payload: b64urlJson({ format: locator, binding: badBinding, revision: 1, records: [releaseCap.marker] }) }]],
    ['duplicate-intentId-across-rows', [v1JournalRec, v2JournalRec]],
    ['doc-bad-schemaVersion', [{ ...docRec, schemaVersion: 2 }]],
    ['doc-bad-format', [{ ...docRec, payload: b64urlJson({ format: 'wrong', document: recoveryDoc, originProfileId: profileId, role: 'seller' }) }]],
    ['doc-wrong-id', [{ ...docRec, id: 'e'.repeat(32) }]],
    ['doc-bad-profileId', [{ ...docRec, payload: b64urlJson({ format: 'p2p-offramp/solana-local-recovery/v1', document: recoveryDoc, originProfileId: 'NOT_HEX', role: 'seller' }) }]],
    ['doc-bad-role', [{ ...docRec, payload: b64urlJson({ format: 'p2p-offramp/solana-local-recovery/v1', document: recoveryDoc, originProfileId: profileId, role: 'arbiter' }) }]],
  ]) {
    assert.throws(() => readSolanaVaultRecords({ records: recs }), `${tag} vaultBad=${label}: throws on invalid vault snapshot`);
  }

  // 2. assertSolanaSendMarked: real OpenSSL Ed25519 physical wire proof, replay protection & refusal matrix!
  const seenExits = new Set();
  const exitProof = assertSolanaSendMarked([releaseCap.marker], releaseCap.wireBase64, profileId, pins, seenExits);
  assert.equal(exitProof.intentId, releaseCap.marker.intentId, `${tag}: exit proof returns exact intentId`);
  assert.equal(exitProof.tradeId, binding.tradeId, `${tag}: exit proof returns exact tradeId`);
  assert.equal(exitProof.action, 'release', `${tag}: exit proof returns action=release`);
  assert.equal(exitProof.profileId, profileId, `${tag}: exit proof binds profileId`);
  assert.equal(exitProof.durableState, 'sendMarked', `${tag}: exit proof binds durableState=sendMarked`);
  assert.equal(seenExits.has(exitProof.signature), true, `${tag}: seenSignatures records physical signature`);

  // Second send of same physical wire MUST fail (no retries or resends)!
  assert.throws(
    () => assertSolanaSendMarked([releaseCap.marker], releaseCap.wireBase64, profileId, pins, seenExits),
    assert.AssertionError,
    `${tag}: duplicate physical signature rejected on second assertSolanaSendMarked`,
  );

  // Tamper wire & marker refusal matrix for assertSolanaSendMarked!
  const rawWire = Buffer.from(releaseCap.wireBase64, 'base64');
  const wireTwoSigs = Buffer.from(rawWire);
  wireTwoSigs[0] = 2;
  const wireBadSigByte = Buffer.from(rawWire);
  wireBadSigByte[1] ^= 0x01;
  const wireShort = Buffer.alloc(100, 1);

  for (const [label, intentsArg, wireArg, profArg, pinsArg] of [
    ['non-string-wire', [releaseCap.marker], 123, profileId, pins],
    ['oversized-wire-str', [releaseCap.marker], 'A'.repeat(1645), profileId, pins],
    ['non-canonical-b64', [releaseCap.marker], releaseCap.wireBase64 + ' ', profileId, pins],
    ['short-wire-100', [releaseCap.marker], wireShort.toString('base64'), profileId, pins],
    ['two-signatures-byte', [releaseCap.marker], wireTwoSigs.toString('base64'), profileId, pins],
    ['no-matching-marker', [], releaseCap.wireBase64, profileId, pins],
    ['two-matching-markers', [releaseCap.marker, releaseCap.marker], releaseCap.wireBase64, profileId, pins],
    ['wrong-profile', [releaseCap.marker], releaseCap.wireBase64, otherProfileId, pins],
    ['wrong-genesis-pin', [releaseCap.marker], releaseCap.wireBase64, profileId, { ...pins, genesisHash: base58Encode(randBytes(rng, 32)) }],
    ['wrong-program-pin', [releaseCap.marker], releaseCap.wireBase64, profileId, { ...pins, programId: base58Encode(randBytes(rng, 32)) }],
    ['wrong-programData-pin', [releaseCap.marker], releaseCap.wireBase64, profileId, { ...pins, programDataSha256: randHex(rng, 32) }],
    ['fund-action-refused-on-exit-oracle', [fundCap.marker], fundCap.wireBase64, profileId, pins],
    ['forged-wire-signature', [{ ...releaseCap.marker, signature: base58Encode(wireBadSigByte.subarray(1, 65)) }], wireBadSigByte.toString('base64'), profileId, pins],
    ['bad-sendMarkedAt-order', [{ ...releaseCap.marker, sendMarkedAt: releaseCap.marker.createdAt - 1 }], releaseCap.wireBase64, profileId, pins],
  ]) {
    const freshSeen = new Set();
    assert.throws(
      () => assertSolanaSendMarked(intentsArg, wireArg, profArg, pinsArg, freshSeen),
      `${tag} exitBad=${label}: throws on invalid exit wire/marker`,
    );
    assert.equal(freshSeen.size, 0, `${tag} exitBad=${label}: refused send never consumes seenSignatures slot`);
  }

  // 3. assertSolanaFundingSendMarked: real Ed25519 + retained proposal + config pin verification + refusal matrix!
  const seenFunding = new Set();
  const fundProof = await assertSolanaFundingSendMarked(
    [fundCap.marker],
    [{ record: proposalCreated.record }],
    fundCap.wireBase64,
    profileId,
    pins,
    installedConfig,
    seenFunding,
  );
  assert.equal(fundProof.intentId, fundCap.marker.intentId, `${tag}: funding proof returns exact intentId`);
  assert.equal(fundProof.action, 'fund', `${tag}: funding proof returns action=fund`);
  assert.equal(fundProof.proposalId, proposalCreated.record.id, `${tag}: funding proof binds proposalId`);
  assert.equal(fundProof.proposalOriginProfileId, profileId, `${tag}: funding proof binds proposalOriginProfileId`);
  assert.equal(seenFunding.has(fundProof.signature), true, `${tag}: seenFunding records physical funding signature`);

  // Replay funding wire rejected!
  await assert.rejects(
    () => assertSolanaFundingSendMarked([fundCap.marker], [{ record: proposalCreated.record }], fundCap.wireBase64, profileId, pins, installedConfig, seenFunding),
    assert.AssertionError,
    `${tag}: duplicate funding physical wire rejected`,
  );

  // Refusal matrix for assertSolanaFundingSendMarked (and refused attempts MUST NEVER consume seenSignatures)!
  for (const [label, intentsArg, propsArg, wireArg, profArg, pinsArg, cfgArg] of [
    ['zero-profile-id', [fundCap.marker], [{ record: proposalCreated.record }], fundCap.wireBase64, '0'.repeat(32), pins, installedConfig],
    ['wrong-profile-id', [fundCap.marker], [{ record: proposalCreated.record }], fundCap.wireBase64, otherProfileId, pins, installedConfig],
    ['exit-marker-in-funding-oracle', [releaseCap.marker], [{ record: proposalCreated.record }], releaseCap.wireBase64, profileId, pins, installedConfig],
    ['missing-proposal', [fundCap.marker], [], fundCap.wireBase64, profileId, pins, installedConfig],
    ['duplicate-proposals', [fundCap.marker], [{ record: proposalCreated.record }, { record: proposalCreated.record }], fundCap.wireBase64, profileId, pins, installedConfig],
    ['releaseEnabled-nonzero', [fundCap.marker], [{ record: proposalCreated.record }], fundCap.wireBase64, profileId, pins, { ...installedConfig, ReleaseEnabled: 1 }],
    ['wrong-config-rpcUrl', [fundCap.marker], [{ record: proposalCreated.record }], fundCap.wireBase64, profileId, pins, { ...installedConfig, rpcUrl: 'http://127.0.0.1:9999/' }],
    ['wrong-config-upgradeAuth', [fundCap.marker], [{ record: proposalCreated.record }], fundCap.wireBase64, profileId, pins, {
      ...installedConfig,
      network: {
        ...installedConfig.network,
        deployments: [{ ...installedConfig.network.deployments[0], runtime: { ...installedConfig.network.deployments[0].runtime, upgradeAuthority: SOL_SELLER.address } }],
      },
    }],
  ]) {
    const freshSeen = new Set();
    await assert.rejects(
      () => assertSolanaFundingSendMarked(intentsArg, propsArg, wireArg, profArg, pinsArg, cfgArg, freshSeen),
      `${tag} fundBad=${label}: throws on invalid funding evidence`,
    );
    assert.equal(freshSeen.size, 0, `${tag} fundBad=${label}: refused funding proof never consumes seenSignatures`);
  }
});

// ============================================================================
// TEST 2: contracts/solana/localnet/driver.mjs
// ============================================================================
test('PBT: contracts/solana/localnet/driver.mjs codec, keypairs, legacy tx signing, RPC, instructions, decoders & termsHash', async () => {
  const seed = 0x11020001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=solana-localnet-driver`;

  // 1. Constants, concat, equalBytes, utf8, compactU16, u64le!
  assert.equal(ESCROW_ACCOUNT_LEN, 222, `${tag}: ESCROW_ACCOUNT_LEN === 222`);
  assert.equal(PROGRAMDATA_HEADER_LEN, 45, `${tag}: PROGRAMDATA_HEADER_LEN === 45`);
  assert.equal(MAX_TX_BYTES, 1232, `${tag}: MAX_TX_BYTES === 1232`);
  assert.equal(equalBytes(concat([1, 2], Uint8Array.of(3, 4)), Uint8Array.of(1, 2, 3, 4)), true, `${tag}: concat + equalBytes exact`);
  assert.equal(equalBytes(Uint8Array.of(1, 2), Uint8Array.of(1, 3)), false, `${tag}: equalBytes detects byte difference`);
  assert.equal(equalBytes(Uint8Array.of(1, 2), Uint8Array.of(1)), false, `${tag}: equalBytes detects length difference`);
  assert.deepEqual(utf8('abc'), Uint8Array.of(97, 98, 99), `${tag}: utf8 encodes ASCII`);

  // compactU16 exact 1-byte, 2-byte, 3-byte encodings & out-of-range refusals!
  assert.deepEqual(compactU16(0), Uint8Array.of(0), `${tag}: compactU16(0)`);
  assert.deepEqual(compactU16(127), Uint8Array.of(0x7f), `${tag}: compactU16(127)`);
  assert.deepEqual(compactU16(128), Uint8Array.of(0x80, 0x01), `${tag}: compactU16(128)`);
  assert.deepEqual(compactU16(16383), Uint8Array.of(0xff, 0x7f), `${tag}: compactU16(16383)`);
  assert.deepEqual(compactU16(16384), Uint8Array.of(0x80, 0x80, 0x01), `${tag}: compactU16(16384)`);
  assert.deepEqual(compactU16(65535), Uint8Array.of(0xff, 0xff, 0x03), `${tag}: compactU16(65535)`);
  for (const bad of [-1, 65536, 1.5, Number.NaN]) {
    assert.throws(() => compactU16(bad), /compact-u16 out of range/, `${tag} badCu16=${bad}: rejected`);
  }

  // u64le exact little-endian boundaries & refusals!
  assert.deepEqual(u64le(0n), new Uint8Array(8), `${tag}: u64le(0)`);
  assert.deepEqual(u64le(0x0102030405060708n), Uint8Array.of(8, 7, 6, 5, 4, 3, 2, 1), `${tag}: u64le byte order`);
  assert.deepEqual(u64le(0xffffffffffffffffn), new Uint8Array(8).fill(0xff), `${tag}: u64le(MAX)`);
  for (const bad of [-1n, 1n << 64n]) {
    assert.throws(() => u64le(bad), /u64 out of range/, `${tag} badU64=${bad}: rejected`);
  }

  // 2. Keypairs: non-enumerable seed, JSON redaction, writeKeypairFile 0o600 & loadKeypairFile round-trip + refusals!
  const kp1 = keypairFromSeed(randBytes(rng, 32));
  const kp2 = keypairFromSeed(randBytes(rng, 32));
  assert.equal(Object.keys(kp1).includes('seed'), false, `${tag}: keypair seed is non-enumerable`);
  assert.equal(JSON.stringify(kp1), JSON.stringify(kp1.address), `${tag}: keypair toJSON emits only public address`);
  assert.throws(() => keypairFromSeed(new Uint8Array(31)), /seed must be 32 bytes/, `${tag}: 31-byte seed rejected`);

  await withTempDir('pbt-sol-driver-', async base => {
    const kpPath = join(base, 'kp.json');
    writeKeypairFile(kpPath, kp1);
    const st = await stat(kpPath);
    assert.equal(st.mode & 0o777, 0o600, `${tag}: writeKeypairFile sets mode 0o600`);
    const loaded = loadKeypairFile(kpPath);
    assert.equal(loaded.address, kp1.address, `${tag}: loadKeypairFile round-trips address`);
    assert.equal(equalBytes(loaded.seed, kp1.seed), true, `${tag}: loadKeypairFile round-trips seed`);

    const badLenPath = join(base, 'bad-len.json');
    await writeFile(badLenPath, JSON.stringify([1, 2, 3]));
    assert.throws(() => loadKeypairFile(badLenPath), /expected a 64-byte array/, `${tag}: short keypair file rejected`);

    const badPubPath = join(base, 'bad-pub.json');
    await writeFile(badPubPath, JSON.stringify([...kp1.seed, ...kp2.publicKey]));
    assert.throws(() => loadKeypairFile(badPubPath), /public key mismatch/, `${tag}: mismatched pubkey file rejected`);
  });

  // 3. compileLegacyMessage & signTransaction: account ordering, Ed25519 signature verification & refusals!
  const blockhash = base58Encode(randBytes(rng, 32));
  const extraSigner = keypairFromSeed(randBytes(rng, 32));
  const roAcc = keypairFromSeed(randBytes(rng, 32)).address;
  const rwAcc = keypairFromSeed(randBytes(rng, 32)).address;
  const ix = {
    programId: PROGRAM_ID,
    keys: [
      meta(roAcc, false, false),
      meta(extraSigner.address, true, false),
      meta(rwAcc, false, true),
      meta(kp1.address, true, true),
    ],
    data: Uint8Array.of(9, 8, 7),
  };
  const compiled = compileLegacyMessage(kp1.address, [ix], blockhash);
  assert.deepEqual(compiled.signers, [kp1.address, extraSigner.address], `${tag}: signers ranked feePayer then rw-signer then ro-signer`);
  assert.equal(compiled.message[0], 2, `${tag}: header numRequiredSignatures=2`);
  assert.equal(compiled.message[1], 1, `${tag}: header numReadonlySignedAccounts=1`);
  assert.equal(compiled.message[2], 2, `${tag}: header numReadonlyUnsignedAccounts=2 (roAcc + PROGRAM_ID)`);

  const signed = signTransaction(compiled, [extraSigner, kp1]);
  assert.equal(signed.wire[0], 2, `${tag}: signed wire starts with compactU16(2)`);
  const sig0 = signed.wire.subarray(1, 65);
  const sig1 = signed.wire.subarray(65, 129);
  assert.equal(signed.signature, base58Encode(sig0), `${tag}: signature is base58 of feePayer sig[0]`);
  assert.equal(ed25519.verify(sig0, compiled.message, kp1.publicKey), true, `${tag}: feePayer Ed25519 signature verifies`);
  assert.equal(ed25519.verify(sig1, compiled.message, extraSigner.publicKey), true, `${tag}: co-signer Ed25519 signature verifies`);

  assert.throws(() => compileLegacyMessage(kp1.address, [], blockhash), /no instructions/, `${tag}: 0 instructions refused`);
  assert.throws(
    () => compileLegacyMessage(kp1.address, [{ programId: PROGRAM_ID, keys: Array.from({ length: 256 }, (_, i) => meta(base58Encode(Uint8Array.from({ length: 32 }, (__, j) => (j === 0 ? i : 1))), false, false)), data: new Uint8Array(0) }], blockhash),
    /too many accounts/,
    `${tag}: >255 accounts refused`,
  );
  assert.throws(() => signTransaction(compiled, [kp1]), /missing signer/, `${tag}: missing signer refused`);
  assert.throws(() => signTransaction(compiled, [kp1, extraSigner, kp2]), /unexpected signer/, `${tag}: unexpected signer refused`);
  const hugeCompiled = compileLegacyMessage(kp1.address, [{ programId: PROGRAM_ID, keys: [], data: new Uint8Array(1200) }], blockhash);
  assert.throws(() => signTransaction(hugeCompiled, [kp1]), /exceeds 1232/, `${tag}: >1232 byte wire refused`);

  // 4. PDAs, all instruction builders, encodeFundArgs, decoders, mintAccountFile & independent G16 termsHash oracle!
  const nonce32 = randBytes(rng, 32);
  const order32 = randBytes(rng, 32);
  const privHash32 = randBytes(rng, 32);
  const caps32 = new Uint8Array(32);
  const esc = escrowAddress(kp1.address, nonce32);
  const vlt = vaultAddress(esc.address);
  const buyerAta = ataAddress(kp2.address, OPEN_MINT);
  const progData = programDataAddress(PROGRAM_ID);
  assert.equal(decodeKey(esc.address).length, 32, `${tag}: escrowAddress derives valid 32-byte PDA`);
  assert.equal(decodeKey(vlt.address).length, 32, `${tag}: vaultAddress derives valid 32-byte PDA`);
  assert.equal(decodeKey(buyerAta).length, 32, `${tag}: ataAddress derives valid 32-byte ATA`);
  assert.equal(decodeKey(progData).length, 32, `${tag}: programDataAddress derives valid 32-byte Loader-v3 PDA`);

  const fundArgs = {
    orderId: order32,
    buyer: kp2.address,
    privateAgreementHash: privHash32,
    capabilitiesHash: caps32,
    sellerNonce: nonce32,
    revision: 2n,
    amount: 123_456n,
    acceptBefore: 1_700_000_100n,
    expiry: 1_700_003_600n,
  };
  const encodedArgs = encodeFundArgs(fundArgs);
  assert.equal(encodedArgs.length, 192, `${tag}: FundArgs encodes exact 192 bytes`);

  const fnIx = fundNativeIx({ seller: kp1.address, escrow: esc.address, args: fundArgs });
  assert.equal(fnIx.keys.length, ACCOUNT_ORDER.fund_native.length, `${tag}: fund_native account count exact`);
  assert.equal(equalBytes(fnIx.data.slice(0, 8), ixDiscriminator('fund_native')), true, `${tag}: fund_native discriminator exact`);
  const fsIx = fundSplIx({ seller: kp1.address, escrow: esc.address, mint: OPEN_MINT, sellerToken: buyerAta, vault: vlt.address, args: fundArgs });
  assert.equal(fsIx.keys.length, ACCOUNT_ORDER.fund_spl.length, `${tag}: fund_spl account count exact`);
  assert.equal(releaseIx(kp1.address, esc.address).keys.length, ACCOUNT_ORDER.release.length, `${tag}: release account count exact`);
  assert.equal(refundIx(esc.address).keys.length, ACCOUNT_ORDER.refund.length, `${tag}: refund account count exact`);
  assert.equal(payoutNativeIx(esc.address, kp2.address).keys.length, ACCOUNT_ORDER.payout_native.length, `${tag}: payout_native account count exact`);
  assert.equal(payoutSplIx({ escrow: esc.address, vault: vlt.address, mint: OPEN_MINT, destination: buyerAta }).keys.length, ACCOUNT_ORDER.payout_spl.length, `${tag}: payout_spl account count exact`);

  const tIx = transferIx(kp1.address, kp2.address, 500n);
  assert.equal(tIx.programId === SYSTEM_PROGRAM_ID && tIx.data.length === 12 && tIx.data[0] === 2, true, `${tag}: transferIx layout exact`);
  const ataRes = createAtaIdempotentIx(kp1.address, kp2.address, OPEN_MINT);
  assert.equal(ataRes.ata === buyerAta && ataRes.ix.programId === ATA_PROGRAM_ID && ataRes.ix.data[0] === 1, true, `${tag}: createAtaIdempotentIx layout exact`);
  const mIx = mintToIx(OPEN_MINT, buyerAta, kp1.address, 999n);
  assert.equal(mIx.programId === SPL_PROGRAM_ID && mIx.data[0] === 7 && mIx.data.length === 9, true, `${tag}: mintToIx layout exact`);
  assert.equal(freezeAccountIx(buyerAta, FREEZABLE_MINT, kp1.address).data[0], 10, `${tag}: freezeAccountIx opcode === 10`);
  assert.equal(thawAccountIx(buyerAta, FREEZABLE_MINT, kp1.address).data[0], 11, `${tag}: thawAccountIx opcode === 11`);
  const upgIx = loaderUpgradeIx({ programId: PROGRAM_ID, programData: progData, buffer: kp2.address, spill: kp1.address, authority: kp1.address });
  assert.equal(upgIx.programId === LOADER_V3_ID && upgIx.keys.length === 7 && upgIx.data[0] === 3, true, `${tag}: loaderUpgradeIx layout exact`);

  // Cross-check driver.mjs termsHash against independent domain encodeSolanaTerms!
  const nativeDriverHash = driverTermsHash({ seller: kp1.address, assetKind: 0, args: fundArgs });
  const compiledGenesisBase58 = base58Encode(ENC.encode(GENESIS_HASH_ASCII));
  const nativeDomainHash = await domainSha256Hex(encodeSolanaTerms({
    genesisHash: compiledGenesisBase58,
    programId: PROGRAM_ID,
    orderId: toHex(order32),
    seller: kp1.address,
    buyer: kp2.address,
    assetKind: 'native',
    mint: null,
    tokenProgram: null,
    privateAgreementHash: toHex(privHash32),
    capabilitiesHash: toHex(caps32),
    sellerNonce: toHex(nonce32),
    revision: '2',
    amountBaseUnits: '123456',
    acceptBeforeSeconds: '1700000100',
    escrowExpirySeconds: '1700003600',
  }));
  assert.equal(nativeDriverHash, nativeDomainHash, `${tag}: driver termsHash matches domain encodeSolanaTerms SHA-256 bit-for-bit`);

  // Account decoders (EscrowV1, SPL Token Account, Loader-v3 Program & ProgramData, mintAccountFile)!
  const escrowRaw = new Uint8Array(ESCROW_ACCOUNT_LEN);
  escrowRaw.set(driverSha256(utf8('account:EscrowV1')).slice(0, 8), 0);
  escrowRaw[8] = 1;
  escrowRaw[9] = esc.bump;
  escrowRaw[10] = vlt.bump;
  escrowRaw[11] = 1; // Released
  escrowRaw[12] = 1; // paidOut
  escrowRaw[13] = 0; // native
  escrowRaw.set(kp1.publicKey, 14);
  escrowRaw.set(kp2.publicKey, 46);
  escrowRaw.set(u64le(123_456n), 142);
  escrowRaw.set(u64le(1_700_003_600n), 150);
  escrowRaw.set(Buffer.from(nativeDriverHash, 'hex'), 158);
  escrowRaw.set(nonce32, 190);
  const decEsc = decodeEscrow(escrowRaw);
  assert.equal(decEsc.state, 'Released', `${tag}: decodeEscrow state=Released`);
  assert.equal(decEsc.paidOut, true, `${tag}: decodeEscrow paidOut=true`);
  assert.equal(decEsc.amount, '123456', `${tag}: decodeEscrow amount exact`);
  assert.equal(decEsc.termsHash, nativeDriverHash, `${tag}: decodeEscrow termsHash exact`);
  assert.throws(() => decodeEscrow(new Uint8Array(10)), /length 10/, `${tag}: short EscrowV1 rejected`);
  const badDiscEsc = Uint8Array.from(escrowRaw); badDiscEsc[0] ^= 1;
  assert.throws(() => decodeEscrow(badDiscEsc), /discriminator mismatch/, `${tag}: bad EscrowV1 discriminator rejected`);
  const badStateEsc = Uint8Array.from(escrowRaw); badStateEsc[11] = 9;
  assert.throws(() => decodeEscrow(badStateEsc), /invalid state or paid_out/, `${tag}: bad EscrowV1 state rejected`);

  const tokRaw = new Uint8Array(165);
  tokRaw.set(decodeKey(OPEN_MINT), 0);
  tokRaw.set(kp2.publicKey, 32);
  tokRaw.set(u64le(777n), 64);
  tokRaw[108] = 1;
  assert.deepEqual(decodeTokenAccount(tokRaw), { mint: OPEN_MINT, owner: kp2.address, amount: '777', state: 1 }, `${tag}: decodeTokenAccount exact`);
  assert.throws(() => decodeTokenAccount(new Uint8Array(164)), /length 164/, `${tag}: bad token account length rejected`);

  const progRaw = new Uint8Array(36);
  new DataView(progRaw.buffer).setUint32(0, 2, true);
  progRaw.set(decodeKey(progData), 4);
  assert.deepEqual(decodeProgramAccount(progRaw), { programData: progData }, `${tag}: decodeProgramAccount exact`);
  assert.throws(() => decodeProgramAccount(new Uint8Array(35)), /bad layout/, `${tag}: bad Program account rejected`);

  const pdRaw = new Uint8Array(PROGRAMDATA_HEADER_LEN);
  new DataView(pdRaw.buffer).setUint32(0, 3, true);
  pdRaw.set(u64le(42n), 4);
  pdRaw[12] = 0;
  assert.deepEqual(decodeProgramDataHeader(pdRaw), { slot: 42, upgradeAuthority: null }, `${tag}: decodeProgramDataHeader immutable exact`);
  pdRaw[12] = 1;
  pdRaw.set(kp1.publicKey, 13);
  assert.deepEqual(decodeProgramDataHeader(pdRaw), { slot: 42, upgradeAuthority: kp1.address }, `${tag}: decodeProgramDataHeader with authority exact`);
  pdRaw[12] = 2;
  assert.throws(() => decodeProgramDataHeader(pdRaw), /bad authority option tag/, `${tag}: bad ProgramData authority tag rejected`);
  assert.throws(() => decodeProgramDataHeader(new Uint8Array(10)), /bad header/, `${tag}: short ProgramData rejected`);

  const mintFile = mintAccountFile(FREEZABLE_MINT, { mintAuthority: kp1.address, freezeAuthority: kp2.address, decimals: 6, lamports: 1_461_600 });
  const mintBuf = Buffer.from(mintFile.account.data[0], 'base64');
  assert.equal(mintFile.pubkey === FREEZABLE_MINT && mintBuf.length === 82 && mintBuf[44] === 6 && mintBuf[45] === 1 && mintBuf[46] === 1, true, `${tag}: mintAccountFile encodes 82-byte SPL mint with freeze authority`);

  // 5. Live loopback Rpc, RpcError, getAccount, getBalance, readClock, waitForSignature, sendTx & getTransactionLogs!
  const clockData = new Uint8Array(40);
  const cdv = new DataView(clockData.buffer);
  cdv.setBigUint64(0, 123n, true);
  cdv.setBigInt64(8, 1_700_000_000n, true);
  cdv.setBigUint64(16, 4n, true);
  cdv.setBigInt64(32, 1_700_000_500n, true);

  let mode = 'ok';
  let statusCalls = 0;
  let lastWireSig = null;

  await withLoopbackServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (mode === 'http500') {
        res.writeHead(500);
        res.end('fail');
        return;
      }
      if (mode === 'preflight-err' && body.method === 'sendTransaction') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32002, message: 'sim failed', data: { err: 'InstructionError', logs: ['log1', 'log2'] } } }));
        return;
      }
      let result = null;
      if (body.method === 'getAccountInfo') {
        const addr = body.params[0];
        if (addr === SYSVAR_CLOCK_ID) {
          result = { context: { slot: 123 }, value: { lamports: 1, owner: SYSTEM_PROGRAM_ID, executable: false, data: [Buffer.from(clockData).toString('base64'), 'base64'] } };
        } else {
          result = { context: { slot: 123 }, value: null };
        }
      } else if (body.method === 'getBalance') {
        result = { context: { slot: 123 }, value: 987_654 };
      } else if (body.method === 'getLatestBlockhash') {
        result = { context: { slot: 123 }, value: { blockhash, lastValidBlockHeight: 500 } };
      } else if (body.method === 'sendTransaction') {
        const raw = Buffer.from(body.params[0], 'base64');
        lastWireSig = base58Encode(raw.subarray(1, 65));
        result = mode === 'wrong-sig' ? base58Encode(new Uint8Array(64).fill(7)) : lastWireSig;
      } else if (body.method === 'getSignatureStatuses') {
        statusCalls++;
        result = { value: [mode === 'timeout' ? { slot: 123, err: null, confirmationStatus: 'processed' } : { slot: 124, err: null, confirmationStatus: 'finalized' }] };
      } else if (body.method === 'getTransaction') {
        result = mode === 'missing-tx' ? null : { slot: 124, blockTime: 1_700_000_501, meta: { fee: 5000, err: null, logMessages: ['Program log: ok'] } };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
    });
  }, async rpcUrl => {
    const rpc = new Rpc(rpcUrl, 5_000);
    assert.equal(await getAccount(rpc, kp2.address), null, `${tag}: getAccount returns null for missing account`);
    assert.equal(await getBalance(rpc, kp1.address), 987_654, `${tag}: getBalance returns value`);
    assert.deepEqual(
      await readClock(rpc),
      { slot: 123, epochStartTimestamp: 1_700_000_000, epoch: 4, unixTimestamp: 1_700_000_500 },
      `${tag}: readClock decodes Clock sysvar fields`,
    );

    const txRes = await sendTx(rpc, { feePayer: kp1, instructions: [transferIx(kp1.address, kp2.address, 1n)], signers: [kp1], commitment: 'finalized' });
    assert.equal(txRes.signature, lastWireSig, `${tag}: sendTx returns exact Ed25519 signature`);
    assert.equal(txRes.slot, 124, `${tag}: sendTx returns landed slot`);
    assert.deepEqual(
      await getTransactionLogs(rpc, txRes.signature),
      { slot: 124, blockTime: 1_700_000_501, fee: 5000, err: null, logs: ['Program log: ok'] },
      `${tag}: getTransactionLogs parses tx meta`,
    );

    mode = 'missing-tx';
    await assert.rejects(() => getTransactionLogs(rpc, txRes.signature), /not found at finalized/, `${tag}: missing getTransaction throws`);
    mode = 'wrong-sig';
    await assert.rejects(() => sendTx(rpc, { feePayer: kp1, instructions: [transferIx(kp1.address, kp2.address, 1n)], signers: [kp1] }), /expected/, `${tag}: mismatched sendTransaction signature rejected`);
    mode = 'preflight-err';
    await assert.rejects(
      () => sendTx(rpc, { feePayer: kp1, instructions: [transferIx(kp1.address, kp2.address, 1n)], signers: [kp1] }),
      err => err.message.includes('InstructionError') && err.message.includes('log1 | log2'),
      `${tag}: preflight RpcError attaches err and tail logs`,
    );
    mode = 'timeout';
    await assert.rejects(() => waitForSignature(rpc, txRes.signature, 'finalized', 1), /not finalized within 1 ms/, `${tag}: waitForSignature times out when confirmationStatus below target`);
    mode = 'http500';
    await assert.rejects(() => rpc.call('getBalance', [kp1.address]), /HTTP 500/, `${tag}: HTTP 500 throws`);
    const re = new RpcError('sendTransaction', { code: -32000, message: 'boom', data: { x: 1 } });
    assert.equal(re.code === -32000 && re.data.x === 1, true, `${tag}: RpcError preserves code and data`);
  });
});

// ============================================================================
// TEST 3: scripts/fuzz-evm-agreement-input.mjs
// ============================================================================
test('PBT: scripts/fuzz-evm-agreement-input.mjs deterministic corpus, evaluator counterexamples, runCampaign & CLI', async () => {
  const seed = 0x11030001;
  const tag = `seed=0x${seed.toString(16)} tag=fuzz-evm-agreement-input`;

  assert.equal(MAPPING_VERSION, 'p2p-parser-fuzz-08/v2', `${tag}: MAPPING_VERSION exact`);
  assert.equal(FAMILIES.length, 8, `${tag}: 8 fuzz families registered`);

  // 1. validateParams boundaries!
  assert.doesNotThrow(() => validateParams({ seed: 0, cases: 8, caseIndex: 0 }), `${tag}: min validateParams accepted`);
  assert.doesNotThrow(() => validateParams({ seed: 4294967295, cases: 4096, caseIndex: 4095 }), `${tag}: max validateParams accepted`);
  for (const [label, params] of [
    ['neg-seed', { seed: -1, cases: 8 }],
    ['over-seed', { seed: 4294967296, cases: 8 }],
    ['cases-7', { seed: 1, cases: 7 }],
    ['cases-4097', { seed: 1, cases: 4097 }],
    ['caseIndex-oob', { seed: 1, cases: 8, caseIndex: 8 }],
    ['caseIndex-neg', { seed: 1, cases: 8, caseIndex: -1 }],
  ]) {
    assert.throws(() => validateParams(params), RangeError, `${tag} badParams=${label}: throws RangeError`);
  }

  // 2. Determinism & full 64-case real campaign across all 8 families!
  const c0a = generateCase(seed, 0);
  const c0b = generateCase(seed, 0);
  assert.deepEqual(c0a.descriptor, c0b.descriptor, `${tag}: generateCase is strictly deterministic`);
  assert.throws(() => generateCase(seed, 4096), RangeError, `${tag}: index 4096 rejected`);

  const m1 = runCampaign({ seed, cases: 64 });
  const m2 = runCampaign({ seed, cases: 64 });
  assert.equal(m1.status, 'pass', `${tag}: 64-case campaign against realParser passes`);
  assert.equal(m1.executedCases, 64, `${tag}: executed all 64 cases`);
  assert.equal(m1.passedCases, 64, `${tag}: passed all 64 cases`);
  assert.equal(m1.corpusDigest, m2.corpusDigest, `${tag}: corpusDigest is bit-exact deterministic`);
  assert.equal(m1.replayCaseIndex, null, `${tag}: full campaign sets replayCaseIndex=null`);
  assert.equal(m1.replayNote, null, `${tag}: full campaign sets replayNote=null`);
  for (const fam of FAMILIES) {
    assert.equal(m1.perFamily[fam].executed, 8, `${tag} fam=${fam}: balanced 8 cases per family`);
  }

  // Single-case replay mode!
  const replay = runCampaign({ seed, cases: 64, caseIndex: 5 });
  assert.equal(replay.status, 'pass', `${tag}: single-case replay passes`);
  assert.equal(replay.executedCases, 1, `${tag}: replay executes exactly 1 case`);
  assert.equal(replay.replayCaseIndex, 5, `${tag}: replayCaseIndex === 5`);
  assert.equal(replay.replayNote, 'single case replayed; not full requested campaign', `${tag}: replayNote exact`);

  // 3. Faulty-parser detection across evaluateCase & checkAccept!
  // Find deterministic valid & invalid cases!
  const validCase = generateCase(seed, 0);
  assert.equal(validCase.expected.accepted, true, `${tag}: family 0 case is expected accept`);

  let invalidCase = null;
  let resourceEncodeCase = null;
  let resourceBigIntCase = null;
  let accessorCase = null;
  for (let i = 0; i < 400; i++) {
    const c = generateCase(seed, i);
    if (!invalidCase && !c.expected.accepted && c.expected.code === 'INVALID_INPUT') invalidCase = c;
    if (!resourceEncodeCase && c.extra?.instr?.noEncodeLen) resourceEncodeCase = c;
    if (!resourceBigIntCase && c.extra?.instr?.noBigIntLen) resourceBigIntCase = c;
    if (!accessorCase && c.extra?.getterCalled && c.descriptor.mutation === 'accessor') accessorCase = c;
  }
  assert.equal(Boolean(invalidCase && resourceEncodeCase && resourceBigIntCase && accessorCase), true, `${tag}: located invalid, resource-encode, resource-bigint & accessor cases`);

  const validSnap = () => realParser(validCase.input);

  // Refusal-case evaluator faults!
  assert.equal(evaluateCase(invalidCase, () => validSnap()).why, 'unexpected-accept', `${tag}: detects unexpected-accept`);
  assert.equal(evaluateCase(invalidCase, () => { throw new Error('raw'); }).why, 'foreign-error', `${tag}: detects foreign-error`);
  assert.equal(
    evaluateCase(invalidCase, () => { throw Object.assign(new CoreSchemaError('INVALID_INPUT'), { message: 'leaked secret' }); }).why,
    'unsanitized-message',
    `${tag}: detects unsanitized-message`,
  );
  assert.equal(evaluateCase(invalidCase, () => { throw new CoreSchemaError('LIMIT_EXCEEDED'); }).why, 'wrong-code', `${tag}: detects wrong-code`);
  assert.equal(
    evaluateCase(accessorCase, inp => {
      // Trigger accessor getter on any target object
      for (const obj of [inp, inp.privateAgreement, inp.domain, inp.terms, inp.acceptances[0]]) {
        for (const k of Object.keys(obj)) void obj[k];
      }
      throw new CoreSchemaError('INVALID_INPUT');
    }).why,
    'getter-invoked',
    `${tag}: detects getter-invoked`,
  );
  assert.equal(
    evaluateCase(resourceEncodeCase, inp => {
      new TextEncoder().encode(inp.privateAgreement.paymentInstructions);
      throw new CoreSchemaError(resourceEncodeCase.expected.code);
    }).why,
    'oversized-text-encoded',
    `${tag}: detects oversized-text-encoded`,
  );
  assert.equal(
    evaluateCase(resourceBigIntCase, () => {
      BigInt('9'.repeat(resourceBigIntCase.extra.instr.noBigIntLen));
      throw new CoreSchemaError(resourceBigIntCase.expected.code);
    }).why,
    'overlength-decimal-bigint',
    `${tag}: detects overlength-decimal-bigint`,
  );

  // Accept-case evaluator faults (checkAccept invariants)!
  assert.equal(evaluateCase(validCase, () => { throw new CoreSchemaError('INVALID_INPUT'); }).why, 'unexpected-refusal', `${tag}: detects unexpected-refusal`);
  assert.equal(evaluateCase(validCase, () => null).why, 'no-snapshot', `${tag}: detects no-snapshot`);
  assert.equal(evaluateCase(validCase, () => ({})).why, 'snapshot-shape', `${tag}: detects snapshot-shape`);
  assert.equal(evaluateCase(validCase, inp => structuredClone(inp)).why, 'snapshot-not-frozen', `${tag}: detects snapshot-not-frozen`);
  const deepFreezeObj = v => {
    if (v && typeof v === 'object' && !(v instanceof Uint8Array)) {
      Object.freeze(v);
      for (const x of Object.values(v)) deepFreezeObj(x);
    }
    return v;
  };
  assert.equal(
    evaluateCase(validCase, inp => {
      const c = structuredClone(inp);
      c.privateAgreement.paymentInstructions += '!';
      return deepFreezeObj(c);
    }).why,
    'text-changed',
    `${tag}: detects text-changed`,
  );
  assert.equal(
    evaluateCase(validCase, inp => {
      const c = structuredClone(inp);
      c.domain.chainId = '999';
      return deepFreezeObj(c);
    }).why,
    'domain-changed',
    `${tag}: detects domain-changed`,
  );
  assert.equal(
    evaluateCase(validCase, inp => {
      const c = structuredClone(inp);
      c.acceptances[0].signature = inp.acceptances[0].signature;
      return deepFreezeObj(c);
    }).why,
    'signature-aliased',
    `${tag}: detects signature-aliased`,
  );

  // runCampaign stops immediately on first counterexample!
  const failedCampaign = runCampaign({ seed, cases: 16 }, () => null);
  assert.equal(failedCampaign.status, 'counterexample', `${tag}: faulty parser triggers counterexample status`);
  assert.equal(failedCampaign.executedCases, 1, `${tag}: stops immediately on first failure`);
  assert.equal(failedCampaign.firstFailure.why, 'no-snapshot', `${tag}: records firstFailure details`);

  // 4. main() & CLI isMain: exit codes 0 / 2, wx 0o600 metrics output, rejecting existing / relative / in-source / NUL / missing-parent outputs!
  await withTempDir('pbt-fuzz-cli-', async base => {
    const outFile = join(base, 'metrics.json');
    const cliFuzz = resolve(ROOT, 'scripts/fuzz-evm-agreement-input.mjs');
    const rOk = spawnSync(process.execPath, ['--import', TSX_IMPORT, cliFuzz, '--seed', String(seed), '--cases', '16', '--output', outFile], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.equal(rOk.status, 0, `${tag}: CLI fuzz run exits 0: ${rOk.stderr}`);
    const st = await stat(outFile);
    assert.equal(st.mode & 0o777, 0o600, `${tag}: CLI writes metrics output with mode 0o600`);
    const written = JSON.parse(await readFile(outFile, 'utf8'));
    assert.equal(written.status === 'pass' && written.executedCases === 16, true, `${tag}: CLI metrics JSON records 16 passing cases`);

    // Existing output file, relative path, in-source path, missing args, unknown flag -> exit 2!
    for (const [label, args] of [
      ['existing-output', ['--seed', '1', '--cases', '8', '--output', outFile]],
      ['relative-output', ['--seed', '1', '--output', 'relative.json']],
      ['in-source-output', ['--seed', '1', '--output', join(ROOT, 'pbt-forbidden-in-source.json')]],
      ['missing-parent', ['--seed', '1', '--output', join(base, 'no-such-dir/out.json')]],
      ['missing-seed', ['--output', join(base, 'm2.json')]],
      ['unknown-flag', ['--seed', '1', '--output', join(base, 'm3.json'), '--bogus', '1']],
      ['duplicate-flag', ['--seed', '1', '--seed', '2', '--output', join(base, 'm4.json')]],
      ['leading-zero-seed', ['--seed', '01', '--output', join(base, 'm5.json')]],
    ]) {
      const code = fuzzMain(args);
      assert.equal(code, 2, `${tag} cliBad=${label}: fuzzMain returns exit code 2`);
    }
  });
});

// ============================================================================
// TEST 4: scripts/lib/testnet-fixture.mjs
// ============================================================================
test('PBT: scripts/lib/testnet-fixture.mjs trust root signing, verifyRelease round-trip, editManifest & G16 terms', async () => {
  const seed = 0x11040001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=testnet-fixture`;

  assert.match(FIXTURE_ESCROW, /^0x[0-9a-f]{40}$/, `${tag}: FIXTURE_ESCROW valid lowercase address`);
  assert.match(FIXTURE_SELLER, /^0x[0-9a-f]{40}$/, `${tag}: FIXTURE_SELLER valid lowercase address`);
  assert.match(FIXTURE_BUYER, /^0x[0-9a-f]{40}$/, `${tag}: FIXTURE_BUYER valid lowercase address`);
  assert.equal(SIGNING_INPUTS.length, 4, `${tag}: SIGNING_INPUTS has 4 pinned files`);

  const regDefault = fixtureRegistry();
  assert.equal(regDefault.networks[0].environment, 'testnet', `${tag}: default environment is testnet`);
  assert.equal(fixtureRegistry({ environment: 'local' }).networks[0].environment, 'local', `${tag}: custom environment honored`);

  const owner = deterministicP256Owner(randBytes(rng, 32));
  const fixedNow = 1_750_000_000;

  await withTempDir('pbt-testnet-fix-', async base => {
    const rootA = join(base, 'root-a');
    await copySigningInputs(rootA);
    for (const rel of SIGNING_INPUTS) {
      assert.equal(existsSync(join(rootA, rel)), true, `${tag} input=${rel}: copySigningInputs copies file`);
    }

    const rootB = join(base, 'root-b');
    const written = await writeTestnetTrust(rootB, { now: fixedNow, days: 14, sequence: 3, owner });
    assert.equal(written.keyId, owner.keyId, `${tag}: writeTestnetTrust uses supplied owner keyId`);
    assert.equal(written.sequence, 3, `${tag}: writeTestnetTrust pins sequence=3`);
    assert.equal(written.expiresAt, fixedNow - 60 + 14 * 86_400, `${tag}: writeTestnetTrust computes exact expiresAt`);

    // End-to-end cryptographic verification via production verifyRelease!
    const [keyBuf, regBuf, abiBuf, manBuf, envBuf] = await Promise.all([
      readFile(join(rootB, TRUSTED_KEY_PATH)),
      readFile(join(rootB, 'registry/testnet/sepolia.registry.json')),
      readFile(join(rootB, 'contracts/evm/abi/BasicEscrow.json')),
      readFile(join(rootB, 'registry/testnet/sepolia.release.json')),
      readFile(join(rootB, 'registry/testnet/sepolia.release.sig.json')),
    ]);
    const verified = await verifyRelease(
      new Uint8Array(manBuf),
      JSON.parse(envBuf.toString('utf8')),
      [JSON.parse(keyBuf.toString('utf8')).publicKey],
      0,
      {
        channel: 'sepolia-testnet',
        nowSeconds: () => fixedNow,
        assets: [
          { path: 'registry/testnet/sepolia.registry.json', bytes: new Uint8Array(regBuf) },
          { path: 'contracts/evm/abi/BasicEscrow.json', bytes: new Uint8Array(abiBuf) },
        ],
      },
    );
    assert.equal(verified.ok, true, `${tag}: writeTestnetTrust output passes production verifyRelease`);
    assert.equal(verified.value.manifestSha256, written.manifestSha256, `${tag}: manifestSha256 matches verified digest`);

    // editManifest & custom abi override!
    const rootC = join(base, 'root-c');
    let editedSeen = false;
    await writeTestnetTrust(rootC, {
      now: fixedNow,
      owner,
      abi: Buffer.from('{"custom":true}\n'),
      editManifest: (m, shaFn) => {
        editedSeen = true;
        assert.equal(shaFn(Buffer.from('{"custom":true}\n')), sha256Hex('{"custom":true}\n'), `${tag}: editManifest sha helper exact`);
        m.releaseId = 'edited-release';
      },
    });
    assert.equal(editedSeen, true, `${tag}: editManifest hook invoked`);
    assert.equal((await readFile(join(rootC, 'contracts/evm/abi/BasicEscrow.json'), 'utf8')), '{"custom":true}\n', `${tag}: custom abi bytes written`);
    assert.equal(JSON.parse(await readFile(join(rootC, 'registry/testnet/sepolia.release.json'), 'utf8')).releaseId, 'edited-release', `${tag}: editManifest mutation signed into manifest`);

    // fixtureTermsDocument independently verified against domain hashes!
    const doc = await fixtureTermsDocument(fixedNow, { deploymentId: 'escrow-sepolia-v2' });
    assert.equal(doc.format, TERMS_REVIEW_FORMAT, `${tag}: fixtureTermsDocument format exact`);
    assert.equal(doc.terms.deploymentId, 'escrow-sepolia-v2', `${tag}: deploymentId override applied`);
    assert.equal(doc.terms.acceptBeforeSeconds, String(fixedNow + 900), `${tag}: acceptBeforeSeconds = now + 900`);
    assert.equal(doc.terms.escrowExpirySeconds, String(fixedNow + 7200), `${tag}: escrowExpirySeconds = now + 7200`);
    assert.equal(doc.terms.privateAgreementHash, await domainSha256Hex(encodePrivateAgreement(doc.privateAgreement)), `${tag}: privateAgreementHash matches domain encoder`);
    assert.equal(doc.terms.capabilitiesHash, await domainSha256Hex(encodeCapabilities([])), `${tag}: capabilitiesHash matches count-zero capabilities`);
  });
});

// ============================================================================
// TEST 5: scripts/lib/qr-browser-fixture.mjs (offline exports)
// ============================================================================
test('PBT: scripts/lib/qr-browser-fixture.mjs readPublicEnvelope Base45/canonical oracle & noQrAuthority invariants', async () => {
  const seed = 0x11050001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=qr-browser-fixture`;

  // 1. sha256 & upload helpers!
  const sample = randBytes(rng, 25);
  assert.equal(qrSha256(sample), sha256Hex(sample), `${tag}: qr sha256 matches node:crypto`);
  assert.deepEqual(qrUpload('a.bin', Buffer.from(sample)), { name: 'a.bin', mimeType: 'application/octet-stream', buffer: Buffer.from(sample) }, `${tag}: upload default mimeType`);
  assert.deepEqual(qrUpload('a.png', Buffer.from(sample), 'image/png').mimeType, 'image/png', `${tag}: upload custom mimeType`);

  // 2. readPublicEnvelope round-trip (even & odd byte lengths) + exhaustive refusal matrix!
  const makeEnvelopeText = (envObj, { rawOverride, prefix = 'P2POFFRAMP:1:' } = {}) => {
    const rawStr = rawOverride ?? canonicalJson(envObj);
    return prefix + encodeBase45(ENC.encode(rawStr));
  };
  for (const [label, payload] of [
    ['even-payload', { b: 2, a: 'hello' }],
    ['odd-payload', { b: 2, a: 'hello!' }],
  ]) {
    const env = {
      protocol: 'p2p-offramp-qr',
      v: 1,
      requestId: randHex(rng, 16),
      payload,
      payloadSha256: sha256Hex(canonicalJson(payload)),
    };
    const decoded = readPublicEnvelope(makeEnvelopeText(env));
    assert.deepEqual(decoded, env, `${tag} qrEnv=${label}: readPublicEnvelope round-trips exact canonical envelope`);
  }

  const goodPayload = { a: 1, b: 'ok' };
  const goodEnv = {
    protocol: 'p2p-offramp-qr',
    v: 1,
    requestId: randHex(rng, 16),
    payload: goodPayload,
    payloadSha256: sha256Hex(canonicalJson(goodPayload)),
  };
  for (const [label, text] of [
    ['bad-prefix', makeEnvelopeText(goodEnv, { prefix: 'WRONG:1:' })],
    ['over-3085', 'P2POFFRAMP:1:' + '0'.repeat(3073)],
    ['mod3-eq-1', 'P2POFFRAMP:1:A'],
    ['bad-base45-char', 'P2POFFRAMP:1:abc'],
    ['base45-2char-overflow', 'P2POFFRAMP:1:::'],
    ['base45-3char-overflow', 'P2POFFRAMP:1::::'],
    ['invalid-utf8', 'P2POFFRAMP:1:' + encodeBase45(Uint8Array.of(0xff, 0xfe))],
    ['non-canonical-key-order', makeEnvelopeText(goodEnv, { rawOverride: JSON.stringify({ v: 1, protocol: 'p2p-offramp-qr', requestId: goodEnv.requestId, payload: goodPayload, payloadSha256: goodEnv.payloadSha256 }) })],
    ['wrong-payloadSha256', makeEnvelopeText({ ...goodEnv, payloadSha256: '0'.repeat(64) })],
    ['wrong-protocol', makeEnvelopeText({ ...goodEnv, protocol: 'other-proto' })],
    ['wrong-version', makeEnvelopeText({ ...goodEnv, v: 2 })],
    ['bad-requestId', makeEnvelopeText({ ...goodEnv, requestId: 'UPPER' + '0'.repeat(27) })],
  ]) {
    assert.throws(() => readPublicEnvelope(text), `${tag} qrBad=${label}: rejected by readPublicEnvelope`);
  }

  // 3. noQrAuthority against synthetic page.evaluate snapshots!
  const makeSnapshot = (overrides = {}) => ({
    observed: {
      wallet: 0,
      fetch: 0,
      sockets: 0,
      beacon: 0,
      cameraRequests: 0,
      privateOperations: ['init', 'status', 'listProfiles'],
      workers: [
        { url: 'http://127.0.0.1:4123/assets/vault.worker-Abc_123.js', type: 'module', terminated: 0, sent: [], replies: 1 },
        {
          url: 'http://127.0.0.1:4123/assets/decode.worker-XYZ_9.js',
          type: 'module',
          terminated: 1,
          sent: [{ keys: ['height', 'id', 'kind', 'pixels', 'width'], kind: 'decode', width: 100, height: 100, pixelBytes: 40_000 }],
          replies: 1,
        },
      ],
      policy: [],
    },
    localStorage: 0,
    sessionStorage: 0,
    caches: [],
    registrations: 0,
    tracks: ['ended'],
    href: 'http://127.0.0.1:4123/#/recovery',
    ...overrides,
  });
  const fakePage = snap => ({ evaluate: async () => snap });

  const okSnap = await noQrAuthority(fakePage(makeSnapshot()));
  assert.equal(okSnap.observed.workers.length, 2, `${tag}: clean snapshot passes noQrAuthority`);

  // allowTrustedActivity=true with unlock -> trusted activity -> lock!
  const trustedSnap = makeSnapshot();
  trustedSnap.observed.privateOperations = ['init', 'unlock', 'activity', 'lock'];
  trustedSnap.observed.workers[0].sent = [
    {
      keys: ['generation', 'operation', 'requestId', 'version'],
      operation: 'activity',
      version: 1,
      requestId: 1,
      generation: 0,
      activityInput: { trusted: true, dispatching: true, type: 'pointerdown' },
    },
  ];
  await assert.doesNotReject(
    () => noQrAuthority(fakePage(trustedSnap), { expectedPrivateOperations: ['unlock', 'lock'], allowTrustedActivity: true }),
    `${tag}: trusted activity between unlock and lock passes noQrAuthority`,
  );

  // Refusal matrix for noQrAuthority!
  for (const [label, mutate, opts] of [
    ['wallet-call', s => { s.observed.wallet = 1; }],
    ['fetch-call', s => { s.observed.fetch = 1; }],
    ['socket-call', s => { s.observed.sockets = 1; }],
    ['beacon-call', s => { s.observed.beacon = 1; }],
    ['localStorage-used', s => { s.localStorage = 1; }],
    ['sessionStorage-used', s => { s.sessionStorage = 1; }],
    ['caches-used', s => { s.caches = ['c1']; }],
    ['sw-registered', s => { s.registrations = 1; }],
    ['csp-violation', s => { s.observed.policy = ['connect-src']; }],
    ['unexpected-private-op', s => { s.observed.privateOperations.push('unlock'); }],
    ['classic-worker', s => { s.observed.workers[0].type = 'classic'; }],
    ['cross-origin-worker', s => { s.observed.workers[0].url = 'http://127.0.0.1:9999/assets/vault.worker-Abc.js'; }],
    ['unknown-worker-name', s => { s.observed.workers[0].url = 'http://127.0.0.1:4123/assets/evil.worker-Abc.js'; }],
    ['unterminated-decode-worker', s => { s.observed.workers[1].terminated = 0; }],
    ['oversized-decode-pixels', s => { s.observed.workers[1].sent[0].width = 1001; s.observed.workers[1].sent[0].height = 1001; s.observed.workers[1].sent[0].pixelBytes = 4_008_004; }],
    ['untrusted-activity', s => {
      s.observed.privateOperations = ['unlock', 'activity', 'lock'];
      s.observed.workers[0].sent = [{ keys: ['generation', 'operation', 'requestId', 'version'], operation: 'activity', version: 1, requestId: 1, generation: 0, activityInput: { trusted: false, dispatching: true, type: 'keydown' } }];
    }, { expectedPrivateOperations: ['unlock', 'lock'], allowTrustedActivity: true }],
    ['live-camera-track', s => { s.tracks = ['live']; }],
  ]) {
    const snap = makeSnapshot();
    mutate(snap);
    await assert.rejects(() => noQrAuthority(fakePage(snap), opts), assert.AssertionError, `${tag} noQrBad=${label}: rejected`);
  }
});

// ============================================================================
// TEST 6: scripts/lib/nostr-relay-fixture.mjs (NAK_PIN & verifyNak)
// ============================================================================
test('PBT: scripts/lib/nostr-relay-fixture.mjs NAK_PIN schema & verifyNak fail-closed guards', async () => {
  const seed = 0x11060001;
  const tag = `seed=0x${seed.toString(16)} tag=nostr-relay-fixture`;

  assert.equal(Object.isFrozen(NAK_PIN), true, `${tag}: NAK_PIN is frozen`);
  assert.equal(NAK_PIN.binary.platform, 'linux', `${tag}: NAK_PIN pins linux`);
  assert.equal(NAK_PIN.binary.arch, 'x64', `${tag}: NAK_PIN pins x64`);
  assert.match(NAK_PIN.binary.sha256, /^[0-9a-f]{64}$/, `${tag}: NAK_PIN pins 64-hex sha256`);

  await withTempDir('pbt-nak-', async base => {
    const fakeBin = join(base, 'fake-nak');
    await writeFile(fakeBin, '#!/bin/sh\necho wrong\n', { mode: 0o755 });
    await chmod(fakeBin, 0o755);

    await assert.rejects(() => verifyNak(undefined), /Set P2P_NAK to the absolute path/, `${tag}: undefined binary rejected`);
    await assert.rejects(() => verifyNak('relative/nak'), /Set P2P_NAK to the absolute path/, `${tag}: relative binary rejected`);
    await assert.rejects(() => verifyNak(base), /must name a regular file/, `${tag}: directory path rejected`);
    await assert.rejects(() => verifyNak(fakeBin), /does not match the release digest/, `${tag}: digest mismatch rejected before execFile`);

    // Platform & arch fail-closed checks (restored in try/finally)!
    const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    const origArch = Object.getOwnPropertyDescriptor(process, 'arch');
    try {
      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
      await assert.rejects(() => verifyNak(fakeBin), /Linux only/, `${tag}: non-linux platform rejected`);
      Object.defineProperty(process, 'platform', origPlatform);
      Object.defineProperty(process, 'arch', { value: 'arm64', configurable: true });
      await assert.rejects(() => verifyNak(fakeBin), /x64 only/, `${tag}: non-x64 arch rejected`);
    } finally {
      Object.defineProperty(process, 'platform', origPlatform);
      Object.defineProperty(process, 'arch', origArch);
    }
  });
});

// ============================================================================
// TEST 7: scripts/lib/chromium-path.mjs, is-main.mjs & verify-local-backup-browser.mjs
// ============================================================================
test('PBT: chromium-path, is-main entry detection & verify-local-backup-browser invariants', async () => {
  const seed = 0x11070001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=chromium-ismain-backup`;

  // 1. resolveChromiumPath!
  assert.equal(resolveChromiumPath({ P2P_CHROMIUM: '/custom/chrome' }), '/custom/chrome', `${tag}: P2P_CHROMIUM takes top precedence`);
  const fallbackChrome = resolveChromiumPath({});
  assert.equal(fallbackChrome === undefined || (typeof fallbackChrome === 'string' && fallbackChrome.startsWith('/')), true, `${tag}: empty env returns undefined or absolute executable path`);

  // 2. isMain: imported module returns false, query/hash returns false, direct & symlinked entry return true, -e/-p return false!
  const importedLibUrl = new URL('../../../scripts/lib/is-main.mjs', import.meta.url).href;
  assert.equal(isMain(importedLibUrl), false, `${tag}: imported library module is not main`);
  assert.equal(isMain(`${import.meta.url}?preload=1`), false, `${tag}: query-parameterized URL returns false`);
  assert.equal(isMain(`${import.meta.url}#frag`), false, `${tag}: hash-parameterized URL returns false`);
  assert.equal(isMain('not-a-valid-url'), false, `${tag}: invalid URL returns false cleanly`);

  await withTempDir('pbt-ismain-', async base => {
    const isMainUrl = new URL('../../../scripts/lib/is-main.mjs', import.meta.url).href;
    const entryScript = join(base, 'entry.mjs');
    const symEntry = join(base, 'entry-link.mjs');
    const helperScript = join(base, 'helper.mjs');
    await writeFile(helperScript, `import { isMain } from ${JSON.stringify(isMainUrl)};\nexport const helperIsMain = isMain(import.meta.url);\n`);
    await writeFile(
      entryScript,
      [
        `import { isMain } from ${JSON.stringify(isMainUrl)};`,
        `import { helperIsMain } from './helper.mjs';`,
        `console.log(JSON.stringify({ self: isMain(import.meta.url), withQuery: isMain(import.meta.url + '?q=1'), withHash: isMain(import.meta.url + '#h'), helper: helperIsMain }));`,
      ].join('\n'),
    );
    await symlink(entryScript, symEntry);

    for (const [label, target] of [['direct', entryScript], ['symlink', symEntry]]) {
      const r = spawnSync(process.execPath, [target], { cwd: base, encoding: 'utf8', timeout: 30_000 });
      assert.equal(r.status, 0, `${tag} isMain=${label}: exits 0: ${r.stderr}`);
      assert.deepEqual(
        JSON.parse(r.stdout),
        { self: true, withQuery: false, withHash: false, helper: false },
        `${tag} isMain=${label}: exact entry, query, hash, and imported helper verdicts`,
      );
    }

    // Eval mode (-e) with entryScript as argv[1] MUST still return false!
    const evalCode = `import { isMain } from ${JSON.stringify(isMainUrl)}; console.log(JSON.stringify(isMain(${JSON.stringify('file://' + entryScript)})));`;
    for (const flag of ['-e', '--eval']) {
      const rEval = spawnSync(process.execPath, ['--input-type=module', flag, evalCode, entryScript], { cwd: base, encoding: 'utf8', timeout: 30_000 });
      assert.equal(rEval.status, 0, `${tag} isMain=${flag}: exits 0: ${rEval.stderr}`);
      assert.equal(JSON.parse(rEval.stdout), false, `${tag} isMain=${flag}: eval mode never reports true even when argv[1] matches`);
    }
  });

  // 3. verifyLocalBackup (scripts/lib/verify-local-backup-browser.mjs)!
  const row = { profileId: randHex(rng, 16), revision: 7 };
  const backupBuf = Buffer.from(randBytes(rng, 64));
  const expectedDigest = sha256Hex(backupBuf);
  const passphrase = 'synthetic-passphrase-123';

  const makeBackupPage = ({ receiptText, digestText, fileAfter = '', passAfter = '' } = {}) => {
    const events = [];
    let fileVal = '';
    let passVal = '';
    const form = {
      getByLabel: (label, opts) => {
        events.push(`label:${label}:exact=${opts?.exact}`);
        if (label === 'Backup file to authenticate') {
          return {
            setInputFiles: async fileObj => {
              events.push(`setInputFiles:${fileObj.name}:${fileObj.mimeType}:${fileObj.buffer.length}`);
              fileVal = fileAfter;
            },
            inputValue: async () => fileVal,
          };
        }
        if (label === 'Passphrase for this backup file') {
          return {
            fill: async val => {
              events.push(`fill:${val.length}`);
              assert.equal(val, passphrase, `${tag}: fills exact passphrase`);
              passVal = passAfter;
            },
            inputValue: async () => passVal,
          };
        }
        throw new Error(`unexpected label ${label}`);
      },
      getByRole: (role, opts) => {
        events.push(`role:${role}:${opts?.name}:exact=${opts?.exact}`);
        return {
          click: async () => { events.push('click'); },
        };
      },
    };
    const page = {
      getByRole: (role, opts) => {
        events.push(`pageRole:${role}:${opts?.name}:exact=${opts?.exact}`);
        assert.equal(role, 'form', `${tag}: selects exact form role`);
        assert.equal(opts?.name, 'Authenticate a backup file against this profile', `${tag}: selects exact backup form name`);
        assert.equal(opts?.exact, true, `${tag}: exact form match`);
        return form;
      },
      getByTestId: id => {
        events.push(`testId:${id}`);
        assert.equal(id, 'local-backup-verification-result', `${tag}: reads exact verification result testid`);
        return {
          waitFor: async () => { events.push('receipt.waitFor'); },
          textContent: async () => receiptText ?? `Backup file authenticated against profile ${row.profileId}, revision ${row.revision}.`,
          locator: sel => {
            assert.equal(sel, 'code', `${tag}: reads digest from <code> element`);
            return { textContent: async () => digestText ?? expectedDigest };
          },
        };
      },
    };
    return { page, events };
  };

  const okBackup = makeBackupPage();
  await verifyLocalBackup(okBackup.page, row, backupBuf, passphrase);
  assert.deepEqual(
    okBackup.events,
    [
      'pageRole:form:Authenticate a backup file against this profile:exact=true',
      'label:Backup file to authenticate:exact=true',
      'label:Passphrase for this backup file:exact=true',
      `setInputFiles:local-check.backup:application/octet-stream:${backupBuf.length}`,
      `fill:${passphrase.length}`,
      'role:button:Verify this backup file:exact=true',
      'click',
      'testId:local-backup-verification-result',
      'receipt.waitFor',
    ],
    `${tag}: verifyLocalBackup executes exact ordered UI verification flow`,
  );

  for (const [label, opts] of [
    ['wrong-profile-receipt', { receiptText: `Backup file authenticated against profile ${'0'.repeat(32)}, revision ${row.revision}.` }],
    ['wrong-revision-receipt', { receiptText: `Backup file authenticated against profile ${row.profileId}, revision 99.` }],
    ['wrong-sha256-digest', { digestText: 'f'.repeat(64) }],
    ['uncleared-file-input', { fileAfter: 'C:\\fakepath\\local-check.backup' }],
    ['uncleared-passphrase-input', { passAfter: passphrase }],
  ]) {
    const badBackup = makeBackupPage(opts);
    await assert.rejects(() => verifyLocalBackup(badBackup.page, row, backupBuf, passphrase), assert.AssertionError, `${tag} backupBad=${label}: throws AssertionError`);
  }
});
