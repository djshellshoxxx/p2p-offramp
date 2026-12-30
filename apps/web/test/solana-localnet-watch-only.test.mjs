import { acknowledgeAndConnect } from '../../../scripts/lib/solana-localnet-manual-risk.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { createSolanaRecoveryClient } from '../src/solana-localnet/client.ts';
import { SolanaRecoveryController } from '../src/solana-localnet/controller.ts';
import { WATCH_ONLY_COMMANDS } from '../src/solana-localnet/protocol.ts';
import { solanaLocalnetConfigDocument } from '../src/solana-localnet/config.ts';
import { readSolanaBrowserVaultRecords } from '../../../scripts/lib/solana-localnet-send-evidence.mjs';
import { fixture, success, deferred, PASS, DEST } from './solana-funding-flow-support.mjs';
import { mounted, nodes, words, proposalView, PROFILE, TRADE } from './solana-funding-flow-ui-support.mjs';
import { SELLER, BUYER } from '../../../packages/chain-solana/test/lifecycle-support.mjs';
import { VaultStorageError } from '../../../packages/storage/src/idb-vault-store.ts';
import { configOption } from './solana-localnet-support.mjs';

const REVIEW = 'e'.repeat(32), WATCH = 'watch-only destination passphrase';
const RISK = { termsHash: TRADE, role: 'seller', disclosureVersion: 'manual-v1', sellerWithholdingAcknowledged: true,
  railReversibilityAcknowledged: true, deadlineRiskAcknowledged: true };
/** Every command that connects, funds, reviews, signs, sends, cancels or migrates, in its valid shape. */
const refusedCommands = (tradeId = TRADE, proposalId = proposalView.id) => [
  { type: 'wallet.connect', tradeId }, { type: 'funding.wallet.connect', proposalId },
  { type: 'funding.proposal.import', text: '{}' },
  { type: 'funding.proposal.compose', seller: SELLER.address, buyer: BUYER.address, amountBaseUnits: '1500000000', acceptWindowSeconds: '3600',
    escrowWindowSeconds: '86400', fiatCurrency: 'USD', fiatMinorUnits: '12500', fiatScale: 2, paymentInstructions: 'Synthetic bank' },
  { type: 'funding.prepare', proposalId },
  { type: 'funding.prepare', proposalId, rebuildOf: 'A'.repeat(43) }, { type: 'funding.review.expire', reviewId: REVIEW },
  { type: 'review.prepare', tradeId, action: 'release', fiatReceiptConfirmed: true },
  { type: 'review.prepare', tradeId, action: 'refund' }, { type: 'review.prepare', tradeId, action: 'payout', maxRentTopUpLamports: '0' },
  { type: 'review.confirm', reviewId: REVIEW }, { type: 'review.cancel' },
  { type: 'journal.migration.prepare', tradeId }, { type: 'journal.migration.confirm', reviewId: REVIEW },
  { type: 'journal.migration.cancel', reviewId: REVIEW },
  { type: 'manualRisk.acknowledge', acknowledgement: { ...RISK, termsHash: tradeId } },
  { type: 'funding.proposal.archive', proposalId, confirmed: true },
  { type: 'recovery.archive', tradeId, confirmed: true },
];
const external = f => [f.env.walletFake.calls.connect, f.env.walletFake.calls.sign.length, f.env.cluster.sendCalls.length];
const rows = f => structuredClone([...f.data.rows]);
const intents = async (f, id, pass) => (await readSolanaBrowserVaultRecords(await f.read(id, pass))).intents;
const states = list => list.map(r => `${r.action}:${r.state}`).sort();
function watch(t, f, options = {}) {
  const controller = new SolanaRecoveryController(f.config, null, f.env.cluster.rpc, null,
    { store: f.data, watchOnly: true, now: () => Date.now(), ...options });
  t.after(() => controller.dispose());
  return { controller, send: command => controller.dispatch(command) };
}
/** A real finalized release followed by one payout left in the requested state by the wallet-connected path. */
async function history(t, state) {
  const f = await fixture(t), tradeId = f.recovery.termsHash, send = command => f.controller.dispatch(command);
  f.env.cluster.setEscrow(); success(await f.importRecovery());
  success(await acknowledgeAndConnect(f.controller, { tradeId }));
  const release = success(await send({ type: 'review.prepare', tradeId, action: 'release', fiatReceiptConfirmed: true }));
  success(await send({ type: 'review.confirm', reviewId: release.snapshot.review.id }));
  f.env.cluster.advance(2); f.env.cluster.land(f.env.cluster.lastSentSignature()); f.env.cluster.setEscrow({ state: 1 });
  f.env.cluster.advance(1); success(await send({ type: 'refresh' }));
  if (state !== 'finalized') {
    const payout = success(await send({ type: 'review.prepare', tradeId, action: 'payout', maxRentTopUpLamports: '0' }));
    if (state === 'signed') f.env.cluster.handle = () => { if (f.env.walletFake.calls.sign.length > 1) throw Error('offline after signing'); };
    if (state === 'unknown') f.env.cluster.sendBehavior = () => { throw Error('controlled uncertain transport'); };
    if (state !== 'prepared') await send({ type: 'review.confirm', reviewId: payout.snapshot.review.id });
    f.env.cluster.handle = undefined;
  }
  const expected = state === 'finalized' ? ['release:finalized'] : [`payout:${state}`, 'release:finalized'];
  assert.deepEqual(states(await intents(f)), expected, 'the wallet-connected path left the intended history');
  return { ...f, tradeId, expected };
}

