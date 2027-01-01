import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { createHash, webcrypto } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { build } from 'vite';

import { createQrEnvelope, encodeQrText, decodeQrText, GENERATION_TARGET_BYTES } from '../../../packages/qr/index.ts';
import { INPUTS, deps as qrDeps, context as qrContext, encodeDeps as qrEncodeDeps } from '../../../packages/qr/test/helpers.mjs';
import { MAX_BACKUP_BYTES, encodeIntentPayload, projectRecoveryReferences } from '../../../packages/schemas/index.ts';
import { QrSymbol } from '../src/qr/display.tsx';
import { QrReviewDetails } from '../src/ui/QrPanel.tsx';
import { qrMessages as q } from '../src/ui/qr-messages.ts';
import { Settings, UnavailablePage, pageTitle } from '../src/ui/Pages.tsx';
import { OffersPage } from '../src/ui/trade/TradePages.tsx';
import { tradePageMessages as tp, tradeMessages as tm } from '../src/ui/trade/trade-messages.ts';
import { LocalBackupVerification } from '../src/ui/LocalBackupVerification.tsx';
import { messages as m } from '../src/ui/messages.ts';
import { errorMessage } from '../src/ui/routes.ts';
import { englishGroup } from '../src/ui/locale/en.ts';

const vaultBackupFixture = JSON.parse(await readFile(new URL('../../../packages/storage/test/fixtures/vault-python-v1.json', import.meta.url), 'utf8'));
function makeValidBackupBytes(revision = 0) {
  const envelope = structuredClone(vaultBackupFixture.envelope);
  envelope.revision = revision;
  const payload = {
    format: 'p2p-offramp-backup',
    version: 1,
    envelope,
    checksum: createHash('sha256').update(JSON.stringify(envelope)).digest('hex'),
  };
  return Array.from(new TextEncoder().encode(JSON.stringify(payload)));
}

function makeValidRecoveryReferenceBytes(revision = 7) {
  const binding = { chain: 'evm', networkId: 'evm:31337', deploymentId: 'escrow-local-v1', tradeId: 'trade-ref-1' };
  const intent = {
    version: 1,
    intentId: Buffer.alloc(32, 3).toString('base64url'),
    binding,
    account: '0x' + '12'.repeat(20),
    action: 'fund',
    state: 'finalized',
    walletGeneration: 0,
    expectedEscrowState: 'absent',
    preparedRequest: 'PRIVATE_CALLDATA',
    submission: { chain: 'evm', hash: '0x' + '34'.repeat(32), nonce: '1' },
    replacementOf: null,
    createdAt: 0,
    updatedAt: 0,
  };
  const rec = { id: '0'.repeat(31) + '1', kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(intent) };
  const item = projectRecoveryReferences([rec], 0, 0).items[0];
  const value = {
    format: 'p2p-offramp/offline-recovery-references/v1',
    authority: 'unverified-offline-reference',
    localSnapshotRevision: revision,
    items: [item],
  };
  return Array.from(new TextEncoder().encode(JSON.stringify(value)));
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let x = Math.imul(state ^ (state >>> 15), 1 | state);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

function randHex(rng, len) {
  const chars = '0123456789abcdef';
  let out = '';
  for (let i = 0; i < len; i++) out += chars[Math.floor(rng() * 16)];
  return out;
}

const render = (component, props) => renderToStaticMarkup(createElement(component, props));
const htmlText = s => renderToStaticMarkup(createElement('span', null, s)).slice(6, -7);

function withTimeout(promise, label, ms = 5000) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Deterministic macrotask turn via MessageChannel: drains all cross-realm microtask continuations at arbitrary await depth without timer sleeps. */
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
const FRAGMENT = Symbol.for('pbt.app.shell.fragment');

async function compileUiModule(relPath, bundleName, { rtlFixture = false } = {}) {
  const entry = localPath(relPath);
  const bundledPath = localPath('../src/ui/locale/bundled.ts');
  const enPath = localPath('../src/ui/locale/en.ts');
  const runtimePath = localPath('../src/ui/locale/runtime.ts');
  const virtualEntryPath = localPath(`./__pbt-entry-${bundleName}.ts`);
  const virtualEntryId = `\0pbt-entry-${bundleName}`;
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [{
      name: `pbt-app-shell-${bundleName}`,
      enforce: 'pre',
      resolveId(id) {
        if (id === 'react' || id === 'react/jsx-runtime') return `\0pbt-as-${id}`;
        if (rtlFixture && id === virtualEntryPath) return virtualEntryId;
      },
      load(id) {
        if (id === '\0pbt-as-react') {
          return `export const Fragment = Symbol.for('pbt.app.shell.fragment');\n` + ['useCallback', 'useEffect', 'useLayoutEffect', 'useMemo', 'useRef', 'useState', 'useSyncExternalStore', 'useId']
            .map(n => `export const ${n} = (...args) => globalThis.__hooks.${n}(...args);`).join('\n');
        }
        if (id === '\0pbt-as-react/jsx-runtime') {
          return `export const Fragment = Symbol.for('pbt.app.shell.fragment');
export const jsx = (type, props, key) => ({ $$el: true, type, props: props ?? {}, key: key ?? null });
export const jsxs = jsx;`;
        }
        if (rtlFixture && id === virtualEntryId) {
          return `export * from ${JSON.stringify(entry)};\nexport { localeStore } from ${JSON.stringify(runtimePath)};`;
        }
        if (rtlFixture && id === bundledPath) {
          return `import { sourceCatalog } from ${JSON.stringify(enPath)};
export const bundledLocaleConfiguration = Object.freeze({
  developmentFixtures: true,
  fixtures: Object.freeze([{
    id: 'fixture-rtl',
    locale: 'ar',
    messages: Object.freeze(Object.fromEntries(Object.entries(sourceCatalog).map(([key, entry]) => [key, '[DRAFT ' + entry.source + ']']))),
  }]),
});`;
        }
      },
    }],
    build: { write: false, minify: false, lib: { entry: rtlFixture ? virtualEntryPath : entry, formats: ['iife'], name: bundleName } },
  });
  const output = Array.isArray(result) ? result[0].output : result.output;
  const entryChunk = output.find(item => item.type === 'chunk' && item.isEntry);
  assert.ok(entryChunk, `seed=0x0 tag=ui-harness ${bundleName}: entry bundle chunk present`);
  return entryChunk.code;
}

const [
  pagesCode,
  appCode,
  tradePagesCode,
  qrPanelCode,
  localBackupVerifyCode,
] = await Promise.all([
  compileUiModule('../src/ui/Pages.tsx', 'PagesBundle', { rtlFixture: true }),
  compileUiModule('../src/ui/App.tsx', 'AppBundle', { rtlFixture: true }),
  compileUiModule('../src/ui/trade/TradePages.tsx', 'TradePagesBundle'),
  compileUiModule('../src/ui/QrPanel.tsx', 'QrPanelBundle'),
  compileUiModule('../src/ui/LocalBackupVerification.tsx', 'LocalBackupVerifyBundle'),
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
    setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
    document: {
      title: '',
      documentElement: { lang: '', dir: '' },
      visibilityState: 'visible',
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
    ...extraEnv,
    __hooks: null,
  };
  runInNewContext(
    `globalThis.HTMLInputElement = class HTMLInputElement { constructor(v = '') { this.value = v; this.focused = 0; } focus() { this.focused++; } };\n` +
    `if (typeof globalThis.__nowFn === 'function') { Date.now = () => globalThis.__nowFn(); }\n` +
    `${code}\n;globalThis.__vmJsonParse = JSON.parse;\nglobalThis.__vmArrayBuffer = arr => new Uint8Array(arr).buffer;\n` +
    `globalThis.__vmUint8ClampedArray = len => new Uint8ClampedArray(len);\n` +
    `globalThis.__vmDeferred = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); promise.catch(() => {}); return { promise, resolve, reject }; };`,
    env,
  );
  const exportsObj = env[bundleName];
  const vmValue = value => env.__vmJsonParse(JSON.stringify(value));
  const vmArrayBuffer = arr => env.__vmArrayBuffer(arr);
  const vmUint8ClampedArray = len => env.__vmUint8ClampedArray(len);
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
    const onAfterLayoutEffects = options.onAfterLayoutEffects ?? null;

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
        if (!(at in inst.states)) inst.states[at] = typeof init === 'function' ? init() : init;
        return [inst.states[at], val => {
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
        }];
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
        return hooks.useMemo(() => fn, deps);
      },
      useId() {
        const inst = currentInst;
        const at = inst.idAt++;
        if (!(at in inst.ids)) inst.ids[at] = `pbt-as-id-${mountId}-${inst.path}-${at}`;
        return inst.ids[at];
      },
      useLayoutEffect(cb, deps) {
        const inst = currentInst;
        const at = inst.layoutAt++;
        const prev = inst.layoutEffects[at];
        if (!prev || !sameDeps(prev.deps, deps)) {
          inst.layoutEffects[at] = { cb, deps, pending: true, stop: prev?.stop };
        }
      },
      useEffect(cb, deps) {
        const inst = currentInst;
        const at = inst.passiveAt++;
        const prev = inst.passiveEffects[at];
        if (!prev || !sameDeps(prev.deps, deps)) {
          inst.passiveEffects[at] = { cb, deps, pending: true, stop: prev?.stop };
        }
      },
      useSyncExternalStore(sub, get) {
        const inst = currentInst;
        hooks.useLayoutEffect(() => sub(() => {
          if (mounted && inst.active) {
            dirty = true;
            notifyWaiters();
          }
        }), [sub]);
        return get();
      },
    };

    function renderNode(el, path, visited, visitedRefs) {
      if (el === null || el === undefined || typeof el === 'boolean') return null;
      if (Array.isArray(el)) {
        return Array.from(el).map((child, idx) => {
          const childKey = child && typeof child === 'object' && child.key !== null && child.key !== undefined ? `#${child.key}` : `[${idx}]`;
          return renderNode(child, `${path}${childKey}`, visited, visitedRefs);
        });
      }
      if (typeof el !== 'object') return String(el);
      if (el.type === FRAGMENT) {
        const fragPath = `${path}/F${el.key !== null && el.key !== undefined ? `#${el.key}` : ''}`;
        return renderNode(el.props.children, fragPath, visited, visitedRefs);
      }
      if (typeof el.type === 'function') {
        const key = `${path}:${el.type.name || 'fn'}${el.key !== null && el.key !== undefined ? `#${el.key}` : ''}`;
        let inst = compInstances.get(key);
        if (inst && inst.type !== el.type) {
          unmountComp(inst);
          inst = undefined;
        }
        if (!inst) {
          inst = {
            path: key,
            type: el.type,
            active: true,
            states: [],
            refs: [],
            memos: [],
            layoutEffects: [],
            passiveEffects: [],
            ids: [],
            stateAt: 0,
            refAt: 0,
            memoAt: 0,
            layoutAt: 0,
            passiveAt: 0,
            idAt: 0,
          };
          compInstances.set(key, inst);
        }
        visited.add(key);
        inst.stateAt = inst.refAt = inst.memoAt = inst.layoutAt = inst.passiveAt = inst.idAt = 0;
        const prev = currentInst;
        currentInst = inst;
        let out;
        try {
          out = el.type(el.props);
        } finally {
          currentInst = prev;
        }
        return renderNode(out, key, visited, visitedRefs);
      }
      const hostPath = `${path}/${el.type}${el.key !== null && el.key !== undefined ? `#${el.key}` : ''}`;
      if (el.props?.ref && attachRef) {
        const target = attachRef(el);
        if (target !== undefined) {
          el.props.ref.current = target;
          mountedRefs.set(hostPath, el.props.ref);
          visitedRefs.add(hostPath);
        }
      }
      return {
        type: el.type,
        key: el.key ?? null,
        props: { ...el.props, children: renderNode(el.props?.children, hostPath, visited, visitedRefs) },
      };
    }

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
          // Phase 1: synchronous useLayoutEffect queue (flush synchronous setState re-renders before any passive useEffect!)
          for (const inst of [...compInstances.values()]) {
            for (const eff of inst.layoutEffects) {
              if (eff && eff.pending && inst.active) {
                eff.pending = false;
                runCleanupOnce(eff);
                eff.stop = eff.cb();
              }
            }
          }
          onAfterLayoutEffects?.();
          if (dirty && mounted) continue;
          // Phase 2: passive useEffect queue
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
        if (mounted) {
          assert.equal(dirty, false, `seed=0x0 tag=ui-harness ${exportName}: render failed to settle after 16 passes`);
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
          try {
            if (dirty) renderNow();
            if (predicate(tree)) gate.resolve(tree);
          } catch (err) {
            gate.reject(err);
          }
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
    vmUint8ClampedArray,
    vmDeferred,
    mount,
    disposeAll() { for (const h of handles) h.unmount(); },
  };
}

function makeReviewedEvmTerms(rng, overrides = {}) {
  return {
    network: { id: 'local-evm', chainId: '31337', environment: 'local' },
    deployment: { id: 'escrow-local-v1', address: `0x${randHex(rng, 40)}`, protocolVersion: 1 },
    asset: { id: 'native', kind: 'native', address: null, decimals: 18 },
    orderId: randHex(rng, 64),
    revision: '1',
    sellerNonce: randHex(rng, 64),
    seller: `0x${randHex(rng, 40)}`,
    buyer: `0x${randHex(rng, 40)}`,
    amountBaseUnits: '1000000000000000000',
    acceptBeforeSeconds: '1900000600',
    escrowExpirySeconds: '1900086400',
    agreement: {
      fiatCurrency: 'USD',
      fiatMinorUnits: '5000',
      fiatScale: 2,
      paymentInstructions: `Synthetic ref ${randHex(rng, 8)}`,
      capabilities: [],
    },
    privateAgreementSha256: randHex(rng, 64),
    capabilitiesSha256: '0'.repeat(64),
    unsupportedCapabilities: [],
    ...overrides,
  };
}

function makeTemplateMockServices(host, overrides = {}) {
  return {
    subscribe: () => () => {},
    getSnapshot: () => host.vmValue({ state: 'locked' }),
    selectionScope: () => 1,
    current: host.vmValue({ state: 'locked' }),
    profileId: null,
    listProfiles: () => Promise.resolve(host.vmValue({ ok: true, value: { profileIds: [], truncated: false } })),
    unlock: () => Promise.resolve(host.vmValue({ ok: false, error: { code: 'AUTHENTICATION_FAILED' } })),
    create: () => Promise.resolve(host.vmValue({ ok: false, error: { code: 'LOCKED' } })),
    exportEncrypted: () => Promise.resolve(host.vmValue({ ok: false, error: { code: 'LOCKED' } })),
    restore: () => Promise.resolve(host.vmValue({ ok: false, error: { code: 'LOCKED' } })),
    verifyBackup: () => Promise.resolve(host.vmValue({ ok: false, error: { code: 'LOCKED' } })),
    checkBackupVerification: () => Promise.resolve(host.vmValue({ ok: false, error: { code: 'LOCKED' } })),
    loadTradeTemplates: () => Promise.resolve(host.vmValue({ ok: true, value: { templates: [], repeatDefaultSlot: null } })),
    previewTradeTemplateChange: () => Promise.resolve(host.vmValue({ ok: false, error: { code: 'LOCKED' } })),
    commitTradeTemplateChange: () => Promise.resolve(host.vmValue({ ok: false, error: { code: 'LOCKED' } })),
    cancelTradeTemplateChange: () => Promise.resolve(host.vmValue({ ok: true, value: { cancelled: true } })),
    ...overrides,
  };
}

