import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { encodeIntentPayload, decodeIntentPayload, MAX_VAULT_PROFILES } from '../../schemas/index.ts';
import { EncryptedVaultService, VaultStorageError } from '../src/vault-service.ts';
import { EncryptedBackupService } from '../src/backup-service.ts';
import {
  claimRecoverySlot,
  claimRecoverySlotLease,
  currentRecoverySlotEpoch,
  isRecoverySlotHeld,
} from '../src/recovery-slot.ts';
import {
  createJournalCompatMigration,
  createJournalCompatSchema,
  InternalMigrationResealer,
  MigrationRegistry,
  RecordMigrationService,
} from '../src/migration-service.ts';

const clone = v => structuredClone(v);
const pass = 'recovery slot cas passphrase';
const destPass = 'recovery slot reseal passphrase';
const recId = n => n.toString(16).padStart(32, '0');
const intentId = fill => Buffer.alloc(32, fill).toString('base64url');
const b64 = s => Buffer.from(s).toString('base64url');
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const ACCOUNT = `0x${'a1'.repeat(20)}`;
const ESCROW = `0x${'ee'.repeat(20)}`;
const BINDING = { chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-local-v1', tradeId: 'cd'.repeat(32) };

function makeIntent(fill, profileId, overrides = {}) {
  const nonce = String(overrides.nonce ?? fill);
  const { nonce: _ignored, ...rest } = overrides;
  return {
    version: 2,
    intentId: intentId(fill),
    binding: BINDING,
    account: ACCOUNT,
    action: 'fund',
    state: 'broadcast-unknown',
    walletGeneration: 1,
    expectedEscrowState: 'absent',
    preparedRequest: JSON.stringify({
      v: 1,
      chainId: '31337',
      from: ACCOUNT,
      to: ESCROW,
      data: '0xf00d',
      value: '100',
      nonce,
      preparedAtBlock: '3',
    }),
    submission: { chain: 'evm', hash: null, nonce },
    replacementOf: null,
    createdAt: 1000,
    updatedAt: 1200,
    sendMarkedAt: 1200,
    originProfileId: profileId,
    ...rest,
  };
}

class Store {
  rows = new Map();
  listeners = new Set();
  writes = 0;
  beforeAdd = undefined;
  async get(p) { return clone(this.rows.get(p)); }
  #insert(e) {
    if (this.rows.size >= MAX_VAULT_PROFILES) throw new VaultStorageError('LIMIT_EXCEEDED');
    if (this.rows.has(e.profileId)) throw new VaultStorageError('ALREADY_EXISTS');
    this.rows.set(e.profileId, clone(e));
    this.writes++;
  }
  async add(e) { this.#insert(e); }
  async addWithSource(source, next, options) {
    await this.beforeAdd?.();
    options?.assertCurrent?.();
    if (options?.signal?.aborted) throw new VaultStorageError('CANCELLED');
    if (!same(this.rows.get(source.profileId), source)) throw new VaultStorageError('CONFLICT');
    this.#insert(next);
  }
  async compareAndSwap(expected, next, options) {
    options?.assertCurrent?.();
    if (options?.signal?.aborted) throw new VaultStorageError('CANCELLED');
    if (!same(this.rows.get(expected.profileId), expected)) throw new VaultStorageError('CONFLICT');
    this.rows.set(next.profileId, clone(next));
    this.writes++;
  }
  async listProfileIds() { return { profileIds: [...this.rows.keys()], truncated: false }; }
  subscribeInvalidation(l) { this.listeners.add(l); return () => this.listeners.delete(l); }
}

const ok = r => { assert.equal(r.ok, true, JSON.stringify(r)); return r.value; };
const err = (r, expected) => { assert.equal(r.ok, false, JSON.stringify(r)); assert.equal(r.error.code, expected); return r.error; };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

const passThrough = (kind, version) => ({ kind, version, validate: () => true });
const registry = () => new MigrationRegistry(
  { identity: 1, preference: 1, trade: 1, chat: 1, journal: 2 },
  [
    passThrough('identity', 1),
    passThrough('preference', 1),
    passThrough('trade', 1),
    passThrough('chat', 1),
    createJournalCompatSchema(1),
    createJournalCompatSchema(2),
  ],
  [createJournalCompatMigration(1, 2)],
);

test('recovery-slot lease enforces single-flight exclusion, monotonic epoch fencing, and stale-release immunity', () => {
  assert.equal(isRecoverySlotHeld(), false);
  const startEpoch = currentRecoverySlotEpoch();

  const lease1 = claimRecoverySlotLease();
  assert.ok(lease1);
  assert.equal(Object.isFrozen(lease1), true);
  assert.equal(lease1.epoch, startEpoch + 1);
  assert.equal(lease1.isCurrent(), true);
  assert.equal(isRecoverySlotHeld(), true);
  assert.equal(currentRecoverySlotEpoch(), startEpoch + 1);

  // Concurrent claims via both APIs fail while lease1 holds the slot.
  assert.equal(claimRecoverySlotLease(), undefined);
  assert.equal(claimRecoverySlot(), undefined);

  // Releasing lease1 frees the slot and marks lease1 non-current.
  lease1.release();
  assert.equal(lease1.isCurrent(), false);
  assert.equal(isRecoverySlotHeld(), false);

  // Claim lease2 with a strictly higher epoch.
  const lease2 = claimRecoverySlotLease();
  assert.ok(lease2);
  assert.equal(lease2.epoch, startEpoch + 2);
  assert.equal(lease2.isCurrent(), true);

  // Re-invoking stale lease1.release() MUST NOT revoke lease2!
  lease1.release();
  assert.equal(lease2.isCurrent(), true);
  assert.equal(isRecoverySlotHeld(), true);
  assert.equal(claimRecoverySlotLease(), undefined);

  lease2.release();
  assert.equal(lease2.isCurrent(), false);
  assert.equal(isRecoverySlotHeld(), false);
});

test('recovery-slot coordinates across reseal, backup export, verifyBackup, hostile signals, and unexpected throws without leaking slot', async () => {
  const store = new Store();
  const vault = new EncryptedVaultService(store, webcrypto, { lifecycle: false });
  const backup = new EncryptedBackupService(store, webcrypto);
  const session = ok(await vault.create(pass));
  const rev = ok(await vault.commit(session.sessionId, 0, [
    { op: 'put', record: { id: recId(1), kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(makeIntent(1, session.profileId)) } },
  ]));
  const row = store.rows.get(session.profileId);
  const reg = registry();
  const resealer = new InternalMigrationResealer(vault, new Map([['journal-v2', reg]]));
  const req = { sourceSessionId: session.sessionId, expectedKeyId: row.keyId, expectedRevision: rev, migrationId: 'journal-v2' };

  // 1. Hostile proxy signal and already-aborted signal fail BEFORE touching the recovery slot.
  const epochBefore = currentRecoverySlotEpoch();
  let signalGetterCalls = 0;
  const hostileSig = {};
  Object.defineProperty(hostileSig, 'aborted', { get() { signalGetterCalls++; throw new Error('SECRET_SLOT_SIG'); } });
  err(await resealer.migrateAndReseal(req, destPass, hostileSig), 'INVALID_INPUT');
  const abortedController = new AbortController();
  abortedController.abort();
  err(await resealer.migrateAndReseal(req, destPass, abortedController.signal), 'CANCELLED');
  assert.equal(signalGetterCalls, 0);
  assert.equal(currentRecoverySlotEpoch(), epochBefore, 'aborted/invalid signal must not claim slot');
  assert.equal(isRecoverySlotHeld(), false);

  // 2. Hostile request getter does not claim slot or leak diagnostics.
  let reqGetterCalls = 0;
  const hostileReq = {};
  Object.defineProperty(hostileReq, 'migrationId', { get() { reqGetterCalls++; throw new Error('SECRET_REQ'); } });
  const hostileRes = await resealer.migrateAndReseal(hostileReq, destPass);
  assert.equal(hostileRes.ok, false);
  assert.equal(reqGetterCalls, 0);
  assert.equal(currentRecoverySlotEpoch(), epochBefore);

  // 3. Unexpected throw from vault.resealSnapshot returns fixed STORAGE_UNAVAILABLE and releases slot.
  const throwingResealer = new InternalMigrationResealer(
    { resealSnapshot: async () => { throw new Error('SECRET_INTERNAL_CRASH'); } },
    new Map([['journal-v2', reg]]),
  );
  const crashed = await throwingResealer.migrateAndReseal(req, destPass);
  assert.equal(crashed.ok, false);
  assert.equal(crashed.error.code, 'STORAGE_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(crashed), /SECRET_INTERNAL_CRASH/);
  assert.equal(isRecoverySlotHeld(), false);

  // 4. Active reseal holds the slot: backup export, verifyBackup, and direct lease claims all fail BUSY until settled.
  const entered = deferred();
  const gate = deferred();
  store.beforeAdd = async () => { entered.resolve(); await gate.promise; };
  const inFlight = resealer.migrateAndReseal(req, destPass);
  await entered.promise;

  assert.equal(isRecoverySlotHeld(), true);
  assert.equal(claimRecoverySlotLease(), undefined);
  await assert.rejects(backup.export(session.profileId), e => e.code === 'BUSY');
  err(await vault.verifyBackup(session.sessionId, new Uint8Array([1, 2, 3]), pass), 'BUSY');

  gate.resolve();
  const receipt = ok(await inFlight);
  assert.equal(isRecoverySlotHeld(), false);
  assert.notEqual(receipt.newProfileId, session.profileId);

  backup.dispose();
  vault.dispose();
});

test('cross-tab migration CAS race produces exactly one winner and one CONFLICT, preserving all journal records after restart', async () => {
  const store = new Store();
  const vaultA = new EncryptedVaultService(store, webcrypto, { lifecycle: false });
  const sessionA = ok(await vaultA.create(pass));
  const markedIntent = makeIntent(7, sessionA.profileId);
  const payload = encodeIntentPayload(markedIntent);
  const rev1 = ok(await vaultA.commit(sessionA.sessionId, 0, [
    { op: 'put', record: { id: recId(7), kind: 'journal', schemaVersion: 1, payload } },
  ]));
  const liveA = { ...sessionA, revision: rev1 };

  // Tab B opens the same persisted profile at revision 1.
  const vaultB = new EncryptedVaultService(store, webcrypto, { lifecycle: false });
  const liveB = ok(await vaultB.unlock(sessionA.profileId, pass));
  assert.equal(liveB.revision, rev1);

  const reg = registry();
  const svcA = new RecordMigrationService(vaultA, reg);
  const svcB = new RecordMigrationService(vaultB, reg);
  const [planA, planB] = [ok(await svcA.plan(liveA)), ok(await svcB.plan(liveB))];
  assert.equal(planA.changes.length, 1);
  assert.equal(planB.changes.length, 1);

  // Both tabs race apply() against the same revision 1.
  const [resA, resB] = await Promise.all([svcA.apply(liveA, planA), svcB.apply(liveB, planB)]);
  const successes = [resA, resB].filter(r => r.ok);
  const conflicts = [resA, resB].filter(r => !r.ok && r.error.code === 'CONFLICT');
  assert.equal(successes.length, 1, `expected 1 winner: ${JSON.stringify([resA, resB])}`);
  assert.equal(conflicts.length, 1, `expected 1 conflict: ${JSON.stringify([resA, resB])}`);
  assert.equal(successes[0].value.revision, 2);
  assert.equal(successes[0].value.verified, true);

  // Simulate full browser restart after the race: fresh unlock reads the single migrated revision 2 intact.
  vaultA.dispose();
  vaultB.dispose();
  const freshVault = new EncryptedVaultService(store, webcrypto, { lifecycle: false });
  const reopened = ok(await freshVault.unlock(sessionA.profileId, pass));
  assert.equal(reopened.revision, 2);
  const listed = ok(await freshVault.list(reopened.sessionId));
  assert.equal(listed.length, 1);
  assert.equal(listed[0].schemaVersion, 2);
  const decoded = decodeIntentPayload(listed[0].payload);
  assert.equal(decoded.intentId, markedIntent.intentId);
  assert.equal(decoded.sendMarkedAt, 1200);
  freshVault.dispose();
});

test('cross-tab commit of a new send-marked journal intent during reseal aborts reseal with CONFLICT and never drops the send marker', async () => {
  const store = new Store();
  const vaultA = new EncryptedVaultService(store, webcrypto, { lifecycle: false });
  const sessionA = ok(await vaultA.create(pass));
  const intent1 = makeIntent(1, sessionA.profileId);
  const rev1 = ok(await vaultA.commit(sessionA.sessionId, 0, [
    { op: 'put', record: { id: recId(1), kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(intent1) } },
  ]));
  const sourceRow = store.rows.get(sessionA.profileId);

  const vaultB = new EncryptedVaultService(store, webcrypto, { lifecycle: false });
  const sessionB = ok(await vaultB.unlock(sessionA.profileId, pass));
  const intent2 = makeIntent(2, sessionA.profileId, { nonce: '2', sendMarkedAt: 1999, updatedAt: 1999 });

  // Right before reseal adds its destination profile, Tab B durably commits a new marked intent to source!
  store.beforeAdd = async () => {
    store.beforeAdd = undefined;
    ok(await vaultB.commit(sessionB.sessionId, rev1, [
      { op: 'put', record: { id: recId(2), kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(intent2) } },
    ]));
  };

  const resealer = new InternalMigrationResealer(vaultA, new Map([['journal-v2', registry()]]));
  err(await resealer.migrateAndReseal(
    { sourceSessionId: sessionA.sessionId, expectedKeyId: sourceRow.keyId, expectedRevision: rev1, migrationId: 'journal-v2' },
    destPass,
  ), 'CONFLICT');

  assert.equal(store.rows.size, 1, 'no stale resealed profile omitting Tab B send marker');
  assert.equal(isRecoverySlotHeld(), false, 'recovery slot released after CAS conflict');

  // After browser restart, both marked intents exist at revision 2.
  vaultA.dispose();
  vaultB.dispose();
  const restarted = new EncryptedVaultService(store, webcrypto, { lifecycle: false });
  const reopened = ok(await restarted.unlock(sessionA.profileId, pass));
  assert.equal(reopened.revision, 2);
  const records = ok(await restarted.list(reopened.sessionId));
  assert.equal(records.length, 2);
  const decoded2 = decodeIntentPayload(records.find(r => r.id === recId(2)).payload);
  assert.equal(decoded2.sendMarkedAt, 1999);
  restarted.dispose();
});
