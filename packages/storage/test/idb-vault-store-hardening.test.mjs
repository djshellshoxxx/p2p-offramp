import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { getEventListeners } from 'node:events';
import { IndexedDbVaultStore, VaultStorageError, sameEnvelope } from '../src/idb-vault-store.ts';
import { MAX_VAULT_PROFILES } from '../../schemas/index.ts';

const STORE_URL = new URL('../src/idb-vault-store.ts', import.meta.url).href;
const FIXTURE_URL = new URL('./fixtures/vault-python-v1.json', import.meta.url).href;
const envelope = JSON.parse(await readFile(new URL('./fixtures/vault-python-v1.json', import.meta.url), 'utf8')).envelope;
const profileId = envelope.profileId;
const copy = value => structuredClone(value);

const originalSecure = Object.getOwnPropertyDescriptor(globalThis, 'isSecureContext');
Object.defineProperty(globalThis, 'isSecureContext', { configurable: true, value: true });
process.on('exit', () => {
  if (originalSecure) Object.defineProperty(globalThis, 'isSecureContext', originalSecure);
  else Reflect.deleteProperty(globalThis, 'isSecureContext');
});

const flush = async () => { for (let n = 0; n < 8; n++) await Promise.resolve(); };

function makeFactory() {
  const requests = [];
  return { requests, open() { const request = {}; requests.push(request); return request; } };
}

function makeDb({ existing = envelope, rows = 0, keys = [], throwOnClose = false, holdAdd = null } = {}) {
  let closes = 0;
  const added = [];
  const abortedTxs = [];
  const db = {
    added,
    abortedTxs,
    get closes() { return closes; },
    close() {
      closes++;
      if (throwOnClose) throw new Error('SECRET close failure');
    },
    transaction() {
      let aborted = false;
      const tx = {
        error: null,
        abort() {
          if (aborted) throw new DOMException('done', 'InvalidStateError');
          aborted = true;
          abortedTxs.push(tx);
          queueMicrotask(() => tx.onabort?.());
        },
        objectStore() {
          return {
            keyPath: 'profileId',
            get() {
              const req = { result: existing === undefined ? undefined : copy(existing) };
              queueMicrotask(() => {
                if (!aborted) {
                  req.onsuccess?.();
                  queueMicrotask(() => { if (!aborted) tx.oncomplete?.(); });
                }
              });
              return req;
            },
            count() {
              const req = { result: rows };
              queueMicrotask(() => { if (!aborted) req.onsuccess?.(); });
              return req;
            },
            getAllKeys(_query, limit) {
              const req = { result: Array.isArray(keys) ? keys.slice(0, limit) : keys };
              queueMicrotask(() => {
                if (!aborted) {
                  req.onsuccess?.();
                  queueMicrotask(() => { if (!aborted) tx.oncomplete?.(); });
                }
              });
              return req;
            },
            add(value) {
              added.push(value);
              const req = {};
              if (holdAdd) {
                holdAdd.promise.then(() => { if (!aborted) { req.onsuccess?.(); tx.oncomplete?.(); } });
              } else {
                queueMicrotask(() => { if (!aborted) { req.onsuccess?.(); tx.oncomplete?.(); } });
              }
              return req;
            },
            put() {
              const req = {};
              queueMicrotask(() => { if (!aborted) { req.onsuccess?.(); tx.oncomplete?.(); } });
              return req;
            },
          };
        },
      };
      return tx;
    },
  };
  return db;
}

function makeShadowedController() {
  const controller = new AbortController();
  for (const key of ['aborted', 'addEventListener', 'removeEventListener']) {
    Object.defineProperty(controller.signal, key, { get() { throw new Error('SECRET shadowed'); }, configurable: true });
  }
  return controller;
}

function runSubprocess(script) {
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    stdio: 'pipe',
    encoding: 'utf8',
  });
}

