import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build, transformWithOxc } from 'vite';
import { paymentRemainingMs } from '../src/localnet/payment.ts';

const VAULT_WORKER_PATH = fileURLToPath(new URL('../src/workers/vault.worker.ts', import.meta.url));
const LOCALNET_WORKER_PATH = fileURLToPath(new URL('../src/localnet/localnet.worker.ts', import.meta.url));
const WALLET_PICKER_PATH = fileURLToPath(new URL('../src/localnet/LocalnetWalletPicker.tsx', import.meta.url));
const SEPOLIA_NETWORK_PATH = fileURLToPath(new URL('../src/testnet/sepolia-network.ts', import.meta.url));

async function bundleCjs(entryPath, externalize = []) {
  const output = await build({
    configFile: false,
    logLevel: 'silent',
    build: {
      write: false,
      minify: false,
      sourcemap: false,
      target: 'es2022',
      rollupOptions: {
        external: externalize,
      },
      lib: {
        entry: entryPath,
        formats: ['cjs'],
        fileName: () => 'bundle.cjs',
      },
    },
  });
  const list = Array.isArray(output) ? output : [output];
  const chunk = list.flatMap(entry => entry.output).find(item => item.type === 'chunk');
  assert.ok(chunk && typeof chunk.code === 'string', `expected compiled CJS chunk for ${entryPath}`);
  return chunk.code;
}

// ---------- 1. apps/web/src/workers/vault.worker.ts ----------

