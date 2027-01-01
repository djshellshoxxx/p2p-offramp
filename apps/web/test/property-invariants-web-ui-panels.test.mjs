import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { build } from 'vite';

import { StartupCompatibilityNotice } from '../src/ui/StartupCompatibilityNotice.tsx';
import { probeStartupCapabilities } from '../src/compatibility/probe.ts';
import { requiredApiStatus } from '../src/compatibility/startup.ts';
import { LocalScreenAnalytics } from '../src/ui/LocalScreenAnalytics.tsx';
import { GenericAppShare } from '../src/ui/GenericAppShare.tsx';
import { RetentionPreviewPanel } from '../src/ui/RetentionPreviewPanel.tsx';
import { SignedUpdatePanel, SignedUpdateReview } from '../src/ui/SignedUpdatePanel.tsx';
import { PrivacyPolicySelector } from '../src/ui/PrivacyPolicySelector.tsx';
import { PrivacyStatusPanel } from '../src/ui/PrivacyStatusPanel.tsx';
import { PrivacyStatusDetails } from '../src/ui/PrivacyStatusDetails.tsx';
import { LockedBackup, downloadEncryptedBackup } from '../src/ui/LockedBackup.tsx';
import { StatusBadge } from '../src/ui/design/StatusBadge.tsx';
import { TradeGuide } from '../src/ui/guide/TradeGuide.tsx';
import { messages as m } from '../src/ui/messages.ts';
import { englishGroup } from '../src/ui/locale/en.ts';
import { message } from '../src/ui/locale/runtime.ts';
import { errorMessage } from '../src/ui/routes.ts';

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randHex(rng, len) {
  const chars = '0123456789abcdef';
  let out = '';
  for (let i = 0; i < len; i++) out += chars[Math.floor(rng() * 16)];
  return out;
}

const render = (component, props) => renderToStaticMarkup(createElement(component, props));

const findNodes = (node, pred) => Array.isArray(node)
  ? node.flatMap(child => findNodes(child, pred))
  : !node || typeof node !== 'object' ? []
  : [...(pred(node) ? [node] : []), ...findNodes(node.props?.children, pred)];

const textOf = node => Array.isArray(node)
  ? node.map(textOf).join('')
  : typeof node === 'string' || typeof node === 'number' ? String(node)
  : node?.props ? textOf(node.props.children) : '';

const sameDeps = (a, b) => a !== undefined && b !== undefined && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

async function compileUiModule(relPath, bundleName) {
  const entry = fileURLToPath(new URL(relPath, import.meta.url));
  const out = await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [{
      name: `pbt-ui-harness-${bundleName}`,
      enforce: 'pre',
      resolveId(id) {
        if (id === 'react' || id === 'react/jsx-runtime') return `\0pbt-ui-${id}`;
      },
      load(id) {
        if (id === '\0pbt-ui-react') {
          return ['useState', 'useRef', 'useMemo', 'useId', 'useEffect', 'useLayoutEffect', 'useSyncExternalStore']
            .map(name => `export const ${name} = (...args) => globalThis.__hooks.${name}(...args);`)
            .join('\n');
        }
        if (id === '\0pbt-ui-react/jsx-runtime') {
          return `export const Fragment = Symbol.for('pbt.ui.fragment');
export const jsx = (type, props, key) => ({ $$el: true, type, props: props ?? {}, key: key ?? null });
export const jsxs = jsx;`;
        }
      },
    }],
    build: { write: false, minify: false, lib: { entry, formats: ['iife'], name: bundleName } },
  });
  const output = Array.isArray(out) ? out[0].output : out.output;
  assert.equal(output.length, 1, `seed=0x0 tag=ui-harness compileUiModule(${bundleName}): single bundle output`);
  return output[0].code;
}

const [
  genericAppShareCode,
  retentionPreviewCode,
  lockedBackupCode,
  privacyPolicySelectorCode,
  localScreenAnalyticsCode,
  privacyStatusPanelCode,
] = await Promise.all([
  compileUiModule('../src/ui/GenericAppShare.tsx', 'GenericAppShareBundle'),
  compileUiModule('../src/ui/RetentionPreviewPanel.tsx', 'RetentionPreviewBundle'),
  compileUiModule('../src/ui/LockedBackup.tsx', 'LockedBackupBundle'),
  compileUiModule('../src/ui/PrivacyPolicySelector.tsx', 'PrivacyPolicyBundle'),
  compileUiModule('../src/ui/LocalScreenAnalytics.tsx', 'LocalScreenAnalyticsBundle'),
  compileUiModule('../src/ui/PrivacyStatusPanel.tsx', 'PrivacyStatusPanelBundle'),
]);

const FRAGMENT = Symbol.for('pbt.ui.fragment');

/**
 * Re-entrancy-safe React hook reconciler with path-keyed child component state,
 * exact cleanup-once semantics, strict settle assertion, and event-driven waitFor().
 */
