/** A vault that needs a fresh key must reach the page as REKEY_REQUIRED, with manual guidance and no write. */
import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { BackupError, EncryptedBackupService, EncryptedVaultService } from '../../../packages/storage/index.ts';
import { createEnvelope, disposeMaterial, encryptRevision, openEnvelope } from '../../../packages/storage/src/vault-crypto.ts';
import {
  encodeSavedReviewPayload, MAX_ENCRYPTIONS_PER_HANDLE, MAX_REVISION, parseRuntimeMessage, runtimeFailure, SAVED_REVIEW_SCHEMA_VERSION,
} from '../../../packages/schemas/index.ts';
import { createVaultWorkerEndpoint } from '../src/runtime/worker-endpoint.ts';
import { AppRuntime } from '../src/runtime/app-runtime.ts';
import { errorMessage } from '../src/ui/routes.ts';
import { tradePageMessages } from '../src/ui/trade/trade-messages.ts';

const pass = 'local rekey fixture passphrase';
const config = { version: 1, ReleaseEnabled: 0, connectOrigins: [] };
const clone = value => structuredClone(value);
const val = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };
const profileId = '7'.repeat(32), keyId = '8'.repeat(32), savedId = '1'.repeat(32);
const saved = { id: savedId, kind: 'trade', schemaVersion: SAVED_REVIEW_SCHEMA_VERSION, payload: encodeSavedReviewPayload('file', new Uint8Array([1, 2, 3])) };

const cleanups = new Set();
let oldSecure;
beforeEach(() => { oldSecure = Object.getOwnPropertyDescriptor(globalThis, 'isSecureContext'); Object.defineProperty(globalThis, 'isSecureContext', { configurable: true, value: true }); });
afterEach(() => {
  for (const cleanup of cleanups) cleanup(); cleanups.clear();
  if (oldSecure) Object.defineProperty(globalThis, 'isSecureContext', oldSecure); else delete globalThis.isSecureContext;
});

class Store {
  rows = new Map(); attempts = 0;
  async get(id) { return clone(this.rows.get(id)); }
  async listProfileIds() { return Object.freeze({ profileIds: Object.freeze([...this.rows.keys()]), truncated: false }); }
  async add(row, options) { this.attempts++; options?.assertCurrent?.(); this.rows.set(row.profileId, clone(row)); }
  async compareAndSwap(expected, next, options) { this.attempts++; options?.assertCurrent?.(); this.rows.set(next.profileId, clone(next)); }
  subscribeInvalidation() { return () => {}; }
}

/** A real encrypted profile whose stored revision is already the last one this key may write. */
async function cappedStore() {
  const base = { format: 'p2p-offramp-private-records', version: 1, profileId, keyId, revision: 0, records: [] };
  const sealed = await createEnvelope(base, pass, webcrypto);
  const store = new Store();
  try { store.rows.set(profileId, await encryptRevision(sealed.material, { ...base, revision: MAX_REVISION, records: [saved] }, MAX_REVISION - 1)); }
  finally { disposeMaterial(sealed.material); }
  return store;
}

function endpoint(services, send) {
  const messages = [];
  const service = createVaultWorkerEndpoint(message => { messages.push(clone(message)); send?.(message); }, { createServices: () => services });
  cleanups.add(() => service.dispose());
  let requestId = 0;
  return { service, messages, send: async (operation, extra = {}) => { await service.dispatch({ version: 1, requestId: ++requestId, generation: 0, operation, ...extra }); return messages.at(-1); } };
}

async function cappedWorker() {
  const store = await cappedStore();
  const worker = endpoint({ vault: new EncryptedVaultService(store, webcrypto, { lifecycle: false }), backup: new EncryptedBackupService(store) });
  await worker.send('init', { config });
  assert.equal((await worker.send('unlock', { profileId, passphrase: pass })).result.ok, true);
  return { ...worker, store };
}

function refusedWithoutWrite(worker, reply, row) {
  assert.deepEqual(reply.result, { ok: false, error: { code: 'REKEY_REQUIRED', messageKey: 'runtime.error.rekey_required' } });
  assert.equal(worker.store.attempts, 0, 'no write is attempted');
  assert.deepEqual(worker.store.rows.get(profileId), row, 'the stored envelope is unchanged');
}

