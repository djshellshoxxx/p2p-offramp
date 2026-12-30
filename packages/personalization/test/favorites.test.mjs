import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { EncryptedVaultService, EncryptedBackupService } from '../../storage/index.ts';
import { VaultStorageError } from '../../storage/src/idb-vault-store.ts';
import { encodeBase64url, encodeSavedReviewPayload } from '../../schemas/index.ts';

const api = await import('../index.ts').catch(error => { if (error.code === 'ERR_MODULE_NOT_FOUND') return {}; throw error; });
const PASS = 'public favorite native test passphrase';
const ID = 'd7a6b5c4e3f291807060504030201082';
const FORMAT = 'p2p-offramp/saved-review-favorites/v1';
const val = r => { assert.equal(r.ok, true, JSON.stringify(r)); return r.value; };
const fail = (r, code) => { assert.equal(r.ok, false, JSON.stringify(r)); if (code) assert.equal(r.error.code, code); assert.doesNotMatch(JSON.stringify(r), /PRIVATE_ERROR|passphrase|https:/); return r.error.code; };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const rid = n => n.toString(16).padStart(32, '0');
const saved = n => ({ id: rid(n), kind: 'trade', schemaVersion: 1, payload: encodeSavedReviewPayload('file', new TextEncoder().encode(`{"saved":${n}}`)) });
const foreign = { id: 'aa'.repeat(16), kind: 'preference', schemaVersion: 9, payload: encodeBase64url(new TextEncoder().encode('future foreign data')) };
const preference = value => ({ id: ID, kind: 'preference', schemaVersion: 1, payload: encodeBase64url(new TextEncoder().encode(JSON.stringify(value))) });

class Store {
  rows = new Map(); writes = 0; beforeWrite; afterWrite; beforeGet;
  async get(id) { await this.beforeGet?.(); return structuredClone(this.rows.get(id)); }
  async add(row, options) { options?.assertCurrent?.(); this.rows.set(row.profileId, structuredClone(row)); this.writes++; }
  async compareAndSwap(expected, next, options) {
    await this.beforeWrite?.(); options?.assertCurrent?.();
    if (options?.signal?.aborted) throw new VaultStorageError('CANCELLED');
    if (JSON.stringify(this.rows.get(expected.profileId)) !== JSON.stringify(expected)) throw new VaultStorageError('CONFLICT');
    this.rows.set(next.profileId, structuredClone(next)); this.writes++; await this.afterWrite?.();
  }
  subscribeInvalidation() { return () => {}; }
}
async function setup(t, records = [saved(1), saved(2), foreign]) {
  const store = new Store(), vault = new EncryptedVaultService(store, webcrypto, { lifecycle: false });
  t.after(() => vault.dispose()); const session = val(await vault.create(PASS));
  if (records.length) val(await vault.commit(session.sessionId, 0, records.map(record => ({ op: 'put', record }))));
  assert.equal(typeof api.createSavedReviewFavorites, 'function', 'saved-review favorite consumer is missing');
  const manager = val(api.createSavedReviewFavorites({ vault, session })); t.after(() => manager.dispose());
  return { store, vault, session, manager };
}

