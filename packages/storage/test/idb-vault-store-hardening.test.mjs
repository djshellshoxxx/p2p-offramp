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
      const pendingRequests = [];
      const tx = {
        error: null,
        abort() {
          if (aborted) throw new DOMException('done', 'InvalidStateError');
          aborted = true;
          abortedTxs.push(tx);
          queueMicrotask(() => {
            // W3C IndexedDB 3.0 §5.5: aborting a transaction fires AbortError on pending requests before tx.onabort.
            while (pendingRequests.length > 0) {
              const req = pendingRequests.shift();
              req.error = new DOMException('The transaction was aborted.', 'AbortError');
              req.onerror?.();
            }
            tx.onabort?.();
          });
        },
        objectStore() {
          return {
            keyPath: 'profileId',
            get() {
              const req = { result: existing === undefined ? undefined : copy(existing), error: null };
              pendingRequests.push(req);
              queueMicrotask(() => {
                if (!aborted) {
                  const idx = pendingRequests.indexOf(req);
                  if (idx >= 0) pendingRequests.splice(idx, 1);
                  req.onsuccess?.();
                  queueMicrotask(() => { if (!aborted) tx.oncomplete?.(); });
                }
              });
              return req;
            },
            count() {
              const req = { result: rows, error: null };
              pendingRequests.push(req);
              queueMicrotask(() => {
                if (!aborted) {
                  const idx = pendingRequests.indexOf(req);
                  if (idx >= 0) pendingRequests.splice(idx, 1);
                  req.onsuccess?.();
                }
              });
              return req;
            },
            getAllKeys(_query, limit) {
              const req = { result: Array.isArray(keys) ? keys.slice(0, limit) : keys, error: null };
              pendingRequests.push(req);
              queueMicrotask(() => {
                if (!aborted) {
                  const idx = pendingRequests.indexOf(req);
                  if (idx >= 0) pendingRequests.splice(idx, 1);
                  req.onsuccess?.();
                  queueMicrotask(() => { if (!aborted) tx.oncomplete?.(); });
                }
              });
              return req;
            },
            add(value) {
              added.push(value);
              const req = { error: null };
              pendingRequests.push(req);
              if (holdAdd) {
                holdAdd.promise.then(() => {
                  if (!aborted) {
                    const idx = pendingRequests.indexOf(req);
                    if (idx >= 0) pendingRequests.splice(idx, 1);
                    req.onsuccess?.();
                    tx.oncomplete?.();
                  }
                });
              } else {
                queueMicrotask(() => {
                  if (!aborted) {
                    const idx = pendingRequests.indexOf(req);
                    if (idx >= 0) pendingRequests.splice(idx, 1);
                    req.onsuccess?.();
                    tx.oncomplete?.();
                  }
                });
              }
              return req;
            },
            put() {
              const req = { error: null };
              pendingRequests.push(req);
              queueMicrotask(() => {
                if (!aborted) {
                  const idx = pendingRequests.indexOf(req);
                  if (idx >= 0) pendingRequests.splice(idx, 1);
                  req.onsuccess?.();
                  tx.oncomplete?.();
                }
              });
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

  // Mid-transaction abort on shadowed signal aborts tx (with spec AbortError on pending request) and preserves CANCELLED with 0 leaked listeners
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

    // Prebuild 17 valid IDs before tampering Array.prototype.slice
    const seventeenIds = Array.from({ length: ${MAX_VAULT_PROFILES} + 1 }, (_, n) => n.toString(16).padStart(32, '0'));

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
                      const arr = [];
                      for (let i = 0; i < limit && i < seventeenIds.length; i++) arr[i] = seventeenIds[i];
                      const r = { result: arr };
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
    Array.prototype.slice = () => ['forged'];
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

      // Attempt 3: succeeds after clearing failed opens, even with Promise.prototype.then & Array.prototype.slice sabotaged!
      let invalidated = 0;
      store.subscribeInvalidation(() => { invalidated++; });

      const inv = await store.listProfileIds();
      assert.equal(inv.profileIds.length, ${MAX_VAULT_PROFILES});
      assert.equal(inv.profileIds[0], seventeenIds[0]);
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

test('audit remediation (HIGH-1..5): preserves CANCELLED across AbortError/assertCurrent, aborts failed upgrade tx, refuses unsubmitted oncomplete, blocks thenable leaks, and attaches tx handlers before addEventListener', async () => {
  // HIGH-1b: assertCurrent() aborting signal synchronously during put() must reject CANCELLED (not STORAGE_UNAVAILABLE)
  {
    const fake = makeFactory();
    const store = new IndexedDbVaultStore(fake);
    const ac = new AbortController();
    let calls = 0;
    const p = store.add(envelope, {
      signal: ac.signal,
      assertCurrent() { if (++calls === 3) ac.abort(); },
    });
    await flush();
    const db = makeDb({ rows: 0 });
    const origTx = db.transaction.bind(db);
    db.transaction = (...args) => {
      const tx = origTx(...args);
      const origOs = tx.objectStore.bind(tx);
      tx.objectStore = () => {
        const os = origOs();
        return {
          ...os,
          add() { throw new DOMException('TransactionInactiveError', 'TransactionInactiveError'); },
        };
      };
      return tx;
    };
    fake.requests[0].result = db;
    fake.requests[0].onsuccess();
    await assert.rejects(p, err => err?.code === 'CANCELLED');
    assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
  }

  // HIGH-2: throwing createObjectStore in onupgradeneeded must abort request.transaction AND reject QUOTA_EXCEEDED
  {
    const fake = makeFactory();
    const store = new IndexedDbVaultStore(fake);
    const p = store.get(profileId);
    let upgradeAborted = 0;
    fake.requests[0].transaction = { abort() { upgradeAborted++; } };
    fake.requests[0].result = {
      objectStoreNames: { contains() { return false; } },
      createObjectStore() { throw new DOMException('SECRET quota', 'QuotaExceededError'); },
    };
    fake.requests[0].onupgradeneeded();
    assert.equal(upgradeAborted, 1, 'onupgradeneeded failure must explicitly abort the versionchange transaction');
    await assert.rejects(p, err => err?.code === 'QUOTA_EXCEEDED' && !err.message.includes('SECRET'));
  }

  // HIGH-3: unsubmitted writes (LIMIT_EXCEEDED, CONFLICT, sync add throw) must NEVER resolve on tx.oncomplete when tx.abort() throws InvalidStateError
  {
    const makeAutoCommitOnAbortThrowDb = ({ rows = 0, existing = envelope, syncAddError = null, onAddSubmitted = null } = {}) => ({
      close() {},
      transaction() {
        const tx = {
          error: null,
          abort() { throw new DOMException('already finished', 'InvalidStateError'); },
          objectStore() {
            return {
              keyPath: 'profileId',
              get() {
                const req = { result: existing === null ? undefined : copy(existing) };
                queueMicrotask(() => { req.onsuccess?.(); queueMicrotask(() => tx.oncomplete?.()); });
                return req;
              },
              count() {
                const req = { result: rows };
                queueMicrotask(() => { req.onsuccess?.(); queueMicrotask(() => tx.oncomplete?.()); });
                return req;
              },
              add() {
                if (syncAddError) throw syncAddError;
                const req = {};
                queueMicrotask(() => {
                  onAddSubmitted?.();
                  req.onsuccess?.();
                  tx.oncomplete?.();
                });
                return req;
              },
              put() {
                const req = {};
                queueMicrotask(() => { req.onsuccess?.(); tx.oncomplete?.(); });
                return req;
              },
            };
          },
        };
        return tx;
      },
    });

    // Limit exceeded + abort throws + oncomplete fires -> MUST reject LIMIT_EXCEEDED
    const f1 = makeFactory(); const s1 = new IndexedDbVaultStore(f1);
    const p1 = s1.add(envelope); await flush();
    f1.requests[0].result = makeAutoCommitOnAbortThrowDb({ rows: MAX_VAULT_PROFILES });
    f1.requests[0].onsuccess();
    await assert.rejects(p1, err => err?.code === 'LIMIT_EXCEEDED');

    // Conflict (missing row) + abort throws + oncomplete fires -> MUST reject CONFLICT
    const f2 = makeFactory(); const s2 = new IndexedDbVaultStore(f2);
    const p2 = s2.compareAndSwap(envelope, { ...copy(envelope), revision: envelope.revision + 1 }); await flush();
    f2.requests[0].result = makeAutoCommitOnAbortThrowDb({ existing: null });
    f2.requests[0].onsuccess();
    await assert.rejects(p2, err => err?.code === 'CONFLICT');

    // Sync QuotaExceededError in add() + abort throws + oncomplete fires -> MUST reject QUOTA_EXCEEDED
    const f3 = makeFactory(); const s3 = new IndexedDbVaultStore(f3);
    const p3 = s3.add(envelope); await flush();
    f3.requests[0].result = makeAutoCommitOnAbortThrowDb({ syncAddError: new DOMException('SECRET', 'QuotaExceededError') });
    f3.requests[0].onsuccess();
    await assert.rejects(p3, err => err?.code === 'QUOTA_EXCEEDED' && !err.message.includes('SECRET'));

    // G12 preservation: a genuinely SUBMITTED write that commits despite late abort() throwing InvalidStateError MUST still resolve!
    const f4 = makeFactory(); const s4 = new IndexedDbVaultStore(f4);
    const ac4 = new AbortController();
    const p4 = s4.add(envelope, { signal: ac4.signal }); await flush();
    f4.requests[0].result = makeAutoCommitOnAbortThrowDb({ rows: 0, onAddSubmitted: () => ac4.abort() });
    f4.requests[0].onsuccess();
    await p4;
    assert.equal(getEventListeners(ac4.signal, 'abort').length, 0);
  }

  // HIGH-4: raw IDB thenable / revoked Proxy results must NEVER trigger Promise assimilation or leak raw errors
  {
    const thenable = { get then() { throw new Error('SECRET_THENABLE_LEAK'); } };
    const revoked = Proxy.revocable([], {});
    revoked.revoke();
    const makeRawResultDb = rawVal => ({
      close() {},
      transaction() {
        const tx = {
          error: null,
          abort() { queueMicrotask(() => tx.onabort?.()); },
          objectStore() {
            return {
              keyPath: 'profileId',
              get() { const r = { result: rawVal }; queueMicrotask(() => { r.onsuccess?.(); queueMicrotask(() => tx.oncomplete?.()); }); return r; },
              getAllKeys() { const r = { result: rawVal }; queueMicrotask(() => { r.onsuccess?.(); queueMicrotask(() => tx.oncomplete?.()); }); return r; },
            };
          },
        };
        return tx;
      },
    });
    for (const rawVal of [thenable, revoked.proxy]) {
      const f = makeFactory(); const s = new IndexedDbVaultStore(f);
      const pg = s.get(profileId); await flush();
      f.requests[0].result = makeRawResultDb(rawVal); f.requests[0].onsuccess();
      await assert.rejects(pg, err => err?.name === 'ValidationError' && !err.message.includes('SECRET'));

      const f2 = makeFactory(); const s2 = new IndexedDbVaultStore(f2);
      const pl = s2.listProfileIds(); await flush();
      f2.requests[0].result = makeRawResultDb(rawVal); f2.requests[0].onsuccess();
      await assert.rejects(pl, err => err?.code === 'STORAGE_UNAVAILABLE' && !err.message.includes('SECRET'));
    }
  }

  // HIGH-5: if captured EventTarget.prototype.addEventListener throws, tx.onabort is already attached so write rejects CANCELLED without hanging
  runSubprocess(`
    import assert from 'node:assert/strict';
    import { readFile } from 'node:fs/promises';
    Object.defineProperty(globalThis, 'isSecureContext', { configurable: true, value: true });
    const origAdd = EventTarget.prototype.addEventListener;
    EventTarget.prototype.addEventListener = function() { throw new Error('addEventListener boom'); };
    try {
      const { IndexedDbVaultStore } = await import(${JSON.stringify(STORE_URL)});
      const env = JSON.parse(await readFile(new URL(${JSON.stringify(FIXTURE_URL)}), 'utf8')).envelope;
      let onabortWasSet = false;
      const factory = {
        open() {
          const req = {};
          queueMicrotask(() => {
            req.result = {
              close() {},
              transaction() {
                const tx = {
                  error: null,
                  abort() {
                    onabortWasSet = typeof tx.onabort === 'function';
                    queueMicrotask(() => tx.onabort?.());
                  },
                  objectStore() { return { keyPath: 'profileId' }; },
                };
                return tx;
              },
            };
            req.onsuccess?.();
          });
          return req;
        },
      };
      const store = new IndexedDbVaultStore(factory);
      const ac = new AbortController();
      await assert.rejects(store.add(env, { signal: ac.signal }), err => err?.code === 'CANCELLED');
      assert.equal(onabortWasSet, true, 'tx.onabort must be attached before addEventListener so tx.abort() settles cleanly');
    } finally {
      EventTarget.prototype.addEventListener = origAdd;
    }
  `);
});

test('audit remediation (MEDIUM-1..4): rejects NaN/-0/non-int in sameEnvelope, non-plain/extra-key getAllKeys, survives double onsuccess / null db / throwing IDB error & result getters', async () => {
  // MEDIUM-1 + MEDIUM-R2-1: sameEnvelope rejects NaN, +/-Infinity, fractional, negative, -0 (both symmetric pairs), extra keys, and non-enumerable properties
  for (const badNum of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1.5, -1, -0]) {
    assert.equal(sameEnvelope({ ...copy(envelope), revision: badNum }, { ...copy(envelope), revision: badNum }), false, `revision ${String(badNum)}`);
    assert.equal(sameEnvelope({ ...copy(envelope), version: badNum }, { ...copy(envelope), version: badNum }), false, `version ${String(badNum)}`);
    const a = copy(envelope); a.wrappedKey.iterations = badNum;
    const b = copy(envelope); b.wrappedKey.iterations = badNum;
    assert.equal(sameEnvelope(a, b), false, `iterations ${String(badNum)}`);
  }
  // Symmetric (0, -0) and (-0, 0) checks across revision, version, and wrappedKey.iterations
  {
    const revZero = { ...copy(envelope), revision: 0 };
    const revNegZero = { ...copy(envelope), revision: -0 };
    assert.equal(sameEnvelope(revZero, revNegZero), false, 'sameEnvelope(0, -0) revision must be false');
    assert.equal(sameEnvelope(revNegZero, revZero), false, 'sameEnvelope(-0, 0) revision must be false');
    const verZero = { ...copy(envelope), version: 0 };
    const verNegZero = { ...copy(envelope), version: -0 };
    assert.equal(sameEnvelope(verZero, verNegZero), false, 'sameEnvelope(0, -0) version must be false');
    assert.equal(sameEnvelope(verNegZero, verZero), false, 'sameEnvelope(-0, 0) version must be false');
    const itZero = copy(envelope); itZero.wrappedKey.iterations = 0;
    const itNegZero = copy(envelope); itNegZero.wrappedKey.iterations = -0;
    assert.equal(sameEnvelope(itZero, itNegZero), false, 'sameEnvelope(0, -0) iterations must be false');
    assert.equal(sameEnvelope(itNegZero, itZero), false, 'sameEnvelope(-0, 0) iterations must be false');

    // compareAndSwap with expected.revision = -0 against stored revision = 0 must reject with CONFLICT without calling put()
    let putCalled = 0;
    const fCas = makeFactory();
    const sCas = new IndexedDbVaultStore(fCas);
    const pCas = sCas.compareAndSwap(revNegZero, { ...copy(envelope), revision: 1 });
    await flush();
    fCas.requests[0].result = {
      close() {},
      transaction() {
        const tx = {
          error: null,
          abort() { queueMicrotask(() => tx.onabort?.()); },
          objectStore() {
            return {
              keyPath: 'profileId',
              get() {
                const r = { result: copy(revZero), error: null };
                queueMicrotask(() => r.onsuccess?.());
                return r;
              },
              put() {
                putCalled++;
                const r = { error: null };
                queueMicrotask(() => { r.onsuccess?.(); tx.oncomplete?.(); });
                return r;
              },
            };
          },
        };
        return tx;
      },
    };
    fCas.requests[0].onsuccess();
    await assert.rejects(pCas, err => err?.code === 'CONFLICT');
    assert.equal(putCalled, 0, 'compareAndSwap with expected.revision = -0 must not call put()');
  }
  assert.equal(sameEnvelope({ ...copy(envelope), extra: 1 }, { ...copy(envelope), extra: 1 }), false);
  const nonEnum = copy(envelope);
  Object.defineProperty(nonEnum, 'revision', { value: envelope.revision, enumerable: false, configurable: true, writable: true });
  assert.equal(sameEnvelope(nonEnum, envelope), false);

  // MEDIUM-2: listProfileIds rejects non-plain Array prototypes and extra own string/symbol/getter keys
  class SubArray extends Array {}
  const extraString = [profileId]; extraString.extra = 'x';
  const extraSymbol = [profileId]; extraSymbol[Symbol('x')] = 1;
  const extraGetter = [profileId]; Object.defineProperty(extraGetter, 'evil', { get() { throw new Error('SECRET'); }, enumerable: true });
  const subArr = new SubArray(profileId);
  const nullProtoArr = Object.setPrototypeOf([profileId], null);
  for (const badKeys of [extraString, extraSymbol, extraGetter, subArr, nullProtoArr]) {
    const f = makeFactory(); const s = new IndexedDbVaultStore(f);
    const p = s.listProfileIds(); await flush();
    f.requests[0].result = {
      close() {},
      transaction() {
        const tx = {
          error: null,
          abort() { queueMicrotask(() => tx.onabort?.()); },
          objectStore() {
            return {
              keyPath: 'profileId',
              getAllKeys() { const r = { result: badKeys }; queueMicrotask(() => { r.onsuccess?.(); queueMicrotask(() => tx.oncomplete?.()); }); return r; },
            };
          },
        };
        return tx;
      },
    };
    f.requests[0].onsuccess();
    await assert.rejects(p, err => err?.code === 'STORAGE_UNAVAILABLE');
  }

  // MEDIUM-3: double-firing openReq.onsuccess() preserves live DB; null openReq.result fails cleanly without poisoning #connection
  {
    const f = makeFactory(); const s = new IndexedDbVaultStore(f);
    let invalidated = 0;
    s.subscribeInvalidation(() => { invalidated++; });
    // First attempt: null db result -> fails STORAGE_UNAVAILABLE without throwing synchronously
    const pNull = s.get(profileId);
    f.requests[0].result = null;
    assert.doesNotThrow(() => f.requests[0].onsuccess());
    await assert.rejects(pNull, err => err?.code === 'STORAGE_UNAVAILABLE');
    // Second attempt succeeds and double-firing onsuccess does NOT close live DB or invalidate
    const pOk = s.get(profileId); await flush();
    assert.equal(f.requests.length, 2);
    const liveDb = makeDb();
    f.requests[1].result = liveDb;
    f.requests[1].onsuccess();
    await pOk;
    assert.doesNotThrow(() => f.requests[1].onsuccess());
    assert.equal(liveDb.closes, 0, 'duplicate onsuccess must not close the active DB');
    assert.equal(invalidated, 0, 'duplicate onsuccess must not invalidate subscribers');
    s.close();
  }

  // MEDIUM-4: throwing openReq.error, throwing request.result in get(), and throwing tx.error in tx.onabort() fail cleanly without hanging or returning NOT_FOUND
  {
    const f1 = makeFactory(); const s1 = new IndexedDbVaultStore(f1);
    const p1 = s1.get(profileId);
    Object.defineProperty(f1.requests[0], 'error', { get() { throw new Error('SECRET_REQ_ERR'); } });
    assert.doesNotThrow(() => f1.requests[0].onerror());
    await assert.rejects(p1, err => err?.code === 'STORAGE_UNAVAILABLE' && !err.message.includes('SECRET'));

    // Throwing request.result in get() must reject STORAGE_UNAVAILABLE (NEVER resolve undefined / NOT_FOUND!)
    const f2 = makeFactory(); const s2 = new IndexedDbVaultStore(f2);
    const p2 = s2.get(profileId); await flush();
    f2.requests[0].result = {
      close() {},
      transaction() {
        const tx = {
          error: null,
          abort() { queueMicrotask(() => tx.onabort?.()); },
          objectStore() {
            return {
              keyPath: 'profileId',
              get() {
                const r = {};
                Object.defineProperty(r, 'result', { get() { throw new Error('SECRET_RESULT_ERR'); } });
                queueMicrotask(() => { r.onsuccess?.(); queueMicrotask(() => tx.oncomplete?.()); });
                return r;
              },
            };
          },
        };
        return tx;
      },
    };
    f2.requests[0].onsuccess();
    await assert.rejects(p2, err => err?.code === 'STORAGE_UNAVAILABLE' && !err.message.includes('SECRET'));

    // Throwing tx.error during tx.onabort in write() still rejects cleanly and detaches AbortSignal listener
    const f3 = makeFactory(); const s3 = new IndexedDbVaultStore(f3);
    const ac3 = new AbortController();
    const p3 = s3.add(envelope, { signal: ac3.signal }); await flush();
    f3.requests[0].result = {
      close() {},
      transaction() {
        const tx = {
          abort() { queueMicrotask(() => tx.onabort?.()); },
          objectStore() {
            return {
              keyPath: 'profileId',
              count() {
                const r = { result: 0 };
                queueMicrotask(() => tx.onabort?.());
                return r;
              },
            };
          },
        };
        Object.defineProperty(tx, 'error', { get() { throw new Error('SECRET_TX_ERR'); } });
        return tx;
      },
    };
    f3.requests[0].onsuccess();
    await assert.rejects(p3, err => err?.code === 'STORAGE_UNAVAILABLE' && !err.message.includes('SECRET'));
    assert.equal(getEventListeners(ac3.signal, 'abort').length, 0);
  }
});