test('PBT: QrSymbol exact SVG run-length geometry & quiet zone + QrReviewDetails full type/signature/expiry/origin/warning invariants', async () => {
  const SEED = 0x10110001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=ui-qr-display`;

  // 1. QrSymbol independent run-length coalescing & bitmap oracle across boundary and randomized matrices
  const matrices = [
    { name: 'all-zero-21', size: 21, rows: Array.from({ length: 21 }, () => '0'.repeat(21)) },
    { name: 'all-one-21', size: 21, rows: Array.from({ length: 21 }, () => '1'.repeat(21)) },
    { name: 'checker-25', size: 25, rows: Array.from({ length: 25 }, (_, y) => Array.from({ length: 25 }, (__, x) => ((x + y) & 1) ? '1' : '0').join('')) },
  ];
  for (let trial = 0; trial < 20; trial++) {
    const size = [21, 25, 29][trial % 3];
    const p = 0.2 + (trial % 4) * 0.2;
    const rows = Array.from({ length: size }, () => Array.from({ length: size }, () => (rng() < p ? '1' : '0')).join(''));
    matrices.push({ name: `rand-${trial}-${size}`, size, rows });
  }

  for (const mat of matrices) {
    const label = `QR <script>&"${mat.name}"`;
    const html = render(QrSymbol, { matrix: mat, label });
    const fullSize = mat.size + 8;
    const svgXmlns = /<svg\b[^>]*\bxmlns="([^"]+)"/.exec(html)?.[1];
    assert.equal(svgXmlns, 'http://www.w3.org/2000/svg', `${tag} ${mat.name}: SVG xmlns present`);
    assert.ok(html.includes('class="qr-symbol"'), `${tag} ${mat.name}: qr-symbol class present`);
    assert.ok(html.includes('role="img"'), `${tag} ${mat.name}: role=img present`);
    assert.ok(html.includes(`viewBox="0 0 ${fullSize} ${fullSize}"`), `${tag} ${mat.name}: exact 4-module quiet zone viewBox`);
    assert.ok(html.includes(`<rect x="0" y="0" width="${fullSize}" height="${fullSize}" fill="#ffffff"></rect>`), `${tag} ${mat.name}: white background rect`);
    assert.ok(html.includes(`aria-label="${htmlText(label)}"`), `${tag} ${mat.name}: escaped aria-label`);
    assert.equal(html.includes('<script>'), false, `${tag} ${mat.name}: zero script tags`);

    // Independent minimal horizontal run count oracle (kills horizontal run-coalescing regressions)
    let expectedRuns = 0;
    for (const row of mat.rows) {
      for (let x = 0; x < mat.size; x++) {
        if (row[x] === '1' && (x === 0 || row[x - 1] === '0')) expectedRuns++;
      }
    }

    const pathMatch = /<path d="([^"]*)" fill="#000000"><\/path>/.exec(html);
    assert.ok(pathMatch, `${tag} ${mat.name}: black foreground path emitted`);
    const grid = Array.from({ length: mat.size }, () => Array(mat.size).fill('0'));
    const segRe = /M(\d+) (\d+)h(\d+)v1h-(\d+)z/g;
    let parsedLen = 0;
    let segCount = 0;
    let seg;
    while ((seg = segRe.exec(pathMatch[1])) !== null) {
      segCount++;
      parsedLen += seg[0].length;
      const sx = Number(seg[1]) - 4;
      const sy = Number(seg[2]) - 4;
      const w = Number(seg[3]);
      assert.equal(w, Number(seg[4]), `${tag} ${mat.name}: symmetric horizontal close`);
      assert.ok(sx >= 0 && sy >= 0 && sx + w <= mat.size && sy < mat.size, `${tag} ${mat.name}: segment strictly inside quiet zone`);
      for (let x = sx; x < sx + w; x++) {
        assert.equal(grid[sy][x], '0', `${tag} ${mat.name}: no overlapping run segments`);
        grid[sy][x] = '1';
      }
    }
    assert.equal(parsedLen, pathMatch[1].length, `${tag} ${mat.name}: entire path string consists exclusively of canonical segments`);
    assert.equal(segCount, expectedRuns, `${tag} ${mat.name}: exact minimal horizontal run-length coalescing`);
    assert.deepEqual(grid.map(r => r.join('')), mat.rows, `${tag} ${mat.name}: reconstructed bitmap matches input matrix bit-for-bit`);
  }

  // 2. QrReviewDetails across all 5 real decoded INPUTS + synthetic edge cases (signature present/absent, originHint present/null, expiresAt null/number, warnings & display filtering)
  for (const type of Object.keys(INPUTS)) {
    const created = await createQrEnvelope(INPUTS[type], qrDeps(`pbt-qr-${type}`));
    assert.equal(created.ok, true, `${tag} ${type}: createQrEnvelope ok`);
    const encoded = await encodeQrText(created.envelope, qrEncodeDeps());
    assert.equal(encoded.ok, true, `${tag} ${type}: encodeQrText ok`);
    const decoded = await decodeQrText(encoded.text, qrContext());
    assert.equal(decoded.ok, true, `${tag} ${type}: decodeQrText ok`);
    const rev = decoded.review;
    const html = render(QrReviewDetails, { review: rev });
    assert.ok(html.includes(htmlText(q.types[rev.type])), `${tag} ${type}: renders type label`);
    assert.ok(html.includes(htmlText(q.unauthenticated)), `${tag} ${type}: always warns unauthenticated`);
    assert.ok(html.includes(htmlText(rev.requestId)), `${tag} ${type}: renders requestId`);
    assert.ok(html.includes(htmlText(String(rev.createdAt))), `${tag} ${type}: renders createdAt`);
    assert.ok(html.includes(htmlText(rev.payloadSha256)), `${tag} ${type}: renders full payloadSha256`);
    assert.equal(html.includes(htmlText(q.inviteOpen)), type === 'trade-invite', `${tag} ${type}: inviteOpen warning iff trade-invite`);
    assert.equal(html.includes(htmlText(q.noExpiry)), rev.expiresAt === null, `${tag} ${type}: noExpiry iff expiresAt is null`);
    if (rev.expiresAt !== null) {
      assert.ok(html.includes(htmlText(String(rev.expiresAt))), `${tag} ${type}: renders numeric expiresAt`);
    }
    if (rev.originHint === null) {
      assert.equal(html.includes(`<dt>${htmlText(q.origin)}</dt>`), false, `${tag} ${type}: null originHint omits origin row`);
    } else {
      assert.ok(html.includes(`<dt>${htmlText(q.origin)}</dt><dd><bdi dir="ltr">${htmlText(rev.originHint)}</bdi></dd>`), `${tag} ${type}: originHint rendered in ltr bdi`);
    }
    for (const item of rev.display) {
      if (item.field === 'expires-at') continue;
      assert.ok(html.includes(`<dt>${htmlText(q.fields[item.field])}</dt><dd><bdi dir="ltr">${htmlText(item.value)}</bdi></dd>`), `${tag} ${type} field=${item.field}: display item rendered`);
    }
    const liMatches = [...html.matchAll(/<li>([\s\S]*?)<\/li>/g)].map(entry => entry[1]);
    assert.equal(liMatches.length, rev.warnings.length, `${tag} ${type}: warning list item count exact`);
    for (const warning of rev.warnings) {
      assert.ok(liMatches.includes(htmlText(q.warnings[warning])), `${tag} ${type} warning=${warning}: warning copy rendered`);
    }
    assert.doesNotMatch(html, /<a\b|<button\b|<form\b/, `${tag} ${type}: zero interactive links/buttons/forms inside QrReviewDetails`);
  }

  // Edge matrix: signature absent vs unverified, signatureProfile present vs undefined, expires-at filtered from display while other display items & warnings render!
  const baseReview = {
    type: 'trade-invite',
    authenticated: false,
    authority: 'none',
    signature: 'absent',
    signatureProfile: undefined,
    requestId: randHex(rng, 32),
    createdAt: 1800000000,
    expiresAt: 1800000900,
    payloadSha256: randHex(rng, 64),
    originHint: null,
    envelopeBytes: 180,
    display: [
      { field: 'expires-at', value: 'DUPLICATE_SHOULD_FILTER' },
      { field: 'chain', value: 'evm:31337' },
    ],
    warnings: ['unauthenticated', 'origin-hint-display-only'],
  };
  assert.ok(typeof q.warnings['origin-hint-display-only'] === 'string' && q.warnings['origin-hint-display-only'].length > 0, `${tag}: origin-hint-display-only catalog string non-empty`);
  assert.ok(typeof q.warnings['recovery-fingerprint-is-not-a-download'] === 'string' && q.warnings['recovery-fingerprint-is-not-a-download'].length > 0, `${tag}: recovery-fingerprint-is-not-a-download catalog string non-empty`);
  const r0Html = render(QrReviewDetails, { review: baseReview });
  assert.ok(r0Html.includes(htmlText(q.signatureAbsent)), `${tag}: signature=absent renders signatureAbsent`);
  assert.equal(r0Html.includes(`<dt>${htmlText(q.fields['signature-profile'])}</dt>`), false, `${tag}: missing signatureProfile omits row`);
  assert.equal(r0Html.includes('DUPLICATE_SHOULD_FILTER'), false, `${tag}: expires-at filtered from display list`);
  assert.ok(r0Html.includes(`<dt>${htmlText(q.fields.chain)}</dt><dd><bdi dir="ltr">evm:31337</bdi></dd>`), `${tag}: non-expires-at display field rendered`);
  assert.ok(r0Html.includes(`<li>${htmlText(q.warnings['origin-hint-display-only'])}</li>`), `${tag}: origin-hint-display-only warning rendered in list`);

  const r1Html = render(QrReviewDetails, {
    review: {
      ...baseReview,
      type: 'recovery-fingerprint',
      signature: 'unverified',
      signatureProfile: 'ed25519-draft-v1',
      expiresAt: null,
      originHint: 'peer.example.invalid',
      display: [{ field: 'format', value: 'p2p-offramp-backup/v1' }],
      warnings: ['unauthenticated', 'recovery-fingerprint-is-not-a-download'],
    },
  });
  assert.ok(r1Html.includes(htmlText(q.signatureUnverified)), `${tag}: signature=unverified renders signatureUnverified`);
  assert.ok(r1Html.includes('ed25519-draft-v1'), `${tag}: signatureProfile rendered when supplied`);
  assert.ok(r1Html.includes(htmlText(q.noExpiry)), `${tag}: null expiresAt renders noExpiry`);
  assert.ok(r1Html.includes('peer.example.invalid'), `${tag}: originHint rendered`);
  assert.ok(r1Html.includes(`<dt>${htmlText(q.fields.format)}</dt><dd><bdi dir="ltr">p2p-offramp-backup/v1</bdi></dd>`), `${tag}: recovery format display item rendered`);
  assert.ok(r1Html.includes(`<li>${htmlText(q.warnings['recovery-fingerprint-is-not-a-download'])}</li>`), `${tag}: recovery warning rendered`);
  assert.equal(r1Html.includes(htmlText(q.inviteOpen)), false, `${tag}: non-invite omits inviteOpen`);
});

test('PBT: Pages.tsx live pageTitle getters, UnavailablePage, Settings prop forwarding, LocaleSelector, Home wasUnlocked/focus/unlock transitions, and Recovery wiring', async () => {
  const SEED = 0x10120001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=ui-pages`;
  const pidA = randHex(rng, 32);
  const pidB = randHex(rng, 32);

  // 1. pageTitle frozen live getter descriptors on host module
  assert.equal(Object.isFrozen(pageTitle), true, `${tag}: pageTitle is frozen`);
  const titleKeys = ['home', 'offers', 'trade', 'recovery', 'settings', 'unknown'];
  for (const k of titleKeys) {
    const desc = Object.getOwnPropertyDescriptor(pageTitle, k);
    assert.equal(typeof desc?.get, 'function', `${tag} key=${k}: pageTitle property is a live getter`);
    assert.equal(desc?.enumerable, true, `${tag} key=${k}: pageTitle getter is enumerable`);
  }
  assert.deepEqual(
    Object.fromEntries(titleKeys.map(k => [k, pageTitle[k]])),
    { home: m.homeTitle, offers: m.offersTitle, trade: m.tradeTitle, recovery: m.recoveryTitle, settings: m.settingsTitle, unknown: m.unknownTitle },
    `${tag}: pageTitle getters return exact live catalog titles`,
  );

  // 2. UnavailablePage across all 3 pages (verifying negative tradeHelp & offersHelp checks!)
  for (const [page, intro, hasOffersHelp, hasTradeHelp] of [
    ['offers', m.offersIntro, true, false],
    ['trade', m.tradeIntro, false, true],
    ['unknown', m.unknownHelp, false, false],
  ]) {
    const html = render(UnavailablePage, { page });
    assert.ok(html.includes(htmlText(intro)), `${tag} page=${page}: exact intro`);
    assert.equal(html.includes(htmlText(m.offersHelp)), hasOffersHelp, `${tag} page=${page}: offersHelp matches`);
    assert.equal(html.includes(htmlText(m.tradeHelp)), hasTradeHelp, `${tag} page=${page}: tradeHelp matches`);
    assert.ok(html.includes('href="#/home"') && html.includes('href="#/recovery"'), `${tag} page=${page}: navigation links present`);
  }

  // 3. Settings SSR composition across ALL 7 child sections with production-accurate contracts
  const mockAppLink = 'https://app.example.invalid/offramp/';
  const ssrDiag = {
    collectDiagnostics: () => ({ ok: true, value: { configured: true, events: [], warnings: [] } }),
    previewExport: () => ({ ok: false, error: { code: 'INVALID_INPUT' } }),
    confirmExport: () => ({ ok: false, error: { code: 'INVALID_INPUT' } }),
    clearDiagnostics: () => ({ ok: true, value: undefined }),
  };
  const ssrUpdates = {
    checkForUpdate: () => Promise.resolve({ kind: 'none' }),
    acceptUpdate: () => Promise.resolve({ ok: false, error: { code: 'UNCONFIGURED' } }),
    cancel() {},
  };
  const settingsHtml = render(Settings, {
    services: null,
    diagnostics: ssrDiag,
    updates: ssrUpdates,
    appLink: mockAppLink,
    endpoints: null,
    scope: 3,
  });
  for (const expectedHeading of [
    m.settingsIntro, m.privacyTitle, m.trustTitle, m.framingTitle, m.localeTitle,
    m.retentionTitle,
    englishGroup('updates').title,
    m.shareAppTitle,
    englishGroup('diagnostics').title,
  ]) {
    assert.ok(settingsHtml.includes(htmlText(expectedHeading)), `${tag}: Settings composes section "${expectedHeading}"`);
  }
  const shareUrlVal = /<input\b[^>]*\bid="generic-app-url"[^>]*\bvalue="([^"]+)"/.exec(settingsHtml)?.[1];
  assert.equal(shareUrlVal, mockAppLink, `${tag}: Settings forwards appLink to GenericAppShare`);

  // 4. Mounted PagesBundle (compiled with RTL fixture to prove live pageTitle getters + Settings live prop forwarding + LocaleSelector + Home + Recovery!)
  const host = createHookHost(pagesCode, 'PagesBundle');
  try {
    // 4a. Live pageTitle getters switch atomically when localeStore selects 'fixture-rtl'!
    const { pageTitle: vmPageTitle, localeStore: vmLocaleStore } = host.exportsObj;
    vmLocaleStore.select('fixture-rtl');
    try {
      assert.equal(vmPageTitle.home, `[DRAFT ${m.homeTitle}]`, `${tag}: pageTitle.home live getter reflects fixture-rtl`);
      assert.equal(vmPageTitle.recovery, `[DRAFT ${m.recoveryTitle}]`, `${tag}: pageTitle.recovery live getter reflects fixture-rtl`);
      assert.equal(vmPageTitle.settings, `[DRAFT ${m.settingsTitle}]`, `${tag}: pageTitle.settings live getter reflects fixture-rtl`);
    } finally {
      vmLocaleStore.select('en');
    }
    assert.equal(vmPageTitle.home, m.homeTitle, `${tag}: pageTitle.home restores English source after switch back`);

    // 4a-ii. Mounted Settings proves EVERY prop (endpoints, services, scope, updates, diagnostics, appLink) is forwarded to its child panel (H4)!
    let diagCollectCalls = 0;
    let diagClearCalls = 0;
    let updateCheckCalls = 0;
    let updateCancelCalls = 0;
    let endpointSubCalls = 0;
    let endpointUnsubCalls = 0;
    let endpointReadCalls = 0;
    const settingsServices = makeTemplateMockServices(host, {
      getSnapshot: () => host.vmValue({ state: 'unlocked' }),
      current: host.vmValue({ state: 'unlocked' }),
      profileId: pidA,
      selectionScope: () => 3,
    });
    const settingsEndpoints = {
      services: settingsServices,
      scope: 3,
      port: {
        generation: 3,
        subscribeInvalidation: () => { endpointSubCalls++; return () => { endpointUnsubCalls++; }; },
        read: () => {
          endpointReadCalls++;
          const now = Math.floor(performance.now());
          return host.vmValue({
            version: 1,
            generation: 3,
            observedAt: now,
            expiresAt: now + 20_000,
            endpoints: [{
              channel: 'relay',
              id: 'relay-1',
              configuredUrl: 'wss://relay.example.invalid/ws',
              connectionUrl: null,
            }],
          });
        },
      },
    };
    const settingsDiagnostics = {
      collectDiagnostics: () => { diagCollectCalls++; return host.vmValue({ ok: true, value: { configured: true, events: [], warnings: [] } }); },
      previewExport: () => host.vmValue({ ok: false, error: { code: 'INVALID_INPUT' } }),
      confirmExport: () => host.vmValue({ ok: false, error: { code: 'INVALID_INPUT' } }),
      clearDiagnostics: () => { diagClearCalls++; return host.vmValue({ ok: true, value: undefined }); },
    };
    const settingsUpdates = {
      checkForUpdate: () => { updateCheckCalls++; return Promise.resolve(host.vmValue({ kind: 'none' })); },
      acceptUpdate: () => Promise.resolve(host.vmValue({ ok: false, error: { code: 'UNCONFIGURED' } })),
      cancel: () => { updateCancelCalls++; },
    };
    const instSet = host.mount('Settings', {
      endpoints: settingsEndpoints,
      diagnostics: settingsDiagnostics,
      services: settingsServices,
      scope: 3,
      updates: settingsUpdates,
      appLink: mockAppLink,
    });
    const diagText = englishGroup('diagnostics');
    const updText = englishGroup('updates');
    const privText = englishGroup('privacy');
    const showEndpointsBtn = findNodes(instSet.tree, n => n.type === 'button' && textOf(n) === privText.showEndpoints)[0];
    assert.ok(showEndpointsBtn, `${tag}: Settings forwards endpoints, services, and matching scope enabling EndpointDisclosure`);
    showEndpointsBtn.props.onClick();
    instSet.flush();
    assert.ok(endpointSubCalls >= 1, `${tag}: expanding EndpointDisclosure subscribes to forwarded endpoints.port`);
    assert.ok(endpointReadCalls >= 1, `${tag}: expanding EndpointDisclosure reads PrivacyEndpointPort snapshot`);
    assert.ok(
      findNodes(instSet.tree, n => n.type === 'code' || n.type === 'bdi').map(textOf).some(txt => txt === 'wss://relay.example.invalid'),
      `${tag}: PrivacyEndpointPort observed origin renders in EndpointDisclosure`,
    );
    assert.ok(diagCollectCalls >= 1, `${tag}: Settings forwards diagnostics to DiagnosticsPanel (collectDiagnostics ran on mount)`);
    assert.equal(textOf(instSet.tree).includes(diagText.unconfigured), false, `${tag}: configured diagnostics omits unconfigured warning`);
    const clearDiagBtn = findNodes(instSet.tree, n => n.type === 'button' && textOf(n) === diagText.clear)[0];
    assert.equal(clearDiagBtn.props.disabled, false, `${tag}: DiagnosticsPanel clear button enabled when diagnostics forwarded`);
    clearDiagBtn.props.onClick();
    assert.equal(diagClearCalls, 1, `${tag}: clicking Clear invokes forwarded diagnostics.clearDiagnostics()`);
    const checkUpdBtn = findNodes(instSet.tree, n => n.type === 'button' && textOf(n) === updText.check)[0];
    assert.equal(checkUpdBtn.props.disabled, false, `${tag}: SignedUpdatePanel check button enabled when updates controller forwarded`);
    checkUpdBtn.props.onClick();
    await instSet.waitFor(tree => updateCheckCalls === 1 && textOf(tree).includes(updText.none), 'Settings updates.checkForUpdate completed');
    assert.equal(updateCheckCalls, 1, `${tag}: clicking Check invokes forwarded updates.checkForUpdate()`);
    assert.equal(
      findNodes(instSet.tree, n => n.type === 'input' && n.props.id === 'generic-app-url')[0]?.props.value,
      mockAppLink,
      `${tag}: mounted Settings forwards appLink to GenericAppShare`,
    );
    assert.equal(textOf(instSet.tree).includes(m.retentionLocked), false, `${tag}: unlocked services forwarded to RetentionPreviewPanel omits retentionLocked`);
    instSet.unmount();
    assert.equal(endpointUnsubCalls, endpointSubCalls, `${tag}: Settings unmount unsubscribes endpoints invalidation port`);
    assert.ok(updateCancelCalls >= 1, `${tag}: Settings unmount cancels forwarded updates controller`);

    // 4b. LocaleSelector: valid 'source-draft' display, distinct select value ('fixture-rtl') vs Use Source ('en'), <option lang/dir>, and unmount cleanup!
    const selectedLocales = [];
    let locSnap = host.vmValue({ id: 'en', locale: 'en', direction: 'ltr', display: 'source-draft', fallback: false });
    let locOptions = host.vmValue([{ id: 'en', locale: 'en', direction: 'ltr', display: 'source-draft' }]);
    const locSubs = new Set();
    const locStore = {
      subscribe: fn => { locSubs.add(fn); return () => locSubs.delete(fn); },
      getSnapshot: () => locSnap,
      available: () => locOptions,
      select(id) { selectedLocales.push(id); },
    };
    const instLoc = host.mount('LocaleSelector', { store: locStore });
    assert.equal(locSubs.size, 1, `${tag}: LocaleSelector subscribes to store`);
    assert.deepEqual(findNodes(instLoc.tree, n => n.type === 'select'), [], `${tag}: single locale option omits <select>`);
    assert.equal(textOf(instLoc.tree).includes(m.localeFixture), false, `${tag}: source-draft display omits fixture note`);
    assert.equal(textOf(instLoc.tree).includes(m.localeFallback), false, `${tag}: non-fallback omits fallback notice`);

    locOptions = host.vmValue([
      { id: 'en', locale: 'en', direction: 'ltr', display: 'source-draft' },
      { id: 'fixture-rtl', locale: 'ar', direction: 'rtl', display: 'development-fixture' },
    ]);
    locSnap = host.vmValue({ id: 'fixture-rtl', locale: 'ar', direction: 'rtl', display: 'development-fixture', fallback: true });
    for (const fn of [...locSubs]) fn();
    instLoc.flush();
    const sel = findNodes(instLoc.tree, n => n.type === 'select' && n.props.id === 'locale-choose')[0];
    assert.ok(sel, `${tag}: >1 options renders locale-choose select`);
    const opts = findNodes(sel, n => n.type === 'option');
    assert.deepEqual(opts.map(o => ({ value: o.props.value, lang: o.props.lang, dir: o.props.dir, text: textOf(o) })), [
      { value: 'en', lang: 'en', dir: 'ltr', text: 'en' },
      { value: 'fixture-rtl', lang: 'ar', dir: 'rtl', text: 'ar (fixture-rtl)' },
    ], `${tag}: <option> elements emit exact value, lang, dir, and fixture suffix`);
    assert.ok(textOf(instLoc.tree).includes(m.localeFixture), `${tag}: development-fixture renders localeFixture note`);
    assert.ok(textOf(instLoc.tree).includes(m.localeFallback), `${tag}: fallback renders localeFallback status`);
    sel.props.onChange({ currentTarget: { value: 'fixture-rtl' } });
    findNodes(instLoc.tree, n => n.type === 'button' && textOf(n) === m.localeUseSource)[0].props.onClick();
    assert.deepEqual(selectedLocales, ['fixture-rtl', 'en'], `${tag}: select change passes event.currentTarget.value and Use Source passes 'en'`);
    instLoc.unmount();
    assert.equal(locSubs.size, 0, `${tag}: LocaleSelector unmount cleans up subscription`);

    // 4c. Home mounted lifecycle: services=null, already-unlocked wasUnlocked guard (Pages.tsx:33), restoredProfileId handoff, unlock/create focus return, m.created(pidB) notice, setCreatedId('') clear, and open->none reset on unlock!
    let listCalls = 0;
    const baseServices = makeTemplateMockServices(host, {
      listProfiles: () => { listCalls++; return Promise.resolve(host.vmValue({ ok: true, value: { profileIds: [pidA], truncated: false } })); },
      create: () => Promise.resolve(host.vmValue({ ok: true, value: { profileId: pidB } })),
      restore: () => Promise.resolve(host.vmValue({ ok: true, value: { newProfileId: pidB, records: 3 } })),
    });

    const instHomeNull = host.mount('Home', { services: null, unlocked: false, restoredProfileId: '', onSelectionConsumed() {} });
    assert.ok(textOf(instHomeNull.tree).includes(m.unavailable), `${tag}: Home with null services shows unavailable`);
    assert.deepEqual(findNodes(instHomeNull.tree, n => n.type === 'button'), [], `${tag}: Home with null services renders 0 buttons`);
    instHomeNull.unmount();

    // Already-unlocked mount with restoredProfileId MUST NOT consume selection (wasUnlocked = useRef(unlocked), Pages.tsx:33-39)
    let consumedAlready = 0;
    const instHomeAlready = host.mount('Home', {
      services: baseServices,
      unlocked: true,
      restoredProfileId: pidA,
      onSelectionConsumed: () => { consumedAlready++; },
    });
    assert.equal(consumedAlready, 0, `${tag}: arriving unlocked does not consume restoredProfileId (Pages.tsx:33)`);
    assert.ok(textOf(instHomeAlready.tree).includes(m.restoredSelection(pidA)), `${tag}: already-unlocked Home shows restoredSelection`);
    assert.ok(textOf(instHomeAlready.tree).includes(m.lockToOpenRestored), `${tag}: already-unlocked Home shows lockToOpenRestored`);
    assert.deepEqual(findNodes(instHomeAlready.tree, n => n.type === 'form'), [], `${tag}: already-unlocked Home does not render UnlockForm`);
    instHomeAlready.unmount();

    const focusLog = [];
    let consumed = 0;
    const createFields = { passphrase: { value: '' }, confirm: { value: '' }, consent: { checked: false } };
    const createFormEl = {
      elements: { namedItem: k => createFields[k] ?? null },
      reset() { createFields.passphrase.value = ''; createFields.confirm.value = ''; createFields.consent.checked = false; },
      querySelector() { return { focus() {} }; },
    };
    const instHome = host.mount('Home', {
      services: baseServices,
      unlocked: false,
      restoredProfileId: pidA,
      onSelectionConsumed: () => { consumed++; },
    }, {
      attachRef(el) {
        if (el.type === 'button' && textOf(el) === m.unlock) return { focus() { focusLog.push('unlock'); } };
        if (el.type === 'button' && textOf(el) === m.create) return { focus() { focusLog.push('create'); } };
        if (el.type === 'form') return createFormEl;
        return undefined;
      },
    });
    assert.ok(textOf(instHome.tree).includes(m.restoredSelection(pidA)), `${tag}: restoredProfileId displays restoredSelection status`);
    assert.equal(findNodes(instHome.tree, n => n.type === 'form' && n.props['aria-label'] === m.unlock).length, 1, `${tag}: restoredProfileId auto-opens UnlockForm`);
    assert.equal(textOf(instHome.tree).includes(m.lockToOpenRestored), false, `${tag}: locked Home omits lockToOpenRestored`);

    // Cancel UnlockForm calls onSelectionConsumed and returns focus to unlockButton!
    findNodes(instHome.tree, n => n.type === 'button' && textOf(n) === m.cancel)[0].props.onClick();
    instHome.flush();
    assert.equal(consumed, 1, `${tag}: cancelling UnlockForm invokes onSelectionConsumed`);
    assert.deepEqual(focusLog, ['unlock'], `${tag}: closing UnlockForm returns focus to unlockButton`);

    // Open CreateForm -> submit create -> onDone(pidB) sets createdId, returns focus to createButton; unlock displays m.created(pidB)!
    findNodes(instHome.tree, n => n.type === 'button' && textOf(n) === m.create)[0].props.onClick();
    instHome.flush();
    assert.equal(findNodes(instHome.tree, n => n.type === 'form' && n.props['aria-label'] === m.create).length, 1, `${tag}: clicking Create opens CreateForm`);
    createFields.passphrase.value = 'valid-passphrase-1234';
    createFields.confirm.value = 'valid-passphrase-1234';
    createFields.consent.checked = true;
    findNodes(instHome.tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {}, currentTarget: createFormEl });
    await instHome.waitFor(tree => findNodes(tree, n => n.type === 'button' && textOf(n) === m.create).length === 1, 'CreateForm closed after create');
    assert.deepEqual(focusLog, ['unlock', 'create'], `${tag}: closing CreateForm returns focus to createButton`);

    // Transition unlocked false -> true immediately after CreateForm: renders m.created(pidB) + m.unlockedHelp + m.lockToOpenRestored + consumes selection!
    instHome.rerender({ services: baseServices, unlocked: true, restoredProfileId: pidA, onSelectionConsumed: () => { consumed++; } });
    assert.equal(consumed, 2, `${tag}: unlocked false->true transition calls onSelectionConsumed`);
    assert.ok(textOf(instHome.tree).includes(m.created(pidB)), `${tag}: unlocked Home displays newly created profile notice m.created(pidB) (Pages.tsx:53)`);
    assert.ok(textOf(instHome.tree).includes(m.unlockedHelp), `${tag}: unlocked Home displays unlockedHelp`);
    assert.ok(textOf(instHome.tree).includes(m.lockToOpenRestored), `${tag}: unlocked Home with restoredProfileId displays lockToOpenRestored`);

    // Transition back locked -> open UnlockForm (clears createdId via Pages.tsx:57) -> transition unlocked false -> true:
    // Proves Pages.tsx:39 calls setOpen('none') AND Pages.tsx:57 cleared createdId!
    instHome.rerender({ services: baseServices, unlocked: false, restoredProfileId: '', onSelectionConsumed: () => { consumed++; } });
    findNodes(instHome.tree, n => n.type === 'button' && textOf(n) === m.unlock)[0].props.onClick();
    instHome.flush();
    assert.equal(findNodes(instHome.tree, n => n.type === 'form' && n.props['aria-label'] === m.unlock).length, 1, `${tag}: UnlockForm open before unlock transition`);
    instHome.rerender({ services: baseServices, unlocked: true, restoredProfileId: '', onSelectionConsumed: () => { consumed++; } });
    assert.equal(consumed, 3, `${tag}: second unlock transition calls onSelectionConsumed`);
    assert.equal(textOf(instHome.tree).includes(m.created(pidB)), false, `${tag}: clicking Unlock cleared prior createdId (Pages.tsx:57)`);
    instHome.rerender({ services: baseServices, unlocked: false, restoredProfileId: '', onSelectionConsumed: () => { consumed++; } });
    assert.deepEqual(findNodes(instHome.tree, n => n.type === 'form'), [], `${tag}: setOpen('none') on unlock keeps UnlockForm closed after subsequent lock (Pages.tsx:39)`);
    assert.equal(findNodes(instHome.tree, n => n.type === 'button' && textOf(n) === m.unlock).length, 1, `${tag}: locked Home returns to Unlock/Create action buttons`);
    instHome.unmount();

    // 4d. Recovery mounted lifecycle: null services renders exact 3 unavailable paragraphs; supplied services bumps ExportForm refresh on restore!
    const instRecNull = host.mount('Recovery', { services: null, onOpenRestored() {} });
    assert.deepEqual(findNodes(instRecNull.tree, n => n.type === 'form'), [], `${tag}: Recovery with null services renders 0 forms`);
    assert.equal(
      findNodes(instRecNull.tree, n => n.type === 'p' && textOf(n) === m.unavailable).length,
      3,
      `${tag}: Recovery with null services renders exact 3 unavailable paragraphs`,
    );
    instRecNull.unmount();

    const listBefore = listCalls;
    const restoreFields = {
      file: { value: 'b.json', files: [{ size: 3, async arrayBuffer() { return host.vmArrayBuffer([1, 2, 3]); } }] },
      source: { value: 'SRC' }, passphrase: { value: 'PASS123456789' }, confirm: { value: 'PASS123456789' }, consent: { checked: true },
    };
    const restoreFormEl = { elements: { namedItem: k => restoreFields[k] ?? null }, reset() {} };
    const openedRestored = [];
    const instRec = host.mount('Recovery', { services: baseServices, onOpenRestored: id => openedRestored.push(id) }, {
      attachRef: el => (el.type === 'form' && el.props['aria-label'] === m.restoreTitle ? restoreFormEl : undefined),
    });
    assert.equal(listCalls, listBefore + 1, `${tag}: Recovery mounts ExportForm triggering initial listProfiles`);
    findNodes(instRec.tree, n => n.type === 'form' && n.props['aria-label'] === m.restoreTitle)[0].props.onSubmit({ preventDefault() {}, currentTarget: restoreFormEl });
    await instRec.waitFor(tree => listCalls === listBefore + 2 && textOf(tree).includes(m.openRestored), 'Recovery restore bumps ExportForm refresh');
    assert.equal(listCalls, listBefore + 2, `${tag}: RestoreForm onInventoryChanged bumps ExportForm refresh prop`);
    findNodes(instRec.tree, n => n.type === 'button' && textOf(n) === m.openRestored)[0].props.onClick();
    assert.deepEqual(openedRestored, [pidB], `${tag}: Recovery forwards onOpenRestored callback`);
    instRec.unmount();
  } finally {
    host.disposeAll();
  }
});