function createHookHost(code, bundleName, extraEnv = {}) {
  const handles = [];
  const env = {
    AbortController,
    AbortSignal,
    Blob,
    URL,
    TextEncoder,
    TextDecoder,
    performance,
    crypto,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    ...extraEnv,
    __hooks: null,
  };
  runInNewContext(`${code}\n;globalThis.__vmJsonParse = JSON.parse;`, env);
  const exportsObj = env[bundleName];
  const vmValue = value => env.__vmJsonParse(JSON.stringify(value));

  function mount(exportName, initialProps, options = {}) {
    const rootComp = exportsObj[exportName];
    const compInstances = new Map();
    const waiters = new Set();
    let currentInst = null;
    let dirty = true;
    let mounted = true;
    let rendering = false;
    let notifying = false;
    let props = initialProps;
    let tree = null;
    const mountId = handles.length + 1;
    const throwOnStoreUpdate = options.throwOnStoreUpdate === true;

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
      for (const eff of inst.effects) runCleanupOnce(eff);
    };

    const hooks = {
      useState(init) {
        const inst = currentInst;
        const at = inst.stateAt++;
        if (!(at in inst.states)) inst.states[at] = typeof init === 'function' ? init() : init;
        return [inst.states[at], val => {
          if (!mounted || !inst.active) return;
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
      useId() {
        const inst = currentInst;
        const at = inst.idAt++;
        if (!(at in inst.ids)) inst.ids[at] = `pbt-id-${mountId}-${inst.path}-${at}`;
        return inst.ids[at];
      },
      useLayoutEffect(cb, deps) {
        const inst = currentInst;
        const at = inst.effectAt++;
        const prev = inst.effects[at];
        if (!prev || !sameDeps(prev.deps, deps)) {
          inst.effects[at] = { cb, deps, pending: true, stop: prev?.stop };
        }
      },
      useEffect(cb, deps) {
        hooks.useLayoutEffect(cb, deps);
      },
      useSyncExternalStore(sub, get) {
        const inst = currentInst;
        hooks.useLayoutEffect(() => sub(() => {
          if (throwOnStoreUpdate) throw new Error('STORE_LISTENER_BOOM');
          if (mounted && inst.active) {
            dirty = true;
            notifyWaiters();
          }
        }), [sub]);
        return get();
      },
    };

    function renderNode(el, path, visited) {
      if (el === null || el === undefined || typeof el === 'boolean') return null;
      if (Array.isArray(el)) return el.map((child, idx) => renderNode(child, `${path}[${idx}]`, visited));
      if (typeof el !== 'object') return String(el);
      if (el.type === FRAGMENT) return renderNode(el.props.children, `${path}/F`, visited);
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
            effects: [],
            ids: [],
            stateAt: 0,
            refAt: 0,
            memoAt: 0,
            effectAt: 0,
            idAt: 0,
          };
          compInstances.set(key, inst);
        }
        visited.add(key);
        inst.stateAt = inst.refAt = inst.memoAt = inst.effectAt = inst.idAt = 0;
        const prev = currentInst;
        currentInst = inst;
        let out;
        try {
          out = el.type(el.props);
        } finally {
          currentInst = prev;
        }
        return renderNode(out, key, visited);
      }
      return {
        type: el.type,
        props: { ...el.props, children: renderNode(el.props?.children, `${path}/${el.type}`, visited) },
      };
    }

    const renderNow = () => {
      if (!mounted || rendering) return tree;
      rendering = true;
      try {
        for (let pass = 0; pass < 16 && dirty && mounted; pass++) {
          dirty = false;
          const visited = new Set();
          env.__hooks = hooks;
          tree = renderNode({ $$el: true, type: rootComp, props, key: null }, 'root', visited);
          for (const [key, inst] of [...compInstances.entries()]) {
            if (!visited.has(key)) unmountComp(inst);
          }
          for (const inst of [...compInstances.values()]) {
            for (const eff of inst.effects) {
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
        rendering = false;
      }
      notifyWaiters();
      return tree;
    };

    const handle = {
      get tree() { return tree; },
      flush() { return renderNow(); },
      markDirty() {
        dirty = true;
        return renderNow();
      },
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
        notifyWaiters();
      },
    };
    handles.push(handle);
    renderNow();
    return handle;
  }

  return {
    exports: exportsObj,
    env,
    vmValue,
    mount,
    disposeAll() {
      for (const h of handles) h.unmount();
    },
  };
}

const REQUIRED_KEYS = ['secure-context', 'webcrypto', 'bounded-worker', 'indexeddb', 'file-import', 'file-export'];
const OPTIONAL_KEYS = ['camera', 'share', 'clipboard'];

function makeCapabilities(presentRequired, presentOptional, storageAccess = 'unverified') {
  const ports = {};
  for (const key of REQUIRED_KEYS) ports[key] = () => presentRequired.has(key);
  for (const key of OPTIONAL_KEYS) ports[key] = () => presentOptional.has(key);
  return probeStartupCapabilities(ports, storageAccess);
}

const SCREEN_MESSAGES = Object.freeze({
  title: 'Local screen counts',
  help: 'Counts stay on this device.',
  off: 'Counting is off',
  on: 'Counting is on',
  unavailable: 'Counting unavailable',
  optIn: 'Enable counts',
  optOut: 'Disable counts',
  clear: 'Clear counts',
  reviewExport: 'Review export',
  previewTitle: 'Export preview',
  download: 'Download JSON',
  exportUnavailable: 'Export failed',
  screenColumn: 'Screen',
  countColumn: 'Count',
  categoryLabels: Object.freeze({ home: 'Home', offers: 'Offers', trade: 'Trade', recovery: 'Recovery', settings: 'Settings' }),
});

const POLICY_MESSAGES = Object.freeze({
  policyTitle: 'Transport policy',
  policyIntro: 'Choose strict or ordinary mode.',
  policyOrdinary: 'Ordinary',
  policyStrict: 'Strict',
  policyApply: 'Apply policy',
  policyRelaxConsent: 'I understand ordinary mode',
  policySelected: 'Selected mode',
  policyUnavailable: 'Unavailable',
  policyLoading: 'Loading policy',
  policyBusy: 'Applying policy',
  policyChanged: 'Policy changed',
  policyUnknownCoverage: 'Unknown coverage',
  policyChannels: 'Brokered channels',
  policyNoChannels: 'No channels',
  policyBytesSent: 'Zero bytes sent by default',
  policyRetry: 'Retry policy',
  channelLabels: Object.freeze({ rpc: 'RPC', relay: 'Relay', map: 'Map', proof: 'Proof', update: 'Update', wallet: 'Wallet' }),
});

test('PBT: StartupCompatibilityNotice 64-mask x storageAccess matrix, runtimeUnavailable gating, and startup.ts tampered-snapshot fail-closed guards', () => {
  const SEED = 0x99010001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=ui-startup-compat`;
  const c = m.compatibility;
  const labelByKey = {
    'secure-context': c.secureContext,
    webcrypto: c.encryption,
    'bounded-worker': c.processing,
    indexeddb: c.storage,
    'file-import': c.fileImport,
    'file-export': c.fileExport,
  };
  const storageStates = ['unverified', 'available', 'unavailable'];

  // 1. Exhaustive 64-mask x runtimeUnavailable + full 3-storageAccess coverage on mask=63 (all required present)
  for (let mask = 0; mask < 64; mask++) {
    const storagesToCheck = mask === 63 ? storageStates : [storageStates[mask % storageStates.length]];
    for (const storageAccess of storagesToCheck) {
      const req = new Set();
      const missing = [];
      for (let bit = 0; bit < REQUIRED_KEYS.length; bit++) {
        const key = REQUIRED_KEYS[bit];
        const present = (mask & (1 << bit)) !== 0;
        if (present) req.add(key);
        if (!present || (key === 'indexeddb' && storageAccess === 'unavailable')) missing.push(key);
      }
      const opt = new Set(OPTIONAL_KEYS.filter(() => rng() < 0.5));
      const snapshot = makeCapabilities(req, opt, storageAccess);

      for (const runtimeUnavailable of [false, true]) {
        const html = render(StartupCompatibilityNotice, { snapshot, runtimeUnavailable });
        if (missing.length === 0 && !runtimeUnavailable) {
          assert.equal(html, '', `${tag} mask=${mask} storage=${storageAccess}: all required present & runtime available renders nothing`);
          continue;
        }
        assert.match(html, /<section class="notice" aria-labelledby="startup-compatibility-title">/, `${tag} mask=${mask} ru=${runtimeUnavailable}: named notice section`);
        assert.ok(html.includes('href="#/recovery"'), `${tag} mask=${mask} ru=${runtimeUnavailable}: includes recovery link`);
        assert.ok(html.includes(c.qualificationWarning), `${tag} mask=${mask} ru=${runtimeUnavailable}: includes qualificationWarning`);
        if (missing.length > 0) {
          assert.ok(html.includes(`<h2 id="startup-compatibility-title">${c.readOnlyTitle}</h2>`), `${tag} mask=${mask} storage=${storageAccess}: readOnlyTitle`);
          assert.ok(html.includes(c.readOnlyHelp), `${tag} mask=${mask} storage=${storageAccess}: readOnlyHelp`);
          const expectedList = missing.map(k => labelByKey[k]).join(', ');
          assert.ok(html.includes(c.missingFeatures(expectedList)), `${tag} mask=${mask} storage=${storageAccess}: exact missing features list`);
        } else {
          assert.ok(html.includes(`<h2 id="startup-compatibility-title">${c.recoveryTitle}</h2>`), `${tag} mask=${mask} storage=${storageAccess}: recoveryTitle when runtimeUnavailable`);
          assert.ok(html.includes(c.runtimeFailure), `${tag} mask=${mask} storage=${storageAccess}: runtimeFailure copy`);
          assert.equal(html.includes(c.missingFeatures('')), false, `${tag} mask=${mask} storage=${storageAccess}: runtimeUnavailable omits missing-features paragraph`);
        }
      }
    }
  }

  // 2. Direct startup.ts tampered/malformed snapshot fail-closed guards (mode tampering, storageAccess tampering, prototype pollution, throwing getter)
  const validFull = makeCapabilities(new Set(REQUIRED_KEYS), new Set(OPTIONAL_KEYS), 'available');
  assert.deepEqual(requiredApiStatus(validFull), { eligible: true, missing: [] }, `${tag}: clean snapshot eligible`);

  // Tampered mode !== 'runtime-candidate' with all required='present' -> ineligible!
  const badMode = { ...validFull, mode: 'read-only' };
  assert.equal(requiredApiStatus(badMode).eligible, false, `${tag}: mode !== runtime-candidate fails closed`);
  assert.ok(render(StartupCompatibilityNotice, { snapshot: badMode, runtimeUnavailable: false }).includes(c.recoveryTitle), `${tag}: badMode triggers notice`);

  // Tampered storageAccess !== 'available'|'unverified' with indexeddb='present' -> forces indexeddb missing!
  const badStorage = { ...validFull, storageAccess: 'corrupted' };
  const badStorageStatus = requiredApiStatus(badStorage);
  assert.equal(badStorageStatus.eligible, false, `${tag}: corrupted storageAccess fails closed`);
  assert.deepEqual(badStorageStatus.missing, ['indexeddb'], `${tag}: corrupted storageAccess marks indexeddb missing`);

  // Prototype-inherited required map rejected by ownValue!
  const protoReq = Object.create(validFull.required);
  const protoSnap = { ...validFull, required: protoReq };
  const protoStatus = requiredApiStatus(protoSnap);
  assert.equal(protoStatus.eligible, false, `${tag}: prototype-inherited required flags rejected`);
  assert.equal(protoStatus.missing.length, REQUIRED_KEYS.length, `${tag}: all 6 required keys treated missing on prototype inheritance`);

  // Accessor getter rejected by ownValue + Proxy throwing getOwnPropertyDescriptor exercises startup.ts catch block!
  const throwingSnap = {};
  Object.defineProperty(throwingSnap, 'required', { get() { throw new Error('boom'); }, enumerable: true });
  const throwStatus = requiredApiStatus(throwingSnap);
  assert.equal(throwStatus.eligible, false, `${tag}: accessor snapshot fails closed`);
  assert.equal(throwStatus.missing.length, REQUIRED_KEYS.length, `${tag}: accessor snapshot reports all required keys missing`);

  const proxyThrowSnap = new Proxy({}, {
    getOwnPropertyDescriptor() { throw new Error('PROXY_DESCRIPTOR_BOOM'); },
  });
  const proxyStatus = requiredApiStatus(proxyThrowSnap);
  assert.equal(proxyStatus.eligible, false, `${tag}: throwing getOwnPropertyDescriptor Proxy caught and fails closed`);
  assert.deepEqual(proxyStatus.missing, REQUIRED_KEYS, `${tag}: throwing Proxy returns all 6 required keys missing`);
});

test('PBT: LocalScreenAnalytics safeCount sanitization, XSS escaping, action clicks, and 3-stage download/URL error invariants', async () => {
  const SEED = 0x99020001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=ui-local-screen-analytics`;

  // 1. Null & retired controllers render unavailable with zero controls/table/textarea
  for (const ctrl of [null, { subscribe: () => () => {}, getSnapshot: () => ({ enabled: true, retired: true, counts: { home: 5 }, preview: { text: '{}' } }) }]) {
    const retiredHtml = render(LocalScreenAnalytics, { controller: ctrl, messages: SCREEN_MESSAGES });
    assert.match(retiredHtml, /<section class="plain-section" aria-labelledby="local-screen-counts-title">/, `${tag}: named section`);
    assert.ok(retiredHtml.includes(SCREEN_MESSAGES.unavailable), `${tag}: retired/null shows unavailable`);
    assert.doesNotMatch(retiredHtml, /<table|<button|<textarea/, `${tag}: retired/null omits table/button/textarea`);
  }

  // 1b. Non-object counts (null) sanitizes all 5 rows strictly to 0
  const nullCountsHtml = render(LocalScreenAnalytics, {
    controller: {
      subscribe: () => () => {},
      getSnapshot: () => ({ enabled: false, retired: false, counts: null, preview: null }),
    },
    messages: SCREEN_MESSAGES,
  });
  assert.deepEqual([...nullCountsHtml.matchAll(/<td>([^<]*)<\/td>/g)].map(match => match[1]), ['0', '0', '0', '0', '0'], `${tag}: null counts sanitize all rows to 0`);
  assert.ok(nullCountsHtml.includes(`<p role="status">${SCREEN_MESSAGES.off}</p>`), `${tag}: disabled shows m.off status`);

  // 2. Seeded malformed/adversarial counts normalized strictly to 0 by safeCount (including -1, -0, 1.5, NaN, Infinity, prototype pollution)
  const badValues = [-1, -0, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '42', null, undefined, {}, []];
  for (let i = 0; i < 20; i++) {
    const proto = { home: 999, offers: 888, trade: 777, recovery: 666, settings: 555 };
    const counts = Object.create(proto);
    const expected = {};
    for (const cat of ['home', 'offers', 'trade', 'recovery', 'settings']) {
      if (rng() < 0.35) {
        const v = Math.floor(rng() * 5000);
        counts[cat] = v;
        expected[cat] = v;
      } else if (rng() < 0.7) {
        counts[cat] = badValues[Math.floor(rng() * badValues.length)];
        expected[cat] = 0;
      } else {
        expected[cat] = 0;
      }
    }
    const enabled = rng() < 0.5;
    const xssPreview = i % 3 === 0 ? { text: `{"xss":"</textarea><script>alert(${i})</script>"}` } : null;
    let actionCalls = 0;
    const controller = {
      subscribe: () => () => {},
      getSnapshot: () => ({ enabled, retired: false, counts, preview: xssPreview }),
      optIn: () => { actionCalls++; },
      optOut: () => { actionCalls++; },
      clear: () => { actionCalls++; },
      reviewExport: () => { actionCalls++; },
      confirmExport: () => { actionCalls++; return null; },
    };
    const html = render(LocalScreenAnalytics, { controller, messages: SCREEN_MESSAGES });
    assert.equal(actionCalls, 0, `${tag} iter=${i}: SSR triggers 0 controller actions`);
    assert.ok(html.includes(`<p role="status">${enabled ? SCREEN_MESSAGES.on : SCREEN_MESSAGES.off}</p>`), `${tag} iter=${i}: exact on/off status text`);
    for (const cat of ['home', 'offers', 'trade', 'recovery', 'settings']) {
      const label = SCREEN_MESSAGES.categoryLabels[cat];
      assert.ok(html.includes(`<th scope="row">${label}</th><td>${expected[cat]}</td>`), `${tag} iter=${i} cat=${cat}: sanitized count=${expected[cat]}`);
    }
    assert.equal(html.includes('NaN'), false, `${tag} iter=${i}: never renders NaN`);
    assert.equal(html.includes('Infinity'), false, `${tag} iter=${i}: never renders Infinity`);
    if (enabled) {
      assert.ok(html.includes('id="local-screen-counts-opt-out"'), `${tag} iter=${i}: enabled has opt-out`);
      assert.ok(html.includes('id="local-screen-counts-clear"'), `${tag} iter=${i}: enabled has clear`);
      assert.ok(html.includes('id="local-screen-counts-review"'), `${tag} iter=${i}: enabled has review`);
      assert.equal(html.includes('id="local-screen-counts-opt-in"'), false, `${tag} iter=${i}: enabled omits opt-in`);
    } else {
      assert.ok(html.includes('id="local-screen-counts-opt-in"'), `${tag} iter=${i}: disabled has opt-in`);
      assert.equal(html.includes('id="local-screen-counts-opt-out"'), false, `${tag} iter=${i}: disabled omits opt-out`);
    }
    if (xssPreview) {
      assert.match(html, /<textarea[^>]*id="local-screen-counts-export"[^>]*readOnly=""/, `${tag} iter=${i}: preview textarea readonly`);
      assert.equal(html.includes('<script>'), false, `${tag} iter=${i}: raw script tag escaped in preview textarea`);
      assert.ok(html.includes('&lt;script&gt;'), `${tag} iter=${i}: script tag safely entity-encoded`);
    } else {
      assert.equal(html.includes('<textarea'), false, `${tag} iter=${i}: no textarea when preview=null`);
    }
  }

  // 3. Mounted interactive invariants: optIn/optOut/clear/reviewExport clicks, 1st/2nd/3rd confirmExport failures, Blob verification, URL failure guards, controller-change alert clear
  const clicks = [];
  const appends = [];
  const removals = [];
  const revocations = [];
  const createdBlobs = [];
  let urlCreateImpl = blob => { createdBlobs.push(blob); return `blob:analytics-${createdBlobs.length}`; };
  let urlRevokeImpl = url => { revocations.push(url); };
  let confirmCalls = 0;
  let confirmBehavior = 'ok';
  let activePreview = { text: '{"home":2}' };
  let snapshot = { enabled: false, retired: false, counts: { home: 2, offers: 0, trade: 0, recovery: 0, settings: 0 }, preview: null };
  const listeners = new Set();
  const actionLog = { optIn: 0, optOut: 0, clear: 0, reviewExport: 0 };

  const host = createHookHost(localScreenAnalyticsCode, 'LocalScreenAnalyticsBundle', {
    URL: {
      get createObjectURL() { return urlCreateImpl; },
      get revokeObjectURL() { return urlRevokeImpl; },
    },
    document: {
      body: { append(el) { appends.push(el); } },
      createElement: () => ({
        href: '',
        download: '',
        rel: '',
        click() { clicks.push({ href: this.href, download: this.download, rel: this.rel }); },
        remove() { removals.push(this.href); },
      }),
    },
  });
  try {
    const emit = () => { for (const fn of [...listeners]) fn(); };
    const makeController = () => ({
      subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); },
      getSnapshot: () => snapshot,
      optIn() { actionLog.optIn++; snapshot = { ...snapshot, enabled: true }; emit(); },
      optOut() { actionLog.optOut++; },
      clear() { actionLog.clear++; },
      reviewExport() { actionLog.reviewExport++; snapshot = { ...snapshot, preview: activePreview }; emit(); },
      confirmExport(sel) {
        confirmCalls++;
        if (sel !== activePreview) return null;
        if (confirmBehavior === 'null-first' && confirmCalls === 1) return null;
        if (confirmBehavior === 'drift-second' && confirmCalls === 2) return '{"home":999}';
        if (confirmBehavior === 'drift-third' && confirmCalls === 3) return '{"home":888}';
        return activePreview.text;
      },
    });
    const controller = makeController();
    const inst = host.mount('LocalScreenAnalytics', { controller, messages: SCREEN_MESSAGES });

    // Exercise all 4 action buttons: optIn -> optOut / clear / reviewExport
    findNodes(inst.tree, n => n.props?.id === 'local-screen-counts-opt-in')[0].props.onClick();
    inst.flush();
    assert.equal(actionLog.optIn, 1, `${tag}: opt-in click invokes controller.optIn`);
    findNodes(inst.tree, n => n.props?.id === 'local-screen-counts-opt-out')[0].props.onClick();
    findNodes(inst.tree, n => n.props?.id === 'local-screen-counts-clear')[0].props.onClick();
    findNodes(inst.tree, n => n.props?.id === 'local-screen-counts-review')[0].props.onClick();
    inst.flush();
    assert.deepEqual(actionLog, { optIn: 1, optOut: 1, clear: 1, reviewExport: 1 }, `${tag}: all 4 screen-count action buttons dispatch`);

    // 1st confirmExport === null -> 0 createObjectURL, 0 append, 0 click, renders alert
    confirmCalls = 0; confirmBehavior = 'null-first';
    findNodes(inst.tree, n => n.props?.id === 'local-screen-counts-download')[0].props.onClick();
    inst.flush();
    assert.equal(createdBlobs.length, 0, `${tag}: null 1st confirmExport creates 0 Blobs`);
    assert.equal(appends.length, 0, `${tag}: null 1st confirmExport appends 0 anchors`);
    assert.equal(clicks.length, 0, `${tag}: null 1st confirmExport triggers 0 clicks`);
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [SCREEN_MESSAGES.exportUnavailable], `${tag}: null 1st confirmExport renders alert`);

    // Replacing controller clears prior failedOwner alert via useLayoutEffect([controller, snapshot.preview])
    const controller2 = makeController();
    inst.rerender({ controller: controller2, messages: SCREEN_MESSAGES });
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert'), [], `${tag}: replacing controller clears prior alert`);

    // 2nd confirmExport drift (before append) -> 0 append, 0 click, removes anchor, revokes URL, renders alert
    confirmCalls = 0; confirmBehavior = 'drift-second';
    findNodes(inst.tree, n => n.props?.id === 'local-screen-counts-download')[0].props.onClick();
    inst.flush();
    assert.equal(appends.length, 0, `${tag}: 2nd confirmExport drift stops before document.body.append`);
    assert.equal(clicks.length, 0, `${tag}: 2nd confirmExport drift triggers 0 clicks`);
    assert.equal(removals.length, 1, `${tag}: 2nd confirmExport drift removes anchor`);
    assert.equal(revocations.length, 1, `${tag}: 2nd confirmExport drift revokes object URL`);
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [SCREEN_MESSAGES.exportUnavailable], `${tag}: 2nd drift renders alert`);

    // Updating preview clears stale alert
    activePreview = { text: '{"home":3}' };
    snapshot = { ...snapshot, preview: activePreview };
    emit();
    inst.flush();
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert'), [], `${tag}: new preview clears prior export alert`);

    // 3rd confirmExport drift (AFTER append, BEFORE click!) -> append ran, 0 clicks, removes anchor, revokes URL, renders alert!
    confirmCalls = 0; confirmBehavior = 'drift-third';
    findNodes(inst.tree, n => n.props?.id === 'local-screen-counts-download')[0].props.onClick();
    inst.flush();
    assert.equal(appends.length, 1, `${tag}: 3rd confirmExport drift ran after append`);
    assert.equal(clicks.length, 0, `${tag}: 3rd confirmExport drift aborts before anchor.click()`);
    assert.equal(removals.length, 2, `${tag}: 3rd confirmExport drift removes appended anchor`);
    assert.equal(revocations.length, 2, `${tag}: 3rd confirmExport drift revokes object URL`);
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [SCREEN_MESSAGES.exportUnavailable], `${tag}: 3rd drift renders alert`);

    // Clean download: verifies 3x confirmExport, Blob type='application/json' + exact text, append, click, remove, revoke
    activePreview = { text: '{"home":4}' };
    snapshot = { ...snapshot, preview: activePreview };
    emit();
    inst.flush();
    confirmCalls = 0; confirmBehavior = 'ok';
    findNodes(inst.tree, n => n.props?.id === 'local-screen-counts-download')[0].props.onClick();
    inst.flush();
    assert.equal(confirmCalls, 3, `${tag}: clean download verifies confirmExport 3 times`);
    assert.equal(appends.length, 2, `${tag}: clean download appends anchor`);
    assert.deepEqual(clicks, [{ href: 'blob:analytics-3', download: 'p2p-offramp-screen-counts.json', rel: 'noopener noreferrer' }], `${tag}: exact anchor attributes on clean download`);
    assert.equal(removals.length, 3, `${tag}: clean download removes anchor`);
    assert.equal(revocations.length, 3, `${tag}: clean download revokes object URL`);
    const cleanBlob = createdBlobs[2];
    assert.ok(cleanBlob instanceof Blob && cleanBlob.type === 'application/json', `${tag}: JSON Blob created`);
    assert.equal(await cleanBlob.text(), '{"home":4}', `${tag}: Blob carries exact export JSON text`);

    // Missing URL.createObjectURL renders alert cleanly without creating/clicking anchor
    const savedCreate = urlCreateImpl;
    const savedRevoke = urlRevokeImpl;
    urlCreateImpl = undefined;
    findNodes(inst.tree, n => n.props?.id === 'local-screen-counts-download')[0].props.onClick();
    inst.flush();
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [SCREEN_MESSAGES.exportUnavailable], `${tag}: missing createObjectURL renders alert`);
    assert.equal(clicks.length, 1, `${tag}: missing createObjectURL triggers 0 extra clicks`);

    // Missing URL.revokeObjectURL pre-check (LocalScreenAnalytics.tsx:32) aborts BEFORE creating Blob URL or clicking anchor!
    activePreview = { text: '{"home":4.5}' };
    snapshot = { ...snapshot, preview: activePreview };
    emit();
    inst.flush();
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert'), [], `${tag}: preview refresh clears alert before revoke pre-check`);
    const blobsBeforeMissingRevoke = createdBlobs.length;
    urlCreateImpl = savedCreate;
    urlRevokeImpl = undefined;
    findNodes(inst.tree, n => n.props?.id === 'local-screen-counts-download')[0].props.onClick();
    inst.flush();
    assert.equal(createdBlobs.length, blobsBeforeMissingRevoke, `${tag}: missing revokeObjectURL aborts before createObjectURL`);
    assert.equal(clicks.length, 1, `${tag}: missing revokeObjectURL triggers 0 extra clicks`);
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [SCREEN_MESSAGES.exportUnavailable], `${tag}: missing revokeObjectURL renders alert`);

    // Throwing URL.revokeObjectURL in finally sets alert without escaping
    activePreview = { text: '{"home":5}' };
    snapshot = { ...snapshot, preview: activePreview };
    emit();
    inst.flush();
    urlCreateImpl = savedCreate;
    urlRevokeImpl = () => { throw new Error('revoke-failed'); };
    findNodes(inst.tree, n => n.props?.id === 'local-screen-counts-download')[0].props.onClick();
    inst.flush();
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [SCREEN_MESSAGES.exportUnavailable], `${tag}: throwing revokeObjectURL caught and sets alert`);
    urlRevokeImpl = savedRevoke;
  } finally {
    host.disposeAll();
  }
});