test('watch-only controllers accept no wallet port and no send port', async t => {
  const f = await fixture(t), { rpc, sendRpc } = f.env.cluster, wallet = f.env.walletFake.wallet;
  for (const [port, sender, options] of [[wallet, null, {}], [null, sendRpc, {}], [wallet, sendRpc, {}], [null, null, { exportOnly: true }]])
    assert.throws(() => new SolanaRecoveryController(f.config, port, rpc, sender, { store: f.data, watchOnly: true, ...options }), { code: 'INVALID_INPUT' });
  for (const [port, sender] of [[null, sendRpc], [wallet, null]])
    assert.throws(() => new SolanaRecoveryController(f.config, port, rpc, sender, { store: f.data }), { code: 'INVALID_INPUT' });
});

for (const state of ['prepared', 'signed', 'unknown', 'finalized'])
  test(`watch-only restores a backup holding a ${state} record and reports finalized escrow state and exits`, async t => {
    const f = await history(t, state), bytes = success(await f.controller.dispatch({ type: 'backup.export' })).backupBytes;
    f.controller.dispose();
    const before = external(f), original = structuredClone(f.data.rows.get(f.id)), w = watch(t, f);
    const restored = success(await w.send({ type: 'backup.restore', bytes, sourcePassphrase: PASS, destinationPassphrase: WATCH }));
    const id = restored.snapshot.profileId, [trade] = restored.snapshot.trades;
    assert.notEqual(id, f.id); assert.equal(restored.snapshot.error, null);
    assert.equal(trade.state, 'released'); assert.equal(trade.restored, true); assert.equal(trade.paidOut, false);
    assert.deepEqual(states(trade.intents), f.expected);
    assert.deepEqual(trade.exits.map(e => [e.exit, e.open, e.reason]),
      [['release', false, 'not-funded'], ['refund', false, 'not-funded'], ['payout', true, 'open']]);
    assert.equal(trade.canRelease || trade.canRefund || trade.canPayout || trade.intents.some(i => i.canRebuild), false);
    assert.equal(restored.snapshot.wallet, null); assert.equal(restored.snapshot.review, null);
    const row = structuredClone(f.data.rows.get(id));
    success(await w.send({ type: 'refresh' })); success(await w.send({ type: 'backup.export' }));
    assert.deepEqual(f.data.rows.get(id), row, 'an unchanged chain observation rewrites nothing');
    assert.deepEqual(f.data.rows.get(f.id), original, 'the source profile is untouched');
    assert.deepEqual(external(f), before);
    if (state !== 'signed' && state !== 'unknown') return;
    const { signature } = trade.intents.find(i => i.action === 'payout');
    f.env.cluster.advance(2); f.env.cluster.land(signature); f.env.cluster.setEscrow({ state: 1, paid: 1 }); f.env.cluster.advance(1);
    const settled = success(await w.send({ type: 'refresh' })).snapshot.trades[0];
    assert.deepEqual(states(settled.intents), ['payout:finalized', 'release:finalized']); assert.equal(settled.paidOut, true);
    assert.equal(settled.exits.find(e => e.exit === 'payout').reason, 'paid-out');
    assert.equal(settled.journalVersion, 1, 'recording finalized evidence never migrates the journal');
    assert.deepEqual(external(f), before);
  });

test('watch-only never cancels the profile\'s own unsigned intent; only the wallet mode does', async t => {
  const f = await history(t, 'prepared'); f.controller.dispose();
  const row = rows(f), before = external(f), w = watch(t, f);
  const opened = success(await w.send({ type: 'profile.unlock', profileId: f.id, passphrase: PASS }));
  assert.equal(opened.snapshot.error, null); assert.deepEqual(states(opened.snapshot.trades[0].intents), f.expected);
  success(await w.send({ type: 'refresh' })); success(await w.send({ type: 'recovery.export', tradeId: f.tradeId }));
  success(await w.send({ type: 'profile.lock' }));
  assert.deepEqual(rows(f), row, 'opening and refreshing write nothing');
  assert.deepEqual(external(f), before);
  const wallet = new SolanaRecoveryController(f.config, f.env.walletFake.wallet, f.env.cluster.rpc, f.env.cluster.sendRpc, { store: f.data });
  t.after(() => wallet.dispose());
  const reopened = success(await wallet.dispatch({ type: 'profile.unlock', profileId: f.id, passphrase: PASS }));
  assert.deepEqual(states(reopened.snapshot.trades[0].intents), ['payout:cancelled', 'release:finalized']);
});

