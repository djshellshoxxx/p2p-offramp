import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { MAX_BACKUP_BYTES } from '../../../packages/schemas/index.ts';
import { createLocalnetClient } from '../src/localnet/client.ts';
import { parseLocalnetCommand } from '../src/localnet/validation.ts';
import { runLocalnetUiCommand } from '../src/localnet/ui-command.ts';
import { world, negotiate, PASS, RESTORED_PASS } from './support/localnet-resumption-fixture.mjs';

const verify = (profileId, bytes) => ({ type: 'backup.verify', profileId, bytes, passphrase: PASS });
const exported = async owner => (await owner.command({ type: 'backup.export' })).backupBytes;

test('backup verification accepts only a bounded owned file, profile ID and valid passphrase', () => {
  const command = verify('ab'.repeat(16), Uint8Array.of(5));
  const copy = parseLocalnetCommand(command);
  command.bytes.fill(0); assert.deepEqual(copy.bytes, Uint8Array.of(5));
  for (const malformed of [{ profileId: 'xyz' }, { passphrase: 'short' }, { passphrase: 'é'.repeat(513) },
    { bytes: [] }, { bytes: new Uint8Array() }, { bytes: new Uint8Array(MAX_BACKUP_BYTES + 1) }, { revision: 1 }, { verified: true }]) {
    assert.throws(() => parseLocalnetCommand({ ...command, ...malformed }), { code: 'INVALID_INPUT' });
  }
  let accessed = false;
  assert.throws(() => parseLocalnetCommand({ ...command, get bytes() { accessed = true; return command.bytes; } }));
  assert.equal(accessed, false);
});

test('verification consumes only locally owned bytes, including malformed requests', async t => {
  const { seller } = await world(t), profile = seller.snapshot.profileId;
  const shared = new Uint8Array(new SharedArrayBuffer(1)).fill(1);
  assert.equal((await seller.controller.dispatch(verify(profile, shared))).code, 'INVALID_INPUT');
  assert.equal(shared[0], 1);
  const rejected = Uint8Array.of(7);
  assert.equal((await seller.controller.dispatch({ ...verify(profile, rejected), extra: true })).code, 'INVALID_INPUT');
  assert.equal(rejected[0], 0);
  const owned = await exported(seller);
  assert.equal((await seller.controller.dispatch(verify(profile, owned))).ok, true);
  assert.ok(owned.every(byte => byte === 0));
});

test('exact open-profile verification is read-only and yields one file-specific receipt only on the command', async t => {
  const { seller, buyer, hub } = await world(t);
  const profileId = seller.snapshot.profileId, bytes = await exported(seller), other = await exported(buyer);
  const rows = structuredClone(seller.store.rows), calls = seller.external.calls.length, messages = hub.events.length;
  let writes = 0;
  seller.store.add = seller.store.compareAndSwap = async () => { writes++; throw Error('Unexpected write'); };
  const command = verify(profileId, bytes), current = await seller.command(command);
  assert.deepEqual(current.backupVerification, {
    profileId, revision: rows.get(profileId).revision, scope: 'complete-profile-v1',
    envelopeSha256: JSON.parse(new TextDecoder().decode(bytes)).checksum,
    backupSha256: createHash('sha256').update(bytes).digest('hex'),
  });
  assert.equal(current.backupBytes, undefined); assert.equal(current.restoredProfileId, undefined);
  assert.equal(current.snapshot.backupVerification, undefined);
  assert.equal(JSON.stringify(current).includes(PASS), false);
  for (const [patch, code] of [
    [{ profileId: buyer.snapshot.profileId }, 'UNAUTHORIZED'], [{ passphrase: RESTORED_PASS }, 'AUTHENTICATION_FAILED'],
    [{ bytes: other }, 'BACKUP_MISMATCH'], [{ bytes: bytes.slice(1) }, 'INVALID_INPUT'],
  ]) {
    const refusal = await seller.command({ ...command, ...patch }, false);
    assert.equal(refusal.code, code); assert.equal(refusal.backupVerification, undefined);
    assert.equal(refusal.snapshot.error, null);
    assert.equal(refusal.snapshot.profileId, profileId); assert.equal(refusal.snapshot.backupVerification, undefined);
  }
  const status = await seller.command({ type: 'status' });
  assert.equal(status.backupVerification, undefined); assert.equal(status.snapshot.backupVerification, undefined);
  assert.equal(seller.external.calls.length, calls); assert.equal(hub.events.length, messages);
  assert.equal(writes, 0); assert.deepEqual(seller.store.rows, rows);
  await seller.command({ type: 'profile.lock' });
  assert.equal((await seller.command(command, false)).code, 'LOCKED');
});

test('a prior revision is a file mismatch and verification cannot supersede a pending wallet review', async t => {
  const w = await world(t), { seller, buyer } = w, old = await exported(seller);
  await negotiate(w, { complete: false });
  assert.equal((await seller.command(verify(seller.snapshot.profileId, old), false)).code, 'BACKUP_MISMATCH');
  const command = verify(buyer.snapshot.profileId, await exported(buyer));
  await buyer.command({ type: 'review.prepare', action: 'accept', sessionId: buyer.snapshot.trades[0].sessionId });
  const review = buyer.snapshot.review, calls = buyer.external.calls.length;
  const result = await buyer.command(command, false);
  assert.equal(result.code, 'REVIEW_PENDING'); assert.equal(result.backupVerification, undefined);
  assert.equal(buyer.snapshot.review.id, review.id); assert.equal(buyer.external.calls.length, calls);
});

