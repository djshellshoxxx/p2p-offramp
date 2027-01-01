import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { build } from 'vite';

import { StartupCompatibilityNotice } from '../src/ui/StartupCompatibilityNotice.tsx';
import { probeStartupCapabilities } from '../src/compatibility/probe.ts';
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
export const jsx = (type, props) => ({ type, props: props ?? {} });
export const jsxs = jsx;`;
        }
      },
    }],
    build: { write: false, minify: false, lib: { entry, formats: ['iife'], name: bundleName } },
  });
  const output = Array.isArray(out) ? out[0].output : out.output;
  assert.equal(output.length, 1, `compileUiModule(${bundleName}): single bundle output`);
  return output[0].code;
}

const [
  genericAppShareCode,
  retentionPreviewCode,
  lockedBackupCode,
  privacyPolicySelectorCode,
  localScreenAnalyticsCode,
] = await Promise.all([
  compileUiModule('../src/ui/GenericAppShare.tsx', 'GenericAppShareBundle'),
  compileUiModule('../src/ui/RetentionPreviewPanel.tsx', 'RetentionPreviewBundle'),
  compileUiModule('../src/ui/LockedBackup.tsx', 'LockedBackupBundle'),
  compileUiModule('../src/ui/PrivacyPolicySelector.tsx', 'PrivacyPolicyBundle'),
  compileUiModule('../src/ui/LocalScreenAnalytics.tsx', 'LocalScreenAnalyticsBundle'),
]);

function createHookHost(code, bundleName, extraEnv = {}) {
  const instances = [];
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

  function mount(exportName, initialProps) {
    const fn = exportsObj[exportName];
    const states = [];
    const refs = [];
    const memos = [];
    const effects = [];
    const ids = [];
    const waiters = new Set();
    let stateAt = 0;
    let refAt = 0;
    let memoAt = 0;
    let effectAt = 0;
    let idAt = 0;
    let dirty = true;
    let mounted = true;
    let props = initialProps;
    let tree = null;
    const instanceId = instances.length + 1;

    const notifyWaiters = () => {
      for (const w of [...waiters]) w();
    };

    const hooks = {
      useState(init) {
        const at = stateAt++;
        if (!(at in states)) states[at] = typeof init === 'function' ? init() : init;
        return [states[at], val => {
          if (!mounted) return;
          const next = typeof val === 'function' ? val(states[at]) : val;
          if (!Object.is(next, states[at])) {
            states[at] = next;
            dirty = true;
            notifyWaiters();
          }
        }];
      },
      useRef(init) {
        const at = refAt++;
        if (!(at in refs)) refs[at] = { current: init };
        return refs[at];
      },
      useMemo(factory, deps) {
        const at = memoAt++;
        const prev = memos[at];
        if (!prev || !sameDeps(prev.deps, deps)) {
          memos[at] = { value: factory(), deps };
        }
        return memos[at].value;
      },
      useId() {
        const at = idAt++;
        if (!(at in ids)) ids[at] = `pbt-id-${instanceId}-${at}`;
        return ids[at];
      },
      useLayoutEffect(cb, deps) {
        const at = effectAt++;
        const prev = effects[at];
        if (!prev || !sameDeps(prev.deps, deps)) {
          effects[at] = { cb, deps, pending: true, stop: prev?.stop };
        }
      },
      useEffect(cb, deps) {
        hooks.useLayoutEffect(cb, deps);
      },
      useSyncExternalStore(sub, get) {
        hooks.useLayoutEffect(() => sub(() => {
          if (mounted) {
            dirty = true;
            notifyWaiters();
          }
        }), [sub]);
        return get();
      },
    };

    const renderNow = () => {
      for (let pass = 0; pass < 16 && dirty && mounted; pass++) {
        dirty = false;
        stateAt = refAt = memoAt = effectAt = idAt = 0;
        env.__hooks = hooks;
        tree = fn(props);
        for (const eff of effects) {
          if (eff && eff.pending) {
            eff.pending = false;
            eff.stop?.();
            eff.stop = eff.cb();
          }
        }
      }
      return tree;
    };

    const handle = {
      get tree() { return tree; },
      flush() { return renderNow(); },
      rerender(nextProps) {
        props = nextProps;
        dirty = true;
        return renderNow();
      },
      async waitFor(predicate, label = 'hook state') {
        renderNow();
        if (predicate(tree)) return tree;
        const gate = Promise.withResolvers();
        const check = () => {
          renderNow();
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
        for (const eff of effects) {
          if (eff?.stop) {
            const stop = eff.stop;
            eff.stop = undefined;
            stop();
          }
        }
        notifyWaiters();
      },
    };
    instances.push(handle);
    renderNow();
    return handle;
  }

  return {
    exports: exportsObj,
    env,
    vmValue,
    mount,
    disposeAll() {
      for (const h of instances) h.unmount();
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

test('PBT: StartupCompatibilityNotice exhaustive 64-mask required/optional/storageAccess capability matrix and runtimeUnavailable gating', () => {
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

  // Exhaustive 64-mask x runtimeUnavailable (128 combinations) with randomized optional APIs & storageAccess
  for (let mask = 0; mask < 64; mask++) {
    const req = new Set();
    const storageAccess = storageStates[mask % storageStates.length];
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
        assert.ok(html.includes(`<h2 id="startup-compatibility-title">${c.readOnlyTitle}</h2>`), `${tag} mask=${mask}: readOnlyTitle`);
        assert.ok(html.includes(c.readOnlyHelp), `${tag} mask=${mask}: readOnlyHelp`);
        const expectedList = missing.map(k => labelByKey[k]).join(', ');
        assert.ok(html.includes(c.missingFeatures(expectedList)), `${tag} mask=${mask}: exact missing features list`);
      } else {
        assert.ok(html.includes(`<h2 id="startup-compatibility-title">${c.recoveryTitle}</h2>`), `${tag} mask=${mask}: recoveryTitle when runtimeUnavailable`);
        assert.ok(html.includes(c.runtimeFailure), `${tag} mask=${mask}: runtimeFailure copy`);
      }
    }
  }
});

test('PBT: LocalScreenAnalytics safeCount sanitization, XSS escaping, and mounted download recheck/cleanup invariants', () => {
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

  // 2. Seeded malformed/adversarial counts normalized strictly to 0 by safeCount (including -0, NaN, Infinity, prototype pollution)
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
    for (const cat of ['home', 'offers', 'trade', 'recovery', 'settings']) {
      const label = SCREEN_MESSAGES.categoryLabels[cat];
      assert.ok(html.includes(`<th scope="row">${label}</th><td>${expected[cat]}</td>`), `${tag} iter=${i} cat=${cat}: sanitized count=${expected[cat]}`);
    }
    assert.equal(html.includes('NaN'), false, `${tag} iter=${i}: never renders NaN`);
    assert.equal(html.includes('Infinity'), false, `${tag} iter=${i}: never renders Infinity`);
    assert.equal(html.includes('-0'), false, `${tag} iter=${i}: never renders -0`);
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

  // 3. Mounted interactive download invariants: mid-download confirmExport drift aborts click(), always removes anchor & revokes URL, preview change clears alert
  const clicks = [];
  const removals = [];
  const revocations = [];
  let confirmCalls = 0;
  let driftOnCall = 0;
  let activePreview = { text: '{"home":2}' };
  let snapshot = { enabled: true, retired: false, counts: { home: 2, offers: 0, trade: 0, recovery: 0, settings: 0 }, preview: activePreview };
  const listeners = new Set();
  const host = createHookHost(localScreenAnalyticsCode, 'LocalScreenAnalyticsBundle', {
    URL: {
      createObjectURL: () => `blob:analytics-${revocations.length + 1}`,
      revokeObjectURL: url => { revocations.push(url); },
    },
    document: {
      body: { append() {} },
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
    const controller = {
      subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); },
      getSnapshot: () => snapshot,
      optIn() {},
      optOut() {},
      clear() {},
      reviewExport() {},
      confirmExport(sel) {
        confirmCalls++;
        if (sel !== activePreview) return null;
        if (driftOnCall > 0 && confirmCalls === driftOnCall) return '{"home":999}';
        return activePreview.text;
      },
    };
    const inst = host.mount('LocalScreenAnalytics', { controller, messages: SCREEN_MESSAGES });
    // Mid-download drift on 2nd confirmExport (before append/click) -> 0 clicks, anchor never leaked, URL revoked, alert shown
    confirmCalls = 0;
    driftOnCall = 2;
    findNodes(inst.tree, n => n.props?.id === 'local-screen-counts-download')[0].props.onClick();
    inst.flush();
    assert.equal(clicks.length, 0, `${tag}: mid-download confirmExport drift prevents anchor.click()`);
    assert.equal(removals.length, 1, `${tag}: drifted download removes anchor in finally`);
    assert.equal(revocations.length, 1, `${tag}: drifted download revokes object URL in finally`);
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [SCREEN_MESSAGES.exportUnavailable], `${tag}: drifted download renders fixed alert`);

    // Updating preview clears stale alert automatically via useLayoutEffect
    activePreview = { text: '{"home":3}' };
    snapshot = { ...snapshot, preview: activePreview };
    for (const fn of listeners) fn();
    inst.flush();
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert'), [], `${tag}: new preview clears prior export alert`);

    // Clean download runs 3x confirmExport check and emits rel="noopener noreferrer" download
    confirmCalls = 0;
    driftOnCall = 0;
    findNodes(inst.tree, n => n.props?.id === 'local-screen-counts-download')[0].props.onClick();
    inst.flush();
    assert.equal(confirmCalls, 3, `${tag}: clean download verifies confirmExport 3 times before click`);
    assert.deepEqual(clicks, [{ href: 'blob:analytics-2', download: 'p2p-offramp-screen-counts.json', rel: 'noopener noreferrer' }], `${tag}: exact anchor attributes on clean download`);
    assert.equal(removals.length, 2, `${tag}: clean download removes anchor`);
    assert.equal(revocations.length, 2, `${tag}: clean download revokes object URL`);
  } finally {
    host.disposeAll();
  }
});

test('PBT: GenericAppShare SSR escaping and mounted physical clipboard admission, rejection isolation, and unmount/owner-change race safety', async () => {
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

  // 2. Mounted physical clipboard admission across two instances, rejection sanitization, and unmount/prop-change race safety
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
      // Concurrent click attempts on instA and instB make 0 extra writeText calls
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
    assert.equal(textOf(findNodes(instA.tree, n => n.props?.role === 'status')[0]), m.shareAppCopied, `${tag}: instA displays copied notice`);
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
    assert.equal(findNodes(instA.tree, n => n.type === 'button')[0].props.disabled, false, `${tag}: prop change during pending copy still releases clipboardPending`);
    assert.equal(textOf(findNodes(instA.tree, n => n.props?.role === 'status')[0]), '', `${tag}: prop change suppresses stale copied notice`);

    // Missing navigator.clipboard falls back to fixed manual copy without throwing
    clipboardImpl = undefined;
    findNodes(instA.tree, n => n.type === 'button')[0].props.onClick();
    await instA.waitFor(t => textOf(findNodes(t, n => n.props?.role === 'status')[0]) === m.shareAppCopyUnavailable, 'absent clipboard fallback');
    assert.equal(textOf(findNodes(instA.tree, n => n.props?.role === 'status')[0]), m.shareAppCopyUnavailable, `${tag}: absent navigator.clipboard shows manual fallback`);
  } finally {
    host.disposeAll();
  }
});

test('PBT: RetentionPreviewPanel SSR fail-closed + mounted preview, cancel abort, scope/lock invalidation, and error isolation', async () => {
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

  // 2. Mounted interactive lifecycle: duplicate-click guard, preview display, cancel abort, lock/scope invalidation, and thrown exception -> PROTOCOL_ERROR
  const host = createHookHost(retentionPreviewCode, 'RetentionPreviewBundle');
  try {
    const subs = new Set();
    let state = 'unlocked';
    let scope = 1;
    let profileId = randHex(rng, 32);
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

    // Start preview -> aria-busy=true, duplicate click ignored, resolve shows exact counts
    pendingPlan = Promise.withResolvers();
    pendingPlan.promise.catch(() => {});
    try {
      const planBtn = findNodes(inst.tree, n => n.type === 'button')[0];
      assert.equal(planBtn.props.disabled, false, `${tag}: unlocked profile enables plan button`);
      planBtn.props.onClick();
      inst.flush();
      assert.equal(findNodes(inst.tree, n => n.type === 'section')[0].props['aria-busy'], true, `${tag}: busy while planRetention pending`);
      // Second click while pending is ignored
      findNodes(inst.tree, n => n.type === 'button')[0].props.onClick();
      assert.equal(planCalls.length, 1, `${tag}: concurrent duplicate click blocked`);
      pendingPlan.resolve(host.vmValue({ ok: true, value: { archiveReviewCount: 3, reviewedDeleteCount: 2, protectedCount: 5, revision: 11 } }));
      await pendingPlan.promise;
    } finally {
      pendingPlan.resolve(host.vmValue({ ok: false, error: { code: 'CANCELLED' } }));
      pendingPlan = null;
    }
    await inst.waitFor(t => textOf(t).includes(shell.retentionSnapshot), 'retention preview rendered');
    const previewText = textOf(inst.tree);
    assert.ok(previewText.includes('3') && previewText.includes('2') && previewText.includes('5') && previewText.includes('11'), `${tag}: preview renders counts and revision`);
    assert.ok(previewText.includes(shell.retentionSnapshot), `${tag}: preview renders snapshot disclaimer`);

    // Cancel aborts in-flight signal and ignores late success resolution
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
      assert.equal(planCalls[1].signal.aborted, true, `${tag}: cancel aborts in-flight AbortSignal`);
      assert.ok(textOf(inst.tree).includes(shell.retentionCancelled), `${tag}: cancel shows retentionCancelled status`);
      // Late resolution after cancel must NOT overwrite cancelled status with counts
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

    // Mid-request scope change aborts signal and clears view completely (cannot leak prior profile's counts)
    pendingPlan = Promise.withResolvers();
    pendingPlan.promise.catch(() => {});
    const lateScopeDone = Promise.withResolvers();
    try {
      findNodes(inst.tree, n => n.type === 'button')[0].props.onClick();
      inst.flush();
      scope = 2;
      notify();
      inst.flush();
      assert.equal(planCalls[2].signal.aborted, true, `${tag}: selectionScope change aborts in-flight request`);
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
    await inst.waitFor(t => findNodes(t, n => n.props?.role === 'alert').length === 1, 'retention error alert');
    const alertText = findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf).join(' ');
    assert.equal(alertText, errorMessage('PROTOCOL_ERROR'), `${tag}: exception maps strictly to PROTOCOL_ERROR`);
    assert.equal(alertText.includes('SECRET_RETENTION_STACK'), false, `${tag}: exception text never reaches alert`);

    // Locking clears alert/preview and disables button
    state = 'locked';
    notify();
    inst.flush();
    assert.equal(findNodes(inst.tree, n => n.type === 'button')[0].props.disabled, true, `${tag}: lock disables plan button`);
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert'), [], `${tag}: lock clears prior alert`);
  } finally {
    host.disposeAll();
  }
});

test('PBT: SignedUpdatePanel & SignedUpdateReview inert text, zero executable links, XSS escaping, and seeded asset/predecessor matrix', () => {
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

  // 2. Seeded SignedUpdateReview: destinations and asset paths are strictly inert escaped text (ZERO <a> tags or HTML href attrs)
  for (let i = 0; i < 12; i++) {
    const freshOriginAcceptedState = i % 2 === 0;
    const predecessorDigest = i % 3 === 0 ? null : randHex(rng, 64);
    const assetCount = i % 4; // includes 0, 1, 2, 3 assets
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
    if (predecessorDigest === null) {
      assert.ok(html.includes(u.noPredecessor), `${tag} iter=${i}: null predecessor shows noPredecessor copy`);
    } else {
      assert.ok(html.includes(predecessorDigest), `${tag} iter=${i}: non-null predecessor digest rendered`);
    }
    assert.ok(html.includes(`<code class="exact"><bdi dir="ltr">${review.candidate.sourceCommit}</bdi></code>`), `${tag} iter=${i}: exact ltr bdi commit`);
  }
});

test('PBT: PrivacyStatusDetails 8-reason matrix, PrivacyStatusPanel scope/error fail-closed, and mounted PrivacyPolicySelector relaxation consent gate', async () => {
  const SEED = 0x99040001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=ui-privacy-panels`;
  const p = englishGroup('privacy');

  // 1. PrivacyStatusDetails: exhaustive 8-reason matrix x empty/populated endpoints, null/present connectionOrigin & observedAt, XSS escaping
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
    assert.ok(popHtml.includes(`<dt>${p.endpointGeneration}</dt><dd>${popDetails.generation}</dd>`), `${tag} reason=${reason}: renders generation`);
    assert.ok(popHtml.includes(`<code dir="ltr">${popDetails.endpoints[0].configuredOrigin}</code>`), `${tag} reason=${reason}: configuredOrigin in ltr code`);
    assert.equal(popHtml.includes('<script>'), false, `${tag} reason=${reason}: escapes connectionOrigin script`);
    assert.equal(popHtml.includes('<b>x</b>'), false, `${tag} reason=${reason}: escapes endpoint id markup`);
    if (connOrigin === null) {
      assert.ok(popHtml.includes(`<code dir="ltr">${p.unknown}</code>`), `${tag} reason=${reason}: null connectionOrigin renders unknown`);
    } else {
      assert.ok(popHtml.includes('&lt;script&gt;'), `${tag} reason=${reason}: non-null connectionOrigin safely escaped`);
    }
    idx++;
  }

  // 2. PrivacyStatusPanel: null ports, locked/unlocked, scope mismatch, throwing service, and collapsed endpoint disclosure
  const privNullHtml = render(PrivacyStatusPanel, { services: null, transport: null, endpoints: null });
  assert.match(privNullHtml, /<section[^>]*aria-labelledby="/, `${tag}: PrivacyStatusPanel renders named section`);
  assert.doesNotMatch(privNullHtml, /<script|javascript:|PRIVATE|SECRET/, `${tag}: PrivacyStatusPanel emits no secrets or scripts`);

  const openServices = { selectionScope: () => 5, getSnapshot: () => ({ state: 'unlocked' }) };
  const endpointPort = { subscribeInvalidation: () => () => {}, read: () => { throw new Error('SECRET_ENDPOINT_READ'); } };
  const collapsedHtml = render(PrivacyStatusPanel, {
    services: openServices,
    scope: 5,
    endpoints: { services: openServices, scope: 5, port: endpointPort },
  });
  assert.match(collapsedHtml, /aria-expanded="false" aria-controls="privacy-endpoint-details"/, `${tag}: endpoint details start collapsed`);
  assert.ok(collapsedHtml.includes(p.endpointsHidden), `${tag}: collapsed panel shows endpointsHidden`);
  assert.equal(collapsedHtml.includes('SECRET_ENDPOINT_READ'), false, `${tag}: collapsed disclosure never reads endpoints`);

  const mismatchHtml = render(PrivacyStatusPanel, { services: openServices, scope: 4 });
  assert.ok(mismatchHtml.includes(p.scopeChanged), `${tag}: scope mismatch reports scopeChanged`);

  // 3. PrivacyPolicySelector: null SSR + mounted strict -> ordinary relaxation consent gate & apply/error/retry flow
  const polNullHtml = render(PrivacyPolicySelector, { services: null, messages: POLICY_MESSAGES });
  assert.match(polNullHtml, /<select[^>]*disabled=""/, `${tag}: null policy services disables select`);
  assert.match(polNullHtml, /<button type="button" disabled="">Apply policy<\/button>/, `${tag}: null policy services disables apply button`);
  assert.equal(polNullHtml.includes(POLICY_MESSAGES.policyRetry), false, `${tag}: null policy services omits retry button`);

  const host = createHookHost(privacyPolicySelectorCode, 'PrivacyPolicyBundle');
  try {
    let mode = 'strict';
    let brokerGeneration = 1;
    let currentScope = 1;
    const setCalls = [];
    let nextRead = null;
    const port = {
      subscribe: () => () => {},
      selectionScope: () => currentScope,
      getTransportSelection: async () => host.vmValue(
        nextRead ?? { ok: true, value: { version: 1, mode, brokerGeneration, brokeredChannels: ['rpc', 'relay'] } },
      ),
      selectTransportMode: async input => {
        setCalls.push(JSON.parse(JSON.stringify(input)));
        mode = input.mode;
        brokerGeneration++;
        return host.vmValue({ ok: true, value: { version: 1, mode, brokerGeneration, brokeredChannels: ['rpc', 'relay'] } });
      },
    };
    const inst = host.mount('PrivacyPolicySelector', { services: port, scope: 1, messages: POLICY_MESSAGES });
    await inst.waitFor(t => findNodes(t, n => n.type === 'select')[0]?.props.disabled === false, 'policy selector ready');

    // Ready in strict mode: select enabled, no relaxation checkbox yet
    const select = findNodes(inst.tree, n => n.type === 'select')[0];
    assert.equal(select.props.disabled, false, `${tag}: ready selector enables select`);
    assert.deepEqual(findNodes(inst.tree, n => n.type === 'input' && n.props.type === 'checkbox'), [], `${tag}: strict->strict hides relaxation checkbox`);

    // Proposing 'ordinary' from 'strict' reveals relaxation consent checkbox and disables Apply until acknowledged!
    select.props.onChange({ currentTarget: { value: 'ordinary' } });
    await inst.waitFor(t => findNodes(t, n => n.type === 'input' && n.props.type === 'checkbox').length === 1, 'relaxation checkbox revealed');
    const consentBox = findNodes(inst.tree, n => n.type === 'input' && n.props.type === 'checkbox')[0];
    assert.ok(consentBox, `${tag}: strict -> ordinary reveals relaxation consent checkbox`);
    const applyBefore = findNodes(inst.tree, n => n.type === 'button' && textOf(n) === POLICY_MESSAGES.policyApply)[0];
    assert.equal(applyBefore.props.disabled, true, `${tag}: Apply disabled until relaxation consent checked`);

    // Checking consent enables Apply and invokes selectTransportMode({ mode: 'ordinary', expectedBrokerGeneration: 1, ordinaryConsent: true })
    consentBox.props.onChange({ currentTarget: { checked: true } });
    await inst.waitFor(t => findNodes(t, n => n.type === 'button' && textOf(n) === POLICY_MESSAGES.policyApply)[0]?.props.disabled === false, 'apply enabled after consent');
    const applyAfter = findNodes(inst.tree, n => n.type === 'button' && textOf(n) === POLICY_MESSAGES.policyApply)[0];
    assert.equal(applyAfter.props.disabled, false, `${tag}: checking consent enables Apply`);
    applyAfter.props.onClick();
    await inst.waitFor(t => textOf(t).includes(POLICY_MESSAGES.policyOrdinary) && findNodes(t, n => n.type === 'input' && n.props.type === 'checkbox').length === 0, 'ordinary mode applied');
    assert.deepEqual(setCalls, [{ mode: 'ordinary', expectedBrokerGeneration: 1, ordinaryConsent: true }], `${tag}: Apply sends exact 3-field RuntimeSelectTransportMode`);

    // CONFLICT read error displays policyChanged and exposes Retry button
    currentScope = 2;
    nextRead = { ok: false, error: { code: 'CONFLICT' } };
    inst.rerender({ services: port, scope: 2, messages: POLICY_MESSAGES });
    await inst.waitFor(t => textOf(t).includes(POLICY_MESSAGES.policyChanged), 'CONFLICT policyChanged status');
    assert.ok(textOf(inst.tree).includes(POLICY_MESSAGES.policyChanged), `${tag}: CONFLICT renders policyChanged status`);
    assert.ok(findNodes(inst.tree, n => n.type === 'button' && textOf(n) === POLICY_MESSAGES.policyRetry).length === 1, `${tag}: error phase exposes Retry button`);
  } finally {
    host.disposeAll();
  }
});

