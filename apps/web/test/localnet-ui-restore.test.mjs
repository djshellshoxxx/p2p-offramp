import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { setImmediate as turn } from 'node:timers/promises';
import { transformWithOxc } from 'vite';
import { LocalnetController } from '../src/localnet/controller.ts';
import { localnetConfigDocument, parseLocalnetConfig } from '../src/localnet/config.ts';
import { runLocalnetUiCommand } from '../src/localnet/ui-command.ts';
import { MAX_BACKUP_BYTES, decodeIdentityPayload, encodeIdentityPayload } from '../../../packages/schemas/index.ts';
import { EncryptedBackupService, EncryptedVaultService } from '../../../packages/storage/index.ts';
import { VaultStorageError } from '../../../packages/storage/src/idb-vault-store.ts';

const PASS = 'public synthetic restore cancellation source';
const DEST = 'public synthetic restore cancellation destination';
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
function memoryStore() {
  const rows = new Map();
  return { rows,
    async get(id) { return structuredClone(rows.get(id)); },
    async add(row, options) { options?.assertCurrent?.(); if (rows.has(row.profileId)) throw new VaultStorageError('ALREADY_EXISTS'); rows.set(row.profileId, structuredClone(row)); },
    async compareAndSwap(before, after, options) {
      options?.assertCurrent?.(); if (options?.signal?.aborted) throw new VaultStorageError('CANCELLED');
      if (JSON.stringify(rows.get(before.profileId)) !== JSON.stringify(before)) throw new VaultStorageError('CONFLICT');
      rows.set(after.profileId, structuredClone(after));
    },
    async listProfileIds() { return { profileIds: [...rows.keys()], truncated: false }; },
    subscribeInvalidation: () => () => {},
  };
}
function owner(config, store) {
  return new LocalnetController(config, {
    async request() { assert.fail('A backup operation must not access the wallet.'); }, on() {}, removeListener() {},
  }, { store, connectRelay() { throw new Error('Offline restore fixture'); } });
}
async function fixture() {
  const registryJson = await readFile(new URL('../../../packages/domain/test/fixtures/local-evm-scenario/registry.json', import.meta.url), 'utf8');
  const raw = JSON.parse(registryJson), runtime = raw.networks[0].deployments[0].runtime.keccak256;
  const config = await parseLocalnetConfig(localnetConfigDocument({ registryJson,
    registrySha256: createHash('sha256').update(registryJson).digest('hex'),
    escrowLayouts: { [runtime]: 'canonical-get-trade-v1' }, relayUrl: 'ws://127.0.0.1:18501/' }));
  const store = memoryStore(), controller = owner(config, store);
  const created = await controller.dispatch({ type: 'profile.create', passphrase: PASS }); assert.equal(created.ok, true);
  const exported = await controller.dispatch({ type: 'backup.export' }); assert.equal(exported.ok, true);
  assert.equal(exported.backupAuthentication, 'not-checked');
  return { config, store, controller, created, bytes: exported.backupBytes };
}
// Execute the actual two UI handlers with render-only hook stubs. This proves their command ordering,
// using the real encrypted controller below; DOM/IndexedDB/browser qualification remains separate.
async function mountedUi(env, file) {
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('type Send =')).replace('export function LocalnetRoot', 'function LocalnetRoot');
  const emitted = (await transformWithOxc(body, 'LocalnetRoot.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } })).code;
  let latest = env.created.snapshot;
  const calls = [], client = {
    snapshot: () => latest,
    request(command) {
      calls.push(command.type);
      client.lastRequest = env.controller.dispatch(structuredClone(command)).then(result => { latest = result.snapshot; return result; });
      return client.lastRequest;
    },
  };
  let states = [], stateAt = 0, refAt = 0;
  const refs = [{ current: client }, { current: false }, { current: 0 }];
  const context = {
    useState(initial) { const index = stateAt++; return [index < states.length ? states[index] : initial, () => {}]; },
    useRef: () => refs[refAt++] ?? { current: null }, useEffect() {},
    LocalnetWalletPicker: 'wallet-picker',
    MAX_BACKUP_BYTES, Uint8Array, Date, FormData, useCallback: fn => fn, LocalBackupVerification: 'verify-backup', LockedBackup() {}, runLocalnetUiCommand, LOCALNET_BANNER: 'Local test fixture', React: { Fragment: 'fragment' },
    jsx: (type, props, ...children) => ({ type, props: { ...props, children } }), setTimeout,
  };
  runInNewContext(`${emitted}\nglobalThis.Root = LocalnetRoot;`, context);
  const find = (node, predicate) => {
    if (Array.isArray(node)) return node.map(child => find(child, predicate)).find(Boolean);
    if (!node || typeof node !== 'object') return undefined;
    return predicate(node) ? node : find(node.props?.children, predicate);
  };
  const render = snapshot => {
    // Inject the session and wallet availability. Keep the component's own picker, pending and clock defaults.
    states = [env.config, snapshot, '', null, true]; stateAt = 0; refAt = 0;
    return context.Root();
  };
  const root = render(latest), panel = find(root, node => node.type?.name === 'BackupPanel');
  states = [PASS, DEST, file, '', false]; stateAt = 0;
  const rendered = panel.type(panel.props), form = find(rendered, node => node.type === 'form');
  return { client, calls, find, render, submit: () => form.props.onSubmit({ preventDefault() {} }), send: panel.props.send,
    workerSnapshot: snapshot => { latest = snapshot; } };
}

for (const interruption of ['lock', 'worker idle lock']) test(`pending backup file read cannot restore after ${interruption}`, async () => {
  const env = await fixture(), read = deferred(), started = deferred(), raw = env.bytes.slice();
  try {
    const ui = await mountedUi(env, { size: raw.length, arrayBuffer() { started.resolve(); return read.promise; } });
    ui.submit(); await started.promise; assert.deepEqual(ui.calls, []);
    const locked = interruption === 'lock' ? await ui.send({ type: 'profile.lock' }) : await env.controller.dispatch({ type: 'profile.lock' });
    assert.equal(locked.snapshot.phase, 'locked'); ui.workerSnapshot(locked.snapshot);
    read.resolve(raw.buffer); await turn(); await turn(); await ui.client.lastRequest;
    assert.equal(ui.calls.includes('backup.restore'), false, 'the stale file continuation must never dispatch restore');
    assert.equal(env.controller.snapshot().phase, 'locked'); assert.equal(env.store.rows.size, 1);
    assert.equal(raw.every(byte => byte === 0), true, 'discard the file bytes after cancellation');
  } finally { read.resolve(raw.buffer); env.controller.dispose(); }
});

const restore = env => ({ type: 'backup.restore', bytes: env.bytes, sourcePassphrase: PASS, destinationPassphrase: DEST });
const adopt = (profileId, sourceProfileId) => ({ type: 'profile.adoptRestored', profileId, sourceProfileId, passphrase: DEST, confirmed: true });
const unlock = profileId => ({ type: 'profile.unlock', profileId, passphrase: DEST });

test('G03 committed add survives lock before adoption, with a scalar receipt and explicit authenticated recovery after restart', async t => {
  const env = await fixture(), { store, controller, created } = env;
  t.after(() => controller.dispose());
  const source = created.snapshot.profileId, original = structuredClone(store.rows.get(source));
  const add = store.add.bind(store);
  store.add = async (...args) => { await add(...args); await controller.dispatch({ type: 'profile.lock' }); };
  const restored = await controller.dispatch(restore(env));
  const id = restored.restoredProfileId;
  assert.equal(restored.ok, true); assert.match(id, /^[0-9a-f]{32}$/); assert.notEqual(id, source);
  assert.equal(restored.snapshot.profileId, null); assert.equal(restored.snapshot.publicKey, null);
  assert.equal(restored.snapshot.restoredProfileId, id); assert.ok(restored.snapshot.profileIds.includes(id));
  assert.equal(store.rows.get(id).revision, 0); assert.equal(store.rows.size, 2);
  const ui = await mountedUi(env);
  const locked = ui.render(restored.snapshot);
  assert.equal(ui.find(locked, node => node.type === 'wallet-picker').props.disabled, false);
  const notice = ui.find(locked, node => node.props?.role === 'status');
  assert.ok(JSON.stringify(notice).includes(id)); assert.match(JSON.stringify(notice), /It is locked/);
  controller.dispose();

  const restarted = owner(env.config, store); t.after(() => restarted.dispose());
  const initial = await restarted.dispatch({ type: 'status' });
  assert.equal(initial.snapshot.restoredProfileId, undefined, 'no persistent active profile or inferred provenance');
  assert.equal((await restarted.dispatch(unlock(id))).code, 'INVALID_IDENTITY');
  const command = adopt(id, source);
  for (const changes of [{ confirmed: false }, { confirmed: undefined }, { sourceProfileId: id },
    { sourceProfileId: 'X'.repeat(32) }, { profileId: 'bad' }, { identityRecordId: '00'.repeat(16) }]) {
    assert.equal((await restarted.dispatch({ ...command, ...changes })).code, 'INVALID_INPUT');
  }
  assert.equal((await restarted.dispatch({ ...command, passphrase: PASS })).code, 'AUTHENTICATION_FAILED');
  assert.equal((await restarted.dispatch({ ...command, sourceProfileId: '11'.repeat(16) })).code, 'INVALID_IDENTITY');
  const get = store.get.bind(store);
  store.get = key => get(key === '22'.repeat(16) ? id : key);
  assert.equal((await restarted.dispatch({ ...command, profileId: '22'.repeat(16) })).code, 'INVALID_IDENTITY');
  store.get = get;
  assert.equal(store.rows.get(id).revision, 0, 'no failed attempt can write the destination');
  const recovered = await restarted.dispatch(command);
  assert.equal(recovered.ok, true); assert.equal(recovered.snapshot.profileId, id);
  assert.equal(recovered.snapshot.publicKey, created.snapshot.publicKey); assert.equal(recovered.snapshot.wallet, null);
  assert.equal(store.rows.get(id).revision, 1); assert.equal(store.rows.size, 2);
  await restarted.dispatch({ type: 'profile.lock' });
  assert.equal((await restarted.dispatch(command)).code, 'INVALID_IDENTITY', 'adoption never reruns at nonzero revision');
  assert.equal((await restarted.dispatch(unlock(id))).snapshot.publicKey, created.snapshot.publicKey);
  assert.equal(store.rows.get(id).revision, 1); assert.deepEqual(store.rows.get(source), original);
});

test('G03 uncertain add disarms another import until a complete fresh inventory, without attributing any listed ID', async t => {
  const env = await fixture(), { controller, store } = env; t.after(() => controller.dispose());
  const add = store.add.bind(store), list = store.listProfileIds.bind(store); let writes = 0;
  store.add = async (...args) => { await add(...args); writes++; throw new VaultStorageError('STORAGE_UNAVAILABLE'); };
  const failed = await controller.dispatch(restore(env));
  assert.equal(failed.code, 'STORAGE_UNAVAILABLE'); assert.equal(failed.snapshot.restoreUncertain, true);
  assert.equal(failed.snapshot.restoredProfileId, undefined); assert.equal(failed.snapshot.profileId, null);
  assert.equal((await controller.dispatch(restore(env))).code, 'RESTORE_INVENTORY_REQUIRED');
  store.listProfileIds = async () => { throw new VaultStorageError('STORAGE_UNAVAILABLE'); };
  assert.equal((await controller.dispatch({ type: 'status' })).snapshot.restoreUncertain, true);
  store.listProfileIds = async () => ({ profileIds: [env.created.snapshot.profileId], truncated: true });
  assert.equal((await controller.dispatch({ type: 'status' })).snapshot.restoreUncertain, true);
  assert.equal((await controller.dispatch(restore(env))).code, 'RESTORE_INVENTORY_REQUIRED');
  store.listProfileIds = list;
  const checked = (await controller.dispatch({ type: 'status' })).snapshot;
  assert.deepEqual(checked.profileIds, [...store.rows.keys()]); assert.equal(checked.restoredProfileId, undefined);
  assert.equal(checked.restoreUncertain, undefined); assert.equal(writes, 1); assert.equal(checked.profileId, null);
  const wrong = await controller.dispatch({ ...restore(env), sourcePassphrase: DEST });
  assert.equal(wrong.code, 'AUTHENTICATION_FAILED'); assert.equal(wrong.snapshot.restoreUncertain, undefined);
  assert.equal(writes, 1);
});

test('G03 adoption conflict preserves the saved profile and a late lock after CAS cannot expose its identity', async t => {
  const env = await fixture(), { store, controller } = env; t.after(() => controller.dispose());
  const swap = store.compareAndSwap.bind(store);
  store.compareAndSwap = async () => { throw new VaultStorageError('CONFLICT'); };
  const restored = await controller.dispatch(restore(env)), id = restored.restoredProfileId;
  assert.equal(restored.ok, true); assert.equal(restored.snapshot.error, 'CONFLICT');
  assert.equal(restored.snapshot.profileId, null); assert.equal(restored.snapshot.restoredProfileId, id);
  assert.equal(store.rows.get(id).revision, 0);
  store.compareAndSwap = async (...args) => { await swap(...args); await controller.dispatch({ type: 'profile.lock' }); };
  const late = await controller.dispatch(adopt(id, env.created.snapshot.profileId));
  assert.equal(late.ok, false); assert.equal(late.snapshot.profileId, null); assert.equal(late.snapshot.publicKey, null);
  assert.equal(late.snapshot.restoredProfileId, id); assert.equal(store.rows.get(id).revision, 1);
  assert.equal((await controller.dispatch(unlock(id))).snapshot.publicKey, env.created.snapshot.publicKey);
  assert.equal(store.rows.size, 2);
});

test('G03 never mints or adopts a missing, ambiguous, misbound or mismatched identity from authenticated backup data', async t => {
  const env = await fixture(), { store, controller, created } = env; t.after(() => controller.dispose());
  await controller.dispatch({ type: 'profile.lock' });
  const vault = new EncryptedVaultService(store, crypto, { lifecycle: false }), backup = new EncryptedBackupService(store);
  t.after(() => { vault.dispose(); backup.dispose(); });
  const source = created.snapshot.profileId;
  const { sessionId, revision } = (await vault.unlock(source, PASS)).value;
  const [record] = (await vault.list(sessionId, 'identity')).value;
  const identity = decodeIdentityPayload(record.payload), otherId = '33'.repeat(16);
  const put = (changes, id = record.id) => ({ op: 'put', record: { ...record, id, payload: encodeIdentityPayload({ ...identity, ...changes }) } });
  let current = revision;
  for (const mutations of [
    [put({ state: 'retired' })],
    [put({ identityRecordId: otherId })],
    [put({ publicKey: '44'.repeat(32) })],
    [put({}), put({ identityRecordId: otherId }, otherId)],
  ]) {
    current = (await vault.commit(sessionId, current, mutations)).value;
    const saved = await controller.dispatch({ ...restore(env), bytes: await backup.export(source) });
    assert.equal(saved.ok, true); assert.equal(saved.snapshot.profileId, null); assert.equal(saved.snapshot.error, 'INVALID_IDENTITY');
    const id = saved.restoredProfileId;
    assert.equal((await controller.dispatch(adopt(id, source))).code, 'INVALID_IDENTITY');
    assert.equal((await controller.dispatch(unlock(id))).code, 'INVALID_IDENTITY');
    assert.equal(store.rows.get(id).revision, 0);
  }
});

test('current backup file read restores through the real encrypted controller into a fresh profile', async () => {
  const env = await fixture(), read = deferred(), started = deferred(), raw = env.bytes.slice();
  try {
    const ui = await mountedUi(env, { size: raw.length, arrayBuffer() { started.resolve(); return read.promise; } });
    ui.submit(); await started.promise; assert.deepEqual(ui.calls, []);
    read.resolve(raw.buffer); await turn(); await turn(); const restored = await ui.client.lastRequest; await turn();
    assert.deepEqual(ui.calls, ['backup.restore']); assert.equal(restored.ok, true, JSON.stringify(restored));
    assert.notEqual(restored.snapshot.profileId, env.created.snapshot.profileId);
    assert.equal(restored.snapshot.publicKey, env.created.snapshot.publicKey); assert.equal(env.store.rows.size, 2);
    assert.equal(raw.every(byte => byte === 0), true);
  } finally { read.resolve(raw.buffer); env.controller.dispose(); }
});
