import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_BACKUP_BYTES, parseBackupVerificationReceipt } from '../../../packages/schemas/index.ts';
import { acknowledgeAndConnect } from '../../../scripts/lib/solana-localnet-manual-risk.mjs';
import { createSolanaRecoveryClient } from '../src/solana-localnet/client.ts';
import { parseSolanaCommand } from '../src/solana-localnet/validation.ts';
import { fixture, success, PASS, DEST, deferred } from './solana-funding-flow-support.mjs';

const verify = (profileId, bytes, passphrase = PASS) => ({ type: 'backup.verify', profileId, bytes, passphrase });
const backup = async f => success(await f.controller.dispatch({ type: 'backup.export' })).backupBytes;
const activity = f => [f.data.writes, f.data.rows.size, f.env.cluster.calls.length, f.env.cluster.sendCalls.length,
  f.env.walletFake.calls.connect, f.env.walletFake.calls.sign.length];
const refused = (result, code) => {
  assert.equal(result.ok, false); assert.equal(result.code, code);
  assert.equal('backupVerification' in result, false);
};
const wiped = bytes => assert.equal(bytes.every(v => v === 0), true);

test('backup verification accepts only bounded file bytes, profile ID and a dedicated passphrase', async t => {
  const f = await fixture(t), original = await backup(f), command = verify(f.id, original);
  const copy = parseSolanaCommand(command);
  assert.deepEqual(copy, command); assert.notEqual(copy.bytes, original);
  let reads = 0;
  for (const invalid of [{ profileId: 'wrong' }, { bytes: new Uint8Array() }, { bytes: [] },
    { bytes: new Uint8Array(MAX_BACKUP_BYTES + 1) }, { bytes: new Uint8Array(new SharedArrayBuffer(16)) }, { passphrase: 'short' }, { passphrase: '€'.repeat(400) },
    { passphrase: PASS + '\ud800' }, { backupVerification: {} }, { wallet: true }]) {
    assert.throws(() => parseSolanaCommand({ ...command, ...invalid }));
  }
  assert.throws(() => parseSolanaCommand({ ...command, get passphrase() { reads++; return PASS; } }));
  assert.equal(reads, 0);
  for (const invalid of [{ extra: true }, { passphrase: '' }]) {
    const bytes = original.slice();
    refused(await f.controller.dispatch({ ...command, bytes, ...invalid }), 'INVALID_INPUT'); wiped(bytes);
  }
});

test('only an exact live complete-profile file verifies, with no writes, wallet, RPC, restore or retained flag', async t => {
  const f = await fixture(t), send = input => f.controller.dispatch(input);
  const previous = await backup(f); success(await f.save(f.proposal()));
  const current = await backup(f), row = structuredClone(f.data.rows.get(f.id)), before = activity(f);
  for (const [input, code] of [[verify(f.id, previous), 'BACKUP_MISMATCH'],
    [verify('a'.repeat(32), current.slice()), 'UNAUTHORIZED'],
    [verify(f.id, current.slice(), DEST), 'AUTHENTICATION_FAILED'],
    [verify(f.id, new Uint8Array([1, 2, 3])), 'INVALID_INPUT']]) {
    refused(await send(input), code); wiped(input.bytes);
    assert.equal(f.controller.snapshot().profileId, f.id);
    assert.equal(f.controller.snapshot().error, null);
  }
  const request = verify(f.id, current.slice());
  const pending = send(request); wiped(request.bytes);
  request.profileId = 'b'.repeat(32); request.passphrase = DEST;
  const result = success(await pending), receipt = parseBackupVerificationReceipt(result.backupVerification);
  assert.deepEqual(Object.keys(result).sort(), ['backupVerification', 'ok', 'snapshot']);
  assert.equal(receipt.profileId, f.id); assert.equal(receipt.revision, row.revision);
  assert.equal(receipt.scope, 'complete-profile-v1'); assert.equal(receipt.revision, 1);
  assert.equal('backupVerification' in result.snapshot, false);
  assert.equal(JSON.stringify(success(await send({ type: 'status' }))).includes(receipt.backupSha256), false);
  assert.deepEqual(f.data.rows.get(f.id), row); assert.deepEqual(activity(f), before);
  success(await send({ type: 'profile.lock' }));
  refused(await send(verify(f.id, current)), 'LOCKED'); wiped(current);
});

