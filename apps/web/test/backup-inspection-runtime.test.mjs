/** W17-3: Worker protocol and document runtime for the read-only backup inspection. */
import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { EncryptedVaultService, EncryptedBackupService } from '../../../packages/storage/index.ts';
import { createVaultWorkerEndpoint } from '../src/runtime/worker-endpoint.ts';
import { AppRuntime } from '../src/runtime/app-runtime.ts';
import { capturePendingMetadata } from '../src/runtime/pending-metadata.ts';
import { MAX_BACKUP_BYTES } from '../../../packages/schemas/index.ts';
const fixture = JSON.parse(await readFile(new URL('../../../packages/storage/test/fixtures/vault-python-v1.json', import.meta.url)));
const clone = value => structuredClone(value), PROFILE = fixture.envelope.profileId, config = { version: 1, ReleaseEnabled: 0, connectOrigins: [] };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
class Store {
  rows = new Map([[PROFILE, clone(fixture.envelope)]]); writes = 0;
  async get(id) { return clone(this.rows.get(id)); }
  async listProfileIds() { return { profileIds: [...this.rows.keys()], truncated: false }; }
  async add() { this.writes++; } async compareAndSwap() { this.writes++; }
  subscribeInvalidation() { return () => {}; }
}
let prior;
beforeEach(() => { prior = Object.getOwnPropertyDescriptor(globalThis, 'isSecureContext'); Object.defineProperty(globalThis, 'isSecureContext', { configurable: true, value: true }); });
afterEach(() => { if (prior) Object.defineProperty(globalThis, 'isSecureContext', prior); else delete globalThis.isSecureContext; });
function services(gate) {
  const store = new Store(), vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
  const subtle = new Proxy(crypto.subtle, { get(target, name) { const member = Reflect.get(target, name); if (typeof member !== 'function') return member;
    return async (...args) => { if (name === 'deriveKey' && gate) { gate.entered.resolve(); await gate.open.promise; } return member.apply(target, args); }; } });
  const backup = new EncryptedBackupService(store, { subtle, getRandomValues: crypto.getRandomValues.bind(crypto) });
  // The ciphertext copy that the Worker's command parser owns, exactly as the service receives it.
  const inspected = [], inspect = backup.inspect.bind(backup); backup.inspect = (bytes, ...rest) => { inspected.push(bytes); return inspect(bytes, ...rest); };
  return { store, vault, backup, inspected };
}
/** Real endpoint behind the structured-clone boundary of a Worker port. */
class Port extends EventTarget {
  sent = []; terminated = false;
  constructor(parts) { super(); this.endpoint = createVaultWorkerEndpoint(message => { if (!this.terminated) this.dispatchEvent(new MessageEvent('message', { data: clone(message) })); }, { createServices: () => parts }); }
  postMessage(message) { this.sent.push(message.operation); void this.endpoint.dispatch(clone(message)); }
  terminate() { this.terminated = true; this.endpoint.dispose(); }
}
async function start(gate) {
  const parts = services(gate), port = new Port(parts), started = await AppRuntime.start(config, { createWorker: () => port, lifecycle: false });
  assert.equal(started.ok, true); return { ...parts, port, runtime: started.value };
}
const gated = () => ({ entered: deferred(), open: deferred() });
const file = async s => new EncryptedBackupService(s.store).export(PROFILE);

test('inspection works while locked, creates no session and clears the Worker ciphertext copy', async () => {
  const s = await start(), bytes = await file(s), before = bytes.slice();
  const result = await s.runtime.inspectBackup(bytes, fixture.passphrase);
  assert.equal(result.ok, true); assert.equal(result.value.storedCopy, 'same'); assert.equal(result.value.sourceProfileId, PROFILE);
  assert.equal(s.runtime.current.state, 'locked'); assert.equal(s.store.writes, 0); assert.deepEqual(bytes, before);
  assert.equal(s.inspected.length, 1); assert.ok(s.inspected[0].every(byte => byte === 0), 'the Worker-owned copy is cleared');
  const metadata = capturePendingMetadata({ version: 1, requestId: 1, generation: 0, operation: 'inspectBackup', bytes, passphrase: fixture.passphrase });
  assert.deepEqual(metadata, { operation: 'inspectBackup', generation: 0 }); await s.runtime.dispose();
});