test('PBT: GenericAppShare SSR escaping and mounted physical clipboard lock, unmount retention, stale-handler veto, and rejection isolation', async () => {
  const SEED = 0x99020002;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=ui-generic-app-share`;

  // 1. SSR empty/null vs adversarial appLink escaping
  for (const empty of [null, '']) {
    const html = render(GenericAppShare, { appLink: empty });
    assert.ok(html.includes(m.shareAppUnavailable), `${tag}: empty appLink shows unavailable`);
    assert.doesNotMatch(html, /<input|<button/, `${tag}: empty appLink omits input & copy button`);
  }
  const probeLink = `https://example.invalid/app?q=<script>"&id=${randHex(rng, 16)}`;
  const shareHtml = render(GenericAppShare, { appLink: probeLink });
  assert.match(shareHtml, /<input id="generic-app-url" type="text" dir="ltr" readOnly=""/, `${tag}: readonly ltr url input`);
  assert.equal(shareHtml.includes('<script>'), false, `${tag}: GenericAppShare escapes script tag`);
  assert.ok(shareHtml.includes('&lt;script&gt;'), `${tag}: GenericAppShare entity-encodes value`);
  assert.match(shareHtml, /<button type="button" aria-busy="false">/, `${tag}: copy button rendered ready on SSR`);

  // 2. Mounted physical clipboard lock across sibling instances, unmount-during-pending retention, stale handler after unmount, and rejection sanitization
  const written = [];
  let pendingWrite = null;
  let clipboardImpl = {
    writeText(value) {
      written.push(value);
      return pendingWrite ? pendingWrite.promise : Promise.resolve();
    },
  };
  const host = createHookHost(genericAppShareCode, 'GenericAppShareBundle', {
    navigator: { get clipboard() { return clipboardImpl; } },
  });
  try {
    const linkA = `https://app.example.invalid/a/${randHex(rng, 8)}`;
    const linkB = `https://app.example.invalid/b/${randHex(rng, 8)}`;
    const instA = host.mount('GenericAppShare', { appLink: linkA });
    const instB = host.mount('GenericAppShare', { appLink: linkB });

    // Input onFocus calls select() on the input element
    let selected = 0;
    findNodes(instA.tree, n => n.type === 'input')[0].props.onFocus({ currentTarget: { select() { selected++; } } });
    assert.equal(selected, 1, `${tag}: input onFocus selects URL text`);

    // Start pending writeText on instA -> BOTH instA and instB become busy=true, second click on either is ignored
    pendingWrite = Promise.withResolvers();
    pendingWrite.promise.catch(() => {});
    try {
      findNodes(instA.tree, n => n.type === 'button')[0].props.onClick();
      instA.flush();
      instB.flush();
      assert.equal(findNodes(instA.tree, n => n.type === 'button')[0].props.disabled, true, `${tag}: instA button disabled while clipboardPending`);
      assert.equal(findNodes(instB.tree, n => n.type === 'button')[0].props.disabled, true, `${tag}: instB shares physical clipboardPending lock`);
      findNodes(instA.tree, n => n.type === 'button')[0].props.onClick();
      findNodes(instB.tree, n => n.type === 'button')[0].props.onClick();
      assert.deepEqual(written, [linkA], `${tag}: single physical writeText admitted while pending`);
      pendingWrite.resolve();
      await pendingWrite.promise;
    } finally {
      pendingWrite.resolve();
      pendingWrite = null;
    }
    await instA.waitFor(t => textOf(findNodes(t, n => n.props?.role === 'status')[0]) === m.shareAppCopied, 'instA copied notice');
    instB.flush();
    assert.equal(findNodes(instA.tree, n => n.type === 'button')[0].props.disabled, false, `${tag}: instA busy cleared after settle`);
    assert.equal(findNodes(instB.tree, n => n.type === 'button')[0].props.disabled, false, `${tag}: instB busy cleared after settle`);
    assert.equal(textOf(findNodes(instB.tree, n => n.props?.role === 'status')[0]), '', `${tag}: instB displays no stale notice`);

    // Rejected writeText with sensitive error text falls back to fixed manual copy without leaking error text
    pendingWrite = Promise.withResolvers();
    pendingWrite.promise.catch(() => {});
    try {
      findNodes(instB.tree, n => n.type === 'button')[0].props.onClick();
      instB.flush();
      pendingWrite.reject(new Error('SECRET_CLIPBOARD_PRIVATE_TOKEN'));
      await pendingWrite.promise.catch(() => {});
    } finally {
      pendingWrite = null;
    }
    await instB.waitFor(t => textOf(findNodes(t, n => n.props?.role === 'status')[0]) === m.shareAppCopyUnavailable, 'instB manual fallback');
    const statusB = textOf(findNodes(instB.tree, n => n.props?.role === 'status')[0]);
    assert.equal(statusB, m.shareAppCopyUnavailable, `${tag}: rejected clipboard shows fixed manual fallback`);
    assert.equal(statusB.includes('SECRET_CLIPBOARD_PRIVATE_TOKEN'), false, `${tag}: rejected clipboard never leaks exception message`);

    // Changing appLink while writeText is pending discards stale notice yet still releases global clipboardPending
    pendingWrite = Promise.withResolvers();
    pendingWrite.promise.catch(() => {});
    try {
      findNodes(instA.tree, n => n.type === 'button')[0].props.onClick();
      instA.flush();
      instA.rerender({ appLink: `https://app.example.invalid/c/${randHex(rng, 8)}` });
      pendingWrite.resolve();
      await pendingWrite.promise;
    } finally {
      pendingWrite.resolve();
      pendingWrite = null;
    }
    await instA.waitFor(t => findNodes(t, n => n.type === 'button')[0].props.disabled === false, 'instA clipboard lock released after prop change');
    assert.equal(textOf(findNodes(instA.tree, n => n.props?.role === 'status')[0]), '', `${tag}: prop change suppresses stale copied notice`);

    // Unmounting owner (instA) WHILE writeText is pending: physical clipboardPending stays locked on sibling instB until promise settles!
    const retainedClickA = findNodes(instA.tree, n => n.type === 'button')[0].props.onClick;
    pendingWrite = Promise.withResolvers();
    pendingWrite.promise.catch(() => {});
    try {
      retainedClickA();
      instA.flush();
      instB.flush();
      assert.equal(findNodes(instB.tree, n => n.type === 'button')[0].props.disabled, true, `${tag}: sibling instB sees physical lock before owner unmount`);
      instA.unmount();
      instB.flush();
      assert.equal(findNodes(instB.tree, n => n.type === 'button')[0].props.disabled, true, `${tag}: unmounting owner cannot release physical clipboardPending early`);
      const writesBeforeSiblingClick = written.length;
      findNodes(instB.tree, n => n.type === 'button')[0].props.onClick();
      assert.equal(written.length, writesBeforeSiblingClick, `${tag}: sibling cannot bypass physical lock after owner unmounts`);
      pendingWrite.resolve();
      await pendingWrite.promise;
    } finally {
      pendingWrite.resolve();
      pendingWrite = null;
    }
    await instB.waitFor(t => findNodes(t, n => n.type === 'button')[0].props.disabled === false, 'instB lock released after unmounted owner settles');
    assert.equal(findNodes(instB.tree, n => n.type === 'button')[0].props.disabled, false, `${tag}: settling unmounted owner releases physical lock`);

    // Invoking retained click handler on unmounted instA makes 0 writeText calls (mounted.current guard)
    const writesAfterUnmount = written.length;
    retainedClickA();
    assert.equal(written.length, writesAfterUnmount, `${tag}: stale click handler after unmount makes 0 writeText calls`);

    // Throwing listener isolation (GenericAppShare.tsx:17-18): a throwing sibling listener cannot block healthy sibling updates or strand clipboardPending!
    const instThrow = host.mount('GenericAppShare', { appLink: `https://app.example.invalid/throw/${randHex(rng, 8)}` }, { throwOnStoreUpdate: true });
    const instC = host.mount('GenericAppShare', { appLink: `https://app.example.invalid/c-healthy/${randHex(rng, 8)}` });
    pendingWrite = Promise.withResolvers();
    pendingWrite.promise.catch(() => {});
    try {
      findNodes(instB.tree, n => n.type === 'button')[0].props.onClick();
      instB.flush();
      instC.flush();
      assert.equal(findNodes(instB.tree, n => n.type === 'button')[0].props.disabled, true, `${tag}: throwing sibling cannot stop owner busy transition`);
      assert.equal(findNodes(instC.tree, n => n.type === 'button')[0].props.disabled, true, `${tag}: throwing sibling cannot block healthy sibling busy transition`);
      pendingWrite.resolve();
      await pendingWrite.promise;
    } finally {
      pendingWrite.resolve();
      pendingWrite = null;
    }
    await instC.waitFor(t => findNodes(t, n => n.type === 'button')[0].props.disabled === false, 'instC busy cleared despite throwing listener');
    await instB.waitFor(t => textOf(findNodes(t, n => n.props?.role === 'status')[0]) === m.shareAppCopied, 'instB copied despite throwing listener');
    assert.equal(findNodes(instB.tree, n => n.type === 'button')[0].props.disabled, false, `${tag}: throwing sibling cannot strand clipboardPending after settle`);
    instThrow.unmount();
    instC.unmount();

    // Missing navigator.clipboard falls back to fixed manual copy without throwing
    clipboardImpl = undefined;
    findNodes(instB.tree, n => n.type === 'button')[0].props.onClick();
    await instB.waitFor(t => textOf(findNodes(t, n => n.props?.role === 'status')[0]) === m.shareAppCopyUnavailable, 'absent clipboard fallback');
    assert.equal(textOf(findNodes(instB.tree, n => n.props?.role === 'status')[0]), m.shareAppCopyUnavailable, `${tag}: absent navigator.clipboard shows manual fallback`);
  } finally {
    host.disposeAll();
  }
});

