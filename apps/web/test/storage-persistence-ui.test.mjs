import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { startAppServices } from '../src/app-services.ts';
import { Recovery, Settings } from '../src/ui/Pages.tsx';
import { messages as m } from '../src/ui/messages.ts';
import { sourceCatalog } from '../src/ui/locale/en.ts';

const PROFILE = 'a'.repeat(32);
const CREATED = 'c'.repeat(32);
const PASS = 'local window persistence fixture passphrase';
const flush = async () => { for (let n = 0; n < 6; n++) await new Promise(resolve => setImmediate(resolve)); };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

let priorSecure;
beforeEach(() => {
  priorSecure = Object.getOwnPropertyDescriptor(globalThis, 'isSecureContext');
  Object.defineProperty(globalThis, 'isSecureContext', { configurable: true, value: true });
});
afterEach(() => {
  if (priorSecure) Object.defineProperty(globalThis, 'isSecureContext', priorSecure);
  else delete globalThis.isSecureContext;
});

class Port extends EventTarget {
  failCode = null;
  state = { state: 'locked', handle: null };
  postMessage(command) {
    const { version, requestId, generation, operation } = command;
    const base = { version, requestId, generation, operation };
    if (this.failCode && operation !== 'init' && operation !== 'dispose') {
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', {
        data: { ...base, kind: 'response', result: { ok: false, error: { code: this.failCode, messageKey: `runtime.error.${this.failCode.toLowerCase()}` } } },
      })));
      return;
    }
    if (operation === 'unlock') {
      this.state = { state: 'unlocked', handle: { id: 'A'.repeat(43), generation, profileId: command.profileId, purpose: 'vault' } };
    } else if (operation === 'create') {
      this.state = { state: 'unlocked', handle: { id: 'B'.repeat(42) + 'A', generation, profileId: CREATED, purpose: 'vault' } };
    } else if (operation === 'lock' || operation === 'dispose') {
      this.state = { state: 'locked', handle: null };
    }
    queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', {
      data: { ...base, kind: 'response', result: { ok: true, value: this.state } },
    })));
  }
  terminate() {}
}

function fakeStorage({ persisted = false, persist = true } = {}) {
  const calls = { persisted: 0, persist: 0 };
  return {
    calls,
    persisted: async () => { calls.persisted++; if (persisted instanceof Error) throw persisted; return persisted; },
    persist: async () => { calls.persist++; if (persist instanceof Error) throw persist; return persist; },
  };
}

const okValue = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };

test('window app-services checks persisted() on startup without calling persist(), then calls persist() on create/unlock and notifies separately from vault state', async t => {
  const storage = fakeStorage({ persisted: false, persist: true });
  const port = new Port();
  const services = okValue(await startAppServices({ createWorker: () => port, lifecycle: false, storage }));
  t.after(() => services.dispose());

  assert.equal(typeof services.storagePersistence, 'function');
  assert.equal(typeof services.subscribeStoragePersistence, 'function');
  await flush();
  assert.equal(storage.calls.persisted, 1, 'startup checks persisted() once');
  assert.equal(storage.calls.persist, 0, 'startup never calls persist() before create/unlock');
  assert.deepEqual(services.storagePersistence(), { status: 'not-persisted', supported: true, persisted: false });
  assert.equal(Object.isFrozen(services.storagePersistence()), true);

  let vaultNotifications = 0;
  let persistenceNotifications = 0;
  const stopVault = services.subscribe(() => { vaultNotifications++; });
  const stopPersist = services.subscribeStoragePersistence(() => { persistenceNotifications++; });
  t.after(() => { stopVault(); stopPersist(); });

  okValue(await services.create(PASS));
  await flush();
  assert.equal(storage.calls.persist, 1, 'window runtime requests persist() after create');
  assert.deepEqual(services.storagePersistence(), { status: 'persisted', supported: true, persisted: true });
  assert.equal(vaultNotifications, 1, 'vault subscribers only see the unlock state transition');
  assert.equal(persistenceNotifications, 1, 'storage persistence subscribers receive the transition');

  // Once persisted, subsequent unlock does not re-request persist().
  okValue(await services.lock());
  okValue(await services.unlock(PROFILE, PASS));
  await flush();
  assert.equal(storage.calls.persist, 1, 'already persisted: never re-requests persist()');
});