test('PBT: App.tsx routing, focus/title/lang/online/listener cleanup, command concurrency & error codes, scope layout effects, drafts & trade route, isProfileId guard, and useScreenCounts', async () => {
  const SEED = 0x10130001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=ui-app-shell`;
  const validPid = randHex(rng, 32);
  const tradeLocalId = 'trade_route_1111';
  const reviewedTerms = makeReviewedEvmTerms(rng);

  const winListeners = new Map();
  const docListeners = new Map();
  const mockLocation = { hash: '#/home' };
  const mockDoc = {
    title: '',
    documentElement: { lang: '', dir: '' },
    visibilityState: 'visible',
    addEventListener(name, fn) { if (!docListeners.has(name)) docListeners.set(name, new Set()); docListeners.get(name).add(fn); },
    removeEventListener(name, fn) { docListeners.get(name)?.delete(fn); },
    getElementById: () => null,
    body: { append() {} },
    createElement: () => ({ href: '', download: '', rel: '', click() {}, remove() {} }),
  };
  let isOnline = true;
  const host = createHookHost(appCode, 'AppBundle', {
    document: mockDoc,
    window: {
      location: mockLocation,
      addEventListener(name, fn) { if (!winListeners.has(name)) winListeners.set(name, new Set()); winListeners.get(name).add(fn); },
      removeEventListener(name, fn) { winListeners.get(name)?.delete(fn); },
      setTimeout, clearTimeout, setInterval, clearInterval,
    },
    navigator: { get onLine() { return isOnline; } },
  });
  try {
    // 1. starting=true vs starting=false without startupError (m.unavailable) vs startupError ('TIMEOUT') + StartupCompatibilityNotice
    const compatSnap = host.vmValue({
      mode: 'runtime-candidate',
      storageAccess: 'available',
      required: {
        'secure-context': 'present',
        webcrypto: 'present',
        'bounded-worker': 'present',
        indexeddb: 'present',
        'file-import': 'present',
        'file-export': 'present',
      },
    });
    const instStarting = host.mount('App', { services: null, starting: true, startupCapabilities: compatSnap });
    assert.ok(textOf(instStarting.tree).includes(m.starting), `${tag}: starting=true shows starting notice`);
    assert.deepEqual(findNodes(instStarting.tree, n => n.props?.role === 'alert'), [], `${tag}: starting=true omits unavailable role=alert`);
    instStarting.rerender({ services: null, starting: false, startupCapabilities: compatSnap });
    assert.deepEqual(findNodes(instStarting.tree, n => n.props?.role === 'alert').map(textOf), [m.unavailable], `${tag}: !services without startupError shows m.unavailable alert`);
    instStarting.rerender({ services: null, starting: false, startupError: 'TIMEOUT', startupCapabilities: compatSnap });
    assert.deepEqual(findNodes(instStarting.tree, n => n.props?.role === 'alert').map(textOf), [errorMessage('TIMEOUT')], `${tag}: startupError maps via errorMessage`);
    assert.ok(textOf(instStarting.tree).includes(englishGroup('compatibility').recoveryTitle), `${tag}: runtimeUnavailable renders StartupCompatibilityNotice`);
    instStarting.unmount();

    // 2. Full mounted App with services (incl. TemplatePort) + trade controller!
    let vaultState = host.vmValue({ state: 'unlocked' });
    let scopeVal = 1;
    const svcSubs = new Set();
    const svcSubOrder = [];
    const emitSvc = () => { for (const fn of [...svcSubs]) fn(); };
    const emitAppOnlySvc = () => { for (const fn of svcSubOrder.slice(0, 2)) if (svcSubs.has(fn)) fn(); };
    let pendingStatus = null;
    let pendingLock = null;
    let statusCalls = 0;
    let lockCalls = 0;
    let nextRestorePid = 'AABBCCDDEEFF00112233445566778899';
    let templateLoadCalls = 0;
    let pendingTemplates = null;
    let lastTemplatesSignal = null;
    const services = makeTemplateMockServices(host, {
      subscribe: fn => {
        svcSubs.add(fn);
        svcSubOrder.push(fn);
        return () => {
          svcSubs.delete(fn);
          const idx = svcSubOrder.indexOf(fn);
          if (idx >= 0) svcSubOrder.splice(idx, 1);
        };
      },
      getSnapshot: () => vaultState,
      get current() { return vaultState; },
      get profileId() { return vaultState.state === 'unlocked' ? validPid : null; },
      selectionScope: () => scopeVal,
      status() { statusCalls++; return pendingStatus.promise; },
      lock() { lockCalls++; return pendingLock.promise; },
      restore: () => Promise.resolve(host.vmValue({ ok: true, value: { newProfileId: nextRestorePid, records: 1 } })),
      loadTradeTemplates: signal => {
        templateLoadCalls++;
        lastTemplatesSignal = signal ?? null;
        if (pendingTemplates) return pendingTemplates.promise;
        return Promise.resolve(host.vmValue({ ok: true, value: { templates: [], repeatDefaultSlot: null } }));
      },
    });

    let forgetSavedCalls = 0;
    let tradeSnap = host.vmValue({
      registry: { kind: 'ready', label: 'synthetic-demo', trust: null, samples: [] },
      job: { kind: 'idle' },
      reviews: [{ localId: tradeLocalId, savedId: null, loaded: false, source: 'file', review: reviewedTerms }],
      saved: { kind: 'idle' },
      unreviewable: [],
      persistence: { unlocked: true, kind: 'idle' },
      favorites: { kind: 'idle' },
    });
    const tradeSubs = new Set();
    const trade = {
      subscribe: fn => { tradeSubs.add(fn); return () => tradeSubs.delete(fn); },
      getSnapshot: () => tradeSnap,
      forgetSaved() { forgetSavedCalls++; },
      nowSeconds: () => '1800000000',
    };

    let mainFocusCount = 0;
    let titleFocusCount = 0;
    let layoutCheckCallback = null;
    const restoreFields = {
      file: { value: 'b.json', files: [{ size: 3, async arrayBuffer() { return host.vmArrayBuffer([1, 2, 3]); } }] },
      source: { value: 'S' }, passphrase: { value: 'PASS123456789' }, confirm: { value: 'PASS123456789' }, consent: { checked: true },
    };
    const restoreFormEl = { elements: { namedItem: k => restoreFields[k] ?? null }, reset() {} };
    const inst = host.mount('App', { services, trade }, {
      attachRef(el) {
        if (el.type === 'main') return { focus() { mainFocusCount++; } };
        if (el.type === 'h1') return { focus() { titleFocusCount++; } };
        if (el.type === 'form' && el.props['aria-label'] === m.restoreTitle) return restoreFormEl;
        return undefined;
      },
      onAfterLayoutEffects() {
        layoutCheckCallback?.();
      },
    });

    // Verify all listeners registered BEFORE unmount!
    assert.equal(winListeners.get('hashchange')?.size, 1, `${tag}: App registers 1 hashchange listener`);
    assert.equal(winListeners.get('online')?.size, 1, `${tag}: App registers 1 online listener`);
    assert.equal(winListeners.get('offline')?.size, 1, `${tag}: App registers 1 offline listener`);
    assert.equal(winListeners.get('pagehide')?.size, 1, `${tag}: useScreenCounts registers 1 pagehide listener`);
    assert.equal(winListeners.get('pageshow')?.size, 1, `${tag}: useScreenCounts registers 1 pageshow listener`);
    assert.equal(docListeners.get('visibilitychange')?.size, 1, `${tag}: useScreenCounts registers 1 visibilitychange listener`);

    // Initial mount sets document.title, lang/dir, aria-current="page" on home, syntheticDemo badge, online status, and does NOT focus h1!
    assert.equal(mockDoc.title, `${m.homeTitle} · ${m.appName}`, `${tag}: document.title matches home route`);
    assert.equal(mockDoc.documentElement.lang, 'en', `${tag}: html lang synced from localeStore`);
    assert.equal(mockDoc.documentElement.dir, 'ltr', `${tag}: html dir synced from localeStore`);
    assert.equal(titleFocusCount, 0, `${tag}: initial route mount does not steal focus to h1`);
    assert.deepEqual(
      findNodes(inst.tree, n => n.type === 'a' && n.props['aria-current'] === 'page').map(n => n.props.href),
      ['#/home'],
      `${tag}: aria-current=page marks active home nav link`,
    );
    assert.ok(textOf(inst.tree).includes(m.syntheticDemo), `${tag}: synthetic-demo badge rendered`);
    assert.ok(textOf(inst.tree).includes(m.online), `${tag}: online indicator rendered`);

    // Skip link prevents default and focuses main
    let prevented = 0;
    findNodes(inst.tree, n => n.type === 'a' && n.props.className === 'skip-link')[0].props.onClick({ preventDefault() { prevented++; } });
    assert.equal(prevented, 1, `${tag}: skip-link calls preventDefault`);
    assert.equal(mainFocusCount, 1, `${tag}: skip-link focuses main element`);

    // Online/offline toggle live via window events
    isOnline = false;
    for (const fn of [...winListeners.get('offline')]) fn();
    inst.flush();
    assert.ok(textOf(inst.tree).includes(m.offline), `${tag}: offline event switches header indicator to offline`);
    isOnline = true;
    for (const fn of [...winListeners.get('online')]) fn();
    inst.flush();
    assert.ok(textOf(inst.tree).includes(m.online), `${tag}: online event restores header indicator to online`);

    // Testnet & testnet-local-proof badges
    for (const [label, expectedBadge] of [
      ['sepolia-testnet', m.testnet],
      ['sepolia-local-proof', m.testnetLocalProof],
    ]) {
      tradeSnap = host.vmValue({ ...tradeSnap, registry: { kind: 'ready', label, trust: { keyId: 'k1', sequence: 1, expiresAt: 1900000000 }, samples: [] } });
      for (const fn of [...tradeSubs]) fn();
      inst.flush();
      assert.ok(textOf(inst.tree).includes(expectedBadge), `${tag} label=${label}: renders exact environment badge`);
    }

    // Command concurrency & REAL RuntimeErrorCode ('AUTHENTICATION_FAILED') checks (App.tsx:100-112):
    const refreshBtn = (tree = inst.tree) => findNodes(tree, n => n.type === 'button' && textOf(n) === m.refresh)[0];
    const lockBtn = (tree = inst.tree) => findNodes(tree, n => n.type === 'button' && textOf(n) === m.lock)[0];

    // (a) Positive App.tsx:106 check: non-superseded status returning !ok sets real AUTHENTICATION_FAILED notice (distinct from PROTOCOL_ERROR)!
    assert.notEqual(errorMessage('AUTHENTICATION_FAILED'), errorMessage('PROTOCOL_ERROR'), `${tag}: AUTHENTICATION_FAILED maps to distinct copy`);
    pendingStatus = host.vmDeferred();
    try {
      refreshBtn().props.onClick();
      inst.flush();
      assert.equal(statusCalls, 1, `${tag}: Refresh dispatches services.status()`);
      pendingStatus.resolve(host.vmValue({ ok: false, error: { code: 'AUTHENTICATION_FAILED' } }));
      await inst.waitFor(tree => findNodes(tree, n => n.props?.role === 'alert').map(textOf).includes(errorMessage('AUTHENTICATION_FAILED')), 'AUTHENTICATION_FAILED alert');
      assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [errorMessage('AUTHENTICATION_FAILED')], `${tag}: App.tsx:106 renders AUTHENTICATION_FAILED notice`);
      assert.equal(refreshBtn().props.disabled, false, `${tag}: pending clears after status settles`);
    } finally {
      pendingStatus.resolve(host.vmValue({ ok: true, value: { state: 'unlocked' } }));
      pendingStatus = null;
    }

    // (b) Preemption: Lock preempts pending status; superseded status returning AUTHENTICATION_FAILED is ignored; Lock rejection sets PROTOCOL_ERROR & resets locking.current!
    pendingStatus = host.vmDeferred();
    pendingLock = host.vmDeferred();
    try {
      refreshBtn().props.onClick();
      inst.flush();
      assert.equal(statusCalls, 2, `${tag}: second Refresh dispatches services.status()`);
      assert.equal(refreshBtn().props.disabled, true, `${tag}: Refresh disabled while status pending`);
      assert.equal(lockBtn().props.disabled, false, `${tag}: Lock stays enabled while status pending (App.tsx:128)`);
      assert.ok(textOf(inst.tree).includes(m.refreshing), `${tag}: displays refreshing status`);
      refreshBtn().props.onClick();
      assert.equal(statusCalls, 2, `${tag}: duplicate status ignored while pending`);

      lockBtn().props.onClick();
      inst.flush();
      assert.equal(lockCalls, 1, `${tag}: Lock preempts pending status`);
      assert.equal(lockBtn().props.disabled, true, `${tag}: Lock disabled while lock pending`);
      assert.ok(textOf(inst.tree).includes(m.locking), `${tag}: displays locking status`);
      lockBtn().props.onClick();
      assert.equal(lockCalls, 1, `${tag}: duplicate lock ignored via locking.current ref`);

      pendingStatus.resolve(host.vmValue({ ok: false, error: { code: 'AUTHENTICATION_FAILED' } }));
      await pendingStatus.promise;
      await flushMacrotask();
      inst.flush();
      assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert'), [], `${tag}: superseded status AUTHENTICATION_FAILED ignored after lock preemption`);
      assert.ok(textOf(inst.tree).includes(m.locking), `${tag}: lock stays pending after superseded status settles`);

      pendingLock.reject(new Error('LOCK_BOOM'));
      await inst.waitFor(tree => findNodes(tree, n => n.props?.role === 'alert').map(textOf).includes(errorMessage('PROTOCOL_ERROR')) && lockBtn(tree)?.props.disabled === false, 'rejected lock PROTOCOL_ERROR');
    } finally {
      pendingStatus.resolve(host.vmValue({ ok: true, value: { state: 'unlocked' } }));
      pendingLock.resolve(host.vmValue({ ok: true, value: { state: 'locked' } }));
      pendingStatus = null;
      pendingLock = null;
    }

    // (c) Second Lock proves App.tsx:109 reset locking.current=false AND superseded status REJECTION is vetoed by catch sequence guard (App.tsx:107)!
    pendingStatus = host.vmDeferred();
    pendingLock = host.vmDeferred();
    try {
      refreshBtn().props.onClick();
      inst.flush();
      lockBtn().props.onClick();
      inst.flush();
      assert.equal(lockCalls, 2, `${tag}: second Lock dispatches (proving locking.current reset on App.tsx:109)`);
      pendingStatus.reject(new Error('SUPERSEDED_STATUS_REJECT'));
      await pendingStatus.promise.catch(() => {});
      await flushMacrotask();
      pendingLock.resolve(host.vmValue({ ok: true, value: { state: 'unlocked' } }));
      await inst.waitFor(tree => !textOf(tree).includes(m.locking) && refreshBtn(tree)?.props.disabled === false, 'second lock completed');
      await flushMacrotask();
      assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert'), [], `${tag}: superseded status rejection ignored by App.tsx:107 sequence guard`);
    } finally {
      pendingStatus.resolve(host.vmValue({ ok: true, value: { state: 'unlocked' } }));
      pendingLock.resolve(host.vmValue({ ok: true, value: { state: 'unlocked' } }));
      pendingStatus = null;
      pendingLock = null;
    }

    // (d) Locked vault state hides Lock button while keeping Refresh (App.tsx:127-128)
    vaultState = host.vmValue({ state: 'locked' });
    emitSvc();
    inst.flush();
    assert.equal(lockBtn(), undefined, `${tag}: locked vault hides Lock button (App.tsx:128)`);
    assert.ok(refreshBtn(), `${tag}: locked vault keeps Refresh button (App.tsx:127)`);
    vaultState = host.vmValue({ state: 'unlocked' });
    emitSvc();
    inst.flush();

    const navTo = hash => {
      mockLocation.hash = hash;
      for (const fn of [...winListeners.get('hashchange')]) fn();
      inst.flush();
    };

    // (e) OffersPage receives non-null drafts (TradeDraftPanel) AND scope change runs BOTH trade.forgetSaved() AND drafts.syncSelection() in useLayoutEffect BEFORE passive effects!
    navTo('#/offers');
    assert.equal(mockDoc.title, `${m.offersTitle} · ${m.appName}`, `${tag}: offers route active`);
    assert.deepEqual(
      findNodes(inst.tree, n => n.type === 'a' && n.props['aria-current'] === 'page').map(n => n.props.href),
      ['#/offers'],
      `${tag}: aria-current=page moves to #/offers`,
    );
    const draftText = englishGroup('drafts');
    const draftSection = findNodes(inst.tree, n => n.type === 'section' && n.props['aria-labelledby'] === 'draft-title');
    assert.equal(draftSection.length, 1, `${tag}: App passes live TradeDraftController to OffersPage`);
    const loadTemplatesBtn = (tree = inst.tree) => findNodes(tree, n => n.type === 'button' && textOf(n) === draftText.loadTemplates)[0];
    assert.ok(loadTemplatesBtn(), `${tag}: unlocked store exposes loadTemplates in TradeDraftPanel`);
    loadTemplatesBtn().props.onClick();
    await inst.waitFor(tree => templateLoadCalls >= 1 && loadTemplatesBtn(tree)?.props.disabled === false, 'drafts loadTemplates settled');

    // Mutate draft field & start a deferred loadTradeTemplates(signal), then navigate to #/home so TradeDraftPanel unmounts
    // (preventing TradeDraftPanel's own drafts.getSnapshot() render call from syncing). Notifying ONLY App's useSyncExternalStore
    // listeners then proves BOTH App.tsx:68 (useLayoutEffect forgetSaved) AND App.tsx:69 (useLayoutEffect drafts?.syncSelection)
    // execute on the first layout pass before passive effects (killing deletion AND useLayoutEffect -> useEffect mutations)!
    const amountInput = findNodes(inst.tree, n => n.type === 'input' && n.props.id === 'draft-amountBaseUnits')[0];
    assert.ok(amountInput, `${tag}: TradeDraftPanel amountBaseUnits input mounted`);
    amountInput.props.onChange({ currentTarget: { value: '99999' } });
    inst.flush();
    assert.equal(findNodes(inst.tree, n => n.type === 'input' && n.props.id === 'draft-amountBaseUnits')[0].props.value, '99999', `${tag}: draft amountBaseUnits mutated before scope change`);

    pendingTemplates = host.vmDeferred();
    lastTemplatesSignal = null;
    try {
      loadTemplatesBtn().props.onClick();
      inst.flush();
      const loadSignal = lastTemplatesSignal;
      assert.ok(loadSignal && loadSignal.aborted === false, `${tag}: in-flight loadTradeTemplates holds active AbortSignal`);
      navTo('#/home');
      assert.equal(findNodes(inst.tree, n => n.type === 'section' && n.props['aria-labelledby'] === 'draft-title').length, 0, `${tag}: TradeDraftPanel unmounted on #/home`);
      assert.equal(loadSignal.aborted, false, `${tag}: leaving #/offers without scope change keeps loadSignal live`);

      const forgetsBefore = forgetSavedCalls;
      let layoutPass = 0;
      let forgetSeenOnFirstLayoutPass = false;
      let draftSignalAbortedOnFirstLayout = false;
      layoutCheckCallback = () => {
        layoutPass++;
        if (layoutPass === 1) {
          forgetSeenOnFirstLayoutPass = forgetSavedCalls === forgetsBefore + 1;
          draftSignalAbortedOnFirstLayout = loadSignal.aborted === true;
        }
      };
      scopeVal = 2;
      emitAppOnlySvc();
      inst.flush();
      layoutCheckCallback = null;
      assert.equal(forgetSavedCalls, forgetsBefore + 1, `${tag}: scope change invokes trade.forgetSaved()`);
      assert.equal(forgetSeenOnFirstLayoutPass, true, `${tag}: trade.forgetSaved() runs inside first useLayoutEffect pass before passive effects (App.tsx:68)`);
      assert.equal(draftSignalAbortedOnFirstLayout, true, `${tag}: drafts.syncSelection() aborts in-flight template load inside first useLayoutEffect pass while TradeDraftPanel is unmounted (App.tsx:69)`);
      assert.equal(loadSignal.aborted, true, `${tag}: loadTradeTemplates AbortSignal remains aborted after flush`);
      pendingTemplates.resolve(host.vmValue({ ok: true, value: { templates: [], repeatDefaultSlot: null } }));
      await pendingTemplates.promise;
      await flushMacrotask();
    } finally {
      pendingTemplates.resolve(host.vmValue({ ok: true, value: { templates: [], repeatDefaultSlot: null } }));
      pendingTemplates = null;
    }
    navTo('#/offers');
    assert.equal(
      findNodes(inst.tree, n => n.type === 'input' && n.props.id === 'draft-amountBaseUnits')[0].props.value,
      '',
      `${tag}: returning to #/offers confirms App.tsx:69 drafts.syncSelection() cleared prior private draft amount`,
    );

    // (f) Trade route (#/trade/<localId>, App.tsx:143) renders TradePage with exact reviewed orderId!
    navTo(`#/trade/${tradeLocalId}`);
    assert.equal(mockDoc.title, `${m.tradeTitle} · ${m.appName}`, `${tag}: trade route updates document.title`);
    assert.ok(textOf(inst.tree).includes(reviewedTerms.orderId), `${tag}: #/trade/<localId> renders TradePage with reviewed orderId (App.tsx:143)`);

    // (g) Recovery route + isProfileId guard (App.tsx:140): invalid restored ID rejected; valid 32-hex ID accepted & cleared on route leave!
    navTo('#/recovery');
    assert.ok(titleFocusCount >= 1, `${tag}: hashchange focuses h1`);
    assert.equal(mockDoc.title, `${m.recoveryTitle} · ${m.appName}`, `${tag}: recovery updates document.title`);
    assert.equal(findNodes(inst.tree, n => n.props?.['aria-labelledby'] === 'qr-title').length, 1, `${tag}: recovery route mounts QrPanel`);

    // Invalid restoredProfileId ('AABBCCDDEEFF00112233445566778899', uppercase hex) MUST be rejected by isProfileId(id) on App.tsx:140!
    const restoreForm = (tree = inst.tree) => findNodes(tree, n => n.type === 'form' && n.props['aria-label'] === m.restoreTitle)[0];
    restoreForm().props.onSubmit({ preventDefault() {}, currentTarget: restoreFormEl });
    await inst.waitFor(tree => textOf(tree).includes(m.openRestored) && restoreForm(tree)?.props['aria-busy'] === false, 'recovery restore invalid id');
    findNodes(inst.tree, n => n.type === 'button' && textOf(n) === m.openRestored)[0].props.onClick();
    assert.equal(mockLocation.hash, '#/recovery', `${tag}: invalid restoredProfileId blocked by App.tsx:140 isProfileId guard`);

    // Valid restoredProfileId (32 lowercase hex) navigates to #/home and delivers handoff!
    nextRestorePid = validPid;
    restoreFields.source.value = 'S';
    restoreFields.passphrase.value = 'PASS123456789';
    restoreFields.confirm.value = 'PASS123456789';
    restoreFields.consent.checked = true;
    restoreForm().props.onSubmit({ preventDefault() {}, currentTarget: restoreFormEl });
    await inst.waitFor(tree => textOf(tree).includes(validPid) && textOf(tree).includes(m.openRestored) && restoreForm(tree)?.props['aria-busy'] === false, 'recovery restore valid id');
    findNodes(inst.tree, n => n.type === 'button' && textOf(n) === m.openRestored)[0].props.onClick();
    assert.equal(mockLocation.hash, '#/home', `${tag}: valid restoredProfileId navigates hash to #/home`);
    navTo('#/home');
    assert.ok(textOf(inst.tree).includes(m.restoredSelection(validPid)), `${tag}: Home receives restoredProfileId handoff`);

    // (h) Full behavioral test of useScreenCounts (H3) + direct settings->unknown->settings null mapping (M2) + live RTL locale switching (M5) on #/settings!
    navTo('#/settings');
    const analyticsSection = () => findNodes(inst.tree, n => n.type === 'section' && n.props?.['aria-labelledby'] === 'local-screen-counts-title')[0];
    assert.ok(analyticsSection(), `${tag}: settings route mounts LocalScreenAnalytics`);

    const analyticsText = englishGroup('analytics');
    const catLabels = englishGroup('analyticsCategories');
    const optInBtn = () => findNodes(analyticsSection(), n => n.type === 'button' && n.props.id === 'local-screen-counts-opt-in')[0];
    const optOutBtn = () => findNodes(analyticsSection(), n => n.type === 'button' && n.props.id === 'local-screen-counts-opt-out')[0];
    const readCountMap = () => {
      const counts = {};
      for (const row of findNodes(analyticsSection(), n => n.type === 'tr')) {
        const th = findNodes(row, c => c.type === 'th' && c.props.scope === 'row')[0];
        const td = findNodes(row, c => c.type === 'td')[0];
        if (th && td) counts[textOf(th)] = textOf(td);
      }
      return counts;
    };

    assert.ok(optInBtn() && !optOutBtn(), `${tag}: screen counts start opted-out`);
    assert.ok(textOf(analyticsSection()).includes(analyticsText.off), `${tag}: opted-out status rendered`);
    optInBtn().props.onClick();
    inst.flush();
    assert.ok(optOutBtn() && !optInBtn(), `${tag}: screen counts opt-in enabled`);
    assert.equal(readCountMap()[catLabels.settings], '1', `${tag}: opt-in counts current foreground settings=1`);

    // Navigate settings -> offers -> settings (offers=1, settings=2)
    navTo('#/offers');
    navTo('#/settings');
    assert.equal(readCountMap()[catLabels.offers], '1', `${tag}: visiting offers incremented offers=1`);
    assert.equal(readCountMap()[catLabels.settings], '2', `${tag}: returning from offers incremented settings=2`);

    // Direct settings -> unknown (#/bogus-route) -> settings kills mutating `route.page === 'unknown' ? null : route.page` (App.tsx:65)!
    // Passing null clears active category so returning to settings MUST increment settings to 3!
    navTo('#/bogus-route');
    assert.equal(mockDoc.title, `${m.unknownTitle} · ${m.appName}`, `${tag}: unknown route renders UnavailablePage`);
    navTo('#/settings');
    assert.equal(readCountMap()[catLabels.settings], '3', `${tag}: direct settings->unknown->settings increments settings=3 via null category (App.tsx:65)`);
    assert.equal(readCountMap()[catLabels.offers], '1', `${tag}: unknown route does not alter unrelated category counts`);

    // visibilitychange hidden -> visible re-commits current foreground category (settings becomes 4)
    mockDoc.visibilityState = 'hidden';
    for (const fn of [...docListeners.get('visibilitychange')]) fn();
    inst.flush();
    mockDoc.visibilityState = 'visible';
    for (const fn of [...docListeners.get('visibilitychange')]) fn();
    inst.flush();
    assert.equal(readCountMap()[catLabels.settings], '4', `${tag}: hidden->visible transition re-commits settings=4`);

    // pageshow({ persisted: false }) MUST NOT retire opt-in or zero counts!
    for (const fn of [...winListeners.get('pageshow')]) fn({ persisted: false });
    inst.flush();
    assert.ok(optOutBtn(), `${tag}: non-persisted pageshow preserves opt-in`);
    assert.equal(readCountMap()[catLabels.settings], '4', `${tag}: non-persisted pageshow preserves counts`);

    // pageshow({ persisted: true }) MUST retire and start a fresh opted-out session!
    for (const fn of [...winListeners.get('pageshow')]) fn({ persisted: true });
    inst.flush();
    assert.ok(optInBtn() && !optOutBtn(), `${tag}: persisted pageshow retires session and resets opt-in to off`);
    assert.equal(readCountMap()[catLabels.settings], '0', `${tag}: persisted pageshow resets counts to 0`);

    // Re-opt-in, then fire pagehide -> retires session (status becomes unavailable, controls hidden)!
    optInBtn().props.onClick();
    inst.flush();
    assert.ok(optOutBtn(), `${tag}: re-opted in before pagehide`);
    for (const fn of [...winListeners.get('pagehide')]) fn();
    inst.flush();
    assert.ok(textOf(analyticsSection()).includes(analyticsText.unavailable), `${tag}: pagehide retires screen counts session to unavailable`);
    assert.equal(optOutBtn(), undefined, `${tag}: retired session hides opt-out controls`);

    // Scope change triggers useLayoutEffect retirement-recovery (use-screen-counts.ts:9) creating a fresh opted-out session!
    scopeVal = 3;
    emitSvc();
    inst.flush();
    assert.ok(optInBtn() && !optOutBtn(), `${tag}: scope change replaces retired session with fresh opted-out session (use-screen-counts.ts:9)`);
    optInBtn().props.onClick();
    inst.flush();
    assert.ok(optOutBtn(), `${tag}: fresh session can opt in again`);
    scopeVal = 4;
    emitSvc();
    inst.flush();
    assert.ok(optInBtn() && !optOutBtn(), `${tag}: subsequent scope change retires and resets opt-in to off`);

    // (i) Live locale switch via bundled RTL fixture updates html lang, dir, and document.title!
    host.exportsObj.localeStore.select('fixture-rtl');
    try {
      inst.flush();
      assert.equal(mockDoc.documentElement.lang, 'ar', `${tag}: live locale switch updates html lang=ar`);
      assert.equal(mockDoc.documentElement.dir, 'rtl', `${tag}: live locale switch updates html dir=rtl`);
      assert.equal(mockDoc.title, `[DRAFT ${m.settingsTitle}] · [DRAFT ${m.appName}]`, `${tag}: live locale switch updates document.title`);
    } finally {
      host.exportsObj.localeStore.select('en');
      inst.flush();
    }
    assert.equal(mockDoc.documentElement.lang, 'en', `${tag}: switching back restores html lang=en`);
    assert.equal(mockDoc.documentElement.dir, 'ltr', `${tag}: switching back restores html dir=ltr`);

    // Returning to home proves restoredProfileId was cleared when leaving home
    navTo('#/home');
    assert.equal(textOf(inst.tree).includes(m.restoredSelection(validPid)), false, `${tag}: leaving home clears restoredProfileId`);

    // Rerendering App with trade=null clears drafts (App.tsx:47)
    navTo('#/offers');
    inst.rerender({ services, trade: null });
    assert.deepEqual(findNodes(inst.tree, n => n.type === 'section' && n.props['aria-labelledby'] === 'draft-title'), [], `${tag}: trade=null disposes and clears drafts (App.tsx:47)`);

    // Unmount cleans up ALL window & document listeners and services/trade subscriptions!
    inst.unmount();
    assert.equal(svcSubs.size, 0, `${tag}: unmount cleans up services subscriptions`);
    assert.equal(tradeSubs.size, 0, `${tag}: unmount cleans up trade subscriptions`);
    assert.equal(winListeners.get('hashchange')?.size ?? 0, 0, `${tag}: unmount removes hashchange listener`);
    assert.equal(winListeners.get('online')?.size ?? 0, 0, `${tag}: unmount removes online listener`);
    assert.equal(winListeners.get('offline')?.size ?? 0, 0, `${tag}: unmount removes offline listener`);
    assert.equal(winListeners.get('pagehide')?.size ?? 0, 0, `${tag}: unmount removes pagehide listener`);
    assert.equal(winListeners.get('pageshow')?.size ?? 0, 0, `${tag}: unmount removes pageshow listener`);
    assert.equal(docListeners.get('visibilitychange')?.size ?? 0, 0, `${tag}: unmount removes visibilitychange listener`);
    assert.equal(inst.unmountedSetStates, 0, `${tag}: zero setState calls after App unmount`);
  } finally {
    host.disposeAll();
  }
});

