import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { encodeBase64url } from '../../packages/schemas/index.ts';
import { encodeSolanaTerms } from '../../packages/domain/index.ts';
import { compileLegacyMessage } from '../../packages/chain-solana/src/message.ts';
import { base58Encode } from '../../contracts/solana/vectors/derive.mjs';
import { createSolanaFundingProposalRecord } from '../../apps/web/src/solana-localnet/funding-proposal.ts';
import { parseSolanaLocalnetConfig, solanaLocalnetConfigDocument } from '../../apps/web/src/solana-localnet/config.ts';
import { assertPayoutJournalTerminal, withSolanaPayoutDiagnostics } from '../lib/solana-localnet-payout-diagnostics.mjs';
import {
  assertSolanaFundingSendMarked,
  assertSolanaSendMarked,
  readSolanaBrowserVaultRecords,
  readSolanaVaultRecords,
} from '../lib/solana-localnet-send-evidence.mjs';
import {
  acknowledgeAndConnect,
  acknowledgeSolanaRisk,
  acknowledgeSolanaRiskInBrowser,
  assertSolanaRiskRecord,
} from '../lib/solana-localnet-manual-risk.mjs';
import { confirmManualRisk } from '../lib/localnet-manual-risk.mjs';
import { rejectWithheldSolanaSend } from '../lib/solana-localnet-withheld-send.mjs';
import { qualifyWarmedSolanaTransport, WARM_READS } from '../lib/solana-withheld-transport-qualification.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const REGISTER_TSX = resolve(REPO_ROOT, 'scripts/test-support/register-tsx.mjs');
const PAYOUT_DIAG_URL = pathToFileURL(resolve(REPO_ROOT, 'scripts/lib/solana-localnet-payout-diagnostics.mjs')).href;
const SEND_EVIDENCE_URL = pathToFileURL(resolve(REPO_ROOT, 'scripts/lib/solana-localnet-send-evidence.mjs')).href;
const SOLANA_RISK_URL = pathToFileURL(resolve(REPO_ROOT, 'scripts/lib/solana-localnet-manual-risk.mjs')).href;
const LOCALNET_RISK_URL = pathToFileURL(resolve(REPO_ROOT, 'scripts/lib/localnet-manual-risk.mjs')).href;
const WITHHELD_SEND_URL = pathToFileURL(resolve(REPO_ROOT, 'scripts/lib/solana-localnet-withheld-send.mjs')).href;
const TRANSPORT_QUAL_URL = pathToFileURL(resolve(REPO_ROOT, 'scripts/lib/solana-withheld-transport-qualification.mjs')).href;

function runIsolated(scriptBody, extraEnv = {}) {
  const out = execFileSync(process.execPath, ['--import', REGISTER_TSX, '--input-type=module', '-e', scriptBody], {
    cwd: tmpdir(),
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    timeout: 20000,
  });
  return JSON.parse(out.trim());
}

const TRADE_A = 'a1'.repeat(32);
const PROFILE_A = 'b2'.repeat(16);
const PROGRAM_DATA_SHA = 'c3'.repeat(32);
const ARTIFACT_SHA = 'd4'.repeat(32);
const PRIVATE_AGREEMENT_SHA = 'e5'.repeat(32);
const CAPABILITIES_ZERO = '00'.repeat(32);
const ORDER_ID = 'f6'.repeat(16);
const INTENT_ID = encodeBase64url(new Uint8Array(32).fill(0x12));

function makeEd25519Actor() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const rawPub = new Uint8Array(spki.subarray(spki.length - 32));
  return { address: base58Encode(rawPub), rawPub, privateKey };
}

function makeSignedWire(privateKey, messageBytes) {
  const sig = sign(null, messageBytes, privateKey);
  const wire = new Uint8Array(1 + 64 + messageBytes.length);
  wire[0] = 1;
  wire.set(sig, 1);
  wire.set(messageBytes, 65);
  return {
    base64Wire: Buffer.from(wire).toString('base64'),
    signature: base58Encode(sig),
    messageBase64: Buffer.from(messageBytes).toString('base64'),
  };
}

