import { acknowledgeAndConnect } from '../../../scripts/lib/solana-localnet-manual-risk.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { SolanaRecoveryController } from '../src/solana-localnet/controller.ts';
import { parseSolanaLocalnetConfig, solanaLocalnetConfigDocument } from '../src/solana-localnet/config.ts';
import { createSolanaFundingProposalRecord, SOLANA_FUNDING_PROPOSAL_FORMAT as PROPOSAL_FORMAT } from '../src/solana-localnet/funding-proposal.ts';
import { EncryptedVaultService } from '../../../packages/storage/index.ts';
import { encodeBase64url } from '../../../packages/schemas/index.ts';
import { VaultStorageError } from '../../../packages/storage/src/idb-vault-store.ts';
import { encodeSolanaTerms, sha256Hex } from '../../../packages/domain/index.ts';
import { createRecoveryDocument, parseRecoveryDocument } from '../../../packages/chain-solana/src/recovery.ts';
import { bindSolanaTrade } from '../../../packages/chain-solana/src/bind.ts';
import { setupClient } from '../../../packages/chain-solana/test/lifecycle-support.mjs';
import { key, makeRegistry, shaHex } from '../../../packages/chain-solana/test/support.mjs';
import { configOption } from './solana-localnet-support.mjs';
import { mounted, nodes, words, TRADE } from './solana-funding-flow-ui-support.mjs';

const RECORD_FORMAT = 'p2p-offramp/solana-local-recovery/v1';
const PASS = 'synthetic resilience profile passphrase';
const DEST = 'synthetic resilience restored passphrase';
const utf8 = new TextEncoder();
const hex = bytes => Array.from(bytes, x => x.toString(16).padStart(2, '0')).join('');
const success = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result; };
const value = result => success(result).value;

async function recordId(termsHash) {
  const digest = await crypto.subtle.digest('SHA-256', utf8.encode(`${RECORD_FORMAT}\0${termsHash}`));
  return hex(new Uint8Array(digest).subarray(0, 16));
}

function store() {
  const rows = new Map();
  return {
    rows, writes: 0,
    async get(id) { return structuredClone(rows.get(id)); },
    async add(row, options) { options?.assertCurrent?.(); assert.equal(rows.has(row.profileId), false); rows.set(row.profileId, structuredClone(row)); },
    async compareAndSwap(before, after, options) {
      options?.assertCurrent?.();
      if (JSON.stringify(rows.get(before.profileId)) !== JSON.stringify(before)) throw new VaultStorageError('CONFLICT');
      rows.set(after.profileId, structuredClone(after));
      this.writes++;
    },
    async addWithSource(source, next, options) { assert.deepEqual(rows.get(source.profileId), source); await this.add(next, options); },
    async listProfileIds() { return { profileIds: [...rows.keys()].sort(), truncated: false }; },
    subscribeInvalidation: () => () => {},
  };
}