test('PBT: OffersPage & TradePage registry banners, JobStatus/SavedStatus/FavoritesPanel states, all navigation race vetoes, SavedActions guards, and 15s device-clock cleanup', async () => {
  const SEED = 0x10140001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=ui-trade-pages`;

  const rev1 = makeReviewedEvmTerms(rng);
  const rev2 = makeReviewedEvmTerms(rng);
  const rev3 = makeReviewedEvmTerms(rng);
  const revDraft = makeReviewedEvmTerms(rng);
  const localId1 = 'review_local_id_1111';
  const localId2 = 'review_local_id_2222';
  const localIdSaved2 = 'review_local_id_2233';
  const localIdDraft = 'review_local_id_3333';
  const savedRecId1 = randHex(rng, 32);
  const savedRecId2 = randHex(rng, 32);
  const unrevRecId = randHex(rng, 32);

  // 1. SSR registry states: null trade, loading, failed, ready banners (synthetic-demo, sepolia-local-proof, sepolia-testnet)
  assert.ok(render(OffersPage, { trade: null }).includes(htmlText(tp.registryUnavailable)), `${tag}: null trade shows registryUnavailable`);
  for (const [registry, expected] of [
    [{ kind: 'loading' }, tp.registryLoading],
    [{ kind: 'failed' }, tp.registryFailed],
    [{ kind: 'ready', label: 'synthetic-demo', trust: null, samples: [] }, tp.demoBanner],
    [{ kind: 'ready', label: 'sepolia-local-proof', trust: { keyId: 'k-proof', sequence: 3, expiresAt: 1900000000 }, samples: [] }, tp.testnetLocalProofBanner('k-proof', 3, 1900000000)],
    [{ kind: 'ready', label: 'sepolia-testnet', trust: { keyId: 'k-sep', sequence: 7, expiresAt: 1900000000 }, samples: [] }, tp.testnetBanner('k-sep', 7, 1900000000)],
  ]) {
    const snap = { registry, job: { kind: 'idle' }, reviews: [], saved: { kind: 'idle' }, unreviewable: [], persistence: { unlocked: false, kind: 'idle' }, favorites: { kind: 'idle' } };
    const html = render(OffersPage, { trade: { subscribe: () => () => {}, getSnapshot: () => snap } });
    assert.ok(html.includes(htmlText(expected)), `${tag} reg=${registry.kind}/${registry.label ?? ''}: renders exact banner/status`);
  }

  // 2. Mounted OffersPage & TradePage full interactive lifecycle
  const intervals = new Map();
  let nextIntervalId = 1;
  const mockLocation = { hash: '#/offers' };
  const host = createHookHost(tradePagesCode, 'TradePagesBundle', {
    setInterval(fn, ms) { const id = nextIntervalId++; intervals.set(id, { fn, ms }); return id; },
    clearInterval(id) { intervals.delete(id); },
    window: { location: mockLocation, addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout },
  });
  try {
    const subs = new Set();
    const emit = () => { for (const fn of [...subs]) fn(); };
    const calls = [];
    let pendingImportFile = null;
    let pendingImportSample = null;
    let pendingOpenFav = null;
    let postOpenFavGate = null;
    let clockSec = '1900000000';
    let snap = host.vmValue({
      registry: { kind: 'ready', label: 'synthetic-demo', trust: null, samples: [{ id: 'sample-a', label: 'Sample Alpha' }] },
      job: { kind: 'idle' },
      reviews: [
        { localId: localId1, savedId: savedRecId1, loaded: true, source: 'synthetic-sample', review: rev1 },
        { localId: localIdSaved2, savedId: savedRecId2, loaded: true, source: 'file', review: rev3 },
        { localId: localId2, savedId: null, loaded: false, source: 'file', review: rev2 },
        { localId: localIdDraft, savedId: null, loaded: false, source: 'local-draft', review: revDraft },
      ],
      saved: { kind: 'done', action: 'load', skipped: 2 },
      unreviewable: [{ recordId: unrevRecId, code: 'INVALID_TERMS' }],
      persistence: { unlocked: true, kind: 'idle' },
      favorites: { kind: 'ready', revision: 1, recordIds: [savedRecId1] },
    });

    const store = { id: 'store-token' };
    const trade = {
      subscribe: fn => { subs.add(fn); return () => subs.delete(fn); },
      getSnapshot: () => snap,
      nowSeconds: () => clockSec,
      find(id) {
        if (postOpenFavGate) { postOpenFavGate.resolve(); postOpenFavGate = null; }
        return snap.reviews.find(r => r.localId === id) ?? null;
      },
      importFile(file) { calls.push({ kind: 'importFile', size: file.size }); return pendingImportFile.promise; },
      importSample(id) { calls.push({ kind: 'importSample', id }); return pendingImportSample.promise; },
      cancel() { calls.push({ kind: 'cancel' }); },
      remove(id) { calls.push({ kind: 'remove', id }); },
      loadSaved(s) { calls.push({ kind: 'loadSaved', s }); return Promise.resolve(); },
      saveToProfile(id, s) { calls.push({ kind: 'saveToProfile', id, s }); return Promise.resolve(); },
      deleteSaved(id, s) { calls.push({ kind: 'deleteSaved', id, s }); return Promise.resolve(); },
      loadFavorites(s) { calls.push({ kind: 'loadFavorites', s }); return Promise.resolve(); },
      openFavorite(recId, s) { calls.push({ kind: 'openFavorite', recId, s }); return pendingOpenFav.promise; },
      setReviewFavorite(recId, val, s) { calls.push({ kind: 'setReviewFavorite', recId, val, s }); return Promise.resolve(); },
    };

    const mockDrafts = {
      subscribe: () => () => {},
      getSnapshot: () => host.vmValue({
        generation: 1,
        unlocked: true,
        busy: null,
        status: 'idle',
        preview: null,
        library: null,
        fields: {
          networkId: 'local-evm', deploymentId: 'escrow-local-v1', assetId: 'native', amountBaseUnits: '100',
          fiatCurrency: 'USD', fiatMinorUnits: '100', fiatScale: '2', seller: '', buyer: '', paymentInstructions: '',
          acceptBeforeSeconds: '', escrowExpirySeconds: '',
        },
      }),
      currentIdentity: () => null,
      edit() {},
      startBlank() {},
      load() { return Promise.resolve(); },
      apply() {},
      applyRepeatDefault() {},
      preview() { return Promise.resolve(); },
      previewPut() { return Promise.resolve(); },
      commit() { return Promise.resolve(); },
      cancel() { return Promise.resolve(); },
      review() { return Promise.resolve(null); },
      syncSelection() {},
      dispose() {},
    };

    const inst = host.mount('OffersPage', { trade, store, drafts: mockDrafts });
    const btnByText = (label, tree = inst.tree) => findNodes(tree, n => n.type === 'button' && textOf(n) === label)[0];

    // Non-null drafts renders TradeDraftPanel (TradePages.tsx:168)
    assert.equal(findNodes(inst.tree, n => n.type === 'section' && n.props['aria-labelledby'] === 'draft-title').length, 1, `${tag}: non-null drafts renders TradeDraftPanel`);

    // 2a. SavedActions local-draft guard + ALL action buttons (saveToProfile, loadSaved, loadFavorites, deleteSaved on SavedActions & unreviewable, addFavorite, removeFavorite on SavedActions & FavoritesPanel, remove)
    assert.equal(findNodes(inst.tree, n => n.type === 'button' && textOf(n) === tp.saveToProfile).length, 1, `${tag}: saveToProfile omitted for local-draft and saved items`);
    assert.ok(textOf(inst.tree).includes(tp.savedSkipped(2)), `${tag}: savedDone renders skipped count`);
    assert.ok(textOf(inst.tree).includes(tp.unreviewableItem(unrevRecId)), `${tag}: unreviewable record displayed`);

    btnByText(tp.saveToProfile).props.onClick();
    btnByText(tp.loadSaved).props.onClick();
    btnByText(tp.loadFavorites).props.onClick();
    // SavedActions removeFavorite (aria-pressed=true for savedRecId1) and addFavorite (aria-pressed=false for savedRecId2)
    findNodes(inst.tree, n => n.type === 'button' && n.props['aria-pressed'] === true)[0].props.onClick();
    findNodes(inst.tree, n => n.type === 'button' && n.props['aria-pressed'] === false)[0].props.onClick();
    // FavoritesPanel removeFavorite button (inside ul.favorites-list)
    const favList = findNodes(inst.tree, n => n.type === 'ul' && n.props.className === 'favorites-list')[0];
    findNodes(favList, n => n.type === 'button' && textOf(n) === tp.removeFavorite)[0].props.onClick();
    // deleteFromProfile on unreviewable item (first in SavedPanel) AND on saved review localId1 (in SessionList)
    const deleteButtons = findNodes(inst.tree, n => n.type === 'button' && textOf(n) === tp.deleteFromProfile);
    assert.equal(deleteButtons.length, 3, `${tag}: 1 unreviewable + 2 saved deleteFromProfile buttons`);
    deleteButtons[0].props.onClick();
    deleteButtons[1].props.onClick();
    findNodes(inst.tree, n => n.type === 'button' && textOf(n) === tp.remove)[0].props.onClick();

    assert.deepEqual(
      calls.map(c => c.kind),
      ['saveToProfile', 'loadSaved', 'loadFavorites', 'setReviewFavorite', 'setReviewFavorite', 'setReviewFavorite', 'deleteSaved', 'deleteSaved', 'remove'],
      `${tag}: all SavedPanel, FavoritesPanel, SavedActions, and SessionList actions dispatch`,
    );
    assert.equal(calls[0].id, localId2, `${tag}: saveToProfile targeted file review localId2 (not local-draft)`);
    assert.equal(calls[0].s, store, `${tag}: saveToProfile forwards store`);
    assert.equal(calls[1].s, store, `${tag}: loadSaved forwards store`);
    assert.equal(calls[2].s, store, `${tag}: loadFavorites forwards store`);
    assert.deepEqual([calls[3].recId, calls[3].val, calls[3].s], [savedRecId1, false, store], `${tag}: SavedActions aria-pressed=true dispatches false with store`);
    assert.deepEqual([calls[4].recId, calls[4].val, calls[4].s], [savedRecId2, true, store], `${tag}: SavedActions aria-pressed=false dispatches true (addFavorite) with store`);
    assert.deepEqual([calls[5].recId, calls[5].val, calls[5].s], [savedRecId1, false, store], `${tag}: FavoritesPanel removeFavorite dispatches false with store`);
    assert.deepEqual([calls[6].id, calls[6].s], [unrevRecId, store], `${tag}: SavedPanel unreviewable deleteSaved forwards recordId & store`);
    assert.deepEqual([calls[7].id, calls[7].s], [savedRecId1, store], `${tag}: SavedActions deleteSaved forwards savedId & store`);

    // 2b. ReviewForm: missing file -> fileRequired; positive importFile & importSample; rejected/cancelled vetoes; hash-change veto; busy submit guard!
    const formEl = { elements: { namedItem: () => ({ files: [] }) } };
    findNodes(inst.tree, n => n.type === 'form' && n.props['aria-label'] === tp.reviewTitle)[0].props.onSubmit({ preventDefault() {}, currentTarget: formEl });
    inst.flush();
    assert.ok(textOf(inst.tree).includes(tp.fileRequired), `${tag}: empty file submit shows fileRequired alert`);

    // Positive sample import navigates cleanly
    mockLocation.hash = '#/offers';
    pendingImportSample = host.vmDeferred();
    try {
      btnByText('Sample Alpha').props.onClick();
      pendingImportSample.resolve(host.vmValue({ kind: 'accepted', localId: localId1 }));
      await pendingImportSample.promise;
    } finally {
      pendingImportSample.resolve(host.vmValue({ kind: 'cancelled' }));
      pendingImportSample = null;
    }
    assert.equal(mockLocation.hash, `#/trade/${localId1}`, `${tag}: accepted sample import navigates to #/trade/<localId>`);

    // Positive file import navigates cleanly AND clears missingFile!
    const validFileForm = { elements: { namedItem: () => ({ files: [{ size: 42 }] }) } };
    mockLocation.hash = '#/offers';
    pendingImportFile = host.vmDeferred();
    try {
      findNodes(inst.tree, n => n.type === 'form' && n.props['aria-label'] === tp.reviewTitle)[0].props.onSubmit({ preventDefault() {}, currentTarget: validFileForm });
      inst.flush();
      assert.equal(textOf(inst.tree).includes(tp.fileRequired), false, `${tag}: valid file submit clears fileRequired alert`);
      pendingImportFile.resolve(host.vmValue({ kind: 'accepted', localId: localId2 }));
      await pendingImportFile.promise;
    } finally {
      pendingImportFile.resolve(host.vmValue({ kind: 'cancelled' }));
      pendingImportFile = null;
    }
    assert.equal(mockLocation.hash, `#/trade/${localId2}`, `${tag}: accepted file import navigates cleanly`);

    // Non-accepted outcomes (rejected & cancelled) NEVER navigate (TradePages.tsx:121)!
    for (const outcome of [{ kind: 'rejected', code: 'MALFORMED' }, { kind: 'cancelled' }]) {
      mockLocation.hash = '#/offers';
      pendingImportFile = host.vmDeferred();
      try {
        findNodes(inst.tree, n => n.type === 'form' && n.props['aria-label'] === tp.reviewTitle)[0].props.onSubmit({ preventDefault() {}, currentTarget: validFileForm });
        pendingImportFile.resolve(host.vmValue(outcome));
        await pendingImportFile.promise;
        await flushMacrotask();
      } finally {
        pendingImportFile.resolve(host.vmValue({ kind: 'cancelled' }));
        pendingImportFile = null;
      }
      assert.equal(mockLocation.hash, '#/offers', `${tag} outcome=${outcome.kind}: non-accepted import never navigates`);
    }

    // Hash-change veto on importFile: changing hash while pending suppresses navigation!
    mockLocation.hash = '#/offers';
    pendingImportFile = host.vmDeferred();
    try {
      findNodes(inst.tree, n => n.type === 'form' && n.props['aria-label'] === tp.reviewTitle)[0].props.onSubmit({ preventDefault() {}, currentTarget: validFileForm });
      mockLocation.hash = '#/settings';
      pendingImportFile.resolve(host.vmValue({ kind: 'accepted', localId: localId2 }));
      await pendingImportFile.promise;
      await flushMacrotask();
    } finally {
      pendingImportFile.resolve(host.vmValue({ kind: 'cancelled' }));
      pendingImportFile = null;
    }
    assert.equal(mockLocation.hash, '#/settings', `${tag}: late file import after hash change never hijacks route`);

    // 2c. FavoritesPanel openFavorite navigation guards (TradePages.tsx:56):
    // Veto 1: savedId mismatch
    mockLocation.hash = '#/offers';
    pendingOpenFav = host.vmDeferred();
    try {
      btnByText(tp.openFavorite).props.onClick();
      const gate = Promise.withResolvers();
      postOpenFavGate = gate;
      pendingOpenFav.resolve(localId2); // savedId === null !== savedRecId1!
      await pendingOpenFav.promise;
      await withTimeout(gate.promise, 'openFavorite savedId mismatch check');
      await flushMacrotask();
    } finally {
      pendingOpenFav.resolve(null);
      pendingOpenFav = null;
      postOpenFavGate = null;
    }
    assert.equal(mockLocation.hash, '#/offers', `${tag}: openFavorite with mismatched savedId never navigates`);

    // Veto 2: localId === null
    mockLocation.hash = '#/offers';
    pendingOpenFav = host.vmDeferred();
    try {
      btnByText(tp.openFavorite).props.onClick();
      pendingOpenFav.resolve(null);
      await pendingOpenFav.promise;
      await flushMacrotask();
    } finally {
      pendingOpenFav.resolve(null);
      pendingOpenFav = null;
    }
    assert.equal(mockLocation.hash, '#/offers', `${tag}: openFavorite returning null never navigates`);

    // Veto 3: hash changed while openFavorite pending!
    mockLocation.hash = '#/offers';
    pendingOpenFav = host.vmDeferred();
    try {
      btnByText(tp.openFavorite).props.onClick();
      mockLocation.hash = '#/recovery';
      pendingOpenFav.resolve(localId1);
      await pendingOpenFav.promise;
      await flushMacrotask();
    } finally {
      pendingOpenFav.resolve(null);
      pendingOpenFav = null;
    }
    assert.equal(mockLocation.hash, '#/recovery', `${tag}: openFavorite after hash change never hijacks route`);

    // Clean openFavorite matching savedId === savedRecId1 navigates to #/trade/${localId1}!
    mockLocation.hash = '#/offers';
    pendingOpenFav = host.vmDeferred();
    try {
      btnByText(tp.openFavorite).props.onClick();
      const gate = Promise.withResolvers();
      postOpenFavGate = gate;
      pendingOpenFav.resolve(localId1);
      await pendingOpenFav.promise;
      await withTimeout(gate.promise, 'openFavorite matching savedId');
      await flushMacrotask();
    } finally {
      pendingOpenFav.resolve(null);
      pendingOpenFav = null;
      postOpenFavGate = null;
    }
    assert.equal(mockLocation.hash, `#/trade/${localId1}`, `${tag}: matching openFavorite navigates cleanly`);

    // 2d. JobStatus, SavedStatus, FavoritesPanel states + busy submit guard (TradePages.tsx:125) + Cancel buttons!
    snap = host.vmValue({
      ...snap,
      job: { kind: 'busy', step: 'reading' },
      saved: { kind: 'busy', action: 'save' },
      favorites: { kind: 'busy', action: 'load' },
    });
    emit();
    inst.flush();
    assert.ok(textOf(inst.tree).includes(tp.reading), `${tag}: job busy reading status rendered`);
    assert.ok(textOf(inst.tree).includes(tp.favoritesBusy), `${tag}: favoritesBusy status rendered`);
    const importsBeforeBusy = calls.filter(c => c.kind === 'importFile').length;
    findNodes(inst.tree, n => n.type === 'form' && n.props['aria-label'] === tp.reviewTitle)[0].props.onSubmit({ preventDefault() {}, currentTarget: validFileForm });
    assert.equal(calls.filter(c => c.kind === 'importFile').length, importsBeforeBusy, `${tag}: ReviewForm submit ignores dispatch while busy (TradePages.tsx:125)`);
    const cancelsBefore = calls.filter(c => c.kind === 'cancel').length;
    btnByText(tp.cancel).props.onClick();
    btnByText(tp.cancelPersistence).props.onClick();
    btnByText(tp.cancelFavorites).props.onClick();
    assert.equal(calls.filter(c => c.kind === 'cancel').length, cancelsBefore + 3, `${tag}: all 3 cancel buttons dispatch trade.cancel()`);

    // Additional JobStatus, SavedStatus, FavoritesPanel states (M6)
    for (const [patch, expectedText, extraCheck] of [
      [{ job: { kind: 'busy', step: 'checking' }, saved: { kind: 'done', action: 'save', skipped: 0 }, favorites: { kind: 'failed', code: 'UNAVAILABLE' } }, tp.checking,
        tree => {
          assert.equal(textOf(tree).includes(tp.savedSkipped(0)), false, `${tag}: savedSkipped omitted when skipped===0`);
          assert.ok(textOf(tree).includes(tp.favoritesFailed), `${tag}: favoritesFailed rendered`);
        }],
      [{ job: { kind: 'cancelled' }, saved: { kind: 'failed', action: 'load', code: 'LOCKED' }, favorites: { kind: 'ready', revision: 2, recordIds: [] } }, tp.cancelled,
        tree => {
          assert.ok(textOf(tree).includes(tp.savedFailed.LOCKED), `${tag}: known savedFailed code rendered`);
          assert.ok(textOf(tree).includes(tp.favoritesEmpty), `${tag}: empty ready favorites renders favoritesEmpty`);
        }],
      [{ job: { kind: 'rejected', code: 'MALFORMED' }, saved: { kind: 'failed', action: 'load', code: 'UNMAPPED_CODE' } }, tp.rejected.MALFORMED,
        tree => {
          assert.ok(textOf(tree).includes(tp.savedFailedOther), `${tag}: unknown savedFailed code falls back to savedFailedOther`);
        }],
      [{ job: { kind: 'accepted', localId: localId1 } }, tp.accepted,
        tree => {
          assert.equal(findNodes(tree, n => n.type === 'a' && n.props.href === `#/trade/${localId1}` && textOf(n) === tp.openReview).length, 1, `${tag}: accepted job renders openReview link`);
        }],
    ]) {
      snap = host.vmValue({ ...snap, ...patch });
      emit();
      inst.flush();
      assert.ok(textOf(inst.tree).includes(expectedText), `${tag}: renders ${expectedText}`);
      extraCheck(inst.tree);
    }

    // Unmount vetoes (mounted.current on TradePages.tsx:56 & 121): unmount while BOTH importFile AND openFavorite pending -> resolve BOTH -> hash unchanged!
    snap = host.vmValue({ ...snap, job: { kind: 'idle' }, saved: { kind: 'idle' }, favorites: { kind: 'ready', revision: 2, recordIds: [savedRecId1] } });
    emit();
    inst.flush();
    mockLocation.hash = '#/offers';
    pendingImportFile = host.vmDeferred();
    pendingOpenFav = host.vmDeferred();
    try {
      findNodes(inst.tree, n => n.type === 'form' && n.props['aria-label'] === tp.reviewTitle)[0].props.onSubmit({ preventDefault() {}, currentTarget: validFileForm });
      btnByText(tp.openFavorite).props.onClick();
      inst.unmount();
      pendingImportFile.resolve(host.vmValue({ kind: 'accepted', localId: localId2 }));
      pendingOpenFav.resolve(localId1);
      await pendingImportFile.promise;
      await pendingOpenFav.promise;
      await flushMacrotask();
    } finally {
      pendingImportFile.resolve(host.vmValue({ kind: 'cancelled' }));
      pendingOpenFav.resolve(null);
      pendingImportFile = null;
      pendingOpenFav = null;
    }
    assert.equal(mockLocation.hash, '#/offers', `${tag}: unmounted ReviewForm and FavoritesPanel never navigate on late reply`);
    assert.equal(inst.unmountedSetStates, 0, `${tag}: zero setState calls after OffersPage unmount`);

    // Locked store hides FavoritesPanel & shows savedLocked
    const instLocked = host.mount('OffersPage', { trade, store: null });
    assert.ok(textOf(instLocked.tree).includes(tp.savedLocked), `${tag}: null store displays savedLocked`);
    assert.equal(textOf(instLocked.tree).includes(tp.favoritesTitle), false, `${tag}: null store omits FavoritesPanel`);
    instLocked.unmount();

    // 2e. TradePage: null trade fallback, unknown localId fallback, loaded=false source='file' vs loaded=true source='synthetic-sample', 15s device-clock interval, remove -> #/offers!
    const instNullTrade = host.mount('TradePage', { trade: null, localId: localId1, store });
    assert.ok(textOf(instNullTrade.tree).includes(tp.tradeMissingTitle), `${tag}: null trade renders tradeMissingTitle`);
    assert.equal(intervals.size, 0, `${tag}: null trade registers 0 clock intervals`);
    instNullTrade.unmount();

    const instMissing = host.mount('TradePage', { trade, localId: 'does_not_exist_1234', store });
    assert.ok(textOf(instMissing.tree).includes(tp.tradeMissingTitle), `${tag}: unknown localId renders tradeMissingTitle`);
    instMissing.unmount();

    // Non-loaded file review (loaded: false, source: 'file') -> renders tm.sourceFile (NOT tm.sourceSaved) and omits tm.sourceSynthetic!
    const instFileTrade = host.mount('TradePage', { trade, localId: localId2, store });
    assert.ok(textOf(instFileTrade.tree).includes(tm.sourceFile), `${tag}: non-loaded file review passes source='file'`);
    assert.equal(textOf(instFileTrade.tree).includes(tm.sourceSaved), false, `${tag}: non-loaded review does not display sourceSaved`);
    assert.equal(textOf(instFileTrade.tree).includes(tm.sourceSynthetic), false, `${tag}: non-loaded file review omits sourceSynthetic`);
    instFileTrade.unmount();

    // Loaded synthetic-sample review (loaded: true, source: 'synthetic-sample') -> displays BOTH sourceSynthetic AND sourceSaved + 15s clock tick!
    const instTrade = host.mount('TradePage', { trade, localId: localId1, store });
    assert.equal(intervals.size, 1, `${tag}: TradePage registers 15s device clock interval`);
    assert.equal([...intervals.values()][0].ms, 15_000, `${tag}: TradePage interval is exact 15000ms`);
    assert.ok(textOf(instTrade.tree).includes(tm.sourceSynthetic), `${tag}: loaded synthetic-sample review displays synthetic warning`);
    assert.ok(textOf(instTrade.tree).includes(tm.sourceSaved), `${tag}: loaded review passes source='saved-review' to TradeTermsReview`);
    assert.equal(textOf(instTrade.tree).includes(tm.blockedExpired), false, `${tag}: active clock before acceptBefore omits blockedExpired`);

    clockSec = '1900000900';
    [...intervals.values()][0].fn();
    instTrade.flush();
    assert.ok(textOf(instTrade.tree).includes(tm.blockedExpired), `${tag}: 15s clock tick updates TradeTermsReview to show blockedExpired`);

    mockLocation.hash = `#/trade/${localId1}`;
    findNodes(instTrade.tree, n => n.type === 'button' && textOf(n) === tp.remove)[0].props.onClick();
    assert.equal(mockLocation.hash, '#/offers', `${tag}: TradePage remove navigates back to #/offers`);
    assert.equal(calls.at(-1).kind, 'remove', `${tag}: TradePage remove calls trade.remove`);
    instTrade.unmount();
    assert.equal(intervals.size, 0, `${tag}: TradePage unmount clears 15s interval`);
    assert.equal(subs.size, 0, `${tag}: all TradePages subscriptions cleaned up on unmount`);
  } finally {
    host.disposeAll();
  }
});