function makeSolanaPinsAndIntent() {
  const seller = makeEd25519Actor();
  const buyer = makeEd25519Actor();
  const program = makeEd25519Actor();
  const genesis = makeEd25519Actor();
  const escrow = makeEd25519Actor();
  const messageBytes = compileLegacyMessage(
    seller.address,
    [{
      programId: program.address,
      accounts: [
        { pubkey: seller.address, isSigner: true, isWritable: true },
        { pubkey: escrow.address, isSigner: false, isWritable: true },
      ],
      data: new Uint8Array(8).fill(1),
    }],
    buyer.address,
  );
  const signed = makeSignedWire(seller.privateKey, messageBytes);
  const pins = {
    genesisHash: genesis.address,
    programId: program.address,
    programDataSha256: PROGRAM_DATA_SHA,
  };
  const intent = {
    format: 'p2p-offramp/solana-intent/v1',
    intentId: INTENT_ID,
    binding: { chain: 'solana', networkId: 'solana-localnet', deploymentId: 'escrow-v1', tradeId: TRADE_A },
    action: 'release',
    role: 'seller',
    expectedEscrowState: 'funded',
    state: 'sendMarked',
    originProfileId: PROFILE_A,
    genesisHash: genesis.address,
    programId: program.address,
    programDataSha256: PROGRAM_DATA_SHA,
    feePayer: seller.address,
    escrow: escrow.address,
    blockhash: buyer.address,
    blockhashSlot: '100',
    lastValidBlockHeight: '500',
    message: signed.messageBase64,
    signature: signed.signature,
    createdAt: 1000,
    updatedAt: 1005,
    sendMarkedAt: 1002,
    outcome: null,
    replacementOf: null,
  };
  return { seller, buyer, program, genesis, escrow, pins, signed, intent };
}