async function makeMismatchedRecovery(env, variant, index = 0) {
  const baseTerms = {
    ...env.terms,
    sellerNonce: shaHex(utf8.encode(`mismatched-recovery:${variant}:${index}`)),
  };
  let networkId = 'solana-localnet';
  let deploymentId = 'local-escrow-v1';
  let genesisHash = env.terms.genesisHash;
  let programId = env.terms.programId;
  let artifactSha256 = env.trade.deployment.artifactSha256;
  let programDataSha256 = env.trade.deployment.runtime.programDataSha256;

  if (variant === 'genesisHash') genesisHash = key('other-local-genesis');
  else if (variant === 'programId') programId = key('other-local-program');
  else if (variant === 'networkId') networkId = 'older-local-network';
  else if (variant === 'deploymentId') deploymentId = 'older-escrow-v0';
  else if (variant === 'artifactSha256') artifactSha256 = 'aa'.repeat(32);
  else if (variant === 'programDataSha256') programDataSha256 = 'bb'.repeat(32);

  const terms = { ...baseTerms, genesisHash, programId };
  const tradeId = await sha256Hex(encodeSolanaTerms(terms));
  const network = {
    id: networkId, chain: 'solana', chainIdentity: genesisHash, genesisHash, endpoints: [],
    finality: { kind: 'solana-commitment', commitment: 'finalized' },
    assets: [{ id: 'sol', kind: 'native', address: null, decimals: 9, transferPolicy: 'exact-transfer' }],
    deployments: [], environment: 'local',
  };
  const deployment = {
    id: deploymentId, address: programId, protocolVersion: 1, artifactSha256,
    runtime: { kind: 'solana-program', programDataSha256, upgradeAuthority: null },
    supportedAssetIds: ['sol'],
  };
  const registry = {
    network: id => (id === networkId ? network : null),
    deployment: (n, d) => (n === networkId && d === deploymentId ? deployment : null),
  };
  const bound = value(bindSolanaTrade(registry, { chain: 'solana', networkId, deploymentId, tradeId }, terms));
  return parseRecoveryDocument(value(createRecoveryDocument(bound)));
}

async function seedVaultRecords(data, profileId, records) {
  const vault = new EncryptedVaultService(data, crypto, { lifecycle: false });
  try {
    const s = value(await vault.unlock(profileId, PASS));
    value(await vault.commit(s.sessionId, s.revision, records.map(record => ({ op: 'put', record }))));
  } finally {
    vault.dispose();
  }
}

async function makeRecoveryVaultRecord(document, role = 'seller', originProfileId) {
  const id = await recordId(document.termsHash);
  const payload = encodeBase64url(utf8.encode(JSON.stringify({ format: RECORD_FORMAT, document, role, originProfileId })));
  return { id, kind: 'trade', schemaVersion: 1, payload };
}

async function seedRecoveryRecord(data, profileId, document, role = 'seller', originProfileId = profileId) {
  await seedVaultRecords(data, profileId, [await makeRecoveryVaultRecord(document, role, originProfileId)]);
}

async function fixture(t, mismatchVariant = 'genesisHash') {
  const env = setupClient();
  const data = store();
  const option = configOption(network => {
    network.genesisHash = network.chainIdentity = env.terms.genesisHash;
    network.deployments[0].artifactSha256 = env.trade.deployment.artifactSha256;
    network.deployments[0].runtime.programDataSha256 = env.trade.deployment.runtime.programDataSha256;
  });
  const config = await parseSolanaLocalnetConfig(solanaLocalnetConfigDocument(option));
  const controller = new SolanaRecoveryController(config, env.walletFake.wallet, env.cluster.rpc, env.cluster.sendRpc, { store: data });
  t.after(() => { controller.dispose(); env.client.dispose(); });

  const profileId = success(await controller.dispatch({ type: 'profile.create', passphrase: PASS })).snapshot.profileId;
  const matchingDoc = value(createRecoveryDocument(env.trade));
  const mismatchedDoc = await makeMismatchedRecovery(env, mismatchVariant);

  success(await controller.dispatch({ type: 'recovery.import', text: JSON.stringify(matchingDoc), role: 'seller' }));
  success(await controller.dispatch({ type: 'profile.lock' }));
  await seedRecoveryRecord(data, profileId, mismatchedDoc, 'seller');

  return { env, data, config, controller, profileId, matchingDoc, mismatchedDoc };
}

