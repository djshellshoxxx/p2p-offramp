import { acknowledgeAndConnect } from '../../../scripts/lib/solana-localnet-manual-risk.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeBase64url, MAX_PAYLOAD_BYTES } from '../../../packages/schemas/index.ts';
import { fixture, success, PASS, DEST, deferred } from './solana-funding-flow-support.mjs';
import { parseSolanaCommand, parseMigrationReview } from '../src/solana-localnet/validation.ts';
import { readSolanaBrowserVaultRecords } from '../../../scripts/lib/solana-localnet-send-evidence.mjs';

const command = (f, type, fields = {}) => f.controller.dispatch({ type, ...fields });
const prepare = f => command(f, 'journal.migration.prepare', { tradeId: f.recovery.termsHash });
const confirm = (f, review) => command(f, 'journal.migration.confirm', { reviewId: review.id });
const cancel = (f, review) => command(f, 'journal.migration.cancel', { reviewId: review.id });
const activity = f => [f.env.cluster.calls.length, f.env.cluster.sendCalls.length,
  f.env.walletFake.calls.connect, f.env.walletFake.calls.sign.length];
const journal = data => data.records.find(r => r.kind === 'journal');
const contents = record => JSON.parse(new TextDecoder().decode(decodeBase64url(record.payload, 1, MAX_PAYLOAD_BYTES)));

async function ready(t, action = 'fund') {
  const f = await fixture(t), tradeId = f.recovery.termsHash;
  if (action === 'fund') {
    const [{ id: proposalId }] = success(await f.save({ ...f.proposal(), terms: f.env.terms })).snapshot.proposals;
    f.connect = () => acknowledgeAndConnect(f.controller, { proposalId });
    f.transaction = fields => command(f, 'funding.prepare', { proposalId, ...fields });
    f.view = snapshot => snapshot.proposals[0];
  } else {
    f.env.cluster.setEscrow();
    success(await f.importRecovery());
    f.connect = () => acknowledgeAndConnect(f.controller, { tradeId });
    f.transaction = fields => command(f, 'review.prepare', { action, tradeId, fiatReceiptConfirmed: true, ...fields });
    f.view = snapshot => snapshot.trades[0];
  }
  return f;
}

test('migration commands and review are bounded data, never wallet or transaction grants', () => {
  const tradeId = 'a'.repeat(64), reviewId = 'b'.repeat(32);
  const binding = { chain: 'solana', networkId: 'test-local', deploymentId: 'original', tradeId };
  const review = { binding, revision: 34, recordCount: 32, fromVersion: 1, toVersion: 2, requiresUpgradedReader: true,
    id: reviewId, expiresAtMs: Date.now() + 30000 };
  assert.deepEqual(parseMigrationReview(review), review);
  for (const bad of [{ binding: { ...binding, chain: 'evm' } }, { binding: { ...binding, networkId: 'a:b' } },
    { revision: -1 }, { revision: Number.MAX_SAFE_INTEGER }, { recordCount: 33 }, { recordCount: -1 },
    { fromVersion: 2 }, { toVersion: 1 }, { requiresUpgradedReader: false }, { id: tradeId },
    { walletRequest: {} }, { expiresAtMs: NaN }, { prepared: {} }]) {
    assert.throws(() => parseMigrationReview({ ...review, ...bad }));
  }
  for (const request of [{ type: 'journal.migration.prepare', tradeId },
    { type: 'journal.migration.confirm', reviewId }, { type: 'journal.migration.cancel', reviewId }]) {
    assert.deepEqual(parseSolanaCommand(request), request);
    for (const key of ['walletRequest', 'message', 'transaction', 'binding', 'action', 'signature', 'prepared'])
      assert.throws(() => parseSolanaCommand({ ...request, [key]: 'untrusted' }));
  }
  const identity = { binding, generation: 8, originProfileId: 'd'.repeat(32), intentId: 'A'.repeat(43) };
  const command = { type: 'review.prepare', action: 'release', tradeId, rebuildOf: identity };
  const copied = parseSolanaCommand(command);
  identity.generation++; binding.deploymentId = 'changed';
  assert.equal(copied.rebuildOf.generation, 8); assert.equal(copied.rebuildOf.binding.deploymentId, 'original');
  for (const bad of [{ binding: { ...binding, tradeId: 'c'.repeat(64) } }, { generation: 0 },
    { generation: Number.MAX_SAFE_INTEGER + 1 }, { originProfileId: 'x' }, { extra: true }])
    assert.throws(() => parseSolanaCommand({ ...command, rebuildOf: { ...identity, ...bad } }));
});