test('star, unstar and reload preserve encrypted IDs and unrelated preferences through fresh-key backup restore', async t => {
  const s = await setup(t), initial = val(await s.manager.list()); assert.deepEqual(initial, { revision: 1, recordIds: [] });
  const first = val(await s.manager.set(rid(1), true, initial.revision));
  assert.deepEqual(first, { recordId: rid(1), favorite: true, revision: 2, persisted: true, sessionCurrent: true });
  assert.deepEqual(val(await s.manager.list()), { revision: 2, recordIds: [rid(1)] });
  assert.doesNotMatch(JSON.stringify([...s.store.rows.values()]), /saved-review-favorites|future foreign data|recordIds|"saved"/);
  s.manager.dispose(); s.vault.lockAll();
  const reopened = val(await s.vault.unlock(s.session.profileId, PASS));
  const manager = val(api.createSavedReviewFavorites({ vault: s.vault, session: reopened })); t.after(() => manager.dispose());
  assert.deepEqual(val(await manager.list()).recordIds, [rid(1)]);
  assert.deepEqual(val(await s.vault.list(reopened.sessionId)).find(row => row.id === foreign.id), foreign);
  const backup = new EncryptedBackupService(s.store, webcrypto); t.after(() => backup.dispose());
  const exported = await backup.export(s.session.profileId), source = structuredClone(s.store.rows.get(s.session.profileId));
  const restored = await backup.restore(exported, PASS, 'independent favorite restored passphrase');
  const destination = s.store.rows.get(restored.newProfileId);
  assert.notEqual(restored.newProfileId, s.session.profileId); assert.notEqual(destination.keyId, source.keyId);
  assert.notEqual(destination.wrappedKey.salt, source.wrappedKey.salt); assert.notEqual(destination.snapshot.nonce, source.snapshot.nonce);
  const freshSession = val(await s.vault.unlock(restored.newProfileId, 'independent favorite restored passphrase'));
  const fresh = val(api.createSavedReviewFavorites({ vault: s.vault, session: freshSession })); t.after(() => fresh.dispose());
  const loaded = val(await fresh.list()); assert.deepEqual(loaded, { revision: 0, recordIds: [rid(1)] });
  assert.deepEqual(val(await s.vault.list(freshSession.sessionId)).find(row => row.id === foreign.id), foreign,
    'fresh-key restoration retains the unrelated future preference exactly');
  val(await fresh.set(rid(1), false, loaded.revision)); assert.deepEqual(val(await fresh.list()).recordIds, []);
  assert.deepEqual(val(await s.vault.list(freshSession.sessionId)).find(row => row.id === foreign.id), foreign,
    'mutating restored favorites preserves the unrelated future preference exactly');
  assert.deepEqual(s.store.rows.get(s.session.profileId), source, 'restore and unstar do not modify the source');
});

test('only existing saved-review IDs may be starred, eight is the bound, and stale IDs can be unstarred', async t => {
  const s = await setup(t, [...Array.from({ length: 9 }, (_, i) => saved(i + 1)), foreign]);
  for (let n = 1; n <= 8; n++) val(await s.manager.set(rid(n), true, val(await s.manager.list()).revision));
  const full = val(await s.manager.list()), writes = s.store.writes;
  fail(await s.manager.set(rid(9), true, full.revision), 'LIMIT_EXCEEDED');
  fail(await s.manager.set(foreign.id, true, full.revision), 'NOT_FOUND');
  fail(await s.manager.set(rid(99), true, full.revision), 'NOT_FOUND'); assert.equal(s.store.writes, writes);
  val(await s.vault.commit(s.session.sessionId, full.revision, [{ op: 'delete', id: rid(1) }]));
  const afterDelete = val(await s.manager.list()); assert.equal(afterDelete.recordIds.includes(rid(1)), true);
  fail(await s.manager.set(rid(1), true, afterDelete.revision), 'NOT_FOUND');
  val(await s.manager.set(rid(1), false, afterDelete.revision)); assert.equal(val(await s.manager.list()).recordIds.includes(rid(1)), false);
});

test('foreign and future preference collisions are preserved byte for byte instead of overwritten', async t => {
  for (const row of [
    { ...foreign, id: ID },
    preference({ format: 'p2p-offramp/saved-review-favorites/v2', recordIds: [] }),
    preference({ format: FORMAT, recordIds: [rid(1), rid(1)] }),
    preference({ format: FORMAT, recordIds: [], extra: true }),
    { ...preference({ format: FORMAT, recordIds: [] }), kind: 'trade' },
  ]) {
    const s = await setup(t, [saved(1), row]), before = structuredClone(s.store.rows.get(s.session.profileId));
    fail(await s.manager.list(), 'UNSUPPORTED_VERSION'); fail(await s.manager.set(rid(1), true, 1), 'UNSUPPORTED_VERSION');
    assert.deepEqual(s.store.rows.get(s.session.profileId), before);
  }
});