test('watch-only never offers or performs an archive, and only it lists the open exits', async t => {
  const f = await fixture(t); f.env.cluster.setEscrow({ state: 1, paid: 1 });
  const command = { type: 'recovery.archive', tradeId: f.recovery.termsHash, confirmed: true };
  const [wallet] = success(await f.importRecovery()).snapshot.trades;
  assert.equal(wallet.canArchive, true); assert.equal(wallet.exits, undefined);
  f.controller.dispose(); const row = rows(f), w = watch(t, f);
  const [seen] = success(await w.send({ type: 'profile.unlock', profileId: f.id, passphrase: PASS })).snapshot.trades;
  assert.equal(seen.paidOut, true); assert.equal(seen.canArchive, false); assert.equal(seen.exits.length, 3);
  assert.equal((await w.send(command)).code, 'WALLET_REQUIRED'); assert.deepEqual(rows(f), row);
});

test('after expiry a restored unsigned intent is recorded as dropped while this profile\'s own stays prepared', async t => {
  const f = await history(t, 'prepared'), bytes = success(await f.controller.dispatch({ type: 'backup.export' })).backupBytes;
  f.controller.dispose(); const before = external(f), w = watch(t, f);
  success(await w.send({ type: 'backup.restore', bytes, sourcePassphrase: PASS, destinationPassphrase: WATCH }));
  f.env.cluster.advance(400);
  assert.deepEqual(states(success(await w.send({ type: 'refresh' })).snapshot.trades[0].intents), ['payout:dropped', 'release:finalized']);
  const own = success(await w.send({ type: 'profile.unlock', profileId: f.id, passphrase: PASS }));
  assert.deepEqual(states(own.snapshot.trades[0].intents), f.expected);
  assert.deepEqual(external(f), before);
});

test('a new watch-only profile imports a document for either role and follows its exits', async t => {
  for (const role of ['seller', 'buyer']) {
    const f = await fixture(t), w = watch(t, f), tradeId = f.recovery.termsHash; f.env.cluster.setEscrow();
    const before = external(f), created = success(await w.send({ type: 'profile.create', passphrase: WATCH })), id = created.snapshot.profileId;
    const writes = f.data.writes, command = { type: 'recovery.import', text: JSON.stringify(f.recovery), role };
    const [trade] = success(await w.send(command)).snapshot.trades;
    assert.equal(f.data.writes, writes + 1, 'import performs only the single existing encrypted commit');
    assert.equal(trade.role, role); assert.equal(trade.state, 'funded'); assert.equal(trade.manualRiskAcknowledged, false);
    assert.deepEqual(trade.exits.map(e => e.open), [true, false, false]);
    f.env.cluster.advance(1, Number(f.env.terms.escrowExpirySeconds) - f.env.cluster.time + 10);
    const expired = success(await w.send({ type: 'refresh' })).snapshot.trades[0];
    assert.deepEqual(expired.exits.map(e => [e.open, e.reason]), [[false, 'deadline-margin'], [true, 'open'], [false, 'not-terminal']]);
    assert.equal(expired.canRefund, false);
    assert.equal((await w.send({ ...command, text: '{' })).ok, false);
    f.env.cluster.handle = () => { throw Error('offline'); };
    const offline = await w.send({ type: 'refresh' });
    assert.equal(offline.snapshot.trades[0].state, 'unverified'); assert.deepEqual(offline.snapshot.trades[0].exits, []);
    assert.ok(offline.snapshot.error);
    assert.equal(f.data.writes, writes + 1); assert.equal(offline.snapshot.profileId, id);
    assert.equal(success(await w.send({ type: 'recovery.export', tradeId })).recoveryJson, JSON.stringify(f.recovery, null, 2) + '\n');
    assert.deepEqual(external(f), before);
  }
});

test('watch-only refresh shows a funded seller proposal through the existing recovery record rule', async t => {
  const f = await fixture(t), [{ id: proposalId }] = success(await f.save({ ...f.proposal(), terms: f.env.terms })).snapshot.proposals;
  success(await acknowledgeAndConnect(f.controller, { proposalId }));
  success(await f.controller.dispatch({ type: 'funding.prepare', proposalId })); f.controller.dispose();
  const before = external(f), w = watch(t, f);
  const opened = success(await w.send({ type: 'profile.unlock', profileId: f.id, passphrase: PASS })), row = rows(f);
  assert.equal(opened.snapshot.proposals.length, 1);
  success(await w.send({ type: 'refresh' })); assert.deepEqual(rows(f), row, 'an absent escrow records nothing');
  assert.deepEqual(states(await intents(f)), ['fund:prepared'], 'the unsigned funding intent is not cancelled');
  f.env.cluster.setEscrow(); f.env.cluster.advance(1);
  const [trade] = success(await w.send({ type: 'refresh' })).snapshot.trades;
  assert.equal(trade.state, 'funded'); assert.equal(trade.exits[0].open, true);
  assert.deepEqual(states(await intents(f)), ['fund:prepared']);
  assert.deepEqual(external(f), before);
});