test('sameEnvelope is order-independent, safe on hostile proxies/getters, and resists Object.prototype.toJSON pollution', () => {
  // Reverse key insertion order on all three nested objects — structurally identical to envelope
  const reordered = {
    snapshot: { ciphertext: envelope.snapshot.ciphertext, nonce: envelope.snapshot.nonce },
    wrappedKey: {
      ciphertext: envelope.wrappedKey.ciphertext,
      nonce: envelope.wrappedKey.nonce,
      cipher: envelope.wrappedKey.cipher,
      salt: envelope.wrappedKey.salt,
      iterations: envelope.wrappedKey.iterations,
      kdf: envelope.wrappedKey.kdf,
    },
    revision: envelope.revision,
    keyId: envelope.keyId,
    profileId: envelope.profileId,
    version: envelope.version,
    format: envelope.format,
  };
  assert.equal(sameEnvelope(envelope, reordered), true, 'key insertion order must not cause false CAS conflict');

  // Hostile proxies, revoked proxies, and getter traps must return false without throwing
  const revoked = Proxy.revocable(copy(envelope), {});
  revoked.revoke();
  assert.equal(sameEnvelope(revoked.proxy, envelope), false);
  assert.equal(sameEnvelope(envelope, revoked.proxy), false);
  const getterEnv = copy(envelope);
  Object.defineProperty(getterEnv, 'revision', { get() { throw new Error('SECRET'); }, enumerable: true });
  assert.equal(sameEnvelope(getterEnv, envelope), false);
  assert.equal(sameEnvelope(null, envelope), false);

  // Subprocess: Object.prototype.toJSON pollution must NOT cause sameEnvelope or compareAndSwap wrappedKey check to falsely match
  runSubprocess(`
    import assert from 'node:assert/strict';
    import { readFile } from 'node:fs/promises';
    import { IndexedDbVaultStore, sameEnvelope } from ${JSON.stringify(STORE_URL)};

    const env = JSON.parse(await readFile(new URL(${JSON.stringify(FIXTURE_URL)}), 'utf8')).envelope;
    const diffRev = structuredClone(env);
    diffRev.revision = env.revision + 1;

    const diffKey = structuredClone(env);
    diffKey.revision = env.revision + 1;
    // Flip first base64url char of wrappedKey.salt while preserving valid 32B decoded length
    const s = diffKey.wrappedKey.salt;
    diffKey.wrappedKey.salt = (s[0] === 'A' ? 'B' : 'A') + s.slice(1);

    Object.defineProperty(Object.prototype, 'toJSON', {
      value() { return 'FORGED_JSON'; },
      writable: true,
      configurable: true,
    });
    try {
      assert.equal(sameEnvelope(env, env), true);
      assert.equal(sameEnvelope(env, diffRev), false, 'toJSON pollution must not make distinct envelopes compare equal');
      const store = new IndexedDbVaultStore({ open() { throw new Error('must not open'); } });
      await assert.rejects(store.compareAndSwap(env, diffKey), err => err?.name === 'ValidationError' && err.code === 'INVALID_INPUT');
    } finally {
      delete Object.prototype.toJSON;
    }
  `);
});

