/** W17-3: read-only authenticated inspection of a backup file. Native crypto; instrumented store. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash, webcrypto } from 'node:crypto';
import { EncryptedBackupService } from '../src/backup-service.ts';
import { EncryptedVaultService } from '../src/vault-service.ts';
import { claimRecoverySlot, isRecoverySlotHeld } from '../src/recovery-slot.ts';
import { VaultStorageError } from '../src/idb-vault-store.ts';
import { MAX_BACKUP_BYTES } from '../../schemas/index.ts';
const fixture = JSON.parse(await readFile(new URL('./fixtures/vault-python-v1.json', import.meta.url)));
const clone = value => structuredClone(value);
const checksum = envelope => createHash('sha256').update(JSON.stringify(envelope)).digest('hex');
const backup = (envelope = fixture.envelope) => new TextEncoder().encode(JSON.stringify({ format: 'p2p-offramp-backup', version: 1, envelope, checksum: checksum(envelope) }));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const failure = (operation, code) => assert.rejects(operation, error => error.name === 'BackupError' && error.code === code && !/SECRET|PRIVATE/.test(error.message));
/** Every storage call is recorded, so a new write path cannot pass unnoticed. */
class Store {
  rows = new Map(); calls = []; listeners = new Set(); failGet = false;
  async get(id) { this.calls.push('get'); if (this.failGet) throw new VaultStorageError('STORAGE_UNAVAILABLE'); return clone(this.rows.get(id)); }
  async listProfileIds() { this.calls.push('list'); return { profileIds: [...this.rows.keys()], truncated: false }; }
  async add(row, options) { this.calls.push('add'); options?.assertCurrent?.(); this.rows.set(row.profileId, clone(row)); }
  async compareAndSwap(before, after, options) { this.calls.push('cas'); options?.assertCurrent?.(); this.rows.set(after.profileId, clone(after)); }
  subscribeInvalidation(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
}
/** Records each native primitive and keeps the exact buffers it received or returned, to prove they are cleared. */
function spy(hooks = {}) {
  const counts = {}, buffers = [];
  const subtle = new Proxy(webcrypto.subtle, { get(target, name) {
    const member = Reflect.get(target, name); if (typeof member !== 'function') return member;
    return async (...args) => {
      counts[name] = (counts[name] ?? 0) + 1; await hooks[name]?.();
      if (name === 'importKey') buffers.push(args[1]);
      const result = await member.apply(target, args); if (name === 'decrypt') buffers.push(new Uint8Array(result)); return result;
    };
  } });
  return { counts, buffers, provider: { subtle, getRandomValues: webcrypto.getRandomValues.bind(webcrypto) } };
}
const setup = (hooks, store = new Store()) => { const s = spy(hooks); return { ...s, store, service: new EncryptedBackupService(store, s.provider) }; };
const cleared = s => assert.ok(s.buffers.length > 0 && s.buffers.every(bytes => bytes.every(byte => byte === 0)), 'passphrase, key and plaintext buffers are cleared');

test('inspection authenticates the file, returns counts and performs no write, encryption or key retention', async () => {
  const s = setup(), bytes = backup(), before = bytes.slice();
  const value = await s.service.inspect(bytes, fixture.passphrase);
  assert.equal(value.authenticated, true); assert.equal(value.formatVersion, 1); assert.equal(value.sourceProfileId, fixture.envelope.profileId);
  assert.equal(value.recordCount, 1); assert.equal(value.records.preference.unchecked, 1); assert.equal(value.recoverability, 'unchecked');
  assert.equal(value.storedCopy, 'absent'); assert.deepEqual(s.store.calls, ['get']); assert.equal(s.store.rows.size, 0);
  assert.equal(s.counts.encrypt, undefined); assert.equal(s.counts.deriveKey, 1); assert.equal(s.counts.decrypt, 2); cleared(s);
  assert.deepEqual(bytes, before, 'caller bytes stay caller-owned'); assert.doesNotMatch(JSON.stringify(value), /SGVsbG8|Hello|bbbbbbbb/);
  assert.equal(isRecoverySlotHeld(), false);
});

test('a wrong passphrase and changed ciphertext give the same refusal; nothing is inspected or stored', async () => {
  const tampered = clone(fixture.envelope), raw = Buffer.from(tampered.snapshot.ciphertext, 'base64url'); raw[0] ^= 1; tampered.snapshot.ciphertext = raw.toString('base64url');
  const relabelled = { ...clone(fixture.envelope), revision: 9 }, errors = [];
  for (const [file, passphrase] of [[backup(), 'wrong but valid passphrase'], [backup(tampered), fixture.passphrase], [backup(relabelled), fixture.passphrase]]) {
    const s = setup();
    await s.service.inspect(file, passphrase).then(() => assert.fail('must refuse'), error => { errors.push({ name: error.name, code: error.code, message: error.message, keys: Object.keys(error) }); });
    assert.deepEqual(s.store.calls, []); cleared(s);
  }
  assert.equal(errors[0].code, 'AUTHENTICATION_FAILED'); assert.deepEqual(errors[1], errors[0]); assert.deepEqual(errors[2], errors[0]);
});

test('size, format, version, checksum and passphrase bounds refuse before key derivation or storage', async () => {
  const s = setup(), document = JSON.parse(new TextDecoder().decode(backup())), encode = value => new TextEncoder().encode(JSON.stringify(value));
  await failure(s.service.inspect(new Uint8Array(MAX_BACKUP_BYTES + 1), fixture.passphrase), 'LIMIT_EXCEEDED');
  await failure(s.service.inspect(new Uint8Array(), fixture.passphrase), 'INVALID_INPUT');
  await failure(s.service.inspect(encode({ ...document, version: 2 }), fixture.passphrase), 'UNSUPPORTED_VERSION');
  await failure(s.service.inspect(encode({ ...document, checksum: '0'.repeat(64) }), fixture.passphrase), 'CHECKSUM_MISMATCH');
  await failure(s.service.inspect(backup(), 'short'), 'INVALID_INPUT'); await failure(s.service.inspect(backup(), fixture.passphrase, {}), 'INVALID_INPUT');
  assert.equal(s.counts.deriveKey, undefined); assert.deepEqual(s.store.calls, []); assert.equal(isRecoverySlotHeld(), false);
});

test('an older, newer or unrelated copy is labelled against the stored row and never called current', async () => {
  const store = new Store(), vault = new EncryptedVaultService(store, webcrypto, { lifecycle: false }), service = new EncryptedBackupService(store, webcrypto);
  const session = (await vault.create(fixture.passphrase)).value, id = session.profileId;
  const old = await service.export(id), oldRow = clone(store.rows.get(id));
  const put = n => [{ op: 'put', record: { id: String(n).repeat(32), kind: 'preference', schemaVersion: 1, payload: 'e30' } }];
  assert.equal((await vault.commit(session.sessionId, 0, put(1))).ok, true);
  const fresh = await service.export(id); store.calls.length = 0;
  const older = await service.inspect(old, fixture.passphrase); assert.equal(older.storedCopy, 'file-older'); assert.equal(older.revision, 0); assert.equal(older.recordCount, 0);
  assert.equal(older.recoverability, 'empty');
  assert.equal((await service.inspect(fresh, fixture.passphrase)).storedCopy, 'same');
  // The open session survives, and its key made no extra encryption attempt or revision.
  assert.deepEqual(store.calls, ['get', 'get']); assert.equal((await vault.list(session.sessionId)).ok, true);
  assert.equal((await vault.commit(session.sessionId, 1, put(2))).value, 2);
  store.rows.set(id, oldRow); assert.equal((await service.inspect(fresh, fixture.passphrase)).storedCopy, 'file-newer');
  store.rows.set(id, { ...clone(oldRow), keyId: 'f'.repeat(32) }); assert.equal((await service.inspect(fresh, fixture.passphrase)).storedCopy, 'different');
  store.rows.set(id, { damaged: true }); assert.equal((await service.inspect(fresh, fixture.passphrase)).storedCopy, 'unknown');
  store.failGet = true; assert.equal((await service.inspect(fresh, fixture.passphrase)).storedCopy, 'unknown', 'unavailable storage does not hide the file');
  service.dispose(); vault.dispose();
});

test('inspection shares the one recovery slot with every other backup job and keeps it until crypto settles', async () => {
  const entered = deferred(), gate = deferred(), s = setup({ deriveKey: async () => { entered.resolve(); await gate.promise; } }), other = setup();
  const controller = new AbortController(), pending = s.service.inspect(backup(), fixture.passphrase, controller.signal); await entered.promise;
  await failure(other.service.inspect(backup(), fixture.passphrase), 'BUSY');
  await failure(other.service.restore(backup(), fixture.passphrase, fixture.passphrase), 'BUSY');
  controller.abort(); await failure(other.service.inspect(backup(), fixture.passphrase), 'BUSY');
  gate.resolve(); await failure(pending, 'CANCELLED'); cleared(s); assert.deepEqual(s.store.calls, []);
  const release = claimRecoverySlot(); await failure(other.service.inspect(backup(), fixture.passphrase), 'BUSY'); release();
  assert.equal((await other.service.inspect(backup(), fixture.passphrase)).authenticated, true);
});

for (const [name, stop, code] of [
  ['dispose', s => s.service.dispose(), 'LOCKED'],
  ['store invalidation', s => { for (const listener of s.store.listeners) listener(); }, 'LOCKED'],
  ['lost caller authority', s => { s.current = false; }, 'CANCELLED'],
]) test(`${name} during decryption suppresses the result, clears buffers and frees the slot`, async () => {
  const entered = deferred(), gate = deferred(), s = setup({ decrypt: async () => { entered.resolve(); await gate.promise; } }); s.current = true;
  const pending = s.service.inspect(backup(), fixture.passphrase, undefined, () => { if (!s.current) throw new Error('SECRET'); });
  await entered.promise; stop(s); gate.resolve(); await failure(pending, code); cleared(s); assert.equal(isRecoverySlotHeld(), false); assert.deepEqual(s.store.calls, []);
});

test('cancellation while the stored row is read cannot publish a comparison', async () => {
  const s = setup(), controller = new AbortController(), get = s.store.get.bind(s.store);
  s.store.get = async id => { controller.abort(); return get(id); };
  await failure(s.service.inspect(backup(), fixture.passphrase, controller.signal), 'CANCELLED'); cleared(s);
});