for (const variant of ['genesisHash', 'programId', 'networkId', 'deploymentId', 'artifactSha256', 'programDataSha256']) {
  test(`unlock succeeds with a ${variant}-mismatched recovery record retained read-only alongside a matching record`, async t => {
    const f = await fixture(t, variant);
    const rpcCallsBefore = f.env.cluster.calls.length;
    const unlocked = success(await f.controller.dispatch({ type: 'profile.unlock', profileId: f.profileId, passphrase: PASS }));
    assert.equal(unlocked.snapshot.phase, 'ready');
    assert.equal(unlocked.snapshot.profileId, f.profileId);
    assert.equal(unlocked.snapshot.error, null);
    assert.equal(unlocked.snapshot.trades.length, 2);
    assert.deepEqual(unlocked.snapshot.tradeCapacity, { used: 1, limit: 8 });

    const matching = unlocked.snapshot.trades.find(tr => tr.id === f.matchingDoc.termsHash);
    const mismatched = unlocked.snapshot.trades.find(tr => tr.id === f.mismatchedDoc.termsHash);
    assert.ok(matching);
    assert.ok(mismatched);

    assert.equal(matching.bindingStatus, 'available');
    assert.equal(matching.state, 'funded');

    assert.equal(mismatched.bindingStatus, 'configuration-mismatch');
    assert.equal(mismatched.state, 'unverified');
    assert.equal(mismatched.paidOut, false);
    assert.equal(mismatched.chainTimeSeconds, null);
    assert.equal(mismatched.canRelease, false);
    assert.equal(mismatched.canRefund, false);
    assert.equal(mismatched.canPayout, false);
    assert.equal(mismatched.manualRiskAcknowledged, false);

    // Refresh must skip RPC calls for the mismatched record's escrow while refreshing the matching record.
    const newCalls = f.env.cluster.calls.slice(rpcCallsBefore);
    assert.equal(JSON.stringify(newCalls).includes(f.mismatchedDoc.escrow.address), false, 'mismatched escrow must not be queried over RPC');
    const refreshed = success(await f.controller.dispatch({ type: 'refresh' }));
    assert.equal(refreshed.snapshot.error, null);
    assert.equal(refreshed.snapshot.trades.find(tr => tr.id === f.matchingDoc.termsHash).state, 'funded');
    assert.equal(refreshed.snapshot.trades.find(tr => tr.id === f.mismatchedDoc.termsHash).bindingStatus, 'configuration-mismatch');

    // Every chain/wallet/review/migration/risk action on the mismatched record refuses cleanly with WRONG_CHAIN.
    const writesBefore = f.data.writes;
    for (const command of [
      { type: 'wallet.connect', tradeId: f.mismatchedDoc.termsHash },
      { type: 'review.prepare', tradeId: f.mismatchedDoc.termsHash, action: 'release', fiatReceiptConfirmed: true },
      { type: 'review.prepare', tradeId: f.mismatchedDoc.termsHash, action: 'refund' },
      { type: 'review.prepare', tradeId: f.mismatchedDoc.termsHash, action: 'payout', maxRentTopUpLamports: '0' },
      { type: 'journal.migration.prepare', tradeId: f.mismatchedDoc.termsHash },
      {
        type: 'manualRisk.acknowledge',
        acknowledgement: {
          termsHash: f.mismatchedDoc.termsHash,
          role: 'seller',
          disclosureVersion: 'manual-v1',
          sellerWithholdingAcknowledged: true,
          railReversibilityAcknowledged: true,
          deadlineRiskAcknowledged: true,
        },
      },
    ]) {
      const refused = await f.controller.dispatch(command);
      assert.equal(refused.ok, false, command.type);
      assert.equal(refused.code, 'WRONG_CHAIN', command.type);
      assert.equal(refused.snapshot.profileId, f.profileId, `${command.type} must not lock the profile`);
    }
    assert.equal(f.data.writes, writesBefore, 'refused actions on mismatched trade write nothing');
    assert.equal(f.env.walletFake.calls.connect, 0);
    assert.equal(f.env.walletFake.calls.sign.length, 0);

    // Export STILL succeeds for the mismatched record without RPC or writes.
    const rpcBeforeExport = f.env.cluster.calls.length;
    const exported = success(await f.controller.dispatch({ type: 'recovery.export', tradeId: f.mismatchedDoc.termsHash }));
    assert.deepEqual(JSON.parse(exported.recoveryJson), f.mismatchedDoc);
    assert.equal(f.env.cluster.calls.length, rpcBeforeExport);
    assert.equal(f.data.writes, writesBefore);

    // The matching record remains completely usable for wallet connect and review preparation.
    const connected = success(await acknowledgeAndConnect(f.controller, { tradeId: f.matchingDoc.termsHash }));
    assert.equal(connected.snapshot.trades.find(tr => tr.id === f.matchingDoc.termsHash).canRelease, true);
    const prepared = success(await f.controller.dispatch({
      type: 'review.prepare', tradeId: f.matchingDoc.termsHash, action: 'release', fiatReceiptConfirmed: true,
    }));
    assert.equal(prepared.snapshot.review.action, 'release');
    success(await f.controller.dispatch({ type: 'review.cancel' }));
  });
}