test('PBT: RetentionPreviewPanel SSR fail-closed + mounted preview, CANCELLED/error codes, profileId/subscribe invalidation, and unmount abort', async () => {
  const SEED = 0x99030001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=ui-retention-preview`;
  const shell = englishGroup('shell');

  // 1. SSR fail-closed for null and locked/unlocked services (0 planRetention calls)
  const nullRetHtml = render(RetentionPreviewPanel, { services: null });
  assert.match(nullRetHtml, /<section class="panel" aria-labelledby="retention-title" aria-busy="false">/, `${tag}: retention named section`);
  assert.match(nullRetHtml, /<button type="button" disabled="">/, `${tag}: null services disables plan button`);

  let ssrCalls = 0;
  for (const state of ['locked', 'unlocked']) {
    for (const profileId of [null, randHex(rng, 32)]) {
      const services = {
        subscribe: () => () => {},
        getSnapshot: () => ({ state }),
        selectionScope: () => 1,
        current: { state },
        profileId,
        planRetention: async () => { ssrCalls++; return { ok: false, error: { code: 'LOCKED' } }; },
      };
      const html = render(RetentionPreviewPanel, { services });
      assert.equal(ssrCalls, 0, `${tag} state=${state} pid=${profileId !== null}: SSR never invokes planRetention`);
      assert.match(html, /<button type="button" disabled="">/, `${tag} state=${state} pid=${profileId !== null}: SSR serverSnapshot fails closed locked`);
    }
  }

  // 2. Mounted interactive lifecycle covering every branch and unshadowed subscribe/unmount/profileId guard
  const host = createHookHost(retentionPreviewCode, 'RetentionPreviewBundle');
  try {
    const subs = new Set();
    let state = 'unlocked';
    let scope = 1;
    let profileId = null;
    let pendingPlan = null;
    const planCalls = [];
    const services = {
      subscribe: fn => { subs.add(fn); return () => subs.delete(fn); },
      getSnapshot: () => ({ state }),
      get current() { return { state }; },
      selectionScope: () => scope,
      get profileId() { return profileId; },
      planRetention(nowMs, signal) {
        planCalls.push({ nowMs, signal });
        return pendingPlan.promise;
      },
    };
    const notify = () => { for (const fn of [...subs]) fn(); };
    const inst = host.mount('RetentionPreviewPanel', { services });

    // Unlocked service with profileId === null must STILL disable button and display retentionLocked!
    assert.equal(findNodes(inst.tree, n => n.type === 'button')[0].props.disabled, true, `${tag}: unlocked with null profileId disables plan button`);
    assert.ok(textOf(inst.tree).includes(shell.retentionLocked), `${tag}: unlocked with null profileId renders retentionLocked`);

    // Assigning profileId enables plan button -> resolve exact preview counts (matched against exact message() oracle!)
    profileId = randHex(rng, 32);
    inst.markDirty();
    const previewVal = { archiveReviewCount: 13, reviewedDeleteCount: 27, protectedCount: 41, revision: 89 };
    const expectedCountsText = message('shell', 'retentionCounts', {
      archive: previewVal.archiveReviewCount,
      reviewed: previewVal.reviewedDeleteCount,
      protected: previewVal.protectedCount,
      revision: previewVal.revision,
    });
    pendingPlan = Promise.withResolvers();
    pendingPlan.promise.catch(() => {});
    try {
      const planBtn = findNodes(inst.tree, n => n.type === 'button')[0];
      assert.equal(planBtn.props.disabled, false, `${tag}: unlocked profile enables plan button`);
      planBtn.props.onClick();
      inst.flush();
      assert.equal(findNodes(inst.tree, n => n.type === 'section')[0].props['aria-busy'], true, `${tag}: busy while planRetention pending`);
      findNodes(inst.tree, n => n.type === 'button')[0].props.onClick();
      assert.equal(planCalls.length, 1, `${tag}: concurrent duplicate click blocked`);
      pendingPlan.resolve(host.vmValue({ ok: true, value: previewVal }));
      await pendingPlan.promise;
    } finally {
      pendingPlan.resolve(host.vmValue({ ok: false, error: { code: 'CANCELLED' } }));
      pendingPlan = null;
    }
    await inst.waitFor(t => textOf(t).includes(expectedCountsText), 'exact retentionCounts rendered');
    assert.ok(textOf(inst.tree).includes(expectedCountsText), `${tag}: exact formatted retentionCounts matches all 4 fields in position`);
    assert.ok(textOf(inst.tree).includes(shell.retentionSnapshot), `${tag}: preview renders snapshot disclaimer`);

    // Same-profile lock-and-reopen between renders (subscribe listener L36-41 without changing rendered state!) clears prior preview!
    state = 'locked';
    notify();
    state = 'unlocked';
    notify();
    inst.flush();
    assert.equal(textOf(inst.tree).includes(expectedCountsText), false, `${tag}: same-profile lock-and-reopen between renders clears visible preview via subscribe listener`);

    // Result { ok: false, error: { code: 'CANCELLED' } } renders retentionCancelled in role="status" (NOT alert)
    pendingPlan = Promise.withResolvers();
    pendingPlan.promise.catch(() => {});
    try {
      findNodes(inst.tree, n => n.type === 'button')[0].props.onClick();
      inst.flush();
      pendingPlan.resolve(host.vmValue({ ok: false, error: { code: 'CANCELLED' } }));
      await pendingPlan.promise;
    } finally {
      pendingPlan.resolve(host.vmValue({ ok: false, error: { code: 'CANCELLED' } }));
      pendingPlan = null;
    }
    await inst.waitFor(t => textOf(t).includes(shell.retentionCancelled), 'result CANCELLED status');
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert'), [], `${tag}: result CANCELLED does not render alert`);

    // Result { ok: false, error: { code: 'TIMEOUT' } } renders errorMessage('TIMEOUT') in role="alert"
    pendingPlan = Promise.withResolvers();
    pendingPlan.promise.catch(() => {});
    try {
      findNodes(inst.tree, n => n.type === 'button')[0].props.onClick();
      inst.flush();
      pendingPlan.resolve(host.vmValue({ ok: false, error: { code: 'TIMEOUT' } }));
      await pendingPlan.promise;
    } finally {
      pendingPlan.resolve(host.vmValue({ ok: false, error: { code: 'CANCELLED' } }));
      pendingPlan = null;
    }
    await inst.waitFor(t => findNodes(t, n => n.props?.role === 'alert').length === 1, 'result TIMEOUT alert');
    assert.equal(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf).join(' '), errorMessage('TIMEOUT'), `${tag}: result TIMEOUT maps to errorMessage(TIMEOUT)`);

    // Explicit cancel button aborts in-flight signal and ignores late success resolution
    pendingPlan = Promise.withResolvers();
    pendingPlan.promise.catch(() => {});
    const lateCancelDone = Promise.withResolvers();
    try {
      findNodes(inst.tree, n => n.type === 'button')[0].props.onClick();
      inst.flush();
      const cancelBtn = findNodes(inst.tree, n => n.type === 'button' && textOf(n) === shell.retentionCancel)[0];
      assert.ok(cancelBtn, `${tag}: cancel button visible while busy`);
      cancelBtn.props.onClick();
      inst.flush();
      assert.equal(planCalls[planCalls.length - 1].signal.aborted, true, `${tag}: cancel aborts in-flight AbortSignal`);
      assert.ok(textOf(inst.tree).includes(shell.retentionCancelled), `${tag}: cancel shows retentionCancelled status`);
      pendingPlan.promise.finally(() => lateCancelDone.resolve());
      pendingPlan.resolve(host.vmValue({ ok: true, value: { archiveReviewCount: 77, reviewedDeleteCount: 88, protectedCount: 99, revision: 42 } }));
      await lateCancelDone.promise;
    } finally {
      pendingPlan.resolve(host.vmValue({ ok: false, error: { code: 'CANCELLED' } }));
      lateCancelDone.resolve();
      pendingPlan = null;
    }
    inst.flush();
    assert.equal(textOf(inst.tree).includes('77'), false, `${tag}: late response after cancel ignored`);

    // Unshadowed subscribe invalidation on profileId change: assert signal.aborted BEFORE inst.flush()!
    pendingPlan = Promise.withResolvers();
    pendingPlan.promise.catch(() => {});
    const lateProfileDone = Promise.withResolvers();
    try {
      findNodes(inst.tree, n => n.type === 'button')[0].props.onClick();
      inst.flush();
      const inFlightSignal = planCalls[planCalls.length - 1].signal;
      assert.equal(inFlightSignal.aborted, false, `${tag}: signal active before profileId change`);
      profileId = randHex(rng, 32);
      notify();
      // Asserted synchronously BEFORE inst.flush() so useLayoutEffect dep cleanup cannot mask services.subscribe listener!
      assert.equal(inFlightSignal.aborted, true, `${tag}: services.subscribe synchronously aborts signal on profileId change before re-render`);
      inst.flush();
      pendingPlan.promise.finally(() => lateProfileDone.resolve());
      pendingPlan.resolve(host.vmValue({ ok: true, value: { archiveReviewCount: 61, reviewedDeleteCount: 62, protectedCount: 63, revision: 64 } }));
      await lateProfileDone.promise;
    } finally {
      pendingPlan.resolve(host.vmValue({ ok: false, error: { code: 'CANCELLED' } }));
      lateProfileDone.resolve();
      pendingPlan = null;
    }
    inst.flush();
    assert.equal(textOf(inst.tree).includes('61'), false, `${tag}: late response after profileId change ignored`);

    // Unshadowed subscribe invalidation on selectionScope change (asserted BEFORE inst.flush()!)
    pendingPlan = Promise.withResolvers();
    pendingPlan.promise.catch(() => {});
    const lateScopeDone = Promise.withResolvers();
    try {
      findNodes(inst.tree, n => n.type === 'button')[0].props.onClick();
      inst.flush();
      const inFlightSignal = planCalls[planCalls.length - 1].signal;
      scope = 2;
      notify();
      assert.equal(inFlightSignal.aborted, true, `${tag}: services.subscribe synchronously aborts signal on selectionScope change before re-render`);
      inst.flush();
      pendingPlan.promise.finally(() => lateScopeDone.resolve());
      pendingPlan.resolve(host.vmValue({ ok: true, value: { archiveReviewCount: 66, reviewedDeleteCount: 55, protectedCount: 44, revision: 19 } }));
      await lateScopeDone.promise;
    } finally {
      pendingPlan.resolve(host.vmValue({ ok: false, error: { code: 'CANCELLED' } }));
      lateScopeDone.resolve();
      pendingPlan = null;
    }
    inst.flush();
    assert.equal(textOf(inst.tree).includes('66'), false, `${tag}: late response after scope change ignored`);

    // Rejected planRetention exception renders fixed PROTOCOL_ERROR copy (never leaks raw exception text)
    pendingPlan = Promise.withResolvers();
    pendingPlan.promise.catch(() => {});
    try {
      findNodes(inst.tree, n => n.type === 'button')[0].props.onClick();
      inst.flush();
      pendingPlan.reject(new Error('SECRET_RETENTION_STACK'));
      await pendingPlan.promise.catch(() => {});
    } finally {
      pendingPlan = null;
    }
    await inst.waitFor(t => findNodes(t, n => n.props?.role === 'alert').length === 1, 'retention PROTOCOL_ERROR alert');
    const alertText = findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf).join(' ');
    assert.equal(alertText, errorMessage('PROTOCOL_ERROR'), `${tag}: exception maps strictly to PROTOCOL_ERROR`);
    assert.equal(alertText.includes('SECRET_RETENTION_STACK'), false, `${tag}: exception text never reaches alert`);

    // Unmount while request is in-flight aborts signal, removes all service subscriptions, and ignores late settle
    pendingPlan = Promise.withResolvers();
    pendingPlan.promise.catch(() => {});
    const unmountDone = Promise.withResolvers();
    try {
      findNodes(inst.tree, n => n.type === 'button')[0].props.onClick();
      inst.flush();
      const unmountSignal = planCalls[planCalls.length - 1].signal;
      assert.ok(subs.size > 0, `${tag}: subscribed while mounted`);
      inst.unmount();
      assert.equal(unmountSignal.aborted, true, `${tag}: unmount aborts in-flight AbortSignal`);
      assert.equal(subs.size, 0, `${tag}: unmount unsubscribes all listeners`);
      pendingPlan.promise.finally(() => unmountDone.resolve());
      pendingPlan.resolve(host.vmValue({ ok: true, value: previewVal }));
      await unmountDone.promise;
    } finally {
      pendingPlan.resolve(host.vmValue({ ok: false, error: { code: 'CANCELLED' } }));
      unmountDone.resolve();
      pendingPlan = null;
    }
  } finally {
    host.disposeAll();
  }
});

test('PBT: SignedUpdatePanel & SignedUpdateReview inert text, zero links, XSS escaping, and full 0..N asset & metadata oracle', () => {
  const SEED = 0x99030002;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=ui-signed-updates`;
  const u = englishGroup('updates');

  // 1. Null vs injected controller makes 0 calls during SSR
  const nullUpdHtml = render(SignedUpdatePanel, { controller: null });
  assert.ok(nullUpdHtml.includes(u.unconfigured), `${tag}: null controller shows unconfigured`);
  assert.match(nullUpdHtml, /<button type="button" disabled="">/, `${tag}: null controller disables check button`);
  assert.doesNotMatch(nullUpdHtml, /type="checkbox"/, `${tag}: null controller renders no consent checkbox`);

  let ctrlCalls = 0;
  const mockCtrl = {
    checkForUpdate: async () => { ctrlCalls++; return { kind: 'none' }; },
    acceptUpdate: async () => { ctrlCalls++; return { ok: false, error: { code: 'UNCONFIGURED' } }; },
    cancel: () => { ctrlCalls++; },
  };
  const cfgUpdHtml = render(SignedUpdatePanel, { controller: mockCtrl });
  assert.equal(ctrlCalls, 0, `${tag}: SignedUpdatePanel SSR makes 0 controller calls`);
  assert.ok(cfgUpdHtml.includes(u.configuredScope), `${tag}: injected controller shows configuredScope`);
  assert.match(cfgUpdHtml, /<button type="button">/, `${tag}: injected controller enables check button`);
  assert.doesNotMatch(cfgUpdHtml, /type="checkbox"/, `${tag}: no consent checkbox before review candidate`);

  // 2. Seeded SignedUpdateReview: exact asset summary/<li> count/escaped paths/bytes/sha256, current/candidate metadata, and disclosures
  for (let i = 0; i < 12; i++) {
    const freshOriginAcceptedState = i % 2 === 0;
    const predecessorDigest = i % 3 === 0 ? null : randHex(rng, 64);
    const assetCount = i % 4; // covers 0, 1, 2, 3 assets
    const assets = Array.from({ length: assetCount }, (_, idx) => ({
      path: `assets/chunk-${idx}-"><script>x</script>.js`,
      bytes: 100 + Math.floor(rng() * 50000),
      sha256: randHex(rng, 64),
    }));
    const suffix = randHex(rng, 8);
    const review = {
      current: { sequence: i + 1, manifestSha256: randHex(rng, 64), keyId: `key-${randHex(rng, 8)}` },
      candidate: {
        releaseId: `rel-${i + 2}`,
        sequence: i + 2,
        manifestSha256: randHex(rng, 64),
        keyId: `key-${randHex(rng, 8)}`,
        sourceCommit: randHex(rng, 40),
        predecessorDigest,
      },
      minStorageSchema: 1,
      maxStorageSchema: 2,
      destination: `https://evil.invalid/<a href="javascript:alert(1)">click</a>/${suffix}`,
      freshOriginAcceptedState,
      assets,
    };
    const html = render(SignedUpdateReview, { review });
    assert.doesNotMatch(html, /<a\b|<[^>]*\bhref=/i, `${tag} iter=${i}: SignedUpdateReview emits ZERO <a> tags or HTML href attributes`);
    assert.doesNotMatch(html, /<button|<input|<form/i, `${tag} iter=${i}: SignedUpdateReview emits ZERO interactive controls`);
    assert.ok(
      html.includes(`https://evil.invalid/&lt;a href=&quot;javascript:alert(1)&quot;&gt;click&lt;/a&gt;/${suffix}`),
      `${tag} iter=${i}: destination XSS payload rendered strictly as HTML-escaped inert text`,
    );
    assert.equal(html.includes('<script>'), false, `${tag} iter=${i}: SignedUpdateReview escapes script tags in asset paths`);
    assert.equal(html.includes(u.freshOrigin), freshOriginAcceptedState, `${tag} iter=${i}: freshOrigin warning matches boolean`);
    assert.ok(html.includes(u.changesAbsent) && html.includes(u.recoveryRequired) && html.includes(u.disabled), `${tag} iter=${i}: required disclosures present`);
    assert.ok(html.includes(`<bdi dir="ltr">${review.current.manifestSha256}</bdi>`), `${tag} iter=${i}: current manifestSha256 rendered`);
    assert.ok(html.includes(`<bdi dir="ltr">${review.current.keyId}</bdi>`), `${tag} iter=${i}: current keyId rendered`);
    assert.ok(html.includes(`<bdi dir="ltr">${review.candidate.releaseId}</bdi>`), `${tag} iter=${i}: candidate releaseId rendered`);
    assert.ok(html.includes(`<bdi dir="ltr">${review.candidate.manifestSha256}</bdi>`), `${tag} iter=${i}: candidate manifestSha256 rendered`);
    assert.ok(html.includes(`<bdi dir="ltr">${review.candidate.keyId}</bdi>`), `${tag} iter=${i}: candidate keyId rendered`);
    assert.ok(html.includes(`<code class="exact"><bdi dir="ltr">${review.candidate.sourceCommit}</bdi></code>`), `${tag} iter=${i}: exact ltr bdi commit`);
    if (predecessorDigest === null) {
      assert.ok(html.includes(u.noPredecessor), `${tag} iter=${i}: null predecessor shows noPredecessor copy`);
    } else {
      assert.ok(html.includes(predecessorDigest), `${tag} iter=${i}: non-null predecessor digest rendered`);
    }

    // Exact <details><summary> asset summary, <li> count, escaped paths, byte lengths, and sha256 digests!
    const expectedSummary = message('updates', 'assetsSummary', { count: assetCount });
    assert.ok(html.includes(`<summary>${expectedSummary}</summary>`), `${tag} iter=${i}: exact asset summary for count=${assetCount}`);
    const liMatches = [...html.matchAll(/<li><dl class="terms">/g)];
    assert.equal(liMatches.length, assetCount, `${tag} iter=${i}: exact <li> asset item count=${assetCount}`);
    for (let idx = 0; idx < assetCount; idx++) {
      const a = assets[idx];
      assert.ok(html.includes(`assets/chunk-${idx}-&quot;&gt;&lt;script&gt;x&lt;/script&gt;.js`), `${tag} iter=${i} asset=${idx}: escaped asset path rendered`);
      assert.ok(html.includes(`<bdi dir="ltr">${a.bytes}</bdi>`), `${tag} iter=${i} asset=${idx}: exact asset byte length rendered`);
      assert.ok(html.includes(`<bdi dir="ltr">${a.sha256}</bdi>`), `${tag} iter=${i} asset=${idx}: exact asset sha256 rendered`);
    }
  }
});