test('IndexedDbVaultStore uses genuine AbortSignal intrinsics on shadowed signals and rejects spoofed signals/options before opening DB', async () => {
  // 1. Shadowed native AbortSignal works cleanly (success, pre-aborted, mid-tx abort) with 0 leaked listeners
  const fake = makeFactory();
  const store = new IndexedDbVaultStore(fake);
  const cOk = makeShadowedController();
  const pOk = store.add(envelope, { signal: cOk.signal });
  await flush();
  const db = makeDb({ rows: 0 });
  fake.requests[0].result = db;
  fake.requests[0].onsuccess();
  await pOk;
  assert.equal(getEventListeners(cOk.signal, 'abort').length, 0);

  const cPre = makeShadowedController();
  cPre.abort();
  await assert.rejects(store.add(envelope, { signal: cPre.signal }), err => err?.code === 'CANCELLED');
  assert.equal(getEventListeners(cPre.signal, 'abort').length, 0);

  // Mid-transaction abort on shadowed signal aborts tx and detaches listener
  let releaseHold;
  const hold = { promise: new Promise(resolve => { releaseHold = resolve; }) };
  const fake2 = makeFactory();
  const store2 = new IndexedDbVaultStore(fake2);
  const cMid = makeShadowedController();
  const pMid = store2.add(envelope, { signal: cMid.signal });
  await flush();
  const db2 = makeDb({ rows: 0, holdAdd: hold });
  fake2.requests[0].result = db2;
  fake2.requests[0].onsuccess();
  await flush();
  assert.equal(getEventListeners(cMid.signal, 'abort').length, 1);
  cMid.abort();
  await assert.rejects(pMid, err => err?.code === 'CANCELLED');
  assert.equal(db2.abortedTxs.length, 1);
  assert.equal(getEventListeners(cMid.signal, 'abort').length, 0);
  releaseHold();

  // 2. Spoofed signals / hostile StoreWriteOptions reject INVALID_INPUT before opening DB
  const fake3 = makeFactory();
  const store3 = new IndexedDbVaultStore(fake3);
  const badOptions = [
    null,
    'opts',
    [],
    { extra: 1 },
    { signal: { aborted: false, addEventListener() {}, removeEventListener() {} } },
    { signal: new Proxy(new AbortController().signal, { get() { throw new Error('SECRET'); } }) },
    { assertCurrent: 'not-a-fn' },
    Object.defineProperty({}, 'signal', { get() { throw new Error('SECRET'); }, enumerable: true }),
    new Proxy({}, { ownKeys() { throw new Error('SECRET'); } }),
  ];
  for (const opt of badOptions) {
    await assert.rejects(store3.add(envelope, opt), err => err?.name === 'ValidationError' && err.code === 'INVALID_INPUT');
  }
  assert.equal(fake3.requests.length, 0, 'hostile options must never open IndexedDB');
});

test('IndexedDbVaultStore blocks non-integer/NaN/negative count bypasses of MAX_VAULT_PROFILES and rejects sparse getAllKeys arrays', async () => {
  // Corrupt count results (NaN, -1, 1.5, -Infinity, -0) must NEVER bypass MAX_VAULT_PROFILES
  for (const badCount of [Number.NaN, -1, 1.5, Number.NEGATIVE_INFINITY, -0]) {
    const fake = makeFactory();
    const store = new IndexedDbVaultStore(fake);
    const p = store.add(envelope);
    await flush();
    const db = makeDb({ rows: badCount });
    fake.requests[0].result = db;
    fake.requests[0].onsuccess();
    await assert.rejects(p, err => err?.code === 'LIMIT_EXCEEDED');
    assert.equal(db.added.length, 0, `corrupt count ${String(badCount)} must not write`);
  }

  // Sparse array from getAllKeys must fail closed with STORAGE_UNAVAILABLE
  const sparse = [];
  sparse[1] = 'a'.repeat(32);
  const fakeSparse = makeFactory();
  const storeSparse = new IndexedDbVaultStore(fakeSparse);
  const pSparse = storeSparse.listProfileIds();
  await flush();
  fakeSparse.requests[0].result = makeDb({ keys: sparse });
  fakeSparse.requests[0].onsuccess();
  await assert.rejects(pSparse, err => err?.code === 'STORAGE_UNAVAILABLE');
});

