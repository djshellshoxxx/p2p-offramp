import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { transformWithOxc } from 'vite';
import { LocalnetController } from '../src/localnet/controller.ts';
import { createLocalnetWalletBridge } from '../src/localnet/wallet-bridge.ts';
import { paymentRemainingMs } from '../src/localnet/payment.ts';
import { world, negotiate, memoryStore, PASS, RESTORED_PASS, until } from './support/localnet-resumption-fixture.mjs';

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

test('a held chat read leaves the session ready and the wallet untouched, and relay work respects a reentrant lock', { timeout: 30_000 }, async t => {
  const w = await world(t), tradeId = await negotiate(w);
  const backup = (await w.seller.command({ type: 'backup.export' })).backupBytes;
  w.seller.close();
  // Model a relay that retained no historical messages; the next genuine signed private message is delivered live.
  w.hub.events.length = 0;
  const store = memoryStore(), snapshots = [], entered = deferred(), release = deferred(), locked = deferred();
  const get = store.get.bind(store);
  let holdRead = false, lockOnWorking = false, controller;
  store.get = async (...args) => {
    if (holdRead) { holdRead = false; entered.resolve(); await release.promise; }
    return get(...args);
  };
  const bridge = createLocalnetWalletBridge(w.seller.external, () => w.chain.now * 1000);
  controller = new LocalnetController(w.config, {
    request: request => bridge.request(request), on: w.seller.external.on, removeListener: w.seller.external.removeListener,
  }, { store, now: () => w.chain.now * 1000, connectRelay: w.hub.connect,
    onSnapshot(snapshot) {
      snapshots.push(snapshot);
      if (lockOnWorking && snapshot.phase === 'working') {
        lockOnWorking = false;
        void controller.dispatch({ type: 'profile.lock' }).then(locked.resolve);
      }
    },
  });
  t.after(() => { release.resolve(); bridge.dispose(); controller.dispose(); });
  const beforeRestore = structuredClone(w.chain.counts);
  const restored = await controller.dispatch({ type: 'backup.restore', bytes: backup,
    sourcePassphrase: PASS, destinationPassphrase: RESTORED_PASS });
  assert.equal(restored.ok, true, JSON.stringify(restored));
  await until(() => controller.snapshot().phase === 'ready' && controller.snapshot().relay === 'open');
  assert.deepEqual(w.chain.counts, beforeRestore, 'restore never connects, signs, or sends');
  assert.equal(snapshots.at(-1).phase, 'ready');

  holdRead = true;
  const sent = w.buyer.command({ type: 'chat.send', tradeId, text: 'held relay readiness fixture' });
  await entered.promise;
  const end = bridge.beginConnect(); let connecting;
  try {
    assert.ok(snapshots.some(snapshot => snapshot.phase === 'working' && snapshot.receiving === true), 'applying the wrap was announced');
    assert.equal(controller.snapshot().phase, 'ready', 'chat holds no command slot');
    assert.equal(snapshots.at(-1).phase, 'ready');
    connecting = controller.dispatch({ type: 'wallet.connect' });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(w.chain.counts, beforeRestore, 'no wallet request before the profile itself was confirmed as current');
  } finally { release.resolve(); await sent; }
  try { assert.equal((await connecting).ok, true); } finally { end(); }
  await until(() => controller.snapshot().phase === 'ready' && controller.snapshot().trades[0]?.chat.length === 1);
  assert.equal(snapshots.at(-1).phase, 'ready');
  assert.deepEqual(w.chain.counts, { ...beforeRestore, connects: beforeRestore.connects + 1 }, 'only the later explicit connection opens the wallet');

  lockOnWorking = true;
  await w.buyer.command({ type: 'chat.send', tradeId, text: 'lock from the working observer' });
  const lockResult = await locked.promise;
  assert.equal(lockResult.ok, true);
  await until(() => controller.snapshot().phase === 'locked');
  assert.equal(snapshots.at(-1).phase, 'locked');
  assert.equal(snapshots.at(-1).profileId, null);
  assert.deepEqual(snapshots.at(-1).trades, []);
  assert.deepEqual(w.chain.counts, { ...beforeRestore, connects: beforeRestore.connects + 1 });
});