for (const action of ['fund', 'release']) test('explicit local upgrade preserves dropped ' + action +
  ' and requires the exact restored identity to rebuild it', async t => {
  const f = await ready(t, action);
  success(await f.connect());
  f.env.cluster.sendBehavior = () => { throw Error('controlled uncertain transport'); };
  const review = success(await f.transaction()).snapshot.review;
  assert.equal((await prepare(f)).code, 'REVIEW_ACTIVE');
  assert.equal(f.controller.snapshot().review.id, review.id);
  success(await command(f, 'review.confirm', { reviewId: review.id }));
  f.env.cluster.advance(200); f.advanceNow(500);
  const old = f.view(success(await command(f, 'refresh')).snapshot);
  assert.equal(old.journalVersion, 1); assert.equal(old.intents[0].state, 'dropped');
  const before = journal(await f.read()), writes = f.data.writes, external = activity(f);
  const cancelled = success(await prepare(f)).snapshot.migrationReview;
  assert.equal(cancelled.recordCount, 1); assert.equal(cancelled.binding.tradeId, f.recovery.termsHash);
  assert.equal((await f.transaction({ rebuildOf: old.intents[0].id })).code, 'REVIEW_ACTIVE');
  assert.equal(success(await cancel(f, cancelled)).snapshot.migrationReview, null);
  assert.equal((await confirm(f, cancelled)).code, 'REVIEW_EXPIRED');
  const current = success(await prepare(f)).snapshot.migrationReview;
  assert.equal((await cancel(f, cancelled)).snapshot.migrationReview.id, current.id);
  assert.equal(success(await command(f, 'backup.export')).snapshot.migrationReview.id, current.id);
  assert.equal(f.data.writes, writes); assert.deepEqual(journal(await f.read()), before);
  const migrated = success(await confirm(f, current)).snapshot;
  assert.equal(migrated.migrationReview, null); assert.equal(migrated.review, null);
  assert.equal(f.view(migrated).journalVersion, 2);
  assert.equal((await confirm(f, current)).code, 'REVIEW_EXPIRED');
  assert.equal((await prepare(f)).code, 'ALREADY_UPGRADED');
  assert.equal(f.controller.snapshot().profileId, f.id);
  assert.deepEqual(activity(f), external); assert.equal(f.data.writes, writes + 1);
  const updated = await f.read(), after = journal(updated);
  assert.equal(after.id, before.id); assert.equal(after.schemaVersion, 2);
  assert.deepEqual(contents(after).entries.map(e => e.intent), contents(before).records);
  assert.deepEqual((await readSolanaBrowserVaultRecords(updated)).intents, contents(before).records);
  const backup = success(await command(f, 'backup.export')).backupBytes;
  const restored = success(await command(f, 'backup.restore',
    { bytes: backup, sourcePassphrase: PASS, destinationPassphrase: DEST })).snapshot;
  assert.notEqual(restored.profileId, f.id); assert.deepEqual(journal(await f.read(restored.profileId, DEST)), after);
  const restoredView = f.view(restored), identity = restoredView.intents[0].identity;
  assert.equal(restoredView.journalVersion, 2); assert.equal(identity.originProfileId, f.id);
  assert.equal(identity.generation, contents(after).entries[0].generation);
  assert.deepEqual(identity, f.view(migrated).intents[0].identity);
  success(await f.connect());
  const beforeWrong = activity(f);
  for (const rebuildOf of [identity.intentId, { ...identity, generation: identity.generation + 1 },
    { ...identity, originProfileId: restored.profileId }, { ...identity, binding: { ...identity.binding, deploymentId: 'other' } }]) {
    const denied = await f.transaction({ rebuildOf });
    assert.equal(denied.code, 'REPLACEMENT_REQUIRED'); assert.equal(denied.snapshot.profileId, restored.profileId);
  }
  assert.deepEqual(activity(f), beforeWrong);
  assert.equal(success(await f.transaction({ rebuildOf: identity })).snapshot.review.action, action);
  const replacement = contents(journal(await f.read(restored.profileId, DEST))).entries.find(e => e.replaces);
  assert.equal(replacement.replaces.generation, identity.generation);
  assert.equal(replacement.replaces.originProfileId, f.id); assert.equal(replacement.intent.originProfileId, restored.profileId);
  assert.equal(f.env.cluster.sendCalls.length, 1); assert.equal(f.env.walletFake.calls.sign.length, 1);
});

test('wallet changes, monotonic or wall expiry, profile replacement, lock and dispose retire local reviews', async t => {
  const f = await ready(t); let mono = 0; f.setMonotonic(() => mono);
  const activityBefore = activity(f), writes = f.data.writes;
  for (const event of ['wallet', 'monotonic', 'wall', 'replacement', 'lock', 'dispose']) {
    const review = success(await prepare(f)).snapshot.migrationReview;
    if (event === 'wallet') f.controller.walletChanged();
    if (event === 'monotonic') mono += 30000;
    if (event === 'wall') f.advanceNow(30000);
    if (event === 'replacement') success(await command(f, 'profile.create', { passphrase: DEST }));
    if (event === 'lock') success(await command(f, 'profile.lock'));
    if (event === 'dispose') f.controller.dispose();
    assert.equal(f.controller.snapshot().migrationReview, null, event);
    assert.equal((await confirm(f, review)).ok, false, event);
    if (event === 'replacement' || event === 'lock') success(await f.reopen());
  }
  assert.deepEqual(activity(f), activityBefore); assert.equal(f.data.writes, writes);
});

test('a lock during migration CAS retires authority with no partial upgrade or retry', async t => {
  const f = await ready(t), entered = deferred(), resume = deferred();
  const review = success(await prepare(f)).snapshot.migrationReview, writes = f.data.writes;
  f.data.before = async () => { entered.resolve(); await resume.promise; };
  const held = confirm(f, review); await entered.promise;
  assert.equal((await confirm(f, review)).ok, false);
  success(await command(f, 'profile.lock')); resume.resolve(); assert.equal((await held).ok, false);
  assert.equal((await f.reopen()).snapshot.migrationReview, null);
  assert.equal((await confirm(f, review)).ok, false); assert.equal(f.data.writes, writes);
  assert.equal(journal(await f.read()), undefined); assert.deepEqual(activity(f), [0, 0, 0, 0]);
});

test('a conflicting migration CAS locks the stale profile without refreshing or retrying', async t => {
  const f = await ready(t), writes = f.data.writes;
  const review = success(await prepare(f)).snapshot.migrationReview; f.data.conflict = true;
  const failure = await confirm(f, review);
  assert.equal(failure.ok, false); assert.equal(failure.snapshot.profileId, null);
  assert.equal(failure.snapshot.migrationReview, null); assert.equal(f.data.writes, writes);
  assert.deepEqual(activity(f), [0, 0, 0, 0]);
});
