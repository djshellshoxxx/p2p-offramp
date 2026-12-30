import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { setImmediate as turn } from 'node:timers/promises';
import { transformWithOxc } from 'vite';
import { createSolanaRecoveryClient } from '../src/solana-localnet/client.ts';
import { LOCAL_RESTORE_UNCERTAIN, localRestoreRefusal } from '../src/ui/local-restore-outcome.ts';

const PROFILE = 'a'.repeat(32);

function fakeWorker() {
  const callbacks = new Map();
  const posted = [];
  return {
    posted,
    terminated: false,
    addEventListener(type, fn) { callbacks.set(type, fn); },
    removeEventListener(type) { callbacks.delete(type); },
    postMessage(message) { posted.push(structuredClone(message)); },
    terminate() { this.terminated = true; },
    emit(message) { callbacks.get('message')?.({ data: structuredClone(message) }); },
  };
}

function fakeWallet() {
  return {
    accounts: [],
    features: {
      'standard:connect': { version: '1.0.0', async connect() { throw Error('unexpected connect'); } },
      'standard:events': { version: '1.0.0', on() { return () => {}; } },
      'solana:signTransaction': { version: '1.0.0', supportedTransactionVersions: ['legacy'], async signTransaction() { throw Error('unexpected sign'); } },
    },
  };
}

function readySnapshot(profileId = PROFILE) {
  return {
    version: 1,
    phase: profileId ? 'ready' : 'locked',
    profileIds: [PROFILE],
    profileId,
    wallet: null,
    review: null,
    migrationReview: null,
    error: null,
    trades: [],
    proposals: [],
    tradeCapacity: { used: 0, limit: 8 },
  };
}

function fakeStorage({ initialPersisted = false, grantPersist = true } = {}) {
  let persistedCalls = 0;
  let persistCalls = 0;
  let state = initialPersisted;
  return {
    get persistedCalls() { return persistedCalls; },
    get persistCalls() { return persistCalls; },
    storage: {
      async persisted() { persistedCalls++; return state; },
      async persist() {
        persistCalls++;
        if (grantPersist) state = true;
        return state;
      },
    },
  };
}

test('createSolanaRecoveryClient checks persisted() on startup without calling persist(), and requests persist() after successful profile.create', async t => {
  const worker = fakeWorker();
  const fake = fakeStorage({ initialPersisted: false, grantPersist: true });
  const client = createSolanaRecoveryClient({ ReleaseEnabled: 0 }, fakeWallet(), 'locked-export', {
    storage: fake.storage,
    createWorker: () => worker,
  });
  t.after(() => client.dispose());

  assert.equal(typeof client.storagePersistence, 'function');
  assert.equal(typeof client.subscribeStoragePersistence, 'function');

  let updates = 0;
  const unsub = client.subscribeStoragePersistence(() => { updates++; });
  t.after(unsub);

  await turn();
  assert.equal(fake.persistedCalls, 1, 'startup checks persisted() once');
  assert.equal(fake.persistCalls, 0, 'startup must not call persist()');
  assert.deepEqual(client.storagePersistence(), { status: 'not-persisted', supported: true, persisted: false });

  // Failed unlock must NOT call persist()
  const failedUnlock = client.request({ type: 'profile.unlock', profileId: PROFILE, passphrase: 'wrong' });
  worker.emit({ kind: 'result', id: worker.posted.at(-1).id, result: { ok: false, code: 'AUTHENTICATION_FAILED', snapshot: readySnapshot(null) } });
  const failedResult = await failedUnlock;
  assert.equal(failedResult.ok, false);
  await turn();
  assert.equal(fake.persistCalls, 0, 'failed unlock must not call persist()');

  // Un-opened backup.restore (profileId === null) must NOT call persist()
  const closedRestore = client.request({
    type: 'backup.restore', bytes: Uint8Array.of(1, 2, 3), sourcePassphrase: 'src', destinationPassphrase: 'dst',
  });
  worker.emit({ kind: 'result', id: worker.posted.at(-1).id, result: { ok: true, restoredProfileId: PROFILE, snapshot: readySnapshot(null) } });
  await closedRestore;
  await turn();
  assert.equal(fake.persistCalls, 0, 'restore that does not unlock must not call persist()');

  // status command rechecks persisted() without calling persist()
  const beforeChecks = fake.persistedCalls;
  const statusReq = client.request({ type: 'status' });
  worker.emit({ kind: 'result', id: worker.posted.at(-1).id, result: { ok: true, snapshot: readySnapshot(null) } });
  await statusReq;
  await turn();
  assert.equal(fake.persistedCalls, beforeChecks + 1, 'status command rechecks persisted()');
  assert.equal(fake.persistCalls, 0);

  // Successful profile.create triggers persist() and updates snapshot + subscribers
  const created = client.request({ type: 'profile.create', passphrase: 'a valid passphrase' });
  worker.emit({ kind: 'result', id: worker.posted.at(-1).id, result: { ok: true, snapshot: readySnapshot(PROFILE) } });
  const createdResult = await created;
  assert.equal(createdResult.ok, true);
  await turn();
  assert.equal(fake.persistCalls, 1, 'successful profile.create requests persist()');
  assert.deepEqual(client.storagePersistence(), { status: 'persisted', supported: true, persisted: true });
  assert.ok(updates >= 2, 'subscribers notified on startup check and persist grant');
});