test('PBT: PrivacyStatusDetails 8-reason matrix, PrivacyStatusPanel SSR + mounted live transport/tearing/endpoint disclosure/cleanup', () => {
  const SEED = 0x99040001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=ui-privacy-status`;
  const p = englishGroup('privacy');
  const channelLabelMap = { rpc: p.rpc, relay: p.relay, map: p.map, proof: p.proofChannel, update: p.update };
  const rowOf = (html, heading) => {
    const start = html.indexOf(`<h3>${heading}</h3>`);
    assert.ok(start >= 0, `${tag}: row heading ${heading} present`);
    return html.slice(start, html.indexOf('</li>', start));
  };

  // 1. PrivacyStatusDetails: exhaustive 8-reason matrix x empty/populated endpoints, expiry, formatted observedAt, channel heading, escaped id/origin
  const reasonMap = {
    'not-observed': p.notObserved,
    observed: p.observedReason,
    expired: p.expired,
    'invalid-observation': p.invalid,
    'scope-changed': p.scopeChanged,
    'clock-reversed': p.clockReversed,
    'policy-blocked': p.policyBlocked,
    unavailable: p.unavailable,
  };
  const channels = ['rpc', 'relay', 'map', 'proof', 'update'];
  let idx = 0;
  for (const [reason, expectedCopy] of Object.entries(reasonMap)) {
    const emptyDetails = { reason, generation: idx, observedAt: null, expiresAt: null, endpoints: [] };
    const emptyHtml = render(PrivacyStatusDetails, { details: emptyDetails });
    assert.ok(emptyHtml.includes(`<dd>${expectedCopy}</dd>`), `${tag} reason=${reason}: exact localized reason`);
    assert.ok(emptyHtml.includes(p.detailsUnknown), `${tag} reason=${reason}: empty endpoints shows detailsUnknown`);
    assert.equal(emptyHtml.includes('<ul'), false, `${tag} reason=${reason}: empty endpoints omits <ul>`);
    assert.equal(emptyHtml.includes(p.endpointSource), false, `${tag} reason=${reason}: empty endpoints omits endpointSource`);
    assert.ok(emptyHtml.includes(p.noTime), `${tag} reason=${reason}: null observedAt shows noTime`);
    assert.ok(emptyHtml.includes(p.walletUnknown), `${tag} reason=${reason}: always includes walletUnknown`);

    const ch = channels[idx % channels.length];
    const connOrigin = idx % 2 === 0 ? null : `https://relay.example.invalid/<script>${randHex(rng, 4)}</script>`;
    const popDetails = {
      reason,
      generation: 10 + idx,
      observedAt: 1000 + idx * 17,
      expiresAt: 31000 + idx * 17,
      endpoints: [{
        channel: ch,
        id: `ep-${idx}-<b>x</b>`,
        configuredOrigin: `https://cfg.example.invalid/${randHex(rng, 6)}`,
        connectionOrigin: connOrigin,
      }],
    };
    const popHtml = render(PrivacyStatusDetails, { details: popDetails });
    assert.ok(popHtml.includes(`<h4>${channelLabelMap[ch]}</h4>`), `${tag} reason=${reason}: channel heading rendered`);
    assert.ok(popHtml.includes(`<dt>${p.endpointGeneration}</dt><dd>${popDetails.generation}</dd>`), `${tag} reason=${reason}: renders generation`);
    assert.ok(popHtml.includes(`<dt>${p.endpointExpiry}</dt><dd>${popDetails.expiresAt}</dd>`), `${tag} reason=${reason}: renders expiresAt`);
    assert.ok(popHtml.includes(`<dd>ep-${idx}-&lt;b&gt;x&lt;/b&gt;</dd>`), `${tag} reason=${reason}: escaped endpoint id rendered`);
    assert.ok(popHtml.includes(`<code dir="ltr">${popDetails.endpoints[0].configuredOrigin}</code>`), `${tag} reason=${reason}: configuredOrigin in ltr code`);
    const expectedTime = message('privacy', 'time', { milliseconds: String(popDetails.observedAt) });
    assert.ok(popHtml.includes(expectedTime), `${tag} reason=${reason}: formatted observedAt rendered`);
    assert.equal(popHtml.includes(p.noTime), false, `${tag} reason=${reason}: populated observedAt omits noTime`);
    assert.equal(popHtml.includes('<script>'), false, `${tag} reason=${reason}: escapes connectionOrigin script`);
    if (connOrigin === null) {
      assert.ok(popHtml.includes(`<code dir="ltr">${p.unknown}</code>`), `${tag} reason=${reason}: null connectionOrigin renders unknown`);
    } else {
      assert.ok(popHtml.includes('&lt;script&gt;'), `${tag} reason=${reason}: non-null connectionOrigin safely escaped`);
    }
    idx++;
  }

  // 2. PrivacyStatusPanel SSR matrix: null, locked, unlocked, scope mismatch, endpoints mismatch, throwing service
  const privNullHtml = render(PrivacyStatusPanel, { services: null, transport: null, endpoints: null });
  for (const label of [p.rpc, p.relay, p.map, p.proofChannel, p.update, p.wallet, p.vault, p.messaging, p.proof]) {
    assert.ok(rowOf(privNullHtml, label).includes(`<dd>${p.unknown}</dd>`), `${tag}: null services row ${label} is unknown`);
  }
  assert.equal([...privNullHtml.matchAll(new RegExp(p.noPolicy, 'g'))].length, 6, `${tag}: 6 channels show noPolicy when transport absent`);
  assert.ok(privNullHtml.includes(p.chainWarning) && privNullHtml.includes(p.fiatWarning) && privNullHtml.includes(p.authorityWarning), `${tag}: unconditional disclosures present`);
  assert.doesNotMatch(privNullHtml, /<button|<script|javascript:|PRIVATE|SECRET/, `${tag}: null services emits 0 buttons and 0 secrets`);

  let endpointReadCalls = 0;
  const endpointPort = { subscribeInvalidation: () => () => {}, read: () => { endpointReadCalls++; throw new Error('SECRET_ENDPOINT_READ'); } };
  const lockedServices = { selectionScope: () => 5, getSnapshot: () => ({ state: 'locked' }) };
  const lockedHtml = render(PrivacyStatusPanel, {
    services: lockedServices,
    scope: 5,
    endpoints: { services: lockedServices, scope: 5, port: endpointPort },
  });
  assert.ok(rowOf(lockedHtml, p.vault).includes(`<dd>${p.locked}</dd>`), `${tag}: locked services vault shows locked`);
  assert.doesNotMatch(lockedHtml, /<button/, `${tag}: locked services omits EndpointDisclosure button`);
  assert.equal(endpointReadCalls, 0, `${tag}: locked services makes 0 endpoint reads`);

  const openServices = { selectionScope: () => 5, getSnapshot: () => ({ state: 'unlocked' }) };
  const collapsedHtml = render(PrivacyStatusPanel, {
    services: openServices,
    scope: 5,
    endpoints: { services: openServices, scope: 5, port: endpointPort },
  });
  assert.ok(rowOf(collapsedHtml, p.vault).includes(`<dd>${p.unlocked}</dd>`), `${tag}: unlocked services vault shows unlocked`);
  assert.match(collapsedHtml, /aria-expanded="false" aria-controls="privacy-endpoint-details"/, `${tag}: endpoint details start collapsed`);
  assert.ok(collapsedHtml.includes(p.endpointsHidden), `${tag}: collapsed panel shows endpointsHidden`);
  assert.equal(endpointReadCalls, 0, `${tag}: collapsed disclosure makes 0 endpoint.read() calls`);

  const mismatchHtml = render(PrivacyStatusPanel, {
    services: openServices,
    scope: 4,
    endpoints: { services: openServices, scope: 4, port: endpointPort },
  });
  assert.ok(rowOf(mismatchHtml, p.vault).includes(`<dd>${p.unknown}</dd>`), `${tag}: scope mismatch keeps vault unknown`);
  assert.ok(rowOf(mismatchHtml, p.vault).includes(p.scopeChanged), `${tag}: scope mismatch reports scopeChanged`);
  assert.doesNotMatch(mismatchHtml, /<button/, `${tag}: scope mismatch omits EndpointDisclosure button`);

  const wrongEpOwnerHtml = render(PrivacyStatusPanel, {
    services: openServices,
    scope: 5,
    endpoints: { services: lockedServices, scope: 5, port: endpointPort },
  });
  assert.doesNotMatch(wrongEpOwnerHtml, /<button/, `${tag}: mismatched endpoints.services omits EndpointDisclosure button`);

  const wrongEpScopeHtml = render(PrivacyStatusPanel, {
    services: openServices,
    scope: 5,
    endpoints: { services: openServices, scope: 6, port: endpointPort },
  });
  assert.doesNotMatch(wrongEpScopeHtml, /<button/, `${tag}: mismatched endpoints.scope omits EndpointDisclosure button`);

  const throwingHtml = render(PrivacyStatusPanel, {
    services: { selectionScope: () => 5, getSnapshot: () => { throw new Error('SECRET https://private.invalid'); } },
    scope: 5,
  });
  assert.ok(rowOf(throwingHtml, p.vault).includes(`<dd>${p.unknown}</dd>`), `${tag}: throwing service keeps vault unknown`);
  assert.doesNotMatch(throwingHtml, /SECRET|https:/, `${tag}: throwing service never leaks error message`);

  // 3. Mounted PrivacyStatusPanel: useObservedPort throwing/live transport tearing, EndpointDisclosure reveal/hide/source-change/lock, and listener/timer cleanup!
  let clockNow = 1000;
  const docListeners = new Map();
  const winListeners = new Map();
  const activeTimers = new Map();
  let nextTimerId = 1;
  const host = createHookHost(privacyStatusPanelCode, 'PrivacyStatusPanelBundle', {
    performance: { now: () => clockNow },
    document: {
      visibilityState: 'visible',
      addEventListener(name, fn) {
        if (!docListeners.has(name)) docListeners.set(name, new Set());
        docListeners.get(name).add(fn);
      },
      removeEventListener(name, fn) { docListeners.get(name)?.delete(fn); },
    },
    window: {
      setTimeout(fn, delay) { const id = nextTimerId++; activeTimers.set(id, { fn, delay }); return id; },
      clearTimeout(id) { activeTimers.delete(id); },
      addEventListener(name, fn) {
        if (!winListeners.has(name)) winListeners.set(name, new Set());
        winListeners.get(name).add(fn);
      },
      removeEventListener(name, fn) { winListeners.get(name)?.delete(fn); },
    },
  });
  try {
    let vaultState = 'unlocked';
    const svc = { selectionScope: () => 5, getSnapshot: () => ({ state: vaultState }) };

    // 3a. Throwing transport.subscribeInvalidation -> transportError status rendered, local vault still visible!
    const badTransport = {
      generation: 1,
      mode: 'strict',
      subscribeInvalidation() { throw new Error('SUB_FAILED_SECRET'); },
      read() { return null; },
    };
    const instBad = host.mount('PrivacyStatusPanel', { services: svc, scope: 5, transport: badTransport });
    assert.ok(textOf(instBad.tree).includes(p.error), `${tag}: throwing subscribeInvalidation displays p.error`);
    assert.equal(textOf(instBad.tree).includes('SUB_FAILED_SECRET'), false, `${tag}: subscribeInvalidation exception never leaked`);
    instBad.unmount();

    // 3b. Live transport happy path + tearing guard (PrivacyStatusPanel.tsx:124): generation mutates during inspect() -> falls back to localReader + p.error!
    let transportSubs = 0;
    let transportGen = 2;
    let tearOnInspect = false;
    let inspectCalls = 0;
    const liveTransport = {
      get generation() { return transportGen; },
      mode: 'strict',
      subscribeInvalidation(fn) {
        transportSubs++;
        liveTransport._notify = fn;
        return () => { transportSubs--; };
      },
      inspect(channel) {
        inspectCalls++;
        if (tearOnInspect) transportGen++;
        return host.vmValue({
          channel,
          coverage: 'direct',
          adapterId: 'direct-adapter',
          generation: 2,
        });
      },
    };
    let epSubs = 0;
    let epReads = 0;
    const liveEpPort = {
      generation: 3,
      subscribeInvalidation() { epSubs++; return () => { epSubs--; }; },
      read() {
        epReads++;
        return host.vmValue({
          version: 1,
          generation: 3,
          observedAt: clockNow,
          expiresAt: clockNow + 10_000,
          endpoints: [{ channel: 'rpc', id: 'ep-live', configuredUrl: 'https://rpc.example.invalid/SECRET?token=123', connectionUrl: null }],
        });
      },
    };
    const epSource1 = { services: svc, scope: 5, port: liveEpPort };
    const inst = host.mount('PrivacyStatusPanel', { services: svc, scope: 5, transport: liveTransport, endpoints: epSource1 });
    assert.equal(transportSubs, 1, `${tag}: live transport subscribed on mount`);
    assert.ok(inspectCalls > 0, `${tag}: live transport inspect() invoked after subscription ready`);
    const healthyText = textOf(inst.tree);
    assert.ok(healthyText.includes(p.strict) && healthyText.includes(p.blocked) && healthyText.includes(p.policyBlocked), `${tag}: healthy live transport renders strict/blocked/policyBlocked`);
    assert.equal(healthyText.includes(p.error), false, `${tag}: healthy live transport emits no error notice`);
    assert.equal(epSubs, 0, `${tag}: collapsed EndpointDisclosure does not subscribe to endpoint port`);
    assert.equal(epReads, 0, `${tag}: collapsed EndpointDisclosure makes 0 endpoint reads`);
    assert.ok(docListeners.get('visibilitychange')?.size === 1 && winListeners.get('pageshow')?.size === 1, `${tag}: visibilitychange and pageshow registered`);

    // Trigger tearing during transport.inspect() -> p.error shown + falls back to localReader (p.noPolicy while vault stays p.unlocked)!
    tearOnInspect = true;
    liveTransport._notify();
    inst.flush();
    const tornText = textOf(inst.tree);
    assert.ok(tornText.includes(p.error), `${tag}: live transport tearing triggers p.error fallback`);
    assert.ok(tornText.includes(p.noPolicy) && tornText.includes(p.unlocked), `${tag}: torn transport falls back to localReader preserving local vault`);
    tearOnInspect = false;

    // Reveal endpoints -> subscribes, reads, exposes origin only (strips /SECRET?token=123!), button switches to hideEndpoints with aria-expanded=true
    const showBtn = findNodes(inst.tree, n => n.type === 'button' && textOf(n) === p.showEndpoints)[0];
    assert.ok(showBtn && showBtn.props['aria-expanded'] === false, `${tag}: showEndpoints button starts collapsed`);
    showBtn.props.onClick();
    inst.flush();
    const codeTexts = tree => findNodes(tree, n => n.type === 'code').map(textOf);
    assert.equal(epSubs, 1, `${tag}: revealing endpoints subscribes to endpoint port`);
    assert.ok(epReads >= 1, `${tag}: revealing endpoints reads endpoint port`);
    assert.deepEqual(codeTexts(inst.tree), ['https://rpc.example.invalid', p.unknown], `${tag}: revealed endpoint renders exact sanitized configured and connection origins`);
    assert.equal(textOf(inst.tree).includes('SECRET'), false, `${tag}: revealed endpoint strips URL path/query secrets`);
    const hideBtn = findNodes(inst.tree, n => n.type === 'button' && textOf(n) === p.hideEndpoints)[0];
    assert.ok(hideBtn && hideBtn.props['aria-expanded'] === true, `${tag}: revealed disclosure switches button to hideEndpoints with aria-expanded=true`);

    // Explicit click on hideEndpoints collapses disclosure, unsubscribes endpoint port, and restores showEndpoints + aria-expanded=false!
    hideBtn.props.onClick();
    inst.flush();
    assert.equal(epSubs, 0, `${tag}: clicking hideEndpoints unsubscribes endpoint port`);
    assert.ok(textOf(inst.tree).includes(p.endpointsHidden), `${tag}: clicking hideEndpoints restores endpointsHidden`);
    assert.deepEqual(codeTexts(inst.tree), [], `${tag}: clicking hideEndpoints removes all revealed endpoint origin code elements`);
    const restoredShowBtn = findNodes(inst.tree, n => n.type === 'button' && textOf(n) === p.showEndpoints)[0];
    assert.ok(restoredShowBtn && restoredShowBtn.props['aria-expanded'] === false, `${tag}: clicking hideEndpoints restores showEndpoints with aria-expanded=false`);

    // Re-reveal then replace endpoints source object while open -> automatically collapses disclosure and unsubscribes!
    restoredShowBtn.props.onClick();
    inst.flush();
    assert.equal(epSubs, 1, `${tag}: re-revealed endpoint port subscribed before source swap`);
    const epSource2 = { services: svc, scope: 5, port: liveEpPort };
    inst.rerender({ services: svc, scope: 5, transport: liveTransport, endpoints: epSource2 });
    assert.equal(epSubs, 0, `${tag}: replacing endpoints source collapses and unsubscribes`);
    assert.ok(textOf(inst.tree).includes(p.endpointsHidden), `${tag}: replacing endpoints source returns to endpointsHidden`);

    // Re-expand then lock vault -> disclosure removed & endpoint subscription cleaned up!
    findNodes(inst.tree, n => n.type === 'button' && textOf(n) === p.showEndpoints)[0].props.onClick();
    inst.flush();
    assert.equal(epSubs, 1, `${tag}: re-expanded endpoint port subscribed`);
    vaultState = 'locked';
    inst.markDirty();
    assert.equal(epSubs, 0, `${tag}: locking vault unmounts ObservedEndpointDetails and cleans up endpoint subscription`);
    assert.deepEqual(findNodes(inst.tree, n => n.type === 'button'), [], `${tag}: locked vault removes EndpointDisclosure button`);

    // Unmount cleans up transport subscription, document visibilitychange, window pageshow, and all expiry timers!
    inst.unmount();
    assert.equal(transportSubs, 0, `${tag}: unmount cleans up transport subscription`);
    assert.equal(docListeners.get('visibilitychange')?.size ?? 0, 0, `${tag}: unmount removes visibilitychange listener`);
    assert.equal(winListeners.get('pageshow')?.size ?? 0, 0, `${tag}: unmount removes pageshow listener`);
    assert.equal(activeTimers.size, 0, `${tag}: unmount clears all active expiry timers`);

    // 3c. ObservedEndpointDetails throwing subscribeInvalidation renders <p role="status">{p.unavailable}</p> without leaking error text!
    vaultState = 'unlocked';
    let badEpReads = 0;
    const badEpPort = {
      generation: 4,
      subscribeInvalidation() { throw new Error('EP_SUB_BOOM_SECRET'); },
      read() { badEpReads++; throw new Error('EP_READ_SECRET'); },
    };
    const instBadEp = host.mount('PrivacyStatusPanel', { services: svc, scope: 5, endpoints: { services: svc, scope: 5, port: badEpPort } });
    findNodes(instBadEp.tree, n => n.type === 'button' && textOf(n) === p.showEndpoints)[0].props.onClick();
    instBadEp.flush();
    assert.equal(badEpReads, 0, `${tag}: failed endpoint subscription never calls read()`);
    const epStatusNodes = findNodes(instBadEp.tree, n => n.type === 'p' && n.props?.role === 'status').map(textOf);
    assert.ok(epStatusNodes.includes(p.unavailable), `${tag}: throwing endpoint subscribeInvalidation renders role=status p.unavailable`);
    assert.equal(textOf(instBadEp.tree).includes('EP_SUB_BOOM_SECRET'), false, `${tag}: throwing endpoint subscribeInvalidation never leaks error message`);
    instBadEp.unmount();
  } finally {
    host.disposeAll();
  }
});

