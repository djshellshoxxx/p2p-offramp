import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { setImmediate as turn } from 'node:timers/promises';
import { transformWithOxc } from 'vite';
import { createSolanaRecoveryClient } from '../src/solana-localnet/client.ts';
import { SolanaRecoveryController } from '../src/solana-localnet/controller.ts';
import { parseSolanaLocalnetConfig, solanaLocalnetConfigDocument } from '../src/solana-localnet/config.ts';
import { configOption } from './solana-localnet-support.mjs';
import { MAX_BACKUP_BYTES } from '../../../packages/schemas/index.ts';
import { VaultStorageError } from '../../../packages/storage/src/idb-vault-store.ts';
import { LOCAL_RESTORE_UNCERTAIN, localRestoreRefusal } from '../src/ui/local-restore-outcome.ts';

const PASS = 'public synthetic Solana restore source passphrase';
const DEST = 'public synthetic Solana restore destination passphrase';
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const success = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result; };
function memoryStore() {
  const rows = new Map();
  return { rows, async get(id) { return structuredClone(rows.get(id)); },
    async add(row, options) { options?.assertCurrent?.(); assert.equal(rows.has(row.profileId), false); rows.set(row.profileId, structuredClone(row)); },
    async compareAndSwap(before, after, options) {
      options?.assertCurrent?.();
      if (JSON.stringify(rows.get(before.profileId)) !== JSON.stringify(before)) throw new VaultStorageError('CONFLICT');
      rows.set(after.profileId, structuredClone(after));
    },
    async addWithSource(source, next, options) { assert.deepEqual(rows.get(source.profileId), source); await this.add(next, options); },
    async listProfileIds() { return { profileIds: [...rows.keys()].sort(), truncated: false }; },
    subscribeInvalidation: () => () => {},
  };
}

