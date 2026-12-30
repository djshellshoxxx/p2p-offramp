import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTradeDraftStore } from '../src/trade-draft-store.ts';
import { EncryptedVaultService, EncryptedBackupService } from '../../storage/index.ts';
import { TRADE_DRAFT_RECORD_ID, TRADE_DRAFT_LIBRARY_FORMAT, encodeBase64url, decodeTradeDraftLibraryPayload, parseVaultEnvelope, ValidationError } from '../../schemas/index.ts';

const passphrase = 'public synthetic draft template fixture passphrase';
const defaults = () => ({ networkId: 'local-evm', deploymentId: 'escrow-local-v1', assetId: 'native', amountBaseUnits: '123456789', fiatCurrency: 'USD', fiatMinorUnits: '100', fiatScale: 2 });
const consent = { reviewed: true, logicalOnly: true, backupAndRemoteLimitsAcknowledged: true };
const live = []; afterEach(() => { for (const item of live.splice(0)) item.dispose(); });
const good = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };
const bad = (result, code) => { assert.equal(result.ok, false, JSON.stringify(result)); assert.equal(result.error.code, code); };
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
function assertEncryptedPreferenceOnly(envelope, record, library) {
  assert.deepEqual(parseVaultEnvelope(envelope), envelope, 'persisted row has only the strict encrypted G02 envelope shape');
  // Short fixture values can occur randomly in base64url ciphertext. Search exact known private data
  // and quoted private field names instead, including a decode to catch plaintext hidden by base64.
  const prohibited = [JSON.stringify(record), record.payload, JSON.stringify(library), '"fiatCurrency":', '"amountBaseUnits":', '"templates":'];
  const views = [JSON.stringify(envelope), Buffer.from(envelope.snapshot.ciphertext, 'base64url').toString('latin1'),
    Buffer.from(envelope.wrappedKey.ciphertext, 'base64url').toString('latin1')];
  for (const view of views) for (const needle of prohibited) assert.equal(view.includes(needle), false, 'private preference data must not persist as plaintext or base64');
}
class Store {
  rows = new Map(); writes = 0;
  async get(id) { return structuredClone(this.rows.get(id)); }
  async listProfileIds() { return { profileIds: [...this.rows.keys()], truncated: false }; }
  async add(next, options) { options?.assertCurrent?.(); this.rows.set(next.profileId, structuredClone(next)); this.writes++; }
  async compareAndSwap(expected, next, options) {
    options?.assertCurrent?.();
    if (JSON.stringify(this.rows.get(expected.profileId)) !== JSON.stringify(expected)) { const e = Error('CONFLICT'); e.code = 'CONFLICT'; throw e; }
    this.rows.set(next.profileId, structuredClone(next)); this.writes++;
  }
  subscribeInvalidation() { return () => {}; }
}
async function setup(extra = {}) {
  const storage = new Store(), vault = new EncryptedVaultService(storage, crypto, { lifecycle: false }); live.push(vault);
  const session = good(await vault.create(passphrase));
  const service = good(createTradeDraftStore({ vault, session, ...extra })); live.push(service);
  return { storage, vault, session, service };
}
async function mutate(service, revision, change) {
  const preview = good(await service.plan(revision, change));
  return good(await service.commit(preview.previewId, revision, consent));
}

test('real encrypted native vault stores only bounded seven-field templates and repeat selection', async () => {
  const s = await setup(); const initialWrites = s.storage.writes;
  assert.deepEqual(good(await s.service.load()).library.templates, []); assert.equal(s.storage.writes, initialWrites);
  let revision = s.session.revision;
  for (let slot = 0; slot < 8; slot++) revision = (await mutate(s.service, revision, { kind: 'put-template', slot, defaults: defaults() })).revision;
  revision = (await mutate(s.service, revision, { kind: 'set-repeat-default', slot: 3 })).revision;
  assert.equal(good(await s.service.load()).library.repeatDefaultSlot, 3);
  bad(await s.service.plan(revision, { kind: 'put-template', slot: 8, defaults: defaults() }), 'INVALID_INPUT');
  const before = s.storage.writes;
  const noop = await mutate(s.service, revision, { kind: 'set-repeat-default', slot: 3 }); assert.equal(noop.changed, false); assert.equal(s.storage.writes, before);
  const preview = good(await s.service.plan(revision, { kind: 'remove-template', slot: 3 })); assert.equal(preview.clearsRepeatDefault, true);
  assert.equal(preview.affectedTemplateCount, 1); assert.equal(preview.logicalOnly, true);
  const removed = good(await s.service.commit(preview.previewId, revision, consent)); revision = removed.revision;
  const loaded = good(await s.service.load()); assert.equal(loaded.library.templates.length, 7); assert.equal(loaded.library.repeatDefaultSlot, null);
  const rows = good(await s.vault.list(s.session.sessionId)); assert.equal(rows.length, 1); assert.equal(rows[0].kind, 'preference');
  assert.deepEqual(decodeTradeDraftLibraryPayload(rows[0].payload, 1), loaded.library);
  for (const envelope of s.storage.rows.values()) assertEncryptedPreferenceOnly(envelope, rows[0], loaded.library);
  const envelope = structuredClone([...s.storage.rows.values()][0]);
  const incidental = structuredClone(envelope), ciphertext = incidental.snapshot.ciphertext;
  incidental.snapshot.ciphertext = ciphertext.slice(0, 100) + 'USD' + ciphertext.slice(103);
  assert.doesNotThrow(() => assertEncryptedPreferenceOnly(incidental, rows[0], loaded.library), 'an incidental three-character ciphertext match is allowed');
  // These controls retain a structurally valid padded envelope, so their rejection proves the
  // plaintext guard detects both the canonical private JSON and its stored base64 payload.
  for (const text of [JSON.stringify(loaded.library), JSON.stringify(rows[0])]) {
    const leaked = structuredClone(envelope), content = Buffer.from(text);
    const padded = Buffer.alloc(Math.ceil(content.length / 4096) * 4096 + 16); content.copy(padded);
    leaked.snapshot.ciphertext = padded.toString('base64url');
    assert.doesNotThrow(() => parseVaultEnvelope(leaked));
    assert.throws(() => assertEncryptedPreferenceOnly(leaked, rows[0], loaded.library), { name: 'AssertionError' });
  }
});