test('window app-services re-requests persist() on unlock after denial, never blocks on hanging persist(), and skips failed commands', async t => {
  let allow = false;
  let persistCalls = 0;
  const storage = {
    persisted: async () => false,
    persist: async () => { persistCalls++; return allow; },
  };
  const port = new Port();
  const services = okValue(await startAppServices({ createWorker: () => port, lifecycle: false, storage }));
  t.after(() => services.dispose());
  await flush();

  // Failed create and failed unlock never call persist().
  port.failCode = 'AUTHENTICATION_FAILED';
  assert.equal((await services.create(PASS)).ok, false);
  assert.equal((await services.unlock(PROFILE, PASS)).ok, false);
  await flush();
  assert.equal(persistCalls, 0);

  // Denied persist on create -> not-persisted; unlock retries -> persisted.
  port.failCode = null;
  okValue(await services.create(PASS));
  await flush();
  assert.equal(persistCalls, 1);
  assert.deepEqual(services.storagePersistence(), { status: 'not-persisted', supported: true, persisted: false });

  allow = true;
  okValue(await services.lock());
  okValue(await services.unlock(PROFILE, PASS));
  await flush();
  assert.equal(persistCalls, 2);
  assert.deepEqual(services.storagePersistence(), { status: 'persisted', supported: true, persisted: true });

  // Never-settling persist() does not block create/unlock and is not stacked.
  let hangingCalls = 0;
  const hanging = { persisted: async () => false, persist: () => { hangingCalls++; return new Promise(() => {}); } };
  const services2 = okValue(await startAppServices({ createWorker: () => new Port(), lifecycle: false, storage: hanging }));
  t.after(() => services2.dispose());
  await flush();
  okValue(await services2.create(PASS));
  okValue(await services2.lock());
  okValue(await services2.unlock(PROFILE, PASS));
  await flush();
  assert.equal(hangingCalls, 1, 'in-flight persist() is never stacked');
  assert.deepEqual(services2.storagePersistence(), { status: 'not-persisted', supported: true, persisted: false });
});