test('runtime schema carries REKEY_REQUIRED exactly and still rejects unknown codes', () => {
  const response = error => ({ version: 1, requestId: 1, generation: 0, operation: 'deleteTermsReview', kind: 'response', result: { ok: false, error } });
  assert.deepEqual(parseRuntimeMessage(response({ ...runtimeFailure('REKEY_REQUIRED').error })).result, runtimeFailure('REKEY_REQUIRED'));
  assert.equal(parseRuntimeMessage({ version: 1, kind: 'closed', generation: 0, code: 'REKEY_REQUIRED' }).code, 'REKEY_REQUIRED');
  for (const code of ['REKEY', 'rekey_required', 'REKEY_REQUIRED ', 'ALREADY_EXISTS', '', 1, null]) {
    assert.throws(() => parseRuntimeMessage({ version: 1, kind: 'closed', generation: 0, code }));
    assert.throws(() => parseRuntimeMessage(response({ code, messageKey: `runtime.error.${String(code).toLowerCase()}` })));
  }
  assert.throws(() => parseRuntimeMessage(response({ code: 'REKEY_REQUIRED', messageKey: 'runtime.error.storage_unavailable' })));
});

test('Worker reports the revision cap as REKEY_REQUIRED for every encrypted write, writing nothing', async () => {
  const worker = await cappedWorker(), row = clone(worker.store.rows.get(profileId));
  refusedWithoutWrite(worker, await worker.send('saveTermsReview', { profileId, source: 'file', bytes: new Uint8Array([4]) }), row);
  refusedWithoutWrite(worker, await worker.send('deleteTermsReview', { profileId, recordId: savedId }), row);
  const favorites = (await worker.send('listFavoriteReviews', { profileId })).result.value;
  refusedWithoutWrite(worker, await worker.send('setReviewFavorite', { profileId, recordId: savedId, favorite: true, expectedRevision: favorites.revision }), row);
  const templates = (await worker.send('loadTradeTemplates', { profileId })).result.value;
  const change = { kind: 'put-template', slot: 0, defaults: { networkId: 'local-evm', deploymentId: 'escrow-local-v1', assetId: 'native', amountBaseUnits: '123456789', fiatCurrency: 'USD', fiatMinorUnits: '100', fiatScale: 2 } };
  const planned = (await worker.send('previewTradeTemplateChange', { profileId, expectedRevision: templates.revision, change })).result;
  refusedWithoutWrite(worker, await worker.send('commitTradeTemplateChange', { profileId, previewId: val(planned).previewId, expectedRevision: templates.revision,
    consent: { reviewed: true, logicalOnly: true, backupAndRemoteLimitsAcknowledged: true } }), row);
  // The profile stays open for reads and encrypted export: both are needed to move to a fresh key.
  assert.equal((await worker.send('status')).result.value.state, 'unlocked');
  assert.equal((await worker.send('listTermsReviews', { profileId })).result.value.items.length, 1);
  assert.equal((await worker.send('exportEncrypted', { profileId })).result.ok, true);
  assert.equal(worker.store.attempts, 0);
});

test('the revision-cap guidance works: an encrypted export restores into a new profile that can write again', async () => {
  const worker = await cappedWorker(), row = clone(worker.store.rows.get(profileId)), destination = 'local rekey destination passphrase';
  const bytes = (await worker.send('exportEncrypted', { profileId })).result.value.bytes;
  const restored = val((await worker.send('restore', { bytes, sourcePassphrase: pass, destinationPassphrase: destination })).result);
  assert.match(restored.newProfileId, /^[0-9a-f]{32}$/);
  assert.notEqual(restored.newProfileId, profileId);
  assert.equal(restored.records, 1);
  assert.equal((await worker.send('unlock', { profileId: restored.newProfileId, passphrase: destination })).result.ok, true);
  assert.equal((await worker.send('deleteTermsReview', { profileId: restored.newProfileId, recordId: savedId })).result.ok, true);
  assert.deepEqual(worker.store.rows.get(profileId), row, 'the original profile is left as it was');
});