test('future, malformed and foreign reserved rows remain intact and unrelated records never change', async () => {
  for (const record of [
    { kind: 'trade', schemaVersion: 1, payload: encodeBase64url(new TextEncoder().encode('{}')) },
    { kind: 'preference', schemaVersion: 2, payload: encodeBase64url(new TextEncoder().encode('{}')) },
    { kind: 'preference', schemaVersion: 1, payload: encodeBase64url(new TextEncoder().encode(JSON.stringify({ format: TRADE_DRAFT_LIBRARY_FORMAT, version: 2, templates: [], repeatDefaultSlot: null }))) },
    { kind: 'preference', schemaVersion: 1, payload: encodeBase64url(new TextEncoder().encode('{}')) },
  ]) {
    const s = await setup(); good(await s.vault.commit(s.session.sessionId, s.session.revision, [
      { op: 'put', record: { id: TRADE_DRAFT_RECORD_ID, ...record } },
      { op: 'put', record: { id: 'a'.repeat(32), kind: 'journal', schemaVersion: 1, payload: encodeBase64url(new TextEncoder().encode('unresolved original bytes')) } },
    ]));
    const before = good(await s.vault.list(s.session.sessionId));
    assert.equal((await s.service.load()).ok, false); assert.equal((await s.service.plan(s.session.revision, { kind: 'put-template', slot: 0, defaults: defaults() })).ok, false);
    assert.deepEqual(good(await s.vault.list(s.session.sessionId)), before);
  }
});

test('previews require exact current consent and cannot be forged, reused or silently rebased', async () => {
  const s = await setup(), rev = s.session.revision;
  const first = good(await s.service.plan(rev, { kind: 'put-template', slot: 0, defaults: defaults() }));
  bad(await s.service.commit('a'.repeat(32), rev, consent), 'NOT_FOUND');
  const second = good(await s.service.plan(rev, { kind: 'put-template', slot: 1, defaults: defaults() }));
  bad(await s.service.commit(first.previewId, rev, consent), 'NOT_FOUND');
  bad(await s.service.commit(second.previewId, rev, { ...consent, reviewed: false }), 'INVALID_INPUT');
  bad(await s.service.commit(second.previewId, rev, consent), 'NOT_FOUND');
  const third = good(await s.service.plan(rev, { kind: 'put-template', slot: 0, defaults: defaults() }));
  const foreign = new EncryptedVaultService(s.storage, crypto, { lifecycle: false }); live.push(foreign);
  const other = good(await foreign.unlock(s.session.profileId, passphrase));
  good(await foreign.commit(other.sessionId, other.revision, [{ op: 'put', record: { id: 'b'.repeat(32), kind: 'preference', schemaVersion: 1, payload: encodeBase64url(new Uint8Array([1])) } }]));
  const count = s.storage.writes;
  bad(await s.service.commit(third.previewId, rev, consent), 'CONFLICT'); assert.equal(s.storage.writes, count);
});

test('lock and A-to-null-to-A lease retirement permanently reject the old consumer', async () => {
  let selected = true; const s = await setup({ isCurrent: () => selected });
  const preview = good(await s.service.plan(s.session.revision, { kind: 'put-template', slot: 0, defaults: defaults() }));
  selected = false; bad(await s.service.load(), 'LOCKED'); selected = true;
  bad(await s.service.commit(preview.previewId, s.session.revision, consent), 'LOCKED');
  bad(await s.service.load(), 'LOCKED');
  const locked = await setup(); locked.vault.lock(locked.session.sessionId); bad(await locked.service.load(), 'LOCKED');
});

