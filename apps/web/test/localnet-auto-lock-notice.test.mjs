import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { setImmediate as turn } from 'node:timers/promises';
import { transformWithOxc } from 'vite';
import { NATIVE_PAYMENT_PREFLIGHT_LIMITS } from '../../../packages/wallet/localnet.ts';
import { runLocalnetUiCommand } from '../src/localnet/ui-command.ts';
import * as lock from '../src/localnet/lock-notice.ts';
import { resultCopy } from '../src/localnet/result-copy.ts';
import { LocalnetAssetsContext, LocalnetReviewReading, LocalnetTradeFacts } from '../src/localnet/LocalnetTradeFacts.tsx';

const unlocked = { phase: 'ready', profileId: 'p1' }, working = { phase: 'working', profileId: 'p1' };
const locked = { phase: 'locked', profileId: null };
const snapshot = view => ({ type: 'snapshot', snapshot: view });

test('the notice copy states the same session limits the controller and payment display enforce', async () => {
  const controller = await readFile(new URL('../src/localnet/controller.ts', import.meta.url), 'utf8');
  const limits = /const REVIEW_MS = (\d+(?:_\d+)*), IDLE_MS = (\d+) \* (\d+(?:_\d+)*),/.exec(controller);
  assert.ok(limits, 'controller session limits declaration found');
  assert.equal(Number(limits[1].replaceAll('_', '')) / 1000, lock.REVIEW_SECONDS, 'review lifetime');
  assert.equal(Number(limits[2]) * Number(limits[3].replaceAll('_', '')) / 60_000, lock.IDLE_LOCK_MINUTES, 'idle lock');
  assert.equal(NATIVE_PAYMENT_PREFLIGHT_LIMITS.freshnessMs / 1000, lock.PAYMENT_DISPLAY_SECONDS, 'payment instruction display');
  // Refresh must stay the one command that does not reset the idle timer, or the note would be wrong.
  assert.match(controller, /if \(command\.type !== 'refresh'\) this\.#touch\(\);/);
  assert.match(controller, /this\.#idle = setTimeout\(\(\) => \{ this\.#drop\(\); this\.#emit\(\); \}, IDLE_MS\);/);
});

test('the session note names every consequence and the way back', () => {
  const note = lock.SESSION_LOCK_NOTE;
  for (const part of [/tab is hidden/, /5 minutes of inactivity/, /Refresh chain and messages does not reset that timer/,
    /review in progress is discarded/, /expires after 30 seconds/, /Payment instructions .* disappear after 30 seconds and when the tab is hidden/,
    /copy what you need before switching tabs or windows/, /unlock the profile, reconnect your wallet, and refresh/]) assert.match(note, part);
  assert.equal(lock.AUTO_LOCK_TITLE, 'Locked automatically');
  for (const part of [/without you pressing Lock profile/, /tab was hidden/, /idle for 5 minutes/, /review in progress was discarded/,
    /unlock the profile, reconnect your wallet, and refresh/]) assert.match(lock.AUTO_LOCK_NOTICE, part);
  for (const text of [note, lock.AUTO_LOCK_NOTICE]) assert.doesNotMatch(text, /—|–/);
});

test('seconds left round up, never exceed one review, and vanish at expiry', () => {
  const at = 1_000_000;
  for (const [left, expected] of [[30_000, 30], [29_001, 30], [29_000, 29], [1_001, 2], [1_000, 1], [1, 1]]) {
    assert.equal(lock.reviewSecondsLeft(at + left, at), expected, String(left));
  }
  assert.equal(lock.reviewSecondsLeft(at + 330_000, at), 30, 'a clock that has not ticked yet cannot overstate the review');
  for (const [expires, now] of [[at, at], [at, at + 1], [Number.NaN, at], [at, Number.NaN], [Number.POSITIVE_INFINITY, at], [at, Number.NEGATIVE_INFINITY]]) {
    assert.equal(lock.reviewSecondsLeft(expires, now), null, `${expires} ${now}`);
    assert.equal(lock.reviewCountdown(expires, now), null);
  }
  assert.match(lock.reviewCountdown(at + 12_000, at), /^12 seconds left to confirm this review\. After that it is discarded and you must prepare a new one\.$/);
  assert.match(lock.reviewCountdown(at + 500, at), /^1 second left to confirm/);
});

const run = (events, start = null) => events.reduce((watch, event) => lock.observeLock(watch, event), start);
test('a locked snapshot after an unlocked one is automatic unless Lock profile was pressed', () => {
  // Idle expiry and every Worker-side drop arrive as a locked snapshot with no press.
  assert.equal(run([snapshot(unlocked), snapshot(locked)]).notice, true);
  // The tab-hidden lock redacts the screen first, then reports the locked snapshot.
  assert.equal(run([snapshot(unlocked), snapshot(null), snapshot(null), snapshot(locked)]).notice, true);
  // A profile that is busy with a command is still open.
  assert.equal(run([snapshot(working), snapshot(locked)]).notice, true);
  // The person pressed Lock profile.
  assert.equal(run([snapshot(unlocked), { type: 'user-lock' }, snapshot(locked)]).notice, false);
  // A failed unlock or restore from the locked screen never had a session to lose.
  assert.equal(run([snapshot(locked), snapshot(locked)]).notice, false);
  assert.equal(run([snapshot(null), snapshot(locked)]).notice, false);
  // The notice survives repeated locked snapshots and a failed unlock attempt, and ends when a profile opens.
  const auto = run([snapshot(unlocked), snapshot(locked)]);
  assert.equal(run([snapshot(locked), snapshot(locked)], auto).notice, true);
  assert.equal(run([snapshot(null)], auto).notice, true);
  assert.equal(run([snapshot(unlocked)], auto).notice, false);
  // A press that left the profile open (no snapshot showed a lock) does not excuse a later automatic lock.
  assert.equal(run([snapshot(unlocked), { type: 'user-lock' }, snapshot(unlocked), snapshot(locked)]).notice, true);
  // A press does not hide the next automatic lock after the person unlocks again.
  assert.equal(run([snapshot(unlocked), { type: 'user-lock' }, snapshot(locked), snapshot(unlocked), snapshot(locked)]).notice, true);
  // A press on its own changes nothing else, and the start state is never mutated.
  assert.deepEqual(lock.observeLock(null, { type: 'user-lock' }), { unlocked: false, userLock: true, notice: false });
  assert.deepEqual(lock.observeLock(null, snapshot(locked)), { unlocked: false, userLock: false, notice: false });
});

// Execute the real LocalnetRoot component, hooks and effects against a fake document and Worker client.
const jsx = (type, props, ...children) => ({ type, props: { ...props, children } });
const all = (node, predicate, found = []) => {
  if (Array.isArray(node)) { for (const child of node) all(child, predicate, found); return found; }
  if (!node || typeof node !== 'object') return found;
  if (predicate(node)) found.push(node);
  all(node.props?.children, predicate, found);
  return found;
};
const text = node => (Array.isArray(node) ? node : [node]).flatMap(child => child && typeof child === 'object' ? text(child.props?.children) : [child])
  .filter(child => typeof child === 'string').join('');

async function mount(t, { startLocked = false } = {}) {
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('type Send =')).replace('export function LocalnetRoot', 'function LocalnetRoot');
  const { code } = await transformWithOxc(body, 'LocalnetRoot.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } });
  const view = (patch = {}) => ({ version: 1, phase: 'ready', profileIds: ['p1'], profileId: 'p1', publicKey: 'pk', wallet: { account: '0xabc', chainId: '31337' }, relay: 'open',
    ads: [], sessions: [], trades: [], review: null, error: null, ...patch });
  const lockedView = view({ phase: 'locked', profileId: null, publicKey: null, wallet: null, relay: 'closed' });
  // A minimal hook runtime: slot-indexed state and refs, effects that re-run when their dependencies change.
  const slots = [], refs = [], effects = [];
  let slot = 0, refSlot = 0, effectSlot = 0, dirty = false, now = 1_000_000;
  const visibility = new Map(), document = { visibilityState: 'visible',
    addEventListener: (type, listener) => visibility.set(type, listener), removeEventListener: type => visibility.delete(type) };
  const listeners = new Set(), requests = [];
  let current = startLocked ? lockedView : view(), lockReply = () => lockedView;
  const client = { walletAvailable: true, snapshot: () => current, dispose() {}, selectLockedWallet: () => true,
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    async request(command) {
      requests.push(command.type);
      if (command.type === 'profile.lock') current = lockReply();
      return { ok: true, snapshot: current };
    } };
  const emit = next => { current = next; for (const listener of listeners) listener(next); };
  const context = {
    Date: class extends Date { static now() { return now; } }, Uint8Array, FormData, setTimeout, clearTimeout, setInterval() { return 0; }, clearInterval() {},
    document, window: {}, React: { Fragment: 'fragment' }, jsx, runLocalnetUiCommand, resultCopy, ...lock, LocalnetAssetsContext, LocalnetReviewReading, LocalnetTradeFacts,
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
  const pendingEffects = [];
  runInNewContext(`${code}\nglobalThis.Root = LocalnetRoot;`, context);
  let tree;
  const render = () => { slot = 0; refSlot = 0; effectSlot = 0; dirty = false; tree = context.Root(); pendingEffects.splice(0).forEach(run => run()); };
  const settle = async () => {
    for (let round = 0; round < 12; round++) { await turn(); render(); if (!dirty) break; }
    return tree;
  };
  render(); await settle();
  t.after(() => { effects.forEach(entry => entry?.cleanup?.()); });
  return { context, client, requests, document, visibility, emit, settle, view, lockedView, get tree() { return tree; },
    setNow: value => { now = value; }, setLockReply: reply => { lockReply = reply; },
    has: type => all(tree, node => node.type === context[type]).length, press: label => {
      const [button] = all(tree, node => node.type === 'button' && node.props.children.includes(label)); assert.ok(button, label); button.props.onClick(); } };
}

test('LocalnetRoot shows the session note while unlocked and the automatic-lock notice only after an automatic lock', async t => {
  const ui = await mount(t);
  assert.equal(ui.has('SessionLockNote'), 1, 'persistent note beside the profile status');
  assert.equal(ui.has('AutoLockNotice'), 0);
  const note = ui.context.SessionLockNote();
  assert.equal(note.type, 'p'); assert.equal(text(note), lock.SESSION_LOCK_NOTE);

  // Controller idle expiry: a locked snapshot arrives through the subscription with no press.
  ui.emit(ui.lockedView); await ui.settle();
  assert.equal(ui.has('SessionLockNote'), 0, 'the note belongs to an open session');
  assert.equal(ui.has('AutoLockNotice'), 1);
  const notice = ui.context.AutoLockNotice();
  assert.equal(notice.props.role, 'status'); assert.equal(text(notice), `${lock.AUTO_LOCK_TITLE} ${lock.AUTO_LOCK_NOTICE}`);
  // The notice stays through further locked snapshots and ends once a profile opens.
  ui.emit({ ...ui.lockedView }); await ui.settle(); assert.equal(ui.has('AutoLockNotice'), 1);
  ui.emit(ui.view()); await ui.settle();
  assert.equal(ui.has('AutoLockNotice'), 0); assert.equal(ui.has('SessionLockNote'), 1);
});

test('hiding the tab locks, redacts the screen at once, and then explains the lock', async t => {
  const ui = await mount(t);
  ui.document.visibilityState = 'hidden'; ui.visibility.get('visibilitychange')();
  await ui.settle();
  assert.deepEqual(ui.requests.filter(type => type === 'profile.lock'), ['profile.lock'], 'the existing lock request is unchanged');
  assert.equal(ui.has('AutoLockNotice'), 1);
});

test('pressing Lock profile locks without the automatic notice, and a failed press does not hide a later automatic lock', async t => {
  const ui = await mount(t);
  ui.press('Lock profile'); await ui.settle();
  assert.deepEqual(ui.requests.filter(type => type === 'profile.lock'), ['profile.lock']);
  assert.equal(ui.has('AutoLockNotice'), 0, 'a person who pressed Lock profile needs no notice');

  const again = await mount(t);
  again.setLockReply(() => again.view());
  again.press('Lock profile'); await again.settle();
  assert.equal(again.has('SessionLockNote'), 1, 'the profile stayed open');
  again.emit(again.lockedView); await again.settle();
  assert.equal(again.has('AutoLockNotice'), 1);
});

test('a screen that opens locked, or fails to unlock, shows no automatic-lock notice', async t => {
  const ui = await mount(t, { startLocked: true });
  assert.equal(ui.has('AutoLockNotice'), 0, 'nothing was open, so nothing locked');
  ui.emit({ ...ui.lockedView }); await ui.settle();
  assert.equal(ui.has('AutoLockNotice'), 0, 'a failed unlock drops the attempt, not a session');
  ui.emit(ui.view()); await ui.settle();
  assert.equal(ui.has('SessionLockNote'), 1);
  ui.emit(ui.lockedView); await ui.settle();
  assert.equal(ui.has('AutoLockNotice'), 1, 'a profile that was open then locked');
});

test('the wallet review panel counts seconds down from the existing clock and is silent once it expires', async t => {
  const ui = await mount(t);
  const expiresAtMs = 1_030_000;
  ui.emit(ui.view({ review: { id: 'r1', action: 'fund', expiresAtMs, monotonicExpiresAtMs: 0, manualRisk: null, fields: [], walletRequests: [] } }));
  ui.setNow(1_000_000); await ui.settle();
  const [line] = all(ui.tree, node => node.type === ui.context.ReviewCountdown);
  assert.ok(line, 'countdown inside the review panel');
  assert.equal(line.props.expiresAtMs, expiresAtMs);
  assert.equal(text(ui.context.ReviewCountdown({ expiresAtMs, now: 1_000_000 })), lock.reviewCountdown(expiresAtMs, 1_000_000));
  assert.match(text(ui.context.ReviewCountdown({ expiresAtMs, now: 1_000_000 })), /^30 seconds left to confirm this review/);
  assert.match(text(ui.context.ReviewCountdown({ expiresAtMs, now: 1_021_000 })), /^9 seconds left/);
  assert.equal(ui.context.ReviewCountdown({ expiresAtMs, now: expiresAtMs }), null);
  // The line sits inside the review region, after the wallet prompt count and before the expiry alert.
  const region = all(ui.tree, node => node.type === 'section' && node.props['aria-label'] === 'Wallet action review')[0];
  assert.ok(region); assert.equal(all(region, node => node.type === ui.context.ReviewCountdown).length, 1);
  assert.equal(all(region, node => node.type === 'p' && node.props.role === 'alert').length, 0, 'not expired yet');
  // The 500 ms clock drives it: nothing here adds a timer of its own.
  assert.equal(ui.requests.filter(type => type !== 'status').length, 0, 'a countdown sends no command');
});

test('the countdown reads only the existing clock and adds no timer or command', async () => {
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  assert.equal(source.split('setInterval(').length, 2, 'the existing 500 ms clock is the only interval');
  assert.ok(source.includes('setInterval(() => setClock(Date.now()), 500)'));
  assert.equal(source.split('<ReviewCountdown ').length, 2);
  assert.ok(source.includes('<ReviewCountdown expiresAtMs={review.expiresAtMs} now={clock} />'));
});