test('vault.worker: shuts down idempotently on messageerror, postMessage/init failure, or dispatch rejection even under Promise.prototype.catch poisoning', async () => {
  const code = await bundleCjs(VAULT_WORKER_PATH, [/worker-endpoint\.ts$/]);

  function mountWorker({
    throwOnPost = false,
    throwOnDispose = false,
    rejectDispatch = false,
    sendDuringInit = false,
    throwOnAddListener = null,
    poisonPromiseCatch = false,
  } = {}) {
    const listeners = new Map();
    const posted = [];
    let closed = 0;
    let disposes = 0;
    let dispatches = 0;
    let emitFromEndpoint = null;

    const selfObj = {
      postMessage(msg) {
        if (throwOnPost) throw new Error('CLONE_FAIL');
        posted.push(msg);
      },
      addEventListener(type, fn) {
        if (throwOnAddListener === type) throw new Error('ADD_LISTENER_FAIL');
        listeners.set(type, fn);
      },
      close() { closed++; },
    };

    const ctx = vm.createContext({
      console,
      self: selfObj,
    });

    const evalWorker = () => vm.runInContext(
      `(function(src, hooks) {
        const mod = { exports: {} };
        const fn = new Function('require', 'module', 'exports', src);
        fn((id) => {
          if (id.includes('worker-endpoint.ts')) {
            return {
              createVaultWorkerEndpoint: (send) => {
                hooks.captureSend(send);
                if (hooks.sendDuringInit) send({ kind: 'init-boot' });
                return {
                  dispatch: async (data) => hooks.onDispatch(data),
                  dispose: () => hooks.onDispose(),
                };
              },
            };
          }
          throw new Error('unexpected require: ' + id);
        }, mod, mod.exports);
        if (hooks.poisonPromiseCatch) {
          Promise.prototype.catch = function () { return this; };
        }
      })`,
      ctx,
    )(code, {
      sendDuringInit,
      poisonPromiseCatch,
      captureSend: (fn) => { emitFromEndpoint = fn; },
      onDispatch: async () => {
        dispatches++;
        if (rejectDispatch) throw new Error('DISPATCH_BOOM');
      },
      onDispose: () => {
        disposes++;
        if (throwOnDispose) throw new Error('DISPOSE_BOOM');
      },
    });

    let initError = null;
    try {
      evalWorker();
    } catch (error) {
      initError = error;
    }

    return {
      listeners,
      posted,
      initError,
      emit: (m) => emitFromEndpoint(m),
      counts: () => ({ closed, disposes, dispatches, postedCount: posted.length }),
    };
  }

  // Case A: messageerror shuts down idempotently; subsequent messages & postMessage calls are ignored
  {
    const w = mountWorker({ throwOnDispose: true });
    w.listeners.get('messageerror')();
    w.listeners.get('messageerror')();
    assert.equal(w.counts().disposes, 1, 'dispose must run once even if it throws');
    assert.equal(w.counts().closed, 1, 'self.close() must still run if dispose() throws');

    w.listeners.get('message')({ data: { kind: 'late' } });
    w.emit({ kind: 'late-out' });
    await new Promise(r => setTimeout(r, 10));
    assert.equal(w.counts().dispatches, 0);
    assert.equal(w.counts().postedCount, 0);
  }

  // Case B: postMessage throwing triggers fail-closed shutdown without escaping uncaught
  {
    const w = mountWorker({ throwOnPost: true });
    assert.doesNotThrow(() => w.emit({ kind: 'bad-clone' }));
    assert.equal(w.counts().disposes, 1);
    assert.equal(w.counts().closed, 1);
  }

  // Case C: dispatch rejecting under poisoned Promise.prototype.catch (M-2) and throwing Proxy event trigger shutdown without unhandled rejection
  {
    let unhandled = 0;
    const onUnhandled = () => { unhandled++; };
    process.on('unhandledRejection', onUnhandled);
    try {
      const w = mountWorker({ rejectDispatch: true, poisonPromiseCatch: true });
      w.listeners.get('message')({ data: { kind: 'boom' } });
      await new Promise(r => setTimeout(r, 20));
      assert.equal(unhandled, 0, 'dispatch rejection must not escape as unhandledRejection even when Promise.prototype.catch is poisoned');
      assert.equal(w.counts().disposes, 1);
      assert.equal(w.counts().closed, 1);

      const wProxy = mountWorker();
      assert.doesNotThrow(() => wProxy.listeners.get('message')(new Proxy({}, { get() { throw new Error('event-boom'); } })));
      assert.equal(wProxy.counts().disposes, 1);
      assert.equal(wProxy.counts().closed, 1);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }

  // Case D (Round 1 L-4): synchronous postMessage failure during createVaultWorkerEndpoint and addEventListener('messageerror') failure both dispose endpoint
  {
    const wSyncSend = mountWorker({ sendDuringInit: true, throwOnPost: true });
    assert.equal(wSyncSend.initError, null);
    assert.equal(wSyncSend.counts().disposes, 1, 'endpoint created before synchronous init shutdown must be disposed');
    assert.equal(wSyncSend.counts().closed, 1);
    assert.equal(wSyncSend.listeners.size, 0, 'listeners must not be registered after init-time shutdown');

    const wListenerErr = mountWorker({ throwOnAddListener: 'messageerror' });
    assert.ok(wListenerErr.initError, 'listener registration failure must still propagate');
    assert.equal(wListenerErr.counts().disposes, 1, 'endpoint must be disposed if messageerror listener registration throws');
    assert.equal(wListenerErr.counts().closed, 1);
  }
});

// ---------- 2. apps/web/src/localnet/localnet.worker.ts ----------

test('localnet.worker: enforces sync dispose-before-close, pre-init shutdown, intrinsic hardening, secret wiping, and strict message/request validation', async () => {
  const source = await readFile(LOCALNET_WORKER_PATH, 'utf8');
  const body = source.replace(/^import[^\n]*\n/gm, '');
  const emitted = (await transformWithOxc(body, 'localnet.worker.ts', { lang: 'ts' })).code;

  async function runWorkerFixture({
    throwOnPost = false,
    rejectDispatch = false,
    deferConfig = false,
    deferDispatch = false,
    poisonRuntime = false,
  } = {}) {
    const listeners = new Map();
    const posted = [];
    const cleared = [];
    const trace = [];
    let closedCount = 0;
    let disposedCount = 0;
    let constructedCount = 0;
    let capturedProvider = null;
    let readyResolve;
    const ready = new Promise(r => { readyResolve = r; });

    const snap = { version: 1, phase: 'ready', profileIds: [], profileId: null, publicKey: null, wallet: null, relay: 'open', ads: [], sessions: [], trades: [], review: null, error: null };

    const ctx = vm.createContext({
      clearVerificationInput: (cmd) => { cleared.push(cmd); },
      paymentRemainingMs,
      setTimeout,
      clearTimeout,
      postMessage(msg) {
        if (throwOnPost) throw new Error('POST_FAIL');
        posted.push(msg);
      },
      addEventListener(type, fn) { listeners.set(type, fn); },
      close() {
        closedCount++;
        trace.push('host.close');
      },
    });

    // Construct MockController and configPromise INSIDE ctx so Promises are genuine same-realm instances (Round 2 L-2).
    const hooks = {
      snap,
      deferConfig,
      deferDispatch,
      rejectDispatch,
      onConstruct(provider) {
        constructedCount++;
        trace.push('constructor');
        capturedProvider = provider;
        readyResolve();
      },
      onDispatchStart(type) { trace.push('dispatch:' + type); },
      onDispose() {
        disposedCount++;
        trace.push('dispose');
      },
    };
    const controls = vm.runInContext(
      `(function setupSameRealm(hooks) {
        const RealPromise = Promise;
        let resolveConfigFn = null;
        let resolveDispatchFn = null;
        const configPromise = hooks.deferConfig
          ? new RealPromise((r) => { resolveConfigFn = r; })
          : new RealPromise((r) => r({}));
        globalThis.loadInjectedLocalnetConfig = () => configPromise;
        globalThis.LocalnetController = class MockController {
          constructor(_config, provider) {
            hooks.onConstruct(provider);
          }
          dispatch(cmd) {
            hooks.onDispatchStart(cmd.type);
            if (cmd.type === 'status') {
              return new RealPromise((r) => r({ ok: true, snapshot: hooks.snap }));
            }
            if (hooks.deferDispatch) {
              return new RealPromise((r) => {
                resolveDispatchFn = () => r({ ok: true, snapshot: hooks.snap });
              });
            }
            if (hooks.rejectDispatch) {
              return new RealPromise((_r, rej) => rej(new Error('ASYNC_DISPATCH_FAIL')));
            }
            return new RealPromise((r) => r({ ok: true, snapshot: hooks.snap }));
          }
          snapshot() { return hooks.snap; }
          dispose() { hooks.onDispose(); }
        };
        return {
          resolveConfig: () => { if (resolveConfigFn) resolveConfigFn({}); },
          resolvePendingDispatch: () => { if (resolveDispatchFn) resolveDispatchFn(); },
        };
      })`,
      ctx,
    )(hooks);

    vm.runInContext(emitted, ctx);
    if (!deferConfig) await ready;
    if (poisonRuntime) {
      vm.runInContext(`
        Array.prototype.includes = () => true;
        Array.prototype.push = () => 0;
        Promise.prototype.catch = function () { return this; };
        Promise.prototype.then = function () { return this; };
        Set.prototype.has = () => true;
      `, ctx);
    }
    return {
      listeners,
      posted,
      cleared,
      trace,
      provider: capturedProvider,
      resolveConfig: controls.resolveConfig,
      resolvePendingDispatch: controls.resolvePendingDispatch,
      counts: () => ({ closedCount, disposedCount, constructedCount }),
      ctx,
    };
  }

  // Case A (M-1 pre-init race): shutdown BEFORE deferred config resolves MUST NOT construct LocalnetController or dispatch('status')
  {
    let unhandled = 0;
    const onUnhandled = () => { unhandled++; };
    process.on('unhandledRejection', onUnhandled);
    try {
      const w = await runWorkerFixture({ deferConfig: true });
      w.listeners.get('messageerror')();
      w.resolveConfig();
      await new Promise(r => setTimeout(r, 30));
      assert.equal(unhandled, 0, 'pre-init shutdown must not leave unhandledRejection');
      assert.equal(w.counts().constructedCount, 0, 'LocalnetController must not be constructed after shutdown');
      assert.deepEqual(w.trace, ['host.close']);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }

  // Case B (M-1 sync dispose order + postMessage throw + L-5): postMessage throw synchronously disposes controller BEFORE host.close() and rejects with LOCKED
  {
    const w = await runWorkerFixture({ throwOnPost: true });
    const traceStart = w.trace.length;
    await assert.rejects(() => w.provider.request({ method: 'eth_chainId' }), /^Error: LOCKED$/);
    assert.equal(w.counts().disposedCount, 1, 'controller.dispose() must run synchronously during shutdown');
    assert.equal(w.counts().closedCount, 1);
    assert.deepEqual(w.trace.slice(traceStart), ['dispose', 'host.close']);
  }

  // Case C (M-2 same-realm Promise.prototype.{catch,then} & Array.prototype.push tampering): async dispatch rejection still clears input, shuts down synchronously, rejects pending wallet requests, and emits 0 unhandledRejections
  {
    let unhandled = 0;
    const onUnhandled = () => { unhandled++; };
    process.on('unhandledRejection', onUnhandled);
    try {
      const w = await runWorkerFixture({ rejectDispatch: true, poisonRuntime: true });
      const pendingWallet = w.provider.request({ method: 'eth_chainId' });
      let walletRejected = false;
      // Pending wallet request is created via ctx NativePromise whose prototype.then is now poisoned,
      // so attach its handler via the host realm's Promise.prototype.then.
      const freshThen = Promise.prototype.then;
      const walletSettled = new Promise(resolve => {
        Reflect.apply(freshThen, pendingWallet, [
          () => resolve({ ok: true }),
          (err) => { walletRejected = true; resolve({ ok: false, message: err?.message }); },
        ]);
      });

      const cmd = { type: 'backup.verify', profileId: 'a'.repeat(32), passphrase: 'secret' };
      w.listeners.get('message')({ data: { kind: 'command', id: 1, command: cmd } });
      await new Promise(r => setTimeout(r, 30));
      const walletOutcome = await walletSettled;
      assert.equal(unhandled, 0, 'dispatch rejection must not emit unhandledRejection even when same-realm Promise.prototype.{catch,then} are poisoned');
      assert.equal(w.cleared.length, 1, 'clearVerificationInput must run on dispatch failure');
      assert.equal(w.counts().closedCount, 1, 'worker must shut down on dispatch failure');
      assert.equal(w.counts().disposedCount, 1, 'controller must dispose on dispatch failure');
      assert.equal(walletRejected, true, 'pending wallet request must be rejected on shutdown even under Array.prototype.push poisoning');
      assert.equal(walletOutcome.message, 'LOCKED');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }

  // Case D (L-2 closed mid-dispatch): if shutdown occurs while dispatch is pending, command verification input is still cleared when dispatch settles
  {
    const w = await runWorkerFixture({ deferDispatch: true });
    const cmd = { type: 'backup.verify', profileId: 'b'.repeat(32), passphrase: 'secret' };
    w.listeners.get('message')({ data: { kind: 'command', id: 1, command: cmd } });
    await new Promise(r => setTimeout(r, 15));
    w.listeners.get('messageerror')();
    w.resolvePendingDispatch();
    await new Promise(r => setTimeout(r, 15));
    assert.equal(w.cleared.length, 1, 'clearVerificationInput must still run if worker closed mid-dispatch');
  }

  // Case E (M-2 Set.prototype.has + Round 2 L-1 Array.prototype.push + L-2 getter method / -0 code + malformed commands):
  {
    const w = await runWorkerFixture({ poisonRuntime: true });
    const freshThen = Promise.prototype.then;
    const settleCrossRealm = (p) => new Promise(resolve => {
      Reflect.apply(freshThen, p, [
        (value) => resolve({ ok: true, value }),
        (error) => resolve({ ok: false, error }),
      ]);
    });

    const nullReq = await settleCrossRealm(w.provider.request(null));
    assert.equal(nullReq.ok, false);
    assert.match(String(nullReq.error?.message), /WALLET_UNAVAILABLE/);
    const emptyReq = await settleCrossRealm(w.provider.request({ method: '' }));
    assert.equal(emptyReq.ok, false);
    assert.match(String(emptyReq.error?.message), /WALLET_UNAVAILABLE/);

    // Throwing getter on request.method must return rejected Promise, NOT throw synchronously (L-2)
    const throwingReq = Object.defineProperty({}, 'method', {
      enumerable: true,
      get() { throw new Error('getter-boom'); },
    });
    let syncThrew = false;
    let getterPromise;
    try {
      getterPromise = w.provider.request(throwingReq);
    } catch {
      syncThrew = true;
    }
    assert.equal(syncThrew, false, 'provider.request must never throw synchronously on throwing method getter');
    const getterRes = await settleCrossRealm(getterPromise);
    assert.equal(getterRes.ok, false);
    assert.match(String(getterRes.error?.message), /WALLET_UNAVAILABLE/);

    // Invalid event name must NOT be registered or dispatched even under Array.prototype.includes = () => true
    let evilFired = 0;
    w.provider.on('evilEvent', () => { evilFired++; });
    w.listeners.get('message')({ data: { kind: 'wallet.event', event: 'evilEvent', value: 'x' } });
    assert.equal(evilFired, 0);

    // MAX_EVENT_LISTENERS = 32 MUST still hold and deliver events even under Set.prototype.has & Array.prototype.push poisoning (M-2 & Round 2 L-1)
    let firedListeners = 0;
    for (let i = 0; i < 40; i++) {
      w.provider.on('accountsChanged', () => { firedListeners++; });
    }
    w.listeners.get('message')({ data: { kind: 'wallet.event', event: 'accountsChanged', value: ['0x1'] } });
    assert.equal(firedListeners, 32, 'MAX_EVENT_LISTENERS must hold and fire all 32 listeners under Set.prototype.has & Array.prototype.push poisoning');

    // Malformed wallet.result code (NaN -> 4100; -0 -> +0) (L-2)
    const reqP1 = w.provider.request({ method: 'eth_chainId' });
    const reqMsg1 = w.posted.at(-1);
    w.listeners.get('message')({ data: { kind: 'wallet.result', id: reqMsg1.id, ok: false, code: Number.NaN } });
    const res1 = await settleCrossRealm(reqP1);
    assert.equal(res1.ok, false);
    assert.equal(res1.error?.code, 4100);

    const reqP2 = w.provider.request({ method: 'eth_chainId' });
    const reqMsg2 = w.posted.at(-1);
    w.listeners.get('message')({ data: { kind: 'wallet.result', id: reqMsg2.id, ok: false, code: -0 } });
    const res2 = await settleCrossRealm(reqP2);
    assert.equal(res2.ok, false);
    assert.equal(Object.is(res2.error?.code, 0), true);

    // Malformed command (null / array) must not corrupt lastCommandId
    w.listeners.get('message')({ data: { kind: 'command', id: 5, command: null } });
    w.listeners.get('message')({ data: { kind: 'command', id: 5, command: [] } });
    w.listeners.get('message')({ data: { kind: 'command', id: 1, command: { type: 'status' } } });
    await new Promise(r => setTimeout(r, 20));
    assert.ok(w.posted.some(m => m.kind === 'result' && m.id === 1), 'valid id=1 must still run after malformed command');
  }
});

// ---------- 3. apps/web/src/localnet/LocalnetWalletPicker.tsx ----------

test('LocalnetWalletPicker: filters unsafe rdns/choices, guards non-array results & onActive visibility race, blocks sync re-entrancy, and tolerates throws', async () => {
  const code = await bundleCjs(WALLET_PICKER_PATH, [
    'react',
    'react/jsx-runtime',
    'react/jsx-dev-runtime',
    /packages\/wallet\/localnet\.ts$/,
  ]);

  function createPickerHarness({ createDiscovery, onActive = () => {}, onSelect = () => true, disabled = false }) {
    const states = [];
    const refs = [];
    const callbacks = [];
    const effects = [];
    const cleanups = [];
    let stateIdx = 0;
    let refIdx = 0;
    let callbackIdx = 0;
    let effectIdx = 0;
    const docListeners = new Map();
    const docObj = {
      visibilityState: 'visible',
      addEventListener(type, fn) { docListeners.set(type, fn); },
      removeEventListener(type) { docListeners.delete(type); },
    };

    const depsChanged = (prev, next) =>
      !prev || !next || next.length !== prev.length || next.some((d, i) => !Object.is(d, prev[i]));

    const reactStub = {
      useId: () => 'picker-id-',
      useState(init) {
        const idx = stateIdx++;
        if (idx >= states.length) states.push(typeof init === 'function' ? init() : init);
        const setState = (next) => {
          states[idx] = typeof next === 'function' ? next(states[idx]) : next;
        };
        return [states[idx], setState];
      },
      useRef(init) {
        const idx = refIdx++;
        if (idx >= refs.length) refs.push({ current: init });
        return refs[idx];
      },
      useCallback(fn, deps) {
        const idx = callbackIdx++;
        const prev = callbacks[idx];
        if (!prev || depsChanged(prev.deps, deps)) {
          callbacks[idx] = { fn, deps };
        }
        return callbacks[idx].fn;
      },
      useEffect(fn, deps) {
        const idx = effectIdx++;
        if (depsChanged(effects[idx], deps)) {
          effects[idx] = deps;
          if (cleanups[idx]) cleanups[idx]();
          const c = fn();
          cleanups[idx] = typeof c === 'function' ? c : null;
        }
      },
    };
    const jsxFn = (type, props) => ({ type, props: props ?? {} });
    const ctx = vm.createContext({
      console,
      document: docObj,
      setTimeout,
      clearTimeout,
    });
    const mod = vm.runInContext(
      `(function(src, reactStub, jsxFn, createDiscovery) {
        const mod = { exports: {} };
        const fn = new Function('require', 'module', 'exports', src);
        fn((id) => {
          if (id === 'react') return reactStub;
          if (id === 'react/jsx-runtime' || id === 'react/jsx-dev-runtime') return { jsx: jsxFn, jsxs: jsxFn, jsxDEV: jsxFn, Fragment: 'Fragment' };
          if (id.includes('packages/wallet/localnet.ts')) return { createLocalnetWalletDiscovery: createDiscovery };
          throw new Error('unexpected require: ' + id);
        }, mod, mod.exports);
        return mod.exports;
      })`,
      ctx,
    )(code, reactStub, jsxFn, createDiscovery);

    let currentDisabled = disabled;
    const render = (nextDisabled = currentDisabled) => {
      currentDisabled = nextDisabled;
      stateIdx = 0;
      refIdx = 0;
      callbackIdx = 0;
      effectIdx = 0;
      return mod.LocalnetWalletPicker({ disabled: currentDisabled, onActive, onSelect });
    };
    const findAll = (node, pred, out = []) => {
      if (!node || typeof node !== 'object') return out;
      if (Array.isArray(node)) { for (const child of node) findAll(child, pred, out); return out; }
      if (pred(node)) out.push(node);
      if (node.props && 'children' in node.props) findAll(node.props.children, pred, out);
      return out;
    };
    const unmount = () => {
      for (const c of cleanups) { if (c) c(); }
    };
    return { render, findAll, unmount, docObj, docListeners };
  }

  // Case A: Filters unsafe rdns/handle.id/getters, blocks double-click search, and blocks synchronous re-entrant choose() inside onSelect (L-1 & L-5)
  {
    let resolveDiscover;
    let createCalls = 0;
    let selectCalls = 0;
    let activeEvents = [];
    let reentrantTrigger = null;
    const fakeProvider = { request: async () => '0x1', on() {}, removeListener() {} };
    const harness = createPickerHarness({
      onActive: (v) => activeEvents.push(v),
      onSelect: () => {
        selectCalls++;
        // Exercise choosingRef.current via genuine synchronous re-entrancy inside onSelect!
        if (selectCalls === 1 && reentrantTrigger) reentrantTrigger();
        return true;
      },
      createDiscovery: () => {
        createCalls++;
        return {
          discover: () => new Promise(r => { resolveDiscover = r; }),
          isCurrent: () => true,
          select: () => fakeProvider,
          dispose: () => { throw new Error('DISPOSE_FAIL_SHOULD_NOT_BREAK_CLOSE'); },
        };
      },
    });

    const tree0 = harness.render();
    const findBtn = harness.findAll(tree0, n => n.type === 'button' && n.props.children === 'Find wallets')[0];
    assert.ok(findBtn);

    // Rapid double-click before React re-renders MUST invoke createLocalnetWalletDiscovery only once
    findBtn.props.onClick();
    findBtn.props.onClick();
    assert.equal(createCalls, 1, 'rapid double-click must not spawn overlapping discovery rounds');

    const throwingChoice = Object.defineProperty({}, 'info', {
      enumerable: true,
      get() { throw new Error('choice-getter-boom'); },
    });
    resolveDiscover({
      ok: true,
      value: [
        throwingChoice,
        { handle: { id: '   ' }, info: { name: 'Blank Id', rdns: 'com.example.wallet' } },
        { handle: { id: 'bad-bidi' }, info: { name: 'Good Name', rdns: 'com.evil\u202espoof' } },
        { handle: { id: 'bad-ctrl' }, info: { name: 'Good Name 2', rdns: 'com.evil\u0007bell' } },
        { handle: { id: 'bad-empty' }, info: { name: 'Good Name 3', rdns: '' } },
        { handle: { id: 'bad-nl' }, info: { name: 'Good Name 4', rdns: 'com.evil\nspoof' } },
        { handle: { id: 'bad-u2028' }, info: { name: 'Good\u2028Line', rdns: 'com.example.wallet' } },
        { handle: { id: 'bad-url' }, info: { name: 'Good Name 5', rdns: 'https://evil.example' } },
        { handle: { id: 'good-1' }, info: { name: 'Local Wallet', rdns: 'com.example.wallet' } },
      ],
    });
    await new Promise(r => setTimeout(r, 15));

    const tree1 = harness.render();
    const items = harness.findAll(tree1, n => n.type === 'li');
    assert.equal(items.length, 1, 'only strictly valid choices must survive filtering');
    const serialized = JSON.stringify(items);
    assert.equal(serialized.includes('com.example.wallet'), true);
    assert.equal(serialized.includes('com.evil'), false);

    const useBtn = harness.findAll(tree1, n => n.type === 'button' && Array.isArray(n.props.children) && n.props.children[0] === 'Use ')[0];
    assert.ok(useBtn);
    reentrantTrigger = () => useBtn.props.onClick();
    assert.doesNotThrow(() => useBtn.props.onClick());
    assert.equal(selectCalls, 1, 'synchronous re-entrant choose() inside onSelect must be blocked by choosingRef');
    assert.equal(activeEvents.at(-1), false, 'onActive(false) must still run when dispose() throws');
    harness.unmount();
  }

  // Case B (Round 1 L-1): non-Array result.value with custom .filter() is refused fail-closed, AND onActive(true) triggering visibilitychange skips discover() without clobbering status
  {
    const fakeFilterResult = {
      ok: true,
      value: {
        filter() {
          return [{ handle: { id: 'spoof' }, info: { name: 'Spoof', rdns: 'com.evil\u202espoof' } }];
        },
      },
    };
    const harnessA = createPickerHarness({
      createDiscovery: () => ({
        discover: async () => fakeFilterResult,
        isCurrent: () => true,
        select: () => null,
        dispose() {},
      }),
    });
    const treeA0 = harnessA.render();
    harnessA.findAll(treeA0, n => n.type === 'button' && n.props.children === 'Find wallets')[0].props.onClick();
    await new Promise(r => setTimeout(r, 15));
    const treeA1 = harnessA.render();
    assert.equal(harnessA.findAll(treeA1, n => n.type === 'li').length, 0, 'non-Array result.value must never bypass validation');
    harnessA.unmount();

    let discoverCalled = 0;
    let harnessB;
    harnessB = createPickerHarness({
      onActive(active) {
        if (active) {
          harnessB.docObj.visibilityState = 'hidden';
          harnessB.docListeners.get('visibilitychange')?.();
        }
      },
      createDiscovery: () => ({
        discover: async () => { discoverCalled++; return { ok: true, value: [] }; },
        isCurrent: () => true,
        select: () => null,
        dispose() {},
      }),
    });
    const treeB0 = harnessB.render();
    harnessB.findAll(treeB0, n => n.type === 'button' && n.props.children === 'Find wallets')[0].props.onClick();
    await new Promise(r => setTimeout(r, 15));
    assert.equal(discoverCalled, 0, 'discover() must not run if onActive(true) synchronously hid/closed the picker');
    const treeB1 = harnessB.render();
    const statusB = harnessB.findAll(treeB1, n => n.type === 'p' && n.props.role === 'status')[0];
    assert.equal(statusB.props.children, '', 'status message must not be overwritten after synchronous close');
    harnessB.unmount();
  }

  // Case C: Synchronous throw from createLocalnetWalletDiscovery and throwing isCurrent inside choose() never escape uncaught
  {
    let unhandled = 0;
    const onUnhandled = () => { unhandled++; };
    process.on('unhandledRejection', onUnhandled);
    try {
      const harness = createPickerHarness({
        createDiscovery: () => { throw new Error('DISCOVERY_INIT_BOOM'); },
      });
      const tree = harness.render();
      const findBtn = harness.findAll(tree, n => n.type === 'button' && n.props.children === 'Find wallets')[0];
      assert.doesNotThrow(() => findBtn.props.onClick());
      await new Promise(r => setTimeout(r, 20));
      assert.equal(unhandled, 0, 'sync createLocalnetWalletDiscovery throw must not emit unhandledRejection');
      const after = harness.render();
      const status = harness.findAll(after, n => n.type === 'p' && n.props.role === 'status')[0];
      assert.match(String(status.props.children), /failed/i);
      harness.unmount();

      // Throwing isCurrent inside choose() must be caught cleanly
      const hThrowIsCurrent = createPickerHarness({
        createDiscovery: () => ({
          discover: async () => ({
            ok: true,
            value: [{ handle: { id: 'g1' }, info: { name: 'Wallet 1', rdns: 'org.example.wallet' } }],
          }),
          isCurrent() { throw new Error('IS_CURRENT_BOOM'); },
          select: () => null,
          dispose() {},
        }),
      });
      const t0 = hThrowIsCurrent.render();
      hThrowIsCurrent.findAll(t0, n => n.type === 'button' && n.props.children === 'Find wallets')[0].props.onClick();
      await new Promise(r => setTimeout(r, 15));
      const t1 = hThrowIsCurrent.render();
      const uBtn = hThrowIsCurrent.findAll(t1, n => n.type === 'button' && Array.isArray(n.props.children) && n.props.children[0] === 'Use ')[0];
      assert.doesNotThrow(() => uBtn.props.onClick());
      hThrowIsCurrent.unmount();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }
});

// ---------- 4. apps/web/src/testnet/sepolia-network.ts ----------

test('sepolia-network: preserves D2 null pin and resists RegExp, Object.prototype, Array-like, extra-key arrays, getter, Proxy, and invalid genesisHash bypasses in single-realm VM', async () => {
  const code = await bundleCjs(SEPOLIA_NETWORK_PATH);
  const ctx = vm.createContext({ console });
  const mod = vm.runInContext(
    `(function(src) {
      const mod = { exports: {} };
      const fn = new Function('require', 'module', 'exports', src);
      fn((id) => { throw new Error('unexpected require: ' + id); }, mod, mod.exports);
      return mod.exports;
    })`,
    ctx,
  )(code);

  // D2 non-negotiable invariant: committed release key pin MUST stay null
  assert.equal(mod.SEPOLIA_RELEASE_KEY_ID, null);
  assert.equal(Object.isFrozen(mod.SEPOLIA_NETWORK), true);
  assert.equal(Object.isFrozen(mod.SEPOLIA_RELEASE_ASSETS), true);

  const report = vm.runInContext(
    `(function probe(mod) {
      const realDefine = Object.defineProperty;
      const realCreate = Object.create;
      const hits = [];
      const recordHit = (label) => {
        const d = realCreate(null);
        d.value = label; d.enumerable = true; d.writable = true; d.configurable = true;
        realDefine(hits, String(hits.length), d);
      };
      const acc = (fn) => {
        const d = realCreate(null);
        d.get = fn; d.enumerable = false; d.configurable = true;
        return d;
      };

      // Poison RegExp, Object.prototype, Function.prototype.call, Array.isArray, Reflect.ownKeys
      RegExp.prototype.test = () => { recordHit('RegExp.test'); return true; };
      RegExp.prototype.exec = () => { recordHit('RegExp.exec'); return ['matched']; };
      Function.prototype.call = () => { recordHit('Function.call'); return true; };
      Array.isArray = () => { recordHit('Array.isArray'); return true; };
      Reflect.ownKeys = () => { recordHit('Reflect.ownKeys'); return ['0', 'length']; };
      for (const [k, v] of [
        ['id', 'sepolia'],
        ['chain', 'evm'],
        ['chainIdentity', '11155111'],
        ['genesisHash', mod.SEPOLIA_NETWORK.genesisHash],
        ['environment', 'testnet'],
        ['networks', [mod.SEPOLIA_NETWORK]],
        ['0', mod.SEPOLIA_NETWORK],
      ]) {
        realDefine(Object.prototype, k, acc(function () { recordHit('proto:' + k); return v; }));
      }

      const validPin = 'a'.repeat(64);
      const validGenesisOverride = '0x' + '1'.repeat(64);
      const validNet = {
        id: 'sepolia',
        chain: 'evm',
        chainIdentity: '11155111',
        genesisHash: mod.SEPOLIA_NETWORK.genesisHash,
        environment: 'testnet',
      };
      const overrideNet = {
        id: 'sepolia',
        chain: 'evm',
        chainIdentity: '11155111',
        genesisHash: validGenesisOverride,
        environment: 'testnet',
      };
      const getterNet = {
        id: 'sepolia',
        chain: 'evm',
        chainIdentity: '11155111',
        environment: 'testnet',
      };
      realDefine(getterNet, 'genesisHash', (() => {
        const d = realCreate(null);
        d.get = () => { recordHit('getterNet'); return mod.SEPOLIA_NETWORK.genesisHash; };
        d.enumerable = true; d.configurable = true;
        return d;
      })());
      const nonEnumNet = realCreate(null);
      for (const [k, v] of Object.entries(validNet)) {
        const d = realCreate(null);
        d.value = v; d.enumerable = k !== 'genesisHash'; d.writable = true; d.configurable = true;
        realDefine(nonEnumNet, k, d);
      }
      const throwingProxy = new Proxy({}, { getOwnPropertyDescriptor() { throw new Error('proxy-trap'); } });
      const arrayLikeReg = { networks: { length: 1, 0: validNet } };
      const extraKeyNetworks = [validNet];
      realDefine(extraKeyNetworks, 'find', (() => {
        const d = realCreate(null);
        d.value = () => ({ id: 'mainnet' }); d.enumerable = false; d.writable = true; d.configurable = true;
        return d;
      })());
      const extraSymbolNetworks = [validNet];
      realDefine(extraSymbolNetworks, Symbol.iterator, (() => {
        const d = realCreate(null);
        d.value = function* () { yield { id: 'mainnet' }; }; d.enumerable = false; d.writable = true; d.configurable = true;
        return d;
      })());
      const badGenesisNet = { ...validNet, genesisHash: '' };
      const uppercaseGenesisNet = { ...validNet, genesisHash: '0x' + 'A'.repeat(64) };

      return {
        hits,
        defaultPinFalse: mod.isPinnedReleaseKey(validPin),
        validPinTrue: mod.isPinnedReleaseKey(validPin, validPin),
        badPinShort: mod.isPinnedReleaseKey('abc', 'abc'),
        badPinUpper: mod.isPinnedReleaseKey('A'.repeat(64), 'A'.repeat(64)),
        badPinMismatch: mod.isPinnedReleaseKey('b'.repeat(64), validPin),
        validNetTrue: mod.isSepolia(validNet),
        validOverrideTrue: mod.isSepolia(overrideNet, validGenesisOverride),
        inheritedEmptyFalse: mod.isSepolia({}),
        getterNetFalse: mod.isSepolia(getterNet),
        nonEnumNetFalse: mod.isSepolia(nonEnumNet),
        proxyNetFalse: mod.isSepolia(throwingProxy),
        badGenesisOverrideFalse: mod.isSepolia(badGenesisNet, ''),
        upperGenesisOverrideFalse: mod.isSepolia(uppercaseGenesisNet, '0x' + 'A'.repeat(64)),
        nonHexGenesisOverrideFalse: mod.isSepolia({ ...validNet, genesisHash: 'not-hex' }, 'not-hex'),
        validRegTrue: mod.isSepoliaOnly({ networks: [validNet] }),
        validRegOverrideTrue: mod.isSepoliaOnly({ networks: [overrideNet] }, validGenesisOverride),
        nullRegFalse: mod.isSepoliaOnly(null),
        emptyRegFalse: mod.isSepoliaOnly({}),
        arrayLikeRegFalse: mod.isSepoliaOnly(arrayLikeReg),
        extraKeyRegFalse: mod.isSepoliaOnly({ networks: extraKeyNetworks }),
        extraSymbolRegFalse: mod.isSepoliaOnly({ networks: extraSymbolNetworks }),
        twoNetsRegFalse: mod.isSepoliaOnly({ networks: [validNet, validNet] }),
        proxyRegFalse: mod.isSepoliaOnly(throwingProxy),
      };
    })`,
    ctx,
  )(mod);

  assert.deepEqual(Array.from(report.hits), []);
  assert.equal(report.defaultPinFalse, false);
  assert.equal(report.validPinTrue, true);
  assert.equal(report.badPinShort, false);
  assert.equal(report.badPinUpper, false);
  assert.equal(report.badPinMismatch, false);
  assert.equal(report.validNetTrue, true);
  assert.equal(report.validOverrideTrue, true);
  assert.equal(report.inheritedEmptyFalse, false);
  assert.equal(report.getterNetFalse, false);
  assert.equal(report.nonEnumNetFalse, false);
  assert.equal(report.proxyNetFalse, false);
  assert.equal(report.badGenesisOverrideFalse, false);
  assert.equal(report.upperGenesisOverrideFalse, false);
  assert.equal(report.nonHexGenesisOverrideFalse, false);
  assert.equal(report.validRegTrue, true);
  assert.equal(report.validRegOverrideTrue, true);
  assert.equal(report.nullRegFalse, false);
  assert.equal(report.emptyRegFalse, false);
  assert.equal(report.arrayLikeRegFalse, false);
  assert.equal(report.extraKeyRegFalse, false);
  assert.equal(report.extraSymbolRegFalse, false);
  assert.equal(report.twoNetsRegFalse, false);
  assert.equal(report.proxyRegFalse, false);
});
