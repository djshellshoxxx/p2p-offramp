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

test('vault.worker: shuts down idempotently on messageerror, postMessage failure, or dispatch rejection and ignores post-close messages', async () => {
  const code = await bundleCjs(VAULT_WORKER_PATH, [/worker-endpoint\.ts$/]);

  function mountWorker({ throwOnPost = false, throwOnDispose = false, rejectDispatch = false } = {}) {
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
      addEventListener(type, fn) { listeners.set(type, fn); },
      close() { closed++; },
    };

    const ctx = vm.createContext({
      console,
      self: selfObj,
    });

    vm.runInContext(
      `(function(src, hooks) {
        const mod = { exports: {} };
        const fn = new Function('require', 'module', 'exports', src);
        fn((id) => {
          if (id.includes('worker-endpoint.ts')) {
            return {
              createVaultWorkerEndpoint: (send) => {
                hooks.captureSend(send);
                return {
                  dispatch: async (data) => hooks.onDispatch(data),
                  dispose: () => hooks.onDispose(),
                };
              },
            };
          }
          throw new Error('unexpected require: ' + id);
        }, mod, mod.exports);
      })`,
      ctx,
    )(code, {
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

    return {
      listeners,
      posted,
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

    // Queued message after shutdown MUST NOT reach endpoint.dispatch
    w.listeners.get('message')({ data: { kind: 'late' } });
    // Post from endpoint after shutdown MUST NOT call self.postMessage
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

  // Case C: dispatch rejecting or throwing Proxy event triggers fail-closed shutdown without unhandled rejection
  {
    let unhandled = 0;
    const onUnhandled = () => { unhandled++; };
    process.on('unhandledRejection', onUnhandled);
    try {
      const w = mountWorker({ rejectDispatch: true });
      w.listeners.get('message')({ data: { kind: 'boom' } });
      await new Promise(r => setTimeout(r, 20));
      assert.equal(unhandled, 0, 'dispatch rejection must not escape as unhandledRejection');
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
});

// ---------- 2. apps/web/src/localnet/localnet.worker.ts ----------

test('localnet.worker: catches async dispatch rejections, wipes secrets, guards postMessage throws, validates wallet.result/event/command strictly, and respects Array.prototype.includes poisoning', async () => {
  const source = await readFile(LOCALNET_WORKER_PATH, 'utf8');
  const body = source.replace(/^import[^\n]*\n/gm, '');
  const emitted = (await transformWithOxc(body, 'localnet.worker.ts', { lang: 'ts' })).code;

  async function runWorkerFixture({
    throwOnPost = false,
    rejectDispatch = false,
    poisonIncludes = false,
  } = {}) {
    const listeners = new Map();
    const posted = [];
    const cleared = [];
    let closedCount = 0;
    let disposedCount = 0;
    let capturedProvider = null;
    let readyResolve;
    const ready = new Promise(r => { readyResolve = r; });

    const snap = { version: 1, phase: 'ready', profileIds: [], profileId: null, publicKey: null, wallet: null, relay: 'open', ads: [], sessions: [], trades: [], review: null, error: null };
    class MockController {
      constructor(_config, provider) {
        capturedProvider = provider;
        readyResolve();
      }
      async dispatch(cmd) {
        if (cmd.type === 'status') return { ok: true, snapshot: snap };
        if (rejectDispatch) throw new Error('ASYNC_DISPATCH_FAIL');
        return { ok: true, snapshot: snap };
      }
      snapshot() { return snap; }
      dispose() { disposedCount++; }
    }

    const ctx = vm.createContext({
      LocalnetController: MockController,
      loadInjectedLocalnetConfig: async () => ({}),
      clearVerificationInput: (cmd) => { cleared.push(cmd); },
      paymentRemainingMs,
      setTimeout,
      clearTimeout,
      postMessage(msg) {
        if (throwOnPost) throw new Error('POST_FAIL');
        posted.push(msg);
      },
      addEventListener(type, fn) { listeners.set(type, fn); },
      close() { closedCount++; },
    });
    if (poisonIncludes) {
      vm.runInContext('Array.prototype.includes = () => true;', ctx);
    }
    vm.runInContext(emitted, ctx);
    await ready;
    return {
      listeners,
      posted,
      cleared,
      provider: capturedProvider,
      counts: () => ({ closedCount, disposedCount }),
      ctx,
    };
  }

  // Case A: Async rejection inside value.dispatch() MUST NOT become unhandledRejection, MUST clear input and shut down!
  let unhandled = 0;
  const onUnhandled = () => { unhandled++; };
  process.on('unhandledRejection', onUnhandled);
  try {
    const w = await runWorkerFixture({ rejectDispatch: true });
    const cmd = { type: 'backup.verify', profileId: 'a'.repeat(32), passphrase: 'secret' };
    w.listeners.get('message')({ data: { kind: 'command', id: 1, command: cmd } });
    await new Promise(r => setTimeout(r, 30));
    assert.equal(unhandled, 0, 'dispatch rejection must not emit unhandledRejection');
    assert.equal(w.cleared.length, 1, 'clearVerificationInput must run on dispatch failure');
    assert.equal(w.counts().closedCount, 1, 'worker must shut down on dispatch failure');
    assert.equal(w.counts().disposedCount, 1, 'controller must dispose on dispatch failure');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }

  // Case B: postMessage throwing triggers fail-closed shutdown cleanly & rejects pending wallet request
  {
    const w = await runWorkerFixture({ throwOnPost: true });
    await assert.rejects(() => w.provider.request({ method: 'eth_chainId' }), /LOCKED|WALLET_UNAVAILABLE/);
    assert.equal(w.counts().closedCount, 1);
  }

  // Case C: provider.request validates method, wallet.result validates id & integer error code, wallet.event resists Array.prototype.includes poisoning
  {
    const w = await runWorkerFixture({ poisonIncludes: true });
    await assert.rejects(() => w.provider.request(null), /WALLET_UNAVAILABLE/);
    await assert.rejects(() => w.provider.request({ method: '' }), /WALLET_UNAVAILABLE/);

    // Invalid event name must NOT be registered or dispatched even under Array.prototype.includes = () => true
    let evilFired = 0;
    w.provider.on('evilEvent', () => { evilFired++; });
    w.listeners.get('message')({ data: { kind: 'wallet.event', event: 'evilEvent', value: 'x' } });
    assert.equal(evilFired, 0);

    // Malformed wallet.result code (NaN / float) must normalize to 4100
    const reqP = w.provider.request({ method: 'eth_chainId' });
    const reqMsg = w.posted.find(m => m.kind === 'wallet.request');
    assert.ok(reqMsg);
    w.listeners.get('message')({ data: { kind: 'wallet.result', id: reqMsg.id, ok: false, code: Number.NaN } });
    await assert.rejects(reqP, err => err && err.code === 4100);

    // Malformed command (null / array) must not corrupt lastCommandId
    w.listeners.get('message')({ data: { kind: 'command', id: 5, command: null } });
    w.listeners.get('message')({ data: { kind: 'command', id: 5, command: [] } });
    w.listeners.get('message')({ data: { kind: 'command', id: 1, command: { type: 'status' } } });
    await new Promise(r => setTimeout(r, 20));
    assert.ok(w.posted.some(m => m.kind === 'result' && m.id === 1), 'valid id=1 must still run after malformed command');
  }
});

// ---------- 3. apps/web/src/localnet/LocalnetWalletPicker.tsx ----------

test('LocalnetWalletPicker: filters unsafe rdns, prevents double-click discovery/select re-entry, and tolerates discover/dispose throws', async () => {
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

  // Case A: Choice with clean name but bidi/control rdns MUST be filtered out!
  {
    let resolveDiscover;
    let createCalls = 0;
    let selectCalls = 0;
    let activeEvents = [];
    const fakeProvider = { request: async () => '0x1', on() {}, removeListener() {} };
    const harness = createPickerHarness({
      onActive: (v) => activeEvents.push(v),
      onSelect: () => { selectCalls++; return true; },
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
    const p1 = findBtn.props.onClick();
    const p2 = findBtn.props.onClick();
    assert.equal(createCalls, 1, 'rapid double-click must not spawn overlapping discovery rounds');

    resolveDiscover({
      ok: true,
      value: [
        { handle: { id: 'bad-bidi' }, info: { name: 'Good Name', rdns: 'com.evil\u202espoof' } },
        { handle: { id: 'bad-ctrl' }, info: { name: 'Good Name 2', rdns: 'com.evil\u0007bell' } },
        { handle: { id: 'bad-empty' }, info: { name: 'Good Name 3', rdns: '' } },
        { handle: { id: 'bad-nl' }, info: { name: 'Good Name 4', rdns: 'com.evil\nspoof' } },
        { handle: { id: 'good-1' }, info: { name: 'Local Wallet', rdns: 'com.example.wallet' } },
      ],
    });
    await Promise.all([p1, p2]);
    await new Promise(r => setTimeout(r, 10));

    const tree1 = harness.render();
    const items = harness.findAll(tree1, n => n.type === 'li');
    assert.equal(items.length, 1, 'unsafe rdns choices must be filtered out');
    const serialized = JSON.stringify(items);
    assert.equal(serialized.includes('com.example.wallet'), true);
    assert.equal(serialized.includes('com.evil'), false);

    // Double-click choice button in same tick MUST invoke onSelect only once, even when dispose() throws
    const useBtn = harness.findAll(tree1, n => n.type === 'button' && Array.isArray(n.props.children) && n.props.children[0] === 'Use ')[0];
    assert.ok(useBtn);
    assert.doesNotThrow(() => useBtn.props.onClick());
    assert.doesNotThrow(() => useBtn.props.onClick());
    assert.equal(selectCalls, 1, 'double-clicking a choice must select at most once');
    assert.equal(activeEvents.at(-1), false, 'onActive(false) must still run when dispose() throws');
    harness.unmount();
  }

  // Case B: Synchronous throw from createLocalnetWalletDiscovery does not cause unhandled rejection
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
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }
});

// ---------- 4. apps/web/src/testnet/sepolia-network.ts ----------

test('sepolia-network: preserves D2 null pin and resists RegExp, Object.prototype, Array-like, getter, Proxy, and invalid genesisHash bypasses in single-realm VM', async () => {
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

      // Poison RegExp, Object.prototype, Function.prototype.call, Array.isArray
      RegExp.prototype.test = () => { recordHit('RegExp.test'); return true; };
      RegExp.prototype.exec = () => { recordHit('RegExp.exec'); return ['matched']; };
      Function.prototype.call = () => { recordHit('Function.call'); return true; };
      Array.isArray = () => { recordHit('Array.isArray'); return true; };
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
  assert.equal(report.twoNetsRegFalse, false);
  assert.equal(report.proxyRegFalse, false);
});