test('fresh-key backup.restore succeeds with a mismatched recovery record retained read-only alongside a matching record', async t => {
  const f = await fixture(t, 'genesisHash');
  success(await f.controller.dispatch({ type: 'profile.unlock', profileId: f.profileId, passphrase: PASS }));
  const backup = success(await f.controller.dispatch({ type: 'backup.export' })).backupBytes;
  success(await f.controller.dispatch({ type: 'profile.lock' }));

  const restored = success(await f.controller.dispatch({
    type: 'backup.restore', bytes: backup, sourcePassphrase: PASS, destinationPassphrase: DEST,
  }));
  assert.notEqual(restored.snapshot.profileId, f.profileId);
  assert.equal(restored.snapshot.trades.length, 2);
  const mismatched = restored.snapshot.trades.find(tr => tr.id === f.mismatchedDoc.termsHash);
  const matching = restored.snapshot.trades.find(tr => tr.id === f.matchingDoc.termsHash);
  assert.equal(mismatched.bindingStatus, 'configuration-mismatch');
  assert.equal(mismatched.restored, true);
  assert.equal(matching.bindingStatus, 'available');
  assert.equal(matching.state, 'funded');
  const exported = success(await f.controller.dispatch({ type: 'recovery.export', tradeId: f.mismatchedDoc.termsHash }));
  assert.deepEqual(JSON.parse(exported.recoveryJson), f.mismatchedDoc);
});

test('SolanaLocalnetRoot renders a clear read-only notice for configuration-mismatch recovery records and keeps export available', async t => {
  const ui = await mounted(t, {}, {
    trade: {
      bindingStatus: 'configuration-mismatch',
      state: 'unverified',
      paidOut: false,
      chainTimeSeconds: null,
      manualRiskAcknowledged: false,
      journalVersion: null,
      canRelease: false,
      canRefund: false,
      canPayout: false,
      exitReasons: { release: 'unverified', refund: 'unverified', payout: 'unverified' },
    },
  });
  const card = nodes(ui.render(), n => n.props['data-trade-id'] === TRADE)[0];
  assert.ok(card);
  assert.equal(card.props['data-binding-status'], 'configuration-mismatch');
  const text = words(card);
  assert.match(text, /different local validator configuration/i);
  assert.match(text, /disabled/i);
  assert.match(text, /export/i);
  assert.equal(nodes(card, n => n.props['data-testid'] === 'trade-config-mismatch').length, 1);

  // Export button stays present and enabled; wallet/chain/risk/migration buttons are omitted.
  const exportBtn = nodes(card, n => n.type === 'button' && words(n) === 'Export public recovery JSON')[0];
  assert.ok(exportBtn);
  assert.equal(exportBtn.props.disabled, false);
  for (const forbidden of ['Connect seller wallet', 'Review release', 'Review refund', 'Review separate payout', 'Acknowledge settlement risks', 'Review journal upgrade']) {
    assert.equal(nodes(card, n => n.type === 'button' && words(n) === forbidden).length, 0, forbidden);
  }
  exportBtn.props.onClick();
  await turn();
  assert.deepEqual(JSON.parse(JSON.stringify(ui.calls.at(-1))), { type: 'recovery.export', tradeId: TRADE });
});