test('the wrong file cannot mask a stale vault and a concurrent row change invalidates even an authentic file', async t => {
  const { seller, buyer } = await world(t);
  const original = await exported(seller);
  for (const [owner, bytes, failRead] of [[seller, original, 3], [buyer, original, 2]]) {
    const get = owner.store.get.bind(owner.store); let reads = 0;
    owner.store.get = async id => ++reads === failRead ? undefined : get(id);
    const result = await owner.command(verify(owner.snapshot.profileId, bytes), false);
    assert.equal(result.code, 'CONFLICT'); assert.equal(result.backupVerification, undefined);
    assert.equal(result.snapshot.phase, 'locked'); assert.equal(result.snapshot.profileId, null);
    assert.equal(reads, failRead);
  }
});

test('locking during verification rejects the result and concurrent requests cannot enter the verifier', async t => {
  const { seller } = await world(t), command = verify(seller.snapshot.profileId, await exported(seller));
  const hold = Promise.withResolvers(), started = Promise.withResolvers(), get = seller.store.get.bind(seller.store);
  seller.store.get = async id => { started.resolve(); await hold.promise; return get(id); };
  const pending = seller.controller.dispatch(command);
  try {
    await started.promise;
    assert.equal((await seller.controller.dispatch(command)).code, 'BUSY');
    await seller.controller.dispatch({ type: 'profile.lock' });
  } finally { hold.resolve(); }
  const result = await pending;
  assert.equal(result.ok, false); assert.equal(result.backupVerification, undefined); assert.equal(result.snapshot.profileId, null);
});

test('verification clears UI file buffers after cancellation, failure and success', async () => {
  for (const mode of ['cancelled', 'stale file read', 'refused', 'success', 'throw']) {
    const command = verify('ab'.repeat(16), Uint8Array.of(1, 2, 3));
    let active = mode !== 'cancelled', calls = 0;
    const input = mode === 'stale file read' ? async () => { active = false; return command; } : command;
    const pending = runLocalnetUiCommand(input, () => active, async () => {
      calls++;
      if (mode === 'throw') throw Error('unavailable');
      return { ok: mode === 'success' };
    });
    if (mode === 'throw') await assert.rejects(pending); else await pending;
    assert.equal(calls, active ? 1 : 0); assert.deepEqual(command.bytes, new Uint8Array(3));
  }
});

test('a late verification response cannot outlive a document lock or change the selected profile', async () => {
  const listeners = new Map(), posted = [];
  const worker = { addEventListener: (name, fn) => listeners.set(name, fn), removeEventListener: name => listeners.delete(name),
    postMessage: value => posted.push(structuredClone(value)), terminate() {} };
  const client = createLocalnetClient({ ReleaseEnabled: 0, network: { chainIdentity: '31337' } },
    { request() { assert.fail('Unexpected provider request'); }, on() {}, removeListener() {} }, { createWorker: () => worker, lifecycle: false });
  const profileId = 'ab'.repeat(16), snapshot = { phase: 'ready', profileId, profileIds: [profileId], trades: [], review: null };
  const finish = (id, result) => listeners.get('message')({ data: { kind: 'result', id, result } });
  try {
    const opening = client.request({ type: 'profile.unlock', profileId, passphrase: PASS });
    finish(posted.at(-1).id, { ok: true, snapshot }); await opening;
    const bytes = Uint8Array.of(1), receipt = { profileId, revision: 1, scope: 'complete-profile-v1',
      envelopeSha256: 'cd'.repeat(32), backupSha256: 'ef'.repeat(32) };
    const uncloneable = Uint8Array.of(1);
    assert.equal((await client.request({ ...verify(profileId, uncloneable), extra: () => {} })).code, 'INVALID_INPUT');
    assert.equal(uncloneable[0], 0);
    const current = client.request(verify(profileId, bytes));
    assert.equal(bytes[0], 0); assert.equal(posted.at(-1).command.bytes[0], 1);
    finish(posted.at(-1).id, { ok: true, snapshot, backupVerification: receipt });
    assert.deepEqual((await current).backupVerification, receipt);
    const wrong = client.request(verify(profileId, Uint8Array.of(1)));
    finish(posted.at(-1).id, { ok: true, snapshot, backupVerification: { profileId: 'cd'.repeat(16) } });
    assert.equal((await wrong).ok, false); assert.equal((await wrong).backupVerification, undefined);
    const checking = client.request(verify(profileId, Uint8Array.of(1))), checkId = posted.at(-1).id;
    const locking = client.request({ type: 'profile.lock' });
    finish(checkId, { ok: true, snapshot, backupVerification: { profileId } });
    finish(posted.at(-1).id, { ok: true, snapshot: client.snapshot() }); await locking;
    assert.equal((await checking).code, 'LOCKED'); assert.equal((await checking).backupVerification, undefined);
    assert.equal(client.snapshot().profileId, null);
    const blocked = Uint8Array.of(1);
    assert.equal((await client.request(verify(profileId, blocked))).code, 'LOCKED'); assert.equal(blocked[0], 0);
  } finally { client.dispose(); }
});
