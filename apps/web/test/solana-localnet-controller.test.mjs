import { acknowledgeAndConnect } from '../../../scripts/lib/solana-localnet-manual-risk.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { SolanaRecoveryController } from '../src/solana-localnet/controller.ts';
import { parseSolanaLocalnetConfig, solanaLocalnetConfigDocument } from '../src/solana-localnet/config.ts';
import { configOption } from './solana-localnet-support.mjs';
import { setupClient } from '../../../packages/chain-solana/test/lifecycle-support.mjs';
import { account, RENT, RENT_MIN, rentBytes, SYSVAR } from '../../../packages/chain-solana/test/support.mjs';
import { createRecoveryDocument } from '../../../packages/chain-solana/src/recovery.ts';
import { openEnvelope, disposeMaterial } from '../../../packages/storage/src/vault-crypto.ts';
import { VaultStorageError } from '../../../packages/storage/src/idb-vault-store.ts';
import { readSolanaVaultRecords, assertSolanaSendMarked } from '../../../scripts/lib/solana-localnet-send-evidence.mjs';

const PASS = 'synthetic Solana unit profile passphrase';
const success = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result; };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

function store() {
  const rows = new Map();
  return { async get(id) { return structuredClone(rows.get(id)); },
    async add(row, options) { options?.assertCurrent?.(); assert.equal(rows.has(row.profileId), false); rows.set(row.profileId, structuredClone(row)); },
    async compareAndSwap(before, after, options) { options?.assertCurrent?.();
      if (this.conflict || JSON.stringify(rows.get(before.profileId)) !== JSON.stringify(before)) throw new VaultStorageError('CONFLICT');
      rows.set(after.profileId, structuredClone(after)); },
    async addWithSource(source, next, options) { assert.deepEqual(rows.get(source.profileId), source); await this.add(next, options); },
    async listProfileIds() { return { profileIds: [...rows.keys()].sort(), truncated: false }; },
    subscribeInvalidation() { return () => {}; }, rows, conflict: false };
}
async function composed(t, options = {}) {
  const env = setupClient(), data = store(), option = configOption(network => {
    network.genesisHash = network.chainIdentity = env.terms.genesisHash;
    network.deployments[0].artifactSha256 = env.trade.deployment.artifactSha256;
    network.deployments[0].runtime.programDataSha256 = env.trade.deployment.runtime.programDataSha256;
  });
  const config = await parseSolanaLocalnetConfig(solanaLocalnetConfigDocument(option));
  const controller = new SolanaRecoveryController(
    config, env.walletFake.wallet, env.cluster.rpc, env.cluster.sendRpc, { store: data, ...options.controller },
  );
  t.after(() => { controller.dispose(); env.client.dispose(); });
  const id = success(await controller.dispatch({ type: 'profile.create', passphrase: PASS })).snapshot.profileId;
  const receipt = createRecoveryDocument(env.trade); assert.equal(receipt.ok, true);
  const document = receipt.value;
  const read = async (profile = id, passphrase = PASS) => {
    const opened = await openEnvelope(data.rows.get(profile), passphrase, crypto);
    try { return { snapshot: opened.snapshot, ...readSolanaVaultRecords(opened.snapshot) }; } finally { disposeMaterial(opened.material); }
  };
  const importTrade = async () => success(await controller.dispatch({ type: 'recovery.import', text: JSON.stringify(document), role: options.role ?? 'seller' }));
  const connect = async () => success(await acknowledgeAndConnect(controller, { tradeId: document.termsHash }));
  const prepare = async (extra = {}) => success(await controller.dispatch({ type: 'review.prepare', tradeId: document.termsHash, action: 'release', fiatReceiptConfirmed: true, ...extra }));
  return { env, data, config, controller, id, document, read, importTrade, connect, prepare };
}
test('locked recovery Worker refuses every economic command and never touches RPC or wallet', async () => {
  const config = await parseSolanaLocalnetConfig(solanaLocalnetConfigDocument(configOption()));
  let calls = 0;
  const controller = new SolanaRecoveryController(
    config,
    { features: {} },
    { request: async () => { calls++; throw Error(); } },
    { sendTransaction: async () => { calls++; throw Error(); } },
    { store: store() },
  );
  for (const command of [{ type: 'wallet.connect', tradeId: 'ab'.repeat(32) },
    { type: 'review.prepare', tradeId: 'ab'.repeat(32), action: 'release', fiatReceiptConfirmed: true },
    { type: 'recovery.import', text: '{}', role: 'seller' }]) {
    const result = await controller.dispatch(command); assert.equal(result.ok, false); assert.equal(result.code, 'LOCKED');
  }
  assert.equal(calls, 0); controller.dispose();
});
test('controller rejects shared rpc/sendRpc reference and never sends through read rpc', async () => {
  const config = await parseSolanaLocalnetConfig(solanaLocalnetConfigDocument(configOption()));
  const shared = { request: async () => { throw Error(); }, sendTransaction: async () => { throw Error(); } };
  for (const invalid of [shared, { store: store() }, { get sendTransaction() { throw Error('private'); } }]) {
    assert.throws(
      () => new SolanaRecoveryController(config, { features: {} }, shared, invalid, { store: store() }),
      error => error?.code === 'INVALID_INPUT',
    );
  }
});
test('profile lock revokes the controller immediately; unsupported commands cannot mint authority', async () => {
  const config = await parseSolanaLocalnetConfig(solanaLocalnetConfigDocument(configOption()));
  const controller = new SolanaRecoveryController(
    config,
    { features: {} },
    { request: async () => { throw Error(); } },
    { sendTransaction: async () => { throw Error(); } },
    { store: store() },
  );
  const created = await controller.dispatch({ type: 'profile.create', passphrase: 'test-only recovery controller passphrase' });
  assert.equal(created.ok, true, JSON.stringify(created)); assert.equal(created.snapshot.trades.length, 0);
  assert.equal((await controller.dispatch({ type: 'review.prepare', action: 'fund', tradeId: 'ab'.repeat(32) })).ok, false);
  assert.equal((await controller.dispatch({ type: 'profile.lock' })).snapshot.profileId, null);
  assert.equal((await controller.dispatch({ type: 'refresh' })).code, 'LOCKED'); controller.dispose();
});
test('only an original finalized funded native escrow with the embedded deployment pin can be imported', async t => {
  const f = await composed(t), wrong = structuredClone(f.document); wrong.network.programDataSha256 = 'ef'.repeat(32);
  assert.equal((await f.controller.dispatch({ type: 'recovery.import', text: JSON.stringify(wrong), role: 'seller' })).code, 'WRONG_CHAIN');
  assert.equal((await f.read()).documents.length, 0);
  f.env.cluster.world.accounts.delete(f.env.trade.escrow.address);
  assert.equal((await f.controller.dispatch({ type: 'recovery.import', text: JSON.stringify(f.document), role: 'seller' })).code, 'FUNDED_ESCROW_REQUIRED');
  assert.equal((await f.read()).documents.length, 0); assert.equal(f.env.walletFake.calls.sign.length, 0);
});
test('the complete canonical recovery document is encrypted and survives lock/reopen with its original provenance', async t => {
  const f = await composed(t); await f.importTrade();
  const records = await f.read(); assert.deepEqual(records.documents, [{ document: f.document, role: 'seller', originProfileId: f.id }]);
  assert.equal(JSON.stringify(f.data.rows.get(f.id)).includes(f.document.termsHash), false);
  success(await f.controller.dispatch({ type: 'profile.lock' }));
  const reopened = success(await f.controller.dispatch({ type: 'profile.unlock', profileId: f.id, passphrase: PASS }));
  assert.equal(reopened.snapshot.trades[0].id, f.document.termsHash); assert.equal(reopened.snapshot.trades[0].restored, false);
  assert.equal(reopened.snapshot.trades[0].canRelease, false, 'reopening never reconnects a wallet or grants transaction consent');
});
test('explicit public recovery export returns only the retained document without RPC, wallet or durable writes', async t => {
  const f = await composed(t), imported = await f.importTrade();
  assert.equal(imported.recoveryJson, undefined, 'public file data is returned only for its explicit command');
  const row = structuredClone(f.data.rows.get(f.id)), calls = f.env.cluster.calls.length;
  f.env.cluster.handle = () => { throw Error('ordinary offline export must not request chain state'); };
  const exported = success(await f.controller.dispatch({ type: 'recovery.export', tradeId: f.document.termsHash }));
  assert.deepEqual(JSON.parse(exported.recoveryJson), f.document);
  assert.ok(new TextEncoder().encode(exported.recoveryJson).byteLength <= 16384);
  assert.equal(exported.backupBytes, undefined); assert.equal(exported.restoredProfileId, undefined);
  assert.deepEqual(f.data.rows.get(f.id), row); assert.equal(f.env.cluster.calls.length, calls);
  assert.equal(f.env.walletFake.calls.connect, 0); assert.equal(f.env.walletFake.calls.sign.length, 0); assert.equal(f.env.cluster.sent.length, 0);
});
test('public export keeps an existing review unchanged and requires the selected trade in an unlocked profile', async t => {
  const f = await composed(t); await f.importTrade(); await f.connect();
  const prepared = await f.prepare(), calls = f.env.cluster.calls.length;
  const exported = success(await f.controller.dispatch({ type: 'recovery.export', tradeId: f.document.termsHash }));
  assert.equal(exported.snapshot.review.id, prepared.snapshot.review.id);
  assert.equal(f.env.cluster.calls.length, calls); assert.equal(f.env.walletFake.calls.sign.length, 0); assert.equal(f.env.cluster.sent.length, 0);
  const missing = await f.controller.dispatch({ type: 'recovery.export', tradeId: 'ab'.repeat(32) });
  assert.equal(missing.code, 'TRADE_NOT_FOUND'); assert.equal(missing.recoveryJson, undefined);
  success(await f.controller.dispatch({ type: 'profile.lock' }));
  const locked = await f.controller.dispatch({ type: 'recovery.export', tradeId: f.document.termsHash });
  assert.equal(locked.code, 'LOCKED'); assert.equal(locked.recoveryJson, undefined);
});
test('fresh-key restore retains the same public recovery document without exporting private provenance', async t => {
  const f = await composed(t); await f.importTrade();
  const before = success(await f.controller.dispatch({ type: 'recovery.export', tradeId: f.document.termsHash })).recoveryJson;
  const backup = success(await f.controller.dispatch({ type: 'backup.export' })).backupBytes;
  success(await f.controller.dispatch({ type: 'profile.lock' }));
  const restored = success(await f.controller.dispatch({ type: 'backup.restore', bytes: backup, sourcePassphrase: PASS,
    destinationPassphrase: 'ordinary fresh public-export profile passphrase' }));
  assert.notEqual(restored.snapshot.profileId, f.id); assert.equal(restored.snapshot.trades[0].restored, true);
  const after = success(await f.controller.dispatch({ type: 'recovery.export', tradeId: f.document.termsHash })).recoveryJson;
  assert.equal(after, before); assert.deepEqual(JSON.parse(after), f.document);
  assert.equal(after.includes(f.id), false); assert.equal(after.includes(restored.snapshot.profileId), false);
  assert.equal(f.env.walletFake.calls.connect, 0); assert.equal(f.env.walletFake.calls.sign.length, 0); assert.equal(f.env.cluster.sent.length, 0);
});
test('the exported public document imports into a separate fresh profile with new private provenance', async t => {
  const f = await composed(t); await f.importTrade();
  const exported = success(await f.controller.dispatch({ type: 'recovery.export', tradeId: f.document.termsHash })).recoveryJson;
  success(await f.controller.dispatch({ type: 'profile.lock' }));
  const passphrase = 'ordinary independent public recovery import passphrase';
  const fresh = success(await f.controller.dispatch({ type: 'profile.create', passphrase })).snapshot.profileId;
  assert.notEqual(fresh, f.id);
  const imported = success(await f.controller.dispatch({ type: 'recovery.import', text: exported, role: 'seller' }));
  assert.equal(imported.snapshot.trades[0].id, f.document.termsHash);
  assert.equal(imported.snapshot.trades[0].restored, false);
  const records = await f.read(fresh, passphrase);
  assert.deepEqual(records.documents, [{ document: f.document, role: 'seller', originProfileId: fresh }]);
  assert.deepEqual(records.intents, []);
  assert.equal(f.env.walletFake.calls.connect, 0); assert.equal(f.env.walletFake.calls.sign.length, 0); assert.equal(f.env.cluster.sent.length, 0);
});
test('manual receipt, exact review, cancellation and IndexedDB-compatible encrypted CAS precede signing and sending', async t => {
  const f = await composed(t); await f.importTrade(); await f.connect();
  assert.equal((await f.controller.dispatch({ type: 'review.prepare', tradeId: f.document.termsHash, action: 'release' })).code, 'FIAT_RECEIPT_REQUIRED');
  const first = await f.prepare(), message = first.snapshot.review.fields.find(field => field.label === 'Message (base64)').value;
  assert.equal((await f.read()).intents.at(-1).message, message); assert.equal(f.env.walletFake.calls.sign.length, 0);
  success(await f.controller.dispatch({ type: 'review.cancel' })); assert.equal((await f.read()).intents[0].state, 'cancelled');
  assert.equal((await f.controller.dispatch({ type: 'review.confirm', reviewId: first.snapshot.review.id })).code, 'REVIEW_EXPIRED');
  const second = await f.prepare(); let proved = 0;
  f.env.cluster.handle = async input => {
    if (input.method === 'sendTransaction') {
      const records = await f.read(); assertSolanaSendMarked(records.intents, input.params[0], f.id, {
        genesisHash: f.document.network.genesisHash, programId: f.document.network.programId, programDataSha256: f.document.network.programDataSha256,
      }, new Set()); proved++;
    }
  };
  success(await f.controller.dispatch({ type: 'review.confirm', reviewId: second.snapshot.review.id }));
  assert.equal(proved, 1); assert.equal(f.env.walletFake.calls.sign.length, 1); assert.equal(f.env.cluster.sent.length, 1);
});
test('wallet scope revocation while the physical signer is pending cannot send or restore review authority', async t => {
  const f = await composed(t); await f.importTrade(); await f.connect();
  const entered = deferred(), release = deferred(), feature = f.env.walletFake.wallet.features['solana:signTransaction'], original = feature.signTransaction;
  feature.signTransaction = async (...args) => { entered.resolve(); await release.promise; return original(...args); };
  const prepared = await f.prepare(), confirmation = f.controller.dispatch({ type: 'review.confirm', reviewId: prepared.snapshot.review.id });
  await entered.promise; f.controller.walletChanged(); assert.equal(f.controller.snapshot().review, null); assert.equal(f.controller.snapshot().wallet, null);
  release.resolve(); assert.equal((await confirmation).ok, false); assert.equal(f.env.cluster.sent.length, 0);
  assert.equal((await f.read()).intents.every(record => record.sendMarkedAt === null), true);
});
test('fresh-key restore preserves uncertain provenance and requires a definitive drop plus explicit rebuild', async t => {
  const f = await composed(t); await f.importTrade(); await f.connect();
  f.env.cluster.sendBehavior = () => { throw Error('test transport uncertain'); };
  const prepared = await f.prepare(); success(await f.controller.dispatch({ type: 'review.confirm', reviewId: prepared.snapshot.review.id }));
  const old = (await f.read()).intents[0]; assert.equal(old.state, 'unknown'); assert.notEqual(old.sendMarkedAt, null);
  const backup = success(await f.controller.dispatch({ type: 'backup.export' })).backupBytes;
  success(await f.controller.dispatch({ type: 'profile.lock' })); const NEW_PASS = 'fresh synthetic recovery profile key';
  const restored = success(await f.controller.dispatch({ type: 'backup.restore', bytes: backup, sourcePassphrase: PASS, destinationPassphrase: NEW_PASS }));
  const fresh = restored.snapshot.profileId; assert.notEqual(fresh, f.id); assert.equal(restored.snapshot.trades[0].restored, true);
  assert.deepEqual((await f.read(fresh, NEW_PASS)).intents[0], old); assert.equal(f.env.cluster.sent.length, 1);
  await f.connect(); assert.equal(f.controller.snapshot().trades[0].canRelease, false);
  f.env.cluster.advance(200); success(await f.controller.dispatch({ type: 'refresh' }));
  const dropped = (await f.read(fresh, NEW_PASS)).intents[0]; assert.equal(dropped.state, 'dropped'); assert.equal(dropped.originProfileId, f.id);
  const rebuilt = await f.prepare({ rebuildOf: old.intentId });
  const current = (await f.read(fresh, NEW_PASS)).intents.find(r => r.state === 'prepared');
  assert.equal(current.replacementOf, old.intentId); assert.equal(current.originProfileId, fresh); assert.notEqual(current.message, old.message);
  assert.equal(f.env.cluster.sent.length, 1); success(await f.controller.dispatch({ type: 'review.cancel' }));
  assert.equal(rebuilt.snapshot.review.action, 'release');
});
test('a persistent CAS conflict locks the profile before any wallet signature or send', async t => {
  const f = await composed(t); await f.importTrade(); await f.connect(); f.data.conflict = true;
  const result = await f.controller.dispatch({ type: 'review.prepare', tradeId: f.document.termsHash, action: 'release', fiatReceiptConfirmed: true });
  assert.equal(result.ok, false); assert.equal(result.snapshot.profileId, null);
  assert.equal(f.env.walletFake.calls.sign.length, 0); assert.equal(f.env.cluster.sent.length, 0);
});