test('PBT: QrPanel mounted review -> confirm -> display/copy/download, fingerprint & recovery-ref formats, capture/public-file/image inputs, 1s expiry boundary, stale-generation, visibility/pagehide/scope cleanup', async () => {
  const SEED = 0x10150001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=ui-qr-panel`;

  let fakeNowMs = 1_900_000_000_000;
  const intervals = new Map();
  let nextIntervalId = 1;
  const timeouts = new Map();
  let nextTimeoutId = 1;
  const docListeners = new Map();
  const winListeners = new Map();
  const createdBlobs = [];
  const downloads = [];
  const revokedUrls = [];
  const copiedTexts = [];
  let clipboardRejects = false;
  let pendingClipboard = null;
  let cameraMode = 'unavailable';
  let pendingCamera = null;
  let videoPlayRejects = false;
  const stoppedTracks = [];
  let captureDecodeText = null;
  const workerPosts = [];
  let hostRef = null;

  const mockDoc = {
    visibilityState: 'visible',
    addEventListener(name, fn) { if (!docListeners.has(name)) docListeners.set(name, new Set()); docListeners.get(name).add(fn); },
    removeEventListener(name, fn) { docListeners.get(name)?.delete(fn); },
    body: { append() {} },
    createElement(tagName) {
      if (tagName === 'canvas') {
        return {
          width: 0,
          height: 0,
          getContext(kind) {
            if (kind !== '2d') return null;
            return {
              drawImage() {},
              getImageData(_x, _y, w, h) {
                return { data: hostRef.vmUint8ClampedArray(w * h * 4), width: w, height: h };
              },
            };
          },
        };
      }
      return {
        href: '', download: '', rel: '',
        click() { downloads.push({ tagName, href: this.href, download: this.download, rel: this.rel }); },
        remove() {},
      };
    },
  };
  class MockQrWorker {
    #listeners = new Map();
    #terminated = false;
    addEventListener(type, fn) {
      if (!this.#listeners.has(type)) this.#listeners.set(type, new Set());
      this.#listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) { this.#listeners.get(type)?.delete(fn); }
    postMessage(msg) {
      workerPosts.push({ id: msg.id, width: msg.width, height: msg.height, byteLength: msg.pixels?.byteLength ?? 0 });
      const data = hostRef.vmValue({ id: msg.id, ok: true, text: captureDecodeText });
      const ch = new MessageChannel();
      ch.port1.onmessage = () => {
        ch.port1.close();
        ch.port2.close();
        if (this.#terminated) return;
        for (const fn of [...(this.#listeners.get('message') ?? [])]) fn({ data });
      };
      ch.port2.postMessage(null);
    }
    terminate() { this.#terminated = true; }
  }
  class MockQrURL extends URL {
    constructor(url, base) {
      super(url, base === 'undefined' ? 'https://app.example.invalid/' : base);
    }
    static createObjectURL(blob) { createdBlobs.push(blob); return `blob:qr-${createdBlobs.length}`; }
    static revokeObjectURL(url) { revokedUrls.push(url); }
  }
  const host = createHookHost(qrPanelCode, 'QrPanelBundle', {
    __nowFn: () => fakeNowMs,
    Worker: MockQrWorker,
    setTimeout(fn, ms) { const id = nextTimeoutId++; timeouts.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timeouts.delete(id); },
    setInterval(fn, ms) { const id = nextIntervalId++; intervals.set(id, { fn, ms }); return id; },
    clearInterval(id) { intervals.delete(id); },
    document: mockDoc,
    window: {
      location: { hash: '#/recovery' },
      addEventListener(name, fn) { if (!winListeners.has(name)) winListeners.set(name, new Set()); winListeners.get(name).add(fn); },
      removeEventListener(name, fn) { winListeners.get(name)?.delete(fn); },
      setTimeout(fn, ms) { const id = nextTimeoutId++; timeouts.set(id, { fn, ms }); return id; },
      clearTimeout(id) { timeouts.delete(id); },
      setInterval(fn, ms) { const id = nextIntervalId++; intervals.set(id, { fn, ms }); return id; },
      clearInterval(id) { intervals.delete(id); },
    },
    URL: MockQrURL,
    navigator: {
      clipboard: {
        writeText(txt) {
          copiedTexts.push(txt);
          if (pendingClipboard) return pendingClipboard.promise;
          return clipboardRejects ? Promise.reject(new Error('CLIP_SECRET')) : Promise.resolve();
        },
      },
      get mediaDevices() {
        if (cameraMode === 'unavailable') return undefined;
        if (cameraMode === 'pending') return { getUserMedia: () => pendingCamera.promise };
        return {
          getUserMedia: () => Promise.resolve({
            getTracks: () => [{ stop() { stoppedTracks.push('track-1'); } }],
          }),
        };
      },
    },
  });
  hostRef = host;
  try {
    const rev = makeReviewedEvmTerms(rng);
    const trade = {
      subscribe: () => () => {},
      getSnapshot: () => host.vmValue({
        registry: { kind: 'ready', label: 'synthetic-demo', trust: null, samples: [] },
        job: { kind: 'idle' },
        reviews: [{ localId: 'loc-1', savedId: null, loaded: false, source: 'file', review: rev }],
        saved: { kind: 'idle' }, unreviewable: [], persistence: { unlocked: false, kind: 'idle' }, favorites: { kind: 'idle' },
      }),
    };
    const services = { selectionScope: () => 1 };
    let videoPaused = 0;
    let reviewHeadingFocused = 0;
    const videoEl = {
      srcObject: null,
      readyState: 0,
      videoWidth: 0,
      videoHeight: 0,
      play: () => (videoPlayRejects ? Promise.reject(new Error('PLAY_DENIED')) : Promise.resolve()),
      pause() { videoPaused++; },
    };

    const inst = host.mount('QrPanel', { services, trade, scope: 1 }, {
      attachRef(el) {
        if (el.type === 'video') return videoEl;
        if (el.type === 'h3' && el.props.id === 'qr-review-title') return { focus() { reviewHeadingFocused++; } };
        return undefined;
      },
    });
    const btnByText = (label, tree = inst.tree) => findNodes(tree, n => n.type === 'button' && textOf(n) === label)[0];

    // Pre-unmount listener assertions (H5)!
    assert.equal(docListeners.get('visibilitychange')?.size, 1, `${tag}: QrPanel registers 1 visibilitychange listener`);
    assert.equal(winListeners.get('pagehide')?.size, 1, `${tag}: QrPanel registers 1 pagehide listener`);

    // 1. Initial idle controls + camera unavailable -> exact CAMERA_UNAVAILABLE alert!
    assert.equal(findNodes(inst.tree, n => n.props?.['data-qr-phase'])[0].props['data-qr-phase'], 'idle', `${tag}: initial phase is idle`);
    assert.equal(btnByText(q.textRead).props.disabled, true, `${tag}: empty text disables textRead`);
    assert.equal(btnByText(q.fingerprintCreate).props.disabled, true, `${tag}: empty file disables fingerprintCreate`);
    btnByText(q.cameraStart).props.onClick();
    await inst.waitFor(tree => findNodes(tree, n => n.props?.role === 'alert').map(textOf).includes(q.errors.CAMERA_UNAVAILABLE), 'CAMERA_UNAVAILABLE alert');
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [q.errors.CAMERA_UNAVAILABLE], `${tag}: missing mediaDevices maps to CAMERA_UNAVAILABLE`);

    // Camera video.play() rejection cancels live preview cleanly!
    cameraMode = 'live';
    videoPlayRejects = true;
    btnByText(q.cameraStart).props.onClick();
    await inst.waitFor(tree => btnByText(q.cameraStop, tree)?.props.disabled === true && stoppedTracks.length === 1, 'video.play rejection cancels camera');
    assert.equal(videoEl.srcObject, null, `${tag}: video.play() rejection detaches srcObject`);
    videoPlayRejects = false;

    // Camera live -> capture() with readyState < 2 fails with exact CAMERA_UNAVAILABLE & cancels camera (M3)!
    btnByText(q.cameraStart).props.onClick();
    await inst.waitFor(tree => btnByText(q.cameraStop, tree)?.props.disabled === false && btnByText(q.cameraCapture, tree)?.props.disabled === false, 'camera live');
    assert.ok(videoEl.srcObject !== null, `${tag}: live camera attaches MediaStream to video`);
    btnByText(q.cameraCapture).props.onClick();
    inst.flush();
    assert.equal(videoEl.srcObject, null, `${tag}: readyState<2 captureQrFrame cancels camera and clears video.srcObject`);
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [q.errors.CAMERA_UNAVAILABLE], `${tag}: readyState<2 captureQrFrame shows CAMERA_UNAVAILABLE alert`);

    // Camera live -> capture() with readyState=2 & 16x16 frame reaches bundle.controller.reviewPixels(pixels) (QrPanel.tsx:111, M3)!
    const nowSecInit = Math.floor(fakeNowMs / 1000);
    const createdCap = await createQrEnvelope(
      { ...INPUTS['public-address'], chain: 'evm:31337' },
      qrDeps('pbt-panel-cap', nowSecInit),
    );
    const encodedCap = await encodeQrText(createdCap.envelope, { ...qrEncodeDeps(), nowSeconds: () => nowSecInit });
    assert.equal(encodedCap.ok, true, `${tag}: capture public-address QR encoded`);
    captureDecodeText = encodedCap.text;
    videoEl.readyState = 2;
    videoEl.videoWidth = 16;
    videoEl.videoHeight = 16;
    btnByText(q.cameraStart).props.onClick();
    await inst.waitFor(tree => btnByText(q.cameraCapture, tree)?.props.disabled === false, 'camera live for pixel capture');
    btnByText(q.cameraCapture).props.onClick();
    await inst.waitFor(tree => findNodes(tree, n => n.props?.['data-qr-phase'])[0]?.props['data-qr-phase'] === 'review', 'capture() reviewPixels loaded review');
    assert.equal(workerPosts.length, 1, `${tag}: capture() invoked decodePixels Worker once`);
    assert.deepEqual([workerPosts[0].width, workerPosts[0].height, workerPosts[0].byteLength], [16, 16, 16 * 16 * 4], `${tag}: capture() forwarded exact RGBA frame to reviewPixels`);
    btnByText(q.cancel).props.onClick();
    inst.flush();

    // Camera live -> Stop detaches video and stops tracks!
    btnByText(q.cameraStart).props.onClick();
    await inst.waitFor(tree => btnByText(q.cameraCapture, tree)?.props.disabled === false, 'camera live again');
    const tracksBeforeStop = stoppedTracks.length;
    btnByText(q.cameraStop).props.onClick();
    inst.flush();
    assert.equal(videoEl.srcObject, null, `${tag}: stopping camera clears video.srcObject`);
    assert.ok(videoPaused >= 1 && stoppedTracks.length === tracksBeforeStop + 1, `${tag}: stopping camera pauses video and stops tracks`);

    // Stale-generation cameraStart (C1): discard while getUserMedia pending -> await flushMacrotask() drains VM await depth 4 -> 0 alerts!
    cameraMode = 'pending';
    pendingCamera = host.vmDeferred();
    let lateStopped = 0;
    try {
      btnByText(q.cameraStart).props.onClick();
      inst.flush();
      btnByText(q.cancel).props.onClick(); // discard bumps generation!
      inst.flush();
      pendingCamera.resolve({ getTracks: () => [{ stop() { lateStopped++; } }] });
      await pendingCamera.promise;
      await flushMacrotask();
      inst.flush();
    } finally {
      pendingCamera.resolve({ getTracks: () => [] });
      pendingCamera = null;
      cameraMode = 'live';
    }
    assert.equal(lateStopped, 1, `${tag}: late getUserMedia stream stopped after discard`);
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert'), [], `${tag}: discarded cameraStart produces 0 error alerts after full depth-4 continuation (QrPanel.tsx:105)`);

    // Stale-generation run() (M3): discard while readEnvelopeFile is pending -> resolve invalid UTF-8 -> await flushMacrotask() -> 0 alerts (QrPanel.tsx:99)!
    const pendingRunFile = host.vmDeferred();
    try {
      findNodes(inst.tree, n => n.props?.id === 'qr-public-file')[0].props.onChange({
        currentTarget: { files: [{ size: 2, arrayBuffer: () => pendingRunFile.promise }] },
      });
      inst.flush();
      btnByText(q.publicFileRead).props.onClick();
      inst.flush();
      btnByText(q.cancel).props.onClick(); // discard bumps generation!
      inst.flush();
      pendingRunFile.resolve(host.vmArrayBuffer([0xff, 0xfe]));
      await pendingRunFile.promise;
      await flushMacrotask();
      inst.flush();
    } finally {
      pendingRunFile.resolve(host.vmArrayBuffer([0x41]));
    }
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert'), [], `${tag}: stale run() failure suppressed after discard (QrPanel.tsx:99)`);

    // 2. Invalid backup structure refused with FILE_FORMAT; valid backup creates fingerprint -> Confirm -> pre-Display absence -> Display -> Copy/stale-copy -> Download/revoke -> Compare!
    const invalidBytes = [0x7b, 0x22, 0x61, 0x22, 0x3a, 0x31, 0x7d];
    findNodes(inst.tree, n => n.props?.id === 'qr-fingerprint-file')[0].props.onChange({
      currentTarget: { files: [{ size: invalidBytes.length, async arrayBuffer() { return host.vmArrayBuffer(invalidBytes); } }] },
    });
    inst.flush();
    btnByText(q.fingerprintCreate).props.onClick();
    await inst.waitFor(tree => findNodes(tree, n => n.props?.role === 'alert').map(textOf).includes(q.errors.FILE_FORMAT), 'malformed backup FILE_FORMAT alert');
    assert.equal(findNodes(inst.tree, n => n.props?.['data-qr-phase'])[0].props['data-qr-phase'], 'error', `${tag}: malformed backup sets error phase`);

    const sampleBytes = makeValidBackupBytes(0);
    const diffBytes = makeValidBackupBytes(1);
    findNodes(inst.tree, n => n.props?.id === 'qr-fingerprint-file')[0].props.onChange({
      currentTarget: { files: [{ size: sampleBytes.length, async arrayBuffer() { return host.vmArrayBuffer(sampleBytes); } }] },
    });
    inst.flush();
    assert.equal(btnByText(q.fingerprintCreate).props.disabled, false, `${tag}: selected file enables fingerprintCreate`);
    btnByText(q.fingerprintCreate).props.onClick();
    await inst.waitFor(tree => findNodes(tree, n => n.props?.['data-qr-phase'])[0]?.props['data-qr-phase'] === 'review', 'fingerprint review ready');
    assert.ok(reviewHeadingFocused >= 1, `${tag}: entering review focuses reviewHeading (QrPanel.tsx:86)`);
    assert.equal(findNodes(inst.tree, n => n.props?.['data-qr-confirmed'])[0].props['data-qr-confirmed'], 'false', `${tag}: review starts unconfirmed`);
    assert.equal(intervals.size, 0, `${tag}: null expiresAt review registers 0 expiry intervals`);

    // Confirm -> verify <QrSymbol> absent BEFORE clicking Display -> Display -> Copy exact text -> Copy failure -> Download + 1000ms revoke!
    btnByText(q.confirm).props.onClick();
    await inst.waitFor(tree => findNodes(tree, n => n.props?.['data-qr-confirmed'])[0]?.props['data-qr-confirmed'] === 'true', 'fingerprint confirmed');
    assert.equal(findNodes(inst.tree, n => n.type === 'svg' && n.props.className === 'qr-symbol').length, 0, `${tag}: <QrSymbol> stays hidden until explicit Display click`);
    btnByText(q.display).props.onClick();
    inst.flush();
    assert.equal(findNodes(inst.tree, n => n.type === 'svg' && n.props.className === 'qr-symbol').length, 1, `${tag}: Display renders <QrSymbol> SVG`);

    btnByText(q.copy).props.onClick();
    await inst.waitFor(tree => textOf(tree).includes(q.copied), 'QR text copied');
    assert.equal(copiedTexts.length, 1, `${tag}: Copy invokes navigator.clipboard.writeText`);
    assert.ok(copiedTexts[0].startsWith('P2POFFRAMP:1:'), `${tag}: Copy writes exact canonical P2POFFRAMP:1 envelope text`);
    clipboardRejects = true;
    btnByText(q.copy).props.onClick();
    await inst.waitFor(tree => textOf(tree).includes(q.copyUnavailable), 'QR copy unavailable fallback');
    assert.equal(textOf(inst.tree).includes('CLIP_SECRET'), false, `${tag}: clipboard error never leaked`);
    clipboardRejects = false;

    btnByText(q.download).props.onClick();
    assert.equal(downloads.length, 1, `${tag}: Download triggers anchor download`);
    assert.equal(downloads[0].download, 'p2p-offramp-public-qr.txt', `${tag}: Download anchor sets exact filename`);
    assert.equal(downloads[0].href, 'blob:qr-1', `${tag}: Download anchor points to created object URL`);
    assert.equal(createdBlobs[0].type, 'text/plain;charset=utf-8', `${tag}: Download creates text/plain utf-8 Blob`);
    assert.equal(timeouts.size, 1, `${tag}: Download schedules 1000ms object URL revocation timer`);
    const [[revokeId, revokeEntry]] = [...timeouts.entries()];
    assert.equal(revokeEntry.ms, 1000, `${tag}: object URL revocation delay is 1000ms`);
    timeouts.delete(revokeId);
    revokeEntry.fn();
    assert.deepEqual(revokedUrls, ['blob:qr-1'], `${tag}: firing revocation timer revokes created object URL`);

    // Compare identical bytes -> match; different bytes -> different!
    findNodes(inst.tree, n => n.props?.id === 'qr-compare-file')[0].props.onChange({
      currentTarget: { files: [{ size: sampleBytes.length, async arrayBuffer() { return host.vmArrayBuffer(sampleBytes); } }] },
    });
    inst.flush();
    btnByText(q.compare).props.onClick();
    await inst.waitFor(tree => findNodes(tree, n => n.props?.['data-qr-comparison'] === 'match').length === 1, 'fingerprint compare match');
    assert.ok(textOf(inst.tree).includes(q.match), `${tag}: identical file comparison shows match`);

    findNodes(inst.tree, n => n.props?.id === 'qr-compare-file')[0].props.onChange({
      currentTarget: { files: [{ size: diffBytes.length, async arrayBuffer() { return host.vmArrayBuffer(diffBytes); } }] },
    });
    inst.flush();
    btnByText(q.compare).props.onClick();
    await inst.waitFor(tree => findNodes(tree, n => n.props?.['data-qr-comparison'] === 'different').length === 1, 'fingerprint compare different');
    assert.ok(textOf(inst.tree).includes(q.different), `${tag}: different file comparison shows different`);

    // Stale-generation copy(): discard while clipboard.writeText is pending -> await flushMacrotask() -> late resolve MUST NOT set copied notice!
    pendingClipboard = host.vmDeferred();
    try {
      btnByText(q.copy).props.onClick();
      btnByText(q.cancel).props.onClick(); // discard bumps generation!
      inst.flush();
      pendingClipboard.resolve();
      await pendingClipboard.promise;
      await flushMacrotask();
      inst.flush();
    } finally {
      pendingClipboard.resolve();
      pendingClipboard = null;
    }
    assert.equal(textOf(inst.tree).includes(q.copied), false, `${tag}: stale copy() after discard never sets copied notice`);

    // 3. Recovery-reference format selector ('p2p-offramp/offline-recovery-references/v1') + valid recovery reference export!
    const refBytes = makeValidRecoveryReferenceBytes(9);
    findNodes(inst.tree, n => n.props?.id === 'qr-fingerprint-format')[0].props.onChange({
      currentTarget: { value: 'p2p-offramp/offline-recovery-references/v1' },
    });
    findNodes(inst.tree, n => n.props?.id === 'qr-fingerprint-file')[0].props.onChange({
      currentTarget: { files: [{ size: refBytes.length, async arrayBuffer() { return host.vmArrayBuffer(refBytes); } }] },
    });
    inst.flush();
    btnByText(q.fingerprintCreate).props.onClick();
    await inst.waitFor(tree => findNodes(tree, n => n.props?.['data-qr-phase'])[0]?.props['data-qr-phase'] === 'review', 'recovery-references fingerprint ready');
    assert.ok(textOf(inst.tree).includes('p2p-offramp/offline-recovery-references/v1'), `${tag}: recovery-references format select builds matching fingerprint`);

    // Scope change discards active review!
    inst.rerender({ services, trade, scope: 2 });
    assert.equal(findNodes(inst.tree, n => n.props?.['data-qr-phase'])[0].props['data-qr-phase'], 'idle', `${tag}: scope change discards active QR review`);

    // 4. qr-public-file (readEnvelopeFile) loads trade-invite with expiresAt (<= GENERATION_TARGET_BYTES) -> verify generationTarget absent, pre-threshold (expiry - 61s) preserved, exact threshold (expiry - 60s) discards -> EXPIRED!
    const nowSec = Math.floor(fakeNowMs / 1000);
    const createdInv = await createQrEnvelope(
      { ...INPUTS['trade-invite'], chain: 'evm:31337', lifetimeSeconds: 300 },
      qrDeps('pbt-panel-exp', nowSec),
    );
    assert.equal(createdInv.ok, true, `${tag}: trade-invite envelope created`);
    const encodedInv = await encodeQrText(createdInv.envelope, { ...qrEncodeDeps(), nowSeconds: () => nowSec });
    assert.equal(encodedInv.ok, true, `${tag}: trade-invite QR text encoded`);
    const decodedSmall = await decodeQrText(encodedInv.text, { ...qrContext(), nowSeconds: () => nowSec, chains: ['evm:31337'] });
    assert.equal(decodedSmall.ok, true, `${tag}: small trade-invite decodes cleanly`);
    assert.ok(decodedSmall.review.envelopeBytes <= GENERATION_TARGET_BYTES, `${tag}: small trade-invite envelopeBytes <= GENERATION_TARGET_BYTES`);

    const invFileBytes = Array.from(new TextEncoder().encode(encodedInv.text));
    findNodes(inst.tree, n => n.props?.id === 'qr-public-file')[0].props.onChange({
      currentTarget: { files: [{ size: invFileBytes.length, async arrayBuffer() { return host.vmArrayBuffer(invFileBytes); } }] },
    });
    inst.flush();
    btnByText(q.publicFileRead).props.onClick();
    await inst.waitFor(tree => findNodes(tree, n => n.props?.['data-qr-phase'])[0]?.props['data-qr-phase'] === 'review', 'trade-invite loaded via public file');
    assert.equal(intervals.size, 1, `${tag}: review with expiresAt registers 1s expiry timer`);
    const expTimer = [...intervals.values()][0];
    assert.equal(expTimer.ms, 1000, `${tag}: expiry interval is 1000ms`);

    // Confirm + Display: envelopeBytes <= GENERATION_TARGET_BYTES omits generationTarget!
    btnByText(q.confirm).props.onClick();
    await inst.waitFor(tree => findNodes(tree, n => n.props?.['data-qr-confirmed'])[0]?.props['data-qr-confirmed'] === 'true', 'trade-invite confirmed');
    btnByText(q.display).props.onClick();
    inst.flush();
    assert.equal(textOf(inst.tree).includes(q.generationTarget), false, `${tag}: envelopeBytes <= GENERATION_TARGET_BYTES omits generationTarget`);

    // Pre-threshold check at expiry - 61s: MUST NOT discard!
    fakeNowMs = (nowSec + 239) * 1000;
    expTimer.fn();
    inst.flush();
    assert.equal(findNodes(inst.tree, n => n.props?.['data-qr-phase'])[0].props['data-qr-phase'], 'confirmed', `${tag}: expiry - 61s preserves active confirmed review`);

    // Exact threshold at expiry - 60s: auto-discard + EXPIRED alert + clears interval!
    fakeNowMs = (nowSec + 240) * 1000;
    expTimer.fn();
    inst.flush();
    assert.equal(findNodes(inst.tree, n => n.props?.['data-qr-phase'])[0].props['data-qr-phase'], 'idle', `${tag}: expiry timer discards review at expiry - 60s`);
    assert.ok(textOf(inst.tree).includes(q.errors.EXPIRED), `${tag}: expiry timer displays EXPIRED alert`);
    assert.equal(intervals.size, 0, `${tag}: discarding review clears expiry interval`);

    // 4b. Positive GENERATION_TARGET_BYTES check (H3): real signed trade-invite envelope with envelopeBytes > 1024 renders q.generationTarget after Confirm + Display!
    const largeNowSec = Math.floor(fakeNowMs / 1000);
    const createdLarge = await createQrEnvelope(
      { ...INPUTS['trade-invite'], chain: 'evm:31337', lifetimeSeconds: 600 },
      qrDeps('pbt-panel-large', largeNowSec),
    );
    assert.equal(createdLarge.ok, true, `${tag}: large trade-invite base created`);
    const largeEnvelope = {
      ...createdLarge.envelope,
      signature: { profile: 'size-probe', publicKey: createHash('sha256').update('size-probe-key').digest('hex'), value: 'ab'.repeat(300) },
    };
    const encodedLarge = await encodeQrText(largeEnvelope, { ...qrEncodeDeps(), nowSeconds: () => largeNowSec });
    assert.equal(encodedLarge.ok, true, `${tag}: large trade-invite QR text encoded`);
    const decodedLarge = await decodeQrText(encodedLarge.text, { ...qrContext(), nowSeconds: () => largeNowSec, chains: ['evm:31337'] });
    assert.equal(decodedLarge.ok, true, `${tag}: large trade-invite decodes cleanly`);
    assert.ok(decodedLarge.review.envelopeBytes > GENERATION_TARGET_BYTES, `${tag}: large envelope exceeds GENERATION_TARGET_BYTES (${decodedLarge.review.envelopeBytes} > ${GENERATION_TARGET_BYTES})`);
    findNodes(inst.tree, n => n.props?.id === 'qr-public-text')[0].props.onChange({ currentTarget: { value: encodedLarge.text } });
    inst.flush();
    findNodes(inst.tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
    await inst.waitFor(tree => findNodes(tree, n => n.props?.['data-qr-phase'])[0]?.props['data-qr-phase'] === 'review', 'large trade-invite review loaded');
    btnByText(q.confirm).props.onClick();
    await inst.waitFor(tree => findNodes(tree, n => n.props?.['data-qr-confirmed'])[0]?.props['data-qr-confirmed'] === 'true', 'large trade-invite confirmed');
    btnByText(q.display).props.onClick();
    inst.flush();
    assert.ok(textOf(inst.tree).includes(q.generationTarget), `${tag}: envelopeBytes > GENERATION_TARGET_BYTES renders q.generationTarget note (QrPanel.tsx:162)`);
    btnByText(q.cancel).props.onClick();
    inst.flush();

    // 5. qr-image-file (reviewImage) rejects non-image bytes with exact IMAGE_FORMAT alert (M3)!
    findNodes(inst.tree, n => n.props?.id === 'qr-image-file')[0].props.onChange({
      currentTarget: { files: [{ size: 4, async arrayBuffer() { return host.vmArrayBuffer([1, 2, 3, 4]); } }] },
    });
    inst.flush();
    btnByText(q.imageRead).props.onClick();
    await inst.waitFor(tree => findNodes(tree, n => n.props?.role === 'alert').map(textOf).includes(q.errors.IMAGE_FORMAT), 'invalid image file IMAGE_FORMAT alert');
    assert.equal(findNodes(inst.tree, n => n.props?.['data-qr-phase'])[0].props['data-qr-phase'], 'error', `${tag}: invalid image file sets error phase`);
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [q.errors.IMAGE_FORMAT], `${tag}: non-image bytes map to IMAGE_FORMAT alert`);

    // 6. visibilitychange (visible stays active vs hidden discards) AND pagehide discards active review; unmount removes all listeners!
    const createdAddr = await createQrEnvelope(
      { ...INPUTS['public-address'], chain: 'evm:31337' },
      qrDeps('pbt-panel-vis', Math.floor(fakeNowMs / 1000)),
    );
    const encodedAddr = await encodeQrText(createdAddr.envelope, { ...qrEncodeDeps(), nowSeconds: () => Math.floor(fakeNowMs / 1000) });
    findNodes(inst.tree, n => n.props?.id === 'qr-public-text')[0].props.onChange({ currentTarget: { value: encodedAddr.text } });
    inst.flush();
    findNodes(inst.tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
    await inst.waitFor(tree => findNodes(tree, n => n.props?.['data-qr-phase'])[0]?.props['data-qr-phase'] === 'review', 'review loaded before visibility check');

    // visibilitychange while visible MUST NOT discard!
    mockDoc.visibilityState = 'visible';
    for (const fn of [...docListeners.get('visibilitychange')]) fn();
    inst.flush();
    assert.equal(findNodes(inst.tree, n => n.props?.['data-qr-phase'])[0].props['data-qr-phase'], 'review', `${tag}: visibilitychange while visible preserves active review`);

    // visibilitychange while hidden discards!
    mockDoc.visibilityState = 'hidden';
    for (const fn of [...docListeners.get('visibilitychange')]) fn();
    inst.flush();
    assert.equal(findNodes(inst.tree, n => n.props?.['data-qr-phase'])[0].props['data-qr-phase'], 'idle', `${tag}: visibilitychange hidden discards active review`);
    mockDoc.visibilityState = 'visible';

    // Load fresh review -> pagehide MUST discard!
    findNodes(inst.tree, n => n.props?.id === 'qr-fingerprint-format')[0].props.onChange({ currentTarget: { value: 'p2p-offramp-backup/v1' } });
    findNodes(inst.tree, n => n.props?.id === 'qr-fingerprint-file')[0].props.onChange({
      currentTarget: { files: [{ size: sampleBytes.length, async arrayBuffer() { return host.vmArrayBuffer(sampleBytes); } }] },
    });
    inst.flush();
    btnByText(q.fingerprintCreate).props.onClick();
    await inst.waitFor(tree => findNodes(tree, n => n.props?.['data-qr-phase'])[0]?.props['data-qr-phase'] === 'review', 'review loaded before pagehide');
    for (const fn of [...winListeners.get('pagehide')]) fn();
    inst.flush();
    assert.equal(findNodes(inst.tree, n => n.props?.['data-qr-phase'])[0].props['data-qr-phase'], 'idle', `${tag}: pagehide discards active review (QrPanel.tsx:77)`);

    inst.unmount();
    assert.equal(docListeners.get('visibilitychange')?.size ?? 0, 0, `${tag}: unmount removes visibilitychange listener`);
    assert.equal(winListeners.get('pagehide')?.size ?? 0, 0, `${tag}: unmount removes pagehide listener`);
    assert.equal(intervals.size, 0, `${tag}: unmount leaves 0 intervals`);
  } finally {
    host.disposeAll();
  }
});

test('PBT: LocalBackupVerification profileId/passphrase/empty-file guards, revoke & owner-switch races, onChange, !blocked hiding, all error mappings, LOCAL_LIMIT_REACHED, and zeroization', async () => {
  const SEED = 0x10160001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=ui-local-backup-verification`;
  const pid = randHex(rng, 32);
  const otherPid = randHex(rng, 32);
  const validReceipt = {
    profileId: pid,
    revision: 5,
    scope: 'complete-profile-v1',
    envelopeSha256: randHex(rng, 64),
    backupSha256: randHex(rng, 64),
  };

  // 1. SSR invalid profileId disables controls
  const invalidHtml = render(LocalBackupVerification, { profileId: 'NOT-VALID', busy: false, verify: async () => null });
  assert.match(invalidHtml, /type="file"[^>]*disabled=""/, `${tag}: invalid profileId disables file input`);
  assert.match(invalidHtml, /type="submit"[^>]*disabled=""/, `${tag}: invalid profileId disables submit`);

  // 2. Mounted full lifecycle
  const host = createHookHost(localBackupVerifyCode, 'LocalBackupVerifyBundle');
  try {
    const verifyCalls = [];
    let verifyReply = host.vmValue(validReceipt);
    let pendingVerify = null;
    let enteredVerify = null;
    let verifyThrows = false;
    const verify = cmd => {
      verifyCalls.push({ type: cmd.type, profileId: cmd.profileId, passphrase: cmd.passphrase, bytes: cmd.bytes, copy: Array.from(cmd.bytes) });
      if (enteredVerify) { enteredVerify.resolve(); enteredVerify = null; }
      if (verifyThrows) return Promise.reject(new Error('VERIFY_BOOM'));
      return pendingVerify ? pendingVerify.promise : Promise.resolve(verifyReply);
    };

    const fileInput = { value: '', files: [] };
    const passInput = { value: '' };
    let resets = 0;
    const formEl = {
      elements: {
        namedItem(name) {
          if (name === 'verification-file') return fileInput;
          if (name === 'verification-passphrase') return passInput;
          return null;
        },
      },
      reset() { resets++; fileInput.value = ''; fileInput.files = []; passInput.value = ''; },
    };

    const inst = host.mount('LocalBackupVerification', { profileId: pid, busy: false, verify }, {
      attachRef: el => (el.type === 'form' ? formEl : undefined),
    });
    const submit = (target = formEl) => findNodes(inst.tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {}, currentTarget: target });

    // 2a. Missing file, empty passphrase, and passphrase.length === 1025 rejected before verify() with form reset!
    passInput.value = 'valid-pass'; fileInput.files = [];
    submit();
    assert.equal(passInput.value, '', `${tag}: missing file resets form clearing passphrase`);
    inst.flush();
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [m.backupVerifyFileRequired], `${tag}: missing file shows backupVerifyFileRequired`);

    passInput.value = ''; fileInput.files = [{ size: 3, async arrayBuffer() { return host.vmArrayBuffer([1, 2, 3]); } }];
    submit();
    inst.flush();
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [m.errors.INVALID_INPUT], `${tag}: empty passphrase shows INVALID_INPUT`);

    passInput.value = 'x'.repeat(1025); fileInput.files = [{ size: 3, async arrayBuffer() { return host.vmArrayBuffer([1, 2, 3]); } }];
    submit();
    inst.flush();
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [m.errors.INVALID_INPUT], `${tag}: >1024-char passphrase shows INVALID_INPUT`);

    // Runtime submit() early-return guard: wrong currentTarget element makes 0 calls and does not reset formEl!
    passInput.value = 'valid-pass'; fileInput.files = [{ size: 2, async arrayBuffer() { return host.vmArrayBuffer([1, 2]); } }];
    submit({ elements: formEl.elements, reset() {} });
    assert.equal(passInput.value, 'valid-pass', `${tag}: wrong currentTarget returns early without resetting form`);
    assert.equal(verifyCalls.length, 0, `${tag}: preflight & wrong-element rejections make 0 verify calls`);

    // Empty 0-byte buffer triggers INVALID_INPUT (LocalBackupVerification.tsx:58), oversized triggers restoreFileHelp (LIMIT_EXCEEDED)!
    passInput.value = 'x'.repeat(1024);
    fileInput.files = [{ size: 0, async arrayBuffer() { return host.vmArrayBuffer([]); } }];
    submit();
    await inst.waitFor(tree => findNodes(tree, n => n.props?.role === 'alert').length === 1, 'empty 0-byte file INVALID_INPUT');
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [m.errors.INVALID_INPUT], `${tag}: 0-byte buffer triggers INVALID_INPUT`);
    assert.equal(verifyCalls.length, 0, `${tag}: 0-byte buffer never calls verify`);

    passInput.value = 'valid-pass';
    fileInput.files = [{ size: MAX_BACKUP_BYTES + 1, async arrayBuffer() { return host.vmArrayBuffer([1]); } }];
    submit();
    await inst.waitFor(tree => textOf(tree).includes(m.restoreFileHelp) && findNodes(tree, n => n.props?.role === 'alert').length === 1, 'oversized file restoreFileHelp');
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [m.restoreFileHelp], `${tag}: LIMIT_EXCEEDED maps to restoreFileHelp`);

    // 2b. Clean verify at exact passphrase=1024: exact payload forwarded, zeroizes bytes, renders verified receipt + backupSha256!
    const exact1024 = 'a'.repeat(1024);
    passInput.value = exact1024;
    fileInput.files = [{ size: 4, async arrayBuffer() { return host.vmArrayBuffer([11, 22, 33, 44]); } }];
    submit();
    await inst.waitFor(tree => textOf(tree).includes(validReceipt.backupSha256), 'verified receipt rendered');
    assert.equal(verifyCalls.length, 1, `${tag}: exact 1024-char passphrase admitted`);
    assert.equal(verifyCalls[0].type, 'backup.verify', `${tag}: verify command type is backup.verify`);
    assert.equal(verifyCalls[0].profileId, pid, `${tag}: verify command forwards exact profileId`);
    assert.equal(verifyCalls[0].passphrase, exact1024, `${tag}: verify command forwards exact 1024-char passphrase`);
    assert.deepEqual(verifyCalls[0].copy, [11, 22, 33, 44], `${tag}: exact bytes delivered to verify`);
    assert.ok(verifyCalls[0].bytes.every(b => b === 0), `${tag}: runBoundedImport zeroizes backup bytes`);
    assert.ok(textOf(inst.tree).includes(m.backupVerified(pid, validReceipt.revision)), `${tag}: verified header rendered`);

    // Idle file input onChange={changed} clears displayed result (LocalBackupVerification.tsx:37-39, 90)!
    findNodes(inst.tree, n => n.type === 'input' && n.props.name === 'verification-file')[0].props.onChange();
    inst.flush();
    assert.equal(textOf(inst.tree).includes(validReceipt.backupSha256), false, `${tag}: file onChange clears prior verification receipt`);

    // Idle busy=true resets form and clears result (LocalBackupVerification.tsx:32) AND runtime submit() guard ignores submit while busy=true!
    passInput.value = 'valid-pass';
    fileInput.files = [{ size: 2, async arrayBuffer() { return host.vmArrayBuffer([9, 8]); } }];
    submit();
    await inst.waitFor(tree => textOf(tree).includes(validReceipt.backupSha256), 'receipt before idle busy');
    passInput.value = 'unsent-secret';
    const resetsBeforeIdleBusy = resets;
    inst.rerender({ profileId: pid, busy: true, verify });
    assert.ok(resets > resetsBeforeIdleBusy && passInput.value === '', `${tag}: idle parent busy=true resets form (LocalBackupVerification.tsx:32)`);
    assert.equal(textOf(inst.tree).includes(validReceipt.backupSha256), false, `${tag}: idle parent busy=true clears prior result`);
    const callsWhileBusy = verifyCalls.length;
    passInput.value = 'blocked'; fileInput.files = [{ size: 2, async arrayBuffer() { return host.vmArrayBuffer([1, 2]); } }];
    submit();
    assert.equal(verifyCalls.length, callsWhileBusy, `${tag}: runtime submit() guard blocks while busy=true`);
    inst.rerender({ profileId: pid, busy: false, verify });

    // 2c. All string/null error responses + foreign profileId + malformed receipt (parseBackupVerificationReceipt throw) + thrown -> PROTOCOL_ERROR!
    for (const [reply, throwing, expected] of [
      ['BACKUP_MISMATCH', false, m.backupVerifyMismatch],
      ['AUTHENTICATION_FAILED', false, m.errors.AUTHENTICATION_FAILED],
      ['INVALID_INPUT', false, m.errors.INVALID_INPUT],
      ['BUSY', false, m.errors.BUSY],
      ['UNKNOWN_CODE', false, m.errors.PROTOCOL_ERROR],
      [null, false, m.errors.PROTOCOL_ERROR],
      [host.vmValue({ ...validReceipt, profileId: otherPid }), false, m.backupVerifyMismatch],
      [host.vmValue({ profileId: pid, revision: 'NOT_AN_INT' }), false, m.errors.PROTOCOL_ERROR],
      [null, true, m.errors.PROTOCOL_ERROR],
    ]) {
      verifyReply = reply;
      verifyThrows = throwing;
      passInput.value = 'valid-pass';
      fileInput.files = [{ size: 2, async arrayBuffer() { return host.vmArrayBuffer([5, 6]); } }];
      const callsBefore = verifyCalls.length;
      submit();
      await inst.waitFor(tree => verifyCalls.length === callsBefore + 1 && findNodes(tree, n => n.props?.role === 'alert').length === 1, `reply=${String(reply)}`);
      assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [expected], `${tag} reply=${String(reply)}: exact alert copy`);
    }
    verifyThrows = false;
    verifyReply = host.vmValue(validReceipt);

    // 2d. H6 & M1 mutation-killers: duplicate submit ignored without resetting form or alerting (line 43), and competing busy=true BEFORE dispatch revokes file read even when busy flips BACK to false BEFORE heldRead settles!
    const heldRead = host.vmDeferred();
    passInput.value = 'valid-pass';
    fileInput.files = [{ size: 3, arrayBuffer: () => heldRead.promise }];
    const callsBeforePreBusy = verifyCalls.length;
    try {
      submit();
      inst.flush();
      assert.equal(findNodes(inst.tree, n => n.type === 'form')[0].props['aria-busy'], true, `${tag}: working=true during file read`);
      // Duplicate submit while active.current !== null MUST return early without resetting passInput or alerting (LocalBackupVerification.tsx:43, M1)!
      passInput.value = 'dup-pass';
      fileInput.files = [{ size: 3, async arrayBuffer() { return host.vmArrayBuffer([1, 2, 3]); } }];
      submit();
      await flushMacrotask();
      inst.flush();
      assert.equal(passInput.value, 'dup-pass', `${tag}: duplicate submit while active does not reset form (LocalBackupVerification.tsx:43)`);
      assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert'), [], `${tag}: duplicate submit while active emits 0 alerts (LocalBackupVerification.tsx:43)`);
      // Competing parent busy=true revokes attempt, THEN parent clears busy=false BEFORE heldRead resolves!
      inst.rerender({ profileId: pid, busy: true, verify });
      assert.equal(findNodes(inst.tree, n => n.type === 'form')[0].props['aria-busy'], false, `${tag}: pre-dispatch parent busy=true revokes reading attempt`);
      inst.rerender({ profileId: pid, busy: false, verify });
      heldRead.resolve(host.vmArrayBuffer([1, 2, 3]));
      await heldRead.promise;
      await flushMacrotask();
    } finally {
      heldRead.resolve(host.vmArrayBuffer([1]));
    }
    inst.flush();
    assert.equal(verifyCalls.length, callsBeforePreBusy, `${tag}: revoked pre-dispatch read never calls verify even after busy returns to false (LocalBackupVerification.tsx:34)`);
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert'), [], `${tag}: revoked pre-dispatch read leaves 0 stale alerts`);

    // 2e. Post-dispatch parent busy=true preserves active verification, hides receipt while busy=true (!blocked &&, line 104), and reveals once busy clears!
    pendingVerify = host.vmDeferred();
    enteredVerify = Promise.withResolvers();
    passInput.value = 'valid-pass';
    fileInput.files = [{ size: 3, async arrayBuffer() { return host.vmArrayBuffer([7, 8, 9]); } }];
    try {
      submit();
      await withTimeout(enteredVerify.promise, 'LocalBackupVerification enteredVerify');
      inst.flush();
      inst.rerender({ profileId: pid, busy: true, verify });
      assert.equal(findNodes(inst.tree, n => n.type === 'form')[0].props['aria-busy'], true, `${tag}: post-dispatch parent busy=true preserves dispatched working state`);
      pendingVerify.resolve(host.vmValue(validReceipt));
      await pendingVerify.promise;
      await flushMacrotask();
      inst.flush();
      // While busy is STILL true, !blocked && MUST hide the receipt (LocalBackupVerification.tsx:104)!
      assert.equal(textOf(inst.tree).includes(validReceipt.backupSha256), false, `${tag}: receipt hidden while parent busy=true (!blocked guard, line 104)`);
    } finally {
      pendingVerify.resolve('BUSY');
      pendingVerify = null;
    }
    inst.rerender({ profileId: pid, busy: false, verify });
    assert.ok(textOf(inst.tree).includes(validReceipt.backupSha256), `${tag}: dispatched verification reveals receipt once parent busy clears`);

    // 2f. Cancel button suppresses BOTH late receipt AND late rejection (catch !current(), line 75)!
    for (const rejectLate of [false, true]) {
      pendingVerify = host.vmDeferred();
      enteredVerify = Promise.withResolvers();
      passInput.value = 'valid-pass';
      fileInput.files = [{ size: 3, async arrayBuffer() { return host.vmArrayBuffer([1, 2, 3]); } }];
      try {
        submit();
        await withTimeout(enteredVerify.promise, `enteredVerify before cancel rejectLate=${rejectLate}`);
        inst.flush();
        findNodes(inst.tree, n => n.type === 'button' && textOf(n) === m.backupVerifyCancel)[0].props.onClick();
        inst.flush();
        assert.ok(findNodes(inst.tree, n => n.props?.role === 'status').map(textOf).includes(m.backupVerifyCancelled), `${tag}: cancel renders backupVerifyCancelled status`);
        if (rejectLate) {
          pendingVerify.reject(new Error('LATE_CANCEL_BOOM'));
          await pendingVerify.promise.catch(() => {});
        } else {
          pendingVerify.resolve(host.vmValue(validReceipt));
          await pendingVerify.promise;
        }
        await flushMacrotask();
      } finally {
        pendingVerify.resolve('BUSY');
        pendingVerify = null;
      }
      inst.flush();
      assert.equal(textOf(inst.tree).includes(validReceipt.backupSha256), false, `${tag} rejectLate=${rejectLate}: late receipt after cancel ignored`);
      assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert'), [], `${tag} rejectLate=${rejectLate}: late rejection after cancel ignored`);
    }

    // 2g. Passphrase onChange={changed} mid-flight revokes active attempt & suppresses late receipt (LocalBackupVerification.tsx:37, 95)!
    pendingVerify = host.vmDeferred();
    enteredVerify = Promise.withResolvers();
    passInput.value = 'valid-pass';
    fileInput.files = [{ size: 3, async arrayBuffer() { return host.vmArrayBuffer([4, 5, 6]); } }];
    try {
      submit();
      await withTimeout(enteredVerify.promise, 'enteredVerify before passphrase onChange');
      inst.flush();
      findNodes(inst.tree, n => n.type === 'input' && n.props.name === 'verification-passphrase')[0].props.onChange();
      inst.flush();
      assert.equal(findNodes(inst.tree, n => n.type === 'form')[0].props['aria-busy'], false, `${tag}: passphrase onChange revokes active verification`);
      pendingVerify.resolve(host.vmValue(validReceipt));
      await pendingVerify.promise;
      await flushMacrotask();
    } finally {
      pendingVerify.resolve('BUSY');
      pendingVerify = null;
    }
    inst.flush();
    assert.equal(textOf(inst.tree).includes(validReceipt.backupSha256), false, `${tag}: late receipt after passphrase onChange ignored`);

    // 2h. Profile switch AND verify callback switch mid-flight revoke attempt via [profileId, verify] effect & owner.current === session (lines 23-28, 53)!
    const verify2 = cmd => verify(cmd);
    for (const [label, nextProps] of [
      ['profile-switch', { profileId: otherPid, busy: false, verify }],
      ['callback-switch', { profileId: pid, busy: false, verify: verify2 }],
    ]) {
      inst.rerender({ profileId: pid, busy: false, verify });
      pendingVerify = host.vmDeferred();
      enteredVerify = Promise.withResolvers();
      passInput.value = 'valid-pass';
      fileInput.files = [{ size: 3, async arrayBuffer() { return host.vmArrayBuffer([2, 3, 4]); } }];
      try {
        submit();
        await withTimeout(enteredVerify.promise, `enteredVerify before ${label}`);
        inst.flush();
        inst.rerender(nextProps);
        assert.equal(findNodes(inst.tree, n => n.type === 'form')[0].props['aria-busy'], false, `${tag} ${label}: rerender revokes active attempt`);
        pendingVerify.resolve(host.vmValue(validReceipt));
        await pendingVerify.promise;
        await flushMacrotask();
      } finally {
        pendingVerify.resolve('BUSY');
        pendingVerify = null;
      }
      inst.flush();
      assert.equal(textOf(inst.tree).includes(validReceipt.backupSha256), false, `${tag} ${label}: late receipt after session switch suppressed`);
    }

    // 2i. LOCAL_LIMIT_REACHED -> m.errors.BUSY (line 77) via second concurrent mounted LocalBackupVerification competing for module importOwner!
    inst.rerender({ profileId: pid, busy: false, verify });
    const fileInput2 = { value: '', files: [] };
    const passInput2 = { value: '' };
    const formEl2 = {
      elements: {
        namedItem(name) {
          if (name === 'verification-file') return fileInput2;
          if (name === 'verification-passphrase') return passInput2;
          return null;
        },
      },
      reset() { fileInput2.value = ''; fileInput2.files = []; passInput2.value = ''; },
    };
    const inst2 = host.mount('LocalBackupVerification', { profileId: pid, busy: false, verify }, {
      attachRef: el => (el.type === 'form' ? formEl2 : undefined),
    });
    pendingVerify = host.vmDeferred();
    enteredVerify = Promise.withResolvers();
    passInput.value = 'valid-pass';
    fileInput.files = [{ size: 3, async arrayBuffer() { return host.vmArrayBuffer([1, 2, 3]); } }];
    try {
      submit();
      await withTimeout(enteredVerify.promise, 'first instance holding importOwner');
      passInput2.value = 'valid-pass';
      fileInput2.files = [{ size: 3, async arrayBuffer() { return host.vmArrayBuffer([4, 5, 6]); } }];
      findNodes(inst2.tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {}, currentTarget: formEl2 });
      await inst2.waitFor(tree => findNodes(tree, n => n.props?.role === 'alert').map(textOf).includes(m.errors.BUSY), 'LOCAL_LIMIT_REACHED maps to BUSY');
      assert.deepEqual(findNodes(inst2.tree, n => n.props?.role === 'alert').map(textOf), [m.errors.BUSY], `${tag}: concurrent import LOCAL_LIMIT_REACHED maps to m.errors.BUSY (line 77)`);
      pendingVerify.resolve(host.vmValue(validReceipt));
      await pendingVerify.promise;
    } finally {
      pendingVerify.resolve('BUSY');
      pendingVerify = null;
      inst2.unmount();
    }

    // 2j. Invalid profileId runtime submit() early-return guard + unmount reset!
    const callsBeforeInvalid = verifyCalls.length;
    inst.rerender({ profileId: 'NOT-VALID', busy: false, verify });
    passInput.value = 'valid-pass';
    fileInput.files = [{ size: 2, async arrayBuffer() { return host.vmArrayBuffer([1, 2]); } }];
    submit();
    assert.equal(verifyCalls.length, callsBeforeInvalid, `${tag}: invalid profileId runtime submit guard makes 0 verify calls`);

    const resetsBeforeUnmount = resets;
    inst.unmount();
    assert.ok(resets > resetsBeforeUnmount, `${tag}: unmount resets form`);
    assert.equal(inst.unmountedSetStates, 0, `${tag}: zero setState calls after LocalBackupVerification unmount`);
  } finally {
    host.disposeAll();
  }
});
