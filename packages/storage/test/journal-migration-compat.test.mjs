import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import {
  decodeBase64url,
  decodeIntentPayload,
  encodeIntentPayload,
  MAX_VAULT_PROFILES,
} from '../../schemas/index.ts';
import { EncryptedVaultService, VaultStorageError } from '../src/vault-service.ts';
import {
  createJournalCompatMigration,
  createJournalCompatSchema,
  inspectJournalRecordPayload,
  InternalMigrationResealer,
  MigrationRegistry,
  RecordMigrationService,
} from '../src/migration-service.ts';

const clone = v => structuredClone(v);
const pass = 'journal migration compat passphrase';
const destPass = 'resealed journal destination passphrase';
const recId = n => n.toString(16).padStart(32, '0');
const intentId = fill => Buffer.alloc(32, fill).toString('base64url');
const b64 = text => Buffer.from(text).toString('base64url');
const text = payload => Buffer.from(payload, 'base64url').toString();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const ACCOUNT = `0x${'a1'.repeat(20)}`;
const ESCROW = `0x${'ee'.repeat(20)}`;
const BINDING = { chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-local-v1', tradeId: 'ab'.repeat(32) };

function makePreparedReq(nonce, data = '0xf00d') {
  return JSON.stringify({
    v: 1,
    chainId: '31337',
    from: ACCOUNT,
    to: ESCROW,
    data,
    value: '0',
    nonce: String(nonce),
    preparedAtBlock: '5',
  });
}

function legacyV1Intent(fill, overrides = {}) {
  const nonce = String(overrides.nonce ?? fill);
  const { nonce: _ignored, ...rest } = overrides;
  return {
    version: 1,
    intentId: intentId(fill),
    binding: BINDING,
    account: ACCOUNT,
    action: 'approve',
    state: 'prepared',
    walletGeneration: 0,
    expectedEscrowState: 'absent',
    preparedRequest: makePreparedReq(nonce, '0x00'),
    submission: { chain: 'evm', hash: null, nonce },
    replacementOf: null,
    createdAt: 1000,
    updatedAt: 1000,
    ...rest,
  };
}

function v2Intent(fill, profileId, overrides = {}) {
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
    preparedRequest: makePreparedReq(nonce, '0xf00d'),
    submission: { chain: 'evm', hash: null, nonce },
    replacementOf: null,
    createdAt: 1000,
    updatedAt: 1500,
    sendMarkedAt: 1500,
    originProfileId: profileId,
    ...rest,
  };
}

class Store {
  rows = new Map();
  listeners = new Set();
  writes = 0;
  casFailure = undefined;
  beforeAdd = undefined;
  afterCas = undefined;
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
    if (this.casFailure) throw new VaultStorageError(this.casFailure);
    this.rows.set(next.profileId, clone(next));
    this.writes++;
    await this.afterCas?.(next);
  }
  async listProfileIds() { return { profileIds: [...this.rows.keys()], truncated: false }; }
  subscribeInvalidation(l) { this.listeners.add(l); return () => this.listeners.delete(l); }
}

const ok = r => { assert.equal(r.ok, true, JSON.stringify(r)); return r.value; };
const err = (r, expected) => { assert.equal(r.ok, false, JSON.stringify(r)); assert.equal(r.error.code, expected); return r.error; };

const passThroughSchema = (kind, version) => ({ kind, version, validate: () => true });
const tradeSchema = v => ({
  kind: 'trade',
  version: v,
  validate: p => {
    const s = Buffer.from(p).toString();
    return v === 1 ? !s.includes('|') : s.endsWith(`|v${v}`);
  },
});
const tradeStep = { kind: 'trade', fromVersion: 1, toVersion: 2, migrate: p => Buffer.from(`${Buffer.from(p)}|v2`) };

function compatRegistry({ journalTarget = 1, tradeTarget = 2 } = {}) {
  const schemas = [
    passThroughSchema('identity', 1),
    passThroughSchema('preference', 1),
    passThroughSchema('chat', 1),
    tradeSchema(1),
    ...(tradeTarget >= 2 ? [tradeSchema(2)] : []),
    createJournalCompatSchema(1),
    ...(journalTarget >= 2 ? [createJournalCompatSchema(2)] : []),
  ];
  const steps = [
    ...(tradeTarget >= 2 ? [tradeStep] : []),
    ...(journalTarget >= 2 ? [createJournalCompatMigration(1, 2)] : []),
  ];
  return new MigrationRegistry(
    { identity: 1, preference: 1, trade: tradeTarget, chat: 1, journal: journalTarget },
    schemas,
    steps,
  );
}