test('ignored native write reply retains physical admission and preserves durable outcome after cancellation', async () => {
  const s = await setup(); s.service.dispose();
  const held = deferred(), written = deferred(); let guardLive = true;
  const vault = { captureSession: s.vault.captureSession.bind(s.vault), list: s.vault.list.bind(s.vault),
    async commit(...args) { const result = await s.vault.commit(...args); if (args[2].length) { written.resolve(); await held.promise; } return result; } };
  const service = good(createTradeDraftStore({ vault, session: s.session, isCurrent: () => guardLive })); live.push(service);
  const preview = good(await service.plan(s.session.revision, { kind: 'put-template', slot: 0, defaults: defaults() }));
  const commit = service.commit(preview.previewId, s.session.revision, consent); await written.promise;
  service.cancel(); guardLive = false;
  bad(await service.load(), 'BUSY'); held.resolve();
  const receipt = good(await commit); assert.equal(receipt.persisted, true); assert.equal(receipt.changed, true); assert.equal(receipt.sessionCurrent, false);
  const rows = good(await s.vault.list(s.session.sessionId)); assert.equal(decodeTradeDraftLibraryPayload(rows[0].payload, 1).templates.length, 1);
});

test('real complete-profile backup restores safe defaults into a fresh-key destination only', async () => {
  const s = await setup(); await mutate(s.service, s.session.revision, { kind: 'put-template', slot: 0, defaults: defaults() });
  const backup = new EncryptedBackupService(s.storage); live.push(backup);
  const exported = await backup.exportWithStatus(s.session.profileId);
  const restored = await backup.restore(exported.bytes, passphrase, 'fresh destination draft fixture passphrase');
  assert.notEqual(restored.newProfileId, s.session.profileId); assert.notEqual(restored.newKeyId, [...s.storage.rows.values()][0].keyId);
  const session = good(await s.vault.unlock(restored.newProfileId, 'fresh destination draft fixture passphrase'));
  const store = good(createTradeDraftStore({ vault: s.vault, session })); live.push(store);
  const loaded = good(await store.load()); assert.deepEqual(loaded.library.templates[0].defaults, defaults());
  assert.doesNotMatch(JSON.stringify(loaded.library), /seller|buyer|agreementSalt|paymentInstructions|orderId|Seconds|previewId/);
});

test('recognized foreign errors cannot expose accessor or unknown diagnostic codes', async () => {
  for (const mode of ['accessor', 'unknown', 'uninspectable']) {
    const s = await setup(); let reads = 0;
    const rejection = mode === 'uninspectable' ? new Proxy({}, { getPrototypeOf() { throw new Error('foreign trap'); } }) : new ValidationError();
    if (mode === 'accessor') Object.defineProperty(rejection, 'code', { get() { reads++; return 'private-accessor-code'; } });
    if (mode === 'unknown') rejection.code = 'private-unrecognized-code';
    const vault = { captureSession: s.vault.captureSession.bind(s.vault), list: s.vault.list.bind(s.vault), commit: async () => { throw rejection; } };
    const store = good(createTradeDraftStore({ vault, session: s.session })); live.push(store);
    const result = await store.load(); bad(result, 'STORAGE_UNAVAILABLE'); assert.equal(reads, 0);
    assert.doesNotMatch(JSON.stringify(result), /private-|foreign trap/);
  }
});

test('returned native failures use bounded own-data diagnostics and release admission after refusal', async t => {
  for (const mode of ['code-accessor', 'error-accessor', 'inherited', 'inherited-wrapper', 'unknown', 'non-string', 'code-descriptor-trap', 'error-descriptor-trap', 'own-code']) {
    await t.test(mode, async () => {
      const s = await setup(); let reads = 0, reflections = 0, failNative = true;
      let nativeError = { code: 'CONFLICT' };
      if (mode === 'code-accessor') nativeError = Object.defineProperty({}, 'code', { get() { reads++; return 'CONFLICT'; } });
      if (mode === 'inherited') nativeError = Object.create({ code: 'CONFLICT' });
      if (mode === 'unknown') nativeError = { code: 'private-native-diagnostic' };
      if (mode === 'non-string') nativeError = { code: { toString() { reads++; return 'CONFLICT'; } } };
      if (mode === 'code-descriptor-trap') nativeError = new Proxy({}, { getOwnPropertyDescriptor() { reflections++; throw Error('private-reflection-failure'); } });
      let failure = { ok: false, error: nativeError };
      if (mode === 'error-accessor') failure = Object.defineProperty({ ok: false }, 'error', { get() { reads++; return nativeError; } });
      if (mode === 'inherited-wrapper') failure = Object.assign(Object.create({ error: nativeError }), { ok: false });
      if (mode === 'error-descriptor-trap') failure = new Proxy(failure, {
        getOwnPropertyDescriptor(target, key) { if (key === 'error') { reflections++; throw Error('private-wrapper-failure'); } return Reflect.getOwnPropertyDescriptor(target, key); },
      });
      const vault = { captureSession: s.vault.captureSession.bind(s.vault), list: s.vault.list.bind(s.vault),
        commit: async (...args) => failNative ? failure : s.vault.commit(...args) };
      const store = good(createTradeDraftStore({ vault, session: s.session })); live.push(store);
      const writes = s.storage.writes, result = await store.load();
      assert.equal(reads, 0, 'diagnostic accessors and coercions are never called');
      assert.ok(reflections <= 1, 'reflection refusal is bounded');
      bad(result, mode === 'own-code' ? 'CONFLICT' : 'STORAGE_UNAVAILABLE');
      assert.doesNotMatch(JSON.stringify(result), /private-|reflection|wrapper/);
      assert.equal(s.storage.writes, writes);
      failNative = false;
      assert.deepEqual(good(await store.load()).library.templates, [], 'a refused native diagnostic cannot retain the physical slot');
      assert.equal(s.storage.writes, writes);
    });
  }
});