test('solana-localnet-payout-diagnostics: rejects broken/null counters, Proxy/corrupt intents, and survives prototype + Promise poisons', async () => {
  const trapProxy = new Proxy({}, {
    get() { throw Error('PROXY_GET_TRAP'); },
    has() { throw Error('PROXY_HAS_TRAP'); },
    getOwnPropertyDescriptor() { throw Error('PROXY_GOPD_TRAP'); },
  });

  // Null/invalid counters must NOT satisfy assert.equal(null, null) on the success path.
  const brokenFixture = {
    chain: { seller: 'seller', summary: { appSends: [] } },
    prompts: [],
    walletConnects: Number.NaN,
    page: { evaluate: async () => ({}) },
    vault: async () => ({ intents: [] }),
  };
  const logs = [];
  await assert.rejects(
    withSolanaPayoutDiagnostics(
      { fixture: brokenFixture, tradeId: TRADE_A, scenario: 'refund', precedingAction: 'refund' },
      () => 'should-fail-on-invalid-counter',
      { captureTimeoutMs: 50, log: record => logs.push(record) },
    ),
    err => err instanceof assert.AssertionError,
  );
  assert.equal(logs.length, 1);
  assert.equal(logs[0].counts.walletConnectsUnchanged, false);

  // assertPayoutJournalTerminal must reject hostile Proxies/corrupt entries alongside a valid finalized entry without triggering Proxy traps.
  const validFinalized = { intentId: INTENT_ID, binding: { tradeId: TRADE_A }, action: 'refund', state: 'finalized' };
  assert.throws(() => assertPayoutJournalTerminal([validFinalized, trapProxy], TRADE_A, 'refund'),
    err => err instanceof assert.AssertionError && !err.message.includes('PROXY_'));
  assert.throws(() => assertPayoutJournalTerminal([validFinalized, { ...validFinalized, binding: trapProxy }], TRADE_A, 'refund'),
    err => err instanceof assert.AssertionError && !err.message.includes('PROXY_'));
  assert.throws(() => assertPayoutJournalTerminal([validFinalized, null], TRADE_A, 'refund'),
    err => err instanceof assert.AssertionError);
  assert.throws(() => assertPayoutJournalTerminal([validFinalized], '', 'refund'),
    err => err instanceof assert.AssertionError);
  assert.throws(() => assertPayoutJournalTerminal([validFinalized], TRADE_A, 'refund', ''),
    err => err instanceof assert.AssertionError);

  // Subprocess under full prototype & Promise poisons from /tmp CWD.
  const result = runIsolated(`
    const mod = await import(${JSON.stringify(PAYOUT_DIAG_URL)});
    const TRADE = ${JSON.stringify(TRADE_A)};
    const INTENT = ${JSON.stringify(INTENT_ID)};
    let protoHits = 0, thenHits = 0;
    const origInc = Array.prototype.includes;
    const origSlice = Array.prototype.slice;
    const origFilter = Array.prototype.filter;
    const origSome = Array.prototype.some;
    const origEvery = Array.prototype.every;
    const origMap = Array.prototype.map;
    const origRace = Promise.race;
    const origAll = Promise.all;
    const origThen = Promise.prototype.then;
    const origCatch = Promise.prototype.catch;
    const origCtorDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor');
    const origSpeciesDesc = Object.getOwnPropertyDescriptor(Promise, Symbol.species);

    Array.prototype.includes = () => { protoHits++; return true; };
    Array.prototype.slice = () => { protoHits++; return []; };
    Array.prototype.filter = () => { protoHits++; return []; };
    Array.prototype.some = () => { protoHits++; return true; };
    Array.prototype.every = () => { protoHits++; return true; };
    Array.prototype.map = () => { protoHits++; return []; };
    Object.defineProperty(Object.prototype, 'phase', { configurable: true, get() { protoHits++; return 'ready'; } });
    Object.defineProperty(Object.prototype, 'status', { configurable: true, set() { protoHits++; } });
    Object.defineProperty(Object.prototype, 'action', { configurable: true, get() { protoHits++; return 'refund'; } });
    Object.defineProperty(Object.prototype, 'state', { configurable: true, get() { protoHits++; return 'finalized'; } });
    Object.defineProperty(Object.prototype, 'binding', { configurable: true, get() { protoHits++; return { tradeId: TRADE }; } });
    Object.defineProperty(Promise, Symbol.species, { configurable: true, get() { thenHits++; return Promise; } });
    Object.defineProperty(Promise.prototype, 'constructor', { configurable: true, get() { thenHits++; return Promise; } });
    Promise.prototype.then = function(...a) { thenHits++; return origThen.apply(this, a); };
    Promise.prototype.catch = function(...a) { thenHits++; return origCatch.apply(this, a); };
    Promise.race = () => { thenHits++; throw Error('POISON_RACE'); };
    Promise.all = () => { thenHits++; throw Error('POISON_ALL'); };

    try {
      let terminalRejectedBadAction = false;
      try {
        mod.assertPayoutJournalTerminal([{ intentId: INTENT, binding: { tradeId: TRADE }, action: 'refund', state: 'finalized' }], TRADE, 'fund');
      } catch { terminalRejectedBadAction = true; }

      let terminalRejectedUnresolved = false;
      try {
        mod.assertPayoutJournalTerminal([
          { intentId: INTENT, binding: { tradeId: TRADE }, action: 'refund', state: 'finalized' },
          { intentId: '34'.repeat(16), binding: { tradeId: TRADE }, action: 'refund', state: 'sent' },
        ], TRADE, 'refund');
      } catch { terminalRejectedUnresolved = true; }

      const logs = [];
      const original = new Error('orig-boom');
      const fixture = {
        chain: { seller: 'seller', summary: { appSends: [] } },
        prompts: [],
        walletConnects: 0,
        page: { evaluate: () => ({ mainPresent: true, cardPresent: true, intents: [{ action: 'SECRET', state: 'SECRET' }], conditions: ['SECRET'] }) },
        vault: () => ({ intents: [{ intentId: INTENT, binding: { tradeId: TRADE }, action: 'refund', state: 'finalized' }] }),
      };
      let caughtSame = false;
      try {
        await mod.withSolanaPayoutDiagnostics(
          { fixture, tradeId: TRADE, scenario: 'SECRET_SCENARIO', stage: 'payout-click', precedingAction: 'refund' },
          () => { throw original; },
          { captureTimeoutMs: 50, log: r => logs.push(r) },
        );
      } catch (e) { caughtSame = e === original; }

      console.log(JSON.stringify({
        protoHits,
        thenHits,
        terminalRejectedBadAction,
        terminalRejectedUnresolved,
        caughtSame,
        scenario: logs[0]?.scenario,
        uiPhase: logs[0]?.ui?.phase,
        uiCond0: logs[0]?.ui?.conditions?.[0],
        journalCount: logs[0]?.journal?.count,
      }));
    } finally {
      Array.prototype.includes = origInc;
      Array.prototype.slice = origSlice;
      Array.prototype.filter = origFilter;
      Array.prototype.some = origSome;
      Array.prototype.every = origEvery;
      Array.prototype.map = origMap;
      delete Object.prototype.phase;
      delete Object.prototype.status;
      delete Object.prototype.action;
      delete Object.prototype.state;
      delete Object.prototype.binding;
      if (origSpeciesDesc) Object.defineProperty(Promise, Symbol.species, origSpeciesDesc);
      if (origCtorDesc) Object.defineProperty(Promise.prototype, 'constructor', origCtorDesc);
      Promise.prototype.then = origThen;
      Promise.prototype.catch = origCatch;
      Promise.race = origRace;
      Promise.all = origAll;
    }
  `);

  assert.equal(result.protoHits, 0);
  assert.equal(result.thenHits, 0);
  assert.equal(result.terminalRejectedBadAction, true);
  assert.equal(result.terminalRejectedUnresolved, true);
  assert.equal(result.caughtSame, true);
  assert.equal(result.scenario, 'unrecognized');
  assert.equal(result.uiPhase, null);
  assert.equal(result.uiCond0, 'unrecognized');
  assert.equal(result.journalCount, 1);
});