test('createSolanaRecoveryClient requests persist() after successful profile.unlock and unlocked backup.restore, and disposes cleanly', async t => {
  for (const command of [
    { type: 'profile.unlock', profileId: PROFILE, passphrase: 'valid passphrase' },
    { type: 'backup.restore', bytes: Uint8Array.of(1, 2, 3), sourcePassphrase: 'src', destinationPassphrase: 'dst' },
  ]) {
    const worker = fakeWorker();
    const fake = fakeStorage({ initialPersisted: false, grantPersist: true });
    const client = createSolanaRecoveryClient({ ReleaseEnabled: 0 }, null, 'watch-only', {
      storage: fake.storage,
      createWorker: () => worker,
    });
    await turn();
    assert.equal(fake.persistCalls, 0);
    assert.equal(client.storagePersistence().status, 'not-persisted');

    const pending = client.request(command);
    worker.emit({ kind: 'result', id: worker.posted.at(-1).id, result: { ok: true, snapshot: readySnapshot(PROFILE) } });
    assert.equal((await pending).ok, true);
    await turn();
    assert.equal(fake.persistCalls, 1, `${command.type} triggers persist()`);
    assert.equal(client.storagePersistence().status, 'persisted');
    client.dispose();
    assert.equal(worker.terminated, true);
  }

  // storage: null reports unsupported without throwing
  const worker = fakeWorker();
  const client = createSolanaRecoveryClient({ ReleaseEnabled: 0 }, null, 'watch-only', {
    storage: null,
    createWorker: () => worker,
  });
  t.after(() => client.dispose());
  assert.deepEqual(client.storagePersistence(), { status: 'unsupported', supported: false, persisted: false });
});