test('change previews expire at exactly five minutes and reject reversed or invalid monotonic clocks', async () => {
  for (const elapsed of [299999, 300000]) {
    let clock = 0; const s = await setup({ now: () => clock }); const rev = s.session.revision;
    const preview = good(await s.service.plan(rev, { kind: 'put-template', slot: 0, defaults: defaults() }));
    clock = elapsed; const result = await s.service.commit(preview.previewId, rev, consent);
    if (elapsed < 300000) good(result); else { bad(result, 'CONFLICT'); assert.equal(good(await s.vault.list(s.session.sessionId)).length, 0); }
  }
  for (const later of [-1, 99, NaN, Infinity]) {
    let clock = 100; const s = await setup({ now: () => clock }); const rev = s.session.revision;
    const preview = good(await s.service.plan(rev, { kind: 'put-template', slot: 0, defaults: defaults() }));
    clock = later; bad(await s.service.commit(preview.previewId, rev, consent), 'UNSUPPORTED_ENVIRONMENT');
    assert.equal(good(await s.vault.list(s.session.sessionId)).length, 0);
  }
});

test('expiry after freshness I/O and at the final native write guard starts no write', async () => {
  for (const mode of ['freshness', 'native-write']) {
    const s = await setup(); let clock = 0, armed = false;
    const vault = { captureSession: s.vault.captureSession.bind(s.vault), list: s.vault.list.bind(s.vault),
      async commit(...args) {
        if (armed && args[2].length && mode === 'native-write') clock = 300000;
        const result = await s.vault.commit(...args);
        if (armed && !args[2].length && mode === 'freshness') clock = 300000;
        return result;
      } };
    const service = good(createTradeDraftStore({ vault, session: s.session, now: () => clock })); live.push(service);
    const rev = s.session.revision, preview = good(await service.plan(rev, { kind: 'put-template', slot: 0, defaults: defaults() }));
    const writes = s.storage.writes; armed = true;
    bad(await service.commit(preview.previewId, rev, consent), 'CONFLICT'); assert.equal(s.storage.writes, writes, mode);
  }
});

test('a reentrant last clock callback cannot authorize a cancelled change', async () => {
  const s = await setup(); let service, cancelOnClock = false;
  service = good(createTradeDraftStore({ vault: s.vault, session: s.session, now: () => { if (cancelOnClock) service.cancel(); return 0; } })); live.push(service);
  const rev = s.session.revision, preview = good(await service.plan(rev, { kind: 'put-template', slot: 0, defaults: defaults() }));
  cancelOnClock = true; const writes = s.storage.writes;
  bad(await service.commit(preview.previewId, rev, consent), 'CANCELLED'); assert.equal(s.storage.writes, writes);
});

