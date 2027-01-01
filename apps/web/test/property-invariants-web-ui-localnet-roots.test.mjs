/**
 * Deterministic property-based invariant suite for the remaining 6 Web UI TSX root & localnet modules
 * (completing 33/33 = 100% apps/web/src TSX coverage):
 *   - apps/web/src/main.tsx (entry bootstrap, missing #root fail-closed, 3 compile-time root selections)
 *   - apps/web/src/OfflineRoot.tsx (startup capabilities, trade persistence, bfcache vs non-persisted pagehide,
 *       double-dispose prevention, late-unmount disposal, error/throw mapping, demo registrySource branch)
 *   - apps/web/src/localnet/SettlementReceipt.tsx (SSR + mounted terminal state gate, finalized intent matching,
 *       trim/lowercase normalization, 66-char hash guard, stale settlement hiding, direct vs deferred payout)
 *   - apps/web/src/localnet/LocalnetWalletPicker.tsx (EIP-6963 discovery round lifecycle, checkDisplayText filter,
 *       isCurrent/visibility/disabled guards, cancel/returnFocus, error/throw/visibility/unmount cleanup)
 *   - apps/web/src/localnet/LocalnetRoot.tsx (data-release-enabled="0", walletAvailable/picker/selectLockedWallet,
 *       ProfileForms + InterruptedRestore, BackupPanel size/export/restore/uncertain, send interrupts/safeCode/9 error maps,
 *       visibilitychange lock, Market expiry timer & withdraw, Sessions + OfferForm remount isolation,
 *       ReviewActions manual-v1 & 500ms expiry & checkDisplayText, Trade resumption/fiatReceived/approval/ApprovalRecovery/chat)
 *   - apps/web/src/solana-localnet/SolanaLocalnetRoot.tsx (data-release-enabled="0", discovery/visibilitychange/dispose,
 *       exportOnly mode, readBackup & backup.restore/verify byte zeroization, request interrupts & recovery.export ownership,
 *       manualRisk 3-checkbox gate & error maps, proposals/bindingStatus/rebuildOf, journal v1->v2 migration, settlement & review)
 *
 * Pure D8 Tier A test module: zero production edits, zero package.json edits, seeded deterministic PRNG only,
 * real Vite module bundling (no source string-rewriting hacks), deterministic MessageChannel continuation barriers,
 * and exact URL equality checks.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MAX_BACKUP_BYTES } from '../../../packages/schemas/index.ts';
import { SettlementReceipt } from '../src/localnet/SettlementReceipt.tsx';
import { LOCALNET_BANNER } from '../src/localnet/config.ts';
import { SOLANA_LOCALNET_BANNER } from '../src/solana-localnet/config.ts';
import { deriveGenericAppLink } from '../src/sharing/generic-app-link.ts';
import { tradeMessages as t } from '../src/ui/trade/trade-messages.ts';
import { messages as m } from '../src/ui/messages.ts';

// --- Deterministic PRNG & helpers ---
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}
const HEX = '0123456789abcdef';
function randHex(rng, n) {
  let out = '';
  for (let i = 0; i < n; i++) out += HEX[Math.floor(rng() * 16)];
  return out;
}
function render(Component, props) {
  return renderToStaticMarkup(React.createElement(Component, props));
}
function htmlText(value) {
  return renderToStaticMarkup(React.createElement(React.Fragment, null, value));
}
function withTimeout(promise, label, ms = 5000) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
/** Deterministic macrotask turn via MessageChannel: drains cross-realm VM promise continuations at arbitrary await depth without timer sleeps. */
function flushMacrotask() {
  const channel = new MessageChannel();
  return new Promise(resolve => {
    channel.port1.onmessage = () => {
      channel.port1.close();
      channel.port2.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

// --- Reusable Vite + VM path-keyed child-reconciling hook harness ---
const localPath = rel => fileURLToPath(new URL(rel, import.meta.url));
const FRAGMENT = Symbol.for('pbt.roots.fragment');

async function compileUiModule(relPath, bundleName, { define = {}, virtuals = {} } = {}) {
  const entry = localPath(relPath);
  const resolvedVirtuals = new Map();
  for (const [relTarget, source] of Object.entries(virtuals)) {
    resolvedVirtuals.set(localPath(relTarget), source);
  }
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    define,
    plugins: [{
      name: `pbt-roots-${bundleName}`,
      enforce: 'pre',
      resolveId(id, importer) {
        if (id === 'react' || id === 'react/jsx-runtime' || id === 'react-dom/client') return `\0pbt-rt-${id}`;
        if (id.endsWith('.css')) return `\0pbt-css:${id}`;
        if (importer && id.startsWith('.')) {
          const candidate = fileURLToPath(new URL(id, `file://${importer}`));
          if (resolvedVirtuals.has(candidate)) return `\0pbt-virt:${candidate}`;
        }
        if (resolvedVirtuals.has(id)) return `\0pbt-virt:${id}`;
      },
      load(id) {
        if (id.startsWith('\0pbt-css:')) return 'export default "";';
        if (id.startsWith('\0pbt-virt:')) return resolvedVirtuals.get(id.slice('\0pbt-virt:'.length));
        if (id === '\0pbt-rt-react') {
          return `export const Fragment = Symbol.for('pbt.roots.fragment');
export const Suspense = ({ fallback, children }) => ({ $$el: true, type: 'Suspense', props: { fallback, children }, key: null });
export const lazy = loader => ({ $$lazy: true, loader });
` + ['useCallback', 'useEffect', 'useLayoutEffect', 'useMemo', 'useRef', 'useState', 'useSyncExternalStore', 'useId']
            .map(n => `export const ${n} = (...args) => globalThis.__hooks.${n}(...args);`).join('\n');
        }
        if (id === '\0pbt-rt-react/jsx-runtime') {
          return `export const Fragment = Symbol.for('pbt.roots.fragment');
export const jsx = (type, props, key) => ({ $$el: true, type, props: props ?? {}, key: key ?? null });
export const jsxs = jsx;`;
        }
        if (id === '\0pbt-rt-react-dom/client') {
          return `export const createRoot = host => globalThis.__createRoot(host);`;
        }
      },
    }],
    build: { write: false, minify: false, lib: { entry, formats: ['iife'], name: bundleName } },
  });
  const output = Array.isArray(result) ? result[0].output : result.output;
  const entryChunk = output.find(item => item.type === 'chunk' && item.isEntry);
  assert.ok(entryChunk, `seed=0x0 tag=ui-harness ${bundleName}: entry bundle chunk present`);
  return entryChunk.code;
}

const MAIN_VIRTUALS = {
  '../src/OfflineRoot.tsx': 'export function OfflineRoot(props) { return { $$root: "OfflineRoot", props }; }',
  '../src/localnet/LocalnetRoot.tsx': 'export function LocalnetRoot(props) { return { $$root: "LocalnetRoot", props }; }',
  '../src/solana-localnet/SolanaLocalnetRoot.tsx': 'export function SolanaLocalnetRoot(props) { return { $$root: "SolanaLocalnetRoot", props }; }',
};

const OFFLINE_ROOT_VIRTUALS = {
  '../src/app-services.ts': 'export const startAppServices = () => globalThis.__offlineDeps.startAppServices();',
  '../src/ui/App.tsx': 'export function App(props) { globalThis.__offlineDeps.appRenders.push(props); return { $$el: true, type: "mock-app", props, key: null }; }',
  '../src/trade/review-controller.ts': `export const noApprovedRegistry = () => Promise.resolve(null);
export const createTradeReviewController = opts => globalThis.__offlineDeps.createTradeReviewController(opts);`,
  '../src/diagnostics.ts': 'export const createLocalDiagnostics = () => globalThis.__offlineDeps.createLocalDiagnostics();',
  '../src/compatibility/probe.ts': 'export const probeStartupCapabilities = () => globalThis.__offlineDeps.probeStartupCapabilities();',
  '../src/compatibility/startup.ts': 'export const startWithRequiredApis = (caps, start) => globalThis.__offlineDeps.startWithRequiredApis(caps, start);',
  '../src/demo/synthetic-local.ts': 'export const syntheticDemoSource = () => globalThis.__offlineDeps.syntheticDemoSource();',
};

const WALLET_PICKER_VIRTUALS = {
  '../../../packages/wallet/src/discovery.ts': 'export const createLocalnetWalletDiscovery = () => globalThis.__pickerDeps.createDiscovery();',
};

const LOCALNET_ROOT_VIRTUALS = {
  '../src/localnet/client.ts': 'export const createLocalnetClient = (config, provider) => globalThis.__localnetDeps.createLocalnetClient(config, provider);',
  '../src/localnet/config.ts': `export const LOCALNET_BANNER = ${JSON.stringify(LOCALNET_BANNER)};
export const loadInjectedLocalnetConfig = () => globalThis.__localnetDeps.loadInjectedLocalnetConfig();`,
  '../../../packages/wallet/src/discovery.ts': 'export const createLocalnetWalletDiscovery = () => globalThis.__localnetDeps.createDiscovery();',
};

const SOLANA_ROOT_VIRTUALS = {
  '../src/solana-localnet/client.ts': 'export const createSolanaRecoveryClient = (config, wallet) => globalThis.__solanaDeps.createSolanaRecoveryClient(config, wallet);',
  '../src/solana-localnet/discovery.ts': 'export const discoverSolanaWallets = cb => globalThis.__solanaDeps.discoverSolanaWallets(cb);',
  '../src/solana-localnet/config.ts': `export const SOLANA_LOCALNET_BANNER = ${JSON.stringify(SOLANA_LOCALNET_BANNER)};
export const parseSolanaLocalnetConfig = raw => globalThis.__solanaDeps.parseSolanaLocalnetConfig(raw);`,
};

const ENTRY_URL = 'https://app.example.invalid/offramp/assets/main.js';

const [
  mainDefaultCode,
  mainLocalnetCode,
  mainSolanaCode,
  mainBothTrueCode,
  offlineRootDefaultCode,
  offlineRootDemoCode,
  settlementReceiptCode,
  walletPickerCode,
  localnetRootCode,
  solanaRootCode,
] = await Promise.all([
  compileUiModule('../src/main.tsx', 'MainDefault', {
    define: { 'import.meta.url': JSON.stringify(ENTRY_URL), __P2P_SOLANA_LOCALNET__: 'false', __P2P_LOCALNET__: 'false' },
    virtuals: MAIN_VIRTUALS,
  }),
  compileUiModule('../src/main.tsx', 'MainLocalnet', {
    define: { 'import.meta.url': JSON.stringify(ENTRY_URL), __P2P_SOLANA_LOCALNET__: 'false', __P2P_LOCALNET__: 'true' },
    virtuals: MAIN_VIRTUALS,
  }),
  compileUiModule('../src/main.tsx', 'MainSolana', {
    define: { 'import.meta.url': JSON.stringify(ENTRY_URL), __P2P_SOLANA_LOCALNET__: 'true', __P2P_LOCALNET__: 'false' },
    virtuals: MAIN_VIRTUALS,
  }),
  compileUiModule('../src/main.tsx', 'MainBothTrue', {
    define: { 'import.meta.url': JSON.stringify(ENTRY_URL), __P2P_SOLANA_LOCALNET__: 'true', __P2P_LOCALNET__: 'true' },
    virtuals: MAIN_VIRTUALS,
  }),
  compileUiModule('../src/OfflineRoot.tsx', 'OfflineRootDefault', {
    define: {
      __P2P_SYNTHETIC_DEMO__: 'false',
      __P2P_TESTNET__: 'false',
      __P2P_TESTNET_TRUST__: 'null',
      __P2P_TESTNET_LOCAL_PROOF_KEY_ID__: 'null',
    },
    virtuals: OFFLINE_ROOT_VIRTUALS,
  }),
  compileUiModule('../src/OfflineRoot.tsx', 'OfflineRootDemo', {
    define: {
      __P2P_SYNTHETIC_DEMO__: 'true',
      __P2P_TESTNET__: 'false',
      __P2P_TESTNET_TRUST__: 'null',
      __P2P_TESTNET_LOCAL_PROOF_KEY_ID__: 'null',
    },
    virtuals: OFFLINE_ROOT_VIRTUALS,
  }),
  compileUiModule('../src/localnet/SettlementReceipt.tsx', 'SettlementReceiptBundle'),
  compileUiModule('../src/localnet/LocalnetWalletPicker.tsx', 'LocalnetWalletPickerBundle', {
    virtuals: WALLET_PICKER_VIRTUALS,
  }),
  compileUiModule('../src/localnet/LocalnetRoot.tsx', 'LocalnetRootBundle', {
    virtuals: LOCALNET_ROOT_VIRTUALS,
  }),
  compileUiModule('../src/solana-localnet/SolanaLocalnetRoot.tsx', 'SolanaLocalnetRootBundle', {
    define: { __P2P_SOLANA_LOCALNET_CONFIG__: JSON.stringify('{"format":"p2p-offramp/solana-localnet-config/v1"}') },
    virtuals: SOLANA_ROOT_VIRTUALS,
  }),
]);

const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

function findNodes(node, pred) {
  if (!node) return [];
  if (Array.isArray(node)) return Array.from(node).flatMap(child => findNodes(child, pred));
  if (typeof node !== 'object') return [];
  return [...(pred(node) ? [node] : []), ...findNodes(node.props?.children, pred)];
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (Array.isArray(node)) return Array.from(node).map(textOf).join('');
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  return node.props ? textOf(node.props.children) : '';
}
const plain = value => JSON.parse(JSON.stringify(value));

function createHookHost(code, bundleName, extraEnv = {}) {
  const handles = [];
  const env = {
    AbortController, AbortSignal, EventTarget, Blob, URL, TextEncoder, TextDecoder, atob, btoa, performance,
    crypto: {
      getRandomValues: arr => webcrypto.getRandomValues(arr),
      subtle: {
        async digest(alg, data) {
          const buf = await webcrypto.subtle.digest(alg, data);
          return env.__vmArrayBuffer(new Uint8Array(buf));
        },
      },
    },
    setTimeout, clearTimeout, setInterval, clearInterval,
    document: {
      title: '',
      hidden: false,
      visibilityState: 'visible',
      documentElement: { lang: '', dir: '' },
      addEventListener() {},
      removeEventListener() {},
      getElementById: () => null,
      body: { append() {} },
      createElement: () => ({ href: '', download: '', rel: '', click() {}, remove() {} }),
    },
    window: {
      location: { hash: '#/home' },
      addEventListener() {},
      removeEventListener() {},
      setTimeout, clearTimeout, setInterval, clearInterval,
    },
    navigator: { onLine: true },
    FormData: class MockFormData {
      constructor(form) {
        this._entries = new Map(Object.entries(form?._fields ?? {}));
      }
      get(key) {
        return this._entries.has(key) ? this._entries.get(key) : null;
      }
    },
    ...extraEnv,
    __hooks: null,
  };
  runInNewContext(
    `globalThis.HTMLInputElement = class HTMLInputElement { constructor(v = '') { this.value = v; this.focused = 0; } focus() { this.focused++; } };\n` +
    `if (typeof globalThis.__nowFn === 'function') { Date.now = () => globalThis.__nowFn(); }\n` +
    `${code}\n;globalThis.__vmJsonParse = JSON.parse;\nglobalThis.__vmArrayBuffer = arr => new Uint8Array(arr).buffer;\n` +
    `globalThis.__vmUint8Array = arr => new Uint8Array(arr);\n` +
    `globalThis.__vmDeferred = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); promise.catch(() => {}); return { promise, resolve, reject }; };`,
    env,
  );
  const exportsObj = env[bundleName];
  const vmValue = value => env.__vmJsonParse(JSON.stringify(value));
  const vmArrayBuffer = arr => env.__vmArrayBuffer(arr);
  const vmUint8Array = arr => env.__vmUint8Array(arr);
  const vmDeferred = () => env.__vmDeferred();

  function mount(exportName, initialProps, options = {}) {
    const rootComp = exportsObj[exportName];
    const compInstances = new Map();
    const mountedRefs = new Map();
    const waiters = new Set();
    let currentInst = null;
    let dirty = true;
    let mounted = true;
    let rendering = false;
    let notifying = false;
    let unmountedSetStates = 0;
    let props = initialProps;
    let tree = null;
    const mountId = handles.length + 1;
    const attachRef = options.attachRef ?? null;

    const notifyWaiters = () => {
      if (rendering || notifying) return;
      notifying = true;
      try {
        for (const w of [...waiters]) w();
      } finally {
        notifying = false;
      }
    };

    const runCleanupOnce = eff => {
      if (eff?.stop) {
        const stop = eff.stop;
        eff.stop = undefined;
        stop();
      }
    };

    const unmountComp = inst => {
      compInstances.delete(inst.path);
      inst.active = false;
      for (const eff of inst.layoutEffects) runCleanupOnce(eff);
      for (const eff of inst.passiveEffects) runCleanupOnce(eff);
    };

    const detachAllRefs = () => {
      for (const refObj of mountedRefs.values()) refObj.current = null;
      mountedRefs.clear();
    };

    const hooks = {
      useState(init) {
        const inst = currentInst;
        const at = inst.stateAt++;
        if (!(at in inst.states)) {
          inst.states[at] = typeof init === 'function' ? init() : init;
          inst.setters[at] = val => {
            if (!mounted || !inst.active) {
              unmountedSetStates++;
              return;
            }
            const next = typeof val === 'function' ? val(inst.states[at]) : val;
            if (!Object.is(next, inst.states[at])) {
              inst.states[at] = next;
              dirty = true;
              notifyWaiters();
            }
          };
        }
        return [inst.states[at], inst.setters[at]];
      },
      useRef(init) {
        const inst = currentInst;
        const at = inst.refAt++;
        if (!(at in inst.refs)) inst.refs[at] = { current: init };
        return inst.refs[at];
      },
      useMemo(factory, deps) {
        const inst = currentInst;
        const at = inst.memoAt++;
        const prev = inst.memos[at];
        if (!prev || !sameDeps(prev.deps, deps)) {
          inst.memos[at] = { value: factory(), deps };
        }
        return inst.memos[at].value;
      },
      useCallback(fn, deps) {
        const inst = currentInst;
        const at = inst.memoAt++;
        const prev = inst.memos[at];
        if (!prev || !sameDeps(prev.deps, deps)) {
          inst.memos[at] = { value: fn, deps };
        }
        return inst.memos[at].value;
      },
      useId() {
        const inst = currentInst;
        const at = inst.idAt++;
        if (!(at in inst.ids)) inst.ids[at] = `pbt-rt-id-${mountId}-${inst.path}-${at}`;
        return inst.ids[at];
      },
      useLayoutEffect(cb, deps) {
        const inst = currentInst;
        const at = inst.layoutAt++;
        const prev = inst.layoutEffects[at];
        if (!prev || deps === undefined || !sameDeps(prev.deps, deps)) {
          inst.layoutEffects[at] = { cb, deps, stop: prev?.stop, pending: true };
        }
      },
      useEffect(cb, deps) {
        const inst = currentInst;
        const at = inst.passiveAt++;
        const prev = inst.passiveEffects[at];
        if (!prev || deps === undefined || !sameDeps(prev.deps, deps)) {
          inst.passiveEffects[at] = { cb, deps, stop: prev?.stop, pending: true };
        }
      },
      useSyncExternalStore(subscribe, getSnapshot) {
        const inst = currentInst;
        const at = inst.storeAt++;
        const val = getSnapshot();
        const prev = inst.stores[at];
        if (!prev || prev.subscribe !== subscribe) {
          inst.stores[at] = { subscribe, getSnapshot, value: val, stop: prev?.stop };
          if (prev?.stop) prev.stop();
          const entry = inst.stores[at];
          const stop = subscribe(() => {
            if (!mounted || !inst.active) return;
            const next = entry.getSnapshot();
            if (!Object.is(next, entry.value)) {
              entry.value = next;
              dirty = true;
              notifyWaiters();
            }
          });
          entry.stop = stop;
          inst.layoutEffects[inst.layoutAt++] = { cb: () => () => stop(), deps: [subscribe], stop: undefined, pending: false };
        } else {
          prev.getSnapshot = getSnapshot;
          prev.value = val;
        }
        return val;
      },
    };

    const renderNode = (node, path, visited, visitedRefs) => {
      if (node === null || node === undefined || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') {
        return node;
      }
      if (Array.isArray(node)) {
        return Array.from(node).map((child, idx) => {
          const seg = child && typeof child === 'object' && child.key != null ? `k:${child.key}` : `i:${idx}`;
          return renderNode(child, `${path}/${seg}`, visited, visitedRefs);
        });
      }
      if (!node.$$el) return node;
      if (node.type === FRAGMENT) {
        return renderNode(node.props?.children, `${path}/frag`, visited, visitedRefs);
      }
      if (typeof node.type === 'function') {
        const compKey = `${path}:${node.type.name || 'anon'}:${node.key ?? ''}`;
        visited.add(compKey);
        let inst = compInstances.get(compKey);
        if (!inst || inst.fn !== node.type) {
          if (inst) unmountComp(inst);
          inst = {
            path: compKey, fn: node.type, active: true,
            states: [], setters: [], refs: [], memos: [], ids: [], layoutEffects: [], passiveEffects: [], stores: [],
            stateAt: 0, refAt: 0, memoAt: 0, idAt: 0, layoutAt: 0, passiveAt: 0, storeAt: 0,
          };
          compInstances.set(compKey, inst);
        }
        inst.stateAt = 0; inst.refAt = 0; inst.memoAt = 0; inst.idAt = 0; inst.layoutAt = 0; inst.passiveAt = 0; inst.storeAt = 0;
        const prevInst = currentInst;
        currentInst = inst;
        let out;
        try {
          out = node.type(node.props);
        } finally {
          currentInst = prevInst;
        }
        return renderNode(out, compKey, visited, visitedRefs);
      }
      if (node.props?.ref && typeof node.props.ref === 'object') {
        const refPath = `${path}:${node.type}:${node.props.id ?? node.key ?? ''}`;
        visitedRefs.add(refPath);
        const attached = attachRef ? attachRef(node, refPath) : undefined;
        if (attached !== undefined) {
          node.props.ref.current = attached;
          mountedRefs.set(refPath, node.props.ref);
        }
      }
      if (node.props && 'children' in node.props) {
        return { ...node, props: { ...node.props, children: renderNode(node.props.children, `${path}/${node.type}`, visited, visitedRefs) } };
      }
      return node;
    };

    const renderNow = () => {
      if (!mounted || rendering) return tree;
      rendering = true;
      const prevHooks = env.__hooks;
      try {
        for (let pass = 0; pass < 16 && dirty && mounted; pass++) {
          dirty = false;
          const visited = new Set();
          const visitedRefs = new Set();
          env.__hooks = hooks;
          tree = renderNode({ $$el: true, type: rootComp, props, key: null }, 'root', visited, visitedRefs);
          for (const [key, inst] of [...compInstances.entries()]) {
            if (!visited.has(key)) unmountComp(inst);
          }
          for (const [refPath, refObj] of [...mountedRefs.entries()]) {
            if (!visitedRefs.has(refPath)) {
              refObj.current = null;
              mountedRefs.delete(refPath);
            }
          }
          // Phase 1: synchronous useLayoutEffect (flush synchronous setState re-renders before passive useEffect)
          for (const inst of [...compInstances.values()]) {
            for (const eff of inst.layoutEffects) {
              if (eff && eff.pending && inst.active) {
                eff.pending = false;
                runCleanupOnce(eff);
                eff.stop = eff.cb();
              }
            }
          }
          if (dirty && mounted) continue;
          // Phase 2: passive useEffect
          for (const inst of [...compInstances.values()]) {
            for (const eff of inst.passiveEffects) {
              if (eff && eff.pending && inst.active) {
                eff.pending = false;
                runCleanupOnce(eff);
                eff.stop = eff.cb();
              }
            }
          }
        }
      } finally {
        env.__hooks = prevHooks;
        rendering = false;
      }
      notifyWaiters();
      return tree;
    };

    const handle = {
      get tree() { return tree; },
      get unmountedSetStates() { return unmountedSetStates; },
      flush() { return renderNow(); },
      rerender(nextProps) {
        props = nextProps;
        dirty = true;
        return renderNow();
      },
      async waitFor(predicate, label = 'hook state') {
        if (dirty) renderNow();
        if (predicate(tree)) return tree;
        const gate = Promise.withResolvers();
        const check = () => {
          if (dirty) renderNow();
          if (predicate(tree)) gate.resolve(tree);
        };
        waiters.add(check);
        const timer = setTimeout(() => gate.reject(new Error(`Timed out waiting for ${label}`)), 5000);
        try {
          return await gate.promise;
        } finally {
          clearTimeout(timer);
          waiters.delete(check);
        }
      },
      unmount() {
        if (!mounted) return;
        mounted = false;
        for (const inst of [...compInstances.values()]) unmountComp(inst);
        detachAllRefs();
        notifyWaiters();
      },
    };
    handles.push(handle);
    renderNow();
    return handle;
  }

  return {
    env,
    exportsObj,
    vmValue,
    vmArrayBuffer,
    vmUint8Array,
    vmDeferred,
    mount,
    disposeAll() { for (const h of handles) h.unmount(); },
  };
}

// ============================================================================
// TEST 1: main.tsx — missing #root fail-closed & 3 compile-time root selections
// ============================================================================
test('PBT: main.tsx fails closed on missing #root and isolates lazy root selection across default, localnet, and solana-localnet profiles', async () => {
  const SEED = 0x10210001;
  const tag = `seed=0x${SEED.toString(16)} tag=ui-main`;

  // 1. Missing #root throws exact bootstrap error and never invokes createRoot!
  let createRootCalls = 0;
  assert.throws(
    () => runInNewContext(mainDefaultCode, {
      document: { getElementById: () => null },
      __createRoot: () => { createRootCalls++; return { render() {} }; },
    }),
    err => err?.name === 'Error' && err?.message === 'The local application shell could not start.',
    `${tag}: missing #root throws exact shell startup error`,
  );
  assert.equal(createRootCalls, 0, `${tag}: missing #root never calls createRoot`);

  // 2. Each compile-time profile mounts <Suspense fallback={null}><Root /></Suspense> and resolves ONLY its exact root!
  for (const [label, code, expectedRoot, expectEntryUrl] of [
    ['default', mainDefaultCode, 'OfflineRoot', true],
    ['localnet', mainLocalnetCode, 'LocalnetRoot', false],
    ['solana-localnet', mainSolanaCode, 'SolanaLocalnetRoot', false],
    ['solana-precedence', mainBothTrueCode, 'SolanaLocalnetRoot', false],
  ]) {
    const fakeHost = { id: 'root' };
    const createdWith = [];
    const rendered = [];
    const queriedIds = [];
    runInNewContext(code, {
      document: {
        getElementById(id) { queriedIds.push(id); return id === 'root' ? fakeHost : null; },
      },
      __createRoot(hostEl) {
        createdWith.push(hostEl);
        return { render(node) { rendered.push(node); } };
      },
    });
    assert.deepEqual(queriedIds, ['root'], `${tag} profile=${label}: queries exact #root element`);
    assert.deepEqual(createdWith, [fakeHost], `${tag} profile=${label}: passes #root to createRoot`);
    assert.equal(rendered.length, 1, `${tag} profile=${label}: renders once`);
    const suspenseEl = rendered[0];
    assert.equal(suspenseEl.type?.name, 'Suspense', `${tag} profile=${label}: wraps root in Suspense`);
    assert.equal(suspenseEl.props.fallback, null, `${tag} profile=${label}: Suspense fallback is null`);
    const lazyRoot = suspenseEl.props.children.type;
    assert.equal(lazyRoot.$$lazy, true, `${tag} profile=${label}: child uses React.lazy`);
    const loaded = await lazyRoot.loader();
    const raw = loaded.default({});
    const out = raw?.$$el ? raw.type(raw.props) : raw;
    assert.equal(out.$$root, expectedRoot, `${tag} profile=${label}: lazy loader resolves exact ${expectedRoot}`);
    if (expectEntryUrl) {
      assert.equal(out.props.entryModuleUrl, ENTRY_URL, `${tag} profile=${label}: OfflineApp forwards import.meta.url as entryModuleUrl`);
    }
  }
});

// ============================================================================
// TEST 2: OfflineRoot.tsx — startup lifecycle, pagehide bfcache/non-persisted,
// double-dispose prevention, late-unmount disposal, error/throw, demo source
// ============================================================================
test('PBT: OfflineRoot startup lifecycle, trade persistence, bfcache vs non-persisted pagehide, single disposal, late-unmount cleanup, and demo registrySource', async () => {
  const SEED = 0x10220001;
  const tag = `seed=0x${SEED.toString(16)} tag=ui-offline-root`;

  const makeOfflineEnv = () => {
    const winListeners = new Map();
    const appRenders = [];
    const persistenceHistory = [];
    let loadRegistryCalls = 0;
    let tradeDisposeCalls = 0;
    let capturedRegistrySource = null;
    let demoSourceCalls = 0;
    let probeCalls = 0;
    let diagCalls = 0;
    let startServicesCalls = 0;
    let startWithRequiredImpl = (_caps, start) => start();
    const capsObj = { ok: true, missing: [], features: {} };
    const diagObj = { kind: 'local-diag' };
    const tradeObj = {
      loadRegistry() { loadRegistryCalls++; return Promise.resolve(); },
      setPersistence(svc) { persistenceHistory.push(svc); },
      dispose() { tradeDisposeCalls++; },
    };
    const deps = {
      appRenders,
      probeStartupCapabilities() { probeCalls++; return capsObj; },
      createLocalDiagnostics() { diagCalls++; return diagObj; },
      createTradeReviewController(opts) { capturedRegistrySource = opts.source; return tradeObj; },
      startAppServices() { startServicesCalls++; return deps.startServicesImpl(); },
      startServicesImpl: () => Promise.resolve({ ok: true, value: { dispose: () => Promise.resolve() } }),
      startWithRequiredApis(caps, start) { return startWithRequiredImpl(caps, start); },
      syntheticDemoSource() { demoSourceCalls++; return { label: 'synthetic-demo' }; },
    };
    const windowObj = {
      addEventListener(name, fn) { if (!winListeners.has(name)) winListeners.set(name, new Set()); winListeners.get(name).add(fn); },
      removeEventListener(name, fn) { winListeners.get(name)?.delete(fn); },
    };
    return {
      winListeners, appRenders, persistenceHistory, capsObj, diagObj, tradeObj, deps, windowObj,
      get loadRegistryCalls() { return loadRegistryCalls; },
      get tradeDisposeCalls() { return tradeDisposeCalls; },
      get capturedRegistrySource() { return capturedRegistrySource; },
      get demoSourceCalls() { return demoSourceCalls; },
      get probeCalls() { return probeCalls; },
      get diagCalls() { return diagCalls; },
      get startServicesCalls() { return startServicesCalls; },
      setStartWithRequired(fn) { startWithRequiredImpl = fn; },
    };
  };

  // 1. Happy path + bfcache pagehide (persisted:true) + non-persisted pagehide (persisted:false) + single dispose + listener cleanup!
  const env1 = makeOfflineEnv();
  const host1 = createHookHost(offlineRootDefaultCode, 'OfflineRootDefault', {
    window: env1.windowObj,
    __offlineDeps: env1.deps,
  });
  try {
    let svcDisposeCalls = 0;
    const svcPending = host1.vmDeferred();
    env1.deps.startServicesImpl = () => svcPending.promise;
    const svcObj = {
      id: 'svc-1',
      dispose() {
        svcDisposeCalls++;
        return Promise.reject(new Error('DISPOSE_ASYNC_ERR')); // swallowed by OfflineRoot.tsx:56 .catch(() => {})
      },
    };
    const inst = host1.mount('OfflineRoot', { entryModuleUrl: ENTRY_URL });
    try {
      assert.equal(env1.probeCalls, 1, `${tag}: probes startup capabilities once`);
      assert.equal(env1.diagCalls, 1, `${tag}: creates local diagnostics once`);
      assert.equal(env1.loadRegistryCalls, 1, `${tag}: triggers trade.loadRegistry on mount`);
      assert.equal(env1.startServicesCalls, 1, `${tag}: calls startAppServices via startWithRequiredApis`);
      assert.equal(env1.winListeners.get('pagehide')?.size, 2, `${tag}: registers 2 pagehide listeners (trade + services)`);
      const firstRender = env1.appRenders.at(-1);
      assert.equal(firstRender.starting, true, `${tag}: initial render has starting=true`);
      assert.equal(firstRender.services, null, `${tag}: initial render has services=null`);
      assert.equal(firstRender.startupError, undefined, `${tag}: initial render has undefined startupError`);
      assert.equal(firstRender.appLink, deriveGenericAppLink(ENTRY_URL), `${tag}: derives exact appLink from entryModuleUrl`);
      assert.equal(firstRender.diagnostics, env1.diagObj, `${tag}: forwards diagnostics to App`);
      assert.equal(firstRender.trade, env1.tradeObj, `${tag}: forwards trade controller to App`);
      assert.equal(firstRender.startupCapabilities, env1.capsObj, `${tag}: forwards startupCapabilities to App`);
      // Default build uses noApprovedRegistry -> returns null!
      assert.equal(await env1.capturedRegistrySource(), null, `${tag}: default OfflineRoot registrySource returns null (noApprovedRegistry)`);

      svcPending.resolve({ ok: true, value: svcObj });
      await inst.waitFor(() => env1.appRenders.at(-1)?.starting === false, 'OfflineRoot started');
      const readyRender = env1.appRenders.at(-1);
      assert.equal(readyRender.services, svcObj, `${tag}: successful start publishes services to App`);
      assert.equal(readyRender.startupError, undefined, `${tag}: successful start keeps startupError undefined`);
      assert.equal(env1.persistenceHistory.at(-1), svcObj, `${tag}: binds started services via trade.setPersistence(svc)`);

      // bfcache pagehide (persisted: true) MUST NOT dispose trade or services!
      for (const fn of [...env1.winListeners.get('pagehide')]) fn({ persisted: true });
      assert.equal(env1.tradeDisposeCalls, 0, `${tag}: persisted pagehide does not dispose trade`);
      assert.equal(svcDisposeCalls, 0, `${tag}: persisted pagehide does not dispose services`);

      // Real pagehide (persisted: false) disposes BOTH trade and services synchronously!
      for (const fn of [...env1.winListeners.get('pagehide')]) fn({ persisted: false });
      assert.equal(env1.tradeDisposeCalls, 1, `${tag}: non-persisted pagehide disposes trade`);
      assert.equal(svcDisposeCalls, 1, `${tag}: non-persisted pagehide disposes services synchronously`);

      // Unmount afterwards MUST NOT double-dispose owned services, MUST remove both listeners & reset persistence to null!
      inst.unmount();
      assert.equal(svcDisposeCalls, 1, `${tag}: unmount after pagehide never double-disposes services (owned retired to null)`);
      assert.equal(env1.winListeners.get('pagehide')?.size, 0, `${tag}: unmount removes both pagehide listeners`);
      assert.equal(env1.persistenceHistory.at(-1), null, `${tag}: unmount clears trade.setPersistence(null)`);
    } finally {
      svcPending.resolve({ ok: false, error: { code: 'CANCELLED' } });
    }
  } finally {
    host1.disposeAll();
  }

  // 2. Startup error ({ ok: false }), synchronous throw -> PROTOCOL_ERROR, synchronous dispose throw caught, and unmount-while-pending late disposal!
  const env2 = makeOfflineEnv();
  const host2 = createHookHost(offlineRootDefaultCode, 'OfflineRootDefault', {
    window: env2.windowObj,
    __offlineDeps: env2.deps,
  });
  try {
    // 2a. { ok: false, error: { code: 'STORAGE_UNAVAILABLE' } }
    env2.setStartWithRequired(() => Promise.resolve({ ok: false, error: { code: 'STORAGE_UNAVAILABLE' } }));
    const instErr = host2.mount('OfflineRoot', { entryModuleUrl: ENTRY_URL });
    await instErr.waitFor(() => env2.appRenders.at(-1)?.starting === false, 'OfflineRoot error result');
    assert.equal(env2.appRenders.at(-1).startupError, 'STORAGE_UNAVAILABLE', `${tag}: ok:false maps error.code to startupError`);
    assert.equal(env2.appRenders.at(-1).services, null, `${tag}: ok:false leaves services null`);
    instErr.unmount();

    // 2b. Throwing startWithRequiredApis -> 'PROTOCOL_ERROR'
    env2.setStartWithRequired(() => Promise.reject(new Error('SECRET_CRASH')));
    const instThrow = host2.mount('OfflineRoot', { entryModuleUrl: ENTRY_URL });
    await instThrow.waitFor(() => env2.appRenders.at(-1)?.starting === false, 'OfflineRoot rejected');
    assert.equal(env2.appRenders.at(-1).startupError, 'PROTOCOL_ERROR', `${tag}: thrown startup maps to fixed PROTOCOL_ERROR`);
    instThrow.unmount();

    // 2c. Unmount while startWithRequiredApis is pending -> late ok:true disposes lateSvc immediately & 0 unmountedSetStates!
    const lateStart = host2.vmDeferred();
    let lateDisposed = 0;
    env2.setStartWithRequired(() => lateStart.promise);
    const instLate = host2.mount('OfflineRoot', { entryModuleUrl: ENTRY_URL });
    try {
      instLate.unmount();
      lateStart.resolve({ ok: true, value: { dispose: () => { lateDisposed++; return Promise.resolve(); } } });
      await lateStart.promise;
      await flushMacrotask();
    } finally {
      lateStart.resolve({ ok: false, error: { code: 'CANCELLED' } });
    }
    assert.equal(lateDisposed, 1, `${tag}: late startup ok:true after unmount disposes service immediately (OfflineRoot.tsx:63)`);
    assert.equal(instLate.unmountedSetStates, 0, `${tag}: late startup ok:true after unmount performs 0 setState calls`);

    // 2d. Synchronous throw inside owned.dispose() on unmount is swallowed cleanly!
    let syncThrowDispose = 0;
    env2.setStartWithRequired(() => Promise.resolve({
      ok: true,
      value: { dispose() { syncThrowDispose++; throw new Error('SYNC_DISPOSE_BOOM'); } },
    }));
    const instSyncThrow = host2.mount('OfflineRoot', { entryModuleUrl: ENTRY_URL });
    await instSyncThrow.waitFor(() => env2.appRenders.at(-1)?.starting === false, 'OfflineRoot sync-throw dispose ready');
    assert.doesNotThrow(() => instSyncThrow.unmount(), `${tag}: synchronous throw in owned.dispose() caught cleanly`);
    assert.equal(syncThrowDispose, 1, `${tag}: synchronous-throwing dispose invoked once on unmount`);
  } finally {
    host2.disposeAll();
  }

  // 3. Synthetic demo compile-time branch (__P2P_SYNTHETIC_DEMO__: true) loads syntheticDemoSource()!
  const envDemo = makeOfflineEnv();
  const hostDemo = createHookHost(offlineRootDemoCode, 'OfflineRootDemo', {
    window: envDemo.windowObj,
    __offlineDeps: envDemo.deps,
  });
  try {
    envDemo.setStartWithRequired(() => Promise.resolve({ ok: false, error: { code: 'UNAVAILABLE' } }));
    const instDemo = hostDemo.mount('OfflineRoot', { entryModuleUrl: ENTRY_URL });
    const src = await envDemo.capturedRegistrySource();
    assert.equal(envDemo.demoSourceCalls, 1, `${tag}: __P2P_SYNTHETIC_DEMO__ invokes syntheticDemoSource()`);
    assert.equal(src.label, 'synthetic-demo', `${tag}: demo registrySource returns synthetic demo source`);
    instDemo.unmount();
  } finally {
    hostDemo.disposeAll();
  }
});

// ============================================================================
// TEST 3: SettlementReceipt.tsx — SSR + mounted terminal gate, intent lookup,
// normalization, 66-char hash guard, stale settlement hiding, direct vs deferred
// ============================================================================
test('PBT: SettlementReceipt SSR + mounted terminal gate, finalized intent lookup, hash normalization/guard, and direct vs deferred receipt fields', () => {
  const SEED = 0x10230001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=ui-settlement-receipt`;

  const makeTrade = (overrides = {}) => ({
    id: `trade-${randHex(rng, 16)}`,
    sessionId: null,
    role: 'seller',
    restored: false,
    seller: `0x${randHex(rng, 40)}`,
    buyer: `0x${randHex(rng, 40)}`,
    assetId: 'eth-native',
    amountBaseUnits: '250000000000000000',
    fiatCurrency: 'USD',
    fiatMinorUnits: '5000',
    fiatScale: 2,
    canCheckPayment: false,
    payment: null,
    acceptBeforeSeconds: '1900001000',
    escrowExpirySeconds: '1900009000',
    peerAcceptance: 'verified',
    manualRiskAcknowledged: true,
    resumption: 'not-required',
    canResume: false,
    chainState: 'released',
    chainObservedAtMs: 1_900_000_000_000,
    chainFresh: true,
    chainTimeSeconds: '1900000000',
    intents: [],
    chatUnavailable: false,
    chat: [],
    approval: null,
    tokenReadError: false,
    canApprove: false,
    canFund: false,
    canRelease: false,
    canRefund: false,
    settlement: null,
    ...overrides,
  });

  // 1. Non-terminal chainState (null, 'absent', 'funded') returns empty HTML!
  for (const chainState of [null, 'absent', 'funded']) {
    const html = render(SettlementReceipt, { trade: makeTrade({ chainState }), busy: false, check() {} });
    assert.equal(html, '', `${tag} chainState=${String(chainState)}: non-terminal trade renders null`);
  }

  // 2. Seeded trials across released/refunded x deferred/direct verifying exact fields & intent selection!
  for (let i = 0; i < 8; i++) {
    const isReleased = i % 2 === 0;
    const deferred = i % 4 >= 2;
    const chainState = isReleased ? 'released' : 'refunded';
    const action = isReleased ? 'release' : 'refund';
    const otherAction = isReleased ? 'refund' : 'release';
    const goodHash = `0x${randHex(rng, 64)}`;
    const wrongActionHash = `0x${randHex(rng, 64)}`;
    const unfinalizedHash = `0x${randHex(rng, 64)}`;
    const settlement = {
      state: chainState,
      recipient: `0x${randHex(rng, 40)}`,
      deferred,
      hash: goodHash,
      payer: `0x${randHex(rng, 40)}`,
      feeWei: String(21_000 + i * 100),
      block: String(100 + i),
      blockHash: `0x${randHex(rng, 64)}`,
      aggregateCredit: String(500_000 + i * 17),
      observedBlock: String(105 + i),
      observedHash: `0x${randHex(rng, 64)}`,
    };
    const trade = makeTrade({
      chainState,
      intents: [
        { id: 'i1', action: otherAction, state: 'finalized', hash: wrongActionHash },
        { id: 'i2', action, state: 'submitted', hash: unfinalizedHash },
        { id: 'i3', action, state: 'finalized', hash: null },
        { id: 'i4', action, state: 'finalized', hash: goodHash },
      ],
      settlement,
    });
    const html = render(SettlementReceipt, { trade, busy: false, check() {} });
    assert.ok(html.includes(htmlText(t.receiptTitle)), `${tag} trial=${i}: renders receiptTitle`);
    assert.ok(html.includes(htmlText(isReleased ? t.receiptReleaseHash : t.receiptRefundHash)), `${tag} trial=${i}: renders exact hash label`);
    assert.ok(html.includes(`id="receipt-${trade.id}"`), `${tag} trial=${i}: input id binds trade.id`);
    assert.ok(html.includes(`value="${goodHash}"`), `${tag} trial=${i}: picks finalized matching-action intent hash`);
    assert.equal(html.includes(wrongActionHash), false, `${tag} trial=${i}: ignores opposite-action intent hash`);
    assert.equal(html.includes(unfinalizedHash), false, `${tag} trial=${i}: ignores unfinalized intent hash`);
    assert.ok(html.includes('data-testid="settlement-receipt"'), `${tag} trial=${i}: matching settlement hash shows receipt`);
    assert.ok(html.includes(htmlText(isReleased ? t.receiptRelease : t.receiptRefund)), `${tag} trial=${i}: renders exact release/refund dt`);
    assert.ok(html.includes(htmlText(deferred ? t.receiptDeferred : t.receiptDirect)), `${tag} trial=${i}: renders exact deferred/direct payout text`);
    assert.ok(html.includes(settlement.recipient) && html.includes(settlement.payer) && html.includes(settlement.blockHash) && html.includes(settlement.observedHash), `${tag} trial=${i}: renders all exact settlement hashes and addresses`);
    assert.ok(html.includes(htmlText(t.receiptCreditWarning)), `${tag} trial=${i}: renders receiptCreditWarning`);
  }

  // 3. Mounted interaction: trim/lowercase, invalid hashes disable button, busy disables button, mismatching entered hash hides stale settlement!
  const host = createHookHost(settlementReceiptCode, 'SettlementReceiptBundle');
  try {
    const knownHash = `0x${randHex(rng, 64)}`;
    const otherValidHash = `0x${randHex(rng, 64)}`;
    const checked = [];
    const baseTrade = makeTrade({
      chainState: 'released',
      intents: [{ id: 'f1', action: 'release', state: 'finalized', hash: knownHash }],
      settlement: {
        state: 'released',
        recipient: `0x${randHex(rng, 40)}`,
        deferred: false,
        hash: knownHash,
        payer: `0x${randHex(rng, 40)}`,
        feeWei: '100',
        block: '12',
        blockHash: `0x${randHex(rng, 64)}`,
        aggregateCredit: '1000',
        observedBlock: '14',
        observedHash: `0x${randHex(rng, 64)}`,
      },
    });
    const inst = host.mount('SettlementReceipt', { trade: baseTrade, busy: false, check: h => checked.push(h) });
    const inputEl = () => findNodes(inst.tree, n => n.type === 'input')[0];
    const btnEl = () => findNodes(inst.tree, n => n.type === 'button')[0];
    const formEl = () => findNodes(inst.tree, n => n.type === 'form')[0];

    assert.equal(inputEl().props.value, knownHash, `${tag}: initial value comes from finalized intent`);
    assert.equal(btnEl().props.disabled, false, `${tag}: valid 66-char hash enables check button`);
    assert.equal(findNodes(inst.tree, n => n.props?.['data-testid'] === 'settlement-receipt').length, 1, `${tag}: matching settlement renders`);

    // Busy disables button even on valid hash!
    inst.rerender({ trade: baseTrade, busy: true, check: h => checked.push(h) });
    assert.equal(btnEl().props.disabled, true, `${tag}: busy=true disables check button`);
    inst.rerender({ trade: baseTrade, busy: false, check: h => checked.push(h) });

    // Invalid inputs disable button AND hide stale settlement!
    for (const bad of ['', '0x1234', `0x${'a'.repeat(63)}`, `0x${'a'.repeat(65)}`, `0x${'g'.repeat(64)}`, 'a'.repeat(64)]) {
      inputEl().props.onChange({ target: { value: bad } });
      inst.flush();
      assert.equal(btnEl().props.disabled, true, `${tag} bad=${bad}: invalid hash disables submit button`);
      assert.equal(findNodes(inst.tree, n => n.props?.['data-testid'] === 'settlement-receipt').length, 0, `${tag} bad=${bad}: non-matching entered hash hides stale settlement`);
      assert.ok(textOf(inst.tree).includes(t.receiptUnverified), `${tag} bad=${bad}: shows receiptUnverified helper`);
    }

    // Uppercase + surrounding spaces normalize via trim().toLowerCase() and submit exact normalized hash!
    inputEl().props.onChange({ target: { value: `  ${otherValidHash.toUpperCase()}  ` } });
    inst.flush();
    assert.equal(inputEl().props.value, otherValidHash, `${tag}: onChange trims and lowercases input`);
    assert.equal(btnEl().props.disabled, false, `${tag}: normalized valid hash enables submit`);
    assert.equal(findNodes(inst.tree, n => n.props?.['data-testid'] === 'settlement-receipt').length, 0, `${tag}: different valid hash hides old settlement until verified`);
    let prevented = 0;
    formEl().props.onSubmit({ preventDefault() { prevented++; } });
    assert.equal(prevented, 1, `${tag}: form submit prevents default`);
    assert.deepEqual(checked, [otherValidHash], `${tag}: form submit calls check() with exact normalized hash`);
    inst.unmount();
  } finally {
    host.disposeAll();
  }
});

// ============================================================================
// TEST 4: LocalnetWalletPicker.tsx — discovery round lifecycle, checkDisplayText
// filtering, isCurrent/visibility/disabled guards, cancel/returnFocus & cleanup
// ============================================================================
test('PBT: LocalnetWalletPicker EIP-6963 round lifecycle, checkDisplayText filtering, selection/cancel focus return, visibility & disabled cleanup', async () => {
  const SEED = 0x10240001;
  const tag = `seed=0x${SEED.toString(16)} tag=ui-wallet-picker`;

  const docListeners = new Map();
  const mockDoc = {
    visibilityState: 'visible',
    addEventListener(name, fn) { if (!docListeners.has(name)) docListeners.set(name, new Set()); docListeners.get(name).add(fn); },
    removeEventListener(name, fn) { docListeners.get(name)?.delete(fn); },
  };
  const rounds = [];
  let nextDiscoverImpl = () => Promise.resolve({ ok: true, value: [] });
  let nextSelectImpl = () => ({ request: async () => null });
  let nextIsCurrentImpl = () => true;

  const host = createHookHost(walletPickerCode, 'LocalnetWalletPickerBundle', {
    document: mockDoc,
    __pickerDeps: {
      createDiscovery() {
        const rec = { disposed: 0, discoverCalls: 0, selectCalls: [] };
        const inst = {
          discover() { rec.discoverCalls++; return nextDiscoverImpl(rec); },
          isCurrent(handle) { return nextIsCurrentImpl(handle, rec); },
          select(handle) { rec.selectCalls.push(handle); return nextSelectImpl(handle, rec); },
          dispose() { rec.disposed++; },
        };
        rounds.push(rec);
        return inst;
      },
    },
  });

  try {
    const activeEvents = [];
    const selectedEvents = [];
    let onSelectReturn = true;
    let findFocusCount = 0;
    const onActive = val => activeEvents.push(val);
    const onSelect = (provider, name) => { selectedEvents.push({ provider, name }); return onSelectReturn; };
    const propsOf = (disabled = false) => ({ disabled, onActive, onSelect });
    const inst = host.mount('LocalnetWalletPicker', propsOf(false), {
      attachRef(el) {
        if (el.type === 'button' && textOf(el) === 'Find wallets') return { focus() { findFocusCount++; } };
        return undefined;
      },
    });
    const btnBy = label => findNodes(inst.tree, n => n.type === 'button' && textOf(n).includes(label))[0];
    const statusText = () => textOf(findNodes(inst.tree, n => n.props?.role === 'status')[0]);

    assert.equal(docListeners.get('visibilitychange')?.size, 1, `${tag}: registers 1 visibilitychange listener`);
    assert.equal(btnBy('Find wallets').props.disabled, false, `${tag}: Find wallets initially enabled`);
    assert.equal(btnBy('Cancel search'), undefined, `${tag}: Cancel search hidden when idle`);

    // 1. Hidden visibility blocks search; disabled blocks search!
    mockDoc.visibilityState = 'hidden';
    btnBy('Find wallets').props.onClick();
    assert.equal(rounds.length, 0, `${tag}: hidden document refuses starting discovery`);
    mockDoc.visibilityState = 'visible';
    inst.rerender(propsOf(true));
    btnBy('Find wallets').props.onClick();
    assert.equal(rounds.length, 0, `${tag}: disabled=true refuses starting discovery`);
    inst.rerender(propsOf(false));

    // 2. Discovery filters out choices failing checkDisplayText (bidi override) & renders valid choices with aria-describedby!
    const provGood = { id: 'prov-good' };
    const goodChoice = { handle: { id: 'h-good' }, info: { name: 'Alpha Test Wallet', rdns: 'test.alpha.wallet' } };
    const badBidiChoice = { handle: { id: 'h-bidi' }, info: { name: 'Evil\u202eWallet', rdns: 'test.evil.wallet' } };
    const pending1 = host.vmDeferred();
    nextDiscoverImpl = () => pending1.promise;
    try {
      btnBy('Find wallets').props.onClick();
      inst.flush();
      assert.equal(rounds.length, 1, `${tag}: starts discovery round 1`);
      assert.equal(activeEvents.at(-1), true, `${tag}: onActive(true) fired on search start`);
      assert.equal(btnBy('Find wallets').props.disabled, true, `${tag}: Find wallets disabled while searching`);
      assert.ok(btnBy('Cancel search'), `${tag}: Cancel search shown while searching`);
      // Duplicate click ignored!
      btnBy('Find wallets').props.onClick();
      assert.equal(rounds.length, 1, `${tag}: duplicate Find wallets ignored while searching`);

      pending1.resolve({ ok: true, value: [badBidiChoice, goodChoice] });
      await inst.waitFor(tree => findNodes(tree, n => n.type === 'ol').length === 1, 'choices rendered');
    } finally {
      pending1.resolve({ ok: false });
    }
    const choiceBtns = findNodes(inst.tree, n => n.type === 'button' && textOf(n).startsWith('Use '));
    assert.equal(choiceBtns.length, 1, `${tag}: bidi-control wallet name filtered out by checkDisplayText`);
    assert.ok(textOf(choiceBtns[0]).includes('Alpha Test Wallet'), `${tag}: valid wallet choice rendered`);
    const descId = choiceBtns[0].props['aria-describedby'];
    const descSpan = findNodes(inst.tree, n => n.type === 'span' && n.props.id === descId)[0];
    assert.ok(descSpan && textOf(descSpan).includes('test.alpha.wallet') && textOf(descSpan).includes('unverified'), `${tag}: aria-describedby links to unverified rdns span`);
    assert.ok(statusText().includes('unverified'), `${tag}: status warns wallet names and domains are unverified`);

    // 3. Stale handle (isCurrent === false) is ignored; valid select -> onSelect(true) closes & focuses Find wallets!
    nextIsCurrentImpl = () => false;
    choiceBtns[0].props.onClick();
    assert.equal(selectedEvents.length, 0, `${tag}: stale handle (isCurrent=false) ignored`);
    nextIsCurrentImpl = () => true;
    nextSelectImpl = () => provGood;
    onSelectReturn = true;
    const focusBeforeChoose = findFocusCount;
    choiceBtns[0].props.onClick();
    inst.flush();
    assert.deepEqual(selectedEvents, [{ provider: provGood, name: 'Alpha Test Wallet' }], `${tag}: choose forwards selected provider and name`);
    assert.equal(statusText(), 'Wallet selected. Open a profile, then choose Connect wallet.', `${tag}: successful selection updates status`);
    assert.equal(rounds[0].disposed, 1, `${tag}: selection disposes discovery round`);
    assert.equal(activeEvents.at(-1), false, `${tag}: selection signals onActive(false)`);
    assert.ok(findFocusCount > focusBeforeChoose, `${tag}: successful selection returns focus to Find wallets`);

    // 4. Failed select (onSelect=false & throwing select) never leaks diagnostics & shows fixed error!
    for (const [label, selectFn, onSel] of [
      ['onSelect-false', () => provGood, false],
      ['select-null', () => null, true],
      ['select-throws', () => { throw new Error('SECRET_PROVIDER_ERR'); }, true],
    ]) {
      nextDiscoverImpl = () => Promise.resolve({ ok: true, value: [goodChoice] });
      nextSelectImpl = selectFn;
      onSelectReturn = onSel;
      btnBy('Find wallets').props.onClick();
      await inst.waitFor(tree => findNodes(tree, n => n.type === 'ol').length === 1, `choices for ${label}`);
      findNodes(inst.tree, n => n.type === 'button' && textOf(n).startsWith('Use '))[0].props.onClick();
      inst.flush();
      assert.equal(statusText(), 'Could not select this wallet. Check the current wallet and search again.', `${tag} case=${label}: fixed failure copy`);
      assert.equal(statusText().includes('SECRET_PROVIDER_ERR'), false, `${tag} case=${label}: never leaks provider error`);
    }

    // 5. All-filtered / empty, ok:false, and rejected discover() all close & dispose cleanly!
    for (const [label, impl, expected] of [
      ['all-bidi-filtered', () => Promise.resolve({ ok: true, value: [badBidiChoice] }), 'No compatible wallet announced itself. Check your test wallet and try again.'],
      ['ok-false', () => Promise.resolve({ ok: false }), 'Wallet search stopped. Check your test wallet and try again.'],
      ['rejected', () => Promise.reject(new Error('DISCOVER_BOOM')), 'Wallet search failed. Check your test wallet and try again.'],
    ]) {
      nextDiscoverImpl = impl;
      btnBy('Find wallets').props.onClick();
      await inst.waitFor(tree => textOf(findNodes(tree, n => n.props?.role === 'status')[0]) === expected, `status for ${label}`);
      assert.equal(rounds.at(-1).disposed, 1, `${tag} case=${label}: round disposed`);
      assert.equal(activeEvents.at(-1), false, `${tag} case=${label}: onActive(false)`);
    }

    // 6. Cancel while searching sets returnFocus & suppresses late discover() resolution (vmDeferred + flushMacrotask)!
    const pendingCancel = host.vmDeferred();
    nextDiscoverImpl = () => pendingCancel.promise;
    const focusBeforeCancel = findFocusCount;
    try {
      btnBy('Find wallets').props.onClick();
      inst.flush();
      btnBy('Cancel search').props.onClick();
      inst.flush();
      assert.equal(statusText(), 'Wallet search cancelled.', `${tag}: Cancel search updates status`);
      assert.ok(findFocusCount > focusBeforeCancel, `${tag}: Cancel search while searching returns focus via useEffect`);
      assert.equal(rounds.at(-1).disposed, 1, `${tag}: Cancel search disposes active round`);
      pendingCancel.resolve({ ok: true, value: [goodChoice] });
      await pendingCancel.promise;
      await flushMacrotask();
      inst.flush();
    } finally {
      pendingCancel.resolve({ ok: false });
    }
    assert.equal(findNodes(inst.tree, n => n.type === 'ol').length, 0, `${tag}: late discover() after cancel never renders stale choices`);

    // 7. visibilitychange -> hidden closes active round; flipping disabled -> true closes active round; unmount removes listener & disposes!
    const pendingVis = host.vmDeferred();
    nextDiscoverImpl = () => pendingVis.promise;
    try {
      btnBy('Find wallets').props.onClick();
      inst.flush();
      const visRound = rounds.at(-1);
      mockDoc.visibilityState = 'hidden';
      for (const fn of [...docListeners.get('visibilitychange')]) fn();
      inst.flush();
      assert.equal(visRound.disposed, 1, `${tag}: visibilitychange hidden disposes active round`);
      mockDoc.visibilityState = 'visible';
      pendingVis.resolve({ ok: true, value: [goodChoice] });
      await pendingVis.promise;
      await flushMacrotask();
    } finally {
      pendingVis.resolve({ ok: false });
    }

    nextDiscoverImpl = () => Promise.resolve({ ok: true, value: [goodChoice] });
    btnBy('Find wallets').props.onClick();
    await inst.waitFor(tree => findNodes(tree, n => n.type === 'ol').length === 1, 'choices before disabled flip');
    const disRound = rounds.at(-1);
    inst.rerender(propsOf(true));
    assert.equal(disRound.disposed, 1, `${tag}: disabled=true closes and disposes active round`);
    assert.equal(findNodes(inst.tree, n => n.type === 'ol').length, 0, `${tag}: disabled=true clears choices`);

    inst.unmount();
    assert.equal(docListeners.get('visibilitychange')?.size, 0, `${tag}: unmount removes visibilitychange listener`);
    assert.equal(inst.unmountedSetStates, 0, `${tag}: zero post-unmount setState calls`);
  } finally {
    host.disposeAll();
  }
});

// ============================================================================
// TEST 5: LocalnetRoot.tsx — full EVM localnet UI shell, error mapping, wallet
// picker integration, interrupts, review/manual-risk/display-text, market/sessions/trade
// ============================================================================
test('PBT: LocalnetRoot startup/wallet/profile/backup/interrupts/error-mapping, Market/Sessions/OfferForm isolation, ReviewActions, Trade & ApprovalRecovery invariants', async () => {
  const SEED = 0x10250001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=ui-localnet-root`;

  const pidA = randHex(rng, 32);
  const pidB = randHex(rng, 32);
  const sellerAddr = `0x${randHex(rng, 40)}`;
  const buyerAddr = `0x${randHex(rng, 40)}`;
  const tokenAddr = `0x${randHex(rng, 40)}`;
  const spenderAddr = `0x${randHex(rng, 40)}`;
  const tradeId = randHex(rng, 64);
  const approveHash = `0x${randHex(rng, 64)}`;

  const makeConfig = () => ({
    network: {
      assets: [
        { id: 'eth-native', kind: 'native', decimals: 18, transferPolicy: 'exact-transfer' },
        { id: 'usdc-exact', kind: 'erc20', decimals: 6, transferPolicy: 'exact-transfer' },
        { id: 'fee-on-tx', kind: 'erc20', decimals: 18, transferPolicy: 'fee-on-transfer' },
        { id: 'unsupported-id', kind: 'erc20', decimals: 6, transferPolicy: 'exact-transfer' },
      ],
      deployments: [{ supportedAssetIds: ['eth-native', 'usdc-exact', 'fee-on-tx'] }],
    },
  });

  const makeSnapshot = (overrides = {}) => ({
    version: 1,
    phase: 'locked',
    profileIds: [pidA],
    profileId: null,
    publicKey: null,
    wallet: null,
    relay: 'disconnected',
    ads: [],
    sessions: [],
    trades: [],
    review: null,
    error: null,
    ...overrides,
  });

  // 1. Startup failure shows fixed startup message without leaking internal error!
  const failDocListeners = new Map();
  const failHost = createHookHost(localnetRootCode, 'LocalnetRootBundle', {
    document: {
      visibilityState: 'visible',
      addEventListener(n, fn) { if (!failDocListeners.has(n)) failDocListeners.set(n, new Set()); failDocListeners.get(n).add(fn); },
      removeEventListener(n, fn) { failDocListeners.get(n)?.delete(fn); },
      body: { append() {} },
      createElement: () => ({ href: '', download: '', click() {}, remove() {} }),
    },
    __localnetDeps: {
      loadInjectedLocalnetConfig: () => Promise.reject(new Error('SECRET_CONFIG_BOOM')),
      createLocalnetClient: () => { throw new Error('should not be called'); },
      createDiscovery: () => ({ discover: async () => ({ ok: true, value: [] }), isCurrent: () => false, select: () => null, dispose() {} }),
    },
  });
  try {
    const instFail = failHost.mount('LocalnetRoot', {});
    await instFail.waitFor(tree => textOf(tree).includes('could not start'), 'LocalnetRoot startup failure');
    assert.equal(findNodes(instFail.tree, n => n.type === 'main')[0].props['data-release-enabled'], '0', `${tag}: LocalnetRoot enforces data-release-enabled="0"`);
    assert.equal(findNodes(instFail.tree, n => n.type === 'main')[0].props['data-profile'], 'localnet', `${tag}: LocalnetRoot sets data-profile="localnet"`);
    assert.ok(textOf(instFail.tree).includes(LOCALNET_BANNER), `${tag}: LocalnetRoot renders LOCALNET_BANNER`);
    assert.equal(textOf(instFail.tree).includes('SECRET_CONFIG_BOOM'), false, `${tag}: startup failure never leaks raw error`);
    instFail.unmount();
    assert.equal(failDocListeners.get('visibilitychange')?.size, 0, `${tag}: failed LocalnetRoot cleans up visibilitychange listener`);
  } finally {
    failHost.disposeAll();
  }

  // 2. Full mounted LocalnetRoot with throwing window.ethereum getter, locked wallet selection, commands, interrupts, Market/Sessions/Review/Trade/ApprovalRecovery!
  let fakeNowMs = 1_900_000_000_000;
  const docListeners = new Map();
  const timeouts = new Map();
  let nextTimeoutId = 1;
  const intervals = new Map();
  let nextIntervalId = 1;
  const downloads = [];
  const revokedUrls = [];
  const sentCommands = [];
  const subs = new Set();
  let currentSnap = makeSnapshot();
  let walletAvail = false;
  let clientDisposed = 0;
  let clientProviderArg = 'unset';
  let requestHandler = async cmd => ({ ok: true, snapshot: currentSnap });
  const chosenProvider = { id: 'picked-evm-wallet' };

  const emitSnap = next => {
    currentSnap = next;
    for (const fn of [...subs]) fn(next);
  };

  class MockUrl extends URL {
    static createObjectURL() { return `blob:ln-${downloads.length + 1}`; }
    static revokeObjectURL(u) { revokedUrls.push(u); }
  }

  const host = createHookHost(localnetRootCode, 'LocalnetRootBundle', {
    __nowFn: () => fakeNowMs,
    URL: MockUrl,
    setTimeout(fn, ms) { const id = nextTimeoutId++; timeouts.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timeouts.delete(id); },
    setInterval(fn, ms) { const id = nextIntervalId++; intervals.set(id, { fn, ms }); return id; },
    clearInterval(id) { intervals.delete(id); },
    document: {
      visibilityState: 'visible',
      addEventListener(n, fn) { if (!docListeners.has(n)) docListeners.set(n, new Set()); docListeners.get(n).add(fn); },
      removeEventListener(n, fn) { docListeners.get(n)?.delete(fn); },
      body: { append() {} },
      createElement: () => ({
        href: '', download: '',
        click() { downloads.push({ href: this.href, download: this.download }); },
        remove() {},
      }),
    },
    window: {
      get ethereum() { throw new Error('HOSTILE_ETHEREUM_GETTER'); },
      addEventListener() {},
      removeEventListener() {},
    },
    __localnetDeps: {
      loadInjectedLocalnetConfig: () => Promise.resolve(makeConfig()),
      createLocalnetClient(_cfg, provider) {
        clientProviderArg = provider;
        return {
          get walletAvailable() { return walletAvail; },
          selectLockedWallet(p) {
            if (p !== chosenProvider) return false;
            walletAvail = true;
            return true;
          },
          request(cmd) { sentCommands.push(cmd); return requestHandler(cmd); },
          subscribe(fn) { subs.add(fn); return () => subs.delete(fn); },
          snapshot: () => currentSnap,
          dispose() { clientDisposed++; },
        };
      },
      createDiscovery() {
        const choice = { handle: { id: 'ln-w1' }, info: { name: 'Localnet Test Wallet', rdns: 'local.test.wallet' } };
        return {
          discover: () => Promise.resolve({ ok: true, value: [choice] }),
          isCurrent: h => h.id === 'ln-w1',
          select: () => chosenProvider,
          dispose() {},
        };
      },
    },
  });

  try {
    const inst = host.mount('LocalnetRoot', {});
    const btnBy = label => findNodes(inst.tree, n => n.type === 'button' && textOf(n) === label)[0];
    const alerts = () => findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf);

    await inst.waitFor(tree => !textOf(tree).includes('Checking the local test network'), 'LocalnetRoot ready');
    assert.equal(clientProviderArg, null, `${tag}: throwing window.ethereum getter caught and falls back to null provider`);
    assert.ok(textOf(inst.tree).includes('No compatible EVM wallet is selected'), `${tag}: walletAvailable=false shows no-wallet notice`);
    assert.equal(findNodes(inst.tree, n => n.props?.id === 'profile-title').length, 0, `${tag}: walletAvailable=false hides ProfileForms`);
    assert.ok(textOf(inst.tree).includes(m.lockedExportTitle), `${tag}: locked profileIds exposes LockedBackup even without wallet`);

    // Select wallet via integrated LocalnetWalletPicker -> unlocks ProfileForms & BackupPanel!
    btnBy('Find wallets').props.onClick();
    await inst.waitFor(tree => findNodes(tree, n => n.type === 'button' && textOf(n).includes('Use Localnet Test Wallet')).length === 1, 'picker choice listed');
    findNodes(inst.tree, n => n.type === 'button' && textOf(n).includes('Use Localnet Test Wallet'))[0].props.onClick();
    inst.flush();
    assert.equal(walletAvail, true, `${tag}: selecting wallet updates client.walletAvailable`);
    assert.ok(textOf(inst.tree).includes('Localnet Test Wallet'), `${tag}: selected wallet name displayed as unverified`);
    assert.equal(findNodes(inst.tree, n => n.props?.id === 'profile-title').length, 1, `${tag}: walletAvailable=true reveals ProfileForms`);

    // ProfileForms create wipes passphrase before send; InterruptedRestore resets form and sends profile.adoptRestored!
    const createPassInput = findNodes(inst.tree, n => n.props?.id === 'localnet-create-pass')[0];
    createPassInput.props.onChange({ target: { value: 'long-localnet-pass-123' } });
    inst.flush();
    const createForm = findNodes(inst.tree, n => n.type === 'form' && textOf(n).includes('Create profile'))[0];
    createForm.props.onSubmit({ preventDefault() {} });
    inst.flush();
    assert.equal(findNodes(inst.tree, n => n.props?.id === 'localnet-create-pass')[0].props.value, '', `${tag}: create clears passphrase synchronously`);
    assert.equal(sentCommands.at(-1).type, 'profile.create', `${tag}: profile.create dispatched`);
    await flushMacrotask();
    inst.flush();

    // InterruptedRestore requires confirm === 'yes' and resets form!
    let adoptResets = 0;
    const adoptFormNode = findNodes(inst.tree, n => n.type === 'form' && textOf(n).includes('Link messaging identity and unlock'))[0];
    const badAdoptForm = { _fields: { source: pidB, passphrase: 'PASS_123456789', confirm: 'no' }, reset() { adoptResets++; } };
    adoptFormNode.props.onSubmit({ preventDefault() {}, currentTarget: badAdoptForm });
    assert.equal(adoptResets, 0, `${tag}: InterruptedRestore without confirm=yes blocked`);
    const goodAdoptForm = { _fields: { source: pidB, passphrase: 'PASS_123456789', confirm: 'yes' }, reset() { adoptResets++; } };
    adoptFormNode.props.onSubmit({ preventDefault() {}, currentTarget: goodAdoptForm });
    await flushMacrotask();
    assert.equal(adoptResets, 1, `${tag}: valid InterruptedRestore resets form synchronously`);
    assert.deepEqual(plain(sentCommands.at(-1)), {
      type: 'profile.adoptRestored', profileId: pidA, sourceProfileId: pidB, passphrase: 'PASS_123456789', confirmed: true,
    }, `${tag}: InterruptedRestore sends exact profile.adoptRestored command`);

    // BackupPanel: restore size guard (> MAX_BACKUP_BYTES) & restoreUncertain alert + recheck!
    const backupFileInput = findNodes(inst.tree, n => n.props?.id === 'localnet-backup-file')[0];
    backupFileInput.props.onChange({ target: { files: [{ size: MAX_BACKUP_BYTES + 1, async arrayBuffer() { return host.vmArrayBuffer([1]); } }] } });
    inst.flush();
    const restoreForm = findNodes(inst.tree, n => n.type === 'form' && textOf(n).includes('Restore to a fresh profile'))[0];
    restoreForm.props.onSubmit({ preventDefault() {} });
    await inst.waitFor(tree => textOf(tree).includes('no larger than 12 MiB'), 'oversized backup notice');
    assert.ok(textOf(inst.tree).includes('no larger than 12 MiB'), `${tag}: oversized backup refused before read`);

    emitSnap(makeSnapshot({ restoreUncertain: true, restoredProfileId: pidB }));
    inst.flush();
    assert.ok(textOf(inst.tree).includes('The restore may have saved a profile'), `${tag}: restoreUncertain displays alert`);
    assert.equal(btnBy('Restore to a fresh profile').props.disabled, true, `${tag}: restoreUncertain disables restore submit`);
    btnBy('Recheck stored profiles').props.onClick();
    await flushMacrotask();
    assert.equal(sentCommands.at(-1).type, 'status', `${tag}: Recheck stored profiles sends status command`);

    // Unlock profile with full Market, Sessions, Review, Trade, ApprovalRecovery!
    const adExpiresSec = String(Math.floor(fakeNowMs / 1000) + 120);
    const makeUnlockedSnap = (extra = {}) => makeSnapshot({
      phase: 'ready',
      profileId: pidA,
      publicKey: randHex(rng, 64),
      wallet: { account: sellerAddr, chainId: '31337' },
      relay: 'connected',
      ads: [
        { key: 'ad-own', maker: sellerAddr, assetId: 'eth-native', amountBaseUnits: '100', currency: 'USD', expiresAtSeconds: adExpiresSec, own: true, withdrawEventId: 'ev-1' },
        { key: 'ad-peer', maker: buyerAddr, assetId: 'usdc-exact', amountBaseUnits: '200', currency: 'EUR', expiresAtSeconds: adExpiresSec, own: false, withdrawEventId: null },
      ],
      sessions: [
        { id: 'sess-seller-1', role: 'seller', state: 'taken', selected: true, endId: 'end-1', buyerAddress: buyerAddr, tradeId: null },
        { id: 'sess-buyer-2', role: 'buyer', state: 'offered', selected: false, endId: 'end-2', buyerAddress: buyerAddr, tradeId },
      ],
      trades: [{
        id: tradeId,
        sessionId: 'sess-seller-1',
        role: 'seller',
        restored: true,
        seller: sellerAddr,
        buyer: buyerAddr,
        assetId: 'usdc-exact',
        amountBaseUnits: '500000',
        fiatCurrency: 'USD',
        fiatMinorUnits: '1500',
        fiatScale: 2,
        canCheckPayment: false,
        payment: null,
        acceptBeforeSeconds: String(Math.floor(fakeNowMs / 1000) + 600),
        escrowExpirySeconds: String(Math.floor(fakeNowMs / 1000) + 3600),
        peerAcceptance: 'verified',
        manualRiskAcknowledged: true,
        resumption: 'unavailable',
        canResume: true,
        chainState: 'absent',
        chainObservedAtMs: fakeNowMs,
        chainFresh: true,
        chainTimeSeconds: String(Math.floor(fakeNowMs / 1000)),
        intents: [{ id: 'int-app-1', action: 'approve', state: 'broadcast-unknown', hash: null, canRecoverApproval: true }],
        chatUnavailable: false,
        chat: [{ id: 'c1', direction: 'inbound', text: 'Hello peer', createdAt: fakeNowMs }],
        approval: { token: tokenAddr, spender: spenderAddr, allowanceBaseUnits: '999', balanceBaseUnits: '1000000', settled: false, nextAmountBaseUnits: '0' },
        tokenReadError: true,
        canApprove: true,
        canFund: true,
        canRelease: true,
        canRefund: true,
        settlement: null,
      }],
      ...extra,
    });

    emitSnap(makeUnlockedSnap());
    inst.flush();

    // Backup export downloads ONLY when backupAuthentication === 'not-checked'!
    requestHandler = async () => ({ ok: true, snapshot: currentSnap, backupBytes: new Uint8Array([1, 2, 3]), backupAuthentication: 'not-checked' });
    btnBy('Download unchecked encrypted backup').props.onClick();
    await inst.waitFor(() => downloads.length === 1, 'backup download');
    assert.equal(downloads[0].download, 'p2p-offramp-profile.backup.json', `${tag}: backup.export downloads encrypted backup`);

    // Market: filters exact-transfer supported assets (eth-native + usdc-exact only, excludes fee-on-transfer & unsupported), withdraw status, expiry timer!
    const assetOpts = findNodes(inst.tree, n => n.type === 'select' && n.props.id === 'localnet-asset')[0];
    assert.deepEqual(findNodes(assetOpts, n => n.type === 'option').map(o => o.props.value), ['eth-native', 'usdc-exact'], `${tag}: Market excludes fee-on-transfer and unsupported assets`);
    requestHandler = async cmd => {
      if (cmd.type === 'ad.withdraw') {
        const nextSnap = makeUnlockedSnap({ ads: currentSnap.ads.filter(ad => ad.key !== cmd.adKey) });
        emitSnap(nextSnap);
        return { ok: true, snapshot: nextSnap };
      }
      return { ok: true, snapshot: currentSnap };
    };
    btnBy('Withdraw offer').props.onClick();
    await inst.waitFor(tree => textOf(tree).includes('The relay accepted the withdrawal request'), 'withdraw status');
    assert.equal(sentCommands.at(-1).type, 'ad.withdraw', `${tag}: Withdraw offer sends ad.withdraw`);
    assert.ok(timeouts.size >= 1, `${tag}: Market schedules offer expiry timeout`);
    // If withdrawn ad reappears in snapshot.ads, LocalnetRoot.tsx:147 clears withdrawnKey status!
    emitSnap(makeUnlockedSnap());
    inst.flush();
    assert.equal(textOf(inst.tree).includes('The relay accepted the withdrawal request'), false, `${tag}: reappearing ad clears withdrawnKey notice`);
    // Advance clock past ad expiry and fire expiry timeout -> offers list clears!
    fakeNowMs += 130_000;
    for (const [tid, entry] of [...timeouts.entries()]) {
      if (entry.ms > 10_000) { timeouts.delete(tid); entry.fn(); }
    }
    inst.flush();
    assert.ok(textOf(inst.tree).includes('No current verified offers.'), `${tag}: Market expiry timer locally retires expired offers`);

    // OfferForm isolation: typing private payment instructions, then changing buyerAddress remounts OfferForm clearing draft!
    const payArea = () => findNodes(inst.tree, n => n.props?.id === 'localnet-payment')[0];
    payArea().props.onChange({ target: { value: 'PRIVATE_IBAN_SECRET' } });
    inst.flush();
    assert.equal(payArea().props.value, 'PRIVATE_IBAN_SECRET', `${tag}: OfferForm holds typed payment instructions`);
    emitSnap(makeUnlockedSnap({
      sessions: [{ id: 'sess-seller-1', role: 'seller', state: 'taken', selected: true, endId: 'end-1', buyerAddress: `0x${randHex(rng, 40)}`, tradeId: null }],
    }));
    inst.flush();
    assert.equal(payArea().props.value, '', `${tag}: changing buyerAddress remounts OfferForm clearing private draft`);

    // Trade: resumption banner, fiatReceived checkbox gating release & auto-reset when canRelease turns false, ApprovalRecovery 67-char guard!
    assert.ok(textOf(inst.tree).includes('This backup has no complete bilateral acceptance proof'), `${tag}: restored unavailable resumption message rendered`);
    assert.ok(textOf(inst.tree).includes('Token allowance could not be checked'), `${tag}: tokenReadError status rendered`);
    assert.equal(btnBy('Review allowance reset').props.disabled, false, `${tag}: nextAmountBaseUnits=0 shows Review allowance reset`);
    assert.equal(btnBy('Review release').props.disabled, true, `${tag}: Review release disabled until fiatReceived checked`);
    const fiatCheck = () => findNodes(inst.tree, n => n.type === 'input' && n.props.type === 'checkbox')[0];
    fiatCheck().props.onChange({ target: { checked: true } });
    inst.flush();
    assert.equal(btnBy('Review release').props.disabled, false, `${tag}: checking fiatReceived enables Review release`);
    // Flip canRelease to false -> useEffect resets fiatReceived to false!
    emitSnap(makeUnlockedSnap({ trades: [{ ...currentSnap.trades[0], canRelease: false }] }));
    inst.flush();
    emitSnap(makeUnlockedSnap({ trades: [{ ...currentSnap.trades[0], canRelease: true }] }));
    inst.flush();
    assert.equal(btnBy('Review release').props.disabled, true, `${tag}: canRelease invalidation resets fiatReceived to false`);

    // ApprovalRecovery: rejects 67-char hash, accepts exact 66-char mixed-case hash lowercasing & verifying!
    const appRecInput = () => findNodes(inst.tree, n => n.type === 'input' && n.props.name === 'approval-hash')[0];
    assert.equal(appRecInput().props.maxLength, 67, `${tag}: ApprovalRecovery maxLength=67 keeps long paste invalid`);
    appRecInput().props.onChange({ currentTarget: { value: `${approveHash}a` } });
    inst.flush();
    assert.equal(appRecInput().props['aria-invalid'], true, `${tag}: 67-char paste marks aria-invalid=true`);
    assert.equal(btnBy('Check approval receipt').props.disabled, true, `${tag}: invalid hash disables Check approval receipt`);
    appRecInput().props.onChange({ currentTarget: { value: approveHash.toUpperCase() } });
    inst.flush();
    assert.equal(btnBy('Check approval receipt').props.disabled, true, `${tag}: uppercase 0X prefix rejected by /^0x[0-9a-fA-F]{64}$/`);
    const mixedCaseApproveHash = `0x${approveHash.slice(2).toUpperCase()}`;
    appRecInput().props.onChange({ currentTarget: { value: mixedCaseApproveHash } });
    inst.flush();
    assert.equal(btnBy('Check approval receipt').props.disabled, false, `${tag}: valid 0x + 64 uppercase hex enables Check approval receipt`);
    const appRecField = { value: mixedCaseApproveHash };
    const appRecForm = findNodes(inst.tree, n => n.type === 'form' && n.props['aria-label'] === 'Recover an unconfirmed approval')[0];
    requestHandler = async cmd => {
      if (cmd.type === 'approval.recover') {
        const nextSnap = makeUnlockedSnap({
          trades: [{ ...currentSnap.trades[0], intents: [{ id: 'int-app-1', action: 'approve', state: 'finalized', hash: cmd.hash }] }],
        });
        emitSnap(nextSnap);
        return { ok: true, snapshot: nextSnap };
      }
      return { ok: true, snapshot: currentSnap };
    };
    appRecForm.props.onSubmit({ preventDefault() {}, currentTarget: { elements: { namedItem: () => appRecField } } });
    await inst.waitFor(tree => textOf(tree).includes('Approval receipt verified. The original transaction succeeded'), 'approval recovery verified');
    assert.equal(appRecField.value, '', `${tag}: ApprovalRecovery clears input synchronously on submit`);
    assert.equal(sentCommands.at(-1).hash, approveHash, `${tag}: approval.recover lowercases hash`);

    // ReviewActions: manualRisk disclosure + checkDisplayText mixed-script & unsafe hiding + 500ms expiry interval + confirm!
    const reviewExpires = fakeNowMs + 5000;
    emitSnap(makeUnlockedSnap({
      review: {
        id: 'rev-1',
        action: 'offer',
        expiresAtMs: reviewExpires,
        monotonicExpiresAtMs: reviewExpires,
        manualRisk: { termsHash: tradeId, role: 'seller', disclosureVersion: 'manual-v1' },
        fields: [
          { label: 'Payment instructions', value: 'Pay \u0430bc mixed' }, // Cyrillic 'а' + Latin 'bc' -> mixedScript!
        ],
        walletRequests: [{ method: 'eth_signTypedData_v4', params: [] }],
      },
    }));
    inst.flush();
    assert.equal([...intervals.values()].filter(e => e.ms === 500).length, 1, `${tag}: active review registers exactly one 500ms expiry interval`);
    assert.ok(textOf(inst.tree).includes(t.mixedScript), `${tag}: mixed-script Payment instructions shows mixedScript alert`);
    const confirmBtn = () => findNodes(inst.tree, n => n.props?.['data-testid'] === 'review-confirm')[0];
    assert.equal(confirmBtn().props.disabled, true, `${tag}: ReviewActions blocks confirm until manualRisk checkbox checked`);
    const riskCheckbox = findNodes(inst.tree, n => n.type === 'section' && n.props['aria-labelledby'] === 'manual-risk-title')[0];
    findNodes(riskCheckbox, n => n.type === 'input' && n.props.type === 'checkbox')[0].props.onChange({ target: { checked: true } });
    inst.flush();
    assert.equal(confirmBtn().props.disabled, false, `${tag}: checking manualRisk enables Confirm and open wallet`);
    requestHandler = async () => ({ ok: true, snapshot: currentSnap });
    confirmBtn().props.onClick();
    await flushMacrotask();
    assert.deepEqual(plain(sentCommands.at(-1)), {
      type: 'review.confirm',
      reviewId: 'rev-1',
      manualRisk: {
        termsHash: tradeId, role: 'seller', disclosureVersion: 'manual-v1',
        sellerWithholdingAcknowledged: true, railReversibilityAcknowledged: true, deadlineRiskAcknowledged: true,
      },
    }, `${tag}: confirm sends all 3 manualRisk booleans`);

    // Unsafe bidi Payment instructions hidden behind t.instructionsHidden; expiry tick disables confirm!
    emitSnap(makeUnlockedSnap({
      review: {
        id: 'rev-2',
        action: 'offer',
        expiresAtMs: reviewExpires,
        monotonicExpiresAtMs: reviewExpires,
        manualRisk: { termsHash: tradeId, role: 'seller', disclosureVersion: 'manual-v1' },
        fields: [{ label: 'Payment instructions', value: 'Hidden\u202ebidi' }],
        walletRequests: [{ method: 'eth_signTypedData_v4', params: [] }],
      },
    }));
    inst.flush();
    assert.ok(textOf(inst.tree).includes(t.instructionsHidden), `${tag}: unsafe Payment instructions replaced by instructionsHidden`);
    assert.equal(textOf(inst.tree).includes('Hidden\u202ebidi'), false, `${tag}: raw bidi instructions never rendered`);
    fakeNowMs = reviewExpires + 10;
    for (const entry of [...intervals.values()]) {
      if (entry.ms === 500) entry.fn();
    }
    inst.flush();
    assert.ok(textOf(inst.tree).includes('This review expired.'), `${tag}: clock >= expiresAtMs displays expired alert`);
    assert.equal(confirmBtn().props.disabled, true, `${tag}: expired review disables Confirm and open wallet`);
    emitSnap(makeUnlockedSnap({ review: null }));
    inst.flush();
    assert.equal([...intervals.values()].filter(e => e.ms === 500).length, 0, `${tag}: clearing review cleans up 500ms interval`);

    // Error mapping (including payment.check -> PAYMENT_UNVERIFIED vs PAYMENT_WINDOW_CLOSED, WRONG_CHAIN, and hostile safeCode -> OPERATION_REFUSED)!
    for (const [code, expectedSub] of [
      ['WRONG_CHAIN', 'Reconnect the original wallet on local chain 31337'],
      ['APPROVAL_UNVERIFIED', 'The approval receipt could not be verified.'],
      ['RECEIPT_UNVERIFIED', t.receiptFailed],
      ['UNSAFE_PAYMENT_TEXT', t.instructionsHidden],
      ['NEGOTIATION_DELIVERY_UNKNOWN', 'The relay did not confirm delivery'],
      ['AD_WITHDRAWAL_DELIVERY_UNKNOWN', 'The offer was withdrawn in this session'],
      ['AD_UNAVAILABLE', 'This offer changed or is no longer available'],
      ['bad code <script>', 'OPERATION_REFUSED'],
    ]) {
      requestHandler = async () => ({ ok: false, code, snapshot: currentSnap });
      btnBy('Refresh chain and messages').props.onClick();
      await inst.waitFor(tree => findNodes(tree, n => n.props?.role === 'alert').map(textOf).some(s => s.includes(expectedSub)), `error map ${code}`);
      assert.ok(alerts().some(s => s.includes(expectedSub)), `${tag} code=${code}: exact error alert rendered`);
    }

    // Buyer trade: manualRiskAcknowledged=false shows Do not pay warning; acknowledged enables payment.check error mapping!
    emitSnap(makeUnlockedSnap({
      trades: [{ ...makeUnlockedSnap().trades[0], role: 'buyer', manualRiskAcknowledged: false, canCheckPayment: true }],
    }));
    inst.flush();
    assert.ok(textOf(inst.tree).includes('Do not pay.'), `${tag}: unacknowledged buyer trade shows Do not pay warning`);
    emitSnap(makeUnlockedSnap({
      trades: [{ ...makeUnlockedSnap().trades[0], role: 'buyer', manualRiskAcknowledged: true, canCheckPayment: true }],
    }));
    inst.flush();
    requestHandler = async () => ({ ok: false, code: 'PAYMENT_WINDOW_CLOSED', snapshot: currentSnap });
    btnBy('Check escrow for simulated payment').props.onClick();
    await inst.waitFor(tree => findNodes(tree, n => n.props?.role === 'alert').map(textOf).includes(t.paymentWindowClosed), 'payment window closed alert');
    assert.ok(alerts().includes(t.paymentWindowClosed), `${tag}: payment.check PAYMENT_WINDOW_CLOSED maps to paymentWindowClosed`);
    requestHandler = async () => ({ ok: false, code: 'TIMEOUT', snapshot: currentSnap });
    btnBy('Check escrow for simulated payment').props.onClick();
    await inst.waitFor(tree => findNodes(tree, n => n.props?.role === 'alert').map(textOf).includes(t.paymentUnavailable), 'payment unverified alert');
    assert.ok(alerts().includes(t.paymentUnavailable), `${tag}: payment.check non-window error maps to PAYMENT_UNVERIFIED -> paymentUnavailable`);

    // Interrupt concurrency: in-flight refresh superseded by profile.lock (interrupts=true); late refresh error ignored!
    const pendingRefresh = host.vmDeferred();
    requestHandler = cmd => (cmd.type === 'refresh' ? pendingRefresh.promise : Promise.resolve({ ok: true, snapshot: makeSnapshot() }));
    try {
      btnBy('Refresh chain and messages').props.onClick();
      inst.flush();
      const cmdsBeforeBlocked = sentCommands.length;
      btnBy('Connect wallet').props.onClick(); // blocked while pendingRef.current === true
      assert.equal(sentCommands.length, cmdsBeforeBlocked, `${tag}: non-interrupt command blocked while request pending`);
      btnBy('Lock profile').props.onClick(); // interrupts=true!
      await inst.waitFor(() => sentCommands.at(-1).type === 'profile.lock', 'profile.lock interrupt sent');
      pendingRefresh.resolve({ ok: false, code: 'WRONG_CHAIN', snapshot: currentSnap });
      await pendingRefresh.promise;
      await flushMacrotask();
      inst.flush();
    } finally {
      pendingRefresh.resolve({ ok: true, snapshot: currentSnap });
    }
    assert.deepEqual(alerts(), [], `${tag}: superseded refresh error ignored after profile.lock interrupt`);

    // visibilitychange hidden clears snapshot synchronously, sends profile.lock, and handles lock rejection!
    requestHandler = () => Promise.reject(new Error('LOCK_FAILED'));
    host.env.document.visibilityState = 'hidden';
    for (const fn of [...docListeners.get('visibilitychange')]) fn();
    inst.flush();
    assert.equal(findNodes(inst.tree, n => n.props?.['aria-label'] === 'Current session').length, 0, `${tag}: visibilitychange hidden clears snapshot synchronously`);
    await inst.waitFor(tree => textOf(tree).includes('The profile session ended. Reload to reopen it.'), 'hidden lock failure message');

    // Unmount cleans up visibilitychange, subscription, intervals, and disposes client!
    inst.unmount();
    assert.equal(docListeners.get('visibilitychange')?.size, 0, `${tag}: unmount removes visibilitychange listener`);
    assert.equal(subs.size, 0, `${tag}: unmount unsubscribes from client`);
    assert.equal(intervals.size, 0, `${tag}: unmount cleans up all active intervals`);
    assert.equal(clientDisposed, 1, `${tag}: unmount disposes LocalnetClient once`);
  } finally {
    host.disposeAll();
  }
});

// ============================================================================
// TEST 6: SolanaLocalnetRoot.tsx — wallet discovery, exportOnly, byte zeroization,
// interrupts, manualRisk 3-checkbox gate, proposals/rebuild, journal v1->v2, settlement
// ============================================================================
test('PBT: SolanaLocalnetRoot discovery/exportOnly, backup byte zeroization, request interrupts, manualRisk 3-checkbox gate, proposals/rebuild, journal migration & settlement', async () => {
  const SEED = 0x10260001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=ui-solana-root`;

  const pidA = randHex(rng, 32);
  const tradeId = randHex(rng, 64);
  const propId = `prop-${randHex(rng, 12)}`;
  const docListeners = new Map();
  const timeouts = new Map();
  let nextTimeoutId = 1;
  const downloads = [];
  const revokedUrls = [];
  let stopDiscoveryCalls = 0;
  let pushWallets = null;
  const clientsCreated = [];
  let parseShouldFail = false;

  class MockSolUrl extends URL {
    static createObjectURL(blob) { return `blob:sol-${downloads.length + 1}:${blob.type}`; }
    static revokeObjectURL(u) { revokedUrls.push(u); }
  }

  const makeSnap = (overrides = {}) => ({
    version: 1,
    phase: 'locked',
    profileIds: [pidA],
    profileId: null,
    wallet: null,
    proposals: [],
    tradeCapacity: { used: 0, limit: 8 },
    migrationReview: null,
    trades: [],
    review: null,
    error: null,
    ...overrides,
  });

  const makeClient = (exportOnly, initialSnap) => {
    const subs = new Set();
    const sent = [];
    let snap = initialSnap;
    let disposed = 0;
    let handler = async cmd => ({ ok: true, snapshot: snap });
    const api = {
      exportOnly,
      request(cmd) { sent.push(cmd); return handler(cmd); },
      subscribe(fn) { subs.add(fn); return () => subs.delete(fn); },
      snapshot: () => snap,
      dispose() { disposed++; },
    };
    return {
      api, subs, sent,
      get disposed() { return disposed; },
      setHandler(fn) { handler = fn; },
      emit(next) { snap = next; for (const fn of [...subs]) fn(next); },
    };
  };

  const host = createHookHost(solanaRootCode, 'SolanaLocalnetRootBundle', {
    URL: MockSolUrl,
    setTimeout(fn, ms) { const id = nextTimeoutId++; timeouts.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timeouts.delete(id); },
    document: {
      hidden: false,
      visibilityState: 'visible',
      addEventListener(n, fn) { if (!docListeners.has(n)) docListeners.set(n, new Set()); docListeners.get(n).add(fn); },
      removeEventListener(n, fn) { docListeners.get(n)?.delete(fn); },
      body: { append() {} },
      createElement: () => ({
        href: '', download: '',
        click() { downloads.push({ href: this.href, download: this.download }); },
        remove() {},
      }),
    },
    __solanaDeps: {
      discoverSolanaWallets(cb) {
        pushWallets = cb;
        return () => { stopDiscoveryCalls++; };
      },
      parseSolanaLocalnetConfig() {
        if (parseShouldFail) return Promise.reject(new Error('BAD_SOL_CONFIG'));
        return Promise.resolve({ parsed: true });
      },
      createSolanaRecoveryClient(_cfg, wallet) {
        const rec = makeClient(wallet === null, makeSnap());
        clientsCreated.push(rec);
        return rec.api;
      },
    },
  });

  try {
    const inst = host.mount('SolanaLocalnetRoot', {});
    const btnBy = label => findNodes(inst.tree, n => n.type === 'button' && textOf(n) === label)[0];
    const alerts = () => findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf);

    assert.equal(findNodes(inst.tree, n => n.type === 'main')[0].props['data-release-enabled'], '0', `${tag}: SolanaLocalnetRoot enforces data-release-enabled="0"`);
    assert.ok(textOf(inst.tree).includes(SOLANA_LOCALNET_BANNER), `${tag}: renders SOLANA_LOCALNET_BANNER`);
    assert.equal(docListeners.get('visibilitychange')?.size, 1, `${tag}: registers visibilitychange listener`);

    // 1. Clicking Use selected wallet with no selection shows fixed error; parse failure in exportOnly shows fixed error!
    btnBy('Use selected wallet').props.onClick();
    inst.flush();
    assert.deepEqual(alerts(), ['Select a Wallet Standard wallet.'], `${tag}: empty wallet choice displays prompt`);
    parseShouldFail = true;
    btnBy('Export a locked backup without a wallet').props.onClick();
    await inst.waitFor(tree => textOf(tree).includes('Locked backup export is unavailable.'), 'exportOnly parse failure');
    parseShouldFail = false;

    // 2. exportOnly mode -> renders LockedBackup, hides private profile controls, Return to wallet selection disposes client!
    btnBy('Export a locked backup without a wallet').props.onClick();
    await inst.waitFor(tree => clientsCreated.length === 1 && findNodes(tree, n => n.type === 'button' && textOf(n) === 'Return to wallet selection')[0]?.props.disabled === false, 'exportOnly active and idle');
    const expClient = clientsCreated[0];
    expClient.emit(makeSnap({ profileIds: [pidA] }));
    inst.flush();
    assert.ok(textOf(inst.tree).includes(m.lockedExportTitle), `${tag}: exportOnly exposes LockedBackup`);
    assert.equal(textOf(inst.tree).includes('Create recovery profile'), false, `${tag}: exportOnly hides private controls`);
    btnBy('Return to wallet selection').props.onClick();
    inst.flush();
    assert.equal(expClient.disposed, 1, `${tag}: Return to wallet selection disposes exportOnly client`);

    // 3. Select discovered wallet -> full client mode; readBackup size/mismatch zeroization + backup.restore zeroization!
    pushWallets([{ id: 7, name: 'Solana Test Wallet', wallet: { name: 'Solana Test Wallet' } }]);
    inst.flush();
    findNodes(inst.tree, n => n.props?.id === 'solana-wallet-choice')[0].props.onChange({ target: { value: '7' } });
    inst.flush();
    btnBy('Use selected wallet').props.onClick();
    await inst.waitFor(tree => clientsCreated.length === 2 && findNodes(tree, n => n.type === 'main')[0]?.props['aria-busy'] === false, 'wallet client created and idle');
    const client = clientsCreated[1];
    client.emit(makeSnap());
    inst.flush();

    // Oversized & spoofed file.size mismatch rejected with BACKUP_TOO_LARGE & bytes zeroized!
    const backupInputEl = () => findNodes(inst.tree, n => n.type === 'input' && n.props.type === 'file')[0];
    backupInputEl().props.onChange({ target: { files: [{ size: MAX_BACKUP_BYTES + 1, async arrayBuffer() { return host.vmArrayBuffer([1]); } }] } });
    await inst.waitFor(tree => findNodes(tree, n => n.props?.role === 'alert').map(textOf).includes('BACKUP_TOO_LARGE'), 'oversized solana backup');

    const spoofedBuf = host.vmArrayBuffer([0xaa, 0xbb, 0xcc, 0xdd]);
    backupInputEl().props.onChange({ target: { files: [{ size: 2, async arrayBuffer() { return spoofedBuf; } }] } });
    await flushMacrotask();
    inst.flush();
    assert.deepEqual(alerts(), ['BACKUP_TOO_LARGE'], `${tag}: spoofed byteLength !== file.size refused as BACKUP_TOO_LARGE`);

    // Valid backup load -> backup.restore zeroizes command.bytes synchronously after request()!
    backupInputEl().props.onChange({ target: { files: [{ size: 4, async arrayBuffer() { return host.vmArrayBuffer([0x11, 0x22, 0x33, 0x44]); } }] } });
    await flushMacrotask();
    inst.flush();
    const passInputs = findNodes(inst.tree, n => n.type === 'input' && n.props.type === 'password');
    passInputs[1].props.onChange({ target: { value: 'SOURCE_PASS_123' } });
    passInputs[2].props.onChange({ target: { value: 'DEST_PASS_12345' } });
    inst.flush();
    let restoreBytesRef = null;
    client.setHandler(async cmd => {
      if (cmd.type === 'backup.restore') restoreBytesRef = cmd.bytes;
      return { ok: true, snapshot: client.api.snapshot() };
    });
    btnBy('Restore with a fresh key').props.onClick();
    await flushMacrotask();
    assert.ok(restoreBytesRef && restoreBytesRef.every(b => b === 0), `${tag}: backup.restore zeroizes submitted byte buffer`);

    // 4. Unlocked profile: proposals (available + configuration-mismatch + dropped rebuild), manualRisk 3-checkbox gate,
    // journal v1->v2 migration, recovery export ownership guard, settlement release/payout/rebuild, and review confirm/cancel!
    const makeUnlockedSnap = (extra = {}) => makeSnap({
      phase: 'ready',
      profileId: pidA,
      wallet: { address: 'SellerSol111111111111111111111111111111111', tradeId },
      tradeCapacity: { used: 2, limit: 8 },
      proposals: [
        {
          id: propId,
          binding: { tradeId, networkId: 'solana-localnet', deploymentId: 'sol-v1' },
          terms: {
            genesisHash: 'GenHash111', programId: 'Prog111', orderId: 'ord-1',
            seller: 'SellerSol111111111111111111111111111111111', buyer: 'BuyerSol1111111111111111111111111111111111',
            privateAgreementHash: randHex(rng, 64), capabilitiesHash: '0'.repeat(64),
            sellerNonce: '1', revision: '1', amountBaseUnits: '1000000000',
            acceptBeforeSeconds: '1900001000', escrowExpirySeconds: '1900009000',
          },
          escrow: 'EscrowPDA111',
          restored: true,
          bindingStatus: 'available',
          recoveryRetained: false,
          escrowConflict: false,
          state: 'absent',
          chainTimeSeconds: '1900000000',
          walletConnected: true,
          manualRiskAcknowledged: false,
          journalVersion: 1,
          intents: [{ id: 'fund-drop-1', identity: { seq: 1 }, action: 'fund', state: 'dropped', signature: null, replacementOf: null }],
        },
        {
          id: 'prop-mismatch',
          binding: { tradeId: randHex(rng, 64), networkId: 'solana-other', deploymentId: 'sol-v0' },
          terms: {
            genesisHash: 'GenOther', programId: 'ProgOther', orderId: 'ord-2',
            seller: 'S', buyer: 'B', privateAgreementHash: '0'.repeat(64), capabilitiesHash: '0'.repeat(64),
            sellerNonce: '2', revision: '1', amountBaseUnits: '500', acceptBeforeSeconds: '1', escrowExpirySeconds: '2',
          },
          escrow: null,
          restored: false,
          bindingStatus: 'configuration-mismatch',
          recoveryRetained: false,
          escrowConflict: false,
          state: 'unverified',
          chainTimeSeconds: null,
          walletConnected: false,
          manualRiskAcknowledged: false,
          journalVersion: null,
          intents: [],
        },
      ],
      trades: [{
        id: tradeId,
        role: 'seller',
        seller: 'SellerSol111111111111111111111111111111111',
        buyer: 'BuyerSol1111111111111111111111111111111111',
        amountBaseUnits: '1000000000',
        deadlineSeconds: '1900009000',
        escrow: 'EscrowPDA111',
        state: 'funded',
        paidOut: false,
        chainTimeSeconds: '1900000000',
        restored: true,
        manualRiskAcknowledged: true,
        journalVersion: 2,
        intents: [{ id: 'rel-drop-1', identity: { seq: 3 }, action: 'release', state: 'dropped', signature: null, canRebuild: true }],
        payoutBlockedBy: ['awaiting-decision'],
        rentTopUpLamports: '890880',
        canRelease: true,
        canRefund: true,
        canPayout: true,
      }],
      ...extra,
    });

    client.emit(makeUnlockedSnap());
    inst.flush();
    assert.ok(textOf(inst.tree).includes('Saved with a different local configuration'), `${tag}: configuration-mismatch proposal shows mismatch notice`);
    assert.ok(textOf(inst.tree).includes('Payout condition: awaiting-decision'), `${tag}: payoutBlockedBy rendered`);

    // manualRisk 3-checkbox gate: disabled until all 3 checked, sends exact manualRisk.acknowledge!
    const ackBtn = () => btnBy('Acknowledge settlement risks');
    const getRiskBoxes = () => findNodes(
      findNodes(inst.tree, n => n.props?.['data-manual-risk'] === 'required')[0],
      n => n.type === 'input' && n.props.type === 'checkbox',
    );
    assert.equal(ackBtn().props.disabled, true, `${tag}: manualRisk button disabled before 3 checkboxes`);
    assert.equal(getRiskBoxes().length, 3, `${tag}: manualRisk renders exactly 3 risk checkboxes`);
    getRiskBoxes()[0].props.onChange({ target: { checked: true } });
    inst.flush();
    assert.equal(ackBtn().props.disabled, true, `${tag}: 1/3 checkboxes keeps acknowledge disabled`);
    getRiskBoxes()[1].props.onChange({ target: { checked: true } });
    inst.flush();
    assert.equal(ackBtn().props.disabled, true, `${tag}: 2/3 checkboxes keeps acknowledge disabled`);
    getRiskBoxes()[2].props.onChange({ target: { checked: true } });
    inst.flush();
    assert.equal(ackBtn().props.disabled, false, `${tag}: 3/3 checkboxes enables Acknowledge settlement risks`);
    client.setHandler(async () => ({ ok: true, snapshot: client.api.snapshot() }));
    ackBtn().props.onClick();
    await flushMacrotask();
    assert.deepEqual(plain(client.sent.at(-1)), {
      type: 'manualRisk.acknowledge',
      acknowledgement: {
        termsHash: tradeId, role: 'seller', disclosureVersion: 'manual-v1',
        sellerWithholdingAcknowledged: true, railReversibilityAcknowledged: true, deadlineRiskAcknowledged: true,
      },
    }, `${tag}: manualRisk.acknowledge forwards exact disclosure payload`);

    // Proposal with manualRiskAcknowledged=true & dropped unreplaced fund intent: Review funding disabled, rebuild button sends rebuildOf!
    client.emit(makeUnlockedSnap({
      proposals: [{ ...makeUnlockedSnap().proposals[0], manualRiskAcknowledged: true }],
    }));
    inst.flush();
    assert.equal(btnBy('Review funding').props.disabled, true, `${tag}: unreplaced dropped fund intent disables Review funding`);
    btnBy('Review new funding after this definitive drop').props.onClick();
    await flushMacrotask();
    assert.deepEqual(plain(client.sent.at(-1)), {
      type: 'funding.prepare', proposalId: propId, rebuildOf: { seq: 1 },
    }, `${tag}: dropped proposal rebuild forwards intent.identity as rebuildOf`);

    // Journal v1 -> v2 migrationReview blocks other actions (`blocked = busy || !!migration`) and routes confirm/cancel!
    client.emit(makeUnlockedSnap({
      migrationReview: {
        id: 'mig-1', expiresAtMs: 1_900_005_000_000,
        binding: { tradeId, networkId: 'solana-localnet', deploymentId: 'sol-v1' },
        revision: 4, recordCount: 7, fromVersion: 1, toVersion: 2, requiresUpgradedReader: true,
      },
    }));
    inst.flush();
    assert.equal(btnBy('Refresh finalized state').props.disabled, true, `${tag}: active migrationReview blocks Refresh`);
    btnBy('Confirm journal upgrade').props.onClick();
    await flushMacrotask();
    assert.deepEqual(plain(client.sent.at(-1)), { type: 'journal.migration.confirm', reviewId: 'mig-1' }, `${tag}: Confirm journal upgrade sends migration.confirm`);

    // Trade settlement: seller fiat-received checkbox gates Review release & dropped release rebuild; maxRentTopUpLamports passed on payout!
    client.emit(makeUnlockedSnap({ migrationReview: null }));
    inst.flush();
    assert.equal(btnBy('Review release').props.disabled, true, `${tag}: Review release disabled until fiat received checked`);
    assert.equal(btnBy('Review a new release after this definitive drop').props.disabled, true, `${tag}: release rebuild also gated by fiat received`);
    const tradeSec = findNodes(inst.tree, n => n.props?.['data-trade-id'] === tradeId)[0];
    findNodes(tradeSec, n => n.type === 'input' && n.props.type === 'checkbox')[0].props.onChange({ target: { checked: true } });
    findNodes(tradeSec, n => n.type === 'input' && n.props.inputMode === 'numeric')[0].props.onChange({ target: { value: '890880' } });
    inst.flush();
    btnBy('Review separate payout').props.onClick();
    await flushMacrotask();
    assert.deepEqual(plain(client.sent.at(-1)), {
      type: 'review.prepare', tradeId, action: 'payout', maxRentTopUpLamports: '890880',
    }, `${tag}: payout review forwards maxRentTopUpLamports`);
    // Changing wallet scope resets received!
    const tradeSec2 = findNodes(inst.tree, n => n.props?.['data-trade-id'] === tradeId)[0];
    findNodes(tradeSec2, n => n.type === 'input' && n.props.type === 'checkbox')[0].props.onChange({ target: { checked: true } });
    inst.flush();
    assert.equal(btnBy('Review release').props.disabled, false, `${tag}: checking received enables Review release`);
    client.emit(makeUnlockedSnap({ wallet: { address: 'DifferentSol222', tradeId } }));
    inst.flush();
    assert.equal(btnBy('Review release').props.disabled, true, `${tag}: wallet scope change resets received checkbox`);

    // recovery.export downloads ONLY when profileId matches; profile mismatch during export skips download!
    client.setHandler(async () => ({ ok: true, snapshot: client.api.snapshot(), recoveryJson: '{"v":1}' }));
    btnBy('Export public recovery JSON').props.onClick();
    await inst.waitFor(() => downloads.length === 1, 'solana recovery.export download');
    assert.equal(downloads[0].download, `solana-escrow-${tradeId}.recovery.json`, `${tag}: recovery.export downloads exact trade filename`);
    const [[revId, revEntry]] = [...timeouts.entries()];
    assert.equal(revEntry.ms, 1000, `${tag}: download schedules 1000ms revokeObjectURL timer`);
    timeouts.delete(revId);
    revEntry.fn();
    assert.equal(revokedUrls.length, 1, `${tag}: revocation timer revokes created object URL`);

    // MANUAL_RISK_CONFLICT & MANUAL_RISK_REQUIRED error copy!
    client.emit(makeUnlockedSnap({ error: 'MANUAL_RISK_CONFLICT' }));
    inst.flush();
    assert.ok(alerts()[0].includes('An incompatible local record prevents acknowledgement'), `${tag}: MANUAL_RISK_CONFLICT renders guidance copy`);
    client.emit(makeUnlockedSnap({ error: 'MANUAL_RISK_REQUIRED' }));
    inst.flush();
    assert.ok(alerts()[0].includes('Acknowledge the settlement risks for these terms before connecting a wallet.'), `${tag}: MANUAL_RISK_REQUIRED renders guidance copy`);

    // Interrupt concurrency: review.cancel interrupts in-flight refresh; late refresh error ignored!
    client.emit(makeUnlockedSnap({
      error: null,
      review: {
        id: 'srev-1', action: 'refund', expiresAtMs: 1_900_005_000_000, monotonicExpiresAtMs: 1_900_005_000_000,
        fields: [{ label: 'Action', value: 'refund' }],
        walletRequest: { method: 'signTransaction', account: 'A', chain: 'solana:localnet', transaction: 'tx' },
      },
    }));
    inst.flush();
    const pendingRef = host.vmDeferred();
    client.setHandler(cmd => (cmd.type === 'refresh' ? pendingRef.promise : Promise.resolve({ ok: true, snapshot: makeUnlockedSnap() })));
    try {
      btnBy('Refresh finalized state').props.onClick();
      inst.flush();
      btnBy('Cancel transaction review').props.onClick(); // interrupts=true!
      await inst.waitFor(() => client.sent.at(-1).type === 'review.cancel', 'review.cancel interrupt');
      pendingRef.resolve({ ok: false, code: 'LATE_ERR', snapshot: client.api.snapshot() });
      await pendingRef.promise;
      await flushMacrotask();
      inst.flush();
    } finally {
      pendingRef.resolve({ ok: true, snapshot: client.api.snapshot() });
    }
    assert.deepEqual(alerts(), [], `${tag}: superseded refresh error ignored after review.cancel interrupt`);

    // visibilitychange hidden triggers profile.lock; unmount stops discovery, removes listener, and disposes client!
    host.env.document.hidden = true;
    for (const fn of [...docListeners.get('visibilitychange')]) fn();
    await flushMacrotask();
    assert.equal(client.sent.at(-1).type, 'profile.lock', `${tag}: document.hidden sends profile.lock`);

    inst.unmount();
    assert.equal(stopDiscoveryCalls, 1, `${tag}: unmount stops Solana wallet discovery`);
    assert.equal(docListeners.get('visibilitychange')?.size, 0, `${tag}: unmount removes visibilitychange listener`);
    assert.equal(client.disposed, 1, `${tag}: unmount disposes Solana client once`);
  } finally {
    host.disposeAll();
  }
});
