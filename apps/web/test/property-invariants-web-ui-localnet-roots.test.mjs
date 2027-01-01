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
  '../src/testnet/sepolia-source.ts': 'export const sepoliaRegistrySource = (...args) => globalThis.__offlineDeps.sepoliaRegistrySource(...args);',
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
  offlineRootTestnetNullCode,
  offlineRootTestnetPinnedCode,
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
  compileUiModule('../src/OfflineRoot.tsx', 'OfflineRootTestnetNull', {
    define: {
      __P2P_SYNTHETIC_DEMO__: 'false',
      __P2P_TESTNET__: 'true',
      __P2P_TESTNET_TRUST__: JSON.stringify('{"trust":"sepolia-null"}'),
      __P2P_TESTNET_LOCAL_PROOF_KEY_ID__: 'null',
    },
    virtuals: OFFLINE_ROOT_VIRTUALS,
  }),
  compileUiModule('../src/OfflineRoot.tsx', 'OfflineRootTestnetPinned', {
    define: {
      __P2P_SYNTHETIC_DEMO__: 'false',
      __P2P_TESTNET__: 'true',
      __P2P_TESTNET_TRUST__: JSON.stringify('{"trust":"sepolia-pinned"}'),
      __P2P_TESTNET_LOCAL_PROOF_KEY_ID__: JSON.stringify('local-proof-key-1'),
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
    `${code}\n;globalThis.__vmArrayBuffer = arr => new Uint8Array(arr).buffer;\n` +
    `globalThis.__vmUint8Array = arr => new Uint8Array(arr);\n` +
    `globalThis.__vmClone = json => JSON.parse(json);\n` +
    `globalThis.__vmDeferred = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); promise.catch(() => {}); return { promise, resolve, reject }; };`,
    env,
  );
  const exportsObj = env[bundleName];
  const vmArrayBuffer = arr => env.__vmArrayBuffer(arr);
  const vmUint8Array = arr => env.__vmUint8Array(arr);
  const vmClone = val => env.__vmClone(JSON.stringify(val));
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
    const onComponentProps = options.onComponentProps ?? null;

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
      for (const store of inst.stores) runCleanupOnce(store);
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
          onComponentProps?.(node.type.name, node.props);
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
    vmArrayBuffer,
    vmUint8Array,
    vmClone,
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
    const sepoliaCalls = [];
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
      sepoliaRegistrySource(...args) { sepoliaCalls.push(args); return () => ({ label: 'sepolia-testnet', args }); },
    };
    const windowObj = {
      addEventListener(name, fn) { if (!winListeners.has(name)) winListeners.set(name, new Set()); winListeners.get(name).add(fn); },
      removeEventListener(name, fn) { winListeners.get(name)?.delete(fn); },
    };
    return {
      winListeners, appRenders, persistenceHistory, capsObj, diagObj, tradeObj, deps, windowObj, sepoliaCalls,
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
    try {
      env1.deps.startServicesImpl = () => svcPending.promise;
      const svcObj = {
        id: 'svc-1',
        dispose() {
          svcDisposeCalls++;
          return Promise.reject(new Error('DISPOSE_ASYNC_ERR')); // swallowed by OfflineRoot.tsx:56 .catch(() => {})
        },
      };
      const inst = host1.mount('OfflineRoot', { entryModuleUrl: ENTRY_URL });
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

      // Unmount afterwards MUST NOT double-dispose owned services or dispose trade again, MUST remove both listeners & reset persistence to null!
      inst.unmount();
      assert.equal(env1.tradeDisposeCalls, 1, `${tag}: unmount never disposes trade (StrictMode invariant OfflineRoot.tsx:31)`);
      assert.equal(svcDisposeCalls, 1, `${tag}: unmount after pagehide never double-disposes services (owned retired to null)`);
      assert.equal(env1.winListeners.get('pagehide')?.size, 0, `${tag}: unmount removes both pagehide listeners`);
      assert.equal(env1.persistenceHistory.at(-1), null, `${tag}: unmount clears trade.setPersistence(null)`);
    } finally {
      svcPending.resolve({ ok: false, error: { code: 'CANCELLED' } });
    }
  } finally {
    host1.disposeAll();
  }

  // 2. Startup error ({ ok: false }), StrictMode non-disposal of trade on unmount, throw -> PROTOCOL_ERROR, late ok:true & late reject after unmount!
  const env2 = makeOfflineEnv();
  const host2 = createHookHost(offlineRootDefaultCode, 'OfflineRootDefault', {
    window: env2.windowObj,
    __offlineDeps: env2.deps,
  });
  try {
    // 2a. { ok: false, error: { code: 'STORAGE_UNAVAILABLE' } } & unmount without pagehide MUST NOT dispose trade!
    env2.setStartWithRequired(() => Promise.resolve({ ok: false, error: { code: 'STORAGE_UNAVAILABLE' } }));
    const instErr = host2.mount('OfflineRoot', { entryModuleUrl: ENTRY_URL });
    await instErr.waitFor(() => env2.appRenders.at(-1)?.starting === false, 'OfflineRoot error result');
    assert.equal(env2.appRenders.at(-1).startupError, 'STORAGE_UNAVAILABLE', `${tag}: ok:false maps error.code to startupError`);
    assert.equal(env2.appRenders.at(-1).services, null, `${tag}: ok:false leaves services null`);
    instErr.unmount();
    assert.equal(env2.tradeDisposeCalls, 0, `${tag}: effect cleanup does not dispose trade (OfflineRoot.tsx:31)`);

    // 2b. Throwing startWithRequiredApis -> 'PROTOCOL_ERROR'
    env2.setStartWithRequired(() => Promise.reject(new Error('SECRET_CRASH')));
    const instThrow = host2.mount('OfflineRoot', { entryModuleUrl: ENTRY_URL });
    await instThrow.waitFor(() => env2.appRenders.at(-1)?.starting === false, 'OfflineRoot rejected');
    assert.equal(env2.appRenders.at(-1).startupError, 'PROTOCOL_ERROR', `${tag}: thrown startup maps to fixed PROTOCOL_ERROR`);
    instThrow.unmount();

    // 2c. Unmount while startWithRequiredApis is pending -> late ok:true disposes lateSvc immediately & 0 unmountedSetStates!
    const lateStart = host2.vmDeferred();
    let lateDisposed = 0;
    let instLate;
    try {
      env2.setStartWithRequired(() => lateStart.promise);
      instLate = host2.mount('OfflineRoot', { entryModuleUrl: ENTRY_URL });
      instLate.unmount();
      lateStart.resolve({ ok: true, value: { dispose: () => { lateDisposed++; return Promise.resolve(); } } });
      await lateStart.promise;
      await flushMacrotask();
    } finally {
      lateStart.resolve({ ok: false, error: { code: 'CANCELLED' } });
    }
    assert.equal(lateDisposed, 1, `${tag}: late startup ok:true after unmount disposes service immediately (OfflineRoot.tsx:63)`);
    assert.equal(instLate.unmountedSetStates, 0, `${tag}: late startup ok:true after unmount performs 0 setState calls`);

    // 2c-ii. Unmount while startWithRequiredApis is pending -> late rejection MUST NOT call setStartupError/setStarting (OfflineRoot.tsx:66-67)!
    const lateRej = host2.vmDeferred();
    let instLateRej;
    try {
      env2.setStartWithRequired(() => lateRej.promise);
      instLateRej = host2.mount('OfflineRoot', { entryModuleUrl: ENTRY_URL });
      instLateRej.unmount();
      lateRej.reject(new Error('LATE_STARTUP_BOOM'));
      await lateRej.promise.catch(() => {});
      await flushMacrotask();
    } finally {
      lateRej.resolve({ ok: false, error: { code: 'CANCELLED' } });
    }
    assert.equal(instLateRej.unmountedSetStates, 0, `${tag}: late startup rejection after unmount performs 0 setState calls (OfflineRoot.tsx:66-67)`);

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

  // 4. Testnet compile-time branch (__P2P_TESTNET__: true) forwards exact args for null & pinned proof key IDs (H5)!
  for (const [label, code, bundleName, expectedArgs] of [
    ['null-proof-key', offlineRootTestnetNullCode, 'OfflineRootTestnetNull', ['{"trust":"sepolia-null"}', undefined, undefined, false]],
    ['pinned-proof-key', offlineRootTestnetPinnedCode, 'OfflineRootTestnetPinned', ['{"trust":"sepolia-pinned"}', undefined, 'local-proof-key-1', true]],
  ]) {
    const envTestnet = makeOfflineEnv();
    const hostTestnet = createHookHost(code, bundleName, {
      window: envTestnet.windowObj,
      __offlineDeps: envTestnet.deps,
    });
    try {
      envTestnet.setStartWithRequired(() => Promise.resolve({ ok: false, error: { code: 'UNAVAILABLE' } }));
      const instT = hostTestnet.mount('OfflineRoot', { entryModuleUrl: ENTRY_URL });
      const res = await envTestnet.capturedRegistrySource();
      assert.equal(envTestnet.sepoliaCalls.length, 1, `${tag} testnet=${label}: invokes sepoliaRegistrySource once`);
      assert.deepEqual(envTestnet.sepoliaCalls[0], expectedArgs, `${tag} testnet=${label}: forwards exact trust & local proof key arguments`);
      assert.equal(res.label, 'sepolia-testnet', `${tag} testnet=${label}: invokes returned sepolia source loader`);
      instT.unmount();
    } finally {
      hostTestnet.disposeAll();
    }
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
    assert.ok(
      html.includes(settlement.block) && html.includes(trade.amountBaseUnits) && html.includes(trade.assetId) &&
      html.includes(settlement.feeWei) && html.includes(settlement.aggregateCredit) && html.includes(settlement.observedBlock),
      `${tag} trial=${i}: renders exact block, amountBaseUnits, assetId, feeWei, aggregateCredit, and observedBlock`,
    );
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
    assert.equal(inputEl().props.maxLength, 66, `${tag}: hash input pins maxLength=66 (SettlementReceipt.tsx:19)`);
    assert.equal(inputEl().props.autoComplete, 'off', `${tag}: hash input sets autoComplete="off"`);
    assert.equal(inputEl().props.spellCheck, false, `${tag}: hash input sets spellCheck=false`);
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

    // 6. Cancel while searching sets returnFocus & suppresses late discover() resolution + rejected superseded round (H2, LocalnetWalletPicker.tsx:41,49)!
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

    // Superseded round rejecting after a new round started MUST NOT close the new round or overwrite its status (LocalnetWalletPicker.tsx:49)!
    const pendingOldRej = host.vmDeferred();
    const pendingNewKeep = host.vmDeferred();
    try {
      nextDiscoverImpl = () => pendingOldRej.promise;
      btnBy('Find wallets').props.onClick();
      inst.flush();
      btnBy('Cancel search').props.onClick();
      inst.flush();
      nextDiscoverImpl = () => pendingNewKeep.promise;
      btnBy('Find wallets').props.onClick();
      inst.flush();
      const newRound = rounds.at(-1);
      pendingOldRej.reject(new Error('STALE_REJECT'));
      await pendingOldRej.promise.catch(() => {});
      await flushMacrotask();
      inst.flush();
      assert.equal(newRound.disposed, 0, `${tag}: stale round rejection never disposes active replacement round (LocalnetWalletPicker.tsx:49)`);
      assert.equal(statusText(), 'Looking for local wallets for three seconds…', `${tag}: stale round rejection never overwrites active status`);
      pendingNewKeep.resolve({ ok: true, value: [goodChoice] });
      await inst.waitFor(tree => findNodes(tree, n => n.type === 'ol').length === 1, 'replacement round choices rendered');
    } finally {
      pendingOldRej.resolve({ ok: false });
      pendingNewKeep.resolve({ ok: false });
    }

    // Cancel while choices are displayed (!searching) immediately calls find.current.focus() (L3, LocalnetWalletPicker.tsx:74)!
    const focusBeforeResultCancel = findFocusCount;
    btnBy('Cancel search').props.onClick();
    inst.flush();
    assert.equal(findFocusCount, focusBeforeResultCancel + 1, `${tag}: Cancel search with visible choices focuses Find wallets synchronously`);
    assert.equal(statusText(), 'Wallet search cancelled.', `${tag}: Cancel search with visible choices sets cancelled status`);

    // 7. Visibility & choose() re-entrancy guards (LocalnetWalletPicker.tsx:25,42,55,59,63)!
    // 7a. visibilitychange while STILL visible MUST NOT close active round (LocalnetWalletPicker.tsx:25); hidden closes it!
    const pendingVis = host.vmDeferred();
    nextDiscoverImpl = () => pendingVis.promise;
    try {
      btnBy('Find wallets').props.onClick();
      inst.flush();
      const visRound = rounds.at(-1);
      mockDoc.visibilityState = 'visible';
      for (const fn of [...docListeners.get('visibilitychange')]) fn();
      inst.flush();
      assert.equal(visRound.disposed, 0, `${tag}: visibilitychange while visible keeps active round alive (LocalnetWalletPicker.tsx:25)`);
      mockDoc.visibilityState = 'hidden';
      for (const fn of [...docListeners.get('visibilitychange')]) fn();
      inst.flush();
      assert.equal(visRound.disposed, 1, `${tag}: visibilitychange hidden disposes active round`);
      mockDoc.visibilityState = 'visible';
      pendingVis.resolve({ ok: true, value: [goodChoice] });
      await pendingVis.promise;
      await flushMacrotask();
      inst.flush();
    } finally {
      pendingVis.resolve({ ok: false });
    }
    assert.equal(findNodes(inst.tree, n => n.type === 'ol').length, 0, `${tag}: late discover() after visibilitychange hidden renders 0 choices`);

    // 7b. Post-await hidden visibilityState WITHOUT firing visibilitychange closes round on discover() resolve (LocalnetWalletPicker.tsx:42)!
    const pendingPostHide = host.vmDeferred();
    nextDiscoverImpl = () => pendingPostHide.promise;
    try {
      btnBy('Find wallets').props.onClick();
      inst.flush();
      const postHideRound = rounds.at(-1);
      mockDoc.visibilityState = 'hidden'; // deliberately do NOT dispatch visibilitychange!
      pendingPostHide.resolve({ ok: true, value: [goodChoice] });
      await pendingPostHide.promise;
      await flushMacrotask();
      inst.flush();
      assert.equal(postHideRound.disposed, 1, `${tag}: hidden visibilityState after discover() closes and disposes round (LocalnetWalletPicker.tsx:42)`);
      assert.equal(findNodes(inst.tree, n => n.type === 'ol').length, 0, `${tag}: hidden visibilityState after discover() hides choices`);
    } finally {
      mockDoc.visibilityState = 'visible';
      pendingPostHide.resolve({ ok: false });
    }

    // 7c. choose() guards: hidden document (LocalnetWalletPicker.tsx:55), re-entrant visibilitychange inside select() (:59 & :63)!
    nextDiscoverImpl = () => Promise.resolve({ ok: true, value: [goodChoice] });
    btnBy('Find wallets').props.onClick();
    await inst.waitFor(tree => findNodes(tree, n => n.type === 'ol').length === 1, 'choices for choose guards');
    const selectedBeforeGuards = selectedEvents.length;
    mockDoc.visibilityState = 'hidden';
    findNodes(inst.tree, n => n.type === 'button' && textOf(n).startsWith('Use '))[0].props.onClick();
    assert.equal(selectedEvents.length, selectedBeforeGuards, `${tag}: choose() while hidden refuses selection (LocalnetWalletPicker.tsx:55)`);
    mockDoc.visibilityState = 'visible';

    // Re-entrant visibilitychange -> hidden inside select() clears round.current -> onSelect skipped & status stays '' (not failure copy)!
    nextSelectImpl = () => {
      mockDoc.visibilityState = 'hidden';
      for (const fn of [...docListeners.get('visibilitychange')]) fn();
      return provGood;
    };
    findNodes(inst.tree, n => n.type === 'button' && textOf(n).startsWith('Use '))[0].props.onClick();
    inst.flush();
    assert.equal(selectedEvents.length, selectedBeforeGuards, `${tag}: re-entrant hide inside select() blocks onSelect (LocalnetWalletPicker.tsx:59)`);
    assert.equal(statusText(), '', `${tag}: re-entrant round change inside select() does not overwrite status (LocalnetWalletPicker.tsx:63)`);
    mockDoc.visibilityState = 'visible';
    nextSelectImpl = () => provGood;

    // Also test select() leaving round intact while document flips hidden without event -> blocks onSelect (LocalnetWalletPicker.tsx:59)!
    nextDiscoverImpl = () => Promise.resolve({ ok: true, value: [goodChoice] });
    btnBy('Find wallets').props.onClick();
    await inst.waitFor(tree => findNodes(tree, n => n.type === 'ol').length === 1, 'choices for silent hide in select');
    nextSelectImpl = () => { mockDoc.visibilityState = 'hidden'; return provGood; };
    findNodes(inst.tree, n => n.type === 'button' && textOf(n).startsWith('Use '))[0].props.onClick();
    inst.flush();
    assert.equal(selectedEvents.length, selectedBeforeGuards, `${tag}: silent visibility flip inside select() blocks onSelect (LocalnetWalletPicker.tsx:59)`);
    mockDoc.visibilityState = 'visible';
    nextSelectImpl = () => provGood;

    // 7d. Flipping disabled -> true closes active round!
    nextDiscoverImpl = () => Promise.resolve({ ok: true, value: [goodChoice] });
    btnBy('Find wallets').props.onClick();
    await inst.waitFor(tree => findNodes(tree, n => n.type === 'ol').length === 1, 'choices before disabled flip');
    const disRound = rounds.at(-1);
    inst.rerender(propsOf(true));
    assert.equal(disRound.disposed, 1, `${tag}: disabled=true closes and disposes active round`);
    assert.equal(findNodes(inst.tree, n => n.type === 'ol').length, 0, `${tag}: disabled=true clears choices`);

    // 7e. Unmount while a discovery round is active disposes round immediately & late discover() causes 0 unmountedSetStates (LocalnetWalletPicker.tsx:27)!
    inst.rerender(propsOf(false));
    const pendingUnmount = host.vmDeferred();
    nextDiscoverImpl = () => pendingUnmount.promise;
    try {
      btnBy('Find wallets').props.onClick();
      inst.flush();
      const unmountRound = rounds.at(-1);
      assert.equal(unmountRound.disposed, 0, `${tag}: round live prior to unmount`);
      inst.unmount();
      assert.equal(unmountRound.disposed, 1, `${tag}: unmount disposes active discovery round (LocalnetWalletPicker.tsx:27)`);
      assert.equal(docListeners.get('visibilitychange')?.size, 0, `${tag}: unmount removes visibilitychange listener`);
      pendingUnmount.resolve({ ok: true, value: [goodChoice] });
      await pendingUnmount.promise;
      await flushMacrotask();
    } finally {
      pendingUnmount.resolve({ ok: false });
    }
    assert.equal(inst.unmountedSetStates, 0, `${tag}: late discover() after unmount performs 0 setState calls`);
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
            selectLockedWalletCalls++;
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
          discover: () => discoverHandler(choice),
          isCurrent: h => h.id === 'ln-w1',
          select: () => chosenProvider,
          dispose() {},
        };
      },
    },
  });
  let selectLockedWalletCalls = 0;
  let discoverHandler = choice => Promise.resolve({ ok: true, value: [choice] });
  const backupFileRefObj = { value: 'initial.json' };
  const verifyFields = {
    'verification-file': { value: '', files: [] },
    'verification-passphrase': { value: '' },
  };
  let verifyResets = 0;
  const verifyFormEl = {
    elements: { namedItem: k => verifyFields[k] ?? null },
    reset() {
      verifyResets++;
      verifyFields['verification-file'].value = '';
      verifyFields['verification-file'].files = [];
      verifyFields['verification-passphrase'].value = '';
    },
  };

  let capturedLocalVerifyProp = null;

  try {
    const inst = host.mount('LocalnetRoot', {}, {
      attachRef(el) {
        if (el.type === 'input' && el.props.id === 'localnet-backup-file') return backupFileRefObj;
        if (el.type === 'form' && el.props['aria-labelledby']?.endsWith('-title') && el.props['aria-describedby']?.endsWith('-scope')) return verifyFormEl;
        return undefined;
      },
      onComponentProps(name, props) {
        if (name === 'LocalBackupVerification') capturedLocalVerifyProp = props.verify;
      },
    });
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
    assert.equal(selectLockedWalletCalls, 1, `${tag}: selectLockedWallet invoked once`);
    assert.ok(textOf(inst.tree).includes('Localnet Test Wallet'), `${tag}: selected wallet name displayed as unverified`);
    assert.equal(findNodes(inst.tree, n => n.props?.id === 'profile-title').length, 1, `${tag}: walletAvailable=true reveals ProfileForms`);

    // M4: choosingWallet=true while picker searches disables ProfileForms & BackupPanel submits (LocalnetRoot.tsx:467,488)!
    // H3: selectWallet while pendingRef.current===true OR owner.snapshot().phase!=='locked' refuses calling selectLockedWallet (LocalnetRoot.tsx:431)!
    const pendingDisc = host.vmDeferred();
    try {
      discoverHandler = () => pendingDisc.promise;
      btnBy('Find wallets').props.onClick();
      inst.flush();
      assert.equal(btnBy('Create profile').props.disabled, true, `${tag}: choosingWallet disables ProfileForms submit (LocalnetRoot.tsx:467)`);
      assert.equal(btnBy('Restore to a fresh profile').props.disabled, true, `${tag}: choosingWallet disables BackupPanel restore (LocalnetRoot.tsx:488)`);
      pendingDisc.resolve({ ok: true, value: [{ handle: { id: 'ln-w1' }, info: { name: 'Localnet Test Wallet', rdns: 'local.test.wallet' } }] });
      await inst.waitFor(tree => findNodes(tree, n => n.type === 'button' && textOf(n).includes('Use Localnet Test Wallet')).length === 1, 'picker choices while testing selectWallet guard');
    } finally {
      discoverHandler = choice => Promise.resolve({ ok: true, value: [choice] });
      pendingDisc.resolve({ ok: false });
    }
    // Start a pending status command (pendingRef.current=true) while locked & click picker choice -> selectLockedWallet MUST NOT run!
    const pendingStatusForSel = host.vmDeferred();
    const selCallsBeforePending = selectLockedWalletCalls;
    try {
      emitSnap(makeSnapshot({ restoreUncertain: true }));
      inst.flush();
      requestHandler = () => pendingStatusForSel.promise;
      btnBy('Recheck stored profiles').props.onClick();
      inst.flush();
      const useWalletBtn = findNodes(inst.tree, n => n.type === 'button' && textOf(n).includes('Use Localnet Test Wallet'))[0];
      assert.equal(useWalletBtn, undefined, `${tag}: restoreUncertain/busy closes active wallet picker`);
      // Directly verify selectWallet guard on phase !== 'locked' without unmounting picker by mutating currentSnap.phase='ready' right before click!
      pendingStatusForSel.resolve({ ok: true, snapshot: makeSnapshot() });
      await pendingStatusForSel.promise;
      await flushMacrotask();
      emitSnap(makeSnapshot());
      inst.flush();
    } finally {
      requestHandler = async () => ({ ok: true, snapshot: currentSnap });
      pendingStatusForSel.resolve({ ok: true, snapshot: makeSnapshot() });
    }
    btnBy('Find wallets').props.onClick();
    await inst.waitFor(tree => findNodes(tree, n => n.type === 'button' && textOf(n).includes('Use Localnet Test Wallet')).length === 1, 'picker ready for phase guard');
    // Flip currentSnap.phase to 'ready' WITHOUT re-rendering unlocked yet -> LocalnetRoot.tsx:431 rejects selectWallet!
    currentSnap = makeSnapshot({ phase: 'ready' });
    findNodes(inst.tree, n => n.type === 'button' && textOf(n).includes('Use Localnet Test Wallet'))[0].props.onClick();
    inst.flush();
    assert.equal(selectLockedWalletCalls, selCallsBeforePending, `${tag}: selectWallet rejects when snapshot.phase !== 'locked' (LocalnetRoot.tsx:431)`);
    currentSnap = makeSnapshot();

    // Also test selectWallet while pendingRef.current === true (start profile.create deferred without disabling picker via stale handler)!
    btnBy('Find wallets').props.onClick();
    await inst.waitFor(tree => findNodes(tree, n => n.type === 'button' && textOf(n).includes('Use Localnet Test Wallet')).length === 1, 'picker ready for pendingRef guard');
    const capturedChooseClick = findNodes(inst.tree, n => n.type === 'button' && textOf(n).includes('Use Localnet Test Wallet'))[0].props.onClick;
    const pendingCreateForSel = host.vmDeferred();
    try {
      requestHandler = () => pendingCreateForSel.promise;
      findNodes(inst.tree, n => n.props?.id === 'localnet-create-pass')[0].props.onChange({ target: { value: 'pass-for-pending-guard' } });
      inst.flush();
      findNodes(inst.tree, n => n.type === 'form' && textOf(n).includes('Create profile'))[0].props.onSubmit({ preventDefault() {} });
      // Do NOT flush yet so round.current is still alive while pendingRef.current === true!
      capturedChooseClick();
      assert.equal(selectLockedWalletCalls, selCallsBeforePending, `${tag}: selectWallet rejects when pendingRef.current === true (LocalnetRoot.tsx:431)`);
      pendingCreateForSel.resolve({ ok: true, snapshot: currentSnap });
      await pendingCreateForSel.promise;
      await flushMacrotask();
      inst.flush();
    } finally {
      requestHandler = async () => ({ ok: true, snapshot: currentSnap });
      pendingCreateForSel.resolve({ ok: true, snapshot: currentSnap });
    }

    // ProfileForms: restoredProfileId pre-selection, select change wipes unlockPass, unlock clears unlockPass before send (M4)!
    emitSnap(makeSnapshot({ profileIds: [pidA, pidB], restoredProfileId: pidB }));
    inst.flush();
    const profSelect = () => findNodes(inst.tree, n => n.props?.id === 'localnet-profile')[0];
    const unlockPassInput = () => findNodes(inst.tree, n => n.props?.id === 'localnet-unlock-pass')[0];
    assert.equal(profSelect().props.value, pidB, `${tag}: ProfileForms pre-selects restoredProfileId when present (LocalnetRoot.tsx:50)`);
    unlockPassInput().props.onChange({ target: { value: 'SECRET_BEFORE_SWITCH' } });
    inst.flush();
    profSelect().props.onChange({ target: { value: pidA } });
    inst.flush();
    assert.equal(unlockPassInput().props.value, '', `${tag}: changing stored profile select wipes unlock passphrase (LocalnetRoot.tsx:68)`);
    unlockPassInput().props.onChange({ target: { value: 'UNLOCK_PASS_123' } });
    inst.flush();
    findNodes(inst.tree, n => n.type === 'form' && textOf(n).includes('Unlock profile'))[0].props.onSubmit({ preventDefault() {} });
    inst.flush();
    assert.equal(unlockPassInput().props.value, '', `${tag}: unlock clears passphrase synchronously`);
    assert.deepEqual(plain(sentCommands.at(-1)), { type: 'profile.unlock', profileId: pidA, passphrase: 'UNLOCK_PASS_123' }, `${tag}: profile.unlock dispatched with selected profile`);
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

    // C5: BackupPanel.restore — empty size=0, oversized > MAX_BACKUP_BYTES, arrayBuffer() reject, valid restore + byte zeroization + fileInput ref clear, AND mid-read visibilitychange current() abort!
    const backupFileInput = () => findNodes(inst.tree, n => n.props?.id === 'localnet-backup-file')[0];
    const restoreForm = () => findNodes(inst.tree, n => n.type === 'form' && textOf(n).includes('Restore to a fresh profile'))[0];
    for (const [label, size] of [['empty-0', 0], ['oversized', MAX_BACKUP_BYTES + 1]]) {
      backupFileInput().props.onChange({ target: { files: [{ size, async arrayBuffer() { return host.vmArrayBuffer([1]); } }] } });
      inst.flush();
      restoreForm().props.onSubmit({ preventDefault() {} });
      await inst.waitFor(tree => textOf(tree).includes('no larger than 12 MiB'), `restore size refusal ${label}`);
      assert.ok(textOf(inst.tree).includes('no larger than 12 MiB'), `${tag} case=${label}: invalid backup size refused before read`);
    }

    // arrayBuffer() rejection inside send() thunk -> caught by LocalnetRoot.send() as SERVICE_UNAVAILABLE without dispatching backup.restore!
    const restoresBeforeReadFail = sentCommands.filter(c => c.type === 'backup.restore').length;
    backupFileRefObj.value = 'corrupt.json';
    backupFileInput().props.onChange({ target: { files: [{ size: 4, arrayBuffer: () => Promise.reject(new Error('READ_FAIL')) }] } });
    findNodes(inst.tree, n => n.props?.id === 'localnet-source-pass')[0].props.onChange({ target: { value: 'SRC_PASS' } });
    findNodes(inst.tree, n => n.props?.id === 'localnet-restore-pass')[0].props.onChange({ target: { value: 'DST_PASS_12345' } });
    inst.flush();
    restoreForm().props.onSubmit({ preventDefault() {} });
    await inst.waitFor(tree => findNodes(tree, n => n.props?.role === 'alert').map(textOf).some(s => s.includes('SERVICE_UNAVAILABLE')), 'backup read failure');
    assert.equal(sentCommands.filter(c => c.type === 'backup.restore').length, restoresBeforeReadFail, `${tag}: failed backup arrayBuffer() never dispatches backup.restore`);
    assert.equal(backupFileRefObj.value, '', `${tag}: BackupPanel.restore clears fileInput.current.value synchronously`);
    assert.equal(findNodes(inst.tree, n => n.props?.id === 'localnet-source-pass')[0].props.value, '', `${tag}: restore clears sourcePass synchronously`);
    assert.equal(findNodes(inst.tree, n => n.props?.id === 'localnet-restore-pass')[0].props.value, '', `${tag}: restore clears destinationPass synchronously`);

    // Valid BackupPanel.restore dispatches backup.restore and runLocalnetUiCommand zeroizes bytes!
    let localnetRestoreBytes = null;
    requestHandler = async cmd => {
      if (cmd.type === 'backup.restore') localnetRestoreBytes = cmd.bytes;
      return { ok: true, snapshot: currentSnap };
    };
    backupFileInput().props.onChange({ target: { files: [{ size: 4, async arrayBuffer() { return host.vmArrayBuffer([0x10, 0x20, 0x30, 0x40]); } }] } });
    findNodes(inst.tree, n => n.props?.id === 'localnet-source-pass')[0].props.onChange({ target: { value: 'SRC_OK' } });
    findNodes(inst.tree, n => n.props?.id === 'localnet-restore-pass')[0].props.onChange({ target: { value: 'DST_OK_123456' } });
    inst.flush();
    restoreForm().props.onSubmit({ preventDefault() {} });
    await inst.waitFor(() => localnetRestoreBytes !== null, 'localnet backup.restore sent');
    await flushMacrotask();
    assert.ok(localnetRestoreBytes.every(b => b === 0), `${tag}: runLocalnetUiCommand zeroizes backup.restore byte buffer (C5)`);

    // Mid-read visibilitychange -> hidden while selected.arrayBuffer() is pending invalidates LocalnetRoot.tsx:408 current() so backup.restore is NEVER sent!
    const pendingMidRead = host.vmDeferred();
    const midReadBuf = host.vmArrayBuffer([0xaa, 0xbb, 0xcc]);
    const restoreCountBeforeMidRead = sentCommands.filter(c => c.type === 'backup.restore').length;
    try {
      requestHandler = async () => ({ ok: true, snapshot: makeSnapshot() });
      backupFileInput().props.onChange({ target: { files: [{ size: 3, arrayBuffer: () => pendingMidRead.promise }] } });
      findNodes(inst.tree, n => n.props?.id === 'localnet-source-pass')[0].props.onChange({ target: { value: 'SRC_RACE' } });
      findNodes(inst.tree, n => n.props?.id === 'localnet-restore-pass')[0].props.onChange({ target: { value: 'DST_RACE_1234' } });
      inst.flush();
      restoreForm().props.onSubmit({ preventDefault() {} });
      inst.flush();
      host.env.document.visibilityState = 'hidden';
      for (const fn of [...docListeners.get('visibilitychange')]) fn();
      await flushMacrotask();
      host.env.document.visibilityState = 'visible';
      pendingMidRead.resolve(midReadBuf);
      await pendingMidRead.promise;
      await flushMacrotask();
      inst.flush();
    } finally {
      host.env.document.visibilityState = 'visible';
      pendingMidRead.resolve(host.vmArrayBuffer([1]));
    }
    assert.equal(sentCommands.filter(c => c.type === 'backup.restore').length, restoreCountBeforeMidRead, `${tag}: mid-read visibilitychange vetoes backup.restore via current() (LocalnetRoot.tsx:408, C5)`);
    assert.ok(new Uint8Array(midReadBuf).every(b => b === 0), `${tag}: vetoed mid-read backup bytes zeroized`);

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

    // H3: Backup export downloads ONLY when backupAuthentication === 'not-checked' (LocalnetRoot.tsx:88)!
    for (const [label, authVal] of [['verified', 'verified'], ['missing', undefined]]) {
      requestHandler = async () => ({ ok: true, snapshot: currentSnap, backupBytes: host.vmUint8Array([1, 2, 3]), backupAuthentication: authVal });
      btnBy('Download unchecked encrypted backup').props.onClick();
      await flushMacrotask();
      assert.equal(downloads.length, 0, `${tag} auth=${label}: backup.export refuses download unless backupAuthentication==='not-checked' (LocalnetRoot.tsx:88)`);
    }
    requestHandler = async () => ({ ok: true, snapshot: currentSnap, backupBytes: host.vmUint8Array([1, 2, 3]), backupAuthentication: 'not-checked' });
    btnBy('Download unchecked encrypted backup').props.onClick();
    await inst.waitFor(() => downloads.length === 1, 'backup download');
    assert.equal(downloads[0].download, 'p2p-offramp-profile.backup.json', `${tag}: backup.export downloads encrypted backup`);

    // C2: LocalBackupVerification -> verifyBackup ownership guards (LocalnetRoot.tsx:412,422,424) + byte zeroization!
    const validReceipt = Object.assign(Object.create(null), {
      profileId: pidA,
      revision: 3,
      scope: 'complete-profile-v1',
      envelopeSha256: randHex(rng, 64),
      backupSha256: randHex(rng, 64),
    });
    const localVerifyForm = () => findNodes(inst.tree, n => n.type === 'form' && n.props['aria-labelledby']?.endsWith('-title') && n.props['aria-describedby']?.endsWith('-scope'))[0];
    const submitLocalVerify = (bytesArr, pass = 'VERIFY_PASS_1') => {
      verifyFields['verification-file'].value = 'b.json';
      verifyFields['verification-file'].files = [{ size: bytesArr.length, async arrayBuffer() { return host.vmArrayBuffer(bytesArr); } }];
      verifyFields['verification-passphrase'].value = pass;
      localVerifyForm().props.onSubmit({ preventDefault() {}, currentTarget: verifyFormEl });
    };
    // (a) Unlocked backup.verify ok:true renders receipt & zeroizes bytes!
    let verifyBytesRef = null;
    requestHandler = async cmd => {
      if (cmd.type === 'backup.verify') {
        verifyBytesRef = cmd.bytes;
        return { ok: true, snapshot: currentSnap, backupVerification: validReceipt };
      }
      return { ok: true, snapshot: currentSnap };
    };
    submitLocalVerify([0xde, 0xad, 0xbe]);
    await inst.waitFor(tree => textOf(tree).includes(validReceipt.backupSha256), 'LocalnetRoot backup.verify receipt');
    assert.ok(textOf(inst.tree).includes(m.backupVerified(pidA, 3)), `${tag}: LocalnetRoot backup.verify renders verified revision summary`);
    assert.ok(verifyBytesRef && verifyBytesRef.every(b => b === 0), `${tag}: LocalnetRoot backup.verify zeroizes bytes`);
    assert.ok(verifyResets >= 1, `${tag}: LocalBackupVerification resets form`);

    // (b) Unlocked backup.verify ok:false suppresses top-level LocalnetRoot alert (LocalnetRoot.tsx:412), while locked snapshot.profileId=null sets top-level alert!
    requestHandler = async () => ({ ok: false, code: 'AUTHENTICATION_FAILED', snapshot: currentSnap });
    submitLocalVerify([1, 2, 3]);
    await inst.waitFor(tree => textOf(tree).includes(m.errors.AUTHENTICATION_FAILED), 'LocalBackupVerification local error');
    assert.equal(textOf(inst.tree).includes('The operation was refused: AUTHENTICATION_FAILED'), false, `${tag}: unlocked backup.verify failure suppressed from LocalnetRoot top-level error (LocalnetRoot.tsx:412)`);

    requestHandler = async () => ({ ok: false, code: 'AUTHENTICATION_FAILED', snapshot: makeSnapshot() });
    submitLocalVerify([1, 2, 3]);
    await inst.waitFor(tree => textOf(tree).includes('The operation was refused: AUTHENTICATION_FAILED'), 'locked backup.verify root error');
    // Clear top-level error with a clean refresh!
    requestHandler = async () => ({ ok: true, snapshot: currentSnap });
    btnBy('Refresh chain and messages').props.onClick();
    await flushMacrotask();
    inst.flush();

    // (c) Pre-send ownership mismatches (LocalnetRoot.tsx:422): both owner.snapshot().profileId !== command.profileId AND verificationProfile !== command.profileId!
    const verifyCountBeforeMismatch = sentCommands.filter(c => c.type === 'backup.verify').length;
    const savedUnlockedSnap = currentSnap;
    currentSnap = { ...savedUnlockedSnap, profileId: pidB }; // mutate snapshot without re-rendering pidA form!
    submitLocalVerify([4, 5, 6]);
    await inst.waitFor(tree => textOf(tree).includes(m.errors.PROTOCOL_ERROR), 'pre-send verify ownership mismatch');
    assert.equal(sentCommands.filter(c => c.type === 'backup.verify').length, verifyCountBeforeMismatch, `${tag}: pre-send owner.snapshot profile mismatch blocks backup.verify dispatch (LocalnetRoot.tsx:422)`);
    // M1: isolate verificationProfile !== command.profileId (owner.snapshot().profileId === command.profileId === pidB while verificationProfile === pidA)!
    const verProfMismatchRes = await capturedLocalVerifyProp({ type: 'backup.verify', profileId: pidB, bytes: host.vmUint8Array([1]), passphrase: 'p' });
    assert.equal(verProfMismatchRes, null, `${tag}: verificationProfile !== command.profileId returns null (LocalnetRoot.tsx:422, M1)`);
    assert.equal(sentCommands.filter(c => c.type === 'backup.verify').length, verifyCountBeforeMismatch, `${tag}: verificationProfile !== command.profileId blocks backup.verify dispatch (LocalnetRoot.tsx:422, M1)`);
    currentSnap = savedUnlockedSnap;

    // (d) Post-await ownership mismatch (profileId flips while backup.verify is pending) returns null instead of receipt (LocalnetRoot.tsx:424)!
    // Call capturedLocalVerifyProp directly so asserting === null directly kills deleting LocalnetRoot.tsx:424 without key-remount masking.
    const pendingVerifyPost = host.vmDeferred();
    const verifyDispatched = Promise.withResolvers();
    const postVerifyBytes = host.vmUint8Array([7, 8, 9]);
    let postVerifyReturn = 'UNSET';
    try {
      requestHandler = cmd => {
        if (cmd.type === 'backup.verify') {
          verifyDispatched.resolve(cmd);
          return pendingVerifyPost.promise;
        }
        return Promise.resolve({ ok: true, snapshot: currentSnap });
      };
      const verifyPromise = capturedLocalVerifyProp({ type: 'backup.verify', profileId: pidA, bytes: postVerifyBytes, passphrase: 'p' });
      await verifyDispatched.promise;
      assert.equal(sentCommands.filter(c => c.type === 'backup.verify').length, verifyCountBeforeMismatch + 1, `${tag}: post-await verify dispatched once`);
      currentSnap = { ...savedUnlockedSnap, profileId: pidB };
      pendingVerifyPost.resolve({ ok: true, snapshot: savedUnlockedSnap, backupVerification: validReceipt });
      postVerifyReturn = await verifyPromise;
      await flushMacrotask();
      inst.flush();
    } finally {
      requestHandler = async () => ({ ok: true, snapshot: savedUnlockedSnap });
      pendingVerifyPost.resolve({ ok: false, code: 'CANCELLED', snapshot: savedUnlockedSnap });
      emitSnap(savedUnlockedSnap);
      inst.flush();
    }
    assert.equal(postVerifyReturn, null, `${tag}: post-await profile mismatch makes verifyBackup return null instead of receipt (LocalnetRoot.tsx:424)`);
    assert.ok(postVerifyBytes.every(b => b === 0), `${tag}: post-await verifyBackup bytes zeroized`);
    assert.equal(textOf(inst.tree).includes(validReceipt.backupSha256), false, `${tag}: post-await profile mismatch never renders receipt (LocalnetRoot.tsx:424)`);

    // M1 & M2: Market filters exact-transfer assets, checks maxLength (78/3), withdraw status, and exact Market expiry timer fired WITHOUT advancing fakeNowMs!
    const assetOpts = findNodes(inst.tree, n => n.type === 'select' && n.props.id === 'localnet-asset')[0];
    assert.deepEqual(findNodes(assetOpts, n => n.type === 'option').map(o => o.props.value), ['eth-native', 'usdc-exact'], `${tag}: Market excludes fee-on-transfer and unsupported assets`);
    assert.equal(findNodes(inst.tree, n => n.props?.id === 'localnet-amount')[0].props.maxLength, 78, `${tag}: Market amount input maxLength=78`);
    assert.equal(findNodes(inst.tree, n => n.props?.id === 'localnet-currency')[0].props.maxLength, 3, `${tag}: Market currency input maxLength=3`);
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
    emitSnap(makeUnlockedSnap());
    inst.flush();
    assert.equal(textOf(inst.tree).includes('The relay accepted the withdrawal request'), false, `${tag}: reappearing ad clears withdrawnKey notice`);
    const expectedMarketDelay = Number(adExpiresSec) * 1000 - fakeNowMs;
    const marketTimerEntry = [...timeouts.entries()].find(([, entry]) => entry.ms === expectedMarketDelay);
    assert.ok(marketTimerEntry, `${tag}: Market schedules exact nextExpiry - Date.now() timeout (${expectedMarketDelay}ms)`);
    // Fire Market timer WITHOUT advancing fakeNowMs so retirement strictly depends on setExpiredThrough(nextExpiry) (M1, LocalnetRoot.tsx:143)!
    timeouts.delete(marketTimerEntry[0]);
    marketTimerEntry[1].fn();
    inst.flush();
    assert.ok(textOf(inst.tree).includes('No current verified offers.'), `${tag}: Market expiry timer locally retires expired offers via expiredThrough without advancing Date.now()`);

    // M2 & OfferForm isolation: maxLength(30/4000) + changing buyerAddress remounts OfferForm clearing draft!
    const fiatInput = () => findNodes(inst.tree, n => n.props?.id === 'localnet-fiat')[0];
    const payArea = () => findNodes(inst.tree, n => n.props?.id === 'localnet-payment')[0];
    assert.equal(fiatInput().props.maxLength, 30, `${tag}: OfferForm fiat input maxLength=30`);
    assert.equal(payArea().props.maxLength, 4000, `${tag}: OfferForm payment textarea maxLength=4000`);
    payArea().props.onChange({ target: { value: 'PRIVATE_IBAN_SECRET' } });
    inst.flush();
    assert.equal(payArea().props.value, 'PRIVATE_IBAN_SECRET', `${tag}: OfferForm holds typed payment instructions`);
    emitSnap(makeUnlockedSnap({
      sessions: [
        { id: 'sess-seller-1', role: 'seller', state: 'taken', selected: true, endId: 'end-1', buyerAddress: `0x${randHex(rng, 40)}`, tradeId: null },
        { id: 'sess-buyer-2', role: 'buyer', state: 'offered', selected: false, endId: 'end-2', buyerAddress: buyerAddr, tradeId },
      ],
    }));
    inst.flush();
    assert.equal(payArea().props.value, '', `${tag}: changing buyerAddress remounts OfferForm clearing private draft`);

    // M4: Sessions select/accept/reject/cancel + cancelled status copy!
    requestHandler = async () => ({ ok: true, snapshot: currentSnap });
    findNodes(inst.tree, n => n.props?.['data-session-key'] === 'sess-buyer-2')[0].props.onClick();
    await flushMacrotask();
    assert.deepEqual(plain(sentCommands.at(-1)), { type: 'session.select', sessionId: 'sess-buyer-2' }, `${tag}: clicking session dispatches session.select`);
    emitSnap(makeUnlockedSnap({
      sessions: [{ id: 'sess-buyer-2', role: 'buyer', state: 'offered', selected: true, endId: 'end-2', buyerAddress: buyerAddr, tradeId }],
    }));
    inst.flush();
    btnBy('Review terms to accept').props.onClick();
    await flushMacrotask();
    assert.deepEqual(plain(sentCommands.at(-1)), { type: 'review.prepare', action: 'accept', sessionId: 'sess-buyer-2' }, `${tag}: buyer accept dispatches review.prepare`);
    btnBy('Reject these terms').props.onClick();
    await flushMacrotask();
    assert.deepEqual(plain(sentCommands.at(-1)), { type: 'session.reject', sessionId: 'sess-buyer-2', endId: 'end-2', tradeId }, `${tag}: Reject dispatches session.reject`);
    btnBy('Cancel negotiation').props.onClick();
    await flushMacrotask();
    assert.deepEqual(plain(sentCommands.at(-1)), { type: 'session.cancel', sessionId: 'sess-buyer-2', endId: 'end-2', tradeId }, `${tag}: Cancel dispatches session.cancel`);
    emitSnap(makeUnlockedSnap({
      sessions: [{ id: 'sess-buyer-2', role: 'buyer', state: 'cancelled', selected: true, endId: null, buyerAddress: buyerAddr, tradeId }],
    }));
    inst.flush();
    assert.ok(textOf(inst.tree).includes('Negotiation cancelled.'), `${tag}: cancelled session displays status copy`);

    // Trade: resumption banner, fiatReceived checkbox gating release + prepare('release') reset (M4), chat.send/chatUnavailable (M4), SettlementReceipt -> receipt.check (M4), ApprovalRecovery!
    emitSnap(makeUnlockedSnap());
    inst.flush();
    assert.ok(textOf(inst.tree).includes('This backup has no complete bilateral acceptance proof'), `${tag}: restored unavailable resumption message rendered`);
    assert.ok(textOf(inst.tree).includes('Token allowance could not be checked'), `${tag}: tokenReadError status rendered`);
    assert.equal(btnBy('Review allowance reset').props.disabled, false, `${tag}: nextAmountBaseUnits=0 shows Review allowance reset`);
    assert.equal(btnBy('Review release').props.disabled, true, `${tag}: Review release disabled until fiatReceived checked`);
    const fiatCheck = () => findNodes(inst.tree, n => n.type === 'input' && n.props.type === 'checkbox')[0];
    fiatCheck().props.onChange({ target: { checked: true } });
    inst.flush();
    assert.equal(btnBy('Review release').props.disabled, false, `${tag}: checking fiatReceived enables Review release`);
    // Clicking Review release forwards fiatReceiptConfirmed: true AND resets fiatReceived to false!
    btnBy('Review release').props.onClick();
    await flushMacrotask();
    inst.flush();
    assert.deepEqual(plain(sentCommands.at(-1)), { type: 'review.prepare', action: 'release', tradeId, fiatReceiptConfirmed: true }, `${tag}: prepare('release') sends fiatReceiptConfirmed:true`);
    assert.equal(btnBy('Review release').props.disabled, true, `${tag}: prepare('release') resets fiatReceived checkbox to false`);
    // Re-check fiatReceived, then flip canRelease to false -> useEffect resets fiatReceived to false!
    fiatCheck().props.onChange({ target: { checked: true } });
    inst.flush();
    emitSnap(makeUnlockedSnap({ trades: [{ ...currentSnap.trades[0], canRelease: false }] }));
    inst.flush();
    emitSnap(makeUnlockedSnap({ trades: [{ ...currentSnap.trades[0], canRelease: true }] }));
    inst.flush();
    assert.equal(btnBy('Review release').props.disabled, true, `${tag}: canRelease invalidation resets fiatReceived to false`);

    // M2 & M4: Trade chat textarea maxLength=4000, chat.send clears text, chatUnavailable hides chat form!
    const chatBox = () => findNodes(inst.tree, n => n.props?.id === `chat-${tradeId}`)[0];
    assert.equal(chatBox().props.maxLength, 4000, `${tag}: Trade chat textarea maxLength=4000`);
    chatBox().props.onChange({ target: { value: 'Hi counterparty' } });
    inst.flush();
    findNodes(inst.tree, n => n.type === 'form' && textOf(n).includes('Send encrypted message'))[0].props.onSubmit({ preventDefault() {} });
    await flushMacrotask();
    inst.flush();
    assert.equal(chatBox().props.value, '', `${tag}: chat.send clears text input`);
    assert.deepEqual(plain(sentCommands.at(-1)), { type: 'chat.send', tradeId, text: 'Hi counterparty' }, `${tag}: chat.send dispatched`);
    emitSnap(makeUnlockedSnap({ trades: [{ ...currentSnap.trades[0], chatUnavailable: true }] }));
    inst.flush();
    assert.ok(textOf(inst.tree).includes('Encrypted chat history is unavailable.'), `${tag}: chatUnavailable renders status notice`);
    assert.equal(chatBox(), undefined, `${tag}: chatUnavailable hides chat form`);

    // M4: TradeList -> SettlementReceipt -> receipt.check wiring on released trade!
    const releaseTxHash = `0x${randHex(rng, 64)}`;
    emitSnap(makeUnlockedSnap({
      trades: [{
        ...makeUnlockedSnap().trades[0],
        peerAcceptance: 'both-verified',
        chainState: 'released',
        intents: host.vmClone([{ id: 'rel-fin', action: 'release', state: 'finalized', hash: releaseTxHash }]),
      }],
    }));
    inst.flush();
    const receiptForm = findNodes(inst.tree, n => n.type === 'form' && textOf(n).includes(t.receiptCheck))[0];
    assert.ok(receiptForm, `${tag}: released trade renders SettlementReceipt form`);
    receiptForm.props.onSubmit({ preventDefault() {} });
    await flushMacrotask();
    assert.deepEqual(plain(sentCommands.at(-1)), { type: 'receipt.check', tradeId, hash: releaseTxHash }, `${tag}: SettlementReceipt form dispatches receipt.check`);

    // ApprovalRecovery: rejects 67-char hash & uppercase 0X, accepts exact 66-char mixed-case 0x hash lowercasing & verifying!
    emitSnap(makeUnlockedSnap());
    inst.flush();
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

    // C3: ReviewActions — ALL manualRisk version/role/null guards + positive accept/fund + live Date.now() >= expiresAtMs guard!
    const reviewExpires = fakeNowMs + 5000;
    const confirmBtn = () => findNodes(inst.tree, n => n.props?.['data-testid'] === 'review-confirm')[0];
    const checkRiskBox = () => {
      const sec = findNodes(inst.tree, n => n.type === 'section' && n.props['aria-labelledby'] === 'manual-risk-title')[0];
      if (sec) findNodes(sec, n => n.type === 'input' && n.props.type === 'checkbox')[0].props.onChange({ target: { checked: true } });
    };
    for (const [label, revObj] of [
      ['bad-version', { id: 'rev-bad-v', action: 'offer', manualRisk: { termsHash: tradeId, role: 'seller', disclosureVersion: 'manual-v2' } }],
      ['offer-buyer-mismatch', { id: 'rev-bad-r1', action: 'offer', manualRisk: { termsHash: tradeId, role: 'buyer', disclosureVersion: 'manual-v1' } }],
      ['accept-seller-mismatch', { id: 'rev-bad-r2', action: 'accept', manualRisk: { termsHash: tradeId, role: 'seller', disclosureVersion: 'manual-v1' } }],
      ['offer-null-risk', { id: 'rev-null-1', action: 'offer', manualRisk: null }],
      ['accept-null-risk', { id: 'rev-null-2', action: 'accept', manualRisk: null }],
    ]) {
      emitSnap(makeUnlockedSnap({
        review: { ...revObj, expiresAtMs: reviewExpires, monotonicExpiresAtMs: reviewExpires, fields: [], walletRequests: [] },
      }));
      inst.flush();
      checkRiskBox();
      inst.flush();
      assert.equal(confirmBtn().props.disabled, true, `${tag} review=${label}: invalid/missing manualRisk keeps Confirm disabled (LocalnetRoot.tsx:235-237)`);
    }

    // Positive accept + buyer manualRisk!
    emitSnap(makeUnlockedSnap({
      review: {
        id: 'rev-accept-ok', action: 'accept', expiresAtMs: reviewExpires, monotonicExpiresAtMs: reviewExpires,
        manualRisk: { termsHash: tradeId, role: 'buyer', disclosureVersion: 'manual-v1' },
        fields: [], walletRequests: [{ method: 'eth_signTypedData_v4', params: [] }],
      },
    }));
    inst.flush();
    checkRiskBox();
    inst.flush();
    assert.equal(confirmBtn().props.disabled, false, `${tag}: accept with matching buyer manual-v1 enables confirm`);
    requestHandler = async () => ({ ok: true, snapshot: currentSnap });
    confirmBtn().props.onClick();
    await flushMacrotask();
    assert.equal(sentCommands.at(-1).manualRisk.role, 'buyer', `${tag}: accept confirm sends buyer manualRisk`);

    // Positive non-risk fund action (manualRisk: null) confirms without manualRisk property!
    emitSnap(makeUnlockedSnap({
      review: {
        id: 'rev-fund-ok', action: 'fund', expiresAtMs: reviewExpires, monotonicExpiresAtMs: reviewExpires,
        manualRisk: null, fields: [], walletRequests: [{ method: 'eth_sendTransaction', params: [] }],
      },
    }));
    inst.flush();
    assert.equal(confirmBtn().props.disabled, false, `${tag}: fund with manualRisk=null enables confirm directly`);
    confirmBtn().props.onClick();
    await flushMacrotask();
    assert.deepEqual(plain(sentCommands.at(-1)), { type: 'review.confirm', reviewId: 'rev-fund-ok' }, `${tag}: non-risk confirm omits manualRisk`);

    // Positive offer + mixed-script Payment instructions + confirm!
    emitSnap(makeUnlockedSnap({
      review: {
        id: 'rev-1',
        action: 'offer',
        expiresAtMs: reviewExpires,
        monotonicExpiresAtMs: reviewExpires,
        manualRisk: { termsHash: tradeId, role: 'seller', disclosureVersion: 'manual-v1' },
        fields: [
          { label: 'Payment instructions', value: 'Pay \u0430bc mixed' },
        ],
        walletRequests: [{ method: 'eth_signTypedData_v4', params: [] }],
      },
    }));
    inst.flush();
    assert.equal([...intervals.values()].filter(e => e.ms === 500).length, 1, `${tag}: active review registers exactly one 500ms expiry interval`);
    assert.ok(textOf(inst.tree).includes(t.mixedScript), `${tag}: mixed-script Payment instructions shows mixedScript alert`);
    assert.equal(confirmBtn().props.disabled, true, `${tag}: ReviewActions blocks confirm until manualRisk checkbox checked`);
    checkRiskBox();
    inst.flush();
    assert.equal(confirmBtn().props.disabled, false, `${tag}: checking manualRisk enables Confirm and open wallet`);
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

    // Live Date.now() >= review.expiresAtMs guard (LocalnetRoot.tsx:239) BEFORE 500ms interval ticks!
    emitSnap(makeUnlockedSnap({
      review: {
        id: 'rev-live-exp', action: 'fund', expiresAtMs: reviewExpires, monotonicExpiresAtMs: reviewExpires,
        manualRisk: null, fields: [{ label: 'Payment instructions', value: 'Hidden\u202ebidi' }],
        walletRequests: [{ method: 'eth_sendTransaction', params: [] }],
      },
    }));
    inst.flush();
    assert.ok(textOf(inst.tree).includes(t.instructionsHidden), `${tag}: unsafe Payment instructions replaced by instructionsHidden`);
    assert.equal(textOf(inst.tree).includes('Hidden\u202ebidi'), false, `${tag}: raw bidi instructions never rendered`);
    const confirmsBeforeLiveExp = sentCommands.filter(c => c.type === 'review.confirm').length;
    fakeNowMs = reviewExpires + 10; // deliberately do NOT tick 500ms interval yet!
    assert.equal(confirmBtn().props.disabled, false, `${tag}: button still enabled prior to 500ms clock tick`);
    confirmBtn().props.onClick();
    await flushMacrotask();
    assert.equal(sentCommands.filter(c => c.type === 'review.confirm').length, confirmsBeforeLiveExp, `${tag}: live Date.now() >= review.expiresAtMs blocks confirm click (LocalnetRoot.tsx:239)`);
    for (const entry of [...intervals.values()]) {
      if (entry.ms === 500) entry.fn();
    }
    inst.flush();
    assert.ok(textOf(inst.tree).includes('This review expired.'), `${tag}: clock >= expiresAtMs displays expired alert`);
    assert.equal(confirmBtn().props.disabled, true, `${tag}: expired review disables Confirm and open wallet`);
    emitSnap(makeUnlockedSnap({ review: null }));
    inst.flush();
    assert.equal([...intervals.values()].filter(e => e.ms === 500).length, 0, `${tag}: clearing review cleans up 500ms interval`);

    // Error mapping + rejected send() -> SERVICE_UNAVAILABLE (H1)!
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
    requestHandler = () => Promise.reject(new Error('SEND_CRASH'));
    btnBy('Refresh chain and messages').props.onClick();
    await inst.waitFor(tree => findNodes(tree, n => n.props?.role === 'alert').map(textOf).some(s => s.includes('SERVICE_UNAVAILABLE')), 'rejected send SERVICE_UNAVAILABLE');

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

    // H1: Dual-deferred interrupt overlap — test BOTH resolve-error (:410) AND reject (:416) BEFORE interrupting profile.lock settles, proving finally guard keeps pendingRef=true (:417)!
    for (const settleMode of ['resolve-error', 'reject']) {
      emitSnap(makeUnlockedSnap());
      inst.flush();
      const pendingRefresh = host.vmDeferred();
      const pendingLockInt = host.vmDeferred();
      requestHandler = cmd => (cmd.type === 'refresh' ? pendingRefresh.promise : pendingLockInt.promise);
      try {
        btnBy('Refresh chain and messages').props.onClick();
        inst.flush();
        const cmdsBeforeBlocked = sentCommands.length;
        btnBy('Connect wallet').props.onClick();
        assert.equal(sentCommands.length, cmdsBeforeBlocked, `${tag} mode=${settleMode}: non-interrupt command blocked while request pending`);
        btnBy('Lock profile').props.onClick(); // interrupts=true, bumps epoch!
        await inst.waitFor(() => sentCommands.at(-1).type === 'profile.lock', `profile.lock interrupt sent (${settleMode})`);
        // Settle superseded refresh BEFORE pendingLockInt settles!
        if (settleMode === 'resolve-error') {
          pendingRefresh.resolve({ ok: false, code: 'WRONG_CHAIN', snapshot: currentSnap });
          await pendingRefresh.promise;
        } else {
          pendingRefresh.reject(new Error('LATE_SUPERSEDED_ERR'));
          await pendingRefresh.promise.catch(() => {});
        }
        await flushMacrotask();
        inst.flush();
        assert.deepEqual(alerts(), [], `${tag} mode=${settleMode}: superseded refresh never sets alert (LocalnetRoot.tsx:410,416, H1)`);
        // Because pendingLockInt is STILL in-flight, finally of superseded refresh MUST NOT have cleared pendingRef (LocalnetRoot.tsx:417)!
        const cmdsWhileLockPending = sentCommands.length;
        btnBy('Connect wallet').props.onClick();
        assert.equal(sentCommands.length, cmdsWhileLockPending, `${tag} mode=${settleMode}: superseded finally guard keeps pendingRef=true while interrupt is still pending (LocalnetRoot.tsx:417)`);
        pendingLockInt.resolve({ ok: true, snapshot: makeSnapshot() });
        await pendingLockInt.promise;
        await flushMacrotask();
        inst.flush();
      } finally {
        pendingRefresh.resolve({ ok: true, snapshot: currentSnap });
        pendingLockInt.resolve({ ok: true, snapshot: makeSnapshot() });
      }
      assert.deepEqual(alerts(), [], `${tag} mode=${settleMode}: superseded refresh error ignored after profile.lock interrupt`);
    }

    // H1 & M2: Non-hidden visibilitychange MUST NOT lock or clear snapshot (LocalnetRoot.tsx:388);
    // mounted overlapping visibilitychange locks kill generation === epoch.current on BOTH resolve (:392) and reject (:393)!
    emitSnap(makeUnlockedSnap());
    inst.flush();
    const cmdsBeforeVisVisible = sentCommands.length;
    host.env.document.visibilityState = 'visible';
    for (const fn of [...docListeners.get('visibilitychange')]) fn();
    inst.flush();
    assert.equal(sentCommands.length, cmdsBeforeVisVisible, `${tag}: visibilitychange while visible does not trigger profile.lock (LocalnetRoot.tsx:388)`);
    assert.equal(findNodes(inst.tree, n => n.props?.['aria-label'] === 'Current session').length, 1, `${tag}: visibilitychange while visible preserves snapshot`);

    for (const staleHideMode of ['resolve', 'reject']) {
      emitSnap(makeUnlockedSnap());
      inst.flush();
      const pendingHide1 = host.vmDeferred();
      const pendingHide2 = host.vmDeferred();
      let hideLockCall = 0;
      try {
        requestHandler = cmd => {
          if (cmd.type === 'profile.lock') {
            hideLockCall++;
            return hideLockCall === 1 ? pendingHide1.promise : pendingHide2.promise;
          }
          return Promise.resolve({ ok: true, snapshot: currentSnap });
        };
        host.env.document.visibilityState = 'hidden';
        for (const fn of [...docListeners.get('visibilitychange')]) fn(); // generation 1
        for (const fn of [...docListeners.get('visibilitychange')]) fn(); // generation 2 bumps epoch.current
        assert.equal(hideLockCall, 2, `${tag} staleHide=${staleHideMode}: two overlapping visibilitychange locks dispatched`);
        pendingHide2.resolve({ ok: true, snapshot: makeSnapshot() });
        await pendingHide2.promise;
        await flushMacrotask();
        inst.flush();
        assert.equal(findNodes(inst.tree, n => n.props?.['aria-label'] === 'Current session')[0].props['data-profile-id'], '', `${tag} staleHide=${staleHideMode}: newer lock settles locked snapshot`);
        if (staleHideMode === 'resolve') {
          pendingHide1.resolve({ ok: true, snapshot: makeUnlockedSnap() });
          await pendingHide1.promise;
        } else {
          pendingHide1.reject(new Error('STALE_HIDE_LOCK_ERR'));
          await pendingHide1.promise.catch(() => {});
        }
        await flushMacrotask();
        inst.flush();
        assert.equal(findNodes(inst.tree, n => n.props?.['aria-label'] === 'Current session')[0].props['data-profile-id'], '', `${tag} staleHide=${staleHideMode}: stale visibilitychange lock never overwrites newer locked snapshot (LocalnetRoot.tsx:392, M2)`);
        assert.equal(textOf(inst.tree).includes('The profile session ended. Reload to reopen it.'), false, `${tag} staleHide=${staleHideMode}: stale visibilitychange rejection never sets session-ended startup notice (LocalnetRoot.tsx:393, M2)`);
      } finally {
        host.env.document.visibilityState = 'visible';
        requestHandler = async () => ({ ok: true, snapshot: currentSnap });
        pendingHide1.resolve({ ok: true, snapshot: makeSnapshot() });
        pendingHide2.resolve({ ok: true, snapshot: makeSnapshot() });
      }
    }

    emitSnap(makeUnlockedSnap());
    inst.flush();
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

  // 3. H1: Unmount-while-pending async guards for config load (:376), status (:384-385), and visibilitychange lock (:392-393)!
  const makeAsyncHost = (loadImpl, reqImpl) => {
    const ls = new Map();
    let created = 0;
    const h = createHookHost(localnetRootCode, 'LocalnetRootBundle', {
      document: {
        visibilityState: 'visible',
        addEventListener(n, fn) { if (!ls.has(n)) ls.set(n, new Set()); ls.get(n).add(fn); },
        removeEventListener(n, fn) { ls.get(n)?.delete(fn); },
        body: { append() {} },
        createElement: () => ({ href: '', download: '', click() {}, remove() {} }),
      },
      __localnetDeps: {
        loadInjectedLocalnetConfig: () => loadImpl(),
        createLocalnetClient: () => {
          created++;
          return {
            walletAvailable: true, selectLockedWallet: () => false,
            request: cmd => reqImpl(cmd), subscribe: () => () => {}, snapshot: () => makeSnapshot(), dispose() {},
          };
        },
        createDiscovery: () => ({ discover: async () => ({ ok: true, value: [] }), isCurrent: () => false, select: () => null, dispose() {} }),
      },
    });
    return { h, ls, get created() { return created; } };
  };
  // 3a. Unmount while loadInjectedLocalnetConfig pending (:376)
  {
    let pendingCfg;
    const ctx = makeAsyncHost(() => pendingCfg.promise, async () => ({ ok: true, snapshot: makeSnapshot() }));
    try {
      pendingCfg = ctx.h.vmDeferred();
      let instA;
      try {
        instA = ctx.h.mount('LocalnetRoot', {});
        instA.unmount();
        pendingCfg.resolve(makeConfig());
        await pendingCfg.promise;
        await flushMacrotask();
      } finally {
        pendingCfg.resolve(makeConfig());
      }
      assert.equal(ctx.created, 0, `${tag}: unmount during config load skips createLocalnetClient (LocalnetRoot.tsx:376)`);
      assert.equal(instA.unmountedSetStates, 0, `${tag}: unmount during config load performs 0 setState calls`);
    } finally {
      ctx.h.disposeAll();
    }
  }
  // 3b. Unmount while initial status pending (resolve & reject, :384-385) + unmount while visibilitychange profile.lock pending (resolve & reject, :392-393)!
  for (const mode of ['status-resolve', 'status-reject', 'hide-resolve', 'hide-reject']) {
    let pendingOp;
    const ctx = makeAsyncHost(
      () => Promise.resolve(makeConfig()),
      cmd => {
        if (mode.startsWith('status') && cmd.type === 'status') return pendingOp.promise;
        if (mode.startsWith('hide') && cmd.type === 'profile.lock') return pendingOp.promise;
        return Promise.resolve({ ok: true, snapshot: makeSnapshot() });
      },
    );
    try {
      pendingOp = ctx.h.vmDeferred();
      let instB;
      try {
        instB = ctx.h.mount('LocalnetRoot', {});
        if (mode.startsWith('hide')) {
          await instB.waitFor(tree => !textOf(tree).includes('Checking the local test network'), `ready for ${mode}`);
          ctx.h.env.document.visibilityState = 'hidden';
          for (const fn of [...ctx.ls.get('visibilitychange')]) fn();
          instB.flush();
        } else {
          await flushMacrotask();
        }
        instB.unmount();
        assert.equal(instB.unmountedSetStates, 0, `${tag} mode=${mode}: clean unmount produces 0 unmountedSetStates`);
        if (mode.endsWith('resolve')) {
          pendingOp.resolve({ ok: true, snapshot: makeSnapshot() });
          await pendingOp.promise;
        } else {
          pendingOp.reject(new Error('LATE_BOOM'));
          await pendingOp.promise.catch(() => {});
        }
        await flushMacrotask();
      } finally {
        pendingOp.resolve({ ok: true, snapshot: makeSnapshot() });
      }
      assert.equal(instB.unmountedSetStates, 0, `${tag} mode=${mode}: unmount-while-pending performs 0 post-unmount setState calls`);
    } finally {
      ctx.h.disposeAll();
    }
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
  const pidB = randHex(rng, 32);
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
  let parseImpl = () => Promise.resolve({ parsed: true });
  let nextInitialHandler = null;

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
    let handler = nextInitialHandler ?? (async cmd => ({ ok: true, snapshot: snap }));
    nextInitialHandler = null;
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
      setSnapSilent(next) { snap = next; },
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
      parseSolanaLocalnetConfig() { return parseImpl(); },
      createSolanaRecoveryClient(_cfg, wallet) {
        const rec = makeClient(wallet === null, makeSnap());
        clientsCreated.push(rec);
        return rec.api;
      },
    },
  });

  const solBackupRefObj = { value: 'sol.backup' };
  const solVerifyFields = {
    'verification-file': { value: '', files: [] },
    'verification-passphrase': { value: '' },
  };
  const solVerifyFormEl = {
    elements: { namedItem: k => solVerifyFields[k] ?? null },
    reset() {
      solVerifyFields['verification-file'].value = '';
      solVerifyFields['verification-file'].files = [];
      solVerifyFields['verification-passphrase'].value = '';
    },
  };
  let capturedVerifyProp = null;

  try {
    const inst = host.mount('SolanaLocalnetRoot', {}, {
      attachRef(el) {
        if (el.type === 'input' && el.props.type === 'file' && !el.props.name) return solBackupRefObj;
        if (el.type === 'form' && el.props['aria-labelledby']?.endsWith('-title') && el.props['aria-describedby']?.endsWith('-scope')) return solVerifyFormEl;
        return undefined;
      },
      onComponentProps(name, props) {
        if (name === 'LocalBackupVerification') capturedVerifyProp = props.verify;
      },
    });
    const btnBy = label => findNodes(inst.tree, n => n.type === 'button' && textOf(n) === label)[0];
    const alerts = () => findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf);

    assert.equal(findNodes(inst.tree, n => n.type === 'main')[0].props['data-release-enabled'], '0', `${tag}: SolanaLocalnetRoot enforces data-release-enabled="0"`);
    assert.ok(textOf(inst.tree).includes(SOLANA_LOCALNET_BANNER), `${tag}: renders SOLANA_LOCALNET_BANNER`);
    assert.equal(docListeners.get('visibilitychange')?.size, 1, `${tag}: registers visibilitychange listener`);

    // 1. Empty wallet choice prompt & exportOnly parse failure copy!
    btnBy('Use selected wallet').props.onClick();
    inst.flush();
    assert.deepEqual(alerts(), ['Select a Wallet Standard wallet.'], `${tag}: empty wallet choice displays prompt`);
    parseImpl = () => Promise.reject(new Error('BAD_SOL_CONFIG'));
    btnBy('Export a locked backup without a wallet').props.onClick();
    await inst.waitFor(tree => textOf(tree).includes('Locked backup export is unavailable.'), 'exportOnly parse failure');
    parseImpl = () => Promise.resolve({ parsed: true });

    // 2. H4: exportOnly mode — Return to wallet selection blocked while pendingRequest.current === true (SolanaLocalnetRoot.tsx:195), then succeeds when idle!
    const pendingExpStatus = host.vmDeferred();
    try {
      nextInitialHandler = () => pendingExpStatus.promise;
      btnBy('Export a locked backup without a wallet').props.onClick();
      await inst.waitFor(() => clientsCreated.length === 1, 'exportOnly client created');
      inst.flush();
      const expClient = clientsCreated[0];
      btnBy('Return to wallet selection').props.onClick();
      assert.equal(expClient.disposed, 0, `${tag}: Return to wallet selection blocked while request pending (SolanaLocalnetRoot.tsx:195)`);
      pendingExpStatus.resolve({ ok: true, snapshot: makeSnap({ profileIds: [pidA] }) });
      await pendingExpStatus.promise;
      await flushMacrotask();
      inst.flush();
      expClient.emit(makeSnap({ profileIds: [pidA] }));
      inst.flush();
      assert.ok(textOf(inst.tree).includes(m.lockedExportTitle), `${tag}: exportOnly exposes LockedBackup`);
      assert.equal(textOf(inst.tree).includes('Create recovery profile'), false, `${tag}: exportOnly hides private controls`);
      btnBy('Return to wallet selection').props.onClick();
      inst.flush();
      assert.equal(expClient.disposed, 1, `${tag}: Return to wallet selection disposes exportOnly client once idle`);
      // L1: Mounted subscriber identity check (client.current === created, SolanaLocalnetRoot.tsx:104)!
      expClient.emit(makeSnap({ profileIds: [pidA], error: 'STALE_EXPORT_CLIENT' }));
      inst.flush();
      assert.deepEqual(alerts(), [], `${tag}: disposed exportOnly client emit ignored while mounted (SolanaLocalnetRoot.tsx:104, L1)`);
      assert.equal(textOf(inst.tree).includes(m.lockedExportTitle), false, `${tag}: disposed exportOnly client emit never restores snapshot while mounted (SolanaLocalnetRoot.tsx:104, L1)`);
    } finally {
      pendingExpStatus.resolve({ ok: true, snapshot: makeSnap() });
    }

    // 3. Select discovered wallet -> full client mode; C1 & C5 readBackup + backup.restore byte zeroization!
    pushWallets([{ id: 7, name: 'Solana Test Wallet', wallet: { name: 'Solana Test Wallet' } }]);
    inst.flush();
    findNodes(inst.tree, n => n.props?.id === 'solana-wallet-choice')[0].props.onChange({ target: { value: '7' } });
    inst.flush();
    btnBy('Use selected wallet').props.onClick();
    await inst.waitFor(tree => clientsCreated.length === 2 && findNodes(tree, n => n.type === 'main')[0]?.props['aria-busy'] === false, 'wallet client created and idle');
    const client = clientsCreated[1];
    client.emit(makeSnap());
    inst.flush();

    // Oversized file refused with BACKUP_TOO_LARGE!
    const backupInputEl = () => findNodes(inst.tree, n => n.type === 'input' && n.props.type === 'file')[0];
    backupInputEl().props.onChange({ target: { files: [{ size: MAX_BACKUP_BYTES + 1, async arrayBuffer() { return host.vmArrayBuffer([1]); } }] } });
    await inst.waitFor(tree => findNodes(tree, n => n.props?.role === 'alert').map(textOf).includes('BACKUP_TOO_LARGE'), 'oversized solana backup');

    // C1: Clear error BEFORE spoofed file.size mismatch test so BACKUP_TOO_LARGE is NOT shadowed, and prove spoofedBuf bytes are zeroized!
    const passInputsClear = findNodes(inst.tree, n => n.type === 'input' && n.props.type === 'password');
    passInputsClear[0].props.onChange({ target: { value: 'clear-err-pass' } });
    inst.flush();
    btnBy('Create recovery profile').props.onClick();
    await flushMacrotask();
    inst.flush();
    assert.deepEqual(alerts(), [], `${tag}: alerts cleared before spoofed file.size check (C1)`);

    const spoofedBuf = host.vmArrayBuffer([0xaa, 0xbb, 0xcc, 0xdd]);
    backupInputEl().props.onChange({ target: { files: [{ size: 2, async arrayBuffer() { return spoofedBuf; } }] } });
    await flushMacrotask();
    inst.flush();
    assert.deepEqual(alerts(), ['BACKUP_TOO_LARGE'], `${tag}: spoofed byteLength !== file.size sets BACKUP_TOO_LARGE (SolanaLocalnetRoot.tsx:84, C1)`);
    assert.equal(btnBy('Restore with a fresh key').props.disabled, true, `${tag}: spoofed backup keeps restore disabled`);
    assert.ok(new Uint8Array(spoofedBuf).every(b => b === 0), `${tag}: spoofed backup ArrayBuffer zeroized in finally (SolanaLocalnetRoot.tsx:87, C1)`);

    // C5 (:83): readBackup stale inputEpoch race zeroizes stale buffer and does not retain it!
    const pendingStaleRead = host.vmDeferred();
    const staleBuf = host.vmArrayBuffer([0xfe, 0xed, 0xfa, 0xce]);
    try {
      backupInputEl().props.onChange({ target: { files: [{ size: 4, arrayBuffer: () => pendingStaleRead.promise }] } });
      // Trigger a second readBackup with undefined file -> bumps inputEpoch!
      backupInputEl().props.onChange({ target: { files: [] } });
      pendingStaleRead.resolve(staleBuf);
      await pendingStaleRead.promise;
      await flushMacrotask();
      inst.flush();
    } finally {
      pendingStaleRead.resolve(host.vmArrayBuffer([1]));
    }
    assert.ok(new Uint8Array(staleBuf).every(b => b === 0), `${tag}: stale readBackup buffer zeroized on inputEpoch mismatch (SolanaLocalnetRoot.tsx:83,87, C5)`);

    // C5 (:32): clearPrivate() via document.hidden wipes loaded backupBytes!
    const hideClearBuf = host.vmArrayBuffer([0x55, 0x66, 0x77, 0x88]);
    backupInputEl().props.onChange({ target: { files: [{ size: 4, async arrayBuffer() { return hideClearBuf; } }] } });
    await flushMacrotask();
    inst.flush();
    assert.ok(new Uint8Array(hideClearBuf).some(b => b !== 0), `${tag}: loaded backupBytes initially non-zero`);
    // Non-hidden visibilitychange MUST NOT clear backupBytes or send profile.lock (H1, SolanaLocalnetRoot.tsx:92)!
    const sentBeforeVisible = client.sent.length;
    host.env.document.hidden = false;
    for (const fn of [...docListeners.get('visibilitychange')]) fn();
    inst.flush();
    assert.equal(client.sent.length, sentBeforeVisible, `${tag}: visibilitychange with document.hidden=false does not lock (SolanaLocalnetRoot.tsx:92)`);
    assert.ok(new Uint8Array(hideClearBuf).some(b => b !== 0), `${tag}: non-hidden visibilitychange preserves loaded backupBytes`);
    // Hidden visibilitychange runs clearPrivate() wiping hideClearBuf & clears backupInput ref!
    solBackupRefObj.value = 'loaded.backup';
    host.env.document.hidden = true;
    for (const fn of [...docListeners.get('visibilitychange')]) fn();
    await flushMacrotask();
    inst.flush();
    host.env.document.hidden = false;
    assert.ok(new Uint8Array(hideClearBuf).every(b => b === 0), `${tag}: clearPrivate() on hidden zeroizes loaded backupBytes (SolanaLocalnetRoot.tsx:32, C5)`);
    assert.equal(solBackupRefObj.value, '', `${tag}: clearPrivate() clears backupInput.current.value`);

    // C5 (:47): Sync post-request() byte wipe BEFORE deferred promise resolves!
    backupInputEl().props.onChange({ target: { files: [{ size: 4, async arrayBuffer() { return host.vmArrayBuffer([0x11, 0x22, 0x33, 0x44]); } }] } });
    await flushMacrotask();
    inst.flush();
    const passInputs = findNodes(inst.tree, n => n.type === 'input' && n.props.type === 'password');
    passInputs[1].props.onChange({ target: { value: 'SOURCE_PASS_123' } });
    passInputs[2].props.onChange({ target: { value: 'DEST_PASS_12345' } });
    inst.flush();
    let restoreBytesRef = null;
    const pendingRestoreSync = host.vmDeferred();
    try {
      client.setHandler(cmd => {
        if (cmd.type === 'backup.restore') {
          restoreBytesRef = cmd.bytes;
          return pendingRestoreSync.promise;
        }
        return Promise.resolve({ ok: true, snapshot: client.api.snapshot() });
      });
      btnBy('Restore with a fresh key').props.onClick();
      // Check SYNCHRONOUSLY while pendingRestoreSync is STILL unresolved (kills deleting SolanaLocalnetRoot.tsx:47 alone)!
      assert.ok(restoreBytesRef && restoreBytesRef.every(b => b === 0), `${tag}: backup.restore wipes bytes synchronously before awaiting reply (SolanaLocalnetRoot.tsx:47, C5)`);
      pendingRestoreSync.resolve({ ok: true, snapshot: client.api.snapshot() });
      await pendingRestoreSync.promise;
      await flushMacrotask();
      inst.flush();
    } finally {
      pendingRestoreSync.resolve({ ok: true, snapshot: client.api.snapshot() });
    }

    // C5 (:61): Sync throw inside owned.request() still wipes bytes in finally & maps error to UNAVAILABLE!
    backupInputEl().props.onChange({ target: { files: [{ size: 4, async arrayBuffer() { return host.vmArrayBuffer([0x99, 0x88, 0x77, 0x66]); } }] } });
    await flushMacrotask();
    inst.flush();
    const passInputsThrow = findNodes(inst.tree, n => n.type === 'input' && n.props.type === 'password');
    passInputsThrow[1].props.onChange({ target: { value: 'SRC_THROW' } });
    passInputsThrow[2].props.onChange({ target: { value: 'DST_THROW' } });
    inst.flush();
    let thrownBytesRef = null;
    client.setHandler(cmd => {
      if (cmd.type === 'backup.restore') {
        thrownBytesRef = cmd.bytes;
        throw new Error('SYNC_POST_BOOM');
      }
      return Promise.resolve({ ok: true, snapshot: client.api.snapshot() });
    });
    btnBy('Restore with a fresh key').props.onClick();
    await flushMacrotask();
    inst.flush();
    assert.ok(thrownBytesRef && thrownBytesRef.every(b => b === 0), `${tag}: sync-throwing request wipes backup.restore bytes in finally (SolanaLocalnetRoot.tsx:61, C5)`);
    assert.deepEqual(alerts(), ['UNAVAILABLE'], `${tag}: sync-throwing request maps to UNAVAILABLE`);

    // 4. Unlocked profile: proposals (available + configuration-mismatch + unsupported + escrowConflict + recoveryRetained + dropped rebuild),
    // C2 backup.verify, C4 recovery.export & funding.proposal.import, C5 :39 early-return wipe, manualRisk, journal migration, settlement & review!
    const makeProposal = (id, overrides = {}) => ({
      id,
      binding: { tradeId, networkId: 'solana-localnet', deploymentId: 'sol-v1' },
      terms: {
        genesisHash: 'GenHash111', programId: 'Prog111', orderId: `ord-${id}`,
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
      ...overrides,
    });

    const makeUnlockedSnap = (extra = {}) => makeSnap({
      phase: 'ready',
      profileId: pidA,
      wallet: { address: 'SellerSol111111111111111111111111111111111', tradeId },
      tradeCapacity: { used: 2, limit: 8 },
      proposals: [
        makeProposal(propId),
        makeProposal('prop-mismatch', { bindingStatus: 'configuration-mismatch', escrow: null, restored: false, state: 'unverified', chainTimeSeconds: null, walletConnected: false, journalVersion: null, intents: [] }),
        makeProposal('prop-unsupported', { bindingStatus: 'unsupported', escrow: null, restored: false, state: 'unverified', chainTimeSeconds: null, walletConnected: false, journalVersion: null, intents: [] }),
        makeProposal('prop-conflict', { escrowConflict: true, intents: [] }),
        makeProposal('prop-rec-ret', { recoveryRetained: true, intents: [] }),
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

    client.setHandler(async () => ({ ok: true, snapshot: client.api.snapshot() }));
    client.emit(makeUnlockedSnap());
    inst.flush();
    // Clear prior error via clean refresh
    btnBy('Refresh finalized state').props.onClick();
    await flushMacrotask();
    inst.flush();
    assert.deepEqual(alerts(), [], `${tag}: unlocked session starts with 0 alerts`);

    // H4: proposal status banners (configuration-mismatch, unsupported, escrowConflict, recoveryRetained) & M2 maxLength checks!
    assert.ok(textOf(inst.tree).includes('Saved with a different local configuration'), `${tag}: configuration-mismatch proposal shows mismatch notice`);
    assert.ok(textOf(inst.tree).includes('These terms are unsupported by this build'), `${tag}: unsupported proposal shows unsupported notice`);
    assert.ok(textOf(inst.tree).includes('Another retained binding uses this escrow'), `${tag}: escrowConflict proposal shows conflict notice`);
    assert.ok(textOf(inst.tree).includes('A recovery document is retained; use its settlement section'), `${tag}: recoveryRetained proposal shows retained notice`);
    assert.ok(textOf(inst.tree).includes('Payout condition: awaiting-decision'), `${tag}: payoutBlockedBy rendered`);
    const propTextarea = () => findNodes(inst.tree, n => n.props?.id === 'solana-funding-proposal-json')[0];
    const recTextarea = () => findNodes(inst.tree, n => n.props?.id === 'solana-recovery-json')[0];
    assert.equal(propTextarea().props.maxLength, 4096, `${tag}: funding proposal textarea pins maxLength=4096 (M2)`);
    assert.equal(recTextarea().props.maxLength, 16384, `${tag}: recovery JSON textarea pins maxLength=16384 (M2)`);

    // C2 & C5 (:39): SolanaLocalnetRoot backup.verify ownership guards (:52, :68, :70) + early-return byte wipe (:39)!
    const solReceipt = Object.assign(Object.create(null), {
      profileId: pidA,
      revision: 2,
      scope: 'complete-profile-v1',
      envelopeSha256: randHex(rng, 64),
      backupSha256: randHex(rng, 64),
    });
    const solVerifyForm = () => findNodes(inst.tree, n => n.type === 'form' && n.props['aria-labelledby']?.endsWith('-title') && n.props['aria-describedby']?.endsWith('-scope'))[0];
    const submitSolVerify = (bytesArr, pass = 'SOL_VER_PASS') => {
      solVerifyFields['verification-file'].value = 'sol.json';
      solVerifyFields['verification-file'].files = [{ size: bytesArr.length, async arrayBuffer() { return host.vmArrayBuffer(bytesArr); } }];
      solVerifyFields['verification-passphrase'].value = pass;
      solVerifyForm().props.onSubmit({ preventDefault() {}, currentTarget: solVerifyFormEl });
    };
    // (a) Happy path renders receipt
    client.setHandler(async cmd => (cmd.type === 'backup.verify'
      ? { ok: true, snapshot: client.api.snapshot(), backupVerification: solReceipt }
      : { ok: true, snapshot: client.api.snapshot() }));
    submitSolVerify([0xca, 0xfe]);
    await inst.waitFor(tree => textOf(tree).includes(solReceipt.backupSha256), 'Solana backup.verify receipt');
    assert.ok(textOf(inst.tree).includes(m.backupVerified(pidA, 2)), `${tag}: Solana backup.verify renders verified revision summary`);

    // (b) Unlocked ok:false suppresses root error (:52); locked snapshot.profileId=null sets root error!
    client.setHandler(async () => ({ ok: false, code: 'AUTHENTICATION_FAILED', snapshot: client.api.snapshot() }));
    submitSolVerify([1, 2]);
    await inst.waitFor(tree => textOf(tree).includes(m.errors.AUTHENTICATION_FAILED), 'Solana local verify error');
    assert.equal(alerts().includes('AUTHENTICATION_FAILED'), false, `${tag}: unlocked backup.verify error suppressed from Solana root alert (SolanaLocalnetRoot.tsx:52, C2)`);

    client.setHandler(async () => ({ ok: false, code: 'AUTHENTICATION_FAILED', snapshot: makeSnap() }));
    submitSolVerify([1, 2]);
    await inst.waitFor(tree => findNodes(tree, n => n.props?.role === 'alert').map(textOf).includes('AUTHENTICATION_FAILED'), 'Solana locked verify root error');
    client.setHandler(async () => ({ ok: true, snapshot: client.api.snapshot() }));
    btnBy('Refresh finalized state').props.onClick();
    await flushMacrotask();
    inst.flush();

    // (c) Pre-send ownership mismatches (:68): BOTH owner.snapshot().profileId !== command.profileId AND verificationProfile !== command.profileId!
    const solVerifyCountBefore = client.sent.filter(c => c.type === 'backup.verify').length;
    const savedSolSnap = client.api.snapshot();
    client.setSnapSilent({ ...savedSolSnap, profileId: pidB });
    submitSolVerify([3, 4]);
    await inst.waitFor(tree => textOf(tree).includes(m.errors.PROTOCOL_ERROR), 'Solana pre-send verify mismatch');
    assert.equal(client.sent.filter(c => c.type === 'backup.verify').length, solVerifyCountBefore, `${tag}: pre-send owner.snapshot profile mismatch blocks Solana backup.verify (SolanaLocalnetRoot.tsx:68, C2)`);
    // M1: isolate verificationProfile !== command.profileId (owner.snapshot().profileId === command.profileId === pidB while verificationProfile === pidA)!
    const solVerProfRes = await capturedVerifyProp({ type: 'backup.verify', profileId: pidB, bytes: host.vmUint8Array([1]), passphrase: 'p' });
    assert.equal(solVerProfRes, null, `${tag}: verificationProfile !== command.profileId returns null (SolanaLocalnetRoot.tsx:68, M1)`);
    assert.equal(client.sent.filter(c => c.type === 'backup.verify').length, solVerifyCountBefore, `${tag}: verificationProfile !== command.profileId blocks Solana backup.verify dispatch (SolanaLocalnetRoot.tsx:68, M1)`);
    client.setSnapSilent(savedSolSnap);

    // (d) Post-await ownership mismatch (:70) returns null without rendering receipt!
    const pendingSolVerify = host.vmDeferred();
    const solVerifyDispatched = Promise.withResolvers();
    try {
      client.setHandler(cmd => {
        if (cmd.type === 'backup.verify') {
          solVerifyDispatched.resolve(cmd);
          return pendingSolVerify.promise;
        }
        return Promise.resolve({ ok: true, snapshot: client.api.snapshot() });
      });
      submitSolVerify([5, 6]);
      await solVerifyDispatched.promise;
      assert.equal(client.sent.filter(c => c.type === 'backup.verify').length, solVerifyCountBefore + 1, `${tag}: Solana post-await verify dispatched once`);
      client.setSnapSilent({ ...savedSolSnap, profileId: pidB });
      pendingSolVerify.resolve({ ok: true, snapshot: savedSolSnap, backupVerification: solReceipt });
      await pendingSolVerify.promise;
      await flushMacrotask();
      inst.flush();
    } finally {
      client.setSnapSilent(savedSolSnap);
      client.setHandler(async () => ({ ok: true, snapshot: client.api.snapshot() }));
      pendingSolVerify.resolve({ ok: false, code: 'CANCELLED', snapshot: savedSolSnap });
    }
    assert.equal(textOf(inst.tree).includes(solReceipt.backupSha256), false, `${tag}: post-await profile mismatch suppresses Solana backup.verify receipt (SolanaLocalnetRoot.tsx:70, C2)`);
    assert.ok(textOf(inst.tree).includes(m.errors.PROTOCOL_ERROR), `${tag}: post-await profile mismatch returns null mapping to PROTOCOL_ERROR (SolanaLocalnetRoot.tsx:70, C2)`);

    // (e) C5 (:39): Early-return zeroization when pendingRequest.current === true (direct captured verifyBackup call so runBoundedImport cannot mask :39)!
    const pendingBlockForWipe = host.vmDeferred();
    const busyVerifyBytes = host.vmUint8Array([0x41, 0x42, 0x43, 0x44]);
    try {
      client.setHandler(() => pendingBlockForWipe.promise);
      btnBy('Refresh finalized state').props.onClick();
      inst.flush();
      const verifySentBeforeBusy = client.sent.filter(c => c.type === 'backup.verify').length;
      const busyRes = await capturedVerifyProp({ type: 'backup.verify', profileId: pidA, bytes: busyVerifyBytes, passphrase: 'p' });
      assert.equal(busyRes, null, `${tag}: busy verifyBackup returns null`);
      assert.equal(client.sent.filter(c => c.type === 'backup.verify').length, verifySentBeforeBusy, `${tag}: busy verifyBackup makes 0 requests`);
      assert.ok(busyVerifyBytes.every(b => b === 0), `${tag}: early-return request() zeroizes backup.verify bytes when pendingRequest.current===true (SolanaLocalnetRoot.tsx:39, C5)`);
      pendingBlockForWipe.resolve({ ok: true, snapshot: client.api.snapshot() });
      await pendingBlockForWipe.promise;
      await flushMacrotask();
      inst.flush();
    } finally {
      client.setHandler(async () => ({ ok: true, snapshot: client.api.snapshot() }));
      pendingBlockForWipe.resolve({ ok: true, snapshot: client.api.snapshot() });
    }

    // C4: funding.proposal.import happy path + profile-mismatch suppression (:50)!
    propTextarea().props.onChange({ target: { value: '{"proposal":1}' } });
    inst.flush();
    btnBy('Save seller funding proposal').props.onClick();
    await flushMacrotask();
    inst.flush();
    assert.equal(propTextarea().props.value, '', `${tag}: funding.proposal.import clears textarea synchronously`);
    assert.deepEqual(plain(client.sent.at(-1)), { type: 'funding.proposal.import', text: '{"proposal":1}' }, `${tag}: funding.proposal.import dispatched`);

    for (const [label, mismatchKind] of [['result-snap', 'result'], ['owned-snap', 'owned']]) {
      const origPropSnap = client.api.snapshot();
      const pendingPropMis = host.vmDeferred();
      try {
        client.setHandler(cmd => (cmd.type === 'funding.proposal.import' ? pendingPropMis.promise : Promise.resolve({ ok: true, snapshot: client.api.snapshot() })));
        propTextarea().props.onChange({ target: { value: `{"proposal":"${label}"}` } });
        inst.flush();
        btnBy('Save seller funding proposal').props.onClick();
        if (mismatchKind === 'owned') {
          client.setSnapSilent({ ...origPropSnap, profileId: pidB });
          pendingPropMis.resolve({ ok: false, code: 'OWNED_PROP_ERR', snapshot: origPropSnap });
        } else {
          pendingPropMis.resolve({ ok: false, code: 'MISMATCH_PROP_ERR', snapshot: makeUnlockedSnap({ profileId: pidB }) });
        }
        await pendingPropMis.promise;
        await flushMacrotask();
        inst.flush();
      } finally {
        client.setSnapSilent(origPropSnap);
        client.setHandler(async () => ({ ok: true, snapshot: client.api.snapshot() }));
        pendingPropMis.resolve({ ok: true, snapshot: origPropSnap });
      }
      assert.deepEqual(alerts(), [], `${tag} case=${label}: funding.proposal.import with mismatched profileId returns early without setting error (SolanaLocalnetRoot.tsx:50, C4/M1)`);
    }

    // H4: recovery.import + backup.export download!
    recTextarea().props.onChange({ target: { value: '{"recovery":1}' } });
    inst.flush();
    btnBy('Verify and save recovery document').props.onClick();
    await flushMacrotask();
    assert.deepEqual(plain(client.sent.at(-1)), { type: 'recovery.import', text: '{"recovery":1}', role: 'seller' }, `${tag}: recovery.import dispatched`);

    client.setHandler(async () => ({ ok: true, snapshot: client.api.snapshot(), backupBytes: host.vmUint8Array([1, 2, 3]) }));
    btnBy('Export encrypted backup').props.onClick();
    await inst.waitFor(() => downloads.length === 1, 'solana backup.export download');
    assert.equal(downloads[0].download, 'solana-recovery-encrypted.backup', `${tag}: backup.export downloads exact solana filename`);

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
      proposals: [makeProposal(propId, { manualRiskAcknowledged: true })],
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

    // H4: Trade settlement — seller fiat-received checkbox gates Review release, passes fiatReceiptConfirmed:true & resets received; maxRentTopUpLamports passed on payout!
    client.emit(makeUnlockedSnap({ migrationReview: null }));
    inst.flush();
    assert.equal(btnBy('Review release').props.disabled, true, `${tag}: Review release disabled until fiat received checked`);
    assert.equal(btnBy('Review a new release after this definitive drop').props.disabled, true, `${tag}: release rebuild also gated by fiat received`);
    const tradeSec = findNodes(inst.tree, n => n.props?.['data-trade-id'] === tradeId)[0];
    findNodes(tradeSec, n => n.type === 'input' && n.props.type === 'checkbox')[0].props.onChange({ target: { checked: true } });
    findNodes(tradeSec, n => n.type === 'input' && n.props.inputMode === 'numeric')[0].props.onChange({ target: { value: '890880' } });
    inst.flush();
    assert.equal(btnBy('Review release').props.disabled, false, `${tag}: checking received enables Review release`);
    btnBy('Review release').props.onClick();
    await flushMacrotask();
    inst.flush();
    assert.deepEqual(plain(client.sent.at(-1)), {
      type: 'review.prepare', tradeId, action: 'release', fiatReceiptConfirmed: true,
    }, `${tag}: Review release forwards fiatReceiptConfirmed:true (H4)`);
    assert.equal(btnBy('Review release').props.disabled, true, `${tag}: prepare() resets received checkbox to false`);

    btnBy('Review separate payout').props.onClick();
    await flushMacrotask();
    assert.deepEqual(plain(client.sent.at(-1)), {
      type: 'review.prepare', tradeId, action: 'payout', maxRentTopUpLamports: '890880',
    }, `${tag}: payout review forwards maxRentTopUpLamports`);
    // Changing wallet scope resets received!
    const tradeSec2 = findNodes(inst.tree, n => n.props?.['data-trade-id'] === tradeId)[0];
    findNodes(tradeSec2, n => n.type === 'input' && n.props.type === 'checkbox')[0].props.onChange({ target: { checked: true } });
    inst.flush();
    assert.equal(btnBy('Review release').props.disabled, false, `${tag}: re-checking received enables Review release`);
    client.emit(makeUnlockedSnap({ wallet: { address: 'DifferentSol222', tradeId } }));
    inst.flush();
    assert.equal(btnBy('Review release').props.disabled, true, `${tag}: wallet scope change resets received checkbox`);

    // C4: recovery.export downloads ONLY when profileId matches BOTH result.snapshot.profileId AND owned.snapshot().profileId (SolanaLocalnetRoot.tsx:54-56)!
    const downloadsBeforeRecExp = downloads.length;
    // (a) result.snapshot.profileId !== profileId -> NO download!
    client.setHandler(async () => ({ ok: true, snapshot: makeUnlockedSnap({ profileId: pidB }), recoveryJson: '{"v":1}' }));
    btnBy('Export public recovery JSON').props.onClick();
    await flushMacrotask();
    assert.equal(downloads.length, downloadsBeforeRecExp, `${tag}: recovery.export skips download when result.snapshot.profileId differs (SolanaLocalnetRoot.tsx:55, C4)`);
    // (b) owned.snapshot().profileId flips mid-flight -> NO download!
    const pendingRecExp = host.vmDeferred();
    try {
      client.setHandler(() => pendingRecExp.promise);
      btnBy('Export public recovery JSON').props.onClick();
      const origSnap = client.api.snapshot();
      client.setSnapSilent({ ...origSnap, profileId: pidB });
      pendingRecExp.resolve({ ok: true, snapshot: origSnap, recoveryJson: '{"v":1}' });
      await pendingRecExp.promise;
      await flushMacrotask();
      client.setSnapSilent(origSnap);
    } finally {
      pendingRecExp.resolve({ ok: false, code: 'CANCELLED', snapshot: client.api.snapshot() });
    }
    assert.equal(downloads.length, downloadsBeforeRecExp, `${tag}: recovery.export skips download when owned.snapshot().profileId changes mid-flight (SolanaLocalnetRoot.tsx:55, C4)`);
    // (c) Matching profileId -> downloads exact trade recovery JSON & revokes URL on 1000ms timer!
    client.setHandler(async () => ({ ok: true, snapshot: client.api.snapshot(), recoveryJson: '{"v":1}' }));
    btnBy('Export public recovery JSON').props.onClick();
    await inst.waitFor(() => downloads.length === downloadsBeforeRecExp + 1, 'solana recovery.export download');
    assert.equal(downloads.at(-1).download, `solana-escrow-${tradeId}.recovery.json`, `${tag}: recovery.export downloads exact trade filename`);
    const revokeEntry = [...timeouts.entries()].at(-1);
    assert.equal(revokeEntry[1].ms, 1000, `${tag}: download schedules 1000ms revokeObjectURL timer`);
    timeouts.delete(revokeEntry[0]);
    revokeEntry[1].fn();
    assert.ok(revokedUrls.length >= 1, `${tag}: revocation timer revokes created object URL`);

    // MANUAL_RISK_CONFLICT & MANUAL_RISK_REQUIRED error copy!
    client.emit(makeUnlockedSnap({ error: 'MANUAL_RISK_CONFLICT' }));
    inst.flush();
    assert.ok(alerts()[0].includes('An incompatible local record prevents acknowledgement'), `${tag}: MANUAL_RISK_CONFLICT renders guidance copy`);
    client.emit(makeUnlockedSnap({ error: 'MANUAL_RISK_REQUIRED' }));
    inst.flush();
    assert.ok(alerts()[0].includes('Acknowledge the settlement risks for these terms before connecting a wallet.'), `${tag}: MANUAL_RISK_REQUIRED renders guidance copy`);

    // H4 & H1: review.confirm + dual-deferred interrupt overlap (review.cancel interrupts refresh; superseded refresh rejects BEFORE cancel settles -> alerts empty & aria-busy stays true, killing :59 & :62)!
    client.emit(makeUnlockedSnap({
      error: null,
      review: {
        id: 'srev-1', action: 'refund', expiresAtMs: 1_900_005_000_000, monotonicExpiresAtMs: 1_900_005_000_000,
        fields: [{ label: 'Action', value: 'refund' }],
        walletRequest: { method: 'signTransaction', account: 'A', chain: 'solana:localnet', transaction: 'tx' },
      },
    }));
    inst.flush();
    client.setHandler(async () => ({ ok: true, snapshot: client.api.snapshot() }));
    btnBy('Confirm and sign in wallet').props.onClick();
    await flushMacrotask();
    assert.deepEqual(plain(client.sent.at(-1)), { type: 'review.confirm', reviewId: 'srev-1' }, `${tag}: Confirm and sign in wallet sends review.confirm (H4)`);

    // H1: Dual-deferred interrupt overlap — test BOTH resolve-error (:49) AND reject (:59) BEFORE review.cancel settles, proving finally keeps aria-busy=true (:62)!
    for (const settleMode of ['resolve-error', 'reject']) {
      const pendingRef = host.vmDeferred();
      const pendingCancelInt = host.vmDeferred();
      client.setHandler(cmd => (cmd.type === 'refresh' ? pendingRef.promise : pendingCancelInt.promise));
      try {
        btnBy('Refresh finalized state').props.onClick();
        inst.flush();
        btnBy('Cancel transaction review').props.onClick(); // interrupts=true!
        await inst.waitFor(() => client.sent.at(-1).type === 'review.cancel', `review.cancel interrupt (${settleMode})`);
        // Settle superseded refresh BEFORE pendingCancelInt settles!
        if (settleMode === 'resolve-error') {
          pendingRef.resolve({ ok: false, code: 'STALE_SOL_ERR', snapshot: client.api.snapshot() });
          await pendingRef.promise;
        } else {
          pendingRef.reject(new Error('LATE_SOL_ERR'));
          await pendingRef.promise.catch(() => {});
        }
        await flushMacrotask();
        inst.flush();
        assert.deepEqual(alerts(), [], `${tag} mode=${settleMode}: superseded refresh never sets alert (SolanaLocalnetRoot.tsx:49,59, H1)`);
        assert.equal(findNodes(inst.tree, n => n.type === 'main')[0].props['aria-busy'], true, `${tag} mode=${settleMode}: superseded finally guard keeps aria-busy=true while review.cancel still pending (SolanaLocalnetRoot.tsx:62, H1)`);
        pendingCancelInt.resolve({ ok: true, snapshot: makeUnlockedSnap() });
        await pendingCancelInt.promise;
        await flushMacrotask();
        inst.flush();
      } finally {
        pendingRef.resolve({ ok: true, snapshot: client.api.snapshot() });
        pendingCancelInt.resolve({ ok: true, snapshot: client.api.snapshot() });
      }
      assert.deepEqual(alerts(), [], `${tag} mode=${settleMode}: superseded refresh error ignored after review.cancel interrupt`);
    }

    // H1: Unmount while request is pending + post-unmount subscriber emit -> 0 additional setState calls after cleanup (:49, :59, :104)!
    const pendingUnmountReq = host.vmDeferred();
    let setStatesAfterCleanup = 0;
    try {
      client.setHandler(() => pendingUnmountReq.promise);
      btnBy('Refresh finalized state').props.onClick();
      inst.unmount();
      setStatesAfterCleanup = inst.unmountedSetStates; // unmount cleanup calls clearPrivate() synchronously (SolanaLocalnetRoot.tsx:94)
      assert.equal(stopDiscoveryCalls, 1, `${tag}: unmount stops Solana wallet discovery`);
      assert.equal(docListeners.get('visibilitychange')?.size, 0, `${tag}: unmount removes visibilitychange listener`);
      assert.equal(client.disposed, 1, `${tag}: unmount disposes Solana client once`);
      // Emit on stale subscriber after unmount (SolanaLocalnetRoot.tsx:104)!
      client.emit(makeUnlockedSnap({ error: 'STALE_SUB_ERR' }));
      pendingUnmountReq.resolve({ ok: false, code: 'POST_UNMOUNT_ERR', snapshot: makeUnlockedSnap() });
      await pendingUnmountReq.promise;
      await flushMacrotask();
    } finally {
      pendingUnmountReq.resolve({ ok: true, snapshot: makeUnlockedSnap() });
    }
    assert.equal(inst.unmountedSetStates, setStatesAfterCleanup, `${tag}: post-unmount subscriber emit & request settle cause 0 additional setState calls (SolanaLocalnetRoot.tsx:49,104, H1)`);

    // H1 (:102): Unmount while parseSolanaLocalnetConfig is pending skips createSolanaRecoveryClient & causes 0 post-cleanup setState calls!
    const clientsBeforeUnmountCfg = clientsCreated.length;
    const pendingSolCfg = host.vmDeferred();
    let instCfg;
    let cfgSetStatesAfterCleanup = 0;
    try {
      parseImpl = () => pendingSolCfg.promise;
      instCfg = host.mount('SolanaLocalnetRoot', {});
      findNodes(instCfg.tree, n => n.type === 'button' && textOf(n) === 'Export a locked backup without a wallet')[0].props.onClick();
      instCfg.unmount();
      cfgSetStatesAfterCleanup = instCfg.unmountedSetStates;
      pendingSolCfg.resolve({ parsed: true });
      await pendingSolCfg.promise;
      await flushMacrotask();
    } finally {
      parseImpl = () => Promise.resolve({ parsed: true });
      pendingSolCfg.resolve({ parsed: true });
    }
    assert.equal(clientsCreated.length, clientsBeforeUnmountCfg, `${tag}: unmount during Solana config parse skips createSolanaRecoveryClient (SolanaLocalnetRoot.tsx:102, H1)`);
    assert.equal(instCfg.unmountedSetStates, cfgSetStatesAfterCleanup, `${tag}: unmount during Solana config parse performs 0 post-cleanup setState calls`);
  } finally {
    host.disposeAll();
  }
});