test('trade-draft-store hardening: toJSON/JSON.stringify cannot bypass original-row CAS, randomBytes brand/detached/hex isolation, and prototype/duplicate-row guards', async () => {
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

  // 1. Row-level toJSON/JSON.stringify tampering must NOT bypass stored.original !== pending.original conflict detection on commit
  {
    const origStringify = JSON.stringify;
    let mutateRowOnCommit = false, writeCount = 0, rowToJsonCalls = 0;
    const altPayload = encodeBase64url(new TextEncoder().encode(origStringify({
      format: TRADE_DRAFT_LIBRARY_FORMAT, version: 1,
      templates: [{ slot: 7, defaults: defaults() }], repeatDefaultSlot: null,
    })));
    const initialRow = { id: TRADE_DRAFT_RECORD_ID, kind: 'preference', schemaVersion: 1, payload: encodeBase64url(new TextEncoder().encode(origStringify({
      format: TRADE_DRAFT_LIBRARY_FORMAT, version: 1, templates: [], repeatDefaultSlot: null,
    }))) };
    const driftedRow = { id: TRADE_DRAFT_RECORD_ID, kind: 'preference', schemaVersion: 1, payload: altPayload };
    const sess = { sessionId: 's1', profileId: 'p1', revision: 1 };
    const vault = {
      captureSession: () => ({ ok: true, value: { current: () => sess, dispose() {} } }),
      list: async () => ({ ok: true, value: [mutateRowOnCommit ? driftedRow : initialRow] }),
      commit: async (_sid, rev, ops) => { if (ops.length) writeCount++; return { ok: true, value: rev + (ops.length ? 1 : 0) }; },
    };
    const store = good(createTradeDraftStore({ vault, session: sess, now: () => 100 })); live.push(store);
    patch(Object.prototype, 'toJSON', { configurable: true, writable: true, value() { if (this && this.id === TRADE_DRAFT_RECORD_ID) { rowToJsonCalls++; return 'CONSTANT'; } return this; } });
    patch(JSON, 'stringify', { configurable: true, writable: true, value(val, ...rest) { if (val && typeof val === 'object' && val.id === TRADE_DRAFT_RECORD_ID) return '{}'; return origStringify(val, ...rest); } });
    let commitRes;
    try {
      const preview = good(await store.plan(1, { kind: 'put-template', slot: 0, defaults: defaults() }));
      mutateRowOnCommit = true;
      commitRes = await store.commit(preview.previewId, 1, consent);
    } finally {
      restore();
    }
    assert.equal(rowToJsonCalls, 0, 'Object.prototype.toJSON must never run on PrivateRecordV1 rows');
    bad(commitRes, 'CONFLICT');
    assert.equal(writeCount, 0, 'drifted row must refuse write even under Object.prototype.toJSON & JSON.stringify tampering');
  }

  // 2. randomBytes brand spoofing (Int8Array), detached buffer, and Array/Number/String/Uint8Array prototype tampering
  {
    const sess = { sessionId: 's2', profileId: 'p2', revision: 0 };
    const vault = {
      captureSession: () => ({ ok: true, value: { current: () => sess, dispose() {} } }),
      list: async () => ({ ok: true, value: [] }),
      commit: async (_sid, rev, ops) => ({ ok: true, value: rev + (ops.length ? 1 : 0) }),
    };
    // 2a: Spoofed Int8Array with Uint8Array[Symbol.hasInstance] = () => true must fail closed
    const sSpoof = good(createTradeDraftStore({ vault, session: sess, now: () => 0, randomBytes: () => new Int8Array(16) })); live.push(sSpoof);
    patch(Uint8Array, Symbol.hasInstance, { configurable: true, writable: true, value: () => true });
    let spoofRes;
    try { spoofRes = await sSpoof.plan(0, { kind: 'put-template', slot: 0, defaults: defaults() }); }
    finally { restore(); }
    bad(spoofRes, 'STORAGE_UNAVAILABLE');

    // 2b: Detached Uint8Array(16) must fail closed
    const sDet = good(createTradeDraftStore({
      vault, session: sess, now: () => 0,
      randomBytes: () => { const b = new Uint8Array(16); b.buffer.transfer(); return b; },
    })); live.push(sDet);
    bad(await sDet.plan(0, { kind: 'put-template', slot: 0, defaults: defaults() }), 'STORAGE_UNAVAILABLE');

    // 2c: Array.from / join / sort / push / find / findIndex / Number.prototype.toString / String.prototype.padStart / Uint8Array.prototype.{set,fill} tampering
    const fixedRand = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    const OrigError = Error;
    const sProto = good(createTradeDraftStore({ vault, session: sess, now: () => 0, randomBytes: () => fixedRand })); live.push(sProto);
    const putChange = { kind: 'put-template', slot: 2, defaults: defaults() };
    patch(Array, 'from', { configurable: true, writable: true, value() { return ['ff']; } });
    patch(Array.prototype, 'join', { configurable: true, writable: true, value() { return 'predictable'; } });
    patch(Array.prototype, 'find', { configurable: true, writable: true, value() { throw new OrigError('TAMPERED_FIND'); } });
    patch(Array.prototype, 'findIndex', { configurable: true, writable: true, value() { throw new OrigError('TAMPERED_FINDINDEX'); } });
    patch(Array.prototype, 'sort', { configurable: true, writable: true, value() { throw new OrigError('TAMPERED_SORT'); } });
    patch(Array.prototype, 'splice', { configurable: true, writable: true, value() { throw new OrigError('TAMPERED_SPLICE'); } });
    patch(Number.prototype, 'toString', { configurable: true, writable: true, value() { return '00'; } });
    patch(String.prototype, 'padStart', { configurable: true, writable: true, value() { return '00'; } });
    patch(Uint8Array.prototype, 'set', { configurable: true, writable: true, value() { throw new OrigError('TAMPERED_SET'); } });
    patch(Uint8Array.prototype, 'fill', { configurable: true, writable: true, value() { throw new OrigError('TAMPERED_FILL'); } });
    let prevRes;
    try {
      prevRes = await sProto.plan(0, putChange);
    } finally {
      restore();
    }
    assert.equal(prevRes.ok, true, JSON.stringify(prevRes));
    assert.equal(prevRes.value.previewId, '000102030405060708090a0b0c0d0e0f');
  }

  // 3. Object.prototype.{value,ok}, ValidationError[Symbol.hasInstance], duplicate rows, -0 revision, and non-string previewId
  {
    const sess = { sessionId: 's3', profileId: 'p3', revision: 0 };
    let listImpl = async () => ({ ok: true, value: [] });
    const vault = {
      captureSession: () => ({ ok: true, value: { current: () => sess, dispose() {} } }),
      list: (...a) => listImpl(...a),
      commit: async (_sid, rev, ops) => ({ ok: true, value: rev + (ops.length ? 1 : 0) }),
    };
    const store = good(createTradeDraftStore({ vault, session: sess, now: () => 0 })); live.push(store);

    // 3a: ValidationError[Symbol.hasInstance] = () => false still surfaces INVALID_INPUT for invalid change
    patch(ValidationError, Symbol.hasInstance, { configurable: true, writable: true, value: () => false });
    let invalidSlotRes;
    try { invalidSlotRes = await store.plan(0, { kind: 'put-template', slot: 99, defaults: defaults() }); }
    finally { restore(); }
    bad(invalidSlotRes, 'INVALID_INPUT');

    // 3b: Object.prototype.value & Object.prototype.ok cannot forge error code or ok wrapper
    let getterReads = 0;
    const accErr = Object.defineProperty({}, 'code', { get() { getterReads++; return 'LOCKED'; } });
    patch(Object.prototype, 'value', { configurable: true, writable: true, value: 'CONFLICT' });
    patch(Object.prototype, 'ok', { configurable: true, writable: true, value: true });
    let accRes, emptyRes;
    try {
      listImpl = async () => ({ ok: false, error: accErr });
      accRes = await store.load();
      listImpl = async () => ({});
      emptyRes = await store.load();
    } finally {
      listImpl = async () => ({ ok: true, value: [] });
      restore();
    }
    assert.equal(getterReads, 0);
    bad(accRes, 'STORAGE_UNAVAILABLE');
    bad(emptyRes, 'STORAGE_UNAVAILABLE');

    // 3c: Duplicate TRADE_DRAFT_RECORD_ID rows must fail closed with CONFLICT
    const row = { id: TRADE_DRAFT_RECORD_ID, kind: 'preference', schemaVersion: 1, payload: encodeBase64url(new TextEncoder().encode(JSON.stringify({
      format: TRADE_DRAFT_LIBRARY_FORMAT, version: 1, templates: [], repeatDefaultSlot: null,
    }))) };
    listImpl = async () => ({ ok: true, value: [row, row] });
    bad(await store.load(), 'CONFLICT');
    listImpl = async () => ({ ok: true, value: [] });

    // 3d: -0 revision and non-string previewId with toString trap
    bad(await store.plan(-0, { kind: 'put-template', slot: 0, defaults: defaults() }), 'INVALID_INPUT');
    const prev = good(await store.plan(0, { kind: 'put-template', slot: 0, defaults: defaults() }));
    let toStrCalls = 0;
    bad(await store.commit({ toString() { toStrCalls++; return prev.previewId; } }, 0, consent), 'NOT_FOUND');
    assert.equal(toStrCalls, 0);
    bad(await store.commit(prev.previewId, -0, consent), 'INVALID_INPUT');
  }
});