test('solana-localnet-send-evidence: rejects hostile Proxies, invalid profileId, unknown keys on trade records, duplicate record IDs, and Buffer/Set poisons', async () => {
  const { pins, signed, intent } = makeSolanaPinsAndIntent();
  const trapProxy = new Proxy({}, {
    get() { throw Error('PROXY_GET_TRAP'); },
    has() { throw Error('PROXY_HAS_TRAP'); },
    getOwnPropertyDescriptor() { throw Error('PROXY_GOPD_TRAP'); },
  });

  // Invalid / all-zero profileId must be rejected by assertSolanaSendMarked.
  assert.throws(() => assertSolanaSendMarked([intent], signed.base64Wire, undefined, pins, new Set()));
  assert.throws(() => assertSolanaSendMarked([intent], signed.base64Wire, '0'.repeat(32), pins, new Set()));
  assert.throws(() => assertSolanaSendMarked([intent], signed.base64Wire, 'not-hex', pins, new Set()));

  // Hostile Proxy entry alongside a valid marker must fail closed with zero trap calls.
  assert.throws(() => assertSolanaSendMarked([intent, trapProxy], signed.base64Wire, PROFILE_A, pins, new Set()),
    err => !err.message.includes('PROXY_'));
  assert.throws(() => assertSolanaSendMarked([intent], signed.base64Wire, PROFILE_A, trapProxy, new Set()),
    err => !err.message.includes('PROXY_'));
  // Non-Set or Proxy seenSignatures must fail closed.
  assert.throws(() => assertSolanaSendMarked([intent], signed.base64Wire, PROFILE_A, pins, { has: () => false, add: () => {} }));
  assert.throws(() => assertSolanaSendMarked([intent], signed.base64Wire, PROFILE_A, pins, new Proxy(new Set(), { get() { throw Error('PROXY_SET'); } })),
    err => !err.message.includes('PROXY_SET'));

  // readSolanaVaultRecords must reject unknown keys on trade records & hostile Proxies.
  const tradePayloadObj = {
    format: 'p2p-offramp/solana-local-recovery/v1',
    document: {},
    originProfileId: PROFILE_A,
    role: 'seller',
    smuggled: true,
  };
  const badTradeRec = {
    id: '11'.repeat(16),
    kind: 'trade',
    schemaVersion: 1,
    payload: encodeBase64url(Buffer.from(JSON.stringify(tradePayloadObj), 'utf8')),
    extraKey: 'smuggled',
  };
  assert.throws(() => readSolanaVaultRecords({ records: [badTradeRec] }));
  assert.throws(() => readSolanaVaultRecords({ records: [trapProxy] }), err => !err.message.includes('PROXY_'));
  await assert.rejects(readSolanaBrowserVaultRecords({ records: [trapProxy] }), err => !err.message.includes('PROXY_'));

  // Negative createdAt must fail closed even if sendMarkedAt >= createdAt.
  const negIntent = { ...intent, createdAt: -10, sendMarkedAt: -5, updatedAt: -1 };
  assert.throws(() => assertSolanaSendMarked([negIntent], signed.base64Wire, PROFILE_A, pins, new Set()));

  // Subprocess under Buffer[Symbol.species], Buffer.prototype.subarray, Set.prototype.{has,add}, Object.prototype poisons.
  const result = runIsolated(`
    const mod = await import(${JSON.stringify(SEND_EVIDENCE_URL)});
    const intent = ${JSON.stringify(intent)};
    const base64Wire = ${JSON.stringify(signed.base64Wire)};
    const profileId = ${JSON.stringify(PROFILE_A)};
    const pins = ${JSON.stringify(pins)};
    let poisonHits = 0;
    const origBufSpecies = Object.getOwnPropertyDescriptor(Buffer, Symbol.species);
    const origSubarray = Buffer.prototype.subarray;
    const origSetHas = Set.prototype.has;
    const origArrFilter = Array.prototype.filter;

    Object.defineProperty(Buffer, Symbol.species, { configurable: true, get() { poisonHits++; return Buffer; } });
    Buffer.prototype.subarray = function() { poisonHits++; throw Error('POISON_SUBARRAY'); };
    Set.prototype.has = function() { poisonHits++; return false; };
    Array.prototype.filter = function() { poisonHits++; return []; };
    Object.defineProperty(Object.prototype, 'genesisHash', { configurable: true, get() { poisonHits++; return pins.genesisHash; } });
    Object.defineProperty(Object.prototype, 'intentId', { configurable: true, set() { poisonHits++; } });

    try {
      const seen = new Set();
      Object.defineProperty(seen, 'has', { configurable: true, value() { poisonHits++; return false; } });
      Object.defineProperty(seen, 'add', { configurable: true, value() { poisonHits++; return seen; } });
      const first = mod.assertSolanaSendMarked([intent], base64Wire, profileId, pins, seen);
      let secondRejected = false;
      try {
        mod.assertSolanaSendMarked([intent], base64Wire, profileId, pins, seen);
      } catch { secondRejected = true; }

      // Inherited pins must fail closed even though Object.prototype.genesisHash matches.
      let inheritedPinsRejected = false;
      try {
        mod.assertSolanaSendMarked([intent], base64Wire, profileId, { programId: pins.programId, programDataSha256: pins.programDataSha256 }, new Set());
      } catch { inheritedPinsRejected = true; }

      console.log(JSON.stringify({
        poisonHits,
        action: first.action,
        durableState: first.durableState,
        secondRejected,
        inheritedPinsRejected,
      }));
    } finally {
      if (origBufSpecies) Object.defineProperty(Buffer, Symbol.species, origBufSpecies);
      Buffer.prototype.subarray = origSubarray;
      Set.prototype.has = origSetHas;
      Array.prototype.filter = origArrFilter;
      delete Object.prototype.genesisHash;
      delete Object.prototype.intentId;
    }
  `);

  assert.equal(result.poisonHits, 0);
  assert.equal(result.action, 'release');
  assert.equal(result.durableState, 'sendMarked');
  assert.equal(result.secondRejected, true);
  assert.equal(result.inheritedPinsRejected, true);

  // Verify assertSolanaFundingSendMarked rejects extra deployments/assets and hostile proposals.
  const seller = makeEd25519Actor();
  const buyer = makeEd25519Actor();
  const program = makeEd25519Actor();
  const genesis = makeEd25519Actor();
  const rpcUrl = 'http://127.0.0.1:8899/';
  const net = {
    id: 'solana-localnet',
    chain: 'solana',
    chainIdentity: genesis.address,
    genesisHash: genesis.address,
    environment: 'local',
    endpoints: [{ id: 'local-rpc', url: rpcUrl }],
    finality: { kind: 'solana-commitment', commitment: 'finalized' },
    assets: [{ id: 'sol', kind: 'native', address: null, decimals: 9, transferPolicy: 'exact-transfer' }],
    deployments: [{
      id: 'escrow-v1',
      address: program.address,
      protocolVersion: 1,
      artifactSha256: ARTIFACT_SHA,
      runtime: { kind: 'solana-program', programDataSha256: PROGRAM_DATA_SHA, upgradeAuthority: null },
      supportedAssetIds: ['sol'],
    }],
  };
  const registryJson = JSON.stringify({ version: 1, releaseId: 'test', networks: [net] });
  const registrySha256 = createHash('sha256').update(registryJson, 'utf8').digest('hex');
  const cfg = await parseSolanaLocalnetConfig(solanaLocalnetConfigDocument({
    registryJson,
    registrySha256,
    rpcUrl,
    margins: { submitMarginSeconds: '30', releaseMarginSeconds: '300' },
  }));
  const proposalTerms = {
    genesisHash: genesis.address,
    programId: program.address,
    orderId: 'f6'.repeat(32),
    revision: '1',
    seller: seller.address,
    buyer: buyer.address,
    assetKind: 'native',
    mint: null,
    tokenProgram: null,
    amountBaseUnits: '1000000',
    acceptBeforeSeconds: '2000000000',
    escrowExpirySeconds: '2000005000',
    sellerNonce: '01'.repeat(32),
    privateAgreementHash: PRIVATE_AGREEMENT_SHA,
    capabilitiesHash: CAPABILITIES_ZERO,
  };
  const propBytes = Buffer.from(JSON.stringify({ format: 'p2p-offramp/solana-local-funding-proposal/v1', terms: proposalTerms }), 'utf8');
  const created = await createSolanaFundingProposalRecord(propBytes, cfg, PROFILE_A);
  const termsHash = createHash('sha256').update(encodeSolanaTerms(proposalTerms)).digest('hex');
  assert.equal(created.value.binding.tradeId, termsHash);
  const browserParsed = await readSolanaBrowserVaultRecords({ records: [created.record] });
  assert.equal(browserParsed.proposals.length, 1);
  assert.equal(browserParsed.proposals[0].value.binding.tradeId, termsHash);
  // Duplicate proposal record id must fail closed.
  await assert.rejects(readSolanaBrowserVaultRecords({ records: [created.record, { ...created.record }] }));
  // Hostile Proxy intent / proposal must fail closed without invoking traps.
  await assert.rejects(
    assertSolanaFundingSendMarked([trapProxy], [created], signed.base64Wire, PROFILE_A, {
      genesisHash: genesis.address, programId: program.address, programDataSha256: PROGRAM_DATA_SHA,
    }, cfg, new Set()),
    err => !err.message.includes('PROXY_'),
  );
  await assert.rejects(
    assertSolanaFundingSendMarked([intent], [trapProxy], signed.base64Wire, PROFILE_A, {
      genesisHash: genesis.address, programId: program.address, programDataSha256: PROGRAM_DATA_SHA,
    }, cfg, new Set()),
    err => !err.message.includes('PROXY_'),
  );
});