const opened = (profileId = '11'.repeat(16)) => ({ version: 1, phase: 'ready', profileIds: [profileId], profileId,
  publicKey: '22'.repeat(32), wallet: null, relay: 'open', ads: [], sessions: [], trades: [], review: null, error: null });

// Run the actual Worker endpoint with deterministic controller completion. Only its imports are supplied by the fixture.
async function workerCompletion(currentSnapshot, initial = opened(), command = { type: 'backup.restore' }) {
  const source = await readFile(new URL('../src/localnet/localnet.worker.ts', import.meta.url), 'utf8');
  const body = source.replace(/^import[^\n]*\n/gm, '');
  const emitted = (await transformWithOxc(body, 'localnet.worker.ts', { lang: 'ts' })).code;
  const listeners = new Map(), messages = [], ready = deferred(), completed = deferred();
  let current = initial;
  class Controller {
    constructor(_config, _provider, options) { this.options = options; ready.resolve(); }
    dispatch(command) {
      const result = { ok: true, snapshot: structuredClone(current) };
      if (command.type !== 'status') {
        current = currentSnapshot();
        this.options.onSnapshot(current);
      }
      return Promise.resolve(result);
    }
    snapshot() { return current; }
    dispose() {}
  }
  const context = { LocalnetController: Controller, loadInjectedLocalnetConfig: async () => ({}), setTimeout, clearTimeout, paymentRemainingMs,
    postMessage(message) { const copy = structuredClone(message); messages.push(copy); if (copy.kind === 'result') completed.resolve(copy); },
    addEventListener(type, listener) { listeners.set(type, listener); }, close() {},
  };
  runInNewContext(emitted, context);
  await ready.promise;
  listeners.get('message')({ data: { kind: 'command', id: 1, command } });
  return { result: (await completed.promise).result, messages };
}

test('Worker carries one current successful buyer check across the result handoff, never a stale payment projection', async () => {
  const id = 'aa'.repeat(32), command = { type: 'payment.check', tradeId: id };
  const payment = { termsHash: id, instructions: 'synthetic', startedAtMs: Date.now(), monotonicStartedAtMs: performance.timeOrigin + performance.now(), lifetimeMs: 30_000 };
  const row = { id, canCheckPayment: true, chainFresh: true, chainTimeSeconds: '120', chainObservedAtMs: 100, payment: null };
  const current = { ...opened(), wallet: { account: '0x' + '11'.repeat(20) }, trades: [row] };
  const initial = { ...current, trades: [{ ...row, payment }] };
  assert.deepEqual((await workerCompletion(() => current, initial, command)).result.snapshot, initial);
  for (const patch of [{ phase: 'working' }, { wallet: null }, { trades: [{ ...row, chainObservedAtMs: 101 }] }, { trades: [{ ...row, canCheckPayment: false }] }]) {
    const latest = { ...current, ...patch };
    assert.deepEqual((await workerCompletion(() => latest, initial, command)).result.snapshot, latest);
  }
});

for (const [name, current] of [
  ['relay work began', () => ({ ...opened(), phase: 'working' })],
  ['profile locked', () => ({ ...opened(), phase: 'locked', profileId: null, publicKey: null, relay: 'closed' })],
  ['profile selection changed', () => opened('33'.repeat(16))],
]) test(`Worker result projects current state when ${name} after the command captured its result`, async () => {
  const { result, messages } = await workerCompletion(current);
  assert.equal(result.ok, true);
  assert.deepEqual(result.snapshot, current(), 'an older command result must not overwrite the current projection');
  assert.deepEqual(messages.filter(message => message.kind === 'wallet.request'), []);
});