test('every signing, funding, cancel and migration command is refused before any read, write or wallet call', async t => {
  const f = await history(t, 'unknown'); f.controller.dispose();
  const w = watch(t, f), activity = () => [rows(f), f.env.cluster.calls.length, external(f)];
  const locked = activity();
  for (const command of refusedCommands(f.tradeId)) assert.equal((await w.send(command)).code, 'WALLET_REQUIRED', command.type);
  assert.deepEqual(activity(), locked);
  success(await w.send({ type: 'profile.unlock', profileId: f.id, passphrase: PASS }));
  const before = activity(), snapshot = w.controller.snapshot();
  for (const command of refusedCommands(f.tradeId)) assert.equal((await w.send(command)).code, 'WALLET_REQUIRED', command.type);
  const bytes = Uint8Array.of(1, 2, 3);
  assert.equal((await w.send({ type: 'backup.verify', profileId: f.id, bytes, passphrase: PASS })).code, 'WALLET_REQUIRED');
  assert.deepEqual([...bytes], [0, 0, 0]);
  for (const bad of [{ type: 'refresh', wallet: {} }, { type: 'wallet.sign' }, null, { get type() { return 'refresh'; } }])
    assert.equal((await w.send(bad)).ok, false);
  assert.deepEqual(activity(), before); assert.deepEqual(w.controller.snapshot(), snapshot);
});

test('a refusal while a refresh is running cannot interrupt it', async t => {
  const f = await history(t, 'finalized'); f.controller.dispose(); const w = watch(t, f);
  success(await w.send({ type: 'profile.unlock', profileId: f.id, passphrase: PASS }));
  const entered = deferred(), resume = deferred();
  f.env.cluster.handle = async () => { entered.resolve(); await resume.promise; };
  const refreshing = w.send({ type: 'refresh' }); await entered.promise;
  assert.equal((await w.send({ type: 'review.cancel' })).code, 'WALLET_REQUIRED');
  assert.equal((await w.send({ type: 'recovery.import', text: '{}', role: 'seller' })).code, 'BUSY');
  resume.resolve(); assert.equal(success(await refreshing).snapshot.trades[0].state, 'released');
});

test('locked export stays available in watch-only mode only while the profile is locked', async t => {
  const f = await history(t, 'finalized'), expected = success(await f.controller.dispatch({ type: 'backup.export' })).backupBytes;
  f.controller.dispose(); const w = watch(t, f), command = { type: 'backup.exportLocked', profileId: f.id, uncheckedAcknowledged: true };
  success(await w.send({ type: 'status' }));
  const result = success(await w.send(command));
  assert.deepEqual(result.backupBytes, expected); assert.equal(result.backupAuthentication, 'not-checked');
  success(await w.send({ type: 'profile.unlock', profileId: f.id, passphrase: PASS }));
  assert.equal((await w.send(command)).code, 'UNAUTHORIZED');
});

test('a wrong passphrase or damaged backup leaves the watch-only view locked and adds no profile', async t => {
  const f = await fixture(t), bytes = success(await f.controller.dispatch({ type: 'backup.export' })).backupBytes, row = rows(f), w = watch(t, f);
  assert.equal((await w.send({ type: 'profile.unlock', profileId: f.id, passphrase: DEST })).ok, false);
  for (const [input, source] of [[Uint8Array.from(bytes), DEST], [bytes.slice(0, 40), PASS]]) {
    const refused = await w.send({ type: 'backup.restore', bytes: input, sourcePassphrase: source, destinationPassphrase: WATCH });
    assert.equal(refused.ok, false); assert.equal(refused.snapshot.phase, 'locked'); assert.equal(refused.snapshot.profileId, null);
  }
  assert.deepEqual(rows(f), row);
});