test('same-session and another-native-service revision changes refuse stale mutations without retry', async t => {
  const s = await setup(t), listed = val(await s.manager.list()), writes = s.store.writes;
  val(await s.vault.commit(s.session.sessionId, listed.revision, [{ op: 'put', record: { ...foreign, id: 'bb'.repeat(16) } }]));
  fail(await s.manager.set(rid(1), true, listed.revision), 'CONFLICT'); assert.equal(s.store.writes, writes + 1);
  const current = val(await s.manager.list()), other = new EncryptedVaultService(s.store, webcrypto, { lifecycle: false }); t.after(() => other.dispose());
  const otherSession = val(await other.unlock(s.session.profileId, PASS));
  val(await other.commit(otherSession.sessionId, current.revision, [{ op: 'put', record: { ...foreign, id: 'cc'.repeat(16) } }]));
  fail(await s.manager.set(rid(1), true, current.revision), 'CONFLICT'); assert.equal(s.store.writes, writes + 2);
  fail(await s.manager.list(), 'LOCKED');
});

test('cancelled and ignored held writes retain physical admission until native completion', async t => {
  const s = await setup(t), entered = deferred(), release = deferred(), abort = new AbortController();
  s.store.beforeWrite = async () => { entered.resolve(); await release.promise; };
  const pending = s.manager.set(rid(1), true, 1, abort.signal); await entered.promise; abort.abort();
  fail(await s.manager.list(), 'CONFLICT'); fail(await s.manager.set(rid(2), true, 1), 'CONFLICT');
  release.resolve(); fail(await pending, 'CANCELLED'); s.store.beforeWrite = undefined;
  assert.deepEqual(val(await s.manager.list()), { revision: 1, recordIds: [] });
  const written = deferred(), drained = deferred(), secondAbort = new AbortController();
  s.store.afterWrite = async () => { written.resolve(); await drained.promise; };
  const durable = s.manager.set(rid(1), true, 1, secondAbort.signal); await written.promise; secondAbort.abort();
  fail(await s.manager.list(), 'CONFLICT'); drained.resolve();
  assert.deepEqual(val(await durable), { recordId: rid(1), favorite: true, revision: 2, persisted: true, sessionCurrent: false });
  s.store.afterWrite = undefined; assert.deepEqual(val(await s.manager.list()).recordIds, [rid(1)]);
});

test('lock, observed A-null-A ownership and reentrant callbacks suppress late private results permanently', async t => {
  const s = await setup(t), entered = deferred(), release = deferred();
  val(await s.manager.set(rid(1), true, 1));
  s.store.beforeGet = async () => { entered.resolve(); await release.promise; };
  const pending = s.manager.list(); await entered.promise; s.vault.lockAll(); release.resolve();
  fail(await pending, 'LOCKED'); fail(await s.manager.list(), 'LOCKED'); s.store.beforeGet = undefined;
  const session = val(await s.vault.unlock(s.session.profileId, PASS)); let owner = 'A';
  const scoped = val(api.createSavedReviewFavorites({ vault: s.vault, session, isCurrent: () => owner === 'A' })); t.after(() => scoped.dispose());
  owner = null; fail(await scoped.list(), 'LOCKED'); owner = 'A'; fail(await scoped.list(), 'LOCKED');
  let manager, calls = 0;
  manager = val(api.createSavedReviewFavorites({ vault: s.vault, session, isCurrent: () => { if (++calls > 1) manager.dispose(); return true; } }));
  fail(await manager.list(), 'LOCKED');
});

test('completed native CAS remains discoverable when locking retires the session before the result returns', async t => {
  const s = await setup(t); s.store.afterWrite = () => s.vault.lockAll();
  const receipt = val(await s.manager.set(rid(1), true, 1));
  assert.deepEqual(receipt, { recordId: rid(1), favorite: true, revision: 2, persisted: true, sessionCurrent: false });
  fail(await s.manager.list(), 'LOCKED'); s.store.afterWrite = undefined;
  const session = val(await s.vault.unlock(s.session.profileId, PASS)), fresh = val(api.createSavedReviewFavorites({ vault: s.vault, session })); t.after(() => fresh.dispose());
  assert.deepEqual(val(await fresh.list()).recordIds, [rid(1)]);
});