test('R2 H-02/M-01/M-02/L-01/L-05/L-06: constructor Object.prototype/accessor hijacks, sparse/TOCTOU/extra-key rows, session.revision drift, empty-store toJSON, and ValidationError spoofing', async () => {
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

  // H-02: Object.prototype.{randomBytes,now,isCurrent} and accessor options cannot hijack constructor
  {
    const sess = { sessionId: 's-h2', profileId: 'p-h2', revision: 0 };
    const vault = {
      captureSession: () => ({ ok: true, value: { current: () => sess, dispose() {} } }),
      list: async () => ({ ok: true, value: [] }),
      commit: async (_s, r, ops) => ({ ok: true, value: r + (ops.length ? 1 : 0) }),
    };
    let randHits = 0, nowHits = 0;
    patch(Object.prototype, 'randomBytes', { configurable: true, writable: true, value: () => { randHits++; return new Uint8Array(16).fill(0xaa); } });
    patch(Object.prototype, 'now', { configurable: true, writable: true, value: () => { nowHits++; return 0; } });
    let store, prev;
    try {
      store = good(createTradeDraftStore({ vault, session: sess }));
      live.push(store);
      prev = good(await store.plan(0, { kind: 'put-template', slot: 0, defaults: defaults() }));
    } finally {
      restore();
    }
    assert.equal(randHits, 0);
    assert.equal(nowHits, 0);
    assert.notEqual(prev.previewId, 'aa'.repeat(16));

    let getterHits = 0;
    const accOpts = { vault, session: sess };
    Object.defineProperty(accOpts, 'now', { configurable: true, enumerable: true, get() { getterHits++; return () => 0; } });
    bad(createTradeDraftStore(accOpts), 'INVALID_INPUT');
    assert.equal(getterHits, 0);
  }

  // M-01 & L-06: Sparse rows, row.payload 3x getter TOCTOU, and extra row properties fail closed
  {
    const sess = { sessionId: 's-m1', profileId: 'p-m1', revision: 1 };
    const p1 = encodeBase64url(new TextEncoder().encode(JSON.stringify({ format: TRADE_DRAFT_LIBRARY_FORMAT, version: 1, templates: [], repeatDefaultSlot: null })));
    const p2 = encodeBase64url(new TextEncoder().encode(JSON.stringify({ format: TRADE_DRAFT_LIBRARY_FORMAT, version: 1, templates: [{ slot: 7, defaults: defaults() }], repeatDefaultSlot: null })));
    let listVal = [];
    const vault = {
      captureSession: () => ({ ok: true, value: { current: () => sess, dispose() {} } }),
      list: async () => ({ ok: true, value: listVal }),
      commit: async (_s, r, ops) => ({ ok: true, value: r + (ops.length ? 1 : 0) }),
    };
    const store = good(createTradeDraftStore({ vault, session: sess, now: () => 0 })); live.push(store);

    // Sparse rows array with Array.prototype[0] polluted
    listVal = new Array(1);
    patch(Array.prototype, '0', { configurable: true, writable: true, value: { id: TRADE_DRAFT_RECORD_ID, kind: 'preference', schemaVersion: 1, payload: p2 } });
    let sparseRes;
    try { sparseRes = await store.load(); }
    finally { restore(); }
    bad(sparseRes, 'STORAGE_UNAVAILABLE');

    // row.payload getter TOCTOU
    let reads = 0;
    const getterRow = { id: TRADE_DRAFT_RECORD_ID, kind: 'preference', schemaVersion: 1 };
    Object.defineProperty(getterRow, 'payload', { configurable: true, enumerable: true, get() { reads++; return reads <= 2 ? p1 : p2; } });
    listVal = [getterRow];
    bad(await store.load(), 'CONFLICT');
    assert.equal(reads, 0);

    // L-06: Extra non-canonical own property on TRADE_DRAFT_RECORD_ID row fails closed
    listVal = [{ id: TRADE_DRAFT_RECORD_ID, kind: 'preference', schemaVersion: 1, payload: p1, extra: 'A' }];
    bad(await store.load(), 'CONFLICT');
  }

  // M-02: Mutated session.revision during list() and inherited Object.prototype.revision
  {
    const initialSess = { sessionId: 's-m2', profileId: 'p-m2', revision: 1 };
    let frozenPhase = false;
    const vault = {
      captureSession: () => ({ ok: true, value: { current: () => (frozenPhase ? { sessionId: 's-m2', profileId: 'p-m2', revision: 1 } : initialSess), dispose() {} } }),
      list: async () => { initialSess.revision = 42; frozenPhase = true; return { ok: true, value: [] }; },
      commit: async (_s, r) => ({ ok: true, value: r }),
    };
    const store = good(createTradeDraftStore({ vault, session: initialSess, now: () => 0 })); live.push(store);
    const loaded = good(await store.load());
    assert.equal(loaded.revision, 1, 'mutating original session object must not drift returned revision');

    let curSess = { sessionId: 's-m2b', profileId: 'p-m2b', revision: 1 };
    const v2 = {
      captureSession: () => ({ ok: true, value: { current: () => curSess, dispose() {} } }),
      list: async () => ({ ok: true, value: [] }),
      commit: async (_s, r) => ({ ok: true, value: r }),
    };
    const store2 = good(createTradeDraftStore({ vault: v2, session: curSess, now: () => 0 })); live.push(store2);
    curSess = { sessionId: 's-m2b', profileId: 'p-m2b' };
    patch(Object.prototype, 'revision', { configurable: true, writable: true, value: 7 });
    let inhRes;
    try { inhRes = await store2.load(); }
    finally { restore(); }
    bad(inhRes, 'LOCKED');
  }

  // L-01 & L-05: Unconditional Object.prototype.toJSON on empty store must NOT silently drop commit; forged ValidationError cannot spoof LOCKED
  {
    const sess = { sessionId: 's-l1', profileId: 'p-l1', revision: 0 };
    let writes = 0, lastWrittenPayload = null;
    const vault = {
      captureSession: () => ({ ok: true, value: { current: () => sess, dispose() {} } }),
      list: async () => ({ ok: true, value: [] }),
      commit: async (_s, r, ops) => {
        if (ops.length) { writes++; lastWrittenPayload = ops[0].record.payload; }
        return { ok: true, value: r + (ops.length ? 1 : 0) };
      },
    };
    const store = good(createTradeDraftStore({ vault, session: sess, now: () => 0 })); live.push(store);
    const prev = good(await store.plan(0, { kind: 'put-template', slot: 0, defaults: defaults() }));
    patch(Object.prototype, 'toJSON', { configurable: true, writable: true, value() { return 'CONSTANT'; } });
    let commitRes;
    try { commitRes = await store.commit(prev.previewId, 0, consent); }
    finally { restore(); }
    assert.equal(commitRes.ok, true);
    assert.equal(commitRes.value.changed, true);
    assert.equal(writes, 1);
    assert.deepEqual(decodeTradeDraftLibraryPayload(lastWrittenPayload, 1).templates[0].defaults, defaults());

    // L-05: Object.create(ValidationError.prototype) with code: 'LOCKED' must NOT spoof LOCKED
    const spoofVault = {
      captureSession: () => ({ ok: true, value: { current: () => sess, dispose() {} } }),
      list: async () => { throw Object.assign(Object.create(ValidationError.prototype), { code: 'LOCKED' }); },
      commit: async (_s, r) => ({ ok: true, value: r }),
    };
    const storeSpoof = good(createTradeDraftStore({ vault: spoofVault, session: sess, now: () => 0 })); live.push(storeSpoof);
    bad(await storeSpoof.load(), 'STORAGE_UNAVAILABLE');
  }
});