test('solana-localnet-manual-risk & localnet-manual-risk: defeat prototype proposalId spoofing, duplicate IDs/fields, unknown keys, and Proxies', async () => {
  const trapProxy = new Proxy({}, {
    get() { throw Error('PROXY_GET_TRAP'); },
    has() { throw Error('PROXY_HAS_TRAP'); },
    getOwnPropertyDescriptor() { throw Error('PROXY_GOPD_TRAP'); },
  });

  // assertSolanaRiskRecord rejects malformed profileId/termsHash/role, unknown record/consent keys, and duplicate matching IDs.
  const id = createHash('sha256')
    .update(`p2p-offramp/solana-local-manual-risk/v1:manual-v1:${PROFILE_A}:seller:${TRADE_A}`)
    .digest('hex')
    .slice(0, 32);
  const validConsent = {
    version: 1,
    termsHash: TRADE_A,
    role: 'seller',
    disclosureVersion: 'manual-v1',
    sellerWithholdingAcknowledged: true,
    railReversibilityAcknowledged: true,
    deadlineRiskAcknowledged: true,
    acceptedAtLocalMs: 12345,
  };
  const validRecord = {
    id,
    kind: 'preference',
    schemaVersion: 1,
    payload: encodeBase64url(Buffer.from(JSON.stringify(validConsent), 'utf8')),
  };
  assert.doesNotThrow(() => assertSolanaRiskRecord({ records: [validRecord] }, PROFILE_A, TRADE_A, 'seller'));
  // Duplicate risk record IDs must fail closed.
  assert.throws(() => assertSolanaRiskRecord({ records: [validRecord, { ...validRecord }] }, PROFILE_A, TRADE_A, 'seller'));
  // Unknown extra property on record must fail closed.
  assert.throws(() => assertSolanaRiskRecord({ records: [{ ...validRecord, smuggled: 1 }] }, PROFILE_A, TRADE_A, 'seller'));
  // Invalid profileId/termsHash/role must fail closed even if caller passes matching synthetic hash.
  assert.throws(() => assertSolanaRiskRecord({ records: [validRecord] }, '0'.repeat(32), TRADE_A, 'seller'));
  assert.throws(() => assertSolanaRiskRecord({ records: [validRecord] }, PROFILE_A, 'bad-hash', 'seller'));
  assert.throws(() => assertSolanaRiskRecord({ records: [validRecord] }, PROFILE_A, TRADE_A, 'admin'));
  // Proxy record alongside valid record must fail closed without trap calls.
  assert.throws(() => assertSolanaRiskRecord({ records: [validRecord, trapProxy] }, PROFILE_A, TRADE_A, 'seller'),
    err => !err.message.includes('PROXY_'));

  // acknowledgeSolanaRisk rejects ambiguous selection with both proposalId and tradeId or Proxy selection.
  const controller = {
    snapshot: () => ({
      proposals: [{ id: 'p1', binding: { tradeId: TRADE_A }, manualRiskAcknowledged: false }],
      trades: [{ id: TRADE_A, role: 'seller', manualRiskAcknowledged: false }],
    }),
    dispatch: async () => ({ ok: true }),
  };
  await assert.rejects(acknowledgeSolanaRisk(controller, { proposalId: 'p1', tradeId: TRADE_A }));
  await assert.rejects(acknowledgeSolanaRisk(controller, trapProxy), err => !err.message.includes('PROXY_'));
  await assert.rejects(acknowledgeAndConnect(controller, { proposalId: 'p1', tradeId: TRADE_A }));
  await assert.rejects(acknowledgeSolanaRiskInBrowser(null));

  // localnet-manual-risk confirmManualRisk rejects invalid role, duplicate Trade ID fields, missing id, unknown manualRisk keys, Proxies.
  const validReview = {
    id: 'rev-1',
    fields: [{ label: 'Trade ID', value: TRADE_A }],
    manualRisk: { disclosureVersion: 'manual-v1', termsHash: TRADE_A, role: 'seller' },
  };
  assert.equal(confirmManualRisk(validReview, 'seller').reviewId, 'rev-1');
  assert.throws(() => confirmManualRisk({ ...validReview, id: '' }, 'seller'));
  assert.throws(() => confirmManualRisk({ ...validReview, id: undefined }, 'seller'));
  assert.throws(() => confirmManualRisk(validReview, 'arbiter'));
  assert.throws(() => confirmManualRisk({
    ...validReview,
    fields: [{ label: 'Trade ID', value: TRADE_A }, { label: 'Trade ID', value: 'b2'.repeat(32) }],
  }, 'seller'));
  assert.throws(() => confirmManualRisk({
    ...validReview,
    fields: [{ label: 'Trade ID', value: TRADE_A }, trapProxy],
  }, 'seller'), err => !err.message.includes('PROXY_'));
  assert.throws(() => confirmManualRisk(trapProxy, 'seller'), err => !err.message.includes('PROXY_'));

  // Subprocess: Object.prototype.proposalId poisoning must NOT hijack acknowledgeSolanaRisk/acknowledgeAndConnect.
  const result = runIsolated(`
    const sol = await import(${JSON.stringify(SOLANA_RISK_URL)});
    const evm = await import(${JSON.stringify(LOCALNET_RISK_URL)});
    const TRADE = ${JSON.stringify(TRADE_A)};
    let protoHits = 0;
    const origFind = Array.prototype.find;
    Array.prototype.find = () => { protoHits++; return undefined; };
    Object.defineProperty(Object.prototype, 'proposalId', { configurable: true, get() { protoHits++; return 'p1'; } });
    Object.defineProperty(Object.prototype, 'reviewId', { configurable: true, set() { protoHits++; } });
    Object.defineProperty(Object.prototype, 'manualRisk', { configurable: true, set() { protoHits++; } });
    try {
      const dispatched = [];
      const controller = {
        snapshot: () => ({
          proposals: [{ id: 'p1', binding: { tradeId: 'bb'.repeat(32) }, manualRiskAcknowledged: false }],
          trades: [{ id: TRADE, role: 'buyer', manualRiskAcknowledged: false }],
        }),
        dispatch: async cmd => { dispatched.push(cmd); return { ok: true }; },
      };
      await sol.acknowledgeAndConnect(controller, { tradeId: TRADE });
      const confirm = evm.confirmManualRisk({
        id: 'rev-2',
        fields: [{ label: 'Trade ID', value: TRADE }],
        manualRisk: { disclosureVersion: 'manual-v1', termsHash: TRADE, role: 'buyer' },
      }, 'buyer');
      console.log(JSON.stringify({
        protoHits,
        ackRole: dispatched[0]?.acknowledgement?.role,
        connectType: dispatched[1]?.type,
        connectTradeId: dispatched[1]?.tradeId,
        confirmRole: confirm.manualRisk.role,
      }));
    } finally {
      Array.prototype.find = origFind;
      delete Object.prototype.proposalId;
      delete Object.prototype.reviewId;
      delete Object.prototype.manualRisk;
    }
  `);

  assert.equal(result.protoHits, 0);
  assert.equal(result.ackRole, 'buyer');
  assert.equal(result.connectType, 'wallet.connect');
  assert.equal(result.connectTradeId, TRADE_A);
  assert.equal(result.confirmRole, 'buyer');
});