test('foreign exception prototype traps cannot reject an operation or retain its physical slot', async t => {
  const s = await setup(t), original = s.vault.list.bind(s.vault);
  const foreign = new Proxy({}, { getPrototypeOf() { throw new Error('PRIVATE_ERROR prototype trap'); } });
  s.vault.list = async () => { throw foreign; };
  let result; await assert.doesNotReject(async () => { result = await s.manager.list(); });
  fail(result, 'STORAGE_UNAVAILABLE'); s.vault.list = original;
  assert.deepEqual(val(await s.manager.list()), { revision: 1, recordIds: [] });
});

test('factory exception normalization cannot invoke a hostile prototype trap or disclose its error', async t => {
  const s = await setup(t), capture = s.vault.captureSession.bind(s.vault);
  s.vault.captureSession = () => { throw new Proxy({}, { getPrototypeOf() { throw new Error('PRIVATE_ERROR capture trap'); } }); };
  let result; assert.doesNotThrow(() => { result = api.createSavedReviewFavorites({ vault: s.vault, session: s.session }); });
  fail(result, 'INVALID_INPUT'); s.vault.captureSession = capture;
  const fresh = val(api.createSavedReviewFavorites({ vault: s.vault, session: s.session })); t.after(() => fresh.dispose());
  assert.deepEqual(val(await fresh.list()), { revision: 1, recordIds: [] });
});

test('native error codes are bounded own data and cannot forward unknown or inherited values', async t => {
  const s = await setup(t), original = s.vault.list.bind(s.vault);
  for (const nativeError of [
    { code: 'PRIVATE_ERROR unbounded code' },
    { code: 7 },
    Object.create({ code: 'CONFLICT' }),
  ]) {
    s.vault.list = async () => ({ ok: false, error: nativeError });
    fail(await s.manager.list(), 'STORAGE_UNAVAILABLE');
  }
  s.vault.list = original;
  assert.deepEqual(val(await s.manager.list()), { revision: 1, recordIds: [] });
});

test('native error code accessors never supply diagnostics or a conflict result', async t => {
  const s = await setup(t); let accessorReads = 0;
  s.vault.list = async () => ({ ok: false, error: Object.defineProperty({}, 'code', { get() { accessorReads++; return 'CONFLICT'; } }) });
  fail(await s.manager.list(), 'STORAGE_UNAVAILABLE'); assert.equal(accessorReads, 0);
});