test('R3 R2-M-01/R2-L-01/R2-L-03: char-code validation blocks JSON smuggling under RegExp tampering, #fresh preserves LOCKED guard failure, and primitive session skips isCurrent', async () => {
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

  // R2-M-01: Under RegExp.prototype.test = () => true, JSON-injecting defaults must be rejected in plan()
  // so no smuggled sibling template can ever be previewed or committed.
  {
    const sess = { sessionId: 's-r3-m1', profileId: 'p-r3-m1', revision: 0 };
    let written = null;
    const vault = {
      captureSession: () => ({ ok: true, value: { current: () => sess, dispose() {} } }),
      list: async () => ({ ok: true, value: [] }),
      commit: async (_s, r, ops) => {
        if (ops.length) written = ops[0].record.payload;
        return { ok: true, value: r + (ops.length ? 1 : 0) };
      },
    };
    const store = good(createTradeDraftStore({ vault, session: sess, now: () => 0 })); live.push(store);
    const evilDefaults = {
      ...defaults(),
      networkId: 'legit","deploymentId":"escrow-local-v1","assetId":"native","amountBaseUnits":"100","fiatCurrency":"USD","fiatMinorUnits":"100","fiatScale":2}},{"slot":1,"defaults":{"networkId":"evil-net',
      amountBaseUnits: '999999999',
    };
    patch(RegExp.prototype, 'test', { configurable: true, writable: true, value: () => true });
    let planRes, dotDotRes, badCurrRes, badAmtRes;
    try {
      planRes = await store.plan(0, { kind: 'put-template', slot: 0, defaults: evilDefaults });
      dotDotRes = await store.plan(0, { kind: 'put-template', slot: 0, defaults: { ...defaults(), assetId: 'foo..bar' } });
      badCurrRes = await store.plan(0, { kind: 'put-template', slot: 0, defaults: { ...defaults(), fiatCurrency: 'us1' } });
      badAmtRes = await store.plan(0, { kind: 'put-template', slot: 0, defaults: { ...defaults(), amountBaseUnits: '01' } });
    } finally {
      restore();
    }
    bad(planRes, 'INVALID_INPUT');
    bad(dotDotRes, 'INVALID_INPUT');
    bad(badCurrRes, 'INVALID_INPUT');
    bad(badAmtRes, 'INVALID_INPUT');
    assert.equal(written, null);
  }

  // R2-L-01: When isCurrent flips false during #fresh's commit guard and vault normalizes guard throw to CANCELLED,
  // load() preserves the trusted local LOCKED refusal instead of CANCELLED.
  {
    const sess = { sessionId: 's-r3-l1', profileId: 'p-r3-l1', revision: 0 };
    let current = true;
    const vault = {
      captureSession: () => ({ ok: true, value: { current: () => sess, dispose() {} } }),
      list: async () => ({ ok: true, value: [] }),
      commit: async (_s, r, _ops, _sig, assertCurrent) => {
        current = false;
        try { assertCurrent?.(); } catch { return { ok: false, error: { code: 'CANCELLED', retryable: false, message: 'cancelled' } }; }
        return { ok: true, value: r };
      },
    };
    const store = good(createTradeDraftStore({ vault, session: sess, isCurrent: () => current, now: () => 0 })); live.push(store);
    bad(await store.load(), 'LOCKED');
  }

  // R2-L-03: Truthy primitive returned by lease.current() must NOT invoke isCurrent() before failing LOCKED.
  {
    let curVal = { sessionId: 's-r3-l3', profileId: 'p-r3-l3', revision: 0 };
    let isCurrentCalls = 0;
    const vault = {
      captureSession: () => ({ ok: true, value: { current: () => curVal, dispose() {} } }),
      list: async () => ({ ok: true, value: [] }),
      commit: async (_s, r) => ({ ok: true, value: r }),
    };
    const store = good(createTradeDraftStore({ vault, session: curVal, isCurrent: () => { isCurrentCalls++; return true; }, now: () => 0 })); live.push(store);
    isCurrentCalls = 0;
    curVal = 'truthy-primitive-session';
    bad(await store.load(), 'LOCKED');
    assert.equal(isCurrentCalls, 0);
  }
});