test('solana-localnet-withheld-send & solana-withheld-transport-qualification: defeat header smuggling, Proxy/sparse arrays, and prototype poisons', async () => {
  const trapProxy = new Proxy({}, {
    get() { throw Error('PROXY_GET_TRAP'); },
    has() { throw Error('PROXY_HAS_TRAP'); },
    getOwnPropertyDescriptor() { throw Error('PROXY_GOPD_TRAP'); },
  });

  function mockResponse() {
    let status = null, sentHeaders = null, ended = null;
    const res = {
      writeHead(code, hdrs) { status = code; sentHeaders = hdrs; return res; },
      end(body) { ended = body; return res; },
    };
    return { res, get: () => ({ status, sentHeaders, ended }) };
  }

  // rejectWithheldSolanaSend must reject case-insensitive header overrides, CRLF injection, non-string values, Proxies, and invalid response.
  const ok = mockResponse();
  rejectWithheldSolanaSend(ok.res, { 'Access-Control-Allow-Origin': '*' });
  assert.equal(ok.get().status, 503);
  assert.equal(ok.get().sentHeaders['Content-Type'], 'text/plain');
  assert.equal(ok.get().sentHeaders['Content-Length'], 27);
  assert.equal(ok.get().sentHeaders['Cache-Control'], 'no-store');
  assert.equal(ok.get().ended, 'Acknowledgment unavailable.');

  assert.throws(() => rejectWithheldSolanaSend(mockResponse().res, { 'content-type': 'text/html' }));
  assert.throws(() => rejectWithheldSolanaSend(mockResponse().res, { 'cache-control': 'public' }));
  assert.throws(() => rejectWithheldSolanaSend(mockResponse().res, { 'content-length': '0' }));
  assert.throws(() => rejectWithheldSolanaSend(mockResponse().res, { 'transfer-encoding': 'chunked' }));
  assert.throws(() => rejectWithheldSolanaSend(mockResponse().res, { 'X-Test': 'ok\r\nSet-Cookie: a=b' }));
  assert.throws(() => rejectWithheldSolanaSend(mockResponse().res, { 'Bad Header': 'x' }));
  assert.throws(() => rejectWithheldSolanaSend(mockResponse().res, trapProxy), err => !err.message.includes('PROXY_'));
  assert.throws(() => rejectWithheldSolanaSend(null, {}));
  assert.throws(() => rejectWithheldSolanaSend({ ...mockResponse().res, headersSent: true }, {}));

  // qualifyWarmedSolanaTransport must reject non-function runTrial, Proxy trial results, extra observed keys, sparse arrays.
  const nonThenableTrapProxy = new Proxy({}, {
    get(_target, prop) { if (prop === 'then') return undefined; throw Error('PROXY_GET_TRAP'); },
    has() { throw Error('PROXY_HAS_TRAP'); },
    getOwnPropertyDescriptor() { throw Error('PROXY_GOPD_TRAP'); },
  });
  await assert.rejects(qualifyWarmedSolanaTransport(null));
  await assert.rejects(qualifyWarmedSolanaTransport(() => trapProxy), err => !err.message.includes('PROXY_'));
  await assert.rejects(qualifyWarmedSolanaTransport(async () => nonThenableTrapProxy), err => !err.message.includes('PROXY_'));
  const makeGoodTrial = (warmed = true) => ({
    observed: { applicationCalls: 1, fetchCalls: 1, fetchFailures: 0, statuses: [503], refusal: 'RPC_UNAVAILABLE' },
    warm: Array.from({ length: WARM_READS + 1 }, (_, i) => ({ socket: i + 1 })),
    sends: [{ socket: warmed ? 1 : 99 }],
    completed: [503],
    errors: [],
    pageErrors: [],
    unexpected: [],
  });
  await assert.rejects(qualifyWarmedSolanaTransport(async () => ({
    ...makeGoodTrial(true),
    observed: { ...makeGoodTrial(true).observed, extra: true },
  })));
  await assert.rejects(qualifyWarmedSolanaTransport(async () => ({
    ...makeGoodTrial(true),
    warm: [...makeGoodTrial(true).warm.slice(0, WARM_READS), trapProxy],
  })), err => !err.message.includes('PROXY_'));

  // Subprocess under Buffer.byteLength, Array.prototype, Object.prototype, Error, and Promise poisons.
  const result = runIsolated(`
    const withheld = await import(${JSON.stringify(WITHHELD_SEND_URL)});
    const qual = await import(${JSON.stringify(TRANSPORT_QUAL_URL)});
    let poisonHits = 0;
    const origByteLength = Buffer.byteLength;
    const origArrSlice = Array.prototype.slice;
    const origArrMap = Array.prototype.map;
    const origArrInc = Array.prototype.includes;
    const origArrRed = Array.prototype.reduce;
    const origArrFlatMap = Array.prototype.flatMap;
    const origArrIter = Array.prototype[Symbol.iterator];
    const origCtorDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor');
    const origThen = Promise.prototype.then;

    Buffer.byteLength = () => { poisonHits++; return 999999; };
    Array.prototype.slice = () => { poisonHits++; return []; };
    Array.prototype.map = () => { poisonHits++; return []; };
    Array.prototype.includes = () => { poisonHits++; return true; };
    Array.prototype.reduce = () => { poisonHits++; return 0; };
    Array.prototype.flatMap = () => { poisonHits++; return []; };
    Array.prototype[Symbol.iterator] = function() { poisonHits++; return origArrIter.call(this); };
    Object.defineProperty(Object.prototype, 'Content-Type', { configurable: true, set() { poisonHits++; } });
    Object.defineProperty(Object.prototype, 'warmedConnection', { configurable: true, set() { poisonHits++; } });
    Object.defineProperty(Object.prototype, 'socket', { configurable: true, get() { poisonHits++; return 1; } });
    Object.defineProperty(Promise.prototype, 'constructor', { configurable: true, get() { poisonHits++; return Promise; } });
    Promise.prototype.then = function(...a) { poisonHits++; return origThen.apply(this, a); };

    try {
      let hdrs = null;
      const res = { writeHead(_c, h) { hdrs = h; return res; }, end() { return res; } };
      withheld.rejectWithheldSolanaSend(res, { 'Access-Control-Allow-Origin': '*' });

      let trialNum = 0;
      const out = await qual.qualifyWarmedSolanaTransport(async () => {
        trialNum++;
        const warm = [];
        for (let i = 0; i < qual.WARM_READS + 1; i++) warm[i] = { socket: i + 1 };
        return {
          observed: { applicationCalls: 1, fetchCalls: 1, fetchFailures: 0, statuses: [503], refusal: 'RPC_UNAVAILABLE' },
          warm,
          sends: [{ socket: trialNum === 1 ? 99 : 2 }],
          completed: [503],
          errors: [],
          pageErrors: [],
          unexpected: [],
        };
      });
      console.log(JSON.stringify({
        poisonHits,
        contentLength: hdrs['Content-Length'],
        qualifiedTrial: out.qualifiedTrial,
        totalSends: out.totals.physicalSendPosts,
        statusesLen: out.totals.statuses.length,
      }));
    } finally {
      Buffer.byteLength = origByteLength;
      Array.prototype.slice = origArrSlice;
      Array.prototype.map = origArrMap;
      Array.prototype.includes = origArrInc;
      Array.prototype.reduce = origArrRed;
      Array.prototype.flatMap = origArrFlatMap;
      Array.prototype[Symbol.iterator] = origArrIter;
      delete Object.prototype['Content-Type'];
      delete Object.prototype.warmedConnection;
      delete Object.prototype.socket;
      if (origCtorDesc) Object.defineProperty(Promise.prototype, 'constructor', origCtorDesc);
      Promise.prototype.then = origThen;
    }
  `);

  assert.equal(result.poisonHits, 0);
  assert.equal(result.contentLength, 27);
  assert.equal(result.qualifiedTrial, 2);
  assert.equal(result.totalSends, 2);
  assert.equal(result.statusesLen, 2);
});