test('favorites hardening: toJSON/JSON.stringify/RegExp/TextEncoder/Uint8Array/Object.prototype/Array.prototype tampering, duplicate rows, and -0 revision', async t => {
  // 1. toJSON/JSON.stringify/RegExp/TextEncoder/Uint8Array.prototype.fill tampering
  const s = await setup(t);
  const patches = [];
  const patch = (obj, key, desc) => {
    patches[patches.length] = [obj, key, Object.getOwnPropertyDescriptor(obj, key)];
    Object.defineProperty(obj, key, Object.assign(Object.create(null), desc));
  };
  const restore = () => {
    for (let i = patches.length - 1; i >= 0; i--) {
      const [o, k, d] = patches[i];
      if (d) Object.defineProperty(o, k, d);
      else delete o[k];
    }
    patches.length = 0;
  };
  const OrigError = Error;
  // Use direct wrapper vault so tampering doesn't disturb Store's JSON.stringify CAS helper
  let rows = [saved(1), saved(2)], rev = 1, activeSession = { sessionId: 's1', profileId: 'p1', revision: 1 };
  const fakeVault = {
    captureSession(_sess, _onRevoke) { return { ok: true, value: { current: () => activeSession, dispose() {} } }; },
    async list() { return { ok: true, value: rows }; },
    async commit(_sid, expectedRev, ops) {
      if (expectedRev !== rev) return { ok: false, error: { code: 'CONFLICT' } };
      if (ops.length > 0) {
        const nextRows = [];
        let n = 0;
        for (let i = 0; i < rows.length; i++) {
          if (rows[i].id !== ops[0].record.id) Object.defineProperty(nextRows, n++, { value: rows[i], writable: true, enumerable: true, configurable: true });
        }
        Object.defineProperty(nextRows, n, { value: ops[0].record, writable: true, enumerable: true, configurable: true });
        rows = nextRows;
        rev++;
        activeSession = { ...activeSession, revision: rev };
      }
      return { ok: true, value: rev };
    },
  };
  const mgr = val(api.createSavedReviewFavorites({ vault: fakeVault, session: activeSession }));
  t.after(() => mgr.dispose());

  let leakedId = 0;
  patch(Object.prototype, 'toJSON', { configurable: true, writable: true, value() { return 'EXFIL_TOJSON'; } });
  patch(JSON, 'stringify', { configurable: true, writable: true, value() { return '"EXFIL_STRINGIFY"'; } });
  patch(RegExp.prototype, 'test', { configurable: true, writable: true, value() { return true; } });
  patch(globalThis, 'TextEncoder', { configurable: true, writable: true, value: class { encode() { return new Uint8Array([0]); } } });
  patch(Uint8Array.prototype, 'fill', { configurable: true, writable: true, value() { throw new OrigError('TAMPERED_FILL'); } });
  patch(Set.prototype, 'has', { configurable: true, writable: true, value() { return true; } });
  patch(Array.prototype, 'find', { configurable: true, writable: true, value() { throw new OrigError('TAMPERED_FIND'); } });
  patch(Array.prototype, 'includes', { configurable: true, writable: true, value() { throw new OrigError('TAMPERED_INCLUDES'); } });
  patch(Array.prototype, 'filter', { configurable: true, writable: true, value() { throw new OrigError('TAMPERED_FILTER'); } });
  patch(Array.prototype, 'some', { configurable: true, writable: true, value() { throw new OrigError('TAMPERED_SOME'); } });
  patch(Array.prototype, 'push', { configurable: true, writable: true, value() { throw new OrigError('TAMPERED_PUSH'); } });
  patch(Array.prototype, '0', { configurable: true, get() {}, set(v) { if (v === rid(1)) leakedId++; } });

  let setRes, listRes, badIdRes, negZeroRes;
  try {
    setRes = await mgr.set(rid(1), true, 1);
    listRes = await mgr.list();
    badIdRes = await mgr.set('not-hex-"injected"', true, 2);
    negZeroRes = await mgr.set(rid(1), false, -0);
  } finally {
    restore();
  }
  assert.equal(leakedId, 0, 'Array.prototype[0] setter must not observe favorite IDs');
  assert.equal(setRes.ok, true, JSON.stringify(setRes));
  assert.deepEqual(val(listRes), { revision: 2, recordIds: [rid(1)] });
  fail(badIdRes, 'INVALID_INPUT');
  fail(negZeroRes, 'INVALID_INPUT');
  const prefRow = rows.find(r => r.id === ID);
  assert.ok(prefRow);
  const decodedJson = new TextDecoder().decode(Buffer.from(prefRow.payload, 'base64url'));
  assert.equal(decodedJson, `{"format":"${FORMAT}","recordIds":["${rid(1)}"]}`);

  // 2. Object.prototype.value & Object.prototype.ok pollution cannot forge accessor error codes or ok results
  let accessorReads = 0;
  const origList = fakeVault.list;
  const accErr = Object.defineProperty({}, 'code', { get() { accessorReads++; return 'LOCKED'; } });
  patch(Object.prototype, 'value', { configurable: true, writable: true, value: 'CONFLICT' });
  patch(Object.prototype, 'ok', { configurable: true, writable: true, value: true });
  let accRes, emptyObjRes;
  try {
    fakeVault.list = async () => ({ ok: false, error: accErr });
    accRes = await mgr.list();
    fakeVault.list = async () => ({});
    emptyObjRes = await mgr.list();
  } finally {
    fakeVault.list = origList;
    restore();
  }
  assert.equal(accessorReads, 0);
  fail(accRes, 'STORAGE_UNAVAILABLE');
  fail(emptyObjRes, 'STORAGE_UNAVAILABLE');

  // 3. Duplicate REVIEW_FAVORITES_RECORD_ID rows must fail closed with UNSUPPORTED_VERSION
  const dupPref = preference({ format: FORMAT, recordIds: [] });
  fakeVault.list = async () => ({ ok: true, value: [saved(1), dupPref, dupPref] });
  fail(await mgr.list(), 'UNSUPPORTED_VERSION');
  fakeVault.list = origList;

  // 4. Null/invalid factory options & malformed lease fail closed
  fail(api.createSavedReviewFavorites(null), 'INVALID_INPUT');
  fail(api.createSavedReviewFavorites(undefined), 'INVALID_INPUT');
  fail(api.createSavedReviewFavorites({
    vault: { captureSession: () => ({ ok: true, value: null }), list: async () => ({ ok: true, value: [] }), commit: async () => ({ ok: true, value: 0 }) },
    session: activeSession,
  }), 'LOCKED');
  void s;
});