test('SolanaLocalnetRoot renders honest accessible browser storage-persistence status for all 4 states and works without it', async t => {
  const source = await readFile(new URL('../src/solana-localnet/SolanaLocalnetRoot.tsx', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('function download')).replace('export function SolanaLocalnetRoot', 'function SolanaLocalnetRoot');
  const emitted = (await transformWithOxc(body, 'SolanaLocalnetRoot.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } })).code;

  const nodes = (node, predicate) => Array.isArray(node) ? node.flatMap(child => nodes(child, predicate))
    : !node || typeof node !== 'object' ? [] : [...(predicate(node) ? [node] : []), ...nodes(node.props?.children, predicate)];
  const words = node => Array.isArray(node) ? node.map(words).join('') : typeof node === 'string' ? node : node?.props ? words(node.props.children) : '';

  async function mountWithPersistence(persistencePort) {
    const states = [], refs = [], effects = [];
    let stateAt = 0, refAt = 0, effectAt = 0, live = true;
    const snapshot = readySnapshot(PROFILE);
    let persistenceListener = null;
    let unsubscribed = 0;
    const client = {
      exportOnly: false,
      watchOnly: false,
      snapshot: () => snapshot,
      subscribe(fn) { fn(snapshot); return () => {}; },
      dispose() {},
      async request() { return { ok: true, snapshot }; },
      ...(persistencePort ? {
        storagePersistence: () => persistencePort.current,
        subscribeStoragePersistence(fn) {
          persistenceListener = fn;
          return () => { unsubscribed++; persistenceListener = null; };
        },
      } : {}),
    };
    const document = Object.assign(new EventTarget(), { hidden: false, createElement() { return { click() {} }; } });
    const context = {
      useState(initial) {
        const at = stateAt++;
        if (!(at in states)) states[at] = initial;
        return [states[at], value => { if (live) states[at] = typeof value === 'function' ? value(states[at]) : value; }];
      },
      useRef(initial) { const at = refAt++; return refs[at] ??= { current: initial }; },
      useEffect(callback) { const at = effectAt++; effects[at] ??= { callback }; },
      LOCAL_RESTORE_UNCERTAIN, localRestoreRefusal,
      MAX_BACKUP_BYTES: 64 * 1024 * 1024, Uint8Array, TextEncoder, Blob, document,
      URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} }, setTimeout() {}, setInterval() {}, clearInterval() {},
      SOLANA_LOCALNET_BANNER: 'Local test', __P2P_SOLANA_LOCALNET_CONFIG__: {}, parseSolanaLocalnetConfig: async () => ({}),
      createSolanaRecoveryClient: () => client,
      discoverSolanaWallets(fn) { fn([{ id: 1, name: 'Fixture wallet', wallet: {} }]); return () => {}; },
      useCallback: fn => fn, LocalBackupVerification: 'verify-backup', LockedBackup: 'locked-backup',
      React: { Fragment: 'fragment' }, jsx: (type, props, ...children) => ({ type, props: { ...props, children } }),
    };
    runInNewContext(`${emitted}\nglobalThis.Root = SolanaLocalnetRoot;`, context);
    const render = () => {
      stateAt = refAt = effectAt = 0;
      const root = context.Root();
      for (const effect of effects) if (!effect.ran) { effect.ran = true; effect.stop = effect.callback(); }
      return root;
    };
    const unmount = () => { if (live) { for (const effect of effects) effect.stop?.(); live = false; } };
    t.after(unmount);
    render();
    nodes(render(), n => n.type === 'select' && n.props.id === 'solana-wallet-choice')[0].props.onChange({ target: { value: '1' } });
    nodes(render(), n => n.type === 'button' && words(n) === 'Use selected wallet')[0].props.onClick();
    await turn();
    return {
      render,
      unmount,
      notifyPersistence(next) {
        persistencePort.current = next;
        persistenceListener?.();
      },
      get unsubscribed() { return unsubscribed; },
    };
  }

  // With persistence port: updates dynamically across all 4 states with honest copy
  const port = { current: { status: 'unknown', supported: false, persisted: false } };
  const ui = await mountWithPersistence(port);
  const cases = [
    [{ status: 'unknown', supported: false, persisted: false }, /Checking browser persistent storage/i],
    [{ status: 'not-persisted', supported: true, persisted: false }, /not granted.*evict/i],
    [{ status: 'persisted', supported: true, persisted: true }, /granted.*Clearing site data/i],
    [{ status: 'unsupported', supported: false, persisted: false }, /unsupported or unavailable.*evicted/i],
  ];
  for (const [next, pattern] of cases) {
    ui.notifyPersistence(next);
    const found = nodes(ui.render(), n => n.props['data-testid'] === 'solana-storage-persistence');
    assert.equal(found.length, 1, next.status);
    assert.equal(found[0].props.role, 'status', next.status);
    assert.equal(found[0].props['data-storage-persistence'], next.status);
    const text = words(found[0]);
    assert.match(text, /Browser storage persistence/i, next.status);
    assert.match(text, pattern, next.status);
    assert.match(text, /keep an encrypted backup/i, next.status);
    assert.doesNotMatch(text, /guaranteed|permanent|cannot be lost/i, next.status);
  }
  ui.unmount();
  assert.equal(ui.unsubscribed, 1, 'unsubscribes storage persistence listener on unmount');

  // Without persistence port (legacy mock client): renders cleanly with no storage persistence element
  const legacy = await mountWithPersistence(null);
  assert.equal(nodes(legacy.render(), n => n.props['data-testid'] === 'solana-storage-persistence').length, 0);
});
