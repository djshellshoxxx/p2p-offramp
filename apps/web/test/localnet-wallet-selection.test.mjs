import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createLocalnetClient } from '../src/localnet/client.ts';

const profileId = '11'.repeat(16), account = '0x' + '33'.repeat(20);
const locked = { version: 1, phase: 'locked', profileIds: [profileId], profileId: null, publicKey: null,
  wallet: null, relay: 'closed', ads: [], sessions: [], trades: [], review: null, error: null };
const ready = { ...locked, phase: 'ready', profileId, publicKey: '22'.repeat(32) };
const connected = { ...ready, wallet: { account, chainId: '31337' } };
const unlock = { type: 'profile.unlock', profileId, passphrase: 'synthetic' };
const events = ['accountsChanged', 'chainChanged', 'disconnect'];
function provider(reply = async () => [account]) {
  const listeners = new Map(), removed = [], calls = [];
  return {
    listeners, removed, calls,
    on(name, listener) { listeners.set(name, listener); },
    removeListener(name, listener) { if (listeners.get(name) === listener) listeners.delete(name); removed.push(name); },
    request(request) { calls.push(request.method); return reply(); },
  };
}
function setup(t, initial = null) {
  const handlers = new Map(), sent = [];
  let terminated = 0;
  const worker = {
    postMessage(message) { sent.push(structuredClone(message)); },
    addEventListener(name, handler) { handlers.set(name, handler); },
    removeEventListener(name) { handlers.delete(name); },
    terminate() { terminated++; },
  };
  const client = createLocalnetClient({ ReleaseEnabled: 0, network: { chainIdentity: '31337' } }, initial,
    { createWorker: () => worker, lifecycle: false });
  t.after(() => { client.dispose(); assert.equal(terminated, 1); });
  const emit = data => handlers.get('message')({ data: structuredClone(data) });
  const snapshot = value => emit({ kind: 'snapshot', snapshot: value });
  const call = (id, method) => emit({ kind: 'wallet.request', id, request: { method } });
  const command = input => {
    const result = client.request(input);
    const { id, command } = sent.at(-1);
    assert.deepEqual(command, input);
    return value => { emit({ kind: 'result', id, result: { ok: true, snapshot: value } }); return result; };
  };
  return { client, sent, snapshot, call, command };
}

test('selection requires a current Worker lock and no outstanding work or uncertain restore', async t => {
  const initial = provider(), next = provider();
  const { client, snapshot, command, sent } = setup(t, initial);
  const select = () => client.selectLockedWallet(next);
  assert.equal(select(), false);
  snapshot(ready);
  assert.equal(client.snapshot().phase, 'locked'); // Redaction alone does not prove a Worker lock.
  assert.equal(select(), false);
  snapshot(locked);
  const status = command({ type: 'status' });
  assert.equal(select(), false);
  await status(locked);
  const opening = command(unlock);
  snapshot(locked);
  assert.equal(select(), false);
  await opening(ready);
  assert.equal(select(), false);
  snapshot({ ...connected, review: { id: 'live' } });
  assert.equal(select(), false);
  const locking = command({ type: 'profile.lock' });
  snapshot(locked);
  assert.equal(select(), false);
  await locking(locked);
  const staleOpen = command(unlock);
  await command({ type: 'profile.lock' })(locked);
  assert.equal((await staleOpen(ready)).code, 'LOCKED');
  assert.equal(client.snapshot().profileId, null);
  assert.equal(select(), false, 'a late private result cannot confirm the Worker lock or permit replacement');
  await command({ type: 'status' })(locked);
  const restore = command({ type: 'backup.restore', bytes: Uint8Array.of(1), sourcePassphrase: 'a', destinationPassphrase: 'b' });
  await command({ type: 'profile.lock' })(locked);
  assert.equal(select(), false, 'document cancellation precedes actual Worker completion');
  const uncertain = { ...locked, restoreUncertain: true };
  snapshot(uncertain);
  assert.equal((await restore(uncertain)).code, 'LOCKED');
  assert.equal(select(), false);
  assert.deepEqual(initial.removed, []);
  await command({ type: 'status' })({ ...locked, restoredProfileId: profileId });
  const count = sent.length;
  assert.equal(select(), true);
  assert.equal(sent.length, count);
  assert.equal(client.snapshot().restoredProfileId, profileId);
  assert.deepEqual(initial.removed, events);
  assert.deepEqual([...initial.calls, ...next.calls], []);
});

test('old callbacks and wallet IDs are inert and the replacement requires an explicit open and connect', async t => {
  const initial = provider(), next = provider();
  const { client, sent, snapshot, command, call } = setup(t, initial);
  const retained = [...initial.listeners.values()];
  initial.removeListener = () => { throw Error('broken extension'); };
  snapshot(locked);
  assert.equal(client.selectLockedWallet(next), true);
  assert.equal(client.walletAvailable, true);
  for (const listener of retained) listener('stale');
  assert.deepEqual(sent, []);
  for (const name of events) next.listeners.get(name)('current');
  assert.deepEqual(sent, events.map(event => ({ kind: 'wallet.event', event, value: 'current' })));
  assert.equal((await client.request({ type: 'wallet.connect' })).code, 'LOCKED');
  call(1, 'eth_chainId');
  assert.equal(sent.at(-1).code, 4100);
  const open = command(unlock);
  call(2, 'eth_requestAccounts');
  assert.equal(sent.at(-1).code, 4100);
  assert.deepEqual(next.calls, []);
  call(3, 'eth_chainId'); // Recovery of a never-sent approval may need native validation on unlock.
  await setImmediate();
  assert.deepEqual(next.calls, ['eth_chainId']);
  await open(ready);
  call(4, 'eth_accounts');
  assert.equal(sent.at(-1).code, 4100);
  const connect = command({ type: 'wallet.connect' });
  call(2, 'eth_requestAccounts'); // Replaying a refused ID cannot consume this prompt.
  call(5, 'eth_requestAccounts');
  await setImmediate();
  assert.deepEqual(sent.at(-1), { kind: 'wallet.result', id: 5, ok: true, value: [account] });
  await connect(connected);
  assert.deepEqual(next.calls, ['eth_chainId', 'eth_requestAccounts']);
  next.listeners.get('accountsChanged')([]);
  const validation = ['eth_chainId', 'eth_getBlockByNumber', 'eth_getCode'];
  for (const [id, method] of validation.entries()) call(6 + id, method);
  await setImmediate();
  call(9, 'eth_accounts');
  assert.equal(sent.at(-1).code, 4100);
  assert.deepEqual(next.calls, ['eth_chainId', 'eth_requestAccounts', ...validation]);
  assert.deepEqual(initial.calls, []);
});

