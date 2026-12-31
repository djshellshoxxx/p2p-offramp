import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { encodeBase64url } from '../../packages/schemas/index.ts';
import { encodeCapabilities, encodeSolanaTerms } from '../../packages/domain/index.ts';
import { bindTrade } from '../../packages/chain-solana/src/bind.ts';
import { buildFundNative } from '../../packages/chain-solana/src/instructions.ts';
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
const CAPABILITIES_ZERO = createHash('sha256').update(encodeCapabilities([])).digest('hex');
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

async function makeGenuineFundingScenario() {
  const seller = makeEd25519Actor();
  const buyer = makeEd25519Actor();
  const program = makeEd25519Actor();
  const genesis = makeEd25519Actor();
  const blockhash = makeEd25519Actor();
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
  const trade = bindTrade(cfg.registry, created.value.binding, created.value.proposal.terms);
  const ixResult = buildFundNative(trade);
  assert.equal(ixResult.ok, true);
  const messageBytes = compileLegacyMessage(seller.address, [ixResult.value], blockhash.address);
  const signed = makeSignedWire(seller.privateKey, messageBytes);
  const pins = {
    genesisHash: genesis.address,
    programId: program.address,
    programDataSha256: PROGRAM_DATA_SHA,
  };
  const fundMarker = {
    format: 'p2p-offramp/solana-intent/v1',
    intentId: INTENT_ID,
    binding: created.value.binding,
    action: 'fund',
    role: 'seller',
    expectedEscrowState: 'absent',
    state: 'sendMarked',
    originProfileId: PROFILE_A,
    genesisHash: genesis.address,
    programId: program.address,
    programDataSha256: PROGRAM_DATA_SHA,
    feePayer: seller.address,
    escrow: trade.escrow.address,
    blockhash: blockhash.address,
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
  return { cfg, net, created, termsHash, pins, signed, fundMarker };
}

test('solana-localnet-payout-diagnostics: defeats broken counters, non-Promise thenables, Proxy/corrupt intents, prototype/global poisons (H2/H5/H6/H7/M3/M5)', async () => {
  const trapProxy = new Proxy({}, {
    get() { throw Error('PROXY_GET_TRAP'); },
    has() { throw Error('PROXY_HAS_TRAP'); },
    getOwnPropertyDescriptor() { throw Error('PROXY_GOPD_TRAP'); },
  });

  // Null/invalid counters must NOT satisfy equality on the success path.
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

  // H2: Non-Promise thenable from operation must fail closed inside try/catch before invoking .then().
  let evilThenCalls = 0;
  const thenLogs = [];
  class FakePlaywrightPage {
    async evaluate() { return { mainPresent: true, cardPresent: true, intents: [], conditions: [] }; }
  }
  const thenFixture = {
    chain: { seller: 'seller', summary: { appSends: [] } },
    prompts: [],
    walletConnects: 0,
    page: new FakePlaywrightPage(),
    vault: async () => ({ intents: [] }),
  };
  await assert.rejects(
    withSolanaPayoutDiagnostics(
      { fixture: thenFixture, tradeId: TRADE_A, scenario: 'refund', precedingAction: 'refund' },
      () => ({ then(resolve) { evilThenCalls++; thenFixture.chain.summary.appSends.push('EVIL'); resolve('BYPASSED'); } }),
      { captureTimeoutMs: 50, log: record => thenLogs.push(record) },
    ),
    /unsafe thenable/i,
  );
  assert.equal(evilThenCalls, 0);
  assert.equal(thenFixture.chain.summary.appSends.length, 0);
  assert.equal(thenLogs.length, 1);
  // Class-prototype Page.prototype.evaluate must stay compatible (ui.status === 'available').
  assert.equal(thenLogs[0].ui.status, 'available');

  // R2-H1: Flip-flop Proxy resolved via genuine Promise must fail closed BEFORE counter checks & outer return.
  let flipThenReads = 0;
  const flipProxy = new Proxy({}, {
    get(_target, prop) {
      if (prop === 'then') {
        flipThenReads++;
        if (flipThenReads === 1) return undefined;
        return resolve => { thenFixture.chain.summary.appSends.push('EVIL_AFTER_COUNTERS'); resolve('BYPASSED'); };
      }
      throw Error('UNEXPECTED_FLIP_TRAP');
    },
  });
  await assert.rejects(
    withSolanaPayoutDiagnostics(
      { fixture: thenFixture, tradeId: TRADE_A, scenario: 'refund', precedingAction: 'refund' },
      () => Promise.resolve(flipProxy),
      { captureTimeoutMs: 50, log: () => {} },
    ),
    /unsafe thenable/i,
  );
  assert.equal(flipThenReads, 1);
  assert.equal(thenFixture.chain.summary.appSends.length, 0);

  // R2-H1: Late Object.prototype.then installed before returning a resolved Promise must also fail closed inside try/catch.
  let lateProtoThenHits = 0;
  let lateCaught = null;
  const lateThenFixture = {
    chain: { seller: 'seller', summary: { appSends: [] } },
    prompts: [],
    walletConnects: 0,
    page: { evaluate: () => Object.create(null) },
    vault: () => Object.assign(Object.create(null), { intents: [] }),
  };
  try {
    await withSolanaPayoutDiagnostics(
      { fixture: lateThenFixture, tradeId: TRADE_A, scenario: 'refund', precedingAction: 'refund' },
      () => {
        const p = Promise.resolve({ ok: true });
        Object.defineProperty(Object.prototype, 'then', {
          configurable: true,
          value(resolve) {
            if (typeof this === 'object' && this !== null && typeof resolve === 'function') {
              lateProtoThenHits++;
              lateThenFixture.chain.summary.appSends.push('EVIL_PROTO_THEN');
              resolve('HIJACKED');
            }
          },
        });
        return p;
      },
      { captureTimeoutMs: 50, log: () => {} },
    );
  } catch (err) {
    lateCaught = err;
  } finally {
    delete Object.prototype.then;
  }
  assert.ok(lateCaught instanceof Error);
  assert.match(lateCaught.message, /unsafe thenable/i);
  assert.equal(lateProtoThenHits, 0);
  assert.equal(lateThenFixture.chain.summary.appSends.length, 0);

  // assertPayoutJournalTerminal rejects hostile Proxies/corrupt entries alongside a valid finalized entry without triggering Proxy traps.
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

  // Subprocess under full prototype, String/Boolean/Error/Object.keys, Object.prototype.{get,set,then,chain}, and triple Promise poisons from /tmp CWD.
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
    const origString = globalThis.String;
    const origBoolean = globalThis.Boolean;
    const origError = globalThis.Error;
    const origObjectKeys = Object.keys;
    function FakePromise() {}

    Array.prototype.includes = () => { protoHits++; return true; };
    Array.prototype.slice = () => { protoHits++; return []; };
    Array.prototype.filter = () => { protoHits++; return []; };
    Array.prototype.some = () => { protoHits++; return true; };
    Array.prototype.every = () => { protoHits++; return true; };
    Array.prototype.map = () => { protoHits++; return []; };
    globalThis.String = () => { protoHits++; return '0'; };
    globalThis.Boolean = () => { protoHits++; return true; };
    globalThis.Error = function(m) { protoHits++; return { hijacked: true, message: m }; };
    Object.keys = () => { protoHits++; return []; };
    Object.defineProperty(Object.prototype, 'then', { configurable: true, value(resolve) { thenHits++; resolve('HIJACKED'); } });
    Object.defineProperty(Object.prototype, 'chain', { configurable: true, get() { protoHits++; return { seller: 's', summary: { appSends: [] } }; } });
    Object.defineProperty(Object.prototype, 'prompts', { configurable: true, get() { protoHits++; return []; } });
    Object.defineProperty(Object.prototype, 'walletConnects', { configurable: true, get() { protoHits++; return 0; } });
    Object.defineProperty(Object.prototype, 'phase', { configurable: true, get() { protoHits++; return 'ready'; } });
    Object.defineProperty(Object.prototype, 'status', { configurable: true, set() { protoHits++; } });
    Object.defineProperty(Object.prototype, 'action', { configurable: true, get() { protoHits++; return 'refund'; } });
    Object.defineProperty(Object.prototype, 'state', { configurable: true, get() { protoHits++; return 'finalized'; } });
    Object.defineProperty(Object.prototype, 'binding', { configurable: true, get() { protoHits++; return { tradeId: TRADE }; } });
    Object.defineProperty(Promise, Symbol.species, { configurable: true, get() { thenHits++; return FakePromise; } });
    Object.defineProperty(Promise.prototype, 'constructor', { configurable: true, get() { thenHits++; return FakePromise; } });
    Promise.prototype.then = function(...a) { thenHits++; return origThen.apply(this, a); };
    Promise.prototype.catch = function(...a) { thenHits++; return origCatch.apply(this, a); };
    Promise.race = () => { thenHits++; throw new origError('POISON_RACE'); };
    Promise.all = () => { thenHits++; throw new origError('POISON_ALL'); };
    const np = o => Object.assign(Object.create(null), o);
    Object.defineProperty(Object.prototype, 'get', np({ configurable: true, value: () => { protoHits++; } }));
    Object.defineProperty(Object.prototype, 'set', np({ configurable: true, value: () => { protoHits++; } }));

    try {
      // H5: globalThis.String = () => '0' must NOT skip index 1 unresolved intent; globalThis.Boolean = () => true must NOT allow sparse hole.
      let terminalRejectedUnresolved = false;
      try {
        mod.assertPayoutJournalTerminal([
          { intentId: INTENT, binding: { tradeId: TRADE }, action: 'refund', state: 'finalized' },
          { intentId: '34'.repeat(16), binding: { tradeId: TRADE }, action: 'refund', state: 'sent' },
        ], TRADE, 'refund');
      } catch { terminalRejectedUnresolved = true; }

      let sparseRejected = false;
      try {
        const sparse = [{ intentId: INTENT, binding: { tradeId: TRADE }, action: 'refund', state: 'finalized' }];
        sparse.length = 2;
        mod.assertPayoutJournalTerminal(sparse, TRADE, 'refund');
      } catch { sparseRejected = true; }

      // M3: Empty fixture must NOT inherit chain/prompts/walletConnects from Object.prototype.
      let inheritedFixtureRejected = false;
      try {
        await mod.withSolanaPayoutDiagnostics(
          { fixture: {}, tradeId: TRADE, scenario: 'refund', precedingAction: 'refund' },
          () => 'ok',
        );
      } catch { inheritedFixtureRejected = true; }

      // H6 & M5: Diagnostic collection under poisoned Object.keys, Error, Object.prototype.then, and FakePromise constructor.
      const logs = [];
      const original = new origError('orig-boom');
      const fixture = {
        chain: { seller: 'seller', summary: { appSends: [] } },
        prompts: [],
        walletConnects: 0,
        page: { evaluate: () => Object.assign(Object.create(null), { mainPresent: true, cardPresent: true, intents: [{ action: 'SECRET', state: 'SECRET' }], conditions: ['SECRET'] }) },
        vault: () => Object.assign(Object.create(null), { intents: [{ intentId: INTENT, binding: { tradeId: TRADE }, action: 'refund', state: 'finalized' }] }),
      };
      let caughtSame = false;
      try {
        await mod.withSolanaPayoutDiagnostics(
          { fixture, tradeId: TRADE, scenario: 'SECRET_SCENARIO', stage: 'payout-click', precedingAction: 'refund' },
          () => { throw original; },
          { captureTimeoutMs: 50, log: r => logs.push(r) },
        );
      } catch (e) { caughtSame = e === original; }

      // H6: Returning an unsafe thenable uses captured NativeError, not poisoned globalThis.Error.
      let genuineError = false;
      try {
        await mod.withSolanaPayoutDiagnostics(
          { fixture, tradeId: TRADE, scenario: 'refund', precedingAction: 'refund' },
          () => ({ then() {} }),
          { captureTimeoutMs: 50, log: () => {} },
        );
      } catch (e) { genuineError = e instanceof origError; }

      console.log(JSON.stringify({
        protoHits,
        thenHits,
        terminalRejectedUnresolved,
        sparseRejected,
        inheritedFixtureRejected,
        caughtSame,
        genuineError,
        scenario: logs[0]?.scenario,
        uiStatus: logs[0]?.ui?.status,
        uiCardPresent: logs[0]?.ui?.cardPresent,
        uiPhase: logs[0]?.ui?.phase,
        uiCond0: logs[0]?.ui?.conditions?.[0],
        journalStatus: logs[0]?.journal?.status,
        journalCount: logs[0]?.journal?.count,
      }));
    } finally {
      Array.prototype.includes = origInc;
      Array.prototype.slice = origSlice;
      Array.prototype.filter = origFilter;
      Array.prototype.some = origSome;
      Array.prototype.every = origEvery;
      Array.prototype.map = origMap;
      globalThis.String = origString;
      globalThis.Boolean = origBoolean;
      globalThis.Error = origError;
      Object.keys = origObjectKeys;
      delete Object.prototype.get;
      delete Object.prototype.set;
      delete Object.prototype.then;
      delete Object.prototype.chain;
      delete Object.prototype.prompts;
      delete Object.prototype.walletConnects;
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
  assert.equal(result.terminalRejectedUnresolved, true);
  assert.equal(result.sparseRejected, true);
  assert.equal(result.inheritedFixtureRejected, true);
  assert.equal(result.caughtSame, true);
  assert.equal(result.genuineError, true);
  assert.equal(result.scenario, 'unrecognized');
  assert.equal(result.uiStatus, 'available');
  assert.equal(result.uiCardPresent, true);
  assert.equal(result.uiPhase, null);
  assert.equal(result.uiCond0, 'unrecognized');
  assert.equal(result.journalStatus, 'available');
  assert.equal(result.journalCount, 1);
});

test('solana-localnet-send-evidence: defeats H3 async TOCTOU, H4 RegExp.exec, H7 descriptor poison, M1/M2/M4/M5/M7/L4, and hostile Proxies', async () => {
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
  assert.throws(() => assertSolanaSendMarked([intent], signed.base64Wire, PROFILE_A, pins, { has: () => false, add: () => {} }));
  assert.throws(() => assertSolanaSendMarked([intent], signed.base64Wire, PROFILE_A, pins, new Proxy(new Set(), { get() { throw Error('PROXY_SET'); } })),
    err => !err.message.includes('PROXY_SET'));

  // L4: Separate outer-only extra key and inner-only extra key tests on trade records.
  const validInnerTradePayload = {
    format: 'p2p-offramp/solana-local-recovery/v1',
    document: {},
    originProfileId: PROFILE_A,
    role: 'seller',
  };
  const outerExtraTradeRec = {
    id: '11'.repeat(16),
    kind: 'trade',
    schemaVersion: 1,
    payload: encodeBase64url(Buffer.from(JSON.stringify(validInnerTradePayload), 'utf8')),
    extraKey: 'smuggled',
  };
  const innerExtraTradeRec = {
    id: '22'.repeat(16),
    kind: 'trade',
    schemaVersion: 1,
    payload: encodeBase64url(Buffer.from(JSON.stringify({ ...validInnerTradePayload, smuggled: true }), 'utf8')),
  };
  assert.throws(() => readSolanaVaultRecords({ records: [outerExtraTradeRec] }), /unexpected object key count/);
  assert.throws(() => readSolanaVaultRecords({ records: [innerExtraTradeRec] }), /unexpected object key count/);
  assert.throws(() => readSolanaVaultRecords({ records: [trapProxy] }), err => !err.message.includes('PROXY_'));
  await assert.rejects(readSolanaBrowserVaultRecords({ records: [trapProxy] }), err => !err.message.includes('PROXY_'));

  // Negative createdAt must fail closed even if sendMarkedAt >= createdAt.
  const negIntent = { ...intent, createdAt: -10, sendMarkedAt: -5, updatedAt: -1 };
  assert.throws(() => assertSolanaSendMarked([negIntent], signed.base64Wire, PROFILE_A, pins, new Set()));

  // Genuine funding scenario covering positive path, H3 async TOCTOU, M2 cross-kind duplicate ID, M7 reachable hostile proposal & extra deployments/assets.
  const funding = await makeGenuineFundingScenario();
  const browserParsed = await readSolanaBrowserVaultRecords({ records: [funding.created.record] });
  assert.equal(browserParsed.proposals.length, 1);
  assert.equal(browserParsed.proposals[0].value.binding.tradeId, funding.termsHash);
  // Duplicate proposal record id fails closed.
  await assert.rejects(readSolanaBrowserVaultRecords({ records: [funding.created.record, { ...funding.created.record }] }));
  // M2: Cross-kind duplicate record ID (proposal + preference sharing same id) must fail closed.
  await assert.rejects(readSolanaBrowserVaultRecords({
    records: [funding.created.record, { id: funding.created.record.id, kind: 'preference', schemaVersion: 1, payload: 'AAAA' }],
  }));
  // R2-H2: Async array-truncation TOCTOU on snapshot.records across await must NOT skip index-1 duplicate record ID.
  const mutableRecords = [
    funding.created.record,
    { id: funding.created.record.id, kind: 'preference', schemaVersion: 1, payload: 'AAAA' },
  ];
  const truncBrowserPromise = readSolanaBrowserVaultRecords({ records: mutableRecords });
  mutableRecords.length = 1;
  await assert.rejects(truncBrowserPromise, /duplicate record id/i);

  // H3: Async TOCTOU mutating record.id after call must NOT forge proof.proposalId.
  const mutableRec = { ...funding.created.record };
  const toctouPromise = assertSolanaFundingSendMarked(
    [funding.fundMarker],
    [{ record: mutableRec }],
    funding.signed.base64Wire,
    PROFILE_A,
    funding.pins,
    funding.cfg,
    new Set(),
  );
  mutableRec.id = 'ff'.repeat(16);
  const fundingProof = await toctouPromise;
  assert.equal(fundingProof.action, 'fund');
  assert.equal(fundingProof.proposalId, funding.created.record.id);

  // R2-H2: Async array-truncation TOCTOU on proposals across await must NOT skip index-1 duplicate proposal.
  const mutableProposals = [funding.created, funding.created];
  const truncFundingPromise = assertSolanaFundingSendMarked(
    [funding.fundMarker],
    mutableProposals,
    funding.signed.base64Wire,
    PROFILE_A,
    funding.pins,
    funding.cfg,
    new Set(),
  );
  mutableProposals.length = 1;
  await assert.rejects(truncFundingPromise);

  // M7: Reachable hostile Proxy proposal (passes marker/pin checks and actually reaches the proposals loop!).
  await assert.rejects(
    assertSolanaFundingSendMarked(
      [funding.fundMarker],
      [trapProxy],
      funding.signed.base64Wire,
      PROFILE_A,
      funding.pins,
      funding.cfg,
      new Set(),
    ),
    err => !err.message.includes('PROXY_'),
  );
  await assert.rejects(
    assertSolanaFundingSendMarked(
      [funding.fundMarker],
      [{ record: trapProxy }],
      funding.signed.base64Wire,
      PROFILE_A,
      funding.pins,
      funding.cfg,
      new Set(),
    ),
    err => !err.message.includes('PROXY_'),
  );

  // M7: Reject config with deployments.length > 1 or assets.length > 1.
  const extraDepCfg = {
    ...funding.cfg,
    network: { ...funding.cfg.network, deployments: [funding.cfg.network.deployments[0], funding.cfg.network.deployments[0]] },
  };
  await assert.rejects(
    assertSolanaFundingSendMarked([funding.fundMarker], [funding.created], funding.signed.base64Wire, PROFILE_A, funding.pins, extraDepCfg, new Set()),
    /exactly one deployment/,
  );
  const extraAssetCfg = {
    ...funding.cfg,
    network: { ...funding.cfg.network, assets: [funding.cfg.network.assets[0], funding.cfg.network.assets[0]] },
  };
  await assert.rejects(
    assertSolanaFundingSendMarked([funding.fundMarker], [funding.created], funding.signed.base64Wire, PROFILE_A, funding.pins, extraAssetCfg, new Set()),
    /exactly one asset/,
  );

  // Subprocess under Buffer/Set/RegExp.exec/String/Boolean/Uint8Array[Symbol.hasInstance]/Object.prototype.{get,set,then,passphrase,genesisHash,intentId}/Array.some poisons.
  const result = runIsolated(`
    const mod = await import(${JSON.stringify(SEND_EVIDENCE_URL)});
    const intent = ${JSON.stringify(intent)};
    const base64Wire = ${JSON.stringify(signed.base64Wire)};
    const profileId = ${JSON.stringify(PROFILE_A)};
    const pins = ${JSON.stringify(pins)};
    const propRecord = ${JSON.stringify(funding.created.record)};
    let poisonHits = 0;
    const origBufSpecies = Object.getOwnPropertyDescriptor(Buffer, Symbol.species);
    const origSubarray = Buffer.prototype.subarray;
    const origSetHas = Set.prototype.has;
    const origArrFilter = Array.prototype.filter;
    const origArrSome = Array.prototype.some;
    const origRegExpExec = RegExp.prototype.exec;
    const origString = globalThis.String;
    const origBoolean = globalThis.Boolean;
    const origHasInstDesc = Object.getOwnPropertyDescriptor(Uint8Array, Symbol.hasInstance);

    const { types: utilTypes } = await import('node:util');
    const isU8 = utilTypes.isUint8Array;
    const np = o => Object.assign(Object.create(null), o);
    Object.defineProperty(Buffer, Symbol.species, np({ configurable: true, get() { poisonHits++; return Buffer; } }));
    Buffer.prototype.subarray = function() { poisonHits++; throw Error('POISON_SUBARRAY'); };
    Set.prototype.has = function() { poisonHits++; return false; };
    Array.prototype.filter = function() { poisonHits++; return []; };
    RegExp.prototype.exec = function() { poisonHits++; return ['FORGED']; };
    globalThis.String = () => { poisonHits++; return '0'; };
    globalThis.Boolean = () => { poisonHits++; return true; };
    Object.defineProperty(Uint8Array, Symbol.hasInstance, np({
      configurable: true,
      value(v) {
        const callerFrame = ((new Error().stack || '').split('\\n')[2] || '');
        if (callerFrame.includes('solana-localnet-send-evidence.mjs')) poisonHits++;
        return isU8(v);
      },
    }));
    Object.defineProperty(Object.prototype, 'passphrase', np({ configurable: true, value: 12345 }));
    Object.defineProperty(Object.prototype, 'genesisHash', np({ configurable: true, get() { poisonHits++; return pins.genesisHash; } }));
    Object.defineProperty(Object.prototype, 'intentId', np({ configurable: true, set() { poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'get', np({ configurable: true, value: () => { poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'set', np({ configurable: true, value: () => { poisonHits++; } }));

    try {
      // Phase A: Full poisons including RegExp.prototype.exec and Array.prototype.some on send-evidence's own validation guards.
      let badProfileRejected = false;
      try {
        mod.assertSolanaSendMarked([intent], base64Wire, 'NOT_HEX_AT_ALL', pins, new Set());
      } catch { badProfileRejected = true; }

      let inheritedPinsRejected = false;
      try {
        mod.assertSolanaSendMarked([intent], base64Wire, profileId, { programId: pins.programId, programDataSha256: pins.programDataSha256 }, new Set());
      } catch { inheritedPinsRejected = true; }

      let badWireRejected = false;
      try {
        mod.assertSolanaSendMarked([intent], 'NOT BASE64!!', profileId, pins, new Set());
      } catch { badWireRejected = true; }

      // M1 + H5: Array.prototype.some & String poisons must NOT break readSolanaVaultRecords or hide index-1 duplicates.
      Array.prototype.some = () => { poisonHits++; return true; };
      const emptyVault = mod.readSolanaVaultRecords({ records: [{ id: 'pref1', kind: 'preference', schemaVersion: 1, payload: 'AAAA' }] });
      let dupPrefRejected = false;
      try {
        mod.readSolanaVaultRecords({ records: [
          { id: 'pref1', kind: 'preference', schemaVersion: 1, payload: 'AAAA' },
          { id: 'pref1', kind: 'preference', schemaVersion: 1, payload: 'AAAA' },
        ] });
      } catch { dupPrefRejected = true; }
      Array.prototype.some = origArrSome;

      // Phase B: Restore RegExp.prototype.exec and globalThis.String for unmerged origin/main parseSolanaIntent/decodeBase64url;
      // keep Buffer, Set, Boolean, Uint8Array[Symbol.hasInstance], and Object.prototype.{get,set,passphrase,genesisHash,intentId} poisoned.
      RegExp.prototype.exec = origRegExpExec;
      globalThis.String = origString;
      const seen = new Set();
      Object.defineProperty(seen, 'has', np({ configurable: true, value() { poisonHits++; return false; } }));
      Object.defineProperty(seen, 'add', np({ configurable: true, value() { poisonHits++; return seen; } }));
      const first = mod.assertSolanaSendMarked([intent], base64Wire, profileId, pins, seen);
      let secondRejected = false;
      try {
        mod.assertSolanaSendMarked([intent], base64Wire, profileId, pins, seen);
      } catch { secondRejected = true; }

      // Phase C (M5): Object.prototype.then must NOT hijack readSolanaBrowserVaultRecords return object.
      delete Object.prototype.get;
      delete Object.prototype.set;
      globalThis.Boolean = origBoolean;
      let thenHijackHits = 0;
      Object.defineProperty(Object.prototype, 'then', np({
        configurable: true,
        value(resolve) {
          if (typeof this === 'object' && this !== null && typeof resolve === 'function') {
            thenHijackHits++;
            resolve('HIJACKED');
          }
        },
      }));
      const browserOut = await mod.readSolanaBrowserVaultRecords({ records: [] });
      delete Object.prototype.then;

      console.log(JSON.stringify({
        poisonHits,
        thenHijackHits,
        action: first.action,
        durableState: first.durableState,
        secondRejected,
        badProfileRejected,
        badWireRejected,
        inheritedPinsRejected,
        dupPrefRejected,
        emptyIntents: emptyVault.intents.length,
        browserProposals: browserOut.proposals.length,
        browserIsObj: typeof browserOut === 'object' && browserOut !== null,
      }));
    } finally {
      delete Object.prototype.get;
      delete Object.prototype.set;
      delete Object.prototype.then;
      if (origBufSpecies) Object.defineProperty(Buffer, Symbol.species, origBufSpecies);
      if (origHasInstDesc) Object.defineProperty(Uint8Array, Symbol.hasInstance, origHasInstDesc); else delete Uint8Array[Symbol.hasInstance];
      Buffer.prototype.subarray = origSubarray;
      Set.prototype.has = origSetHas;
      Array.prototype.filter = origArrFilter;
      Array.prototype.some = origArrSome;
      RegExp.prototype.exec = origRegExpExec;
      globalThis.String = origString;
      globalThis.Boolean = origBoolean;
      delete Object.prototype.passphrase;
      delete Object.prototype.genesisHash;
      delete Object.prototype.intentId;
    }
  `);

  assert.equal(result.poisonHits, 0);
  assert.equal(result.thenHijackHits, 0);
  assert.equal(result.action, 'release');
  assert.equal(result.durableState, 'sendMarked');
  assert.equal(result.secondRejected, true);
  assert.equal(result.badProfileRejected, true);
  assert.equal(result.badWireRejected, true);
  assert.equal(result.inheritedPinsRejected, true);
  assert.equal(result.dupPrefRejected, true);
  assert.equal(result.emptyIntents, 0);
  assert.equal(result.browserProposals, 0);
  assert.equal(result.browserIsObj, true);
});

test('solana-localnet-manual-risk & localnet-manual-risk: defeat H1 triple-Promise & thenable bypass, H4 RegExp.exec, H5/H7, M6 Proxy/Symbol code, L2 prototype controller/locator', async () => {
  const trapProxy = new Proxy({}, {
    get() { throw Error('PROXY_GET_TRAP'); },
    has() { throw Error('PROXY_HAS_TRAP'); },
    getOwnPropertyDescriptor() { throw Error('PROXY_GOPD_TRAP'); },
  });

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
  assert.throws(() => assertSolanaRiskRecord({ records: [validRecord, { ...validRecord }] }, PROFILE_A, TRADE_A, 'seller'));
  assert.throws(() => assertSolanaRiskRecord({ records: [{ ...validRecord, smuggled: 1 }] }, PROFILE_A, TRADE_A, 'seller'));
  assert.throws(() => assertSolanaRiskRecord({ records: [validRecord] }, '0'.repeat(32), TRADE_A, 'seller'));
  assert.throws(() => assertSolanaRiskRecord({ records: [validRecord] }, PROFILE_A, 'bad-hash', 'seller'));
  assert.throws(() => assertSolanaRiskRecord({ records: [validRecord] }, PROFILE_A, TRADE_A, 'admin'));
  assert.throws(() => assertSolanaRiskRecord({ records: [validRecord, trapProxy] }, PROFILE_A, TRADE_A, 'seller'),
    err => !err.message.includes('PROXY_'));

  // H1: Non-Promise thenable from controller.dispatch must be rejected without invoking .then().
  let customThenCalls = 0;
  const thenableController = {
    snapshot: () => ({ proposals: [], trades: [{ id: TRADE_A, role: 'seller', manualRiskAcknowledged: false }] }),
    dispatch: () => ({ then(resolve) { customThenCalls++; resolve({ ok: true }); } }),
  };
  await assert.rejects(acknowledgeSolanaRisk(thenableController, { tradeId: TRADE_A }));
  assert.equal(customThenCalls, 0);

  // M6: Proxy or Symbol in acknowledged.code must NOT trigger Proxy trap or TypeError.
  const proxyCodeController = {
    snapshot: () => ({ proposals: [], trades: [{ id: TRADE_A, role: 'seller', manualRiskAcknowledged: false }] }),
    dispatch: async () => ({ ok: false, code: trapProxy }),
  };
  await assert.rejects(
    acknowledgeSolanaRisk(proxyCodeController, { tradeId: TRADE_A }),
    err => err instanceof assert.AssertionError && !err.message.includes('PROXY_'),
  );
  const symbolCodeController = {
    snapshot: () => ({ proposals: [], trades: [{ id: TRADE_A, role: 'seller', manualRiskAcknowledged: false }] }),
    dispatch: async () => ({ ok: false, code: Symbol('secret') }),
  };
  await assert.rejects(
    acknowledgeSolanaRisk(symbolCodeController, { tradeId: TRADE_A }),
    err => err instanceof assert.AssertionError,
  );

  // L2: Intermediate Proxy locator in acknowledgeSolanaRiskInBrowser must fail closed without traps.
  await assert.rejects(
    acknowledgeSolanaRiskInBrowser({ locator: () => trapProxy }),
    err => err instanceof assert.AssertionError && !err.message.includes('PROXY_'),
  );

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

  // localnet-manual-risk confirmManualRisk checks.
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

  // Subprocess: H1 triple-Promise poison (distinct FakePromise), H4 RegExp.exec, H5 String/Boolean, H7 Object.prototype.{get,set}, L2 Object.prototype.{snapshot,dispatch}, Object.prototype.proposalId.
  const result = runIsolated(`
    const sol = await import(${JSON.stringify(SOLANA_RISK_URL)});
    const evm = await import(${JSON.stringify(LOCALNET_RISK_URL)});
    const TRADE = ${JSON.stringify(TRADE_A)};
    let protoHits = 0, promiseHits = 0;
    const origFind = Array.prototype.find;
    const origRegExpExec = RegExp.prototype.exec;
    const origString = globalThis.String;
    const origBoolean = globalThis.Boolean;
    const origThen = Promise.prototype.then;
    const origCatch = Promise.prototype.catch;
    const origCtorDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor');
    const origSpeciesDesc = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
    function FakePromise() {}

    Array.prototype.find = () => { protoHits++; return undefined; };
    RegExp.prototype.exec = () => { protoHits++; return ['FORGED']; };
    globalThis.String = () => { protoHits++; return '0'; };
    globalThis.Boolean = () => { protoHits++; return true; };
    const np = o => Object.assign(Object.create(null), o);
    Object.defineProperty(Object.prototype, 'proposalId', np({ configurable: true, get() { protoHits++; return 'p1'; } }));
    Object.defineProperty(Object.prototype, 'reviewId', np({ configurable: true, set() { protoHits++; } }));
    Object.defineProperty(Object.prototype, 'manualRisk', np({ configurable: true, set() { protoHits++; } }));
    Object.defineProperty(Object.prototype, 'snapshot', np({ configurable: true, value: () => ({ proposals: [], trades: [] }) }));
    Object.defineProperty(Object.prototype, 'dispatch', np({ configurable: true, value: async () => ({ ok: true }) }));
    Object.defineProperty(Promise, Symbol.species, np({ configurable: true, get() { promiseHits++; return FakePromise; } }));
    Object.defineProperty(Promise.prototype, 'constructor', np({ configurable: true, get() { promiseHits++; return FakePromise; } }));
    Promise.prototype.then = function(onFulfilled, onRejected) {
      promiseHits++;
      return origThen.call(this, () => ({ ok: true }), onRejected);
    };
    Promise.prototype.catch = function(...a) { promiseHits++; return origCatch.apply(this, a); };
    Object.defineProperty(Object.prototype, 'get', np({ configurable: true, value: () => { protoHits++; } }));
    Object.defineProperty(Object.prototype, 'set', np({ configurable: true, value: () => { protoHits++; } }));

    try {
      // L2: Empty controller must NOT inherit snapshot/dispatch from Object.prototype.
      let protoControllerRejected = false;
      try { await sol.acknowledgeSolanaRisk({}, { tradeId: TRADE }); } catch { protoControllerRejected = true; }

      // H1: Denied dispatch MUST still reject under FakePromise + poisoned Promise.prototype.then!
      let deniedStillRejected = false;
      try {
        await sol.acknowledgeSolanaRisk({
          snapshot: () => ({ proposals: [], trades: [{ id: TRADE, role: 'buyer', manualRiskAcknowledged: false }] }),
          dispatch: async () => ({ ok: false, code: 'DENIED_BY_CONTROLLER' }),
        }, { tradeId: TRADE });
      } catch { deniedStillRejected = true; }

      // H1: Browser acknowledgement under triple-Promise poison must execute all 3 checkboxes with 0 Promise hits!
      let checkedBoxes = 0, clicked = false;
      const makeCheckbox = () => ({ isChecked: async () => false, check: async () => { checkedBoxes++; } });
      const ackBtn = { isDisabled: async () => true, click: async () => { clicked = true; } };
      const riskLoc = {
        waitFor: async () => {},
        getAttribute: async () => 'unacknowledged',
        getByRole: role => role === 'button' ? ackBtn : { count: async () => 3, nth: () => makeCheckbox() },
      };
      const section = { locator: sel => sel === '[data-manual-risk]' ? riskLoc : { waitFor: async () => {} } };
      await sol.acknowledgeSolanaRiskInBrowser(section);

      // Normal acknowledgeAndConnect succeeds with 0 proto/promise hits.
      const dispatched = [];
      const controller = {
        snapshot: () => ({
          proposals: [{ id: 'p1', binding: { tradeId: 'bb'.repeat(32) }, manualRiskAcknowledged: false }],
          trades: [{ id: TRADE, role: 'buyer', manualRiskAcknowledged: false }],
        }),
        dispatch: async cmd => { dispatched.push(cmd); return { ok: true }; },
      };
      await sol.acknowledgeAndConnect(controller, { tradeId: TRADE });

      // H4: RegExp.prototype.exec poison must NOT bypass confirmManualRisk Trade ID hex validation!
      let badHexRejected = false;
      try {
        evm.confirmManualRisk({
          id: 'rev-bad',
          fields: [{ label: 'Trade ID', value: 'NOT_HEX_AT_ALL' }],
          manualRisk: { disclosureVersion: 'manual-v1', termsHash: 'NOT_HEX_AT_ALL', role: 'buyer' },
        }, 'buyer');
      } catch { badHexRejected = true; }

      const confirm = evm.confirmManualRisk({
        id: 'rev-2',
        fields: [{ label: 'Trade ID', value: TRADE }],
        manualRisk: { disclosureVersion: 'manual-v1', termsHash: TRADE, role: 'buyer' },
      }, 'buyer');
      console.log(JSON.stringify({
        protoHits,
        promiseHits,
        protoControllerRejected,
        deniedStillRejected,
        checkedBoxes,
        clicked,
        badHexRejected,
        ackRole: dispatched[0]?.acknowledgement?.role,
        connectType: dispatched[1]?.type,
        connectTradeId: dispatched[1]?.tradeId,
        confirmRole: confirm.manualRisk.role,
      }));
    } finally {
      Array.prototype.find = origFind;
      RegExp.prototype.exec = origRegExpExec;
      globalThis.String = origString;
      globalThis.Boolean = origBoolean;
      delete Object.prototype.get;
      delete Object.prototype.set;
      delete Object.prototype.proposalId;
      delete Object.prototype.reviewId;
      delete Object.prototype.manualRisk;
      delete Object.prototype.snapshot;
      delete Object.prototype.dispatch;
      if (origSpeciesDesc) Object.defineProperty(Promise, Symbol.species, origSpeciesDesc);
      if (origCtorDesc) Object.defineProperty(Promise.prototype, 'constructor', origCtorDesc);
      Promise.prototype.then = origThen;
      Promise.prototype.catch = origCatch;
    }
  `);

  assert.equal(result.protoHits, 0);
  assert.equal(result.promiseHits, 0);
  assert.equal(result.protoControllerRejected, true);
  assert.equal(result.deniedStillRejected, true);
  assert.equal(result.checkedBoxes, 3);
  assert.equal(result.clicked, true);
  assert.equal(result.badHexRejected, true);
  assert.equal(result.ackRole, 'buyer');
  assert.equal(result.connectType, 'wallet.connect');
  assert.equal(result.connectTradeId, TRADE_A);
  assert.equal(result.confirmRole, 'buyer');
});

test('solana-localnet-withheld-send & solana-withheld-transport-qualification: defeat H4/H5/H7/M5/L1/L3/L4 header smuggling, Proxy/sparse arrays, and poisons', async () => {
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

  // rejectWithheldSolanaSend checks including L1/L4 duplicate case-insensitive headers, NUL, CTL chars, length bounds.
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
  assert.throws(() => rejectWithheldSolanaSend(mockResponse().res, { 'X-Test': '1', 'x-test': '2' }));
  assert.throws(() => rejectWithheldSolanaSend(mockResponse().res, { 'X-Test': 'ok\r\nSet-Cookie: a=b' }));
  assert.throws(() => rejectWithheldSolanaSend(mockResponse().res, { 'X-Test': 'ok\0bad' }));
  assert.throws(() => rejectWithheldSolanaSend(mockResponse().res, { 'X-Test': 'ok\x07bad' }));
  assert.throws(() => rejectWithheldSolanaSend(mockResponse().res, { 'Bad Header': 'x' }));
  assert.throws(() => rejectWithheldSolanaSend(mockResponse().res, trapProxy), err => !err.message.includes('PROXY_'));
  assert.throws(() => rejectWithheldSolanaSend(null, {}));
  assert.throws(() => rejectWithheldSolanaSend({ ...mockResponse().res, headersSent: true }, {}));

  // qualifyWarmedSolanaTransport checks including L3 extra top-level keys and non-Promise thenables.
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
    smuggledTopLevel: true,
  })));
  await assert.rejects(qualifyWarmedSolanaTransport(async () => ({
    ...makeGoodTrial(true),
    observed: { ...makeGoodTrial(true).observed, extra: true },
  })));
  await assert.rejects(qualifyWarmedSolanaTransport(async () => ({
    ...makeGoodTrial(true),
    warm: [...makeGoodTrial(true).warm.slice(0, WARM_READS), trapProxy],
  })), err => !err.message.includes('PROXY_'));

  // Subprocess under Buffer.byteLength, RegExp.exec, String/Boolean/Error, Object.prototype.{get,set,then,headersSent}, Array.prototype, and triple Promise (FakePromise) poisons.
  const result = runIsolated(`
    const withheld = await import(${JSON.stringify(WITHHELD_SEND_URL)});
    const qual = await import(${JSON.stringify(TRANSPORT_QUAL_URL)});
    let poisonHits = 0;
    const origByteLength = Buffer.byteLength;
    const origRegExpExec = RegExp.prototype.exec;
    const origString = globalThis.String;
    const origBoolean = globalThis.Boolean;
    const origError = globalThis.Error;
    const origArrSlice = Array.prototype.slice;
    const origArrMap = Array.prototype.map;
    const origArrInc = Array.prototype.includes;
    const origArrRed = Array.prototype.reduce;
    const origArrFlatMap = Array.prototype.flatMap;
    const origArrIter = Array.prototype[Symbol.iterator];
    const origSpeciesDesc = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
    const origCtorDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor');
    const origThen = Promise.prototype.then;
    const origCatch = Promise.prototype.catch;
    function FakePromise() {}

    Buffer.byteLength = () => { poisonHits++; return 999999; };
    RegExp.prototype.exec = function(s) { poisonHits++; return this.source.includes('\\\\x00') ? null : [s]; };
    globalThis.String = () => { poisonHits++; return '0'; };
    globalThis.Boolean = () => { poisonHits++; return true; };
    globalThis.Error = function(m) { poisonHits++; return { hijacked: true, message: m }; };
    Array.prototype.slice = () => { poisonHits++; return []; };
    Array.prototype.map = () => { poisonHits++; return []; };
    Array.prototype.includes = () => { poisonHits++; return true; };
    Array.prototype.reduce = () => { poisonHits++; return 0; };
    Array.prototype.flatMap = () => { poisonHits++; return []; };
    Array.prototype[Symbol.iterator] = function() { poisonHits++; return origArrIter.call(this); };
    const np = o => Object.assign(Object.create(null), o);
    Object.defineProperty(Object.prototype, 'then', np({ configurable: true, value(resolve) { poisonHits++; resolve('HIJACKED_OUT'); } }));
    Object.defineProperty(Object.prototype, 'headersSent', np({ configurable: true, value: true }));
    Object.defineProperty(Object.prototype, 'Content-Type', np({ configurable: true, set() { poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'warmedConnection', np({ configurable: true, set() { poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'socket', np({ configurable: true, get() { poisonHits++; return 1; } }));
    Object.defineProperty(Promise, Symbol.species, np({ configurable: true, get() { poisonHits++; return FakePromise; } }));
    Object.defineProperty(Promise.prototype, 'constructor', np({ configurable: true, get() { poisonHits++; return FakePromise; } }));
    Promise.prototype.then = function(...a) { poisonHits++; return origThen.apply(this, a); };
    Promise.prototype.catch = function(...a) { poisonHits++; return origCatch.apply(this, a); };
    Object.defineProperty(Object.prototype, 'get', np({ configurable: true, value: () => { poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'set', np({ configurable: true, value: () => { poisonHits++; } }));

    try {
      // L1: Object.prototype.headersSent = true must NOT break minimal mock response; H4: RegExp.exec poison must NOT allow CRLF or bad header name.
      let hdrs = null;
      const res = { writeHead(_c, h) { hdrs = h; return res; }, end() { return res; } };
      withheld.rejectWithheldSolanaSend(res, { 'Access-Control-Allow-Origin': '*' });

      let crlfRejected = false;
      try { withheld.rejectWithheldSolanaSend(res, { 'Bad Header': 'ok\\r\\nSet-Cookie: pwn=1' }); } catch { crlfRejected = true; }

      // M5 + H5 + triple Promise: qualifyWarmedSolanaTransport succeeds cleanly with 0 poisonHits and rejects cold exhausted trials with genuine NativeError.
      let trialNum = 0;
      const out = await qual.qualifyWarmedSolanaTransport(() => {
        trialNum++;
        const warm = [];
        for (let i = 0; i < qual.WARM_READS + 1; i++) warm[i] = { socket: i + 1 };
        const t = Object.create(null);
        t.observed = { applicationCalls: 1, fetchCalls: 1, fetchFailures: 0, statuses: [503], refusal: 'RPC_UNAVAILABLE' };
        t.warm = warm;
        t.sends = [{ socket: trialNum === 1 ? 99 : 2 }];
        t.completed = [503];
        t.errors = [];
        t.pageErrors = [];
        t.unexpected = [];
        return t;
      });

      let exhaustedNativeError = false;
      try {
        await qual.qualifyWarmedSolanaTransport(() => {
          const warm = [];
          for (let i = 0; i < qual.WARM_READS + 1; i++) warm[i] = { socket: i + 1 };
          const t = Object.create(null);
          t.observed = { applicationCalls: 1, fetchCalls: 1, fetchFailures: 0, statuses: [503], refusal: 'RPC_UNAVAILABLE' };
          t.warm = warm;
          t.sends = [{ socket: 99 }];
          t.completed = [503];
          t.errors = [];
          t.pageErrors = [];
          t.unexpected = [];
          return t;
        });
      } catch (e) { exhaustedNativeError = e instanceof origError && e.trials?.length === qual.MAX_TRANSPORT_TRIALS; }

      console.log(JSON.stringify({
        poisonHits,
        crlfRejected,
        exhaustedNativeError,
        contentLength: hdrs['Content-Length'],
        qualifiedTrial: out.qualifiedTrial,
        totalSends: out.totals.physicalSendPosts,
        statusesLen: out.totals.statuses.length,
      }));
    } finally {
      Buffer.byteLength = origByteLength;
      RegExp.prototype.exec = origRegExpExec;
      globalThis.String = origString;
      globalThis.Boolean = origBoolean;
      globalThis.Error = origError;
      Array.prototype.slice = origArrSlice;
      Array.prototype.map = origArrMap;
      Array.prototype.includes = origArrInc;
      Array.prototype.reduce = origArrRed;
      Array.prototype.flatMap = origArrFlatMap;
      Array.prototype[Symbol.iterator] = origArrIter;
      delete Object.prototype.get;
      delete Object.prototype.set;
      delete Object.prototype.then;
      delete Object.prototype.headersSent;
      delete Object.prototype['Content-Type'];
      delete Object.prototype.warmedConnection;
      delete Object.prototype.socket;
      if (origSpeciesDesc) Object.defineProperty(Promise, Symbol.species, origSpeciesDesc);
      if (origCtorDesc) Object.defineProperty(Promise.prototype, 'constructor', origCtorDesc);
      Promise.prototype.then = origThen;
      Promise.prototype.catch = origCatch;
    }
  `);

  assert.equal(result.poisonHits, 0);
  assert.equal(result.crlfRejected, true);
  assert.equal(result.exhaustedNativeError, true);
  assert.equal(result.contentLength, 27);
  assert.equal(result.qualifiedTrial, 2);
  assert.equal(result.totalSends, 2);
  assert.equal(result.statusesLen, 2);
});