test('PBT: PrivacyPolicySelector unshadowed <dd> selection, loading/applying busy states, strict<->ordinary consent rules, channels, and error/retry recovery', async () => {
  const SEED = 0x99040003;
  const tag = `seed=0x${SEED.toString(16)} tag=ui-privacy-policy-selector`;

  // 1. Null SSR fails closed
  const polNullHtml = render(PrivacyPolicySelector, { services: null, messages: POLICY_MESSAGES });
  assert.match(polNullHtml, /<select[^>]*disabled=""/, `${tag}: null policy services disables select`);
  assert.match(polNullHtml, /<button type="button" disabled="">Apply policy<\/button>/, `${tag}: null policy services disables apply button`);
  assert.equal(polNullHtml.includes(POLICY_MESSAGES.policyRetry), false, `${tag}: null policy services omits retry button`);

  // 2. Mounted full lifecycle: deferred loading, strict->ordinary consent + applying busy state, ordinary->strict WITHOUT consent, empty channels, CONFLICT/CANCELLED/TIMEOUT/LOCKED + Retry click!
  const host = createHookHost(privacyPolicySelectorCode, 'PrivacyPolicyBundle');
  try {
    let mode = 'strict';
    let brokerGeneration = 1;
    let currentScope = 1;
    let brokeredChannels = ['rpc', 'relay'];
    const setCalls = [];
    let pendingGet = null;
    let pendingSet = null;
    let readCount = 0;

    const port = {
      subscribe: () => () => {},
      selectionScope: () => currentScope,
      getTransportSelection: () => {
        readCount++;
        return pendingGet ? pendingGet.promise : Promise.resolve(host.vmValue({ ok: true, value: { version: 1, mode, brokerGeneration, brokeredChannels } }));
      },
      selectTransportMode: input => {
        setCalls.push(JSON.parse(JSON.stringify(input)));
        return pendingSet.promise;
      },
    };
    const selectedDd = tree => textOf(findNodes(tree, n => n.type === 'dd')[0]);
    const applyBtn = tree => findNodes(tree, n => n.type === 'button' && textOf(n) === POLICY_MESSAGES.policyApply)[0];
    const retryBtn = tree => findNodes(tree, n => n.type === 'button' && textOf(n) === POLICY_MESSAGES.policyRetry)[0];

    // Mount with deferred initial read -> assert loading phase copy & disabled controls
    pendingGet = Promise.withResolvers();
    pendingGet.promise.catch(() => {});
    const inst = host.mount('PrivacyPolicySelector', { services: port, scope: 1, messages: POLICY_MESSAGES });
    try {
      await inst.waitFor(t => textOf(t).includes(POLICY_MESSAGES.policyLoading), 'loading phase');
      assert.ok(textOf(inst.tree).includes(POLICY_MESSAGES.policyLoading), `${tag}: loading phase displays policyLoading`);
      assert.equal(selectedDd(inst.tree), POLICY_MESSAGES.policyUnavailable, `${tag}: loading <dd> shows policyUnavailable`);
      assert.equal(findNodes(inst.tree, n => n.type === 'select')[0].props.disabled, true, `${tag}: loading disables select`);
      assert.equal(applyBtn(inst.tree).props.disabled, true, `${tag}: loading disables Apply`);
      pendingGet.resolve(host.vmValue({ ok: true, value: { version: 1, mode: 'strict', brokerGeneration: 1, brokeredChannels: ['rpc', 'relay'] } }));
      await pendingGet.promise;
    } finally {
      pendingGet.resolve(host.vmValue({ ok: false, error: { code: 'CANCELLED' } }));
      pendingGet = null;
    }
    await inst.waitFor(t => findNodes(t, n => n.type === 'select')[0]?.props.disabled === false, 'ready strict mode');

    // Ready strict mode: exact <dd>, populated channel <li> list, Apply enabled, zero relaxation checkbox
    assert.equal(selectedDd(inst.tree), POLICY_MESSAGES.policyStrict, `${tag}: exact <dd> shows Strict`);
    assert.deepEqual(findNodes(inst.tree, n => n.type === 'li').map(textOf), ['RPC', 'Relay'], `${tag}: renders exact brokered channels`);
    assert.deepEqual(findNodes(inst.tree, n => n.type === 'input' && n.props.type === 'checkbox'), [], `${tag}: strict->strict hides relaxation checkbox`);
    assert.equal(applyBtn(inst.tree).props.disabled, false, `${tag}: strict->strict keeps Apply enabled`);

    // Propose ordinary from strict -> reveals relaxation checkbox, disables Apply until checked
    findNodes(inst.tree, n => n.type === 'select')[0].props.onChange({ currentTarget: { value: 'ordinary' } });
    await inst.waitFor(t => findNodes(t, n => n.type === 'input' && n.props.type === 'checkbox').length === 1, 'relaxation checkbox revealed');
    assert.equal(findNodes(inst.tree, n => n.type === 'input' && n.props.type === 'checkbox')[0].props.disabled, false, `${tag}: checkbox enabled while ready`);
    assert.equal(applyBtn(inst.tree).props.disabled, true, `${tag}: strict->ordinary disables Apply until consent checked`);

    // Check consent -> Apply enabled -> click Apply with deferred response -> verify applying phase disables select, checkbox & Apply!
    findNodes(inst.tree, n => n.type === 'input' && n.props.type === 'checkbox')[0].props.onChange({ currentTarget: { checked: true } });
    await inst.waitFor(t => applyBtn(t)?.props.disabled === false, 'apply enabled after consent');
    pendingSet = Promise.withResolvers();
    pendingSet.promise.catch(() => {});
    try {
      applyBtn(inst.tree).props.onClick();
      await inst.waitFor(t => textOf(t).includes(POLICY_MESSAGES.policyBusy), 'applying busy phase');
      assert.equal(findNodes(inst.tree, n => n.type === 'select')[0].props.disabled, true, `${tag}: applying disables select`);
      assert.equal(findNodes(inst.tree, n => n.type === 'input' && n.props.type === 'checkbox')[0].props.disabled, true, `${tag}: applying disables relaxation checkbox`);
      assert.equal(applyBtn(inst.tree).props.disabled, true, `${tag}: applying disables Apply button`);
      mode = 'ordinary';
      brokerGeneration = 2;
      pendingSet.resolve(host.vmValue({ ok: true, value: { version: 1, mode: 'ordinary', brokerGeneration: 2, brokeredChannels: ['rpc', 'relay'] } }));
      await pendingSet.promise;
    } finally {
      pendingSet.resolve(host.vmValue({ ok: false, error: { code: 'CANCELLED' } }));
      pendingSet = null;
    }
    await inst.waitFor(t => selectedDd(t) === POLICY_MESSAGES.policyOrdinary, 'exact <dd> transitioned to Ordinary');
    assert.equal(selectedDd(inst.tree), POLICY_MESSAGES.policyOrdinary, `${tag}: exact <dd> shows Ordinary after apply`);
    assert.deepEqual(setCalls, [{ mode: 'ordinary', expectedBrokerGeneration: 1, ordinaryConsent: true }], `${tag}: strict->ordinary sends ordinaryConsent=true`);
    assert.deepEqual(findNodes(inst.tree, n => n.type === 'li').map(textOf), ['RPC', 'Relay'], `${tag}: populated channels preserved across mode transition`);

    // Tightening ordinary -> strict requires NO consent checkbox and keeps Apply immediately enabled!
    findNodes(inst.tree, n => n.type === 'select')[0].props.onChange({ currentTarget: { value: 'strict' } });
    await inst.waitFor(t => findNodes(t, n => n.type === 'select')[0]?.props.value === 'strict', 'proposed strict');
    assert.deepEqual(findNodes(inst.tree, n => n.type === 'input' && n.props.type === 'checkbox'), [], `${tag}: ordinary->strict renders NO consent checkbox`);
    assert.equal(applyBtn(inst.tree).props.disabled, false, `${tag}: ordinary->strict keeps Apply immediately enabled`);
    pendingSet = Promise.withResolvers();
    pendingSet.promise.catch(() => {});
    try {
      applyBtn(inst.tree).props.onClick();
      mode = 'strict';
      brokerGeneration = 3;
      pendingSet.resolve(host.vmValue({ ok: true, value: { version: 1, mode: 'strict', brokerGeneration: 3, brokeredChannels: ['rpc', 'relay'] } }));
      await pendingSet.promise;
    } finally {
      pendingSet.resolve(host.vmValue({ ok: false, error: { code: 'CANCELLED' } }));
      pendingSet = null;
    }
    await inst.waitFor(t => selectedDd(t) === POLICY_MESSAGES.policyStrict, 'exact <dd> returned to Strict');
    assert.deepEqual(setCalls[1], { mode: 'strict', expectedBrokerGeneration: 2, ordinaryConsent: false }, `${tag}: ordinary->strict sends ordinaryConsent=false`);

    // Empty brokeredChannels on a dedicated controller instance renders 0 <li> items and policyNoChannels copy!
    const emptyPort = {
      subscribe: () => () => {},
      selectionScope: () => 9,
      getTransportSelection: () => Promise.resolve(host.vmValue({ ok: true, value: { version: 1, mode: 'ordinary', brokerGeneration: 1, brokeredChannels: [] } })),
      selectTransportMode: () => Promise.resolve(host.vmValue({ ok: false, error: { code: 'CANCELLED' } })),
    };
    const instEmpty = host.mount('PrivacyPolicySelector', { services: emptyPort, scope: 9, messages: POLICY_MESSAGES });
    await instEmpty.waitFor(t => selectedDd(t) === POLICY_MESSAGES.policyOrdinary, 'empty channels ready');
    assert.deepEqual(findNodes(instEmpty.tree, n => n.type === 'li'), [], `${tag}: empty brokeredChannels renders 0 <li> items`);
    assert.ok(textOf(instEmpty.tree).includes(POLICY_MESSAGES.policyNoChannels), `${tag}: empty brokeredChannels renders policyNoChannels`);
    instEmpty.unmount();

    // Error & unavailable matrix + clicking Retry recovers to ready!
    for (const [code, expectedStatus] of [
      ['CONFLICT', POLICY_MESSAGES.policyChanged],
      ['CANCELLED', POLICY_MESSAGES.policyChanged],
      ['TIMEOUT', POLICY_MESSAGES.policyUnavailable],
      ['LOCKED', POLICY_MESSAGES.policyUnavailable],
    ]) {
      currentScope++;
      pendingGet = Promise.withResolvers();
      pendingGet.promise.catch(() => {});
      inst.rerender({ services: port, scope: currentScope, messages: POLICY_MESSAGES });
      try {
        pendingGet.resolve(host.vmValue({ ok: false, error: { code } }));
        await pendingGet.promise;
      } finally {
        pendingGet.resolve(host.vmValue({ ok: false, error: { code: 'CANCELLED' } }));
        pendingGet = null;
      }
      await inst.waitFor(t => Boolean(retryBtn(t)) && textOf(findNodes(t, n => n.props?.role === 'status')[0]) === expectedStatus, `${code} status & retry`);
      assert.equal(textOf(findNodes(inst.tree, n => n.props?.role === 'status')[0]), expectedStatus, `${tag} code=${code}: exact status copy`);
      assert.ok(retryBtn(inst.tree), `${tag} code=${code}: Retry button exposed`);

      // Click Retry and verify it triggers a fresh read and restores ready state!
      const readsBefore = readCount;
      retryBtn(inst.tree).props.onClick();
      await inst.waitFor(t => selectedDd(t) === POLICY_MESSAGES.policyStrict && findNodes(t, n => n.type === 'select')[0]?.props.disabled === false, `${code} retry recovered`);
      assert.equal(readCount, readsBefore + 1, `${tag} code=${code}: Retry click triggers fresh getTransportSelection`);
    }
  } finally {
    host.disposeAll();
  }
});