function documentFixture(t, wallet, ...mode) {
  let worker;
  class Worker {
    callbacks = new Map(); posted = [];
    constructor(_url, options) { this.name = options.name; worker = this; }
    addEventListener(type, fn) { this.callbacks.set(type, fn); } removeEventListener(type) { this.callbacks.delete(type); }
    postMessage(message) { this.posted.push(structuredClone(message)); } terminate() { this.terminated = true; }
    emit(message) { this.callbacks.get('message')?.({ data: structuredClone(message) }); }
  }
  const globals = new Map(['Worker', 'addEventListener', 'removeEventListener'].map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  Object.assign(globalThis, { Worker, addEventListener() {}, removeEventListener() {} });
  let client;
  t.after(() => { client?.dispose(); for (const [k, d] of globals) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; } });
  client = createSolanaRecoveryClient({ ReleaseEnabled: 0 }, wallet, ...mode);
  return { client, worker };
}
test('the watch-only document posts only allowed commands and redacts authority claimed by its Worker', async t => {
  const { client, worker } = documentFixture(t, null, 'watch-only'), hostile = { address: 'claimed-wallet', tradeId: TRADE };
  assert.equal(client.watchOnly, true); assert.equal(client.exportOnly, false); assert.equal(worker.name, 'solana-watch-only');
  assert.equal((await client.request({ type: 'refresh' })).code, 'LOCKED');
  const opening = client.request({ type: 'profile.unlock', profileId: PROFILE, passphrase: 'controlled' });
  const exits = [{ exit: 'release', roles: ['seller'], open: true, reason: 'open' }];
  const snapshot = { version: 1, phase: 'ready', profileIds: [PROFILE], profileId: PROFILE, wallet: hostile, review: { id: REVIEW },
    migrationReview: { id: REVIEW }, proposals: [{ ...proposalView, walletConnected: true, canArchive: true }], tradeCapacity: { used: 1, limit: 8 }, error: null,
    trades: [{ id: TRADE, manualRiskAcknowledged: true, exits, canRelease: true, canRefund: true, canPayout: true, canArchive: true, intents: [{ id: 'x', canRebuild: true }] }] };
  worker.emit({ kind: 'result', id: worker.posted.at(-1).id, result: { ok: true, snapshot } });
  const view = success(await opening).snapshot;
  assert.equal(view.wallet, null); assert.equal(view.review, null); assert.equal(view.migrationReview, null);
  assert.equal(view.proposals[0].walletConnected, false); assert.deepEqual(view.trades[0].exits, exits);
  assert.equal(view.proposals[0].canArchive || view.trades[0].canArchive, false);
  assert.equal(view.trades[0].canRelease || view.trades[0].canRefund || view.trades[0].canPayout || view.trades[0].intents[0].canRebuild, false);
  const posted = worker.posted.length;
  for (const command of refusedCommands()) assert.equal((await client.request(command)).code, 'WALLET_REQUIRED', command.type);
  assert.equal((await client.request({ type: 'backup.verify', profileId: PROFILE, bytes: Uint8Array.of(1), passphrase: PASS })).code, 'WALLET_REQUIRED');
  assert.equal(worker.posted.length, posted);
  for (const request of [{ method: 'connect' }, { method: 'signTransaction', account: 'claimed-wallet', chain: 'solana:localnet', transaction: 'AA==' }]) {
    worker.emit({ kind: 'wallet.request', id: 101, request });
    assert.deepEqual(worker.posted.at(-1), { kind: 'wallet.result', id: 101, ok: false });
  }
  const refreshing = client.request({ type: 'refresh' }); assert.deepEqual(worker.posted.at(-1).command, { type: 'refresh' });
  worker.emit({ kind: 'result', id: worker.posted.at(-1).id, result: { ok: true, snapshot } });
  assert.equal(success(await refreshing).snapshot.wallet, null);
});
test('watch-only is explicit: a missing wallet alone stays export-only and a selected wallet cannot enter it', t => {
  const { client, worker } = documentFixture(t, null);
  assert.equal(client.watchOnly, false); assert.equal(client.exportOnly, true); assert.equal(worker.name, 'solana-locked-export');
  assert.throws(() => documentFixture(t, { accounts: [], features: {} }, 'watch-only'), /INVALID_INPUT/);
});

test('the watch-only Worker starts without ports and answers signing commands with a typed refusal', async t => {
  const names = ['name', 'postMessage', 'addEventListener', 'close', 'fetch', '__P2P_SOLANA_LOCALNET_CONFIG__'];
  const globals = new Map(names.map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  t.after(() => { for (const [k, d] of globals) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; } });
  const run = async (name, commands) => {
    const output = [], waiting = new Map(); let receive, closed = 0, fetches = 0;
    const set = (key, value) => Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    set('name', name); set('fetch', async () => { fetches++; throw Error('Unexpected network'); }); set('close', () => { closed++; });
    set('postMessage', message => { output.push(message); waiting.get(message.id)?.(message.result); });
    set('addEventListener', (type, fn) => { if (type === 'message') receive = fn; });
    set('__P2P_SOLANA_LOCALNET_CONFIG__', solanaLocalnetConfigDocument(configOption()));
    await import(`../src/solana-localnet/solana-localnet.worker.ts?mode=${name}`);
    const codes = [];
    for (const [index, command] of commands.entries()) codes.push((await new Promise(resolve => {
      waiting.set(index + 1, resolve); receive({ data: { kind: 'command', id: index + 1, command } });
    })).code);
    assert.equal(closed, 0); assert.equal(fetches, 0); assert.equal(output.some(m => m.kind === 'wallet.request'), false);
    return codes;
  };
  const create = { type: 'profile.create', passphrase: PASS };
  const codes = await run('solana-watch-only', [create, ...refusedCommands()]);
  // Node has no IndexedDB: the admitted command reaches storage and fails there, never at the wallet gate.
  assert.notEqual(codes[0], 'WALLET_REQUIRED'); assert.notEqual(codes[0], undefined);
  assert.ok(codes.slice(1).every(code => code === 'WALLET_REQUIRED'));
  for (const name of ['solana-locked-export', 'unrecognised-worker-name'])
    assert.deepEqual(await run(name, [create]), ['WALLET_REQUIRED'], 'any other name keeps the narrowest mode');
});