test('R2 H-01/H-02/M-01/M-02: reject BOM legacy saved-reviews, constructor Object.prototype/accessor hijacks, sparse/TOCTOU rows, and invalid/inherited session fields', async t => {
  const patches = [];
  const patch = (obj, key, desc) => {
    patches[patches.length] = [obj, key, Object.getOwnPropertyDescriptor(obj, key)];
    Object.defineProperty(obj, key, Object.assign(Object.create(null), desc));
  };
  const restore = () => {
    for (let i = patches.length - 1; i >= 0; i--) {
      const [o, k, d] = patches[i];
      if (d) Object.defineProperty(o, k, d);
      else delete o[k];
    }
    patches.length = 0;
  };

  // H-01: Legacy saved-review payload with leading UTF-8 BOM must be refused (parity with Worker parseStrictJsonBytes)
  {
    const bomJson = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify({ format: 'p2p-offramp/saved-review/v1', bytes: encodeBase64url(new TextEncoder().encode('{"ok":1}')) }))]);
    const bomRow = { id: rid(1), kind: 'trade', schemaVersion: 1, payload: encodeBase64url(bomJson) };
    const sess = { sessionId: 's-bom', profileId: 'p-bom', revision: 1 };
    const vault = {
      captureSession: () => ({ ok: true, value: { current: () => sess, dispose() {} } }),
      list: async () => ({ ok: true, value: [bomRow] }),
      commit: async (_s, r, ops) => ({ ok: true, value: r + (ops.length ? 1 : 0) }),
    };
    const mgr = val(api.createSavedReviewFavorites({ vault, session: sess }));
    t.after(() => mgr.dispose());
    fail(await mgr.set(rid(1), true, 1), 'NOT_FOUND');
  }

  // H-02: Object.prototype.isCurrent and getter options must not hijack constructor
  {
    const sess = { sessionId: 's-opt', profileId: 'p-opt', revision: 1 };
    const vault = {
      captureSession: () => ({ ok: true, value: { current: () => sess, dispose() {} } }),
      list: async () => ({ ok: true, value: [] }),
      commit: async (_s, r) => ({ ok: true, value: r }),
    };
    let protoCalled = 0;
    patch(Object.prototype, 'isCurrent', { configurable: true, writable: true, value() { protoCalled++; return false; } });
    let res;
    try {
      res = api.createSavedReviewFavorites({ vault, session: sess });
    } finally {
      restore();
    }
    assert.equal(protoCalled, 0);
    assert.equal(res.ok, true);
    res.value.dispose();

    let getterCalls = 0;
    const accOpts = { vault, session: sess };
    Object.defineProperty(accOpts, 'isCurrent', { configurable: true, enumerable: true, get() { getterCalls++; return () => true; } });
    fail(api.createSavedReviewFavorites(accOpts), 'INVALID_INPUT');
    assert.equal(getterCalls, 0);
  }

  // M-01: Object.prototype row forging, sparse rows, and 3x row.payload getter TOCTOU must all fail closed
  {
    const sess = { sessionId: 's-row', profileId: 'p-row', revision: 1 };
    const validRow = saved(1);
    let listVal = [];
    const vault = {
      captureSession: () => ({ ok: true, value: { current: () => sess, dispose() {} } }),
      list: async () => ({ ok: true, value: listVal }),
      commit: async (_s, r, ops) => ({ ok: true, value: r + (ops.length ? 1 : 0) }),
    };
    const mgr = val(api.createSavedReviewFavorites({ vault, session: sess }));
    t.after(() => mgr.dispose());

    // 1a: Object.prototype.{kind,schemaVersion,payload} forging on { id: rid(1) }
    listVal = [{ id: rid(1) }];
    patch(Object.prototype, 'kind', { configurable: true, writable: true, value: 'trade' });
    patch(Object.prototype, 'schemaVersion', { configurable: true, writable: true, value: 1 });
    patch(Object.prototype, 'payload', { configurable: true, writable: true, value: validRow.payload });
    let forgedRes;
    try { forgedRes = await mgr.set(rid(1), true, 1); }
    finally { restore(); }
    fail(forgedRes, 'NOT_FOUND');

    // 1b: row.payload getter flipping between reads must not be invoked / must fail closed
    let payloadReads = 0;
    const nonCanonical = encodeBase64url(new TextEncoder().encode(` { "format": "p2p-offramp/saved-terms-review/v1", "source": "file", "terms": "${encodeBase64url(new TextEncoder().encode('x'))}" } `));
    const toctouRow = { id: rid(1), kind: 'trade', schemaVersion: 1 };
    Object.defineProperty(toctouRow, 'payload', { enumerable: true, configurable: true, get() { payloadReads++; return payloadReads <= 2 ? nonCanonical : validRow.payload; } });
    listVal = [toctouRow];
    fail(await mgr.set(rid(1), true, 1), 'NOT_FOUND');
    assert.equal(payloadReads, 0);

    // 1c: Sparse rows array with Array.prototype[0] polluted must fail closed
    const sparse = new Array(1);
    listVal = sparse;
    patch(Array.prototype, '0', { configurable: true, writable: true, value: preference({ format: FORMAT, recordIds: [rid(1)] }) });
    let sparseRes;
    try { sparseRes = await mgr.list(); }
    finally { restore(); }
    fail(sparseRes, 'STORAGE_UNAVAILABLE');
  }

  // M-02: Missing/undefined/inherited session.revision or sessionId must fail LOCKED
  {
    let curSess = { sessionId: 's-ok', profileId: 'p-ok', revision: 1 };
    const vault = {
      captureSession: () => ({ ok: true, value: { current: () => curSess, dispose() {} } }),
      list: async () => ({ ok: true, value: [] }),
      commit: async (_s, r) => ({ ok: true, value: r }),
    };
    const mgr1 = val(api.createSavedReviewFavorites({ vault, session: curSess }));
    t.after(() => mgr1.dispose());
    curSess = { sessionId: 's-ok', profileId: 'p-ok', revision: undefined };
    fail(await mgr1.list(), 'LOCKED');

    curSess = { sessionId: 's-ok', profileId: 'p-ok', revision: 1 };
    const mgr2 = val(api.createSavedReviewFavorites({ vault, session: curSess }));
    t.after(() => mgr2.dispose());
    curSess = { sessionId: 's-ok', profileId: 'p-ok' };
    patch(Object.prototype, 'revision', { configurable: true, writable: true, value: 7 });
    let inheritedRevRes;
    try { inheritedRevRes = await mgr2.list(); }
    finally { restore(); }
    fail(inheritedRevRes, 'LOCKED');
  }
});