test('known rent shortfall keeps bounded payout review reachable with fresh wallet and no pending intent', async t => {
  for (const role of ['seller', 'buyer']) {
    let now = Date.now();
    const f = await composed(t, { role, controller: { now: () => now } });
    f.env.cluster.setEscrow({ state: 1 }, Number(f.env.terms.amountBaseUnits) + RENT_MIN - 1000);
    await f.importTrade();
    assert.equal(f.controller.snapshot().trades[0].canPayout, false, 'a connected trade wallet is required');
    await f.connect();
    assert.deepEqual(f.controller.snapshot().trades[0].payoutBlockedBy, ['rent-shortfall']);
    assert.equal(f.controller.snapshot().trades[0].rentTopUpLamports, '1000');
    assert.equal(f.controller.snapshot().trades[0].canPayout, true, 'the bounded top-up may be reviewed');
    now += 60000;
    assert.equal(f.controller.snapshot().trades[0].canPayout, false, 'a stale read cannot grant review eligibility');
    success(await f.controller.dispatch({ type: 'refresh' }));
    assert.equal(f.controller.snapshot().trades[0].canPayout, true);
    const command = { type: 'review.prepare', tradeId: f.document.termsHash, action: 'payout' };
    for (const options of [{}, { maxRentTopUpLamports: '999' }]) {
      const refused = await f.controller.dispatch({ ...command, ...options });
      assert.equal(refused.code, 'LIMIT_EXCEEDED');
      assert.equal(refused.snapshot.review, null);
    }
    assert.deepEqual((await f.read()).intents, []);
    const prepared = success(await f.controller.dispatch({ ...command, maxRentTopUpLamports: '1000' }));
    assert.equal(prepared.snapshot.review.fields.find(field => field.label === 'Rent top-up (lamports)').value, '1000');
    assert.equal(f.env.walletFake.calls.sign.length, 0); assert.equal(f.env.cluster.sent.length, 0);
    success(await f.controller.dispatch({ type: 'refresh' }));
    assert.equal(f.controller.snapshot().trades[0].canPayout, false, 'a pending prepared intent blocks another review');
    success(await f.controller.dispatch({ type: 'review.confirm', reviewId: prepared.snapshot.review.id }));
    assert.equal(f.env.walletFake.calls.sign.length, 1); assert.equal(f.env.cluster.sent.length, 1);
    assert.equal(f.controller.snapshot().trades[0].canPayout, false, 'a sent intent still needs reconciliation');
    f.controller.walletChanged();
    assert.equal(f.controller.snapshot().trades[0].canPayout, false);
  }
});

