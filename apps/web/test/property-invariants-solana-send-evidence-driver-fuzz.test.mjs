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
import { createECDH, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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
import { findAta, findProgramAddress } from '../../../contracts/solana/vectors/derive.mjs';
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
import { SolanaFailure } from '../../../packages/chain-solana/src/codec.ts';
import { createSolanaEscrowClient } from '../../../packages/chain-solana/src/compose.ts';
import { bindTrade } from '../../../packages/chain-solana/src/bind.ts';
import { parseLegacyMessage } from '../../../packages/chain-solana/src/message.ts';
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

  // Capture REAL cryptographically signed sendMarked intents + wireBase64 from SolanaEscrowClient!
  async function captureRealSend(kind, targetTerms = terms, seqStart = 10) {
    const targetBinding = bindingOf(targetTerms);
    const cluster = makeCluster(targetTerms, { absent: kind === 'fund' });
    if (kind === 'refund') {
      const delta = Number(targetTerms.escrowExpirySeconds) - cluster.time + 120;
      cluster.advance(1, Math.max(1, delta));
    } else if (kind === 'payout') {
      cluster.setEscrow({ state: 1, paid: 0 });
    }
    const journalFake = makeJournal({ profileId });
    const walletFake = makeWallet([SOL_SELLER, SOL_BUYER]);
    let seq = seqStart;
    let now = 2_000;
    let capturedWire = null;
    let capturedRecords = null;
    const sendRpc = {
      async sendTransaction(wireBase64) {
        capturedWire = wireBase64;
        capturedRecords = journalFake.records(targetBinding);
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
      const bound = client.bind(targetBinding, targetTerms);
      assert.equal(bound.ok, true, `${tag} cap=${kind}: client.bind succeeds`);
      const role = kind === 'payout' ? 'buyer' : 'seller';
      const sess = await client.connect(bound.value, role);
      assert.equal(sess.ok, true, `${tag} cap=${kind}: ${role} connects`);
      const submitted = kind === 'fund'
        ? await client.fund(bound.value, sess.value)
        : kind === 'release'
          ? await client.release(bound.value, sess.value)
          : kind === 'refund'
            ? await client.refund(bound.value, sess.value)
            : await client.payout(bound.value, sess.value);
      assert.equal(submitted.ok, true, `${tag} cap=${kind}: real client.${kind} succeeds`);
      return { wireBase64: capturedWire, marker: capturedRecords[0] };
    } finally {
      client.dispose();
    }
  }

  const fundCap = await captureRealSend('fund', terms, 10);
  const releaseCap = await captureRealSend('release', terms, 50);
  const refundCap = await captureRealSend('refund', terms, 90);
  const payoutCap = await captureRealSend('payout', terms, 130);

  // Alternate trade with SAME seller & sellerNonce (identical escrow PDA & feePayer) but different amountBaseUnits
  // for an unshadowed M1-55 kill on verifyIntentForTrade(marker, trade)!
  const alteredTerms = makeTerms('native', {
    seller: SOL_SELLER.address,
    buyer: SOL_BUYER.address,
    sellerNonce: terms.sellerNonce,
    amountBaseUnits: '999999999',
  });
  const alteredFundCap = await captureRealSend('fund', alteredTerms, 170);
  assert.equal(alteredFundCap.marker.escrow, fundCap.marker.escrow, `${tag}: altered trade derives identical escrow PDA`);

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

  // 1. readSolanaVaultRecords: v1 journal, v2 journal, recovery trade doc (seller & buyer), 32-record max boundary, ignoring unrelated kinds!
  const locator = 'p2p-offramp/solana/vault-journal/v1';
  const expectedJournalId = sha256Hex(JSON.stringify([locator, binding.chain, binding.networkId, binding.deploymentId, binding.tradeId])).slice(0, 32);
  const expectedDocId = sha256Hex(`p2p-offramp/solana-local-recovery/v1\0${recoveryDoc.termsHash}`).slice(0, 32);

  const makeDroppedIntent = idx => ({
    ...releaseCap.marker,
    state: 'dropped',
    intentId: `A${String(idx).padStart(2, '0')}${releaseCap.marker.intentId.slice(3)}`,
  });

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
  const buyerDocRec = {
    ...docRec,
    payload: b64urlJson({
      format: 'p2p-offramp/solana-local-recovery/v1',
      document: recoveryDoc,
      originProfileId: profileId,
      role: 'buyer',
    }),
  };
  const ignoredPrefRec = { kind: 'preference', schemaVersion: 1, id: '1'.repeat(32), payload: 'not-even-read' };

  const parsedV1 = readSolanaVaultRecords({ records: [ignoredPrefRec, v1JournalRec, docRec] });
  assert.equal(parsedV1.intents.length, 1, `${tag}: v1 vault snapshot parses 1 intent`);
  assert.equal(parsedV1.intents[0].intentId, releaseCap.marker.intentId, `${tag}: v1 intentId preserved`);
  assert.equal(parsedV1.documents.length, 1, `${tag}: v1 vault snapshot parses 1 recovery document`);
  assert.equal(parsedV1.documents[0].role, 'seller', `${tag}: recovery document role preserved`);
  assert.equal(parsedV1.documents[0].originProfileId, profileId, `${tag}: recovery document originProfileId preserved`);

  // Buyer role + exact 32-record v1 cap (31 terminal + 1 open) MUST pass!
  const dropped31 = Array.from({ length: 31 }, (_, i) => makeDroppedIntent(i));
  const openLast = { ...releaseCap.marker, intentId: `z99${releaseCap.marker.intentId.slice(3)}` };
  const parsedV1Max32 = readSolanaVaultRecords({
    records: [
      { ...v1JournalRec, payload: b64urlJson({ format: locator, binding, revision: 32, records: [...dropped31, openLast] }) },
      buyerDocRec,
    ],
  });
  assert.equal(parsedV1Max32.intents.length, 32, `${tag}: exact 32 v1 journal records (31 dropped + 1 open) accepted`);
  assert.equal(parsedV1Max32.documents[0].role, 'buyer', `${tag}: recovery document buyer role accepted`);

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
  assert.equal(browserParsed.proposals[0].value.originProfileId, profileId, `${tag}: separated proposal preserves originProfileId`);
  assert.equal(Object.isFrozen(browserParsed.proposals[0].record), true, `${tag}: retained proposal record is frozen`);

  // readSolanaVaultRecords unshadowed refusal matrix with exact expected error classes!
  const secondIntentHigher = {
    ...releaseCap.marker,
    intentId: 'z' + releaseCap.marker.intentId.slice(1),
  };
  const secondIntentLower = {
    ...releaseCap.marker,
    intentId: '0' + releaseCap.marker.intentId.slice(1),
  };
  const dropped33 = Array.from({ length: 33 }, (_, i) => makeDroppedIntent(i));
  const badBinding = { ...binding, tradeId: randHex(rng, 32) };
  const expectedBadBindingId = sha256Hex(JSON.stringify([locator, badBinding.chain, badBinding.networkId, badBinding.deploymentId, badBinding.tradeId])).slice(0, 32);
  const wrongDocFormatId = sha256Hex(`wrong\0${recoveryDoc.termsHash}`).slice(0, 32);

  for (const [label, recs, expectedErr] of [
    ['bad-schemaVersion-3', [{ ...v1JournalRec, schemaVersion: 3 }], assert.AssertionError],
    ['extra-journal-row-key', [{ ...v1JournalRec, extra: 1 }], SolanaFailure],
    ['extra-v1-payload-key', [{ ...v1JournalRec, payload: b64urlJson({ format: locator, binding, revision: 1, records: [releaseCap.marker], extra: 1 }) }], SolanaFailure],
    ['extra-v2-payload-key', [{ ...v2JournalRec, payload: b64urlJson({ format: SOLANA_VAULT_JOURNAL_FORMAT_V2, binding, revision: 2, entries: [{ generation: 2, intent: releaseCap.marker, replaces: null }], extra: 1 }) }], SolanaFailure],
    ['wrong-v1-format', [{ ...v1JournalRec, payload: b64urlJson({ format: SOLANA_VAULT_JOURNAL_FORMAT_V2, binding, revision: 1, records: [releaseCap.marker] }) }], assert.AssertionError],
    ['wrong-v2-format', [{ ...v2JournalRec, payload: b64urlJson({ format: locator, binding, revision: 2, entries: [] }) }], assert.AssertionError],
    ['wrong-journal-id', [{ ...v1JournalRec, id: 'f'.repeat(32) }], assert.AssertionError],
    ['v2-generation-exceeds-revision', [{ ...v2JournalRec, payload: b64urlJson({ format: SOLANA_VAULT_JOURNAL_FORMAT_V2, binding, revision: 1, entries: [{ generation: 2, intent: releaseCap.marker, replaces: null }] }) }], SolanaFailure],
    ['non-array-v1-records', [{ ...v1JournalRec, payload: b64urlJson({ format: locator, binding, revision: 1, records: {} }) }], assert.AssertionError],
    ['empty-v1-records', [{ ...v1JournalRec, payload: b64urlJson({ format: locator, binding, revision: 1, records: [] }) }], assert.AssertionError],
    ['v1-records-33-over-cap', [{ ...v1JournalRec, payload: b64urlJson({ format: locator, binding, revision: 33, records: dropped33 }) }], assert.AssertionError],
    ['revision-below-len', [{ ...v1JournalRec, payload: b64urlJson({ format: locator, binding, revision: 0, records: [releaseCap.marker] }) }], assert.AssertionError],
    // Unshadowed M1-11: string '2' passes parseStrictJsonBytes and JS ('2' >= 1) is true; ONLY Number.isSafeInteger rejects!
    ['revision-non-safe-int', [{ ...v1JournalRec, payload: b64urlJson({ format: locator, binding, revision: '2', records: [releaseCap.marker] }) }], assert.AssertionError],
    // Unshadowed M1-13: 3 terminal dropped intents [d0, d2, d1] have open=0 so L41 passes; ONLY L40 (strict > and previous update) rejects!
    ['unsorted-v1-dropped-intentIds', [{ ...v1JournalRec, payload: b64urlJson({ format: locator, binding, revision: 3, records: [dropped33[0], dropped33[2], dropped33[1]] }) }], assert.AssertionError],
    ['two-open-v1-intents', [{ ...v1JournalRec, payload: b64urlJson({ format: locator, binding, revision: 2, records: [secondIntentLower, secondIntentHigher] }) }], assert.AssertionError],
    ['mismatched-intent-binding', [{ kind: 'journal', schemaVersion: 1, id: expectedBadBindingId, payload: b64urlJson({ format: locator, binding: badBinding, revision: 1, records: [releaseCap.marker] }) }], assert.AssertionError],
    ['duplicate-intentId-across-rows', [v1JournalRec, v2JournalRec], assert.AssertionError],
    ['doc-bad-schemaVersion', [{ ...docRec, schemaVersion: 2 }], assert.AssertionError],
    // Unshadowed M1-16: recompute record.id for 'wrong\0' + termsHash so L49 would pass if L46 format check were removed!
    ['doc-bad-format', [{ ...docRec, id: wrongDocFormatId, payload: b64urlJson({ format: 'wrong', document: recoveryDoc, originProfileId: profileId, role: 'seller' }) }], assert.AssertionError],
    ['doc-wrong-id', [{ ...docRec, id: 'e'.repeat(32) }], assert.AssertionError],
    ['doc-bad-profileId', [{ ...docRec, payload: b64urlJson({ format: 'p2p-offramp/solana-local-recovery/v1', document: recoveryDoc, originProfileId: 'NOT_HEX', role: 'seller' }) }], assert.AssertionError],
    ['doc-bad-role', [{ ...docRec, payload: b64urlJson({ format: 'p2p-offramp/solana-local-recovery/v1', document: recoveryDoc, originProfileId: profileId, role: 'arbiter' }) }], assert.AssertionError],
  ]) {
    assert.throws(() => readSolanaVaultRecords({ records: recs }), expectedErr, `${tag} vaultBad=${label}: throws ${expectedErr.name}`);
  }

  // 2. assertSolanaSendMarked: real OpenSSL Ed25519 physical wire proof (release, refund, payout), exact 1232 boundary & refusal matrix!
  const seenExits = new Set();
  const exitProof = assertSolanaSendMarked([releaseCap.marker], releaseCap.wireBase64, profileId, pins, seenExits);
  const releaseWireRaw = Buffer.from(releaseCap.wireBase64, 'base64');
  assert.equal(exitProof.intentId, releaseCap.marker.intentId, `${tag}: exit proof returns exact intentId`);
  assert.equal(exitProof.tradeId, binding.tradeId, `${tag}: exit proof returns exact tradeId`);
  assert.equal(exitProof.action, 'release', `${tag}: exit proof returns action=release`);
  assert.equal(exitProof.profileId, profileId, `${tag}: exit proof binds profileId`);
  assert.equal(exitProof.originProfileId, profileId, `${tag}: exit proof binds originProfileId`);
  assert.equal(exitProof.durableState, 'sendMarked', `${tag}: exit proof binds durableState=sendMarked`);
  assert.equal(exitProof.sendMarkedAt, releaseCap.marker.sendMarkedAt, `${tag}: exit proof binds sendMarkedAt`);
  assert.equal(exitProof.messageSha256, sha256Hex(releaseWireRaw.subarray(65)), `${tag}: exit proof computes exact messageSha256`);
  assert.equal(exitProof.replacementOf, releaseCap.marker.replacementOf, `${tag}: exit proof binds replacementOf`);
  assert.equal(seenExits.has(exitProof.signature), true, `${tag}: seenSignatures records physical signature`);

  // Verify refund & payout actions are also accepted on the exit oracle!
  const refundProof = assertSolanaSendMarked([refundCap.marker], refundCap.wireBase64, profileId, pins, new Set());
  assert.equal(refundProof.action, 'refund', `${tag}: exit oracle accepts refund action`);
  const payoutProof = assertSolanaSendMarked([payoutCap.marker], payoutCap.wireBase64, profileId, pins, new Set());
  assert.equal(payoutProof.action, 'payout', `${tag}: exit oracle accepts payout action`);

  // Second send of same physical wire MUST fail (no retries or resends)!
  assert.throws(
    () => assertSolanaSendMarked([releaseCap.marker], releaseCap.wireBase64, profileId, pins, seenExits),
    { name: 'AssertionError', message: /one physical attempt per signed transaction/ },
    `${tag}: duplicate physical signature rejected on second assertSolanaSendMarked`,
  );

  // Build exact 1,232-byte (PASS) and 1,233-byte (FAIL at L77 wire.length <= 1232) validly Ed25519-signed legacy wires!
  // Both base64-encode to exact 1,644 chars so L75 (<= 1644) passes and ONLY L77 distinguishes 1232 vs 1233 (M1-25)!
  const buildSizedSignedWire = (baseMarker, targetWireBytes) => {
    const targetMsgBytes = targetWireBytes - 65;
    const probe = compileLegacyMessage(SOL_SELLER.address, [{ programId: SUPPORT_PROGRAM, keys: [], data: new Uint8Array(200) }], baseMarker.blockhash);
    const overhead = probe.message.length - 200;
    const compiledMsg = compileLegacyMessage(
      SOL_SELLER.address,
      [{ programId: SUPPORT_PROGRAM, keys: [], data: new Uint8Array(targetMsgBytes - overhead) }],
      baseMarker.blockhash,
    ).message;
    assert.equal(compiledMsg.length, targetMsgBytes, `${tag}: sized legacy message is exact ${targetMsgBytes} bytes`);
    const sig = ed25519.sign(compiledMsg, SOL_SELLER.seed);
    const wire = concat([1], sig, compiledMsg);
    assert.equal(wire.length, targetWireBytes, `${tag}: sized wire is exact ${targetWireBytes} bytes`);
    const wireB64 = Buffer.from(wire).toString('base64');
    assert.equal(wireB64.length, 1644, `${tag}: sized wire base64 length is exact 1644`);
    const marker = {
      ...baseMarker,
      message: Buffer.from(compiledMsg).toString('base64'),
      signature: base58Encode(sig),
    };
    return { wireB64, marker };
  };
  const exitWire1232 = buildSizedSignedWire(releaseCap.marker, 1232);
  const exitWire1233 = buildSizedSignedWire(releaseCap.marker, 1233);
  const proof1232 = assertSolanaSendMarked([exitWire1232.marker], exitWire1232.wireB64, profileId, pins, new Set());
  assert.equal(proof1232.signature, exitWire1232.marker.signature, `${tag}: exact 1232-byte legacy wire accepted`);

  // Tamper wire & marker refusal matrix for assertSolanaSendMarked!
  // Note on defense-in-depth (L3): L86 (sendMarkedAt bounds) & L90 (OpenSSL Ed25519) backstop parseSolanaIntent (L161/L168),
  // which throws SolanaFailure first on forged signatures or out-of-order timestamps; we assert exact error classes below.
  const wireTwoSigs = Buffer.from(releaseWireRaw);
  wireTwoSigs[0] = 2;
  const wireBadSigByte = Buffer.from(releaseWireRaw);
  wireBadSigByte[1] ^= 0x01;
  const wireBadMsgByte = Buffer.from(releaseWireRaw);
  wireBadMsgByte[65] ^= 0x01;
  const wireShort = Buffer.alloc(100, 1);

  for (const [label, intentsArg, wireArg, profArg, pinsArg, expectedErr] of [
    ['non-string-wire', [releaseCap.marker], 123, profileId, pins, assert.AssertionError],
    ['oversized-wire-str', [releaseCap.marker], 'A'.repeat(1645), profileId, pins, assert.AssertionError],
    ['non-canonical-b64', [releaseCap.marker], releaseCap.wireBase64 + ' ', profileId, pins, assert.AssertionError],
    ['wire-len-1233-unshadowed', [exitWire1233.marker], exitWire1233.wireB64, profileId, pins, assert.AssertionError],
    ['short-wire-100', [releaseCap.marker], wireShort.toString('base64'), profileId, pins, assert.AssertionError],
    ['two-signatures-byte', [releaseCap.marker], wireTwoSigs.toString('base64'), profileId, pins, { name: 'AssertionError', message: /one legacy signature/ }],
    ['state-sent-refused', [{ ...releaseCap.marker, state: 'sent' }], releaseCap.wireBase64, profileId, pins, { name: 'AssertionError', message: /exactly one durable marker/ }],
    ['state-unknown-refused', [{ ...releaseCap.marker, state: 'unknown' }], releaseCap.wireBase64, profileId, pins, { name: 'AssertionError', message: /exactly one durable marker/ }],
    ['wire-msg-mismatch', [releaseCap.marker], wireBadMsgByte.toString('base64'), profileId, pins, { name: 'AssertionError', message: /exactly one durable marker/ }],
    ['no-matching-marker', [], releaseCap.wireBase64, profileId, pins, { name: 'AssertionError', message: /exactly one durable marker/ }],
    ['two-matching-markers', [releaseCap.marker, releaseCap.marker], releaseCap.wireBase64, profileId, pins, { name: 'AssertionError', message: /exactly one durable marker/ }],
    ['wrong-profile', [releaseCap.marker], releaseCap.wireBase64, otherProfileId, pins, { name: 'AssertionError', message: /current profile owns/ }],
    ['wrong-genesis-pin', [releaseCap.marker], releaseCap.wireBase64, profileId, { ...pins, genesisHash: base58Encode(randBytes(rng, 32)) }, assert.AssertionError],
    ['wrong-program-pin', [releaseCap.marker], releaseCap.wireBase64, profileId, { ...pins, programId: base58Encode(randBytes(rng, 32)) }, assert.AssertionError],
    ['wrong-programData-pin', [releaseCap.marker], releaseCap.wireBase64, profileId, { ...pins, programDataSha256: randHex(rng, 32) }, assert.AssertionError],
    ['fund-action-refused-on-exit-oracle', [fundCap.marker], fundCap.wireBase64, profileId, pins, { name: 'AssertionError', message: /browser never funds/ }],
    ['forged-wire-signature-defense-in-depth', [{ ...releaseCap.marker, signature: base58Encode(wireBadSigByte.subarray(1, 65)) }], wireBadSigByte.toString('base64'), profileId, pins, SolanaFailure],
    ['bad-sendMarkedAt-order-defense-in-depth', [{ ...releaseCap.marker, sendMarkedAt: releaseCap.marker.createdAt - 1 }], releaseCap.wireBase64, profileId, pins, SolanaFailure],
  ]) {
    const freshSeen = new Set();
    assert.throws(
      () => assertSolanaSendMarked(intentsArg, wireArg, profArg, pinsArg, freshSeen),
      expectedErr,
      `${tag} exitBad=${label}: throws on invalid exit wire/marker`,
    );
    assert.equal(freshSeen.size, 0, `${tag} exitBad=${label}: refused send never consumes seenSignatures slot`);
  }

  // 3. assertSolanaFundingSendMarked: real Ed25519 + retained proposal + config pin verification + unshadowed refusal matrix!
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
  const fundWireRaw = Buffer.from(fundCap.wireBase64, 'base64');
  assert.equal(fundProof.intentId, fundCap.marker.intentId, `${tag}: funding proof returns exact intentId`);
  assert.equal(fundProof.tradeId, binding.tradeId, `${tag}: funding proof returns exact tradeId`);
  assert.equal(fundProof.action, 'fund', `${tag}: funding proof returns action=fund`);
  assert.equal(fundProof.originProfileId, profileId, `${tag}: funding proof binds originProfileId`);
  assert.equal(fundProof.durableState, 'sendMarked', `${tag}: funding proof binds durableState=sendMarked`);
  assert.equal(fundProof.sendMarkedAt, fundCap.marker.sendMarkedAt, `${tag}: funding proof binds sendMarkedAt`);
  assert.equal(fundProof.messageSha256, sha256Hex(fundWireRaw.subarray(65)), `${tag}: funding proof computes exact messageSha256`);
  assert.equal(fundProof.proposalId, proposalCreated.record.id, `${tag}: funding proof binds proposalId`);
  assert.equal(fundProof.proposalOriginProfileId, profileId, `${tag}: funding proof binds proposalOriginProfileId`);
  assert.equal(seenFunding.has(fundProof.signature), true, `${tag}: seenFunding records physical funding signature`);

  // Replay funding wire rejected!
  await assert.rejects(
    () => assertSolanaFundingSendMarked([fundCap.marker], [{ record: proposalCreated.record }], fundCap.wireBase64, profileId, pins, installedConfig, seenFunding),
    { name: 'AssertionError', message: /one physical attempt per signed transaction/ },
    `${tag}: duplicate funding physical wire rejected`,
  );

  // Unshadowed refusal matrix for assertSolanaFundingSendMarked!
  // Keeping config.registry untouched when mutating config.network/deployments/assets ensures ONLY L120-L129 AssertionErrors fail!
  const fundWireTwoSigs = Buffer.from(fundWireRaw);
  fundWireTwoSigs[0] = 2;
  const fundWire1233 = buildSizedSignedWire(fundCap.marker, 1233);
  const otherBase58Key = base58Encode(randBytes(rng, 32));
  const otherHash64 = randHex(rng, 32);
  const cfgWithNetwork = netOverrides => ({
    ...installedConfig,
    network: { ...installedConfig.network, ...netOverrides },
  });
  const cfgWithDep = depOverrides => cfgWithNetwork({
    deployments: [{ ...installedConfig.network.deployments[0], ...depOverrides }],
  });
  const cfgWithRuntime = rtOverrides => cfgWithDep({
    runtime: { ...installedConfig.network.deployments[0].runtime, ...rtOverrides },
  });
  const cfgWithAsset = assetOverrides => cfgWithNetwork({
    assets: [{ ...installedConfig.network.assets[0], ...assetOverrides }],
  });

  for (const [label, intentsArg, propsArg, wireArg, profArg, pinsArg, cfgArg, expectedErr] of [
    ['non-string-wire', [fundCap.marker], [{ record: proposalCreated.record }], 123, profileId, pins, installedConfig, assert.AssertionError],
    ['oversized-wire-str', [fundCap.marker], [{ record: proposalCreated.record }], 'A'.repeat(1645), profileId, pins, installedConfig, assert.AssertionError],
    ['non-canonical-b64', [fundCap.marker], [{ record: proposalCreated.record }], fundCap.wireBase64 + ' ', profileId, pins, installedConfig, assert.AssertionError],
    ['wire-len-1233', [fundWire1233.marker], [{ record: proposalCreated.record }], fundWire1233.wireB64, profileId, pins, installedConfig, assert.AssertionError],
    ['two-signatures-byte', [fundCap.marker], [{ record: proposalCreated.record }], fundWireTwoSigs.toString('base64'), profileId, pins, installedConfig, { name: 'AssertionError', message: /one legacy signature/ }],
    ['state-sent', [{ ...fundCap.marker, state: 'sent' }], [{ record: proposalCreated.record }], fundCap.wireBase64, profileId, pins, installedConfig, { name: 'AssertionError', message: /exactly one durable marker/ }],
    ['state-unknown', [{ ...fundCap.marker, state: 'unknown' }], [{ record: proposalCreated.record }], fundCap.wireBase64, profileId, pins, installedConfig, { name: 'AssertionError', message: /exactly one durable marker/ }],
    // Unshadowed M1-44: BOTH marker.originProfileId and profileId set to 32 zeros so L109 matches and ONLY L108 rejects!
    ['zero-profile-id-unshadowed', [{ ...fundCap.marker, originProfileId: '0'.repeat(32) }], [{ record: proposalCreated.record }], fundCap.wireBase64, '0'.repeat(32), pins, installedConfig, assert.AssertionError],
    ['wrong-profile-id', [fundCap.marker], [{ record: proposalCreated.record }], fundCap.wireBase64, otherProfileId, pins, installedConfig, { name: 'AssertionError', message: /current profile owns/ }],
    // Unshadowed M1-46/M1-47: mutate marker pins while keeping pins+config consistent; asserting AssertionError separates L110-L111 from L132 SolanaFailure!
    ['marker-wrong-genesis', [{ ...fundCap.marker, genesisHash: otherBase58Key }], [{ record: proposalCreated.record }], fundCap.wireBase64, profileId, pins, installedConfig, assert.AssertionError],
    ['marker-wrong-programId', [{ ...fundCap.marker, programId: otherBase58Key }], [{ record: proposalCreated.record }], fundCap.wireBase64, profileId, pins, installedConfig, assert.AssertionError],
    ['marker-wrong-programDataSha256', [{ ...fundCap.marker, programDataSha256: otherHash64 }], [{ record: proposalCreated.record }], fundCap.wireBase64, profileId, pins, installedConfig, assert.AssertionError],
    ['exit-marker-in-funding-oracle', [releaseCap.marker], [{ record: proposalCreated.record }], releaseCap.wireBase64, profileId, pins, installedConfig, assert.AssertionError],
    ['missing-proposal', [fundCap.marker], [], fundCap.wireBase64, profileId, pins, installedConfig, { name: 'AssertionError', message: /one saved proposal matches/ }],
    ['duplicate-proposals', [fundCap.marker], [{ record: proposalCreated.record }, { record: proposalCreated.record }], fundCap.wireBase64, profileId, pins, installedConfig, { name: 'AssertionError', message: /one saved proposal matches/ }],
    ['releaseEnabled-nonzero', [fundCap.marker], [{ record: proposalCreated.record }], fundCap.wireBase64, profileId, pins, { ...installedConfig, ReleaseEnabled: 1 }, assert.AssertionError],
    ['config-env-mainnet', [fundCap.marker], [{ record: proposalCreated.record }], fundCap.wireBase64, profileId, pins, cfgWithNetwork({ environment: 'mainnet' }), assert.AssertionError],
    ['config-wrong-chain', [fundCap.marker], [{ record: proposalCreated.record }], fundCap.wireBase64, profileId, pins, cfgWithNetwork({ chain: 'evm' }), assert.AssertionError],
    ['config-wrong-genesisHash', [fundCap.marker], [{ record: proposalCreated.record }], fundCap.wireBase64, profileId, pins, cfgWithNetwork({ genesisHash: otherBase58Key }), assert.AssertionError],
    ['config-wrong-deployment-address', [fundCap.marker], [{ record: proposalCreated.record }], fundCap.wireBase64, profileId, pins, cfgWithDep({ address: otherBase58Key }), assert.AssertionError],
    ['config-wrong-runtime-kind', [fundCap.marker], [{ record: proposalCreated.record }], fundCap.wireBase64, profileId, pins, cfgWithRuntime({ kind: 'evm-code' }), assert.AssertionError],
    ['config-wrong-programDataSha256', [fundCap.marker], [{ record: proposalCreated.record }], fundCap.wireBase64, profileId, pins, cfgWithRuntime({ programDataSha256: otherHash64 }), assert.AssertionError],
    ['config-wrong-upgradeAuth', [fundCap.marker], [{ record: proposalCreated.record }], fundCap.wireBase64, profileId, pins, cfgWithRuntime({ upgradeAuthority: SOL_SELLER.address }), assert.AssertionError],
    ['config-wrong-network-id', [fundCap.marker], [{ record: proposalCreated.record }], fundCap.wireBase64, profileId, pins, cfgWithNetwork({ id: 'other-solana-net' }), assert.AssertionError],
    ['config-wrong-deployment-id', [fundCap.marker], [{ record: proposalCreated.record }], fundCap.wireBase64, profileId, pins, cfgWithDep({ id: 'other-solana-dep' }), assert.AssertionError],
    ['config-wrong-rpcUrl', [fundCap.marker], [{ record: proposalCreated.record }], fundCap.wireBase64, profileId, pins, { ...installedConfig, rpcUrl: 'http://127.0.0.1:9999/' }, assert.AssertionError],
    ['config-wrong-asset-kind', [fundCap.marker], [{ record: proposalCreated.record }], fundCap.wireBase64, profileId, pins, cfgWithAsset({ kind: 'spl' }), assert.AssertionError],
    ['config-wrong-asset-address', [fundCap.marker], [{ record: proposalCreated.record }], fundCap.wireBase64, profileId, pins, cfgWithAsset({ address: SUPPORT_PROGRAM }), assert.AssertionError],
    ['config-wrong-asset-decimals', [fundCap.marker], [{ record: proposalCreated.record }], fundCap.wireBase64, profileId, pins, cfgWithAsset({ decimals: 6 }), assert.AssertionError],
    // Unshadowed M1-55: genuine seller-signed fund wire for altered amountBaseUnits with SAME escrow PDA & overwritten binding ->
    // passes L100-L131 and L135 OpenSSL Ed25519; fails ONLY at L132 verifyIntentForTrade(marker, trade)!
    ['mismatched-terms-verifyIntentForTrade-unshadowed', [{ ...alteredFundCap.marker, binding }], [{ record: proposalCreated.record }], alteredFundCap.wireBase64, profileId, pins, installedConfig, SolanaFailure],
  ]) {
    const freshSeen = new Set();
    await assert.rejects(
      () => assertSolanaFundingSendMarked(intentsArg, propsArg, wireArg, profArg, pinsArg, cfgArg, freshSeen),
      expectedErr,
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
  assert.equal(equalBytes(Uint8Array.of(1, 2), Uint8Array.of(1)), false, `${tag}: equalBytes detects longer left array`);
  assert.equal(equalBytes(Uint8Array.of(1), Uint8Array.of(1, 2)), false, `${tag}: equalBytes detects longer right array`);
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
  assert.throws(() => keypairFromSeed(new Uint8Array(33)), /seed must be 32 bytes/, `${tag}: 33-byte seed rejected`);

  await withTempDir('pbt-sol-driver-', async base => {
    const kpPath = join(base, 'kp.json');
    writeKeypairFile(kpPath, kp1);
    const st = await stat(kpPath);
    assert.equal(st.mode & 0o777, 0o600, `${tag}: writeKeypairFile sets mode 0o600`);
    const loaded = loadKeypairFile(kpPath);
    assert.equal(loaded.address, kp1.address, `${tag}: loadKeypairFile round-trips address`);
    assert.equal(equalBytes(loaded.seed, kp1.seed), true, `${tag}: loadKeypairFile round-trips seed`);

    for (const [label, body] of [
      ['short-array', [1, 2, 3]],
      ['overlong-65', new Array(65).fill(0)],
      ['non-array-obj', { len: 64 }],
    ]) {
      const badPath = join(base, `bad-${label}.json`);
      await writeFile(badPath, JSON.stringify(body));
      assert.throws(() => loadKeypairFile(badPath), /expected a 64-byte array/, `${tag} kpFile=${label}: rejected`);
    }

    const badPubPath = join(base, 'bad-pub.json');
    await writeFile(badPubPath, JSON.stringify([...kp1.seed, ...kp2.publicKey]));
    assert.throws(() => loadKeypairFile(badPubPath), /public key mismatch/, `${tag}: mismatched pubkey file rejected`);
  });

  // 3. compileLegacyMessage & signTransaction: duplicate-account OR-merge, exact parseLegacyMessage order, 255/256 & 1232/1233 boundaries!
  const blockhash = base58Encode(randBytes(rng, 32));
  const dupSigner = keypairFromSeed(randBytes(rng, 32));
  const extraSigner = keypairFromSeed(randBytes(rng, 32));
  const roAcc = keypairFromSeed(randBytes(rng, 32)).address;
  const rwAcc = keypairFromSeed(randBytes(rng, 32)).address;
  const ix = {
    programId: PROGRAM_ID,
    keys: [
      meta(roAcc, false, false),
      meta(extraSigner.address, true, false),
      meta(rwAcc, false, true),
      meta(rwAcc, false, false), // duplicate: writable MUST stay true via OR-merge!
      meta(dupSigner.address, true, false),
      meta(dupSigner.address, false, true), // duplicate: signer|writable MUST OR-merge to (true, true)!
      meta(kp1.address, false, false), // feePayer MUST stay (true, true) at index 0!
    ],
    data: Uint8Array.of(9, 8, 7),
  };
  const compiled = compileLegacyMessage(kp1.address, [ix], blockhash);
  assert.deepEqual(
    compiled.signers,
    [kp1.address, dupSigner.address, extraSigner.address],
    `${tag}: signers ranked feePayer then rw-signer (OR-merged) then ro-signer`,
  );
  const parsedMsg = parseLegacyMessage(compiled.message);
  assert.deepEqual(
    parsedMsg.header,
    { numRequiredSignatures: 3, numReadonlySigned: 1, numReadonlyUnsigned: 2 },
    `${tag}: parsed legacy header matches exact signer/readonly counts`,
  );
  assert.deepEqual(
    parsedMsg.accountKeys,
    [kp1.address, dupSigner.address, extraSigner.address, rwAcc, roAcc, PROGRAM_ID],
    `${tag}: parsed accountKeys preserve canonical rank order after OR-merge`,
  );
  assert.equal(parsedMsg.recentBlockhash, blockhash, `${tag}: parsed recentBlockhash exact`);
  assert.equal(parsedMsg.instructions.length, 1, `${tag}: parsed instruction count === 1`);
  assert.equal(parsedMsg.instructions[0].programIdIndex, 5, `${tag}: programIdIndex points to PROGRAM_ID`);
  assert.deepEqual(parsedMsg.instructions[0].accounts, [4, 2, 3, 3, 1, 1, 0], `${tag}: instruction accounts indexes exact`);
  assert.equal(equalBytes(parsedMsg.instructions[0].data, Uint8Array.of(9, 8, 7)), true, `${tag}: instruction data bytes exact`);

  const signed = signTransaction(compiled, [extraSigner, dupSigner, kp1]);
  assert.equal(signed.wire[0], 3, `${tag}: signed wire starts with compactU16(3)`);
  const sig0 = signed.wire.subarray(1, 65);
  const sig1 = signed.wire.subarray(65, 129);
  const sig2 = signed.wire.subarray(129, 193);
  assert.equal(signed.signature, base58Encode(sig0), `${tag}: signature is base58 of feePayer sig[0]`);
  assert.equal(ed25519.verify(sig0, compiled.message, kp1.publicKey), true, `${tag}: feePayer Ed25519 signature verifies`);
  assert.equal(ed25519.verify(sig1, compiled.message, dupSigner.publicKey), true, `${tag}: rw co-signer Ed25519 signature verifies`);
  assert.equal(ed25519.verify(sig2, compiled.message, extraSigner.publicKey), true, `${tag}: ro co-signer Ed25519 signature verifies`);

  assert.throws(() => compileLegacyMessage(kp1.address, [], blockhash), /no instructions/, `${tag}: 0 instructions refused`);
  assert.throws(() => compileLegacyMessage(kp1.address, [ix], new Uint8Array(31)), /recentBlockhash: expected 32 bytes/, `${tag}: short blockhash refused`);

  // Exact 255 accounts PASS (feePayer + PROGRAM_ID + 253 keys), 256 accounts FAIL!
  const makeDistinctKey = i => base58Encode(Uint8Array.from({ length: 32 }, (_, j) => (j === 0 ? (i & 0xff) : j === 1 ? ((i >>> 8) + 2) : 1)));
  const keys253 = Array.from({ length: 253 }, (_, i) => meta(makeDistinctKey(i), false, false));
  const msg255 = compileLegacyMessage(kp1.address, [{ programId: PROGRAM_ID, keys: keys253, data: new Uint8Array(0) }], blockhash);
  assert.equal(msg255.message[0] === 1 && msg255.message[1] === 0 && msg255.message[2] === 254, true, `${tag}: exact 255 accounts header encodes 1 signer + 254 readonly unsigned`);
  assert.equal(msg255.message[3] === 0xff && msg255.message[4] === 0x01, true, `${tag}: exact 255 accounts encodes compactU16(255)`);
  const keys254 = [...keys253, meta(makeDistinctKey(253), false, false)];
  assert.throws(
    () => compileLegacyMessage(kp1.address, [{ programId: PROGRAM_ID, keys: keys254, data: new Uint8Array(0) }], blockhash),
    /too many accounts/,
    `${tag}: exact 256 accounts refused`,
  );

  assert.throws(() => signTransaction(compiled, [kp1, dupSigner]), /missing signer/, `${tag}: missing signer refused`);
  assert.throws(() => signTransaction(compiled, [kp1, dupSigner, extraSigner, kp2]), /unexpected signer/, `${tag}: unexpected signer refused`);

  // Exact 1,232-byte wire PASS vs 1,233-byte wire FAIL!
  const probeMsg = compileLegacyMessage(kp1.address, [{ programId: PROGRAM_ID, keys: [], data: new Uint8Array(200) }], blockhash).message;
  const overhead = probeMsg.length - 200;
  const exact1232Compiled = compileLegacyMessage(kp1.address, [{ programId: PROGRAM_ID, keys: [], data: new Uint8Array(1232 - 65 - overhead) }], blockhash);
  const exact1232Signed = signTransaction(exact1232Compiled, [kp1]);
  assert.equal(exact1232Signed.wire.length, 1232, `${tag}: exact 1232-byte signed wire accepted`);
  const over1233Compiled = compileLegacyMessage(kp1.address, [{ programId: PROGRAM_ID, keys: [], data: new Uint8Array(1233 - 65 - overhead) }], blockhash);
  assert.throws(() => signTransaction(over1233Compiled, [kp1]), /exceeds 1232/, `${tag}: exact 1233-byte wire refused`);

  // 4. PDAs (independently cross-checked vs derive.mjs), encodeFundArgs byte layout, ALL 12 instruction builders & G16 termsHash (native + SPL)!
  const nonce32 = randBytes(rng, 32);
  const order32 = randBytes(rng, 32);
  const privHash32 = randBytes(rng, 32);
  const caps32 = randBytes(rng, 32);
  const esc = escrowAddress(kp1.address, nonce32);
  const vlt = vaultAddress(esc.address);
  const buyerAta = ataAddress(kp2.address, OPEN_MINT);
  const progData = programDataAddress(PROGRAM_ID);

  const expectedEsc = findProgramAddress([utf8('p2p-offramp-escrow-v1'), kp1.publicKey, nonce32], decodeKey(PROGRAM_ID));
  const expectedVlt = findProgramAddress([utf8('p2p-offramp-vault-v1'), decodeKey(esc.address)], decodeKey(PROGRAM_ID));
  const expectedAta = base58Encode(findAta(kp2.publicKey, decodeKey(OPEN_MINT)).address);
  const expectedProgData = base58Encode(findProgramAddress([decodeKey(PROGRAM_ID)], decodeKey(LOADER_V3_ID)).address);
  assert.deepEqual(esc, { address: base58Encode(expectedEsc.address), bump: expectedEsc.bump }, `${tag}: escrowAddress exact PDA + bump`);
  assert.deepEqual(vlt, { address: base58Encode(expectedVlt.address), bump: expectedVlt.bump }, `${tag}: vaultAddress exact PDA + bump`);
  assert.equal(buyerAta, expectedAta, `${tag}: ataAddress exact ATA`);
  assert.equal(progData, expectedProgData, `${tag}: programDataAddress exact Loader-v3 PDA`);
  assert.throws(() => escrowAddress(kp1.address, new Uint8Array(31)), /seller_nonce: expected 32 bytes/, `${tag}: bytes32 rejects 31 bytes`);
  assert.throws(() => escrowAddress(kp1.address, new Uint8Array(33)), /seller_nonce: expected 32 bytes/, `${tag}: bytes32 rejects 33 bytes`);
  assert.throws(() => escrowAddress(kp1.address, null), /seller_nonce: expected 32 bytes, got 0/, `${tag}: bytes32 rejects null`);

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
  assert.equal(equalBytes(encodedArgs.subarray(0, 32), order32), true, `${tag}: FundArgs[0..32] === orderId`);
  assert.equal(equalBytes(encodedArgs.subarray(32, 64), kp2.publicKey), true, `${tag}: FundArgs[32..64] === buyer`);
  assert.equal(equalBytes(encodedArgs.subarray(64, 96), privHash32), true, `${tag}: FundArgs[64..96] === privateAgreementHash`);
  assert.equal(equalBytes(encodedArgs.subarray(96, 128), caps32), true, `${tag}: FundArgs[96..128] === capabilitiesHash`);
  assert.equal(equalBytes(encodedArgs.subarray(128, 160), nonce32), true, `${tag}: FundArgs[128..160] === sellerNonce`);
  assert.equal(equalBytes(encodedArgs.subarray(160, 168), u64le(2n)), true, `${tag}: FundArgs[160..168] === revision`);
  assert.equal(equalBytes(encodedArgs.subarray(168, 176), u64le(123_456n)), true, `${tag}: FundArgs[168..176] === amount`);
  assert.equal(equalBytes(encodedArgs.subarray(176, 184), u64le(1_700_000_100n)), true, `${tag}: FundArgs[176..184] === acceptBefore`);
  assert.equal(equalBytes(encodedArgs.subarray(184, 192), u64le(1_700_003_600n)), true, `${tag}: FundArgs[184..192] === expiry`);
  assert.throws(() => encodeFundArgs({ ...fundArgs, orderId: new Uint8Array(31) }), /order_id: expected 32 bytes/, `${tag}: encodeFundArgs checks bytes32`);

  // Exact keys (pubkey, isSigner, isWritable), programId, and data bytes for ALL 12 instruction builders!
  const fnIx = fundNativeIx({ seller: kp1.address, escrow: esc.address, args: fundArgs });
  assert.equal(fnIx.programId, PROGRAM_ID, `${tag}: fund_native programId exact`);
  assert.deepEqual(fnIx.keys, [meta(kp1.address, true, true), meta(esc.address, false, true), meta(kp2.address, false, true), meta(SYSTEM_PROGRAM_ID, false, false)], `${tag}: fund_native keys exact`);
  assert.equal(equalBytes(fnIx.data, concat(ixDiscriminator('fund_native'), encodedArgs)), true, `${tag}: fund_native data exact`);
  assert.equal(fnIx.keys.length, ACCOUNT_ORDER.fund_native.length, `${tag}: fund_native account count matches ACCOUNT_ORDER`);

  const fsIx = fundSplIx({ seller: kp1.address, escrow: esc.address, mint: OPEN_MINT, sellerToken: buyerAta, vault: vlt.address, args: fundArgs });
  assert.equal(fsIx.programId, PROGRAM_ID, `${tag}: fund_spl programId exact`);
  assert.deepEqual(fsIx.keys, [meta(kp1.address, true, true), meta(esc.address, false, true), meta(OPEN_MINT, false, false), meta(buyerAta, false, true), meta(vlt.address, false, true), meta(SPL_PROGRAM_ID, false, false), meta(SYSTEM_PROGRAM_ID, false, false)], `${tag}: fund_spl keys exact`);
  assert.equal(equalBytes(fsIx.data, concat(ixDiscriminator('fund_spl'), encodedArgs)), true, `${tag}: fund_spl data exact`);
  assert.equal(fsIx.keys.length, ACCOUNT_ORDER.fund_spl.length, `${tag}: fund_spl account count matches ACCOUNT_ORDER`);

  const relIx = releaseIx(kp1.address, esc.address);
  assert.equal(relIx.programId, PROGRAM_ID, `${tag}: release programId exact`);
  assert.deepEqual(relIx.keys, [meta(kp1.address, true, false), meta(esc.address, false, true)], `${tag}: release keys exact`);
  assert.equal(equalBytes(relIx.data, ixDiscriminator('release')), true, `${tag}: release discriminator exact`);

  const refIx = refundIx(esc.address);
  assert.equal(refIx.programId, PROGRAM_ID, `${tag}: refund programId exact`);
  assert.deepEqual(refIx.keys, [meta(esc.address, false, true)], `${tag}: refund keys exact`);
  assert.equal(equalBytes(refIx.data, ixDiscriminator('refund')), true, `${tag}: refund discriminator exact`);

  const pnIx = payoutNativeIx(esc.address, kp2.address);
  assert.equal(pnIx.programId, PROGRAM_ID, `${tag}: payout_native programId exact`);
  assert.deepEqual(pnIx.keys, [meta(esc.address, false, true), meta(kp2.address, false, true)], `${tag}: payout_native keys exact`);
  assert.equal(equalBytes(pnIx.data, ixDiscriminator('payout_native')), true, `${tag}: payout_native discriminator exact`);

  const psIx = payoutSplIx({ escrow: esc.address, vault: vlt.address, mint: OPEN_MINT, destination: buyerAta });
  assert.equal(psIx.programId, PROGRAM_ID, `${tag}: payout_spl programId exact`);
  assert.deepEqual(psIx.keys, [meta(esc.address, false, true), meta(vlt.address, false, true), meta(OPEN_MINT, false, false), meta(buyerAta, false, true), meta(SPL_PROGRAM_ID, false, false)], `${tag}: payout_spl keys exact`);
  assert.equal(equalBytes(psIx.data, ixDiscriminator('payout_spl')), true, `${tag}: payout_spl discriminator exact`);

  const tIx = transferIx(kp1.address, kp2.address, 500n);
  assert.equal(tIx.programId, SYSTEM_PROGRAM_ID, `${tag}: transferIx programId exact`);
  assert.deepEqual(tIx.keys, [meta(kp1.address, true, true), meta(kp2.address, false, true)], `${tag}: transferIx keys exact`);
  assert.equal(equalBytes(tIx.data, concat([2, 0, 0, 0], u64le(500n))), true, `${tag}: transferIx data exact`);

  const ataRes = createAtaIdempotentIx(kp1.address, kp2.address, OPEN_MINT);
  assert.equal(ataRes.ata, buyerAta, `${tag}: createAtaIdempotentIx returns exact ATA`);
  assert.equal(ataRes.ix.programId, ATA_PROGRAM_ID, `${tag}: createAtaIdempotentIx programId exact`);
  assert.deepEqual(ataRes.ix.keys, [meta(kp1.address, true, true), meta(buyerAta, false, true), meta(kp2.address, false, false), meta(OPEN_MINT, false, false), meta(SYSTEM_PROGRAM_ID, false, false), meta(SPL_PROGRAM_ID, false, false)], `${tag}: createAtaIdempotentIx keys exact`);
  assert.equal(equalBytes(ataRes.ix.data, Uint8Array.of(1)), true, `${tag}: createAtaIdempotentIx opcode exact`);

  const mIx = mintToIx(OPEN_MINT, buyerAta, kp1.address, 999n);
  assert.equal(mIx.programId, SPL_PROGRAM_ID, `${tag}: mintToIx programId exact`);
  assert.deepEqual(mIx.keys, [meta(OPEN_MINT, false, true), meta(buyerAta, false, true), meta(kp1.address, true, false)], `${tag}: mintToIx keys exact`);
  assert.equal(equalBytes(mIx.data, concat([7], u64le(999n))), true, `${tag}: mintToIx data exact`);

  const frzIx = freezeAccountIx(buyerAta, FREEZABLE_MINT, kp1.address);
  assert.equal(frzIx.programId, SPL_PROGRAM_ID, `${tag}: freezeAccountIx programId exact`);
  assert.deepEqual(frzIx.keys, [meta(buyerAta, false, true), meta(FREEZABLE_MINT, false, false), meta(kp1.address, true, false)], `${tag}: freezeAccountIx keys exact`);
  assert.equal(equalBytes(frzIx.data, Uint8Array.of(10)), true, `${tag}: freezeAccountIx opcode === 10`);

  const thwIx = thawAccountIx(buyerAta, FREEZABLE_MINT, kp1.address);
  assert.equal(thwIx.programId, SPL_PROGRAM_ID, `${tag}: thawAccountIx programId exact`);
  assert.deepEqual(thwIx.keys, [meta(buyerAta, false, true), meta(FREEZABLE_MINT, false, false), meta(kp1.address, true, false)], `${tag}: thawAccountIx keys exact`);
  assert.equal(equalBytes(thwIx.data, Uint8Array.of(11)), true, `${tag}: thawAccountIx opcode === 11`);

  const upgIx = loaderUpgradeIx({ programId: PROGRAM_ID, programData: progData, buffer: kp2.address, spill: kp1.address, authority: kp1.address });
  assert.equal(upgIx.programId, LOADER_V3_ID, `${tag}: loaderUpgradeIx programId exact`);
  assert.deepEqual(upgIx.keys, [meta(progData, false, true), meta(PROGRAM_ID, false, true), meta(kp2.address, false, true), meta(kp1.address, false, true), meta(SYSVAR_RENT_ID, false, false), meta(SYSVAR_CLOCK_ID, false, false), meta(kp1.address, true, false)], `${tag}: loaderUpgradeIx keys exact (including SYSVAR_RENT_ID)`);
  assert.equal(equalBytes(upgIx.data, Uint8Array.of(3, 0, 0, 0)), true, `${tag}: loaderUpgradeIx opcode === 3`);

  // Cross-check driver.mjs termsHash (both native AND SPL!) against independent domain encodeSolanaTerms!
  const compiledGenesisBase58 = base58Encode(ENC.encode(GENESIS_HASH_ASCII));
  const commonTerms = {
    genesisHash: compiledGenesisBase58,
    programId: PROGRAM_ID,
    orderId: toHex(order32),
    seller: kp1.address,
    buyer: kp2.address,
    privateAgreementHash: toHex(privHash32),
    capabilitiesHash: toHex(caps32),
    sellerNonce: toHex(nonce32),
    revision: '2',
    amountBaseUnits: '123456',
    acceptBeforeSeconds: '1700000100',
    escrowExpirySeconds: '1700003600',
  };
  const nativeDriverHash = driverTermsHash({ seller: kp1.address, assetKind: 0, args: fundArgs });
  const nativeDomainHash = await domainSha256Hex(encodeSolanaTerms({ ...commonTerms, assetKind: 'native', mint: null, tokenProgram: null }));
  assert.equal(nativeDriverHash, nativeDomainHash, `${tag}: native driver termsHash matches domain encodeSolanaTerms bit-for-bit`);

  const splDriverHash = driverTermsHash({ seller: kp1.address, mint: OPEN_MINT, tokenProgram: SPL_PROGRAM_ID, assetKind: 2, args: fundArgs });
  const splDomainHash = await domainSha256Hex(encodeSolanaTerms({ ...commonTerms, assetKind: 'spl', mint: OPEN_MINT, tokenProgram: SPL_PROGRAM_ID }));
  assert.equal(splDriverHash, splDomainHash, `${tag}: SPL driver termsHash matches domain encodeSolanaTerms bit-for-bit`);
  assert.notEqual(splDriverHash, nativeDriverHash, `${tag}: SPL and native termsHashes are domain-separated`);

  // Account decoders (full 14-field EscrowV1, SPL Token Account, Loader-v3 Program & ProgramData, mintAccountFile)!
  const escrowRaw = new Uint8Array(ESCROW_ACCOUNT_LEN);
  escrowRaw.set(driverSha256(utf8('account:EscrowV1')).slice(0, 8), 0);
  escrowRaw[8] = 1;
  escrowRaw[9] = esc.bump;
  escrowRaw[10] = vlt.bump;
  escrowRaw[11] = 1; // Released
  escrowRaw[12] = 1; // paidOut
  escrowRaw[13] = 1; // spl
  escrowRaw.set(kp1.publicKey, 14);
  escrowRaw.set(kp2.publicKey, 46);
  escrowRaw.set(decodeKey(OPEN_MINT), 78);
  escrowRaw.set(decodeKey(SPL_PROGRAM_ID), 110);
  escrowRaw.set(u64le(123_456n), 142);
  escrowRaw.set(u64le(1_700_003_600n), 150);
  escrowRaw.set(Buffer.from(splDriverHash, 'hex'), 158);
  escrowRaw.set(nonce32, 190);
  assert.deepEqual(
    decodeEscrow(escrowRaw),
    {
      layoutVersion: 1,
      escrowBump: esc.bump,
      vaultBump: vlt.bump,
      state: 'Released',
      paidOut: true,
      assetKind: 1,
      seller: kp1.address,
      buyer: kp2.address,
      mint: OPEN_MINT,
      tokenProgram: SPL_PROGRAM_ID,
      amount: '123456',
      deadline: 1_700_003_600,
      termsHash: splDriverHash,
      sellerNonce: toHex(nonce32),
    },
    `${tag}: decodeEscrow decodes all 14 fields accurately`,
  );
  const fundedEsc = Uint8Array.from(escrowRaw); fundedEsc[11] = 0; fundedEsc[12] = 0;
  assert.equal(decodeEscrow(fundedEsc).state === 'Funded' && decodeEscrow(fundedEsc).paidOut === false, true, `${tag}: decodeEscrow decodes Funded/unpaid`);
  const refundedEsc = Uint8Array.from(escrowRaw); refundedEsc[11] = 2; refundedEsc[12] = 0;
  assert.equal(decodeEscrow(refundedEsc).state, 'Refunded', `${tag}: decodeEscrow decodes Refunded`);
  assert.throws(() => decodeEscrow(new Uint8Array(221)), /length 221/, `${tag}: 221-byte EscrowV1 rejected`);
  assert.throws(() => decodeEscrow(new Uint8Array(223)), /length 223/, `${tag}: 223-byte EscrowV1 rejected`);
  const badDiscEsc = Uint8Array.from(escrowRaw); badDiscEsc[0] ^= 1;
  assert.throws(() => decodeEscrow(badDiscEsc), /discriminator mismatch/, `${tag}: bad EscrowV1 discriminator rejected`);
  const badStateEsc = Uint8Array.from(escrowRaw); badStateEsc[11] = 3;
  assert.throws(() => decodeEscrow(badStateEsc), /invalid state or paid_out/, `${tag}: bad EscrowV1 state=3 rejected`);
  const badPaidOutEsc = Uint8Array.from(escrowRaw); badPaidOutEsc[12] = 2;
  assert.throws(() => decodeEscrow(badPaidOutEsc), /invalid state or paid_out/, `${tag}: bad EscrowV1 paid_out=2 rejected`);

  const tokRaw = new Uint8Array(165);
  tokRaw.set(decodeKey(OPEN_MINT), 0);
  tokRaw.set(kp2.publicKey, 32);
  tokRaw.set(u64le(777n), 64);
  tokRaw[108] = 1;
  assert.deepEqual(decodeTokenAccount(tokRaw), { mint: OPEN_MINT, owner: kp2.address, amount: '777', state: 1 }, `${tag}: decodeTokenAccount exact`);
  assert.throws(() => decodeTokenAccount(new Uint8Array(164)), /length 164/, `${tag}: 164-byte token account rejected`);
  assert.throws(() => decodeTokenAccount(new Uint8Array(166)), /length 166/, `${tag}: 166-byte token account rejected`);

  const progRaw = new Uint8Array(36);
  new DataView(progRaw.buffer).setUint32(0, 2, true);
  progRaw.set(decodeKey(progData), 4);
  assert.deepEqual(decodeProgramAccount(progRaw), { programData: progData }, `${tag}: decodeProgramAccount exact`);
  assert.throws(() => decodeProgramAccount(new Uint8Array(35)), /bad layout/, `${tag}: 35-byte Program account rejected`);
  assert.throws(() => decodeProgramAccount(new Uint8Array(37)), /bad layout/, `${tag}: 37-byte Program account rejected`);
  const badEnumProg = Uint8Array.from(progRaw); new DataView(badEnumProg.buffer).setUint32(0, 3, true);
  assert.throws(() => decodeProgramAccount(badEnumProg), /bad layout/, `${tag}: wrong-enum 36-byte Program account rejected`);

  const pdRaw = new Uint8Array(PROGRAMDATA_HEADER_LEN + 15);
  new DataView(pdRaw.buffer).setUint32(0, 3, true);
  pdRaw.set(u64le(42n), 4);
  pdRaw[12] = 0;
  assert.deepEqual(decodeProgramDataHeader(pdRaw), { slot: 42, upgradeAuthority: null }, `${tag}: decodeProgramDataHeader (>45 bytes, immutable) exact`);
  pdRaw[12] = 1;
  pdRaw.set(kp1.publicKey, 13);
  assert.deepEqual(decodeProgramDataHeader(pdRaw), { slot: 42, upgradeAuthority: kp1.address }, `${tag}: decodeProgramDataHeader with authority exact`);
  pdRaw[12] = 2;
  assert.throws(() => decodeProgramDataHeader(pdRaw), /bad authority option tag/, `${tag}: bad ProgramData authority tag rejected`);
  const badEnumPd = new Uint8Array(PROGRAMDATA_HEADER_LEN); new DataView(badEnumPd.buffer).setUint32(0, 2, true);
  assert.throws(() => decodeProgramDataHeader(badEnumPd), /bad header/, `${tag}: wrong-enum 45-byte ProgramData rejected`);
  assert.throws(() => decodeProgramDataHeader(new Uint8Array(44)), /bad header/, `${tag}: 44-byte ProgramData rejected`);

  // mintAccountFile with & without freezeAuthority: exact metadata + authority pubkey bytes!
  const mintFile = mintAccountFile(FREEZABLE_MINT, { mintAuthority: kp1.address, freezeAuthority: kp2.address, decimals: 6, lamports: 1_461_600 });
  const mintBuf = new Uint8Array(Buffer.from(mintFile.account.data[0], 'base64'));
  assert.equal(mintFile.pubkey, FREEZABLE_MINT, `${tag}: mintAccountFile pubkey exact`);
  assert.equal(mintFile.account.lamports, 1_461_600, `${tag}: mintAccountFile lamports exact`);
  assert.equal(mintFile.account.owner, SPL_PROGRAM_ID, `${tag}: mintAccountFile owner === SPL_PROGRAM_ID`);
  assert.equal(mintFile.account.executable, false, `${tag}: mintAccountFile executable === false`);
  assert.equal(mintFile.account.rentEpoch, 0, `${tag}: mintAccountFile rentEpoch === 0`);
  assert.equal(mintFile.account.space, 82, `${tag}: mintAccountFile space === 82`);
  assert.equal(mintFile.account.data[1], 'base64', `${tag}: mintAccountFile encoding === base64`);
  assert.equal(mintBuf.length, 82, `${tag}: mintAccountFile buffer length === 82`);
  assert.equal(equalBytes(mintBuf.subarray(0, 4), Uint8Array.of(1, 0, 0, 0)), true, `${tag}: mintAuthority option tag === 1`);
  assert.equal(equalBytes(mintBuf.subarray(4, 36), kp1.publicKey), true, `${tag}: mintAuthority pubkey bytes exact`);
  assert.equal(mintBuf[44], 6, `${tag}: mint decimals exact`);
  assert.equal(mintBuf[45], 1, `${tag}: mint is_initialized === 1`);
  assert.equal(equalBytes(mintBuf.subarray(46, 50), Uint8Array.of(1, 0, 0, 0)), true, `${tag}: freezeAuthority option tag === 1`);
  assert.equal(equalBytes(mintBuf.subarray(50, 82), kp2.publicKey), true, `${tag}: freezeAuthority pubkey bytes exact`);

  const openMintFile = mintAccountFile(OPEN_MINT, { mintAuthority: kp1.address, decimals: 9, lamports: 1_461_600 });
  const openMintBuf = new Uint8Array(Buffer.from(openMintFile.account.data[0], 'base64'));
  assert.equal(openMintBuf.subarray(46, 82).every(b => b === 0), true, `${tag}: mintAccountFile without freezeAuthority zeroes bytes [46..82]`);

  // 5. Live loopback Rpc, RpcError, getAccount, getBalance, readClock (negative i64 + short/missing), waitForSignature, sendTx (HTTP 500 passthrough + 8-log tail) & getTransactionLogs!
  const clockData = new Uint8Array(40);
  const cdv = new DataView(clockData.buffer);
  cdv.setBigUint64(0, 123n, true);
  cdv.setBigInt64(8, -123_456n, true); // negative signed i64 kills getBigInt64 -> getBigUint64 (M2-25)!
  cdv.setBigUint64(16, 4n, true);
  cdv.setBigInt64(32, -500n, true);

  let mode = 'ok';
  let statusCalls = 0;
  let lastWireSig = null;

  await withLoopbackServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (mode === 'http500' || (mode === 'send-http500' && body.method === 'sendTransaction')) {
        res.writeHead(500);
        res.end('fail');
        return;
      }
      if (mode === 'preflight-err' && body.method === 'sendTransaction') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        const logs10 = Array.from({ length: 10 }, (_, i) => `log${i}`);
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32002, message: 'sim failed', data: { err: 'InstructionError', logs: logs10 } } }));
        return;
      }
      let result = null;
      if (body.method === 'getAccountInfo') {
        const addr = body.params[0];
        if (addr === SYSVAR_CLOCK_ID) {
          if (mode === 'clock-missing') {
            result = { context: { slot: 123 }, value: null };
          } else {
            const payloadBytes = mode === 'clock-short' ? clockData.subarray(0, 39) : clockData;
            result = { context: { slot: 123 }, value: { lamports: 1, owner: SYSTEM_PROGRAM_ID, executable: false, data: [Buffer.from(payloadBytes).toString('base64'), 'base64'] } };
          }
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
    const clockAcc = await getAccount(rpc, SYSVAR_CLOCK_ID);
    assert.equal(clockAcc.lamports === 1 && clockAcc.owner === SYSTEM_PROGRAM_ID && clockAcc.executable === false && clockAcc.slot === 123 && clockAcc.data.length === 40, true, `${tag}: getAccount decodes populated account metadata + bytes`);
    assert.equal(await getBalance(rpc, kp1.address), 987_654, `${tag}: getBalance returns value`);
    assert.deepEqual(
      await readClock(rpc),
      { slot: 123, epochStartTimestamp: -123_456, epoch: 4, unixTimestamp: -500 },
      `${tag}: readClock decodes signed negative i64 Clock sysvar fields`,
    );

    mode = 'clock-short';
    await assert.rejects(() => readClock(rpc), /clock sysvar: missing or short/, `${tag}: 39-byte Clock sysvar rejected`);
    mode = 'clock-missing';
    await assert.rejects(() => readClock(rpc), /clock sysvar: missing or short/, `${tag}: null Clock sysvar rejected`);
    mode = 'ok';

    const txRes = await sendTx(rpc, { feePayer: kp1, instructions: [transferIx(kp1.address, kp2.address, 1n)], signers: [kp1], commitment: 'finalized' });
    assert.equal(txRes.signature, lastWireSig, `${tag}: sendTx returns exact Ed25519 signature`);
    assert.equal(txRes.slot, 124, `${tag}: sendTx returns landed slot`);
    assert.equal(txRes.err, null, `${tag}: sendTx returns null err`);
    assert.equal(statusCalls, 1, `${tag}: sendTx polled getSignatureStatuses once before finalizing`);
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
      err => err.message.includes('InstructionError') && !err.message.includes('log1') && err.message.includes('log2 | log3 | log4 | log5 | log6 | log7 | log8 | log9'),
      `${tag}: preflight RpcError attaches err and exact last 8 logs`,
    );
    mode = 'send-http500';
    await assert.rejects(
      () => sendTx(rpc, { feePayer: kp1, instructions: [transferIx(kp1.address, kp2.address, 1n)], signers: [kp1] }),
      err => err.message.includes('rpc sendTransaction: HTTP 500') && !err.message.includes('logs:'),
      `${tag}: non-RpcError HTTP 500 passes through sendTx unchanged`,
    );
    mode = 'timeout';
    await assert.rejects(() => waitForSignature(rpc, txRes.signature, 'finalized', 1), /not finalized within 1 ms/, `${tag}: waitForSignature times out when confirmationStatus below target`);
    assert.ok(statusCalls >= 2, `${tag}: waitForSignature polled getSignatureStatuses before timeout`);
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

  // 2. Determinism, unshadowed two-seed sensitivity (M3-01/M3-03) & full 64-case real campaign across all 8 families!
  const c0a = generateCase(seed, 0);
  const c0b = generateCase(seed, 0);
  const c0OtherSeed = generateCase(seed + 1, 0);
  assert.deepEqual(c0a.descriptor, c0b.descriptor, `${tag}: generateCase is strictly deterministic`);
  const { digest: actualC0Digest, ...c0DescBody } = c0a.descriptor;
  assert.equal(actualC0Digest, sha256Hex(JSON.stringify(c0DescBody) + ':' + seed), `${tag}: descriptor.digest binds exact descriptor JSON + seed`);
  assert.notDeepEqual(
    Array.from({ length: 16 }, (_, i) => ({ mutation: generateCase(seed, i).descriptor.mutation, material: generateCase(seed, i).descriptor.material })),
    Array.from({ length: 16 }, (_, i) => ({ mutation: generateCase(seed + 1, i).descriptor.mutation, material: generateCase(seed + 1, i).descriptor.material })),
    `${tag}: Stream.refill actually feeds seed into generated non-digest corpus material`,
  );
  assert.notEqual(c0a.descriptor.digest, c0OtherSeed.descriptor.digest, `${tag}: generateCase digest depends on seed`);
  assert.throws(() => generateCase(seed, 4096), RangeError, `${tag}: index 4096 rejected`);

  const m1 = runCampaign({ seed, cases: 64 });
  const m2 = runCampaign({ seed, cases: 64 });
  const mOtherSeed = runCampaign({ seed: seed + 1, cases: 64 });
  assert.equal(m1.status, 'pass', `${tag}: 64-case campaign against realParser passes`);
  assert.equal(m1.executedCases, 64, `${tag}: executed all 64 cases`);
  assert.equal(m1.passedCases, 64, `${tag}: passed all 64 cases`);
  assert.equal(m1.generatedValidVariations + m1.mutatedCases, 64, `${tag}: valid + mutated partition all 64 cases`);
  assert.ok(m1.boundaryControlCases > 0, `${tag}: boundaryControlCases tracked`);
  assert.equal(m1.corpusDigest, m2.corpusDigest, `${tag}: corpusDigest is bit-exact deterministic`);
  assert.notEqual(m1.corpusDigest, mOtherSeed.corpusDigest, `${tag}: corpusDigest changes across distinct seeds`);
  assert.equal(m1.replayCaseIndex, null, `${tag}: full campaign sets replayCaseIndex=null`);
  assert.equal(m1.replayNote, null, `${tag}: full campaign sets replayNote=null`);
  for (const fam of FAMILIES) {
    assert.equal(m1.perFamily[fam].executed, 8, `${tag} fam=${fam}: balanced 8 cases per family`);
    assert.equal(m1.perFamily[fam].accepted + m1.perFamily[fam].refused, 8, `${tag} fam=${fam}: accepted + refused === executed`);
  }

  // Single-case replay mode!
  const replay = runCampaign({ seed, cases: 64, caseIndex: 5 });
  assert.equal(replay.status, 'pass', `${tag}: single-case replay passes`);
  assert.equal(replay.executedCases, 1, `${tag}: replay executes exactly 1 case`);
  assert.equal(replay.replayCaseIndex, 5, `${tag}: replayCaseIndex === 5`);
  assert.equal(replay.replayNote, 'single case replayed; not full requested campaign', `${tag}: replayNote exact`);

  // 3. Faulty-parser detection, global restoration (M3-05), signature zeroization (M3-14) & complete checkAccept matrix (M3-15..M3-21)!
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

  // Global identity restoration after instrumented evaluateCase (M3-05)!
  const origBigIntRef = globalThis.BigInt;
  const origEncodeRef = TextEncoder.prototype.encode;
  const origSetRef = Uint8Array.prototype.set;

  // Signature buffer zeroization in evaluateCase finally block (M3-14)!
  let retainedSnap = null;
  const passEval = evaluateCase(validCase, inp => {
    retainedSnap = realParser(inp);
    assert.equal(retainedSnap.acceptances[0].signature.some(b => b !== 0), true, `${tag}: pre-finally sig[0] has non-zero bytes`);
    assert.equal(retainedSnap.acceptances[1].signature.some(b => b !== 0), true, `${tag}: pre-finally sig[1] has non-zero bytes`);
    return retainedSnap;
  });
  assert.equal(passEval.status, 'pass', `${tag}: realParser passes validCase`);
  assert.equal(retainedSnap.acceptances[0].signature.every(b => b === 0), true, `${tag}: evaluateCase zeroizes snap.acceptances[0].signature`);
  assert.equal(retainedSnap.acceptances[1].signature.every(b => b === 0), true, `${tag}: evaluateCase zeroizes snap.acceptances[1].signature`);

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
  assert.equal(TextEncoder.prototype.encode, origEncodeRef, `${tag}: TextEncoder.prototype.encode restored after instrumented evaluateCase`);
  assert.equal(globalThis.BigInt, origBigIntRef, `${tag}: globalThis.BigInt restored after encode instrumentation`);
  assert.equal(
    evaluateCase(resourceBigIntCase, () => {
      BigInt('9'.repeat(resourceBigIntCase.extra.instr.noBigIntLen));
      throw new CoreSchemaError(resourceBigIntCase.expected.code);
    }).why,
    'overlength-decimal-bigint',
    `${tag}: detects overlength-decimal-bigint`,
  );
  assert.equal(globalThis.BigInt, origBigIntRef, `${tag}: globalThis.BigInt restored after BigInt instrumentation`);
  assert.equal(TextEncoder.prototype.encode, origEncodeRef, `${tag}: TextEncoder.prototype.encode restored after BigInt instrumentation`);
  assert.equal(Uint8Array.prototype.set, origSetRef, `${tag}: Uint8Array.prototype.set restored after evaluateCase`);

  // Complete Accept-case evaluator fault matrix (checkAccept M3-15..M3-21)!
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
  const evalMutatedSnap = mutate => evaluateCase(validCase, inp => {
    const c = structuredClone(inp);
    mutate(c, inp);
    return deepFreezeObj(c);
  }).why;

  for (const [label, expectedWhy, mutate] of [
    ['text-changed', 'text-changed', c => { c.privateAgreement.paymentInstructions += '!'; }],
    ['field-orderId', 'field-changed:orderId', c => { c.privateAgreement.orderId = '0'.repeat(64); }],
    ['field-revision', 'field-changed:revision', c => { c.privateAgreement.revision = '9'; }],
    ['field-fiatCurrency', 'field-changed:fiatCurrency', c => { c.privateAgreement.fiatCurrency = 'EUR'; }],
    ['field-fiatMinorUnits', 'field-changed:fiatMinorUnits', c => { c.privateAgreement.fiatMinorUnits = '999'; }],
    ['field-fiatScale', 'field-changed:fiatScale', c => { c.privateAgreement.fiatScale = 3; }],
    ['field-agreementSalt', 'field-changed:agreementSalt', c => { c.privateAgreement.agreementSalt = '0'.repeat(64); }],
    ['domain-chainId', 'domain-changed', c => { c.domain.chainId = '999'; }],
    ['domain-verifyingContract', 'domain-changed', c => { c.domain.verifyingContract = '0x' + '9'.repeat(40); }],
    ['terms-amountBaseUnits', 'terms-changed:amountBaseUnits', c => { c.terms.amountBaseUnits = '9999'; }],
    ['terms-seller', 'terms-changed:seller', c => { c.terms.seller = '0x' + '9'.repeat(40); }],
    ['caps-count', 'caps-count', c => { c.privateAgreement.capabilities = []; }],
    ['cap-id', 'cap-changed', c => { c.privateAgreement.capabilities[0].id = 'beta'; }],
    ['cap-version', 'cap-changed', c => { c.privateAgreement.capabilities[0].version = '2'; }],
    ['cap-policyHash', 'cap-changed', c => { c.privateAgreement.capabilities[0].policyHash = '0'.repeat(64); }],
    ['acceptance-count', 'acceptance-count', c => { c.acceptances = [c.acceptances[0]]; }],
    ['acceptance-termsHash', 'acceptance-fields', c => { c.acceptances[0].termsHash = '0'.repeat(64); }],
    ['acceptance-role', 'acceptance-fields', c => { c.acceptances[0].role = 'buyer'; }],
    ['acceptance-wallet', 'acceptance-fields', c => { c.acceptances[1].walletAccount = '0x' + '9'.repeat(40); }],
    ['sig-non-uint8', 'signature-not-compact', c => { c.acceptances[0].signature = Array.from({ length: 65 }, () => 7); }],
    ['sig-short-len', 'signature-not-compact', c => { c.acceptances[0].signature = new Uint8Array(64).fill(7); }],
    ['sig-nonzero-offset', 'signature-not-compact', c => { c.acceptances[0].signature = new Uint8Array(new ArrayBuffer(70), 2, 65).fill(7); }],
    ['sig-overlong-buffer', 'signature-not-compact', c => { c.acceptances[0].signature = new Uint8Array(new ArrayBuffer(70), 0, 65).fill(7); }],
    ['sig-aliased', 'signature-aliased', (c, inp) => { c.acceptances[0].signature = inp.acceptances[0].signature; }],
    ['sig-bytes-diff', 'signature-bytes', c => { const b = new Uint8Array(c.acceptances[0].signature); b[64] ^= 0xff; c.acceptances[0].signature = b; }],
  ]) {
    assert.equal(evalMutatedSnap(mutate), expectedWhy, `${tag} checkAccept=${label}: returns ${expectedWhy}`);
  }

  // runCampaign stops immediately on first counterexample!
  const failedCampaign = runCampaign({ seed, cases: 16 }, () => null);
  assert.equal(failedCampaign.status, 'counterexample', `${tag}: faulty parser triggers counterexample status`);
  assert.equal(failedCampaign.executedCases, 1, `${tag}: stops immediately on first failure`);
  assert.equal(failedCampaign.firstFailure.why, 'no-snapshot', `${tag}: records firstFailure details`);

  // 4. main() & CLI isMain: exit codes 0 / 2, wx 0o600 metrics output, exact stderr reasons (M3) & in-source cleanup!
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

    // Single-case replay via fuzzMain returns 0!
    const replayOut = join(base, 'replay.json');
    assert.equal(fuzzMain(['--seed', String(seed), '--cases', '8', '--case-index', '2', '--output', replayOut]), 0, `${tag}: fuzzMain single-case replay exits 0`);
    const replayDoc = JSON.parse(await readFile(replayOut, 'utf8'));
    assert.equal(replayDoc.replayCaseIndex === 2 && replayDoc.executedCases === 1, true, `${tag}: replay output records caseIndex=2`);

    // Intercept process.stderr.write in try/finally to assert exact CLI refusal reason tokens AND clean up in-source target!
    const inSourceTarget = join(ROOT, 'pbt-forbidden-in-source.json');
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    let stderrBuf = '';
    process.stderr.write = chunk => { stderrBuf += String(chunk); return true; };
    try {
      for (const [label, args, expectedReason] of [
        ['existing-output', ['--seed', '1', '--cases', '8', '--output', outFile], '(output-exists)'],
        ['relative-output', ['--seed', '1', '--output', 'relative.json'], '(output)'],
        ['nul-output', ['--seed', '1', '--output', join(base, 'bad\0out.json')], '(output)'],
        ['in-source-output', ['--seed', '1', '--output', inSourceTarget], '(output-in-source)'],
        ['missing-parent', ['--seed', '1', '--output', join(base, 'no-such-dir/out.json')], '(output-parent)'],
        ['file-as-parent', ['--seed', '1', '--output', join(outFile, 'child.json')], '(output-parent)'],
        ['missing-seed', ['--output', join(base, 'm2.json')], '(args)'],
        ['missing-output', ['--seed', '1'], '(args)'],
        ['unknown-flag', ['--seed', '1', '--output', join(base, 'm3.json'), '--bogus', '1'], '(args)'],
        ['duplicate-flag', ['--seed', '1', '--seed', '2', '--output', join(base, 'm4.json')], '(args)'],
        ['flag-as-value', ['--seed', '--1', '--output', join(base, 'm5.json')], '(args)'],
        ['too-many-args', ['--seed', '1', '--cases', '8', '--case-index', '0', '--output', join(base, 'm6.json'), '--extra'], '(args)'],
        ['leading-zero-seed', ['--seed', '01', '--output', join(base, 'm7.json')], '(seed)'],
        ['invalid-cases-7', ['--seed', '1', '--cases', '7', '--output', join(base, 'm8.json')], '(invalid cases)'],
        ['invalid-case-index', ['--seed', '1', '--cases', '8', '--case-index', '8', '--output', join(base, 'm9.json')], '(invalid caseIndex)'],
      ]) {
        stderrBuf = '';
        const code = fuzzMain(args);
        assert.equal(code, 2, `${tag} cliBad=${label}: fuzzMain returns exit code 2`);
        assert.equal(stderrBuf.includes(expectedReason), true, `${tag} cliBad=${label}: stderr includes ${expectedReason}, got: ${stderrBuf}`);
      }
      assert.equal(existsSync(inSourceTarget), false, `${tag}: in-source output file was never created`);
    } finally {
      process.stderr.write = origStderrWrite;
      await rm(inSourceTarget, { force: true });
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

  assert.equal(FIXTURE_ESCROW, `0x${'5e'.repeat(20)}`, `${tag}: FIXTURE_ESCROW exact constant`);
  assert.equal(FIXTURE_SELLER, '0xacf7b7c8271e99b3be70c3f476c7c20963e06b8e', `${tag}: FIXTURE_SELLER exact constant`);
  assert.equal(FIXTURE_BUYER, '0x3b0d3efcce062566bd2a28c2f2bba7e1d1504ee5', `${tag}: FIXTURE_BUYER exact constant`);
  assert.equal(Object.isFrozen(SIGNING_INPUTS), true, `${tag}: SIGNING_INPUTS is frozen`);
  assert.deepEqual(
    SIGNING_INPUTS,
    ['contracts/evm/foundry.toml', 'package-lock.json', 'THIRD_PARTY_NOTICES.md', 'contracts/evm/abi/BasicEscrow.json'],
    `${tag}: SIGNING_INPUTS exact 4 pinned files`,
  );

  // Assert exact fixtureRegistry schema & security invariants (H6)!
  const regDefault = fixtureRegistry();
  assert.equal(regDefault.version, 1, `${tag}: registry version === 1`);
  assert.equal(regDefault.releaseId, 'sepolia-testnet-fixture', `${tag}: registry releaseId exact`);
  assert.equal(regDefault.networks.length, 1, `${tag}: registry has 1 network`);
  const net = regDefault.networks[0];
  assert.equal(net.id, 'sepolia', `${tag}: network id === sepolia`);
  assert.equal(net.chain, 'evm', `${tag}: network chain === evm`);
  assert.equal(net.chainIdentity, '11155111', `${tag}: network chainIdentity === 11155111`);
  assert.equal(net.genesisHash, '0x25a5cc106eea7138acab33231d7160d69cb777ee0c2c553fcddf5138993e6dd9', `${tag}: Sepolia genesisHash exact`);
  assert.equal(net.environment, 'testnet', `${tag}: default environment is testnet`);
  assert.deepEqual(net.finality, { kind: 'evm-finalized-tag' }, `${tag}: finality tag exact`);
  assert.deepEqual(net.assets, [{ id: 'native', kind: 'native', address: null, decimals: 18, transferPolicy: 'exact-transfer' }], `${tag}: native asset schema exact`);
  assert.equal(net.deployments.length, 1, `${tag}: 1 deployment`);
  assert.equal(net.deployments[0].id, 'escrow-sepolia-v1', `${tag}: deployment id === escrow-sepolia-v1`);
  assert.equal(net.deployments[0].address, FIXTURE_ESCROW, `${tag}: deployment address === FIXTURE_ESCROW`);
  assert.equal(net.deployments[0].protocolVersion, 1, `${tag}: deployment protocolVersion === 1`);
  assert.equal(net.deployments[0].runtime.kind, 'evm-code', `${tag}: deployment runtime kind === evm-code`);
  assert.equal(net.deployments[0].runtime.upgradeable, false, `${tag}: deployment runtime upgradeable === false`);
  assert.deepEqual(net.deployments[0].supportedAssetIds, ['native'], `${tag}: supportedAssetIds === ['native']`);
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

    // Verify default days=30 & sequence=1!
    const rootDefaults = join(base, 'root-defaults');
    const writtenDefault = await writeTestnetTrust(rootDefaults, { now: fixedNow, owner });
    assert.equal(writtenDefault.sequence, 1, `${tag}: writeTestnetTrust defaults sequence=1`);
    assert.equal(writtenDefault.expiresAt, fixedNow - 60 + 30 * 86_400, `${tag}: writeTestnetTrust defaults days=30`);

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

    // fixtureTermsDocument default & overridden deploymentId verified against domain hashes (H6)!
    const defaultDoc = await fixtureTermsDocument(fixedNow);
    assert.equal(defaultDoc.format, TERMS_REVIEW_FORMAT, `${tag}: default fixtureTermsDocument format exact`);
    assert.equal(defaultDoc.terms.networkId, 'sepolia', `${tag}: default networkId === sepolia`);
    assert.equal(defaultDoc.terms.deploymentId, 'escrow-sepolia-v1', `${tag}: default deploymentId === escrow-sepolia-v1`);
    assert.equal(defaultDoc.terms.seller, FIXTURE_SELLER, `${tag}: default seller === FIXTURE_SELLER`);
    assert.equal(defaultDoc.terms.buyer, FIXTURE_BUYER, `${tag}: default buyer === FIXTURE_BUYER`);
    assert.equal(defaultDoc.terms.assetKind, 'native', `${tag}: default assetKind === native`);
    assert.equal(defaultDoc.terms.asset, `0x${'0'.repeat(40)}`, `${tag}: default native asset === zero address`);
    assert.equal(defaultDoc.terms.amountBaseUnits, '100000000000000', `${tag}: default amountBaseUnits exact`);
    assert.equal(defaultDoc.terms.acceptBeforeSeconds, String(fixedNow + 900), `${tag}: acceptBeforeSeconds = now + 900`);
    assert.equal(defaultDoc.terms.escrowExpirySeconds, String(fixedNow + 7200), `${tag}: escrowExpirySeconds = now + 7200`);
    assert.equal(defaultDoc.terms.privateAgreementHash, await domainSha256Hex(encodePrivateAgreement(defaultDoc.privateAgreement)), `${tag}: privateAgreementHash matches domain encoder`);
    assert.equal(defaultDoc.terms.capabilitiesHash, await domainSha256Hex(encodeCapabilities([])), `${tag}: capabilitiesHash matches count-zero capabilities`);

    const customDoc = await fixtureTermsDocument(fixedNow, { deploymentId: 'escrow-sepolia-v2' });
    assert.equal(customDoc.terms.deploymentId, 'escrow-sepolia-v2', `${tag}: deploymentId override applied`);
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

  // 2. readPublicEnvelope round-trip (even, odd, nested array-of-objects, exact 3085-char boundary) + UNSHADOWED C3 refusal matrix!
  const makeEnv = (payload, reqId = randHex(rng, 16)) => ({
    protocol: 'p2p-offramp-qr',
    v: 1,
    requestId: reqId,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload)),
  });
  const makeEnvelopeText = (envObj, { rawOverride, prefix = 'P2POFFRAMP:1:' } = {}) => {
    const rawStr = rawOverride ?? canonicalJson(envObj);
    return prefix + encodeBase45(ENC.encode(rawStr));
  };
  for (const [label, payload] of [
    ['even-payload', { b: 2, a: 'hello' }],
    ['odd-payload', { b: 2, a: 'hello!' }],
    ['nested-array-objects', { items: [{ b: 2, a: 1 }], z: 'ok' }],
  ]) {
    const env = makeEnv(payload);
    const decoded = readPublicEnvelope(makeEnvelopeText(env));
    assert.deepEqual(decoded, env, `${tag} qrEnv=${label}: readPublicEnvelope round-trips exact canonical envelope`);
  }

  // Exact 3,085-char boundary PASS (2,048 raw bytes -> 3,072 Base45 + 13 prefix = 3,085) vs valid 3,087-char FAIL!
  const reqIdFixed = randHex(rng, 16);
  const probe2048 = canonicalJson(makeEnv({ p: '' }, reqIdFixed)).length;
  const exact3085Env = makeEnv({ p: 'x'.repeat(2048 - probe2048) }, reqIdFixed);
  const exact3085Text = makeEnvelopeText(exact3085Env);
  assert.equal(exact3085Text.length, 3085, `${tag}: exact boundary envelope is 3085 chars`);
  assert.deepEqual(readPublicEnvelope(exact3085Text), exact3085Env, `${tag}: exact 3085-char canonical envelope accepted`);

  const over3085Env = makeEnv({ p: 'x'.repeat(2049 - probe2048) }, reqIdFixed);
  const over3085Text = makeEnvelopeText(over3085Env);
  assert.equal(over3085Text.length, 3087, `${tag}: valid over-limit envelope is 3087 chars`);

  // Surgical single-invariant Base45 / UTF-8 / BOM / canonical mutations (C3: ZERO shadowing!):
  const goodPayload = { a: 1, s: 'ok' };
  const goodEnv = makeEnv(goodPayload, reqIdFixed);
  const goodRawStr = canonicalJson(goodEnv);
  const goodRawBytes = ENC.encode(goodRawStr);
  const goodBody = encodeBase45(goodRawBytes);

  // Locate an even byte offset of '"s' (0x22, 0x73 = 8819 = -1 + 45*16 + 2025*4 -> 'aG4')!
  let evenQuoteS = -1;
  for (let i = 0; i + 1 < goodRawBytes.length; i += 2) {
    if (goodRawBytes[i] === 0x22 && goodRawBytes[i + 1] === 0x73) { evenQuoteS = i; break; }
  }
  // If odd-aligned, use a 1-char-shifted payload so '"s' lands on an even byte offset!
  const alignEnv = evenQuoteS >= 0 ? goodEnv : makeEnv({ a: 10, s: 'ok' }, reqIdFixed);
  const alignBytes = ENC.encode(canonicalJson(alignEnv));
  const alignBody = encodeBase45(alignBytes);
  let alignedQuoteS = -1;
  for (let i = 0; i + 1 < alignBytes.length; i += 2) {
    if (alignBytes[i] === 0x22 && alignBytes[i + 1] === 0x73) { alignedQuoteS = i; break; }
  }
  assert.ok(alignedQuoteS >= 0 && alignedQuoteS % 2 === 0, `${tag}: found even-aligned '"s' at offset ${alignedQuoteS}`);
  const b45PosQuoteS = (alignedQuoteS / 2) * 3;
  // Unshadowed bad Base45 char: 'a' -> indexOf=-1; -1 + 45*16 + 2025*4 = 8819 = 0x2273 = '"s'!
  const surgicalBadCharText = 'P2POFFRAMP:1:' + alignBody.slice(0, b45PosQuoteS) + 'aG4' + alignBody.slice(b45PosQuoteS + 3);

  // Unshadowed 3-char overflow: find even-aligned '":' (0x22, 0x3a = 8762); 8762 + 65536 = 74298 = 3 + 45*31 + 2025*36 -> '3V '!
  let alignedQuoteColon = -1;
  for (let i = 0; i + 1 < alignBytes.length; i += 2) {
    if (alignBytes[i] === 0x22 && alignBytes[i + 1] === 0x3a) { alignedQuoteColon = i; break; }
  }
  assert.ok(alignedQuoteColon >= 0 && alignedQuoteColon % 2 === 0, `${tag}: found even-aligned '":' at offset ${alignedQuoteColon}`);
  const b45PosQuoteColon = (alignedQuoteColon / 2) * 3;
  const surgical3CharOverflowText = 'P2POFFRAMP:1:' + alignBody.slice(0, b45PosQuoteColon) + '3V ' + alignBody.slice(b45PosQuoteColon + 3);

  // Unshadowed 2-char overflow: odd-byte-length valid envelope ends with '}' (125); 125 + 256 = 381 = 21 + 45*8 -> 'L8'!
  const oddEnv = goodRawBytes.length % 2 === 1 ? goodEnv : makeEnv({ a: 10, s: 'ok' }, reqIdFixed);
  const oddBytes = ENC.encode(canonicalJson(oddEnv));
  assert.equal(oddBytes.length % 2, 1, `${tag}: odd envelope byte length is odd`);
  assert.equal(oddBytes[oddBytes.length - 1], 0x7d, `${tag}: odd envelope ends with '}' (0x7d)`);
  const oddBody = encodeBase45(oddBytes);
  const surgical2CharOverflowText = 'P2POFFRAMP:1:' + oddBody.slice(0, -2) + 'L8';

  // Unshadowed UTF-8 fatal:true check: valid envelope containing U+FFFD (\uFFFD) where UTF-8 bytes 0xEF 0xBF 0xBD are replaced with 0xFF!
  const fffdEnv = makeEnv({ u: '\uFFFD' }, reqIdFixed);
  const fffdRaw = ENC.encode(canonicalJson(fffdEnv));
  let fffdOff = -1;
  for (let i = 0; i + 2 < fffdRaw.length; i++) {
    if (fffdRaw[i] === 0xef && fffdRaw[i + 1] === 0xbf && fffdRaw[i + 2] === 0xbd) { fffdOff = i; break; }
  }
  assert.ok(fffdOff >= 0, `${tag}: located UTF-8 U+FFFD bytes in valid envelope`);
  const surgicalInvalidUtf8Bytes = concat(fffdRaw.subarray(0, fffdOff), Uint8Array.of(0xff), fffdRaw.subarray(fffdOff + 3));
  const surgicalInvalidUtf8Text = 'P2POFFRAMP:1:' + encodeBase45(surgicalInvalidUtf8Bytes);

  // Unshadowed UTF-8 ignoreBOM:true check: prepend UTF-8 BOM (0xEF, 0xBB, 0xBF) to valid canonical envelope bytes!
  const surgicalBomText = 'P2POFFRAMP:1:' + encodeBase45(concat(Uint8Array.of(0xef, 0xbb, 0xbf), goodRawBytes));

  // Unshadowed nested non-canonical array object check (M5-37): payloadSha256 matches the non-canonical payload so ONLY canonical() array recursion rejects!
  const nonCanonNestedPayloadRaw = '{"items":[{"b":2,"a":1}]}';
  const nestedNonCanonEnv = makeEnv({ items: [{ a: 1, b: 2 }] }, reqIdFixed);
  const nestedNonCanonRaw = `{"payload":${nonCanonNestedPayloadRaw},"payloadSha256":${JSON.stringify(sha256Hex(nonCanonNestedPayloadRaw))},"protocol":"p2p-offramp-qr","requestId":${JSON.stringify(reqIdFixed)},"v":1}`;

  for (const [label, text] of [
    // Exact 13-char spoofed prefix so text.slice(13) would decode goodEnv cleanly if startsWith(prefix) were removed!
    ['spoofed-13char-prefix', 'WRONGPREFI:1:' + goodBody],
    ['valid-over-3085', over3085Text],
    ['mod3-eq-1', 'P2POFFRAMP:1:' + goodBody + '0'],
    ['surgical-bad-base45-char-aG4', surgicalBadCharText],
    ['surgical-2char-overflow-L8', surgical2CharOverflowText],
    ['surgical-3char-overflow-3Vspace', surgical3CharOverflowText],
    ['surgical-invalid-utf8-0xff-vs-fffd', surgicalInvalidUtf8Text],
    ['surgical-utf8-bom-prefix', surgicalBomText],
    ['non-canonical-key-order', makeEnvelopeText(goodEnv, { rawOverride: JSON.stringify({ v: 1, protocol: 'p2p-offramp-qr', requestId: goodEnv.requestId, payload: goodPayload, payloadSha256: goodEnv.payloadSha256 }) })],
    ['non-canonical-nested-array-object', makeEnvelopeText(nestedNonCanonEnv, { rawOverride: nestedNonCanonRaw })],
    ['wrong-payloadSha256', makeEnvelopeText({ ...goodEnv, payloadSha256: '0'.repeat(64) })],
    ['wrong-protocol', makeEnvelopeText({ ...goodEnv, protocol: 'other-proto' })],
    ['wrong-version', makeEnvelopeText({ ...goodEnv, v: 2 })],
    ['bad-requestId', makeEnvelopeText({ ...goodEnv, requestId: 'UPPER' + '0'.repeat(27) })],
  ]) {
    assert.throws(() => readPublicEnvelope(text), `${tag} qrBad=${label}: rejected by readPublicEnvelope`);
  }

  // 3. noQrAuthority against synthetic page.evaluate snapshots (including exact 4,000,000 pixel boundary & keydown + C4 complete refusal matrix)!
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
          sent: [{ keys: ['height', 'id', 'kind', 'pixels', 'width'], kind: 'decode', width: 1000, height: 1000, pixelBytes: 4_000_000 }],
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
  const makeActivityMsg = (overrides = {}) => ({
    keys: ['generation', 'operation', 'requestId', 'version'],
    operation: 'activity',
    version: 1,
    requestId: 1,
    generation: 0,
    activityInput: { trusted: true, dispatching: true, type: 'pointerdown' },
    ...overrides,
  });
  const fakePage = snap => ({ evaluate: async () => snap });

  const okSnap = await noQrAuthority(fakePage(makeSnapshot()));
  assert.equal(okSnap.observed.workers.length, 2, `${tag}: clean snapshot with exact 4,000,000 decode pixels passes noQrAuthority`);

  // allowTrustedActivity=true with both pointerdown and keydown between unlock and lock!
  for (const inputType of ['pointerdown', 'keydown']) {
    const trustedSnap = makeSnapshot();
    trustedSnap.observed.privateOperations = ['init', 'unlock', 'activity', 'lock'];
    trustedSnap.observed.workers[0].sent = [
      makeActivityMsg({ activityInput: { trusted: true, dispatching: true, type: inputType } }),
    ];
    await assert.doesNotReject(
      () => noQrAuthority(fakePage(trustedSnap), { expectedPrivateOperations: ['unlock', 'lock'], allowTrustedActivity: true }),
      `${tag} inputType=${inputType}: trusted activity between unlock and lock passes noQrAuthority`,
    );
  }

  // Complete refusal matrix for noQrAuthority (kills all 9 C4 surviving mutants + every guard)!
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
    // Unshadowed M5-19: privateOps=['unlock','activity','create','lock'] matches L185 & L187; ONLY L184 expectedPrivateOperations===['unlock','lock'] rejects!
    ['allowTrusted-wrong-expected-ops', s => {
      s.observed.privateOperations = ['init', 'unlock', 'activity', 'create', 'lock'];
      s.observed.workers[0].sent = [makeActivityMsg()];
    }, { expectedPrivateOperations: ['unlock', 'create', 'lock'], allowTrustedActivity: true }],
    // Unshadowed M5-20: activity before unlock / after lock!
    ['activity-before-unlock', s => {
      s.observed.privateOperations = ['init', 'activity', 'unlock', 'lock'];
      s.observed.workers[0].sent = [makeActivityMsg()];
    }, { expectedPrivateOperations: ['unlock', 'lock'], allowTrustedActivity: true }],
    ['activity-after-lock', s => {
      s.observed.privateOperations = ['init', 'unlock', 'lock', 'activity'];
      s.observed.workers[0].sent = [makeActivityMsg()];
    }, { expectedPrivateOperations: ['unlock', 'lock'], allowTrustedActivity: true }],
    // Unshadowed M5-24: privateOperations & expectedPrivateOperations match ['activity'] so L187 & L209 pass; ONLY L193 (allowTrustedActivity === true) rejects!
    ['activity-msg-when-disallowed-unshadowed', s => {
      s.observed.privateOperations = ['init', 'activity'];
      s.observed.workers[0].sent = [makeActivityMsg()];
    }, { expectedPrivateOperations: ['activity'], allowTrustedActivity: false }],
    // Unshadowed M5-25/M5-27/M5-28: activity message keys, version, requestId, generation, dispatching, type!
    ['activity-extra-key', s => {
      s.observed.privateOperations = ['unlock', 'activity', 'lock'];
      s.observed.workers[0].sent = [makeActivityMsg({ keys: ['extra', 'generation', 'operation', 'requestId', 'version'] })];
    }, { expectedPrivateOperations: ['unlock', 'lock'], allowTrustedActivity: true }],
    ['activity-bad-version', s => {
      s.observed.privateOperations = ['unlock', 'activity', 'lock'];
      s.observed.workers[0].sent = [makeActivityMsg({ version: 2 })];
    }, { expectedPrivateOperations: ['unlock', 'lock'], allowTrustedActivity: true }],
    ['activity-zero-requestId', s => {
      s.observed.privateOperations = ['unlock', 'activity', 'lock'];
      s.observed.workers[0].sent = [makeActivityMsg({ requestId: 0 })];
    }, { expectedPrivateOperations: ['unlock', 'lock'], allowTrustedActivity: true }],
    ['activity-float-requestId', s => {
      s.observed.privateOperations = ['unlock', 'activity', 'lock'];
      s.observed.workers[0].sent = [makeActivityMsg({ requestId: 1.5 })];
    }, { expectedPrivateOperations: ['unlock', 'lock'], allowTrustedActivity: true }],
    ['activity-neg-generation', s => {
      s.observed.privateOperations = ['unlock', 'activity', 'lock'];
      s.observed.workers[0].sent = [makeActivityMsg({ generation: -1 })];
    }, { expectedPrivateOperations: ['unlock', 'lock'], allowTrustedActivity: true }],
    ['activity-float-generation', s => {
      s.observed.privateOperations = ['unlock', 'activity', 'lock'];
      s.observed.workers[0].sent = [makeActivityMsg({ generation: 0.5 })];
    }, { expectedPrivateOperations: ['unlock', 'lock'], allowTrustedActivity: true }],
    ['untrusted-activity', s => {
      s.observed.privateOperations = ['unlock', 'activity', 'lock'];
      s.observed.workers[0].sent = [makeActivityMsg({ activityInput: { trusted: false, dispatching: true, type: 'keydown' } })];
    }, { expectedPrivateOperations: ['unlock', 'lock'], allowTrustedActivity: true }],
    ['activity-not-dispatching', s => {
      s.observed.privateOperations = ['unlock', 'activity', 'lock'];
      s.observed.workers[0].sent = [makeActivityMsg({ activityInput: { trusted: true, dispatching: false, type: 'keydown' } })];
    }, { expectedPrivateOperations: ['unlock', 'lock'], allowTrustedActivity: true }],
    ['activity-bad-input-type', s => {
      s.observed.privateOperations = ['unlock', 'activity', 'lock'];
      s.observed.workers[0].sent = [makeActivityMsg({ activityInput: { trusted: true, dispatching: true, type: 'click' } })];
    }, { expectedPrivateOperations: ['unlock', 'lock'], allowTrustedActivity: true }],
    // Unshadowed M5-34: activity count mismatch between privateOperations and worker.sent!
    ['activity-count-mismatch', s => {
      s.observed.privateOperations = ['init', 'unlock', 'activity', 'lock'];
      s.observed.workers[0].sent = [];
    }, { expectedPrivateOperations: ['unlock', 'lock'], allowTrustedActivity: true }],
    ['classic-worker', s => { s.observed.workers[0].type = 'classic'; }],
    ['cross-origin-worker', s => { s.observed.workers[0].url = 'http://127.0.0.1:9999/assets/vault.worker-Abc.js'; }],
    ['unknown-worker-name', s => { s.observed.workers[0].url = 'http://127.0.0.1:4123/assets/evil.worker-Abc.js'; }],
    ['unterminated-decode-worker', s => { s.observed.workers[1].terminated = 0; }],
    // Unshadowed M5-30/M5-31: decode worker message keys, kind, pixelBytes formula & max!
    ['decode-extra-key', s => { s.observed.workers[1].sent[0].keys = ['extra', 'height', 'id', 'kind', 'pixels', 'width']; }],
    ['decode-wrong-kind', s => { s.observed.workers[1].sent[0].kind = 'encode'; }],
    ['decode-pixelBytes-formula-mismatch', s => { s.observed.workers[1].sent[0].width = 100; s.observed.workers[1].sent[0].height = 100; s.observed.workers[1].sent[0].pixelBytes = 39_996; }],
    ['oversized-decode-pixels', s => { s.observed.workers[1].sent[0].width = 1001; s.observed.workers[1].sent[0].height = 1001; s.observed.workers[1].sent[0].pixelBytes = 4_008_004; }],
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

    await assert.rejects(() => verifyNak('relative/nak'), /Set P2P_NAK to the absolute path/, `${tag}: relative binary rejected`);
    await assert.rejects(() => verifyNak(base), /must name a regular file/, `${tag}: directory path rejected`);
    await assert.rejects(() => verifyNak(fakeBin), /does not match the release digest/, `${tag}: digest mismatch rejected before execFile`);

    // Explicit undefined & 0-arg verifyNak() read process.env.P2P_NAK by default (M1), isolated from ambient env in try/finally!
    const hadP2pNak = Object.prototype.hasOwnProperty.call(process.env, 'P2P_NAK');
    const origP2pNak = process.env.P2P_NAK;
    try {
      delete process.env.P2P_NAK;
      await assert.rejects(() => verifyNak(undefined), /Set P2P_NAK to the absolute path/, `${tag}: undefined binary rejected when P2P_NAK unset`);
      await assert.rejects(() => verifyNak(), /Set P2P_NAK to the absolute path/, `${tag}: 0-arg verifyNak rejects unset P2P_NAK`);
      process.env.P2P_NAK = fakeBin;
      await assert.rejects(() => verifyNak(), /does not match the release digest/, `${tag}: 0-arg verifyNak reads process.env.P2P_NAK`);
    } finally {
      if (hadP2pNak) process.env.P2P_NAK = origP2pNak;
      else delete process.env.P2P_NAK;
    }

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

  // 1. resolveChromiumPath: explicit env, 0-arg process.env default & full mocked-fs branch matrix (H3)!
  assert.equal(resolveChromiumPath({ P2P_CHROMIUM: '/custom/chrome' }), '/custom/chrome', `${tag}: P2P_CHROMIUM takes top precedence`);
  const hadP2pChromium = Object.prototype.hasOwnProperty.call(process.env, 'P2P_CHROMIUM');
  const origP2pChromium = process.env.P2P_CHROMIUM;
  try {
    process.env.P2P_CHROMIUM = '/env/default-chrome';
    assert.equal(resolveChromiumPath(), '/env/default-chrome', `${tag}: 0-arg resolveChromiumPath reads process.env.P2P_CHROMIUM`);
  } finally {
    if (hadP2pChromium) process.env.P2P_CHROMIUM = origP2pChromium;
    else delete process.env.P2P_CHROMIUM;
  }

  // Isolated offline subprocess with syncBuiltinESMExports() mocking node:fs to verify every resolveChromiumPath branch!
  const chromiumModuleUrl = new URL('../../../scripts/lib/chromium-path.mjs', import.meta.url).href;
  const mockFsScript = `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
let state = { existing: new Set(), dirs: new Map(), throwDirs: new Set() };
fs.existsSync = p => state.existing.has(p);
fs.readdirSync = p => {
  if (state.throwDirs.has(p)) throw new Error('ENOENT:' + p);
  if (!state.dirs.has(p)) throw new Error('ENOENT:' + p);
  return state.dirs.get(p);
};
syncBuiltinESMExports();
const { resolveChromiumPath } = await import(${JSON.stringify(chromiumModuleUrl)});

const results = {};
// Case A: system /usr/bin/chromium takes precedence over bundled browsers
state = { existing: new Set(['/usr/bin/chromium', '/opt/pw-browsers/chromium-1200/chrome-linux/chrome']), dirs: new Map([['/opt/pw-browsers', ['chromium-1200']]]), throwDirs: new Set() };
results.systemPath = resolveChromiumPath({});
results.envOverSystem = resolveChromiumPath({ P2P_CHROMIUM: '/override/chrome' });

// Case B: numeric descending sort (chromium-1200 > chromium-999, unlike lexicographic 'chromium-999' > 'chromium-1200') + regex filter + chrome-linux* prefix filter!
state = {
  existing: new Set([
    '/opt/pw-browsers/chromium-999/chrome-linux/chrome',
    '/opt/pw-browsers/chromium-1200/other-bin/chrome',
    '/opt/pw-browsers/chromium-1200/chrome-linux64/chrome',
    '/opt/pw-browsers/chromium-9999-extra/chrome-linux/chrome',
    '/opt/pw-browsers/firefox-2000/chrome-linux/chrome',
  ]),
  dirs: new Map([
    ['/opt/pw-browsers', ['chromium-999', 'chromium-1200', 'chromium-9999-extra', 'firefox-2000', 'chromium-abc']],
    ['/opt/pw-browsers/chromium-1200', ['other-bin', 'chrome-linux64']],
    ['/opt/pw-browsers/chromium-999', ['chrome-linux']],
  ]),
  throwDirs: new Set(),
};
results.newestNumeric = resolveChromiumPath({});

// Case C: newest build missing chrome binary or unreadable falls through to older valid build!
state = {
  existing: new Set(['/opt/pw-browsers/chromium-999/chrome-linux/chrome']),
  dirs: new Map([
    ['/opt/pw-browsers', ['chromium-1300', 'chromium-1200', 'chromium-999']],
    ['/opt/pw-browsers/chromium-1200', ['chrome-linux64']],
    ['/opt/pw-browsers/chromium-999', ['chrome-linux']],
  ]),
  throwDirs: new Set(['/opt/pw-browsers/chromium-1300']),
};
results.fallthrough = resolveChromiumPath({});

// Case D: unreadable /opt/pw-browsers returns undefined
state = { existing: new Set(), dirs: new Map(), throwDirs: new Set(['/opt/pw-browsers']) };
results.missingRoot = resolveChromiumPath({}) === undefined;

// Case E: readable /opt/pw-browsers with no existing chrome executable returns undefined
state = {
  existing: new Set(),
  dirs: new Map([
    ['/opt/pw-browsers', ['chromium-1000']],
    ['/opt/pw-browsers/chromium-1000', ['chrome-linux']],
  ]),
  throwDirs: new Set(),
};
results.noCandidate = resolveChromiumPath({}) === undefined;

console.log(JSON.stringify(results));
`;
  const rChrome = spawnSync(process.execPath, ['--input-type=module', '-e', mockFsScript], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(rChrome.status, 0, `${tag}: mocked-fs resolveChromiumPath subprocess exits 0: ${rChrome.stderr}`);
  assert.deepEqual(
    JSON.parse(rChrome.stdout),
    {
      systemPath: '/usr/bin/chromium',
      envOverSystem: '/override/chrome',
      newestNumeric: '/opt/pw-browsers/chromium-1200/chrome-linux64/chrome',
      fallthrough: '/opt/pw-browsers/chromium-999/chrome-linux/chrome',
      missingRoot: true,
      noCandidate: true,
    },
    `${tag}: resolveChromiumPath honors exact precedence, regex filter, numeric descending sort, chrome-linux* filter & fallbacks`,
  );

  // 2. isMain: imported module, query/hash, direct & symlinked entry, missing argv[1], AND all 7 eval/print flags (H4)!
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

    // Stdin execution (no argv[1]) MUST return false!
    const stdinCode = `import { isMain } from ${JSON.stringify(isMainUrl)}; console.log(JSON.stringify(isMain(${JSON.stringify('file://' + entryScript)})));`;
    const rStdin = spawnSync(process.execPath, ['--input-type=module'], { cwd: base, input: stdinCode, encoding: 'utf8', timeout: 30_000 });
    assert.equal(rStdin.status, 0, `${tag} isMain=stdin: exits 0: ${rStdin.stderr}`);
    assert.equal(JSON.parse(rStdin.stdout), false, `${tag} isMain=stdin: missing argv[1] returns false`);

    // ALL 7 eval/print execArgv flag forms (-e, -p, -pe, --eval, --print, --eval=..., --print=...) with entryScript as argv[1] MUST return false (H4)!
    const evalExpr = `import(${JSON.stringify(isMainUrl)}).then(m => console.log('ISMAIN:' + JSON.stringify(m.isMain(${JSON.stringify('file://' + entryScript)}))))`;
    for (const [label, nodeArgs] of [
      ['-e', ['-e', evalExpr, entryScript]],
      ['-p', ['-p', evalExpr, entryScript]],
      ['-pe', ['-pe', evalExpr, entryScript]],
      ['--eval', ['--eval', evalExpr, entryScript]],
      ['--print', ['--print', evalExpr, entryScript]],
      ['--eval=', [`--eval=${evalExpr}`, entryScript]],
      ['--print=', ['--print=1', evalExpr, entryScript]],
    ]) {
      const rEval = spawnSync(process.execPath, nodeArgs, { cwd: base, encoding: 'utf8', timeout: 30_000 });
      assert.equal(rEval.status, 0, `${tag} isMain=${label}: exits 0: ${rEval.stderr}`);
      assert.equal(rEval.stdout.includes('ISMAIN:false'), true, `${tag} isMain=${label}: eval/print mode never reports true even when argv[1] matches; got ${rEval.stdout}`);
    }
  });

  // 3. verifyLocalBackup (scripts/lib/verify-local-backup-browser.mjs) including exact Buffer content verification (M2)!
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
              assert.equal(Buffer.isBuffer(fileObj.buffer) && Buffer.compare(fileObj.buffer, backupBuf) === 0, true, `${tag}: setInputFiles passes exact backup bytes`);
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
          textContent: async () => receiptText ?? `Status: Backup file authenticated against profile ${row.profileId}, revision ${row.revision}. Done.`,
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