test('backward-compatible v1->v2 journal migration preserves legacy v1 records byte-for-byte as possibly-sent across restart and reseal', async () => {
  const store = new Store();
  const vault = new EncryptedVaultService(store, webcrypto, { lifecycle: false });
  const session = ok(await vault.create(pass));

  const v1Prepared = legacyV1Intent(1, { state: 'prepared' });
  const v1Failed = legacyV1Intent(2, { state: 'failed' });
  const v2Marked = v2Intent(3, session.profileId);
  const v2LocalUnmarkedApprove = v2Intent(4, session.profileId, {
    action: 'approve',
    state: 'failed',
    sendMarkedAt: null,
    preparedRequest: makePreparedReq(4, '0x00'),
  });

  const v1PreparedPayload = encodeIntentPayload(v1Prepared);
  const v1FailedPayload = encodeIntentPayload(v1Failed);
  const v2MarkedPayload = encodeIntentPayload(v2Marked);
  const v2UnmarkedPayload = encodeIntentPayload(v2LocalUnmarkedApprove);

  const rev1 = ok(await vault.commit(session.sessionId, 0, [
    { op: 'put', record: { id: recId(1), kind: 'journal', schemaVersion: 1, payload: v1PreparedPayload } },
    { op: 'put', record: { id: recId(2), kind: 'journal', schemaVersion: 1, payload: v1FailedPayload } },
    { op: 'put', record: { id: recId(3), kind: 'journal', schemaVersion: 1, payload: v2MarkedPayload } },
    { op: 'put', record: { id: recId(4), kind: 'journal', schemaVersion: 1, payload: v2UnmarkedPayload } },
    { op: 'put', record: { id: recId(5), kind: 'trade', schemaVersion: 1, payload: b64('trade-alpha') } },
  ]));
  const liveSession = { ...session, revision: rev1 };

  // In-place migration upgrading journal wrapper 1->2 and trade 1->2.
  const registry = compatRegistry({ journalTarget: 2, tradeTarget: 2 });
  const migrationService = new RecordMigrationService(vault, registry);
  const plan = ok(await migrationService.plan(liveSession));
  assert.equal(plan.changes.length, 5);
  const applied = ok(await migrationService.apply(liveSession, plan));
  assert.deepEqual(applied, { profileId: session.profileId, revision: 2, verified: true });

  // Simulate full browser restart: dispose old vault service and unlock fresh instance from persisted store.
  vault.dispose();
  const restartedVault = new EncryptedVaultService(store, webcrypto, { lifecycle: false });
  const reopened = ok(await restartedVault.unlock(session.profileId, pass));
  assert.equal(reopened.revision, 2);
  const records = ok(await restartedVault.list(reopened.sessionId));
  const byId = new Map(records.map(r => [r.id, r]));

  // Legacy v1 records remain byte-identical IntentV1 without fabricated sendMarkedAt and stay possibly-sent!
  assert.equal(byId.get(recId(1)).payload, v1PreparedPayload);
  assert.equal(byId.get(recId(2)).payload, v1FailedPayload);
  assert.equal(Object.hasOwn(decodeIntentPayload(byId.get(recId(1)).payload), 'sendMarkedAt'), false);
  const inspV1Prep = inspectJournalRecordPayload(decodeBase64url(byId.get(recId(1)).payload, 1, 262144), reopened.profileId);
  assert.deepEqual(inspV1Prep, {
    valid: true,
    intentVersion: 1,
    state: 'prepared',
    possiblySent: true,
    sendMarkedAt: null,
    originProfileId: null,
    hasDurableNeverSentProof: false,
  });
  const inspV1Fail = inspectJournalRecordPayload(decodeBase64url(byId.get(recId(2)).payload, 1, 262144), reopened.profileId);
  assert.equal(inspV1Fail.possiblySent, true);
  assert.equal(inspV1Fail.hasDurableNeverSentProof, false);

  // Marked v2 retains exact sendMarkedAt; local unmarked v2 approval retains never-sent proof in original profile.
  assert.equal(byId.get(recId(3)).payload, v2MarkedPayload);
  const inspV2Marked = inspectJournalRecordPayload(decodeBase64url(byId.get(recId(3)).payload, 1, 262144), reopened.profileId);
  assert.equal(inspV2Marked.valid, true);
  assert.equal(inspV2Marked.sendMarkedAt, 1500);
  assert.equal(inspV2Marked.possiblySent, true);
  const inspV2Local = inspectJournalRecordPayload(decodeBase64url(byId.get(recId(4)).payload, 1, 262144), reopened.profileId);
  assert.equal(inspV2Local.valid, true);
  assert.equal(inspV2Local.hasDurableNeverSentProof, true);
  assert.equal(inspV2Local.possiblySent, false);
  assert.equal(text(byId.get(recId(5)).payload), 'trade-alpha|v2');

  // Fresh-key atomic reseal into a new profile: preserves legacy v1 and revokes local never-sent proof on new profileId!
  const resealer = new InternalMigrationResealer(restartedVault, new Map([['compat-v2', registry]]));
  const sourceRow = store.rows.get(reopened.profileId);
  const receipt = ok(await resealer.migrateAndReseal(
    { sourceSessionId: reopened.sessionId, expectedKeyId: sourceRow.keyId, expectedRevision: reopened.revision, migrationId: 'compat-v2' },
    destPass,
  ));
  assert.notEqual(receipt.newProfileId, reopened.profileId);
  assert.equal(receipt.records, 5);

  const resealedSession = ok(await restartedVault.unlock(receipt.newProfileId, destPass));
  const resealedRecords = new Map(ok(await restartedVault.list(resealedSession.sessionId)).map(r => [r.id, r]));
  assert.equal(resealedRecords.get(recId(1)).payload, v1PreparedPayload);
  assert.equal(resealedRecords.get(recId(3)).payload, v2MarkedPayload);
  const inspResealedUnmarked = inspectJournalRecordPayload(
    decodeBase64url(resealedRecords.get(recId(4)).payload, 1, 262144),
    resealedSession.profileId,
  );
  assert.equal(inspResealedUnmarked.valid, true);
  assert.equal(inspResealedUnmarked.hasDurableNeverSentProof, false, 'resealed profile must not retain origin never-sent proof');
  assert.equal(inspResealedUnmarked.possiblySent, true);

  restartedVault.dispose();
});