test('window app-services handles unknown initial state, status() refresh, ambient navigator.storage, and hostile managers safely', async t => {
  // Pending persisted() check starts in honest unknown state, then settles.
  const gate = deferred();
  const pendingStorage = { persisted: () => gate.promise, persist: async () => true };
  const services = okValue(await startAppServices({ createWorker: () => new Port(), lifecycle: false, storage: pendingStorage }));
  t.after(() => services.dispose());
  assert.deepEqual(services.storagePersistence(), { status: 'unknown', supported: false, persisted: false });
  gate.resolve(true);
  await flush();
  assert.deepEqual(services.storagePersistence(), { status: 'persisted', supported: true, persisted: true });

  // status() refreshes read-only persisted() without calling persist().
  let externalPersisted = false;
  let statusPersistCalls = 0;
  const refreshable = { persisted: async () => externalPersisted, persist: async () => { statusPersistCalls++; return true; } };
  const servicesRefresh = okValue(await startAppServices({ createWorker: () => new Port(), lifecycle: false, storage: refreshable }));
  t.after(() => servicesRefresh.dispose());
  await flush();
  assert.equal(servicesRefresh.storagePersistence().status, 'not-persisted');
  externalPersisted = true;
  okValue(await servicesRefresh.status());
  await flush();
  assert.equal(servicesRefresh.storagePersistence().status, 'persisted');
  assert.equal(statusPersistCalls, 0);

  // Ambient navigator.storage is used automatically when options.storage is omitted.
  const priorNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const ambient = fakeStorage({ persisted: false, persist: true });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { storage: ambient } });
  try {
    const ambientServices = okValue(await startAppServices({ createWorker: () => new Port(), lifecycle: false }));
    t.after(() => ambientServices.dispose());
    await flush();
    assert.equal(ambient.calls.persisted, 1);
    assert.equal(ambient.calls.persist, 0);
    okValue(await ambientServices.unlock(PROFILE, PASS));
    await flush();
    assert.equal(ambient.calls.persist, 1);
    assert.deepEqual(ambientServices.storagePersistence(), { status: 'persisted', supported: true, persisted: true });
  } finally {
    if (priorNavigator) Object.defineProperty(globalThis, 'navigator', priorNavigator);
    else delete globalThis.navigator;
  }

  // Hostile managers, absent storage, and truthy non-booleans fail closed to unsupported/not-persisted.
  for (const hostile of [
    null,
    {},
    new Proxy({}, { get() { throw new Error('trap'); } }),
    { get persist() { throw new Error('getter'); }, get persisted() { throw new Error('getter'); } },
    { persisted: async () => 'true', persist: async () => 1 },
  ]) {
    const s = okValue(await startAppServices({ createWorker: () => new Port(), lifecycle: false, storage: hostile }));
    t.after(() => s.dispose());
    okValue(await s.create(PASS));
    await flush();
    assert.equal(s.storagePersistence().persisted, false);
  }
});

test('Recovery and Settings render accessible localized honest storage-persistence status for all states without touching navigator', () => {
  for (const key of ['storagePersistenceTitle', 'storagePersistencePersisted', 'storagePersistenceNotPersisted', 'storagePersistenceUnsupported', 'storagePersistenceUnknown']) {
    assert.ok(sourceCatalog[`shell.${key}`], `locale catalog has shell.${key}`);
  }
  const priorNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, get() { throw new Error('render must not read navigator'); } });
  try {
    const cases = [
      [{ status: 'persisted', supported: true, persisted: true }, m.storagePersistencePersisted],
      [{ status: 'not-persisted', supported: true, persisted: false }, m.storagePersistenceNotPersisted],
      [{ status: 'unsupported', supported: false, persisted: false }, m.storagePersistenceUnsupported],
      [{ status: 'unknown', supported: false, persisted: false }, m.storagePersistenceUnknown],
    ];
    for (const [snapshot, expectedCopy] of cases) {
      const status = { state: 'locked' };
      const services = {
        current: status, getSnapshot: () => status, selectionScope: () => 1, subscribe: () => () => {},
        storagePersistence: () => snapshot,
        subscribeStoragePersistence: () => () => {},
      };
      const recoveryHtml = renderToStaticMarkup(createElement(Recovery, { services, onOpenRestored() {} }));
      assert.ok(recoveryHtml.includes(expectedCopy), `Recovery renders ${snapshot.status}`);
      assert.match(recoveryHtml, /role="status"/);

      const settingsHtml = renderToStaticMarkup(createElement(Settings, { services }));
      assert.ok(settingsHtml.includes(m.storagePersistenceTitle), `Settings renders title for ${snapshot.status}`);
      assert.ok(settingsHtml.includes(expectedCopy), `Settings renders ${snapshot.status}`);
    }
    // Honest wording check: persisted never claims absolute durability; always points to encrypted backup.
    assert.match(m.storagePersistencePersisted, /backup/i);
    assert.doesNotMatch(m.storagePersistencePersisted, /guaranteed|permanent|cannot be lost/i);
    assert.match(m.storagePersistenceNotPersisted, /evict/i);
  } finally {
    if (priorNavigator) Object.defineProperty(globalThis, 'navigator', priorNavigator);
    else delete globalThis.navigator;
  }
});