test('unknown rent is refused by payout review even with a connected wallet and the largest UI caller cap', async t => {
  const f = await composed(t);
  f.env.cluster.setEscrow({ state: 2 });
  f.env.cluster.world.accounts.set(RENT, account(rentBytes(6960, '000000000000f83f'), SYSVAR));
  await f.importTrade(); await f.connect();
  const trade = f.controller.snapshot().trades[0];
  assert.deepEqual(trade.payoutBlockedBy, ['rent-unknown']);
  assert.equal(trade.rentTopUpLamports, null); assert.equal(trade.canPayout, false);
  const refused = await f.controller.dispatch({ type: 'review.prepare', tradeId: f.document.termsHash,
    action: 'payout', maxRentTopUpLamports: '9999999999999999' });
  assert.equal(refused.code, 'CONFLICT'); assert.equal(refused.snapshot.review, null);
  assert.deepEqual((await f.read()).intents, []);
  assert.equal(f.env.walletFake.calls.sign.length, 0); assert.equal(f.env.cluster.sent.length, 0);
});
test('exitReasons name why each exit is closed or open, and never change what the can* flags allow', async t => {
  const f = await composed(t), margin = Number(f.config.margins.releaseMarginSeconds);
  const view = () => f.controller.snapshot().trades[0], deadline = Number(f.document.terms.escrowExpirySeconds);
  const refresh = async () => success(await f.controller.dispatch({ type: 'refresh' }));
  const reasons = () => ({ ...view().exitReasons });
  await f.importTrade();
  assert.equal(view().releaseMarginSeconds, String(margin));
  assert.deepEqual(reasons(), { release: 'open', refund: 'before-deadline', payout: 'not-terminal' });
  assert.equal(view().canRelease, false, 'no wallet yet: the reason says open, the flag still says no');
  await f.connect();
  assert.equal(view().canRelease, true); assert.equal(view().canRefund, false);
  // The gap window: release has closed, refund has not opened. Neither exit is open.
  f.env.cluster.advance(1, deadline - margin - f.env.cluster.time + 1); await refresh();
  assert.deepEqual(reasons(), { release: 'deadline-margin', refund: 'before-deadline', payout: 'not-terminal' });
  assert.deepEqual([view().canRelease, view().canRefund, view().canPayout], [false, false, false]);
  f.env.cluster.advance(1, deadline - f.env.cluster.time); await refresh();
  assert.deepEqual(reasons(), { release: 'deadline-margin', refund: 'open', payout: 'not-terminal' });
  assert.equal(view().canRefund, true);
});
test('exitReasons cover terminal escrow, paid-out, rent shortfall, a buyer wallet and a stale read', async t => {
  const settled = await composed(t);
  settled.env.cluster.setEscrow({ state: 1 }); await settled.importTrade();
  assert.deepEqual({ ...settled.controller.snapshot().trades[0].exitReasons }, { release: 'not-funded', refund: 'not-funded', payout: 'open' });
  settled.env.cluster.setEscrow({ state: 1, paid: 1 });
  success(await settled.controller.dispatch({ type: 'refresh' }));
  assert.equal(settled.controller.snapshot().trades[0].exitReasons.payout, 'paid-out');
  const short = await composed(t);
  short.env.cluster.setEscrow({ state: 1 }, Number(short.env.terms.amountBaseUnits) + RENT_MIN - 1000); await short.importTrade();
  assert.equal(short.controller.snapshot().trades[0].exitReasons.payout, 'rent-shortfall');
  const unknown = await composed(t);
  unknown.env.cluster.setEscrow({ state: 2 });
  unknown.env.cluster.world.accounts.set(RENT, account(rentBytes(6960, '000000000000f83f'), SYSVAR));
  await unknown.importTrade();
  assert.equal(unknown.controller.snapshot().trades[0].exitReasons.payout, 'rent-unknown');
  const buyer = await composed(t, { role: 'buyer' }); await buyer.importTrade();
  assert.deepEqual({ ...buyer.controller.snapshot().trades[0].exitReasons }, { release: 'seller-only', refund: 'seller-only', payout: 'not-terminal' });
  // A read older than a minute states nothing: every exit is unverified until the next finalized read.
  let now = Date.now();
  const aged = await composed(t, { controller: { now: () => now } }); await aged.importTrade();
  assert.equal(aged.controller.snapshot().trades[0].exitReasons.release, 'open');
  now += 60000;
  assert.deepEqual({ ...aged.controller.snapshot().trades[0].exitReasons }, { release: 'unverified', refund: 'unverified', payout: 'unverified' });
});
test('settlement and payout reviews name the cluster, wallet chain, signer and unknown costs before any wallet prompt', async t => {
  const f = await composed(t); await f.importTrade();
  const before = success(await f.controller.dispatch({ type: 'status' })).snapshot.trades[0];
  assert.equal(before.networkId, f.document.network.networkId, 'the trade names its cluster before the connect prompt');
  assert.equal(before.genesisHash, f.document.network.genesisHash);
  assert.equal(before.walletChain, 'solana:localnet');
  await f.connect();
  const review = (await f.prepare()).snapshot.review, fields = Object.fromEntries(review.fields.map(field => [field.label, field.value]));
  assert.equal(review.fields.length, Object.keys(fields).length, 'labels stay unique');
  assert.equal(fields.Network, f.document.network.networkId);
  assert.equal(fields.Deployment, f.document.network.deploymentId);
  assert.equal(fields['Network genesis'], f.document.network.genesisHash);
  assert.equal(fields['Wallet chain'], review.walletRequest.chain);
  assert.equal(fields['Signing wallet'], review.walletRequest.account);
  for (const label of ['Network fee (lamports)', 'Total debit (lamports)']) assert.equal(fields[label], 'Unknown');
  const labels = review.fields.map(field => field.label);
  assert.ok(labels.indexOf('Network') < labels.indexOf('Message (base64)'), 'the cluster precedes the opaque message');
  assert.equal(f.env.walletFake.calls.sign.length, 0); assert.equal(f.env.cluster.sent.length, 0);
});