test('unresponsive commands cannot prevent locking or allow replacement after tracking overflows', async t => {
  const { client, command, snapshot } = setup(t, provider());
  snapshot(locked);
  for (let round = 0; round < 5; round++) {
    for (let index = 0; index < 8; index++) void client.request({ type: 'status' });
    assert.equal((await command({ type: 'profile.lock' })(locked)).ok, true);
  }
  assert.equal(client.selectLockedWallet(provider()), false);
  assert.equal((await command({ type: 'backup.exportLocked', profileId, uncheckedAcknowledged: true })(locked)).ok, true);
});

test('a physical prompt outlives document cancellation and prevents replacement until it settles', async t => {
  const held = Promise.withResolvers(), old = provider(() => held.promise), next = provider();
  const { client, command, call, sent } = setup(t, old);
  await command(unlock)(ready);
  const connect = command({ type: 'wallet.connect' });
  call(1, 'eth_requestAccounts');
  assert.deepEqual(old.calls, ['eth_requestAccounts']);
  await command({ type: 'profile.lock' })(locked);
  assert.equal((await connect(locked)).code, 'LOCKED');
  assert.equal(client.selectLockedWallet(next), false);
  held.resolve([account]); await setImmediate();
  assert.deepEqual(sent.at(-1), { kind: 'wallet.result', id: 1, ok: false, code: 4100 });
  assert.equal(client.selectLockedWallet(next), true);
  assert.deepEqual(next.calls, []);
});

test('invalid selection retires both bindings and preserves locked export on the same Worker', async t => {
  const previous = provider(), broken = provider();
  const { client, snapshot, sent, command } = setup(t, previous);
  snapshot(locked);
  broken.on = (name, listener) => { broken.listeners.set(name, listener); if (name === 'chainChanged') throw Error(); };
  assert.equal(client.selectLockedWallet(broken), false);
  assert.equal(client.walletAvailable, false);
  assert.deepEqual(previous.removed, events);
  assert.deepEqual(broken.removed, events.slice(0, 2));
  assert.equal((await client.request(unlock)).code, 'WALLET_REQUIRED');
  assert.deepEqual(sent, []);
  await command({ type: 'backup.exportLocked', profileId, uncheckedAcknowledged: true })(locked);
  assert.equal(client.selectLockedWallet(provider()), true);
  assert.equal(client.walletAvailable, true);
  assert.deepEqual([...previous.calls, ...broken.calls], []);
});

test('registration and teardown cannot reenter selection or open a profile', async t => {
  const old = provider(), next = provider(), other = provider();
  const { client, snapshot, sent } = setup(t, old);
  snapshot(locked);
  const nested = [], requests = [];
  old.removeListener = next.on = () => {
    nested.push(client.selectLockedWallet(other));
    requests.push(client.request(unlock));
  };
  assert.equal(client.selectLockedWallet(next), true);
  assert.deepEqual(nested, Array(6).fill(false));
  assert.ok((await Promise.all(requests)).every(value => value.code === 'BUSY'));
  assert.deepEqual(sent, []);
  assert.equal(other.listeners.size, 0);
});

for (const interrupt of ['lock', 'hidden', 'dispose']) {
  test('a ' + interrupt + ' interruption during provider registration leaves no active candidate', async t => {
    const { client, snapshot, sent } = setup(t);
    snapshot(locked);
    const next = provider(), retained = [];
    let lock;
    if (interrupt === 'hidden') {
      const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
      Object.defineProperty(globalThis, 'document', { configurable: true, value: { visibilityState: 'visible' } });
      t.after(() => { if (original) Object.defineProperty(globalThis, 'document', original); else delete globalThis.document; });
    }
    next.on = (name, listener) => {
      next.listeners.set(name, listener); retained.push(listener);
      if (name !== 'accountsChanged') return;
      if (interrupt === 'lock') lock = client.request({ type: 'profile.lock' });
      if (interrupt === 'hidden') globalThis.document.visibilityState = 'hidden';
      if (interrupt === 'dispose') client.dispose();
    };
    assert.equal(client.selectLockedWallet(next), false);
    assert.equal(client.walletAvailable, false);
    assert.equal(next.listeners.size, 0);
    for (const listener of retained) listener('stale');
    assert.deepEqual(sent.map(message => message.command?.type), lock ? ['profile.lock'] : []);
    client.dispose();
    if (lock) assert.equal((await lock).code, 'LOCKED');
    assert.equal(client.selectLockedWallet(provider()), false);
    assert.deepEqual(next.calls, []);
  });
}