test('an open session and its verification fact survive success, refusal and cancellation', async () => {
  const s = await start(), bytes = await file(s); await s.runtime.unlock(PROFILE, fixture.passphrase); const handle = s.runtime.current.handle;
  assert.equal((await s.runtime.verifyBackup(bytes, fixture.passphrase)).ok, true);
  assert.equal((await s.runtime.inspectBackup(bytes, fixture.passphrase)).ok, true);
  assert.equal((await s.runtime.inspectBackup(bytes, 'wrong but valid passphrase')).error.code, 'AUTHENTICATION_FAILED');
  const aborted = new AbortController(); aborted.abort(); assert.equal((await s.runtime.inspectBackup(bytes, fixture.passphrase, aborted.signal)).error.code, 'CANCELLED');
  assert.equal(s.runtime.isCurrent(handle), true); assert.notEqual((await s.runtime.checkBackupVerification()).value.verification, null);
  assert.equal(s.port.sent.includes('lock'), false); assert.equal(s.store.writes, 0); await s.runtime.dispose();
});

test('cancelling running crypto answers at once, keeps the session and admission, then drops the late result', async () => {
  const gate = gated(), s = await start(gate), bytes = await file(s); await s.runtime.unlock(PROFILE, fixture.passphrase); const handle = s.runtime.current.handle;
  const controller = new AbortController(), pending = s.runtime.inspectBackup(bytes, fixture.passphrase, controller.signal); await gate.entered.promise;
  controller.abort(); assert.deepEqual((await pending).error.code, 'CANCELLED'); assert.equal(s.runtime.isCurrent(handle), true);
  assert.equal((await s.runtime.listProfiles()).error.code, 'BUSY'); assert.equal((await s.runtime.unlock(PROFILE, fixture.passphrase)).error.code, 'BUSY');
  assert.equal(s.runtime.isCurrent(handle), true, 'a refused unlock did not drop the visible selection');
  const answered = new Promise(done => s.port.addEventListener('message', done, { once: true }));
  gate.open.resolve(); await answered; assert.equal((await s.runtime.listProfiles()).ok, true); assert.equal(s.runtime.isCurrent(handle), true); await s.runtime.dispose();
});

for (const stop of ['lock', 'dispose']) test(`${stop} during inspection refuses it and publishes nothing late`, async () => {
  const gate = gated(), s = await start(gate), bytes = await file(s), pending = s.runtime.inspectBackup(bytes, fixture.passphrase); await gate.entered.promise;
  const late = []; s.port.addEventListener('message', event => { if (event.data.operation === 'inspectBackup') late.push(event.data); });
  const stopping = s.runtime[stop](); assert.equal((await pending).error.code, 'LOCKED'); await stopping; gate.open.resolve();
  await new Promise(done => setTimeout(done, 1200)); assert.deepEqual(late, []); assert.ok(s.inspected[0].every(byte => byte === 0));
  if (stop === 'lock') await s.runtime.dispose();
});

test('oversized files and unusable passphrases are refused before a Worker message', async () => {
  const s = await start(), sent = s.port.sent.length;
  assert.equal((await s.runtime.inspectBackup(new Uint8Array(MAX_BACKUP_BYTES + 1), fixture.passphrase)).ok, false);
  assert.equal((await s.runtime.inspectBackup(new Uint8Array([1]), 'short')).error.code, 'INVALID_INPUT'); assert.equal(s.port.sent.length, sent);
  assert.equal((await s.runtime.inspectBackup(new Uint8Array([1]), fixture.passphrase)).error.code, 'INVALID_INPUT'); await s.runtime.dispose();
});