test('journal migration fails closed on corrupt, unknown-field, duplicate-key, contradictory-v2, and future-v3 journal records with zero writes', async () => {
  const validV1 = encodeIntentPayload(legacyV1Intent(1));
  const unknownField = b64(JSON.stringify({ ...legacyV1Intent(2), extraUnknown: 'sneaky' }));
  const dupKey = b64(JSON.stringify(legacyV1Intent(3)).replace('"version":1', '"version":99,"ver\\u0073ion":1'));
  const badV2Broadcast = b64(JSON.stringify({ ...v2Intent(4, 'aa'.repeat(16)), sendMarkedAt: null, state: 'broadcast-unknown' }));
  const futureV3 = b64(JSON.stringify({ ...legacyV1Intent(5), version: 3 }));
  const corruptBytes = b64('not-json-{');

  for (const [label, badPayload] of [
    ['unknown field', unknownField],
    ['duplicate key', dupKey],
    ['contradictory v2 provenance', badV2Broadcast],
    ['future intent v3', futureV3],
    ['corrupt JSON', corruptBytes],
  ]) {
    const store = new Store();
    const vault = new EncryptedVaultService(store, webcrypto, { lifecycle: false });
    const session = ok(await vault.create(pass));
    const rev = ok(await vault.commit(session.sessionId, 0, [
      { op: 'put', record: { id: recId(1), kind: 'journal', schemaVersion: 1, payload: validV1 } },
      { op: 'put', record: { id: recId(2), kind: 'journal', schemaVersion: 1, payload: badPayload } },
    ]));
    const writesBefore = store.writes;
    const snapshotBefore = clone(store.rows.get(session.profileId));

    const reg = compatRegistry({ journalTarget: 2, tradeTarget: 1 });
    const svc = new RecordMigrationService(vault, reg);
    err(await svc.plan({ ...session, revision: rev }), 'INVALID_INPUT');
    assert.equal(store.writes, writesBefore, `${label}: plan must not write`);
    assert.deepEqual(store.rows.get(session.profileId), snapshotBefore);

    const resealer = new InternalMigrationResealer(vault, new Map([['compat-v2', reg]]));
    const resealRes = await resealer.migrateAndReseal(
      { sourceSessionId: session.sessionId, expectedKeyId: snapshotBefore.keyId, expectedRevision: rev, migrationId: 'compat-v2' },
      destPass,
    );
    assert.equal(resealRes.ok, false, `${label}: reseal must fail closed`);
    assert.equal(resealRes.error.code, 'INVALID_INPUT');
    assert.equal(store.writes, writesBefore, `${label}: reseal must not write`);
    assert.equal(store.rows.size, 1);

    vault.dispose();
  }
});