test('Worker carries a backup-service REKEY_REQUIRED unchanged', async () => {
  const unused = async () => { throw Error('unused'); };
  const worker = endpoint({ vault: { unlock: unused, create: unused, listProfiles: unused, captureSession: unused, lock() {}, lockAll() {}, dispose() {} },
    backup: { exportWithStatus: async () => { throw new BackupError('REKEY_REQUIRED'); }, restore: unused, dispose() {} } });
  await worker.send('init', { config });
  assert.equal((await worker.send('exportEncrypted', { profileId })).result.error.code, 'REKEY_REQUIRED');
});

test('REKEY_REQUIRED reaches the page as itself and the open profile is kept', async () => {
  const store = await cappedStore();
  class Port extends EventTarget {
    reply(message) { const data = clone(message); queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data }))); }
    postMessage(command) { void this.worker.dispatch(clone(command)); }
    terminate() { this.worker.dispose(); }
  }
  const port = new Port();
  port.worker = createVaultWorkerEndpoint(message => port.reply(message), { createServices: () => ({ vault: new EncryptedVaultService(store, webcrypto, { lifecycle: false }), backup: new EncryptedBackupService(store) }) });
  const runtime = val(await AppRuntime.start(config, { createWorker: () => port, lifecycle: false }));
  cleanups.add(() => { void runtime.dispose(); });
  val(await runtime.unlock(profileId, pass));
  const result = await runtime.saveTermsReview('file', new Uint8Array([4]));
  assert.deepEqual(result, runtimeFailure('REKEY_REQUIRED'));
  assert.equal(runtime.current.state, 'unlocked');
  assert.equal(store.attempts, 0);
});

test('REKEY_REQUIRED copy gives both manual recoveries and no storage-retry hint', () => {
  for (const text of [errorMessage('REKEY_REQUIRED'), tradePageMessages.savedFailed.REKEY_REQUIRED]) {
    assert.equal(typeof text, 'string', 'missing REKEY_REQUIRED copy');
    for (const other of ['STORAGE_UNAVAILABLE', 'PROTOCOL_ERROR', 'LIMIT_EXCEEDED']) assert.notEqual(text, errorMessage(other));
    assert.match(text, /Nothing was changed/);
    assert.match(text, /[Ll]ock and unlock/);
    assert.match(text, /export an encrypted backup and restore it/);
    assert.match(text, /new profile with a fresh key/);
    assert.doesNotMatch(text, /storage|permission|may have committed|automatic/i);
  }
});

test('the per-unlock encryption budget, the other cause of REKEY_REQUIRED, is fresh again after the next unlock', async () => {
  const base = { format: 'p2p-offramp-private-records', version: 1, profileId, keyId, revision: 0, records: [] };
  const next = { ...base, revision: 1 };
  // Only the per-handle count is under test: skip the AES work while the budget is being used up.
  let spend = false;
  const provider = { getRandomValues: webcrypto.getRandomValues.bind(webcrypto), subtle: new Proxy(webcrypto.subtle, { get(target, name) {
    if (name === 'encrypt') return (...args) => spend ? Promise.resolve(new ArrayBuffer(4112)) : target.encrypt(...args);
    const member = Reflect.get(target, name); return typeof member === 'function' ? member.bind(target) : member;
  } }) };
  const sealed = await createEnvelope(base, pass, provider);
  spend = true;
  try {
    // Sealing the new profile already used one of this handle's encryptions.
    for (let index = 1; index < MAX_ENCRYPTIONS_PER_HANDLE; index++) await encryptRevision(sealed.material, next, 0);
    await assert.rejects(() => encryptRevision(sealed.material, next, 0), error => error.code === 'REKEY_REQUIRED');
  } finally { disposeMaterial(sealed.material); }
  spend = false;
  const reopened = await openEnvelope(sealed.envelope, pass, provider);
  try { assert.equal((await encryptRevision(reopened.material, next, 0)).revision, 1); }
  finally { disposeMaterial(reopened.material); }
});