test('PBT: LockedBackup busy/consent/auth-guard matrix, downloadEncryptedBackup failure/copy/timer cleanup, StatusBadge label/glyphs, and TradeGuide copy invariants', async t => {
  const SEED = 0x99040002;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=ui-backup-badge-guide`;

  // 1. LockedBackup SSR escaping, busy=false vs busy=true disabled states
  let ssrSendCalls = 0;
  const profileA = randHex(rng, 32);
  const profileXss = `prof-<script>${randHex(rng, 8)}`;
  const lockedHtml = render(LockedBackup, { profiles: [profileA, profileXss], busy: false, send: async () => { ssrSendCalls++; return undefined; } });
  assert.equal(ssrSendCalls, 0, `${tag}: LockedBackup SSR invokes 0 send calls`);
  assert.ok(lockedHtml.includes(m.unchecked), `${tag}: LockedBackup renders unchecked warning`);
  assert.equal(lockedHtml.includes('<script>'), false, `${tag}: LockedBackup escapes profile IDs`);
  assert.match(lockedHtml, /<input type="checkbox" disabled=""/, `${tag}: LockedBackup disables consent checkbox until profile selected`);
  assert.match(lockedHtml, /<button disabled="">/, `${tag}: LockedBackup disables export button until profile + consent`);

  const busySsrHtml = render(LockedBackup, { profiles: [profileA], busy: true, send: async () => undefined });
  assert.match(busySsrHtml, /<select id="locked-export-profile" disabled=""/, `${tag}: busy=true disables profile select in SSR`);

  // 2. LockedBackup mounted interactive flow: busy guard, non-vacuous consent reset on profile change, and all 4 bad result shapes
  const sendLog = [];
  let pendingSend = null;
  let fakeClicks = 0;
  const host = createHookHost(lockedBackupCode, 'LockedBackupBundle', {
    URL: { createObjectURL: () => 'blob:locked-mounted', revokeObjectURL() {} },
    document: {
      body: { append() {} },
      createElement: () => ({ href: '', download: '', click() { fakeClicks++; }, remove() {} }),
    },
    setTimeout: () => 0,
  });
  try {
    const inst = host.mount('LockedBackup', {
      profiles: [profileA, profileXss],
      busy: false,
      send: cmd => {
        sendLog.push(JSON.parse(JSON.stringify(cmd)));
        return pendingSend.promise;
      },
    });
    // Select profile -> check consent -> verify busy=true disables select/checkbox/button & blocks retained onClick!
    findNodes(inst.tree, n => n.type === 'select')[0].props.onChange({ target: { value: profileA } });
    inst.flush();
    findNodes(inst.tree, n => n.type === 'input')[0].props.onChange({ target: { checked: true } });
    inst.flush();
    assert.equal(findNodes(inst.tree, n => n.type === 'button')[0].props.disabled, false, `${tag}: profile+consent enables export`);

    // Non-vacuous profile-change consent reset (while consent is STILL true!)
    findNodes(inst.tree, n => n.type === 'select')[0].props.onChange({ target: { value: profileXss } });
    inst.flush();
    assert.equal(findNodes(inst.tree, n => n.type === 'input')[0].props.checked, false, `${tag}: changing profile resets live consent to false`);
    assert.equal(findNodes(inst.tree, n => n.type === 'button')[0].props.disabled, true, `${tag}: changing profile disables export button`);

    // Select profileA + check consent, then switch busy=true -> all 3 controls disabled & clicking button invokes 0 sends!
    findNodes(inst.tree, n => n.type === 'select')[0].props.onChange({ target: { value: profileA } });
    inst.flush();
    findNodes(inst.tree, n => n.type === 'input')[0].props.onChange({ target: { checked: true } });
    inst.flush();
    inst.rerender({
      profiles: [profileA, profileXss],
      busy: true,
      send: cmd => { sendLog.push(JSON.parse(JSON.stringify(cmd))); return pendingSend.promise; },
    });
    assert.equal(findNodes(inst.tree, n => n.type === 'select')[0].props.disabled, true, `${tag}: busy=true disables select`);
    assert.equal(findNodes(inst.tree, n => n.type === 'input')[0].props.disabled, true, `${tag}: busy=true disables consent checkbox`);
    assert.equal(findNodes(inst.tree, n => n.type === 'button')[0].props.disabled, true, `${tag}: busy=true disables export button`);
    findNodes(inst.tree, n => n.type === 'button')[0].props.onClick();
    assert.equal(sendLog.length, 0, `${tag}: busy=true blocks export send even if onClick fired`);

    // Restore busy=false and verify all 4 invalid result shapes refuse download with 0 clicks and 0 status notices
    inst.rerender({
      profiles: [profileA, profileXss],
      busy: false,
      send: cmd => { sendLog.push(JSON.parse(JSON.stringify(cmd))); return pendingSend.promise; },
    });
    const invalidResults = [
      undefined,
      { ok: false, backupBytes: new Uint8Array([1, 2]), backupAuthentication: 'not-checked' },
      { ok: true, backupAuthentication: 'not-checked' },
      { ok: true, backupBytes: new Uint8Array([1, 2, 3]), backupAuthentication: 'verified' },
    ];
    for (let k = 0; k < invalidResults.length; k++) {
      findNodes(inst.tree, n => n.type === 'input')[0].props.onChange({ target: { checked: true } });
      inst.flush();
      pendingSend = Promise.withResolvers();
      pendingSend.promise.catch(() => {});
      const done = Promise.withResolvers();
      try {
        findNodes(inst.tree, n => n.type === 'button')[0].props.onClick();
        inst.flush();
        assert.equal(findNodes(inst.tree, n => n.type === 'input')[0].props.checked, false, `${tag} bad=${k}: consent resets immediately on click`);
        pendingSend.promise.finally(() => done.resolve());
        pendingSend.resolve(invalidResults[k]);
        await done.promise;
      } finally {
        pendingSend.resolve(undefined);
        done.resolve();
        pendingSend = null;
      }
      inst.flush();
      assert.equal(fakeClicks, 0, `${tag} bad=${k}: invalid export response triggers 0 downloads`);
      assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'status'), [], `${tag} bad=${k}: invalid export response emits no success status`);
    }
    assert.equal(sendLog.length, 4, `${tag}: 4 export commands sent`);
    assert.deepEqual(sendLog[0], { type: 'backup.exportLocked', profileId: profileA, uncheckedAcknowledged: true }, `${tag}: exact backup.exportLocked payload`);

    // Valid 'not-checked' response triggers download and sets m.exported notice; changing profile clears notice
    findNodes(inst.tree, n => n.type === 'input')[0].props.onChange({ target: { checked: true } });
    inst.flush();
    pendingSend = Promise.withResolvers();
    pendingSend.promise.catch(() => {});
    try {
      findNodes(inst.tree, n => n.type === 'button')[0].props.onClick();
      inst.flush();
      pendingSend.resolve({ ok: true, backupBytes: new Uint8Array([4, 5, 6]), backupAuthentication: 'not-checked' });
      await pendingSend.promise;
    } finally {
      pendingSend.resolve(undefined);
      pendingSend = null;
    }
    await inst.waitFor(t => textOf(findNodes(t, n => n.props?.role === 'status')[0]) === m.exported, 'locked export m.exported notice');
    assert.equal(fakeClicks, 1, `${tag}: valid not-checked export triggers download`);
    findNodes(inst.tree, n => n.type === 'select')[0].props.onChange({ target: { value: profileXss } });
    inst.flush();
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'status'), [], `${tag}: changing profile clears prior export notice`);
  } finally {
    host.disposeAll();
  }

  // 3. downloadEncryptedBackup: defensive copy, exact filename, exact 999ms/1000ms revokeObjectURL, click exception, and missing/throwing createObjectURL
  const hadDoc = Object.hasOwn(globalThis, 'document');
  const savedDoc = globalThis.document;
  const savedCreate = URL.createObjectURL;
  const savedRevoke = URL.revokeObjectURL;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let clicked = 0;
    let removed = 0;
    let appended = 0;
    let createdBlob = null;
    const revokedUrls = [];
    const fakeLink = {
      href: '',
      download: '',
      click: () => { clicked++; },
      remove: () => { removed++; },
    };
    globalThis.document = {
      createElement: tagName => {
        if (tagName !== 'a') throw new Error('unexpected tag');
        return fakeLink;
      },
      body: { append: () => { appended++; } },
    };
    URL.createObjectURL = blob => {
      createdBlob = blob;
      return 'blob:synthetic-backup-url';
    };
    URL.revokeObjectURL = url => {
      revokedUrls.push(url);
    };

    const payload = new Uint8Array([0x7b, 0x7d, 0x0a]);
    const okMsg = downloadEncryptedBackup(payload);
    payload.fill(0);
    assert.equal(okMsg, m.exported, `${tag}: downloadEncryptedBackup returns m.exported on success`);
    assert.equal(fakeLink.download, 'p2p-offramp-profile.backup.json', `${tag}: exact backup filename`);
    assert.equal(fakeLink.href, 'blob:synthetic-backup-url', `${tag}: assigns blob url`);
    assert.equal(appended, 1, `${tag}: appends link once`);
    assert.equal(clicked, 1, `${tag}: clicks link once`);
    assert.equal(removed, 1, `${tag}: removes link in finally`);
    assert.ok(createdBlob instanceof Blob && createdBlob.type === 'application/octet-stream', `${tag}: octet-stream Blob`);
    assert.deepEqual(new Uint8Array(await createdBlob.arrayBuffer()), new Uint8Array([0x7b, 0x7d, 0x0a]), `${tag}: defensive copy preserves Blob bytes after caller zeroing`);
    assert.deepEqual(revokedUrls, [], `${tag}: revokeObjectURL deferred before 1000ms`);
    t.mock.timers.tick(999);
    assert.deepEqual(revokedUrls, [], `${tag}: revokeObjectURL still pending at 999ms`);
    t.mock.timers.tick(1);
    assert.deepEqual(revokedUrls, ['blob:synthetic-backup-url'], `${tag}: revokeObjectURL fires at 1000ms`);

    // Exception inside click() still removes link, schedules revokeObjectURL, and returns m.lockedExportFailed!
    fakeLink.click = () => { throw new Error('browser-blocked-download'); };
    const failMsg = downloadEncryptedBackup(new Uint8Array([1, 2]));
    assert.equal(failMsg, m.lockedExportFailed, `${tag}: download failure returns m.lockedExportFailed`);
    assert.equal(removed, 2, `${tag}: link still removed on click exception`);
    t.mock.timers.tick(1000);
    assert.equal(revokedUrls.length, 2, `${tag}: revokeObjectURL still fires after click exception`);

    // Missing or throwing URL.createObjectURL fails before inner try/finally -> 0 append, 0 remove, 0 revokeObjectURL!
    for (const brokenCreate of [undefined, () => { throw new Error('create-object-url-failed'); }]) {
      const prevAppends = appended;
      const prevRemoved = removed;
      const prevRevoked = revokedUrls.length;
      URL.createObjectURL = brokenCreate;
      const resMsg = downloadEncryptedBackup(new Uint8Array([9, 8]));
      t.mock.timers.tick(1000);
      assert.equal(resMsg, m.lockedExportFailed, `${tag}: broken createObjectURL returns m.lockedExportFailed`);
      assert.equal(appended, prevAppends, `${tag}: broken createObjectURL performs 0 appends`);
      assert.equal(removed, prevRemoved, `${tag}: broken createObjectURL performs 0 removals`);
      assert.equal(revokedUrls.length, prevRevoked, `${tag}: broken createObjectURL schedules 0 revocations`);
    }
  } finally {
    t.mock.timers.reset();
    if (hadDoc) globalThis.document = savedDoc;
    else delete globalThis.document;
    URL.createObjectURL = savedCreate;
    URL.revokeObjectURL = savedRevoke;
  }

  // 4. StatusBadge WCAG 1.4.1: distinct aria-hidden glyph per tone + exact HTML-escaped label text rendered
  const expectedGlyphs = { neutral: '•', info: 'i', success: '✓', warning: '!', danger: '×' };
  for (const [tone, glyph] of Object.entries(expectedGlyphs)) {
    const suffix = randHex(rng, 6);
    const label = `Status <${tone}> & ${suffix}`;
    const html = render(StatusBadge, { tone, label });
    assert.ok(html.includes(`class="status-badge tone-${tone}"`), `${tag} tone=${tone}: tone class`);
    assert.ok(html.includes(`<span class="status-glyph" aria-hidden="true">${glyph}</span>`), `${tag} tone=${tone}: aria-hidden glyph`);
    assert.ok(html.includes(`Status &lt;${tone}&gt; &amp; ${suffix}</span>`), `${tag} tone=${tone}: exact escaped label rendered`);
    assert.equal(html.includes(`<${tone}>`), false, `${tag} tone=${tone}: raw label angle brackets escaped`);
  }

  // 5. TradeGuide: pure teaching copy, all 5 step titles/copy, escrow warnings, all 4 safety items, zero links or interactive controls
  const g = englishGroup('guide');
  const guideHtml = render(TradeGuide, {});
  const htmlText = s => renderToStaticMarkup(createElement('span', null, s)).slice(6, -7);
  assert.match(guideHtml, /<section class="plain-section" aria-labelledby="guide-title">/, `${tag}: TradeGuide named section`);
  const stepCount = [...guideHtml.matchAll(/<li><div><strong>/g)].length;
  assert.equal(stepCount, 5, `${tag}: TradeGuide renders all 5 lifecycle steps`);
  for (const key of [
    'title', 'intro', 'stepAgreeTitle', 'stepAgree', 'stepFundTitle', 'stepFund',
    'stepPayTitle', 'stepPay', 'stepReleaseTitle', 'stepRelease', 'stepDoneTitle', 'stepDone',
    'escrowTitle', 'escrowDoes', 'escrowLimits', 'buyerRisk',
    'safetyTitle', 'safetyEscrow', 'safetyReceipt', 'safetyDetails', 'safetyPrivacy', 'disabledNote',
  ]) {
    assert.ok(guideHtml.includes(htmlText(g[key])), `${tag}: TradeGuide renders exact copy key=${key}`);
  }
  assert.equal([...guideHtml.matchAll(/<ul class="check-list">([\s\S]*?)<\/ul>/g)][0][1].match(/<li>/g).length, 4, `${tag}: TradeGuide renders all 4 safety checklist items`);
  assert.doesNotMatch(guideHtml, /<a\b|href=|<button|<input|<form|<select|<textarea/i, `${tag}: TradeGuide has zero links or interactive controls`);
});