test('interrupted migration: pre-CAS crash leaves vault intact; post-CAS crash reports durable revision with verified=false and recovers cleanly after restart', async () => {
  const v1Payload = encodeIntentPayload(legacyV1Intent(10));

  // Case 1: Crash during compareAndSwap (STORAGE_UNAVAILABLE) -> original v1 vault remains untouched after restart.
  {
    const store = new Store();
    const vault = new EncryptedVaultService(store, webcrypto, { lifecycle: false });
    const session = ok(await vault.create(pass));
    const rev = ok(await vault.commit(session.sessionId, 0, [
      { op: 'put', record: { id: recId(10), kind: 'journal', schemaVersion: 1, payload: v1Payload } },
      { op: 'put', record: { id: recId(11), kind: 'trade', schemaVersion: 1, payload: b64('t1') } },
    ]));
    const live = { ...session, revision: rev };
    const svc = new RecordMigrationService(vault, compatRegistry({ journalTarget: 2, tradeTarget: 2 }));
    const plan = ok(await svc.plan(live));

    store.casFailure = 'STORAGE_UNAVAILABLE';
    err(await svc.apply(live, plan), 'STORAGE_UNAVAILABLE');
    vault.dispose();

    // Restart and unlock: vault is still at revision 1 with original uncorrupted v1 records.
    store.casFailure = undefined;
    const restarted = new EncryptedVaultService(store, webcrypto, { lifecycle: false });
    const reopened = ok(await restarted.unlock(session.profileId, pass));
    assert.equal(reopened.revision, 1);
    const listed = ok(await restarted.list(reopened.sessionId));
    assert.equal(listed.find(r => r.id === recId(10)).schemaVersion, 1);
    assert.equal(listed.find(r => r.id === recId(10)).payload, v1Payload);
    restarted.dispose();
  }

  // Case 2: Crash/lock immediately AFTER compareAndSwap succeeds, before readback -> reports durable revision with verified: false.
  {
    const store = new Store();
    const vault = new EncryptedVaultService(store, webcrypto, { lifecycle: false });
    const session = ok(await vault.create(pass));
    const rev = ok(await vault.commit(session.sessionId, 0, [
      { op: 'put', record: { id: recId(10), kind: 'journal', schemaVersion: 1, payload: v1Payload } },
      { op: 'put', record: { id: recId(11), kind: 'trade', schemaVersion: 1, payload: b64('t1') } },
    ]));
    const live = { ...session, revision: rev };
    const svc = new RecordMigrationService(vault, compatRegistry({ journalTarget: 2, tradeTarget: 2 }));
    const plan = ok(await svc.plan(live));

    store.afterCas = () => { vault.lock(session.sessionId); };
    const result = ok(await svc.apply(live, plan));
    assert.deepEqual(result, { profileId: session.profileId, revision: 2, verified: false });
    vault.dispose();

    // Restart: persisted revision 2 is intact and verified idempotently.
    const restarted = new EncryptedVaultService(store, webcrypto, { lifecycle: false });
    const reopened = ok(await restarted.unlock(session.profileId, pass));
    assert.equal(reopened.revision, 2);
    const restartedSvc = new RecordMigrationService(restarted, compatRegistry({ journalTarget: 2, tradeTarget: 2 }));
    const nextPlan = ok(await restartedSvc.plan(reopened));
    assert.deepEqual(nextPlan.changes, []);
    assert.deepEqual(ok(await restartedSvc.apply(reopened, nextPlan)), { profileId: reopened.profileId, revision: 2, verified: true });
    restarted.dispose();
  }
});

test('MigrationRegistry hardening rejects NaN/out-of-range schemaVersion, prototype kinds, and hostile signals/plans without invoking accessors', async () => {
  const reg = compatRegistry({ journalTarget: 2, tradeTarget: 2 });
  for (const bad of [
    { id: recId(1), kind: 'journal', schemaVersion: Number.NaN, payload: encodeIntentPayload(legacyV1Intent(1)) },
    { id: recId(1), kind: 'journal', schemaVersion: 0, payload: encodeIntentPayload(legacyV1Intent(1)) },
    { id: recId(1), kind: 'journal', schemaVersion: 1.5, payload: encodeIntentPayload(legacyV1Intent(1)) },
    { id: recId(1), kind: 'toString', schemaVersion: 1, payload: b64('x') },
  ]) {
    assert.throws(() => reg.target(bad), e => e.code === 'INVALID_INPUT');
    assert.throws(() => reg.migrate(bad), e => e.code === 'INVALID_INPUT');
  }

  const store = new Store();
  const vault = new EncryptedVaultService(store, webcrypto, { lifecycle: false });
  const session = ok(await vault.create(pass));
  const svc = new RecordMigrationService(vault, reg);

  let getterCalls = 0;
  const hostileSignal = {};
  Object.defineProperty(hostileSignal, 'aborted', { get() { getterCalls++; throw new Error('SECRET_SIGNAL'); } });
  const plan = ok(await svc.plan(session));
  const sigRes = await svc.apply(session, plan, hostileSignal);
  assert.equal(sigRes.ok, false);
  assert.equal(sigRes.error.code, 'INVALID_INPUT');

  const hostilePlan = {};
  Object.defineProperty(hostilePlan, 'sourceProfileId', { get() { getterCalls++; throw new Error('SECRET_PLAN'); } });
  const planRes = await svc.apply(session, hostilePlan);
  assert.equal(planRes.ok, false);
  assert.equal(planRes.error.code, 'CONFLICT');
  assert.equal(getterCalls, 0);

  vault.dispose();
});