test('8 mismatched recovery records and 8 mismatched proposals from prior validator resets do not consume active MAX_TRADES slots', async t => {
  const env = setupClient();
  const data = store();
  const option = configOption(network => {
    network.genesisHash = network.chainIdentity = env.terms.genesisHash;
    network.deployments[0].artifactSha256 = env.trade.deployment.artifactSha256;
    network.deployments[0].runtime.programDataSha256 = env.trade.deployment.runtime.programDataSha256;
  });
  const config = await parseSolanaLocalnetConfig(solanaLocalnetConfigDocument(option));
  const controller = new SolanaRecoveryController(config, env.walletFake.wallet, env.cluster.rpc, env.cluster.sendRpc, { store: data });
  t.after(() => { controller.dispose(); env.client.dispose(); });

  const profileId = success(await controller.dispatch({ type: 'profile.create', passphrase: PASS })).snapshot.profileId;
  success(await controller.dispatch({ type: 'profile.lock' }));

  // Seed 8 mismatched recovery records (prior genesisHash) AND 8 mismatched proposals (prior genesisHash).
  const oldGenesis = key('prior-validator-genesis');
  const priorConfig = {
    ...config,
    network: { ...config.network, genesisHash: oldGenesis, chainIdentity: oldGenesis },
  };
  const mismatchedDocs = [];
  const seeded = [];
  for (let i = 0; i < 8; i++) {
    const doc = await makeMismatchedRecovery(env, 'genesisHash', i + 10);
    mismatchedDocs.push(doc);
    seeded.push(await makeRecoveryVaultRecord(doc, 'seller', profileId));
    const propDoc = {
      format: PROPOSAL_FORMAT,
      terms: { ...env.terms, genesisHash: oldGenesis, sellerNonce: shaHex(utf8.encode(`mismatched-proposal:${i}`)) },
    };
    const propRec = await createSolanaFundingProposalRecord(utf8.encode(JSON.stringify(propDoc)), priorConfig, profileId);
    seeded.push(propRec.record);
  }
  await seedVaultRecords(data, profileId, seeded);

  // Unlock under the new validator config: 0 active slots used, all 8 mismatched recovery records & 8 mismatched proposals retained read-only.
  const unlocked = success(await controller.dispatch({ type: 'profile.unlock', profileId, passphrase: PASS }));
  assert.deepEqual(unlocked.snapshot.tradeCapacity, { used: 0, limit: 8 });
  assert.equal(unlocked.snapshot.trades.length, 8);
  assert.equal(unlocked.snapshot.proposals.length, 8);
  assert.ok(unlocked.snapshot.trades.every(tr => tr.bindingStatus === 'configuration-mismatch'));
  assert.ok(unlocked.snapshot.proposals.every(p => p.bindingStatus === 'configuration-mismatch'));

  // All 8 mismatched recovery records remain exportable.
  for (const doc of mismatchedDocs) {
    const exported = success(await controller.dispatch({ type: 'recovery.export', tradeId: doc.termsHash }));
    assert.deepEqual(JSON.parse(exported.recoveryJson), doc);
  }

  // Importing 1 new active recovery record succeeds without LIMIT_EXCEEDED and uses 1 active slot!
  const activeDoc = value(createRecoveryDocument(env.trade));
  const imported = success(await controller.dispatch({ type: 'recovery.import', text: JSON.stringify(activeDoc), role: 'seller' }));
  assert.deepEqual(imported.snapshot.tradeCapacity, { used: 1, limit: 8 });
  assert.equal(imported.snapshot.trades.length, 9);
  assert.equal(imported.snapshot.trades.find(tr => tr.id === activeDoc.termsHash).bindingStatus, 'available');

  // Importing 7 more active proposals fills the remaining 7 active slots (total used === 8), and only the 9th active binding hits LIMIT_EXCEEDED!
  for (let i = 1; i <= 7; i++) {
    const propDoc = {
      format: PROPOSAL_FORMAT,
      terms: { ...env.terms, sellerNonce: shaHex(utf8.encode(`new-active-proposal:${i}`)) },
    };
    const res = success(await controller.dispatch({ type: 'funding.proposal.import', text: JSON.stringify(propDoc) }));
    assert.deepEqual(res.snapshot.tradeCapacity, { used: 1 + i, limit: 8 });
  }
  const ninthActive = {
    format: PROPOSAL_FORMAT,
    terms: { ...env.terms, sellerNonce: shaHex(utf8.encode('new-active-proposal:8')) },
  };
  const refused = await controller.dispatch({ type: 'funding.proposal.import', text: JSON.stringify(ninthActive) });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'LIMIT_EXCEEDED');
  assert.deepEqual(refused.snapshot.tradeCapacity, { used: 8, limit: 8 });
});

