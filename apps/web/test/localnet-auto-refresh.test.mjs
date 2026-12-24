/**
 * While the tab is visible and the profile is unlocked with a wallet connected, a trade that still waits on the chain gets
 * the same read-only `refresh` command the button sends, every 30 s. Nothing else is ever sent automatically, a command in
 * flight is never raced, typing is never interrupted, and an error pauses the loop until a person acts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { setImmediate as turn } from 'node:timers/promises';
import { transformWithOxc } from 'vite';
import { AUTO_REFRESH_MS, AUTO_REFRESH_PAUSED_NOTE, autoRefreshPausedNote, awaitsChain, isEditingField, scheduleAutoRefresh, shouldAutoRefresh } from '../src/localnet/refresh-schedule.ts';
import { runLocalnetUiCommand } from '../src/localnet/ui-command.ts';
import * as lock from '../src/localnet/lock-notice.ts';
import { resultCopy } from '../src/localnet/result-copy.ts';
import { LocalnetAssetsContext, LocalnetReviewReading, LocalnetTradeFacts } from '../src/localnet/LocalnetTradeFacts.tsx';

const ready = { phase: 'ready', profileId: 'p1', wallet: { account: '0xabc', chainId: '31337' }, review: null, trades: [{ chainState: 'absent' }] };
const idle = { visible: true, pending: false, editing: false };

test('only a trade that still waits on the chain asks for a refresh', () => {
  for (const [state, waits] of [[null, true], [undefined, true], ['absent', true], ['funded', true], ['released', false], ['refunded', false]]) {
    assert.equal(awaitsChain({ chainState: state }), waits, String(state));
  }
  assert.equal(AUTO_REFRESH_MS, 30_000);
});

test('a refresh is due only on a ready, unlocked profile with a wallet, no review, an idle screen and a waiting trade', () => {
  assert.equal(shouldAutoRefresh(ready, idle), true);
  for (const [name, snapshot, context] of [
    ['no snapshot', null, idle], ['hidden tab', ready, { ...idle, visible: false }], ['command in flight', ready, { ...idle, pending: true }],
    ['typing', ready, { ...idle, editing: true }], ['locked phase', { ...ready, phase: 'locked' }, idle], ['working phase', { ...ready, phase: 'working' }, idle],
    ['no profile', { ...ready, profileId: null }, idle], ['no wallet', { ...ready, wallet: null }, idle],
    ['review open', { ...ready, review: { id: 'r' } }, idle], ['no trades', { ...ready, trades: [] }, idle],
    ['only settled trades', { ...ready, trades: [{ chainState: 'released' }, { chainState: 'refunded' }] }, idle],
  ]) assert.equal(shouldAutoRefresh(snapshot, context), false, name);
  assert.equal(shouldAutoRefresh({ ...ready, trades: [{ chainState: 'released' }, { chainState: 'funded' }] }, idle), true, 'one waiting trade among settled ones');
  assert.equal(shouldAutoRefresh({ ...ready, trades: [{ chainState: null }] }, idle), true, 'an unread trade is read');
});

test('a refresh is held back while a checked payment instruction is on screen, because the refresh would forget it at once', () => {
  const payment = { instructions: 'pay here', startedAtMs: 1, monotonicStartedAtMs: 1, lifetimeMs: 30_000 };
  assert.equal(shouldAutoRefresh({ ...ready, trades: [{ chainState: 'funded', payment }] }, idle), false, 'funded trade showing its instructions');
  assert.equal(shouldAutoRefresh({ ...ready, trades: [{ chainState: 'absent', payment }] }, idle), false, 'unfunded trade showing its instructions');
  assert.equal(shouldAutoRefresh({ ...ready, trades: [{ chainState: 'released' }, { chainState: 'funded', payment }] }, idle), false, 'one trade among several');
  assert.equal(shouldAutoRefresh({ ...ready, trades: [{ chainState: 'funded', payment }, { chainState: 'funded', payment: null }] }, idle), false, 'any trade holding instructions');
  assert.equal(shouldAutoRefresh({ ...ready, trades: [{ chainState: 'funded', payment: null }] }, idle), true, 'no instructions on screen: refresh as before');
  assert.equal(shouldAutoRefresh({ ...ready, trades: [{ chainState: 'funded' }] }, idle), true, 'no payment field: refresh as before');
});

test('a focused text field or textarea counts as typing only while it holds text; a select, an empty field or a button never blocks', () => {
  for (const element of [{ tagName: 'TEXTAREA', value: 'IBAN' }, { tagName: 'textarea', value: 'x' }, { tagName: 'INPUT', type: 'text', value: 'a' }, { tagName: 'INPUT', type: 'password', value: 'p' },
    { tagName: 'INPUT', type: 'number', value: '15' }, { tagName: 'DIV', isContentEditable: true }, { tagName: 'DIV', isContentEditable: true, value: '' },
    // No readable value: fail closed and treat it as typing.
    { tagName: 'TEXTAREA' }, { tagName: 'INPUT', type: 'text' }, { tagName: 'INPUT' }]) assert.equal(isEditingField(element), true, JSON.stringify(element));
  for (const element of [{ tagName: 'TEXTAREA', value: '' }, { tagName: 'INPUT', type: 'text', value: '' }, { tagName: 'INPUT', value: '' }, { tagName: 'SELECT', value: 'asset-1' },
    { tagName: 'SELECT' }, null, undefined, {}, { tagName: 'BODY' }, { tagName: 'BUTTON' }, { tagName: 'INPUT', type: 'checkbox' }, { tagName: 'INPUT', type: 'radio' },
    { tagName: 'INPUT', type: 'file' }, { tagName: 'INPUT', type: 'submit' }, { tagName: 'A' }]) assert.equal(isEditingField(element), false, JSON.stringify(element));
});

test('the paused note is offered only when a connected profile has a trade that waits on the chain and no review is open', () => {
  assert.equal(autoRefreshPausedNote(ready), AUTO_REFRESH_PAUSED_NOTE);
  assert.match(AUTO_REFRESH_PAUSED_NOTE, /Automatic refresh is paused/);
  for (const [name, snapshot] of [['no snapshot', null], ['no wallet', { ...ready, wallet: null }], ['review open', { ...ready, review: { id: 'r' } }],
    ['no trades', { ...ready, trades: [] }], ['only settled trades', { ...ready, trades: [{ chainState: 'released' }, { chainState: 'refunded' }] }]]) {
    assert.equal(autoRefreshPausedNote(snapshot), null, name);
  }
});

function fakeTimers() {
  const list = [];
  return { list, setTimeout(callback, ms) { const timer = { callback, ms, state: 'armed' }; list.push(timer); return timer; },
    clearTimeout(timer) { if (timer.state === 'armed') timer.state = 'cleared'; },
    get active() { return list.filter(timer => timer.state === 'armed'); },
    async fire() { const [timer] = this.active; assert.ok(timer, 'a timer is armed'); timer.state = 'fired'; timer.callback(); await turn(); await turn(); } };
}
const deferred = () => { let resolve, reject; const promise = new Promise((done, fail) => { resolve = done; reject = fail; }); return { promise, resolve, reject }; };

test('the loop waits one interval, asks due() on fresh state, and never overlaps a slow refresh', async () => {
  const timers = fakeTimers(), runs = [], holds = [];
  let due = false;
  const stop = scheduleAutoRefresh({ timers, due: () => due, run: () => { runs.push(1); const hold = deferred(); holds.push(hold); return hold.promise; } });
  assert.deepEqual(timers.active.map(timer => timer.ms), [AUTO_REFRESH_MS], 'armed once, a full interval ahead, nothing run yet');
  assert.equal(runs.length, 0);
  await timers.fire();
  assert.equal(runs.length, 0, 'not due: nothing runs');
  assert.equal(timers.active.length, 1, 'but the loop keeps going');
  due = true; await timers.fire();
  assert.equal(runs.length, 1);
  assert.equal(timers.active.length, 0, 'no new tick is armed while a refresh is still running');
  holds[0].resolve(); await turn(); await turn();
  assert.equal(timers.active.length, 1, 'the next tick is armed after the refresh settles');
  await timers.fire(); assert.equal(runs.length, 2);
  stop();
  holds[1].resolve(); await turn(); await turn();
  assert.equal(timers.active.length, 0, 'after cancel nothing is armed, even when a refresh settles later');
  assert.equal(timers.list.filter(timer => timer.state === 'cleared').length, 0, 'the armed timer had already fired');
});

test('cancel clears the armed timer, and a failing or throwing run neither stops nor leaks the loop', async () => {
  const timers = fakeTimers();
  let runs = 0, dueCalls = 0;
  const stop = scheduleAutoRefresh({ timers, intervalMs: 5, due: () => { dueCalls++; if (dueCalls === 1) throw new Error('state read failed'); return true; },
    run: () => { runs++; if (runs === 1) throw new Error('sync failure'); return Promise.reject(new Error('async failure')); } });
  assert.equal(timers.active[0].ms, 5);
  await timers.fire(); assert.equal(runs, 0, 'a throwing due() means not due'); assert.equal(timers.active.length, 1);
  await timers.fire(); assert.equal(runs, 1); assert.equal(timers.active.length, 1, 'a synchronous throw still re-arms');
  await timers.fire(); assert.equal(runs, 2); assert.equal(timers.active.length, 1, 'a rejection still re-arms');
  const [armed] = timers.active;
  stop();
  assert.equal(armed.state, 'cleared'); assert.equal(timers.active.length, 0);
  stop(); assert.equal(timers.active.length, 0, 'cancel is idempotent');
});

// Execute the real LocalnetRoot component, hooks and effects against a fake document, fake timers and a recording client.
const jsx = (type, props, ...children) => ({ type, props: { ...props, children } });
const words = node => Array.isArray(node) ? node.map(words).join('') : typeof node === 'string' ? node : node?.props ? words(node.props.children) : '';
const all = (node, predicate, found = []) => {
  if (Array.isArray(node)) { for (const child of node) all(child, predicate, found); return found; }
  if (!node || typeof node !== 'object') return found;
  if (predicate(node)) found.push(node);
  all(node.props?.children, predicate, found);
  return found;
};

async function mount(t) {
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('type Send =')).replace('export function LocalnetRoot', 'function LocalnetRoot');
  const { code } = await transformWithOxc(body, 'LocalnetRoot.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } });
  const view = (patch = {}) => ({ version: 1, phase: 'ready', profileIds: ['p1'], profileId: 'p1', publicKey: 'pk', wallet: { account: '0xabc', chainId: '31337' }, relay: 'open',
    ads: [], sessions: [], trades: [{ id: 'ab'.repeat(32), chainState: 'absent' }], review: null, error: null, ...patch });
  const lockedView = view({ phase: 'locked', profileId: null, publicKey: null, wallet: null, relay: 'closed', trades: [] });
  const slots = [], refs = [], effects = [], pendingEffects = [], timers = fakeTimers();
  let slot = 0, refSlot = 0, effectSlot = 0, dirty = false, current = view(), reply = () => undefined;
  const visibility = new Map(), document = { visibilityState: 'visible', activeElement: null,
    addEventListener: (type, listener) => visibility.set(type, listener), removeEventListener: type => visibility.delete(type) };
  const listeners = new Set(), requests = [];
  const client = { walletAvailable: true, snapshot: () => current, dispose() {}, selectLockedWallet: () => true,
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    async request(command) {
      requests.push(command.type);
      const custom = await reply(command);
      if (custom) return custom;
      if (command.type === 'profile.lock') current = lockedView;
      return { ok: true, snapshot: current };
    } };
  const context = {
    Date, Uint8Array, FormData, setTimeout, clearTimeout, setInterval() { return 0; }, clearInterval() {}, document, window: {}, React: { Fragment: 'fragment' }, jsx,
    runLocalnetUiCommand, resultCopy, ...lock, LocalnetAssetsContext, LocalnetReviewReading, LocalnetTradeFacts,
    scheduleAutoRefresh: options => scheduleAutoRefresh({ ...options, timers }), shouldAutoRefresh, isEditingField, autoRefreshPausedNote,
    createLocalnetClient: () => client, loadInjectedLocalnetConfig: async () => ({ network: { assets: [], deployments: [{ supportedAssetIds: [] }] } }),
    LOCALNET_BANNER: 'Local test fixture', MAX_BACKUP_BYTES: 1, LocalnetWalletPicker: 'wallet-picker', LockedBackup: 'locked-backup', LocalBackupVerification: 'verify-backup',
    LocalnetTradeStatus: 'trade-status', SettlementReceipt: 'receipt', checkDisplayText: () => ({ ok: true, mixedScript: false }),
    t: new Proxy({}, { get: (_, key) => String(key) }), useCallback: fn => fn,
    useState(initial) {
      const index = slot++;
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
      return [slots[index], update => { const next = typeof update === 'function' ? update(slots[index]) : update; if (!Object.is(next, slots[index])) { slots[index] = next; dirty = true; } }];
    },
    useRef(initial) { const index = refSlot++; return refs[index] ??= { current: initial }; },
    useEffect(effect, deps) {
      const index = effectSlot++, previous = effects[index];
      if (previous && deps && deps.length === previous.deps.length && deps.every((dep, k) => Object.is(dep, previous.deps[k]))) return;
      pendingEffects.push(() => { previous?.cleanup?.(); const cleanup = effect(); effects[index] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }; });
    },
  };
  runInNewContext(`${code}\nglobalThis.Root = LocalnetRoot;`, context);
  let tree;
  const render = () => { slot = 0; refSlot = 0; effectSlot = 0; dirty = false; tree = context.Root(); pendingEffects.splice(0).forEach(run => run()); };
  const settle = async () => { for (let round = 0; round < 12; round++) { await turn(); render(); if (!dirty) break; } return tree; };
  render(); await settle();
  t.after(() => { effects.forEach(entry => entry?.cleanup?.()); });
  const emit = next => { current = next; for (const listener of listeners) listener(next); };
  return { requests, timers, document, view, lockedView, emit, settle, setReply: fn => { reply = fn; },
    press: label => { const [button] = all(tree, node => node.type === 'button' && node.props.children.includes(label)); assert.ok(button, label); button.props.onClick(); },
    refreshes: () => requests.filter(type => type === 'refresh').length,
    paused: () => all(tree, node => node.type?.name === 'AutoRefreshPausedNote'),
    async tick() { await timers.fire(); await settle(); } };
}

test('an unlocked profile with a waiting trade is refreshed every 30 s by the existing refresh command and nothing else', async t => {
  const ui = await mount(t);
  assert.deepEqual(ui.timers.active.map(timer => timer.ms), [AUTO_REFRESH_MS]);
  assert.equal(ui.refreshes(), 0, 'nothing runs before the first interval');
  await ui.tick(); assert.equal(ui.refreshes(), 1);
  await ui.tick(); await ui.tick(); assert.equal(ui.refreshes(), 3);
  assert.equal(ui.timers.active.length, 1, 'one loop, never duplicated by re-renders');
  assert.deepEqual([...new Set(ui.requests)].sort(), ['refresh', 'status'], 'no other command is ever run on a timer');
});

test('no loop without a trade, none while locked, and it stops when the profile locks', async t => {
  const none = await mount(t);
  none.emit(none.view({ trades: [] })); await none.settle();
  assert.equal(none.timers.active.length, 0, 'nothing waits on the chain');
  none.emit(none.view()); await none.settle();
  assert.equal(none.timers.active.length, 1);
  none.emit(none.lockedView); await none.settle();
  assert.equal(none.timers.active.length, 0, 'a locked profile stops the loop');
  none.emit(none.view()); await none.settle();
  assert.equal(none.timers.active.length, 1, 'unlocking starts it again');
  assert.equal(none.refreshes(), 0);
});

test('a tick refreshes nothing while the tab is hidden, a field is focused, a review is open, no wallet is connected or every trade is settled', async t => {
  const ui = await mount(t);
  ui.document.visibilityState = 'hidden'; await ui.tick(); assert.equal(ui.refreshes(), 0, 'hidden tab');
  ui.document.visibilityState = 'visible'; ui.document.activeElement = { tagName: 'TEXTAREA' }; await ui.tick(); assert.equal(ui.refreshes(), 0, 'typing');
  ui.document.activeElement = { tagName: 'BUTTON' }; ui.emit(ui.view({ review: { id: 'r1', action: 'fund', expiresAtMs: 1, monotonicExpiresAtMs: 0, manualRisk: null, fields: [], walletRequests: [] } }));
  await ui.settle(); await ui.tick(); assert.equal(ui.refreshes(), 0, 'review open');
  ui.emit(ui.view({ wallet: null })); await ui.settle(); await ui.tick(); assert.equal(ui.refreshes(), 0, 'no wallet');
  ui.emit(ui.view({ trades: [{ id: 'ab'.repeat(32), chainState: 'released' }, { id: 'cd'.repeat(32), chainState: 'refunded' }] })); await ui.settle(); await ui.tick();
  assert.equal(ui.refreshes(), 0, 'settled trades');
  ui.emit(ui.view({ trades: [{ id: 'ab'.repeat(32), chainState: 'funded' }] })); await ui.settle(); await ui.tick();
  assert.equal(ui.refreshes(), 1, 'a funded trade waits for release or refund');
  assert.equal(ui.timers.active.length, 1, 'every skipped tick re-armed the loop');
});

test('a tick leaves checked payment instructions on screen and resumes once they are gone', async t => {
  const ui = await mount(t), payment = { instructions: 'pay here', startedAtMs: 1, monotonicStartedAtMs: 1, lifetimeMs: 30_000 };
  const id = 'ab'.repeat(32);
  ui.emit(ui.view({ trades: [{ id, chainState: 'funded', payment }] })); await ui.settle();
  await ui.tick(); assert.equal(ui.refreshes(), 0, 'instructions showing: the tick sent nothing, so they are not forgotten');
  assert.equal(ui.timers.active.length, 1, 'the skipped tick re-armed the loop');
  await ui.tick(); assert.equal(ui.refreshes(), 0, 'still showing');
  ui.emit(ui.view({ trades: [{ id, chainState: 'funded', payment: null }] })); await ui.settle();
  await ui.tick(); assert.equal(ui.refreshes(), 1, 'the instructions expired: the loop refreshes again');
});

test('a select or an empty field left focused does not stop the loop, but typed text still does', async t => {
  const ui = await mount(t);
  ui.document.activeElement = { tagName: 'TEXTAREA', value: 'half a message' }; await ui.tick(); assert.equal(ui.refreshes(), 0, 'text in a field');
  ui.document.activeElement = { tagName: 'SELECT', value: 'asset-1' }; await ui.tick(); assert.equal(ui.refreshes(), 1, 'a focused select');
  ui.document.activeElement = { tagName: 'INPUT', type: 'text', value: '' }; await ui.tick(); assert.equal(ui.refreshes(), 2, 'an empty field');
});

test('a tick never races a command that is already running', async t => {
  const ui = await mount(t), hold = deferred();
  ui.setReply(command => command.type === 'refresh' ? hold.promise.then(() => undefined) : undefined);
  ui.press('Refresh chain and messages'); await ui.settle();
  assert.equal(ui.refreshes(), 1, 'the button refresh is in flight');
  await ui.tick();
  assert.equal(ui.refreshes(), 1, 'the tick saw the command in flight and sent nothing');
  hold.resolve(); await ui.settle(); await ui.settle();
  await ui.tick(); assert.equal(ui.refreshes(), 2, 'the next tick after it settles runs normally');
});

test('an error pauses the loop so a notice is never wiped by a silent poll, and a manual refresh resumes it', async t => {
  const ui = await mount(t);
  ui.setReply(command => command.type === 'refresh' ? { ok: false, code: 'RPC_UNAVAILABLE', snapshot: ui.view() } : undefined);
  await ui.tick(); assert.equal(ui.refreshes(), 1);
  assert.equal(ui.timers.active.length, 0, 'the failed refresh shows its error and stops polling');
  const [note] = ui.paused();
  assert.ok(note, 'the screen says polling is paused while the notice shows');
  assert.equal(words(note.type(note.props)), AUTO_REFRESH_PAUSED_NOTE);
  ui.setReply(() => undefined);
  ui.press('Refresh chain and messages'); await ui.settle(); await ui.settle();
  assert.equal(ui.refreshes(), 2, 'the person pressed refresh');
  assert.equal(ui.timers.active.length, 1, 'a successful command clears the error and the loop resumes');
  assert.equal(ui.paused().length, 0, 'the note goes away with the notice');
  await ui.tick(); assert.equal(ui.refreshes(), 3);
});

test('the screen adds no interval of its own and wires the loop to the existing send and the live snapshot', async () => {
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  assert.equal(source.split('setInterval(').length, 2, 'the existing 500 ms review clock stays the only interval');
  const root = source.slice(source.indexOf('export function LocalnetRoot'), source.indexOf('function TradeList('));
  assert.equal(root.split('scheduleAutoRefresh(').length, 2, 'one schedule');
  assert.ok(root.includes("run: () => send({ type: 'refresh' })"), 'the only command it runs is the refresh the button sends');
  assert.ok(root.includes('shouldAutoRefresh(client.current?.snapshot()'), 'due is judged on the live snapshot, not a stale render');
  assert.ok(root.includes('pending: pendingRef.current'), 'a command in flight is never raced');
  assert.equal(root.split("send({ type: 'refresh' })").length - 1, 2, 'the button and the schedule are the only refresh senders');
});
