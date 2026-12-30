import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
const persistence = await import('../src/persistence.ts').catch(error => { if (error.code === 'ERR_MODULE_NOT_FOUND') return {}; throw error; });
const { EncryptedVaultService, VaultStorageError } = await import('../src/vault-service.ts');
const index = await import('../index.ts');

const pass = 'portable test passphrase';
const flush = async () => { for (let n = 0; n < 8; n++) await new Promise(resolve => setImmediate(resolve)); };
const clone = value => structuredClone(value);
/** Fake StorageManager that records every call. */
function manager({ persisted = false, persist = true } = {}) {
  const calls = { persist: 0, persisted: 0 };
  return { calls,
    persisted: async () => { calls.persisted++; if (persisted instanceof Error) throw persisted; return persisted; },
    persist: async () => { calls.persist++; if (persist instanceof Error) throw persist; return persist; } };
}
class Store {
  rows = new Map(); failure; listeners = new Set();
  async get(profileId) { return clone(this.rows.get(profileId)); }
  async add(envelope) {
    if (this.failure) throw new VaultStorageError(this.failure);
    this.rows.set(envelope.profileId, clone(envelope));
  }
  async compareAndSwap(expected, next) { this.rows.set(next.profileId, clone(next)); }
  async listProfileIds() { return Object.freeze({ profileIds: Object.freeze([...this.rows.keys()]), truncated: false }); }
  subscribeInvalidation(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
}
const value = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };
const vaultWith = (storage, store = new Store()) => ({ store, vault: new EncryptedVaultService(store, webcrypto, { lifecycle: false, storage }) });
const none = Object.freeze({ supported: false, persisted: false });

test('persist granted: reports supported and persisted, asks exactly once', async () => {
  const fake = manager({ persist: true });
  assert.deepEqual(await persistence.requestPersistentStorage(fake), { supported: true, persisted: true });
  assert.equal(fake.calls.persist, 1);
});
test('already persisted: never re-requests', async () => {
  const fake = manager({ persisted: true });
  assert.deepEqual(await persistence.requestPersistentStorage(fake), { supported: true, persisted: true });
  assert.equal(fake.calls.persist, 0);
});
test('persist denied: supported but not persisted', async () => {
  const fake = manager({ persist: false });
  assert.deepEqual(await persistence.requestPersistentStorage(fake), { supported: true, persisted: false });
});
test('persist throws or rejects: swallowed as not persisted', async () => {
  assert.deepEqual(await persistence.requestPersistentStorage(manager({ persist: new Error('boom') })), { supported: true, persisted: false });
  const sync = { persist() { throw new Error('sync boom'); } };
  assert.deepEqual(await persistence.requestPersistentStorage(sync), { supported: true, persisted: false });
});
test('persisted() failure falls through to a persist() request', async () => {
  const fake = manager({ persisted: new Error('boom'), persist: true });
  assert.deepEqual(await persistence.requestPersistentStorage(fake), { supported: true, persisted: true });
  assert.equal(fake.calls.persist, 1);
});
test('absent or partial StorageManager: unsupported, never throws', async () => {
  for (const absent of [undefined, null, {}, { persist: 'nope' }, { persisted: async () => false }, 7, 'x'])
    assert.deepEqual(await persistence.requestPersistentStorage(absent), none, String(absent));
});
test('only a literal true counts as persisted', async () => {
  for (const truthy of ['true', 1, {}, [true]])
    assert.deepEqual(await persistence.requestPersistentStorage({ persist: async () => truthy }), { supported: true, persisted: false });
});
test('hostile StorageManager accessors cannot throw out of the helper', async () => {
  const hostile = { get persist() { throw new Error('getter'); }, get persisted() { throw new Error('getter'); } };
  assert.deepEqual(await persistence.requestPersistentStorage(hostile), none);
  const proxy = new Proxy({}, { get() { throw new Error('trap'); } });
  assert.deepEqual(await persistence.requestPersistentStorage(proxy), none);
});
test('the result is frozen and the helper is exported from the public storage boundary', async () => {
  assert.equal(Object.isFrozen(await persistence.requestPersistentStorage(manager())), true);
  assert.equal(Object.isFrozen(await persistence.requestPersistentStorage(undefined)), true);
  assert.equal(index.requestPersistentStorage, persistence.requestPersistentStorage);
});