test('PBT: LockedBackup mounted selection/consent/auth-guard flow, downloadEncryptedBackup defensive copy/timer cleanup, StatusBadge WCAG glyphs, and TradeGuide invariants', async t => {
  const SEED = 0x99040002;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=ui-backup-badge-guide`;

  // 1. LockedBackup SSR escaping & initial disabled state
  let ssrSendCalls = 0;
  const profileA = randHex(rng, 32);
  const profileXss = `prof-<script>${randHex(rng, 8)}`;
  const lockedHtml = render(LockedBackup, { profiles: [profileA, profileXss], busy: false, send: async () => { ssrSendCalls++; return undefined; } });
  assert.equal(ssrSendCalls, 0, `${tag}: LockedBackup SSR invokes 0 send calls`);
  assert.ok(lockedHtml.includes(m.unchecked), `${tag}: LockedBackup renders unchecked warning`);
  assert.equal(lockedHtml.includes('<script>'), false, `${tag}: LockedBackup escapes profile IDs`);
  assert.match(lockedHtml, /<input type="checkbox" disabled=""/, `${tag}: LockedBackup disables consent checkbox until profile selected`);
  assert.match(lockedHtml, /<button disabled="">/, `${tag}: LockedBackup disables export button until profile + consent`);

  // 2. LockedBackup mounted interactive flow: consent resets on profile change & before send, refuses missing/wrong backupAuthentication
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
    // Select profile -> enables checkbox, button still disabled until consent checked
    findNodes(inst.tree, n => n.type === 'select')[0].props.onChange({ target: { value: profileA } });
    inst.flush();
    assert.equal(findNodes(inst.tree, n => n.type === 'input')[0].props.disabled, false, `${tag}: selecting valid profile enables consent checkbox`);
    assert.equal(findNodes(inst.tree, n => n.type === 'button')[0].props.disabled, true, `${tag}: export button disabled before consent`);

    // Check consent -> export enabled -> click sends exact command, clears consent immediately; wrong backupAuthentication triggers 0 downloads!
    findNodes(inst.tree, n => n.type === 'input')[0].props.onChange({ target: { checked: true } });
    inst.flush();
    assert.equal(findNodes(inst.tree, n => n.type === 'button')[0].props.disabled, false, `${tag}: consent enables export button`);
    pendingSend = Promise.withResolvers();
    pendingSend.promise.catch(() => {});
    const badAuthDone = Promise.withResolvers();
    try {
      findNodes(inst.tree, n => n.type === 'button')[0].props.onClick();
      inst.flush();
      assert.equal(findNodes(inst.tree, n => n.type === 'input')[0].props.checked, false, `${tag}: consent resets immediately on click`);
      pendingSend.promise.finally(() => badAuthDone.resolve());
      pendingSend.resolve({ ok: true, backupBytes: new Uint8Array([1, 2, 3]), backupAuthentication: 'verified' });
      await badAuthDone.promise;
    } finally {
      pendingSend.resolve(undefined);
      badAuthDone.resolve();
      pendingSend = null;
    }
    inst.flush();
    assert.deepEqual(sendLog, [{ type: 'backup.exportLocked', profileId: profileA, uncheckedAcknowledged: true }], `${tag}: sends exact backup.exportLocked command`);
    assert.equal(fakeClicks, 0, `${tag}: non-'not-checked' backupAuthentication refused without triggering download`);

    // Valid 'not-checked' response triggers download and sets m.exported notice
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
    assert.equal(textOf(findNodes(inst.tree, n => n.props?.role === 'status')[0]), m.exported, `${tag}: valid export sets m.exported notice`);

    // Changing profile clears consent and prior notice
    findNodes(inst.tree, n => n.type === 'select')[0].props.onChange({ target: { value: profileXss } });
    inst.flush();
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'status'), [], `${tag}: changing profile clears prior export notice`);
  } finally {
    host.disposeAll();
  }

  // 3. downloadEncryptedBackup: defensive copy, exact filename, link.click()+remove(), exact 999ms/1000ms revokeObjectURL, and fail-closed error copy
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
    // Zeroing caller buffer immediately after return must NOT corrupt the defensively copied Blob!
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
  } finally {
    t.mock.timers.reset();
    globalThis.document = savedDoc;
    URL.createObjectURL = savedCreate;
    URL.revokeObjectURL = savedRevoke;
  }

  // 4. StatusBadge WCAG 1.4.1: distinct aria-hidden glyph per tone + escaped label
  const expectedGlyphs = { neutral: '•', info: 'i', success: '✓', warning: '!', danger: '×' };
  for (const [tone, glyph] of Object.entries(expectedGlyphs)) {
    const label = `Status <${tone}> & ${randHex(rng, 6)}`;
    const html = render(StatusBadge, { tone, label });
    assert.ok(html.includes(`class="status-badge tone-${tone}"`), `${tag} tone=${tone}: tone class`);
    assert.ok(html.includes(`<span class="status-glyph" aria-hidden="true">${glyph}</span>`), `${tag} tone=${tone}: aria-hidden glyph`);
    assert.equal(html.includes(`<${tone}>`), false, `${tag} tone=${tone}: label angle brackets escaped`);
  }

  // 5. TradeGuide: pure teaching copy, 5 ordered steps, escrow warning, 4 safety items, disabledNote, zero interactive controls
  const g = englishGroup('guide');
  const guideHtml = render(TradeGuide, {});
  assert.match(guideHtml, /<section class="plain-section" aria-labelledby="guide-title">/, `${tag}: TradeGuide named section`);
  const stepCount = [...guideHtml.matchAll(/<li><div><strong>/g)].length;
  assert.equal(stepCount, 5, `${tag}: TradeGuide renders all 5 lifecycle steps`);
  assert.ok(guideHtml.includes(g.escrowLimits) && guideHtml.includes(g.buyerRisk) && guideHtml.includes(g.disabledNote), `${tag}: TradeGuide includes escrow limits, buyer risk, and disabledNote`);
  assert.equal([...guideHtml.matchAll(/<ul class="check-list">([\s\S]*?)<\/ul>/g)][0][1].match(/<li>/g).length, 4, `${tag}: TradeGuide renders all 4 safety checklist items`);
  assert.doesNotMatch(guideHtml, /<button|<input|<form|<select|<textarea/, `${tag}: TradeGuide has zero interactive controls`);
});