test('watch-only keeps the restore hold: an unacknowledged add blocks another import until a complete recheck', async t => {
  const f = await fixture(t), bytes = success(await f.controller.dispatch({ type: 'backup.export' })).backupBytes;
  f.controller.dispose();
  const before = external(f), add = f.data.add, list = f.data.listProfileIds, w = watch(t, f);
  let adds = 0, truncated = true;
  f.data.add = async function (...args) { adds++; await add.apply(this, args); throw new VaultStorageError('UNAVAILABLE'); };
  f.data.listProfileIds = async function () { return { ...await list.call(this), truncated }; };
  const restore = () => w.send({ type: 'backup.restore', bytes: Uint8Array.from(bytes), sourcePassphrase: PASS, destinationPassphrase: WATCH });
  const uncertain = await restore();
  assert.equal(uncertain.ok, false); assert.equal(uncertain.snapshot.restoreUncertain, true); assert.equal(adds, 1);
  assert.equal((await restore()).code, 'RESTORE_INVENTORY_REQUIRED');
  assert.equal(success(await w.send({ type: 'status' })).snapshot.restoreUncertain, true, 'an incomplete list resolves nothing');
  assert.equal((await restore()).code, 'RESTORE_INVENTORY_REQUIRED'); assert.equal(adds, 1);
  truncated = false; const checked = success(await w.send({ type: 'status' })).snapshot;
  assert.equal(checked.restoreUncertain, undefined); assert.equal(checked.profileIds.length, 2);
  assert.deepEqual(external(f), before);
});

const SIGNING_LABELS = /^(?:Connect|Review|Confirm|Cancel|Acknowledge|Save seller|Back up before|Compose|Download|Verify backup)/;
test('the watch-only view is labelled and offers no signing, funding, consent or migration control', async t => {
  const dropped = { id: 'dropped', action: 'fund', state: 'dropped', signature: 'synthetic', replacementOf: null };
  const ui = await mounted(t, { journalVersion: 1, intents: [dropped], manualRiskAcknowledged: false }, { watchOnly: true, trade: {
    journalVersion: 1, manualRiskAcknowledged: false, canRelease: true, canRefund: true, canPayout: true, rentTopUpLamports: '5',
    intents: [{ ...dropped, action: 'payout', canRebuild: true }],
    exits: [{ exit: 'release', roles: ['seller'], open: true, reason: 'open' }, { exit: 'refund', roles: ['seller'], open: false, reason: 'before-deadline' },
      { exit: 'payout', roles: ['seller', 'buyer'], open: false, reason: 'not-terminal' }],
    exitReasons: reasons('open', 'before-deadline', 'not-terminal') } });
  assert.deepEqual(ui.created.map(args => args.slice(1)), [[null, 'watch-only']]);
  const root = ui.render(), text = words(root);
  assert.equal(root.props['data-watch-only'], 'true');
  assert.match(text, /Watch-only mode/); assert.match(text, /cannot sign, send, cancel or upgrade/);
  assert.match(text, /release \(seller\): open\. Release is open/); assert.match(text, /refund \(seller\): closed\. Refund is closed until the deadline/);
  assert.match(text, /payout \(seller or buyer\): closed\. Separate payout is closed until/);
  assert.equal(text.match(/refund \(seller\)/g).length, 1, 'each exit is listed once');
  assert.doesNotMatch(text, /before-deadline|not-terminal/, 'no raw reason code');
  assert.match(text, /An unsigned transaction created in this profile stays listed as prepared here\. A restored one may be recorded as dropped after it expires\./);
  assert.match(text, /may save finalized, failed or dropped outcomes/);
  assert.match(text, /payout: dropped/); assert.match(text, /buyer sends fiat outside escrow and may lose it/);
  const buttons = nodes(root, n => n.type === 'button');
  assert.deepEqual(buttons.map(words).filter(label => SIGNING_LABELS.test(label)), []);
  assert.equal(nodes(root, n => n.type === 'input' && n.props.type === 'checkbox').length, 0);
  assert.equal(nodes(root, n => n.type === 'verify-backup').length, 0);
  for (const button of buttons) if (!button.props.disabled && words(button) !== 'Lock profile') { button.props.onClick(); await turn(); }
  ui.button('Lock profile').props.onClick(); await turn();
  assert.ok(ui.calls.length >= 5);
  assert.deepEqual(ui.calls.map(c => c.type).filter(type => !WATCH_ONLY_COMMANDS.has(type)), []);
  ui.button('Return to wallet selection').props.onClick(); assert.equal(ui.disposals(), 1);
  assert.ok(ui.button('Open watch-only without a wallet'));
});
test('the wallet-connected view keeps every existing control and no watch-only label', async t => {
  const ui = await mounted(t), text = words(ui.render());
  assert.doesNotMatch(text, /Watch-only mode/); assert.equal(ui.render().props['data-watch-only'], undefined);
  for (const label of ['Connect seller wallet', 'Review funding', 'Review release', 'Save seller funding proposal']) assert.ok(ui.button(label));
});