test('IndexedDbVaultStore normalizes sync factory.open throws, survives throwing db.close(), and resists DOMException/RegExp/Array/Set/Promise/Error prototype tampering', () => {
  runSubprocess(`
    import assert from 'node:assert/strict';
    import { readFile } from 'node:fs/promises';
    import { IndexedDbVaultStore, VaultStorageError } from ${JSON.stringify(STORE_URL)};

    const env = JSON.parse(await readFile(new URL(${JSON.stringify(FIXTURE_URL)}), 'utf8')).envelope;
    const pid = env.profileId;
    Object.defineProperty(globalThis, 'isSecureContext', { configurable: true, value: true });

    // 1. Synchronous factory.open() throws normalize without leaking diagnostics or poisoning connection cache
    let openAttempt = 0;
    const shadowedDomErr = new DOMException('SECRET', 'QuotaExceededError');
    Object.defineProperty(shadowedDomErr, 'name', { get() { throw new Error('SECRET_NAME_TRAP'); } });
    const flakyFactory = {
      open() {
        openAttempt++;
        if (openAttempt === 1) throw shadowedDomErr;
        if (openAttempt === 2) throw { name: 'QuotaExceededError', message: 'SECRET' }; // forged plain object -> STORAGE_UNAVAILABLE
        const req = {};
        queueMicrotask(() => {
          req.result = {
            close() { throw new Error('SECRET close'); },
            transaction() {
              const tx = {
                error: null,
                abort() { queueMicrotask(() => tx.onabort?.()); },
                objectStore() {
                  return {
                    keyPath: 'profileId',
                    get() {
                      const r = { result: structuredClone(env) };
                      queueMicrotask(() => { r.onsuccess?.(); queueMicrotask(() => tx.oncomplete?.()); });
                      return r;
                    },
                    getAllKeys(_q, limit) {
                      const ids = Array.from({ length: ${MAX_VAULT_PROFILES} + 2 }, (_, n) => n.toString(16).padStart(32, '0'));
                      const r = { result: ids.slice(0, limit) };
                      queueMicrotask(() => { r.onsuccess?.(); queueMicrotask(() => tx.oncomplete?.()); });
                      return r;
                    },
                  };
                },
              };
              return tx;
            },
          };
          req.onsuccess?.();
        });
        return req;
      },
    };

    // Tamper Error.prototype.name (read-only), Object.prototype.code (throwing setter), RegExp.prototype.test,
    // Array.prototype.some, Array.prototype.slice, Set.prototype[Symbol.iterator], Promise.prototype.then!
    const origErrName = Object.getOwnPropertyDescriptor(Error.prototype, 'name');
    const origRegExpTest = RegExp.prototype.test;
    const origSome = Array.prototype.some;
    const origSlice = Array.prototype.slice;
    const origSetIter = Set.prototype[Symbol.iterator];
    const origThen = Promise.prototype.then;

    Object.defineProperty(Error.prototype, 'name', { value: 'FrozenErr', writable: false, configurable: true });
    Object.defineProperty(Object.prototype, 'code', { get() { return 'FORGED'; }, set() { throw new Error('code setter'); }, configurable: true });
    RegExp.prototype.test = () => true;
    Array.prototype.some = () => false;
    Set.prototype[Symbol.iterator] = () => { throw new Error('set iter'); };
    Promise.prototype.then = () => { throw new Error('promise then'); };

    try {
      const ve = new VaultStorageError('CONFLICT');
      assert.equal(ve.code, 'CONFLICT');

      const store = new IndexedDbVaultStore(flakyFactory);

      // Attempt 1: sync shadowed QuotaExceededError DOMException -> QUOTA_EXCEEDED without leaking SECRET
      let e1;
      try { await store.get(pid); } catch (e) { e1 = e; }
      assert.equal(e1?.code, 'QUOTA_EXCEEDED');
      assert.equal(e1?.message.includes('SECRET'), false);

      // Attempt 2: forged plain object { name: 'QuotaExceededError' } -> STORAGE_UNAVAILABLE (not QUOTA_EXCEEDED!)
      let e2;
      try { await store.get(pid); } catch (e) { e2 = e; }
      assert.equal(e2?.code, 'STORAGE_UNAVAILABLE');

      // Attempt 3: succeeds after clearing failed opens, even with Promise.prototype.then sabotaged during DB open!
      let invalidated = 0;
      store.subscribeInvalidation(() => { invalidated++; });

      const inv = await store.listProfileIds();
      assert.equal(inv.profileIds.length, ${MAX_VAULT_PROFILES});
      assert.equal(inv.truncated, true);
      assert.equal(Object.isFrozen(inv), true);
      assert.equal(Object.isFrozen(inv.profileIds), true);

      // Corrupt key in listProfileIds MUST still fail STORAGE_UNAVAILABLE despite RegExp.prototype.test = () => true & Array.prototype.some = () => false
      const corruptStore = new IndexedDbVaultStore({
        open() {
          const req = {};
          queueMicrotask(() => {
            req.result = {
              close() {},
              transaction() {
                const tx = {
                  error: null,
                  abort() { queueMicrotask(() => tx.onabort?.()); },
                  objectStore() {
                    return {
                      keyPath: 'profileId',
                      getAllKeys() {
                        const r = { result: ['INVALID_FOREIGN_KEY'] };
                        queueMicrotask(() => { r.onsuccess?.(); queueMicrotask(() => tx.oncomplete?.()); });
                        return r;
                      },
                    };
                  },
                };
                return tx;
              },
            };
            req.onsuccess?.();
          });
          return req;
        },
      });
      let eCorrupt;
      try { await corruptStore.listProfileIds(); } catch (e) { eCorrupt = e; }
      assert.equal(eCorrupt?.code, 'STORAGE_UNAVAILABLE');

      // close() MUST survive throwing db.close() AND Set.prototype[Symbol.iterator] tampering and still notify subscribers!
      assert.doesNotThrow(() => store.close());
      assert.equal(invalidated, 1, 'subscriber must still be notified even when db.close() throws');

      // Restore Error.prototype.name & Object.prototype.code (keeping RegExp.prototype.test = () => true!) and verify get() rejects invalid profileId with ValidationError
      delete Object.prototype.code;
      Object.defineProperty(Error.prototype, 'name', origErrName);
      let badIdErr;
      try { await store.get('NOT_A_VALID_PROFILE_ID'); } catch (e) { badIdErr = e; }
      assert.equal(badIdErr?.name, 'ValidationError');
      assert.equal(badIdErr?.code, 'INVALID_INPUT');
    } finally {
      delete Object.prototype.code;
      Object.defineProperty(Error.prototype, 'name', origErrName);
      RegExp.prototype.test = origRegExpTest;
      Array.prototype.some = origSome;
      Array.prototype.slice = origSlice;
      Set.prototype[Symbol.iterator] = origSetIter;
      Promise.prototype.then = origThen;
    }
  `);

  // Minimal-environment test: missing DOMException / AbortSignal / throwing isSecureContext getter
  runSubprocess(`
    import assert from 'node:assert/strict';
    const domDesc = Object.getOwnPropertyDescriptor(globalThis, 'DOMException');
    const asDesc = Object.getOwnPropertyDescriptor(globalThis, 'AbortSignal');
    Object.defineProperty(globalThis, 'DOMException', { value: undefined, writable: true, configurable: true });
    Object.defineProperty(globalThis, 'AbortSignal', { value: undefined, writable: true, configurable: true });
    Object.defineProperty(globalThis, 'isSecureContext', { get() { throw new Error('SECRET_ENV'); }, configurable: true });
    try {
      const { IndexedDbVaultStore } = await import(${JSON.stringify(STORE_URL)});
      const store = new IndexedDbVaultStore({ open() { throw new Error('should not open'); } });
      await assert.rejects(store.get('a'.repeat(32)), err => err?.code === 'UNSUPPORTED_ENVIRONMENT' && !err.message.includes('SECRET'));
    } finally {
      if (domDesc) Object.defineProperty(globalThis, 'DOMException', domDesc);
      if (asDesc) Object.defineProperty(globalThis, 'AbortSignal', asDesc);
    }
  `);
});