// Execute the maintained component and client, with render-only hooks and controlled message delivery.
// The controller and encrypted backup operations are real; this is not DOM, IndexedDB or browser proof.
async function mounted(t) {
  const documentConfig = solanaLocalnetConfigDocument(configOption()), config = await parseSolanaLocalnetConfig(documentConfig);
  const data = memoryStore(), outputs = [], createdClient = deferred(), lifecycle = new EventTarget();
  let worker, client, walletCalls = 0, rpcCalls = 0;
  const wallet = { name: 'Synthetic sign-only fixture', accounts: [], features: {
    'standard:connect': { version: '1.0.0', async connect() { walletCalls++; throw Error('Unexpected wallet call'); } },
    'standard:events': { version: '1.0.0', on() { return () => {}; } },
    'solana:signTransaction': { version: '1.0.0', async signTransaction() { walletCalls++; throw Error('Unexpected wallet call'); } },
  } };
  const controller = new SolanaRecoveryController(
    config,
    wallet,
    { async request() { rpcCalls++; throw Error('Unexpected RPC'); } },
    { async sendTransaction() { rpcCalls++; throw Error('Unexpected send'); } },
    { store: data, onSnapshot: snapshot => outputs.push({ kind: 'snapshot', snapshot: structuredClone(snapshot) }) },
  );
  const originalId = success(await controller.dispatch({ type: 'profile.create', passphrase: PASS })).snapshot.profileId;
  const backup = success(await controller.dispatch({ type: 'backup.export' })).backupBytes;
  outputs.length = 0;
  class ControlledWorker {
    listeners = new Map(); posted = []; at = 0;
    constructor(url, options) { assert.ok(url.pathname.endsWith('/solana-localnet.worker.ts')); assert.equal(options.type, 'module'); worker = this; }
    addEventListener(type, callback) { this.listeners.set(type, callback); }
    removeEventListener(type, callback) { if (this.listeners.get(type) === callback) this.listeners.delete(type); }
    postMessage(value) { this.posted.push(structuredClone(value)); }
    terminate() { this.terminated = true; }
    emit(value) { this.listeners.get('message')?.({ data: structuredClone(value) }); }
    async execute() {
      const input = this.posted[this.at++]; assert.equal(input.kind, 'command');
      const result = await controller.dispatch(input.command); outputs.push({ kind: 'result', id: input.id, result }); return result;
    }
    deliver() { for (const value of outputs.splice(0)) this.emit(value); }
  }
  const globals = new Map(['Worker', 'addEventListener', 'removeEventListener'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, { Worker: ControlledWorker, addEventListener: lifecycle.addEventListener.bind(lifecycle), removeEventListener: lifecycle.removeEventListener.bind(lifecycle) });
  const source = await readFile(new URL('../src/solana-localnet/SolanaLocalnetRoot.tsx', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('function download')).replace('export function SolanaLocalnetRoot', 'function SolanaLocalnetRoot');
  const emitted = (await transformWithOxc(body, 'SolanaLocalnetRoot.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } })).code;
  const states = [], refs = [], effects = [];
  let stateAt = 0, refAt = 0, effectAt = 0, live = true;
  const document = Object.assign(new EventTarget(), { hidden: false, createElement: () => ({ click() {} }) });
  const context = {
    useState(initial) { const at = stateAt++; if (!(at in states)) states[at] = initial; return [states[at], value => { if (live) states[at] = typeof value === 'function' ? value(states[at]) : value; }]; },
    useRef(initial) { const at = refAt++; return refs[at] ??= { current: initial }; },
    useEffect(callback) { const at = effectAt++; effects[at] ??= { callback }; },
    MAX_BACKUP_BYTES, Uint8Array, Blob, URL: { createObjectURL: () => 'blob:unit-fixture', revokeObjectURL() {} }, document, setTimeout,
    SOLANA_LOCALNET_BANNER: 'Local fixture', __P2P_SOLANA_LOCALNET_CONFIG__: documentConfig,
    parseSolanaLocalnetConfig, createSolanaRecoveryClient(...args) { client = createSolanaRecoveryClient(...args); createdClient.resolve(); return client; },
    discoverSolanaWallets(onChange) { onChange([{ id: 1, name: wallet.name, wallet }]); return () => {}; },
    useCallback: fn => fn, LocalBackupVerification: 'verify-backup', LockedBackup: 'locked-backup', React: { Fragment: 'fragment' }, jsx: (type, props, ...children) => ({ type, props: { ...props, children } }),
    LOCAL_RESTORE_UNCERTAIN, localRestoreRefusal,
  };
  runInNewContext(`${emitted}\nglobalThis.Root = SolanaLocalnetRoot;`, context);
  const find = (node, predicate) => {
    if (Array.isArray(node)) return node.map(child => find(child, predicate)).find(Boolean);
    if (!node || typeof node !== 'object') return undefined;
    return predicate(node) ? node : find(node.props?.children, predicate);
  };
  const words = node => Array.isArray(node) ? node.map(words).join('') : typeof node === 'string' ? node : node?.props ? words(node.props.children) : '';
  const render = () => {
    stateAt = refAt = effectAt = 0; const root = context.Root();
    for (const effect of effects) if (!effect.ran) { effect.ran = true; effect.stop = effect.callback(); }
    return root;
  };
  const node = predicate => { const found = find(render(), predicate); assert.ok(found, 'expected maintained UI control'); return found; };
  const input = label => find(node(n => n.type === 'label' && words(n).startsWith(label)), n => n.type === 'input');
  const button = label => node(n => n.type === 'button' && words(n) === label);
  const fill = (label, value) => input(label).props.onChange({ target: { value } });
  const select = (id, value) => node(n => n.type === 'select' && n.props.id === id).props.onChange({ target: { value } });
  const chooseFile = file => { const target = { files: [file], value: file.name ?? 'public-fixture.backup' }; return input('Encrypted backup').props.onChange({ target, currentTarget: target }); };
  const flush = async () => { const result = await worker.execute(); worker.deliver(); await turn(); return result; };
  const unmount = () => { if (live) { for (const effect of effects) effect.stop?.(); live = false; } };
  t.after(() => {
    unmount(); client?.dispose(); controller.dispose();
    for (const [key, descriptor] of globals) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; }
    assert.equal(walletCalls, 0); assert.equal(rpcCalls, 0);
  });
  render(); select('solana-wallet-choice', '1'); button('Use selected wallet').props.onClick();
  await createdClient.promise; await flush();
  select('solana-profile-choice', originalId); fill('Profile passphrase', PASS); button('Unlock recovery profile').props.onClick();
  success(await flush()); assert.equal(client.snapshot().profileId, originalId);
  const text = () => words(render());
  const alert = () => find(render(), n => n.props?.role === 'alert');
  const options = id => find(render(), n => n.type === 'select' && n.props.id === id).props.children.flat(Infinity).filter(n => n?.type === 'option').map(n => n.props.value);
  return { render, input, button, fill, select, chooseFile, flush, unmount, worker, controller, data, client, backup, originalId, text, alert, words, options,
    hide() { document.hidden = true; document.dispatchEvent(new Event('visibilitychange')); },
    async lock() { button('Lock profile').props.onClick(); return success(await flush()); },
  };
}

test('immediate profile redaction does not admit restore input before the lock acknowledgment', async t => {
  const ui = await mounted(t);
  ui.button('Lock profile').props.onClick();
  const beforeAck = { profileId: ui.render().props['data-profile-id'], busy: ui.render().props['aria-busy'],
    inputDisabled: !!ui.input('Encrypted backup').props.disabled };
  assert.equal(beforeAck.profileId, '', 'private projection disappears synchronously');
  if (!beforeAck.inputDisabled) {
    await ui.chooseFile({ size: ui.backup.length, arrayBuffer: async () => ui.backup.slice().buffer });
    ui.fill('Backup passphrase', PASS); ui.fill('New profile passphrase', DEST);
    assert.equal(ui.button('Restore with a fresh key').props.disabled, false, 'RED witness: restore was admitted before acknowledgment');
  }
  await ui.flush();
  const witness = { ...beforeAck, sourceAfterAcknowledgment: ui.input('Backup passphrase').props.value,
    destinationAfterAcknowledgment: ui.input('New profile passphrase').props.value,
    restoreDisabledAfterAcknowledgment: ui.button('Restore with a fresh key').props.disabled };
  assert.equal(beforeAck.busy, true, JSON.stringify(witness));
  assert.equal(beforeAck.inputDisabled, true);
  assert.equal(ui.render().props['aria-busy'], false);
  await ui.chooseFile({ size: ui.backup.length, arrayBuffer: async () => ui.backup.slice().buffer });
  ui.fill('Backup passphrase', PASS); ui.fill('New profile passphrase', DEST);
  assert.equal(ui.button('Restore with a fresh key').props.disabled, false);
  ui.button('Restore with a fresh key').props.onClick(); const restored = success(await ui.flush());
  assert.notEqual(restored.snapshot.profileId, ui.originalId); assert.equal(ui.data.rows.size, 2);
  assert.equal(ui.client.snapshot().profileId, restored.snapshot.profileId);
});

test('restore clears the selected UI buffer after cloning intact bytes into the Worker command', async t => {
  const ui = await mounted(t); await ui.lock();
  const selected = ui.backup.slice(), expected = selected.slice();
  await ui.chooseFile({ size: selected.length, arrayBuffer: async () => selected.buffer });
  ui.fill('Backup passphrase', PASS); ui.fill('New profile passphrase', DEST);
  ui.button('Restore with a fresh key').props.onClick();
  const sent = ui.worker.posted.at(-1).command;
  assert.equal(sent.type, 'backup.restore'); assert.deepEqual(sent.bytes, expected);
  assert.equal(selected.every(byte => byte === 0), true, 'document copy is discarded immediately after synchronous postMessage cloning');
  const restored = success(await ui.flush());
  assert.notEqual(restored.snapshot.profileId, ui.originalId); assert.equal(ui.data.rows.size, 2);
  assert.equal(ui.client.snapshot().profileId, restored.snapshot.profileId);
  assert.equal(ui.render().props['aria-busy'], false);
});

for (const interruption of ['visibility lock', 'unmount', 'profile opening']) test(`a late backup file read is disposed after ${interruption}`, async t => {
  const ui = await mounted(t); await ui.lock();
  const read = deferred(), raw = ui.backup.slice();
  const loading = ui.chooseFile({ size: raw.length, arrayBuffer: () => read.promise });
  if (interruption === 'visibility lock') { ui.hide(); await ui.flush(); }
  else if (interruption === 'unmount') ui.unmount();
  else {
    ui.select('solana-profile-choice', ui.originalId); ui.fill('Profile passphrase', PASS);
    ui.button('Unlock recovery profile').props.onClick(); success(await ui.flush());
  }
  read.resolve(raw.buffer); await loading; await turn();
  assert.equal(raw.every(byte => byte === 0), true, 'a private file continuation cannot retain bytes across a revoked input scope');
  assert.equal(ui.worker.posted.some(item => item.command?.type === 'backup.restore'), false);
  assert.equal(ui.data.rows.size, 1);
});

async function prepareRestore(ui, bytes = ui.backup, source = PASS) {
  const selected = bytes.slice();
  await ui.chooseFile({ size: selected.length, arrayBuffer: async () => selected.buffer });
  ui.fill('Backup passphrase', source); ui.fill('New profile passphrase', DEST);
}

test('a committed restore whose opening is interrupted reports the saved locked profile instead of a bare failure', async t => {
  const ui = await mounted(t); await ui.lock();
  const add = ui.data.add.bind(ui.data);
  ui.data.add = async (row, options) => { await add(row, options); void ui.controller.dispatch({ type: 'profile.lock' }); };
  await prepareRestore(ui);
  ui.button('Restore with a fresh key').props.onClick();
  const result = await ui.flush();
  const saved = [...ui.data.rows.keys()].find(id => id !== ui.originalId);
  assert.equal(ui.data.rows.size, 2);
  assert.equal(result.ok, true, JSON.stringify(result)); assert.equal(result.restoredProfileId, saved);
  assert.equal(ui.client.snapshot().profileId, null);
  assert.equal(ui.client.snapshot().restoredProfileId, saved, 'the document keeps the committed destination ID while locked');
  assert.equal(ui.client.snapshot().restoreUncertain, undefined, 'a known commit is not an uncertain add');
  assert.equal(ui.client.snapshot().error, null, 'the interrupted opening is not shown next to the saved-profile notice');
  assert.match(ui.text(), new RegExp(`Backup saved as profile ${saved}`));
  assert.match(ui.text(), /It is locked\. Choose this profile and unlock it/);
  assert.ok(ui.options('solana-profile-choice').includes(saved), 'the saved destination can be chosen and unlocked');
});

for (const [name, change, code] of [
  ['wrong backup passphrase', bytes => ({ bytes, source: 'different public synthetic passphrase' }), 'AUTHENTICATION_FAILED'],
  ['changed backup file', bytes => {
    const document = JSON.parse(new TextDecoder().decode(bytes));
    document.checksum = (document.checksum[0] === '0' ? '1' : '0') + document.checksum.slice(1);
    return { bytes: new TextEncoder().encode(JSON.stringify(document)), source: PASS };
  }, 'CHECKSUM_MISMATCH'],
]) test(`a ${name} restore is refused with an honest notice and no saved profile`, async t => {
  const ui = await mounted(t); await ui.lock();
  const rows = structuredClone(ui.data.rows), { bytes, source } = change(ui.backup);
  await prepareRestore(ui, bytes, source);
  ui.button('Restore with a fresh key').props.onClick();
  const result = await ui.flush();
  assert.equal(result.ok, false); assert.equal(result.code, code);
  assert.deepEqual(ui.data.rows, rows, 'nothing is partially adopted');
  assert.equal(ui.client.snapshot().restoredProfileId, undefined); assert.equal(ui.client.snapshot().restoreUncertain, undefined);
  assert.equal(ui.words(ui.alert()), localRestoreRefusal(code)); assert.match(ui.words(ui.alert()), /No profile was saved/);
  await prepareRestore(ui);
  assert.equal(ui.button('Restore with a fresh key').props.disabled, false, 'a definitive refusal does not hold a corrected retry');
});

// S1: LIMIT_EXCEEDED is also the store's 16-profile cap, and QUOTA_EXCEEDED is a typed storage-full refusal. Both abort the
// add transaction, so both are definitive "nothing saved" outcomes with their own cause named.
for (const [code, causes] of [
  ['LIMIT_EXCEEDED', [/12 MiB/, /maximum number of profiles/]],
  ['QUOTA_EXCEEDED', [/storage is full/i, /free/i]],
]) test(`a ${code} restore refusal names its real cause and keeps a corrected retry open`, async t => {
  const ui = await mounted(t); await ui.lock();
  const rows = structuredClone(ui.data.rows);
  ui.data.add = async () => { throw new VaultStorageError(code); };
  await prepareRestore(ui);
  ui.button('Restore with a fresh key').props.onClick();
  const result = await ui.flush();
  assert.equal(result.ok, false); assert.equal(result.code, code);
  assert.deepEqual(ui.data.rows, rows, 'nothing is partially adopted');
  assert.equal(ui.client.snapshot().restoredProfileId, undefined); assert.equal(ui.client.snapshot().restoreUncertain, undefined);
  const shown = ui.words(ui.alert());
  assert.equal(shown, localRestoreRefusal(code)); assert.match(shown, /No profile was saved/);
  for (const cause of causes) assert.match(shown, cause);
  assert.doesNotMatch(shown, /transaction list|transaction either way/i, 'a restore refusal never falls back to the trade-journal wording');
  await prepareRestore(ui);
  assert.equal(ui.button('Restore with a fresh key').props.disabled, false, 'a definitive refusal does not hold a retry');
});

test('the 16-profile cap is not blamed on file size alone, and storage-full is a definitive refusal', () => {
  const limit = localRestoreRefusal('LIMIT_EXCEEDED'), quota = localRestoreRefusal('QUOTA_EXCEEDED');
  assert.match(limit, /12 MiB/); assert.match(limit, /already (?:stores|holds) the maximum number of profiles/); assert.match(limit, /No profile was saved/);
  assert.equal(typeof quota, 'string'); assert.match(quota, /storage is full/i); assert.match(quota, /No profile was saved/);
  // An outcome that may already have committed stays uncertain and gets no definitive text.
  for (const code of ['CANCELLED', 'LOCKED', 'STORAGE_UNAVAILABLE', 'UNAVAILABLE', 'TIMEOUT', 'PROTOCOL_ERROR']) assert.equal(localRestoreRefusal(code), null, code);
});

// S2: the saved-profile notice belongs to the interrupted-opening case only. Once any profile opens normally it is retired.
test('a restore that opens normally leaves no saved-profile notice behind on a later lock', async t => {
  const ui = await mounted(t); await ui.lock();
  await prepareRestore(ui);
  ui.button('Restore with a fresh key').props.onClick();
  const restored = success(await ui.flush());
  const saved = restored.restoredProfileId;
  assert.equal(restored.snapshot.profileId, saved, 'the restored profile opened');
  assert.equal(ui.client.snapshot().restoredProfileId, undefined, 'an open profile carries no pending saved-profile notice');
  assert.doesNotMatch(ui.text(), /Backup saved as profile/);
  await ui.lock();
  assert.equal(ui.client.snapshot().profileId, null);
  assert.equal(ui.client.snapshot().restoredProfileId, undefined, 'a later lock does not replay the restore notice');
  assert.doesNotMatch(ui.text(), /Backup saved as profile/);
  assert.ok(ui.options('solana-profile-choice').includes(saved), 'the restored profile is still listed');
});

test('the interrupted-opening notice is retired once any profile opens, and does not return on later locks', async t => {
  const ui = await mounted(t); await ui.lock();
  const add = ui.data.add.bind(ui.data);
  ui.data.add = async (row, options) => { await add(row, options); void ui.controller.dispatch({ type: 'profile.lock' }); };
  await prepareRestore(ui);
  ui.button('Restore with a fresh key').props.onClick();
  const interrupted = success(await ui.flush()); const saved = interrupted.restoredProfileId;
  ui.data.add = add;
  assert.match(ui.text(), new RegExp(`Backup saved as profile ${saved}`), 'fixture: the interrupted opening shows the notice');
  // A failed unlock opens nothing, so the saved profile is still the one to choose.
  ui.select('solana-profile-choice', saved); ui.fill('Profile passphrase', 'a wrong public synthetic passphrase');
  ui.button('Unlock recovery profile').props.onClick();
  const wrong = await ui.flush(); assert.equal(wrong.ok, false); assert.equal(wrong.code, 'AUTHENTICATION_FAILED');
  assert.equal(ui.client.snapshot().restoredProfileId, saved, 'a refused unlock does not retire the notice');
  // Opening a different profile retires it for good.
  ui.select('solana-profile-choice', ui.originalId); ui.fill('Profile passphrase', PASS);
  ui.button('Unlock recovery profile').props.onClick(); success(await ui.flush());
  assert.equal(ui.client.snapshot().profileId, ui.originalId);
  assert.equal(ui.client.snapshot().restoredProfileId, undefined);
  await ui.lock();
  assert.equal(ui.client.snapshot().restoredProfileId, undefined);
  assert.doesNotMatch(ui.text(), /Backup saved as profile/, 'the banner does not return on a later lock');
  // The next lock after opening the restored profile itself is clean too.
  ui.select('solana-profile-choice', saved); ui.fill('Profile passphrase', DEST);
  ui.button('Unlock recovery profile').props.onClick(); success(await ui.flush());
  await ui.lock();
  assert.doesNotMatch(ui.text(), /Backup saved as profile/);
});

test('an unacknowledged restore add holds another import until a complete inventory recheck', async t => {
  const ui = await mounted(t); await ui.lock();
  const add = ui.data.add.bind(ui.data);
  ui.data.add = async (row, options) => { await add(row, options); throw new VaultStorageError('STORAGE_UNAVAILABLE'); };
  await prepareRestore(ui);
  ui.button('Restore with a fresh key').props.onClick();
  const failed = await ui.flush();
  ui.data.add = add;
  assert.equal(failed.ok, false); assert.equal(failed.code, 'STORAGE_UNAVAILABLE');
  assert.equal(ui.data.rows.size, 2, 'fixture: the add committed without acknowledgement');
  assert.equal(ui.client.snapshot().restoreUncertain, true);
  assert.doesNotMatch(ui.text(), /No profile was saved/, 'an uncertain add is never described as nothing saved');
  assert.match(ui.text(), new RegExp(LOCAL_RESTORE_UNCERTAIN.slice(0, 40)));
  await prepareRestore(ui);
  assert.equal(ui.button('Restore with a fresh key').props.disabled, true, 'retry stays held while the add is unresolved');
  // Disposing the client terminates the Worker and drops its in-memory hold, so wallet reset must not bypass it.
  assert.equal(ui.button('Choose a different wallet').props.disabled, true, 'wallet reset is held while the add is unresolved');
  ui.button('Choose a different wallet').props.onClick();
  assert.notEqual(ui.worker.terminated, true, 'the handler guard keeps the Worker that holds the restore hold');
  assert.equal(ui.client.snapshot().restoreUncertain, true);
  const direct = await ui.controller.dispatch({ type: 'backup.restore', bytes: ui.backup.slice(), sourcePassphrase: PASS, destinationPassphrase: DEST });
  assert.equal(direct.code, 'RESTORE_INVENTORY_REQUIRED'); assert.equal(ui.data.rows.size, 2, 'the Worker also refuses a direct retry');
  ui.button('Recheck stored profiles').props.onClick();
  const checked = await ui.flush();
  assert.equal(checked.ok, true); assert.equal(checked.snapshot.restoreUncertain, undefined);
  assert.equal(checked.snapshot.restoredProfileId, undefined, 'a listed ID is not attributed to the interrupted restore');
  assert.equal(ui.button('Choose a different wallet').props.disabled, false, 'the hold is resolved, so the wallet may change');
  assert.deepEqual([...ui.options('solana-profile-choice')].filter(Boolean).sort(), [...ui.data.rows.keys()].sort());
  await prepareRestore(ui);
  assert.equal(ui.button('Restore with a fresh key').props.disabled, false);
});