test('the locked-export panel points to wallet selection for both a wallet and watch-only', async t => {
  const ui = await mounted(t, {}, { exportOnly: true, snapshot: LOCKED }), text = words(ui.render());
  assert.match(text, /Return to wallet selection to open or restore a profile, with a wallet or watch-only\./);
  assert.doesNotMatch(text, /Choose a wallet to open or restore/);
  ui.button('Return to wallet selection').props.onClick(); assert.ok(ui.button('Open watch-only without a wallet'));
});
const byTestId = (ui, id) => nodes(ui.render(), n => n.props['data-testid'] === id);
const reasons = (release, refund, payout) => ({ release, refund, payout });
const FUNDED = { networkId: 'local-solana-fixture', genesisHash: 'fixture-genesis-hash', walletChain: 'solana:localnet', chainTimeSeconds: '1000',
  deadlineSeconds: '9000', releaseMarginSeconds: '300', exitReasons: reasons('open', 'before-deadline', 'not-terminal') };
const LOCKED = { phase: 'locked', profileId: null, trades: [], proposals: [], tradeCapacity: { used: 0, limit: 8 } };
test('watch-only offers no proposal composer and no composed or pasted terms', async t => {
  const ui = await mounted(t, {}, { watchOnly: true }), root = ui.render();
  assert.doesNotMatch(words(root), /Compose a seller funding proposal|Save a seller funding proposal/);
  assert.deepEqual(nodes(root, n => String(n.props.id ?? '').startsWith('solana-compose-') || n.props.id === 'solana-funding-proposal-json'), []);
  assert.ok((await mounted(t)).button('Compose proposal'), 'the wallet view keeps it');
});
test('watch-only keeps the network identity, deadline timing and exit explanations readable without wallet steps', async t => {
  const ui = await mounted(t, {}, { watchOnly: true, trade: FUNDED }), text = words(ui.render());
  for (const shown of [/local-solana-fixture/, /fixture-genesis-hash/, /Wallet chainsolana:localnet/]) assert.match(text, shown);
  assert.match(words(byTestId(ui, 'deadline-notes')), /Refund opens in ~8000 s .*Release stays open for ~7700 s/);
  const notes = words(byTestId(ui, 'exit-notes'));
  assert.match(notes, /Release is open to the seller\. It closes 300 s/); assert.match(notes, /Refund is closed until the deadline/);
  assert.match(notes, /Separate payout is closed until the escrow has been released or refunded/);
  assert.doesNotMatch(notes, /Connect the|Acknowledge the|Tick the box|Use the "Review/);
  ui.changeTrade({ manualRiskAcknowledged: false }); assert.doesNotMatch(words(byTestId(ui, 'exit-notes')), /Acknowledge the/);
  ui.changeTrade({ state: 'released', rentTopUpLamports: '1000', exitReasons: reasons('not-funded', 'not-funded', 'rent-shortfall') });
  assert.match(words(byTestId(ui, 'exit-notes')), /needs a rent top-up of 1000 lamports/);
  assert.doesNotMatch(words(byTestId(ui, 'exit-notes')), /your wallet|Set the maximum/, 'no step this mode cannot take');
  assert.equal(nodes(ui.render(), n => n.type === 'input').length, 0, 'no top-up, receipt or consent input');
});
test('watch-only tells a buyer whether a seller exit is open, and claims no state without a fresh read', async t => {
  const exits = [{ exit: 'release', roles: ['seller'], open: true, reason: 'open' }, { exit: 'refund', roles: ['seller'], open: false, reason: 'before-deadline' },
    { exit: 'payout', roles: ['seller', 'buyer'], open: false, reason: 'not-terminal' }];
  const ui = await mounted(t, {}, { watchOnly: true, trade: { ...FUNDED, role: 'buyer', exits, exitReasons: reasons('seller-only', 'seller-only', 'not-terminal') } });
  assert.match(words(byTestId(ui, 'exit-notes')), /release \(seller\): open\. Release is for the seller wallet only\..*refund \(seller\): closed\. Refund is for the seller wallet only\./);
  ui.changeTrade({ exits: [], exitReasons: reasons('unverified', 'unverified', 'unverified') });
  const stale = words(byTestId(ui, 'exit-notes'));
  assert.match(stale, /Release cannot be explained now: finalized state was not read in the last minute\. Refresh finalized state/);
  assert.doesNotMatch(stale, /\): (?:open|closed)/);
  const wallet = await mounted(t, {}, { trade: { ...FUNDED, exits } });
  assert.doesNotMatch(words(byTestId(wallet, 'exit-notes')), /release \(seller\)/, 'the wallet view is unchanged');
});
test('watch-only ignores a review, balance check or journal upgrade claimed by a snapshot', async t => {
  const ui = await mounted(t, {}, { watchOnly: true, trade: { ...FUNDED, journalVersion: 1 } }), expiresAtMs = Date.now() + 20000;
  ui.emit({ review: { id: REVIEW, action: 'fund', proposalId: proposalView.id, expiresAtMs, monotonicExpiresAtMs: expiresAtMs,
    balanceCheck: { status: 'insufficient', balanceLamports: '1', requiredLamports: '2' }, fields: [{ label: 'Seller balance check', value: 'Warning: claimed' }] },
  migrationReview: { id: REVIEW, expiresAtMs, binding: { ...proposalView.binding }, revision: 1, recordCount: 1, fromVersion: 1, toVersion: 2, requiresUpgradedReader: true } });
  const root = ui.render();
  assert.doesNotMatch(words(root), /Seller balance check|Review this exact transaction|Upgrade this journal|seconds left/);
  assert.deepEqual(nodes(root, n => n.type === 'button').map(words).filter(label => SIGNING_LABELS.test(label)), []);
  assert.equal(ui.button('Refresh finalized state').props.disabled, false, 'a claimed upgrade cannot block reading');
});
test('watch-only shows no archive control even when a snapshot claims one', async t => {
  const claimed = [{ canArchive: true }, { trade: { ...FUNDED, state: 'released', paidOut: true, canArchive: true } }];
  const archives = ui => [...byTestId(ui, 'archive-proposal'), ...byTestId(ui, 'archive-trade')].length;
  assert.equal(archives(await mounted(t, claimed[0], claimed[1])), 2, 'the wallet view has both');
  assert.equal(archives(await mounted(t, claimed[0], { ...claimed[1], watchOnly: true })), 0);
});
test('watch-only session notes describe the lock without telling the person to reconnect a wallet', async t => {
  const ui = await mounted(t, {}, { watchOnly: true });
  const [note] = byTestId(ui, 'session-lock-note'); assert.match(words(note), /tab is hidden and after 5 minutes without a command/);
  assert.doesNotMatch(words(note), /reconnect your wallet|review/i);
  ui.emit(LOCKED); const [notice] = byTestId(ui, 'auto-lock-notice');
  assert.match(words(notice), /^Locked automatically .*unlock the profile and refresh finalized state/);
  assert.doesNotMatch(words(notice), /reconnect your wallet|review/i);
});
test('watch-only create asks for the passphrase twice and the restore hold keeps the binding', async t => {
  const ui = await mounted(t, {}, { watchOnly: true, snapshot: LOCKED });
  const fields = nodes(ui.render(), n => n.type === 'input' && n.props.autoComplete === 'new-password'); assert.equal(fields.length, 2);
  fields[0].props.onChange({ target: { value: WATCH } }); assert.equal(ui.button('Create recovery profile').props.disabled, true);
  nodes(ui.render(), n => n.type === 'input' && n.props.autoComplete === 'new-password')[1].props.onChange({ target: { value: WATCH } });
  ui.button('Create recovery profile').props.onClick(); await turn();
  assert.equal(ui.calls.at(-1).type, 'profile.create'); assert.equal(ui.calls.at(-1).passphrase, WATCH);
  ui.emit({ restoreUncertain: true });
  const back = ui.button('Return to wallet selection'); assert.equal(back.props.disabled, true);
  back.props.onClick(); assert.equal(ui.disposals(), 0, 'leaving would drop the unresolved restore hold');
  ui.button('Recheck stored profiles').props.onClick(); await turn(); assert.equal(ui.calls.at(-1).type, 'status');
});
test('a refusal in watch-only reads as a sentence with its literal code', async t => {
  const ui = await mounted(t, {}, { watchOnly: true }); ui.failNext('RPC_UNAVAILABLE');
  ui.button('Refresh finalized state').props.onClick(); await turn();
  const [alert] = nodes(ui.render(), n => n.props.role === 'alert' && n.props['data-error-code'] === 'RPC_UNAVAILABLE');
  assert.match(words(alert), /The local validator did not answer/);
});