test('service: create requests persistence best effort and the getter reports it', async () => {
  const fake = manager({ persist: true });
  const { vault } = vaultWith(fake);
  assert.deepEqual(vault.storagePersistence(), none);
  value(await vault.create(pass)); await flush();
  assert.deepEqual(vault.storagePersistence(), { supported: true, persisted: true });
  assert.equal(Object.isFrozen(vault.storagePersistence()), true);
  assert.equal(fake.calls.persist, 1);
});
test('service: unlock re-requests after a denial and stops once persisted', async () => {
  let grant = false; let persist = 0;
  const fake = { persisted: async () => false, persist: async () => { persist++; return grant; } };
  const { vault } = vaultWith(fake);
  const session = value(await vault.create(pass)); await flush();
  assert.deepEqual(vault.storagePersistence(), { supported: true, persisted: false });
  vault.lock(session.sessionId); grant = true;
  value(await vault.unlock(session.profileId, pass)); await flush();
  assert.deepEqual(vault.storagePersistence(), { supported: true, persisted: true });
  assert.equal(persist, 2);
  vault.lockAll(); value(await vault.unlock(session.profileId, pass)); await flush();
  assert.equal(persist, 2);
});
test('service: a never-settling persist() cannot block create or unlock and is not stacked', async () => {
  let persist = 0;
  const fake = { persist: () => { persist++; return new Promise(() => {}); } };
  const { vault } = vaultWith(fake);
  const session = value(await vault.create(pass));
  vault.lock(session.sessionId);
  value(await vault.unlock(session.profileId, pass)); await flush();
  assert.equal(persist, 1);
  assert.deepEqual(vault.storagePersistence(), none);
});
test('service: throwing, rejecting, absent and denying managers never fail create or unlock', async () => {
  const cases = [{ persist() { throw new Error('sync'); } }, manager({ persist: new Error('async') }), manager({ persist: false }),
    {}, undefined, null, { get persist() { throw new Error('getter'); } }];
  for (const storage of cases) {
    const { vault } = vaultWith(storage);
    const session = value(await vault.create(pass)); await flush();
    vault.lock(session.sessionId);
    value(await vault.unlock(session.profileId, pass)); await flush();
    assert.equal(vault.storagePersistence().persisted, false);
  }
});
test('service: failed create, wrong passphrase, lock and dispose never ask for persistence', async () => {
  const fake = manager();
  const { vault, store } = vaultWith(fake);
  store.failure = 'STORAGE_UNAVAILABLE';
  assert.equal((await vault.create(pass)).ok, false); await flush();
  store.failure = undefined;
  const session = value(await vault.create(pass)); await flush();
  const before = { ...fake.calls };
  vault.lock(session.sessionId);
  assert.equal((await vault.unlock(session.profileId, 'wrong passphrase value')).ok, false);
  assert.equal((await vault.unlock('0'.repeat(32), pass)).ok, false);
  vault.dispose(); await flush();
  assert.deepEqual(fake.calls, before);
});
test('service: no default StorageManager in this runtime means unsupported, not an error', async () => {
  const { vault } = vaultWith(undefined);
  value(await vault.create(pass)); await flush();
  assert.deepEqual(vault.storagePersistence(), none);
});

test('checkStoragePersistence reads persisted() without ever requesting persist()', async () => {
  assert.equal(typeof persistence.checkStoragePersistence, 'function');
  const granted = manager({ persisted: true, persist: true });
  assert.deepEqual(await persistence.checkStoragePersistence(granted), { supported: true, persisted: true });
  assert.equal(granted.calls.persisted, 1);
  assert.equal(granted.calls.persist, 0);

  const denied = manager({ persisted: false, persist: true });
  assert.deepEqual(await persistence.checkStoragePersistence(denied), { supported: true, persisted: false });
  assert.equal(denied.calls.persisted, 1);
  assert.equal(denied.calls.persist, 0);

  const workerPersisted = { persisted: async () => true };
  assert.deepEqual(await persistence.checkStoragePersistence(workerPersisted), { supported: false, persisted: true });
  const workerNotPersisted = { persisted: async () => false };
  assert.deepEqual(await persistence.checkStoragePersistence(workerNotPersisted), none);
  const throwingPersisted = { persisted: async () => { throw new Error('boom'); }, persist: async () => true };
  assert.deepEqual(await persistence.checkStoragePersistence(throwingPersisted), { supported: true, persisted: false });
  const hostile = new Proxy({}, { get() { throw new Error('trap'); } });
  assert.deepEqual(await persistence.checkStoragePersistence(hostile), none);
  assert.equal(Object.isFrozen(await persistence.checkStoragePersistence(granted)), true);
});

test('service: Worker-like StorageManager (persisted() only, no persist()) never fails and reports persisted state honestly', async () => {
  let originPersisted = false;
  let persistedCalls = 0;
  const workerStorage = { persisted: async () => { persistedCalls++; return originPersisted; } };
  const { vault } = vaultWith(workerStorage);
  const session = value(await vault.create(pass)); await flush();
  assert.deepEqual(vault.storagePersistence(), { supported: false, persisted: false });
  assert.equal(persistedCalls, 1);
  // Window runtime subsequently grants persistent storage; next unlock reflects it without needing Worker persist().
  originPersisted = true;
  vault.lock(session.sessionId);
  value(await vault.unlock(session.profileId, pass)); await flush();
  assert.deepEqual(vault.storagePersistence(), { supported: false, persisted: true });
  assert.equal(persistedCalls, 2);
});