test('mismatched records above MAX_MISMATCHED_RECORDS (32) stay visible and exportable on unlock while active records still load', async t => {
  const env = setupClient();
  const data = store();
  const option = configOption(network => {
    network.genesisHash = network.chainIdentity = env.terms.genesisHash;
    network.deployments[0].artifactSha256 = env.trade.deployment.artifactSha256;
    network.deployments[0].runtime.programDataSha256 = env.trade.deployment.runtime.programDataSha256;
  });
  const config = await parseSolanaLocalnetConfig(solanaLocalnetConfigDocument(option));
  const controller = new SolanaRecoveryController(config, env.walletFake.wallet, env.cluster.rpc, env.cluster.sendRpc, { store: data });
  t.after(() => { controller.dispose(); env.client.dispose(); });

  const profileId = success(await controller.dispatch({ type: 'profile.create', passphrase: PASS })).snapshot.profileId;
  const activeDoc = value(createRecoveryDocument(env.trade));
  success(await controller.dispatch({ type: 'recovery.import', text: JSON.stringify(activeDoc), role: 'seller' }));
  success(await controller.dispatch({ type: 'profile.lock' }));

  const seeded = [];
  for (let i = 0; i < 34; i++) {
    const doc = await makeMismatchedRecovery(env, 'genesisHash', 100 + i);
    seeded.push(await makeRecoveryVaultRecord(doc, 'seller', profileId));
  }
  await seedVaultRecords(data, profileId, seeded);

  const unlocked = success(await controller.dispatch({ type: 'profile.unlock', profileId, passphrase: PASS }));
  assert.equal(unlocked.snapshot.phase, 'ready');
  assert.deepEqual(unlocked.snapshot.tradeCapacity, { used: 1, limit: 8 });
  const active = unlocked.snapshot.trades.find(tr => tr.id === activeDoc.termsHash);
  assert.ok(active);
  assert.equal(active.bindingStatus, 'available');
  assert.equal(active.state, 'funded');
  const mismatched = unlocked.snapshot.trades.filter(tr => tr.bindingStatus === 'configuration-mismatch');
  // The bound refuses new records. It must not hide saved ones, whose public recovery file could then not be exported.
  assert.equal(mismatched.length, 34); assert.deepEqual(unlocked.snapshot.readOnlyRecords, { used: 34, limit: 32 });
  for (const { id } of mismatched) success(await controller.dispatch({ type: 'recovery.export', tradeId: id }));
  const another = { format: PROPOSAL_FORMAT, terms: { ...env.terms, sellerNonce: shaHex(utf8.encode('one-more')) } };
  assert.equal((await controller.dispatch({ type: 'funding.proposal.import', text: JSON.stringify(another) })).code, 'LIMIT_EXCEEDED');
});