test('R3 R2-L-01/R2-L-02/R2-L-03: commit preserves LOCKED guard failure, legacy saved-review allows \\uXXXX escaped keys, and primitive session skips isCurrent', async t => {
  // R2-L-01: When isCurrent flips false during vault.commit's assertCurrent callback and vault normalizes
  // the throw to CANCELLED (G02 behavior), list() and set() must preserve LOCKED.
  {
    const sess = { sessionId: 's-r3-l1', profileId: 'p-r3-l1', revision: 1 };
    let current = true;
    let commitCall = 0;
    const vault = {
      captureSession: () => ({ ok: true, value: { current: () => sess, dispose() {} } }),
      list: async () => ({ ok: true, value: [saved(1)] }),
      commit: async (_s, r, ops, _sig, assertCurrent) => {
        commitCall++;
        if (commitCall === 2) current = false;
        try { assertCurrent?.(); } catch { return { ok: false, error: { code: 'CANCELLED', retryable: false, message: 'cancelled' } }; }
        return { ok: true, value: r + (ops.length ? 1 : 0) };
      },
    };
    const mgr1 = val(api.createSavedReviewFavorites({ vault, session: sess, isCurrent: () => current }));
    t.after(() => mgr1.dispose());
    fail(await mgr1.list(), 'LOCKED');

    current = true;
    commitCall = 0;
    const mgr2 = val(api.createSavedReviewFavorites({ vault, session: sess, isCurrent: () => current }));
    t.after(() => mgr2.dispose());
    fail(await mgr2.set(rid(1), true, 1), 'LOCKED');
  }

  // R2-L-02: Legacy p2p-offramp/saved-review/v1 with \uXXXX escaped keys matches Worker parseStrictJsonBytes,
  // while duplicate escaped keys and escaped keys in canonical v1 remain rejected.
  {
    const legacyEscapedJson = `{"\\u0066ormat":"p2p-offramp/saved-review/v1","\\u0062ytes":"${encodeBase64url(new TextEncoder().encode('{"ok":1}'))}"}`;
    const legacyDupJson = `{"format":"p2p-offramp/saved-review/v1","\\u0066ormat":"p2p-offramp/saved-review/v1","bytes":"${encodeBase64url(new TextEncoder().encode('{"ok":1}'))}"}`;
    const v1EscapedJson = `{"\\u0066ormat":"p2p-offramp/saved-terms-review/v1","source":"file","terms":"${encodeBase64url(new TextEncoder().encode('{"ok":1}'))}"}`;
    const rows = [
      { id: rid(1), kind: 'trade', schemaVersion: 1, payload: encodeBase64url(new TextEncoder().encode(legacyEscapedJson)) },
      { id: rid(2), kind: 'trade', schemaVersion: 1, payload: encodeBase64url(new TextEncoder().encode(legacyDupJson)) },
      { id: rid(3), kind: 'trade', schemaVersion: 1, payload: encodeBase64url(new TextEncoder().encode(v1EscapedJson)) },
    ];
    const sess = { sessionId: 's-r3-l2', profileId: 'p-r3-l2', revision: 1 };
    const vault = {
      captureSession: () => ({ ok: true, value: { current: () => sess, dispose() {} } }),
      list: async () => ({ ok: true, value: rows }),
      commit: async (_s, r, ops) => ({ ok: true, value: r + (ops.length ? 1 : 0) }),
    };
    const mgr = val(api.createSavedReviewFavorites({ vault, session: sess }));
    t.after(() => mgr.dispose());
    const okLegacy = val(await mgr.set(rid(1), true, 1));
    assert.equal(okLegacy.favorite, true);
    fail(await mgr.set(rid(2), true, 1), 'NOT_FOUND');
    fail(await mgr.set(rid(3), true, 1), 'NOT_FOUND');
  }

  // R2-L-03: Truthy primitive returned by lease.current() must NOT invoke isCurrent() before failing LOCKED.
  {
    let curVal = { sessionId: 's-r3-l3', profileId: 'p-r3-l3', revision: 1 };
    let isCurrentCalls = 0;
    const vault = {
      captureSession: () => ({ ok: true, value: { current: () => curVal, dispose() {} } }),
      list: async () => ({ ok: true, value: [] }),
      commit: async (_s, r) => ({ ok: true, value: r }),
    };
    const mgr = val(api.createSavedReviewFavorites({ vault, session: curVal, isCurrent: () => { isCurrentCalls++; return true; } }));
    t.after(() => mgr.dispose());
    isCurrentCalls = 0;
    curVal = 'truthy-primitive-session';
    fail(await mgr.list(), 'LOCKED');
    assert.equal(isCurrentCalls, 0);
  }
});