test('a wallet review or journal migration stays intact while verification is refused', async t => {
  const f = await fixture(t), send = input => f.controller.dispatch(input);
  const [{ id: proposalId, binding }] = success(await f.save({ ...f.proposal(), terms: f.env.terms })).snapshot.proposals;
  success(await acknowledgeAndConnect(f.controller, { proposalId }));
  const review = success(await send({ type: 'funding.prepare', proposalId })).snapshot.review;
  const bytes = await backup(f), before = activity(f);
  refused(await send(verify(f.id, bytes)), 'REVIEW_PENDING'); wiped(bytes);
  assert.equal(f.controller.snapshot().review.id, review.id); assert.deepEqual(activity(f), before);
  success(await send({ type: 'review.cancel' }));
  const migration = success(await send({ type: 'journal.migration.prepare', tradeId: binding.tradeId })).snapshot.migrationReview;
  const encrypted = await backup(f), prior = activity(f);
  refused(await send(verify(f.id, encrypted)), 'REVIEW_PENDING'); wiped(encrypted);
  assert.equal(f.controller.snapshot().migrationReview.id, migration.id); assert.deepEqual(activity(f), prior);
});

test('a stale backing row remains a real conflict and locks the session', async t => {
  const f = await fixture(t), send = input => f.controller.dispatch(input);
  const older = await backup(f); success(await f.save(f.proposal()));
  const before = activity(f), read = f.data.get; let reads = 0;
  f.data.get = async id => {
    if (++reads === 2) f.data.rows.get(id).revision++;
    return read(id);
  };
  refused(await send(verify(f.id, older)), 'CONFLICT'); wiped(older);
  assert.equal(f.controller.snapshot().error, 'CONFLICT');
  assert.equal(f.controller.snapshot().profileId, null); assert.deepEqual(activity(f), before);
});

test('lock retires a pending verification and busy verification retains no bytes', async t => {
  const f = await fixture(t), send = input => f.controller.dispatch(input);
  const bytes = await backup(f), duplicate = bytes.slice(), before = activity(f);
  const read = f.data.get, entered = deferred(), release = deferred(); let reads = 0;
  f.data.get = async id => {
    if (++reads === 2) { entered.resolve(); await release.promise; }
    return read(id);
  };
  const pending = send(verify(f.id, bytes));
  await entered.promise;
  refused(await send(verify(f.id, duplicate)), 'BUSY'); wiped(duplicate);
  success(await send({ type: 'profile.lock' })); release.resolve();
  const result = await pending;
  assert.equal(result.ok, false); assert.equal(result.backupVerification, undefined); wiped(bytes);
  assert.equal(result.snapshot.profileId, null); assert.deepEqual(activity(f), before);
});

test('document consumes the submitted file, rejects cross-profile receipts and drops late replies after lock', async t => {
  const f = await fixture(t), bytes = await backup(f);
  const original = success(await f.controller.dispatch(verify(f.id, bytes.slice())));
  const posted = [], worker = new EventTarget();
  const globals = new Map(['Worker', 'addEventListener', 'removeEventListener'].map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  class TestWorker {
    constructor() {
      return Object.assign(worker, { postMessage(value) { posted.push(structuredClone(value)); }, terminate() {} });
    }
  }
  Object.assign(globalThis, { Worker: TestWorker, addEventListener() {}, removeEventListener() {} });
  t.after(() => { client.dispose(); for (const [key, descriptor] of globals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
  } });
  const client = createSolanaRecoveryClient(f.config, { accounts: [], features: {
    'standard:events': { version: '1.0.0', on() { return () => {}; } },
  } });
  const reply = (result, id = posted.at(-1).id) =>
    worker.dispatchEvent(new MessageEvent('message', { data: { kind: 'result', id, result } }));
  const locked = bytes.slice();
  refused(await client.request(verify(f.id, locked)), 'LOCKED'); wiped(locked);
  const open = client.request({ type: 'profile.unlock', profileId: f.id, passphrase: PASS });
  reply({ ok: true, snapshot: original.snapshot }); success(await open);
  const different = bytes.slice();
  refused(await client.request(verify('b'.repeat(32), different)), 'UNAUTHORIZED'); wiped(different);
  assert.equal(posted.length, 1);
  const selected = bytes.slice(), checking = client.request(verify(f.id, selected));
  wiped(selected); assert.deepEqual(posted.at(-1).command.bytes, bytes);
  refused(await client.request({ type: 'refresh' }), 'BUSY');
  reply(original);
  assert.deepEqual(success(await checking).backupVerification, original.backupVerification);
  assert.equal('backupVerification' in client.snapshot(), false);
  const mismatched = client.request(verify(f.id, bytes.slice()));
  reply({ ...original, backupVerification: { ...original.backupVerification, profileId: 'b'.repeat(32) } });
  refused(await mismatched, 'LOCKED');
  const stale = client.request(verify(f.id, bytes.slice())), retired = posted.at(-1).id;
  const lock = client.request({ type: 'profile.lock' });
  reply(original, retired); reply(success(await f.controller.dispatch({ type: 'profile.lock' })));
  refused(await stale, 'CANCELLED');
  assert.equal(success(await lock).snapshot.profileId, null);
  assert.equal(client.snapshot().profileId, null); assert.equal(posted.length, 5);
});
