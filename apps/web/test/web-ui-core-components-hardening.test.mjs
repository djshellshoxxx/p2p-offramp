import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { setImmediate as turn } from 'node:timers/promises';
import { build } from 'vite';

import { bundledLocaleConfiguration } from '../src/ui/locale/bundled.ts';
import { StatusBadge } from '../src/ui/design/StatusBadge.tsx';
import { StartupCompatibilityNotice } from '../src/ui/StartupCompatibilityNotice.tsx';
import { PrivacyStatusDetails } from '../src/ui/PrivacyStatusDetails.tsx';
import { ControlHelp } from '../src/ui/ControlHelp.tsx';
import { GenericAppShare } from '../src/ui/GenericAppShare.tsx';
import { probeStartupCapabilities } from '../src/compatibility/probe.ts';
import { createPrivacyViewReader } from '../../../packages/domain/index.ts';

const origDefineProperty = Object.defineProperty;
const origGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const origDeleteProperty = Reflect.deleteProperty;
const origCreate = Object.create;
const origOwnKeys = Reflect.ownKeys;
const origError = Error;
const origFnApply = Function.prototype.apply;
const origStrIncludes = String.prototype.includes;
const origStrIndexOf = String.prototype.indexOf;
const origStrSlice = String.prototype.slice;

function safePush(arr, item) {
  const d = origCreate(null);
  d.value = item; d.writable = true; d.enumerable = true; d.configurable = true;
  origDefineProperty(arr, arr.length, d);
}

function toNullDesc(desc) {
  const out = origCreate(null);
  const keys = origOwnKeys(desc);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    out[k] = desc[k];
  }
  return out;
}

function runWithPoisonsSync(entries, fn) {
  const saved = [];
  const prepared = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const prev = origGetOwnPropertyDescriptor(e[0], e[1]);
    safePush(prepared, [e[0], e[1], toNullDesc(e[2]), prev ? toNullDesc(prev) : undefined]);
  }
  try {
    for (let i = 0; i < prepared.length; i++) {
      const p = prepared[i];
      safePush(saved, [p[0], p[1], p[3]]);
      origDefineProperty(p[0], p[1], p[2]);
    }
    return fn();
  } finally {
    for (let i = saved.length - 1; i >= 0; i--) {
      const s = saved[i];
      if (s[2]) origDefineProperty(s[0], s[1], s[2]);
      else origDeleteProperty(s[0], s[1]);
    }
  }
}

function immediateCallerFrame(stack) {
  let pos = origStrIndexOf.call(stack, '\n');
  if (pos < 0) return '';
  pos = origStrIndexOf.call(stack, '\n', pos + 1);
  if (pos < 0) return '';
  const end = origStrIndexOf.call(stack, '\n', pos + 1);
  return end < 0 ? origStrSlice.call(stack, pos + 1) : origStrSlice.call(stack, pos + 1, end);
}

const setterPoison = (counter, name) => ({
  configurable: true,
  get() { counter.hits++; safePush(counter.log, `get:${name}`); return 'POISON'; },
  set() { counter.hits++; safePush(counter.log, `set:${name}`); },
});

const methodPoison = (counter, name) => ({
  configurable: true,
  writable: true,
  value() { counter.hits++; safePush(counter.log, `call:${name}`); throw new origError(`poison:${name}`); },
});

const scopedMethodPoison = (counter, name, origFn, targetFragment) => ({
  configurable: true,
  writable: true,
  value(...args) {
    const caller = immediateCallerFrame(new origError().stack ?? '');
    if (origStrIncludes.call(caller, targetFragment)) {
      counter.hits++;
      safePush(counter.log, `call:${name}`);
      throw new origError(`poison:${name}`);
    }
    return origFnApply.call(origFn, this, args);
  },
});

const ALL_REQ = ['secure-context', 'webcrypto', 'bounded-worker', 'indexeddb', 'file-import', 'file-export'];
const ALL_OPT = ['camera', 'share', 'clipboard'];
const fullPorts = () => Object.fromEntries([...ALL_REQ, ...ALL_OPT].map(k => [k, () => true]));

// ============================================================================
// 1. apps/web/src/ui/locale/bundled.ts
// ============================================================================

test('bundled locale preferences: null-proto config, resists Object.prototype.{window,localStorage,getItem,setItem}, and browser WebIDL null/throw fail-closed', async () => {
  assert.equal(Object.getPrototypeOf(bundledLocaleConfiguration), null);
  assert.equal(Object.getPrototypeOf(bundledLocaleConfiguration.preferences), null);
  assert.equal(bundledLocaleConfiguration.developmentFixtures, false);
  assert.equal(bundledLocaleConfiguration.fixtures.length, 0);

  // Without window, Object.prototype.window must be ignored
  const cProto = { hits: 0, log: [] };
  const absentRes = runWithPoisonsSync([
    [Object.prototype, 'window', {
      configurable: true,
      get() { cProto.hits++; safePush(cProto.log, 'get:Object.prototype.window'); return { localStorage: { getItem() { cProto.hits++; return 'evil'; }, setItem() { cProto.hits++; } } }; },
    }],
  ], () => {
    const r = bundledLocaleConfiguration.preferences.read();
    bundledLocaleConfiguration.preferences.write('en');
    return r;
  });
  assert.equal(absentRes, null);
  assert.equal(cProto.hits, 0, `unexpected hits: ${cProto.log.join(', ')}`);

  // With synthetic window, resists Object.prototype.localStorage/getItem/setItem
  const backing = new Map();
  const fakeWin = {
    localStorage: {
      getItem(k) { return backing.has(k) ? backing.get(k) : null; },
      setItem(k, v) { backing.set(k, String(v)); },
    },
  };
  const cSyn = { hits: 0, log: [] };
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: fakeWin });
  try {
    const got = runWithPoisonsSync([
      [Object.prototype, 'localStorage', setterPoison(cSyn, 'Object.prototype.localStorage')],
      [Object.prototype, 'getItem', methodPoison(cSyn, 'Object.prototype.getItem')],
      [Object.prototype, 'setItem', methodPoison(cSyn, 'Object.prototype.setItem')],
    ], () => {
      bundledLocaleConfiguration.preferences.write('en');
      return bundledLocaleConfiguration.preferences.read();
    });
    assert.equal(got, 'en');
    assert.equal(cSyn.hits, 0, `unexpected hits: ${cSyn.log.join(', ')}`);
  } finally {
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else Reflect.deleteProperty(globalThis, 'window');
  }

  // Simulated browser WebIDL Window + Storage: must not fall through to own window.localStorage on null/throw
  const validStores = new WeakSet();
  const realMap = new Map();
  class FakeStorage {
    constructor() { validStores.add(this); }
    getItem(k) { if (!validStores.has(this)) throw new TypeError('Illegal invocation'); return realMap.has(k) ? realMap.get(k) : null; }
    setItem(k, v) { if (!validStores.has(this)) throw new TypeError('Illegal invocation'); realMap.set(k, String(v)); }
  }
  const realStorage = new FakeStorage();
  let mode = 'ok';
  class FakeWindow {}
  Object.defineProperty(FakeWindow.prototype, 'localStorage', {
    configurable: true,
    get() {
      if (mode === 'null') return null;
      if (mode === 'throw') throw new Error('SecurityError');
      return realStorage;
    },
  });
  const fakeBrowserWin = new FakeWindow();
  const prevWin2 = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevWindowCtor = Object.getOwnPropertyDescriptor(globalThis, 'Window');
  const prevStorageCtor = Object.getOwnPropertyDescriptor(globalThis, 'Storage');
  Object.defineProperty(globalThis, 'Window', { configurable: true, writable: true, value: FakeWindow });
  Object.defineProperty(globalThis, 'Storage', { configurable: true, writable: true, value: FakeStorage });
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: fakeBrowserWin });
  try {
    const mod = await import('../src/ui/locale/bundled.ts?browser-webidl=1');
    let decoyHits = 0;
    const decoy = { getItem() { decoyHits++; return 'evil'; }, setItem() { decoyHits++; } };
    Object.defineProperty(fakeBrowserWin, 'localStorage', { configurable: true, writable: true, value: decoy });
    Object.defineProperty(FakeWindow.prototype, 'localStorage', { configurable: true, get() { decoyHits++; return decoy; } });
    FakeStorage.prototype.getItem = () => { decoyHits++; return 'evil'; };
    FakeStorage.prototype.setItem = () => { decoyHits++; };

    mod.bundledLocaleConfiguration.preferences.write('en');
    assert.equal(mod.bundledLocaleConfiguration.preferences.read(), 'en');
    assert.equal(decoyHits, 0);

    mode = 'null';
    assert.throws(() => mod.bundledLocaleConfiguration.preferences.read(), TypeError);
    assert.throws(() => mod.bundledLocaleConfiguration.preferences.write('en'), TypeError);
    assert.equal(decoyHits, 0);

    mode = 'throw';
    assert.throws(() => mod.bundledLocaleConfiguration.preferences.read(), TypeError);
    assert.equal(decoyHits, 0);
  } finally {
    if (prevWin2) Object.defineProperty(globalThis, 'window', prevWin2); else Reflect.deleteProperty(globalThis, 'window');
    if (prevWindowCtor) Object.defineProperty(globalThis, 'Window', prevWindowCtor); else Reflect.deleteProperty(globalThis, 'Window');
    if (prevStorageCtor) Object.defineProperty(globalThis, 'Storage', prevStorageCtor); else Reflect.deleteProperty(globalThis, 'Storage');
  }
});

// ============================================================================
// 2. apps/web/src/ui/design/StatusBadge.tsx
// ============================================================================

test('StatusBadge: rejects prototype-inherited and unknown tones cleanly without reading Object.prototype', () => {
  const c = { hits: 0, log: [] };
  const htmls = runWithPoisonsSync([
    [Object.prototype, 'poisonTone', setterPoison(c, 'Object.prototype.poisonTone')],
  ], () => ({
    ok: renderToStaticMarkup(createElement(StatusBadge, { tone: 'success', label: 'Ready' })),
    proto: renderToStaticMarkup(createElement(StatusBadge, { tone: 'toString', label: 'Fallback' })),
    poisoned: renderToStaticMarkup(createElement(StatusBadge, { tone: 'poisonTone', label: 'Fallback2' })),
  }));
  assert.match(htmls.ok, /tone-success/);
  assert.match(htmls.ok, /✓/);
  assert.match(htmls.proto, /tone-neutral/);
  assert.doesNotMatch(htmls.proto, /tone-toString|function/);
  assert.match(htmls.poisoned, /tone-neutral/);
  assert.doesNotMatch(htmls.poisoned, /POISON|tone-poisonTone/);
  assert.equal(c.hits, 0, `unexpected hits: ${c.log.join(', ')}`);
});

// ============================================================================
// 3. apps/web/src/ui/StartupCompatibilityNotice.tsx
// ============================================================================

test('StartupCompatibilityNotice: resists Array.map/join and Object.prototype label poisons', () => {
  const snap = probeStartupCapabilities({ ...fullPorts(), webcrypto: () => false, 'file-export': () => false });
  const c = { hits: 0, log: [] };
  const target = 'apps/web/src/ui/StartupCompatibilityNotice.tsx';
  const html = runWithPoisonsSync([
    [Array.prototype, 'map', scopedMethodPoison(c, 'Array.prototype.map', Array.prototype.map, target)],
    [Array.prototype, 'join', scopedMethodPoison(c, 'Array.prototype.join', Array.prototype.join, target)],
    [Object.prototype, 'webcrypto', setterPoison(c, 'Object.prototype.webcrypto')],
    [Object.prototype, 'file-export', setterPoison(c, 'Object.prototype.file-export')],
  ], () => renderToStaticMarkup(createElement(StartupCompatibilityNotice, { snapshot: snap, runtimeUnavailable: true })));
  assert.match(html, /Read-only browser mode/);
  assert.match(html, /browser encryption/);
  assert.match(html, /encrypted file download/);
  assert.equal(c.hits, 0, `unexpected hits: ${c.log.join(', ')}`);
});

// ============================================================================
// 4. apps/web/src/ui/PrivacyStatusDetails.tsx
// ============================================================================

test('PrivacyStatusDetails: resists Array.map, Object.prototype reason/channel/milliseconds/index poisons, and unknown reason/channel keys', () => {
  const reader = createPrivacyViewReader({
    monotonicNow: () => 100,
    endpoints: {
      generation: 2,
      read: () => ({
        version: 1, generation: 2, observedAt: 100, expiresAt: 200,
        endpoints: [{ channel: 'rpc', id: 'node-a', configuredUrl: 'https://rpc.example/', connectionUrl: null }],
      }),
    },
  });
  const res = reader.buildPrivacyView(null);
  assert.equal(res.ok, true);
  const c = { hits: 0, log: [] };
  const target = 'apps/web/src/ui/PrivacyStatusDetails.tsx';
  const out = runWithPoisonsSync([
    [Array.prototype, 'map', scopedMethodPoison(c, 'Array.prototype.map', Array.prototype.map, target)],
    [Object.prototype, 'milliseconds', setterPoison(c, 'Object.prototype.milliseconds')],
    [Object.prototype, 'observed', setterPoison(c, 'Object.prototype.observed')],
    [Object.prototype, 'rpc', setterPoison(c, 'Object.prototype.rpc')],
    [Object.prototype, 'poisonReason', setterPoison(c, 'Object.prototype.poisonReason')],
    [Object.prototype, 'poisonChan', setterPoison(c, 'Object.prototype.poisonChan')],
  ], () => ({
    valid: renderToStaticMarkup(createElement(PrivacyStatusDetails, { details: res.value.endpointDetails })),
    badReason: renderToStaticMarkup(createElement(PrivacyStatusDetails, {
      details: { ...res.value.endpointDetails, reason: 'poisonReason', endpoints: [] },
    })),
    protoReason: renderToStaticMarkup(createElement(PrivacyStatusDetails, {
      details: { ...res.value.endpointDetails, reason: 'toString', endpoints: [] },
    })),
    badChan: renderToStaticMarkup(createElement(PrivacyStatusDetails, {
      details: {
        ...res.value.endpointDetails,
        endpoints: [{ channel: 'poisonChan', id: 'x', configuredOrigin: 'https://x.example', connectionOrigin: null }],
      },
    })),
  }));
  assert.match(out.valid, /https:\/\/rpc\.example/);
  assert.doesNotMatch(out.badReason, /POISON/);
  assert.doesNotMatch(out.protoReason, /function toString/);
  assert.doesNotMatch(out.badChan, /POISON/);
  assert.equal(c.hits, 0, `unexpected hits: ${c.log.join(', ')}`);
});

// ============================================================================
// 5. apps/web/src/ui/ControlHelp.tsx
// ============================================================================

test('ControlHelp: resists Object.prototype.control poison during SSR and ignores non-string controlId', () => {
  const c = { hits: 0, log: [] };
  const out = runWithPoisonsSync([
    [Object.prototype, 'control', setterPoison(c, 'Object.prototype.control')],
  ], () => ({
    valid: renderToStaticMarkup(createElement(ControlHelp, { controlId: 'unlock-passphrase', label: 'Passphrase' })),
    bad: renderToStaticMarkup(createElement(ControlHelp, { controlId: 'toString', label: 'Bad' })),
    nonStr: renderToStaticMarkup(createElement(ControlHelp, { controlId: null, label: 'Bad' })),
  }));
  assert.match(out.valid, /unlock-passphrase-help-trigger/);
  assert.equal(out.bad, '');
  assert.equal(out.nonStr, '');
  assert.equal(c.hits, 0, `unexpected hits: ${c.log.join(', ')}`);
});

// ============================================================================
// 6. apps/web/src/ui/GenericAppShare.tsx (hostile thenable + Set/Array poisons in VM)
// ============================================================================

const localPath = p => fileURLToPath(new URL(p, import.meta.url));
const shareEntry = localPath('./generic-app-share-hardening-entry.ts');
const shareBundle = await build({
  configFile: false,
  logLevel: 'silent',
  plugins: [{
    name: 'generic-share-hardening-fixture',
    enforce: 'pre',
    resolveId(id) {
      if (id === shareEntry) return '\0generic-share-hardening';
      if (id === 'react' || id === 'react/jsx-runtime') return '\0generic-share-hardening-' + id;
    },
    load(id) {
      if (id === '\0generic-share-hardening') return `
        export { GenericAppShare } from ${JSON.stringify(localPath('../src/ui/GenericAppShare.tsx'))};
        export { ControlHelp } from ${JSON.stringify(localPath('../src/ui/ControlHelp.tsx'))};
        export { useScreenCounts } from ${JSON.stringify(localPath('../src/ui/use-screen-counts.ts'))};`;
      if (id === '\0generic-share-hardening-react') return ['useEffect', 'useLayoutEffect', 'useMemo', 'useRef', 'useState', 'useSyncExternalStore']
        .map(name => `export const ${name} = (...args) => globalThis.hooks.${name}(...args);`).join('\n');
      if (id === '\0generic-share-hardening-react/jsx-runtime') return `
        export const Fragment = 'fragment'; export const jsx = (type, props) => ({ type, props }); export const jsxs = jsx;`;
      if (id === localPath('../src/ui/locale/bundled.ts')) return `
        export const bundledLocaleConfiguration = { developmentFixtures: false, fixtures: [] };`;
    },
  }],
  build: { write: false, minify: false, lib: { entry: shareEntry, formats: ['iife'], name: 'hardeningBundle' } },
});
const shareCompiled = (Array.isArray(shareBundle) ? shareBundle[0].output : shareBundle.output)[0].code;

test('GenericAppShare: resists Set/Array.iterator/Promise.then poisons and blocks hostile custom thenables from stranding clipboardPending', async () => {
  let thenableHits = 0;
  const fakeThenable = { then(ok) { thenableHits++; ok(); } };
  let returnHostile = true;
  const states = [], refs = [], memos = [], effects = [];
  let stateAt = 0, refAt = 0, memoAt = 0, effectAt = 0, dirty = true, root;
  const same = (a, b) => a && a.length === b.length && b.every((v, i) => Object.is(v, a[i]));
  const effect = (cb, deps) => {
    const at = effectAt++, prev = effects[at];
    if (!prev || !same(prev.deps, deps)) effects[at] = { cb, deps, pending: true, stop: prev?.stop };
  };
  const hooks = {
    useState(init) { const at = stateAt++; if (!(at in states)) states[at] = typeof init === 'function' ? init() : init;
      return [states[at], v => { const n = typeof v === 'function' ? v(states[at]) : v; if (!Object.is(n, states[at])) { states[at] = n; dirty = true; } }]; },
    useRef(init) { const at = refAt++; return refs[at] ??= { current: init }; },
    useMemo(fn, deps) { const at = memoAt++; if (!memos[at] || !same(memos[at].deps, deps)) memos[at] = { deps, value: fn() }; return memos[at].value; },
    useEffect: effect,
    useLayoutEffect: effect,
    useSyncExternalStore(sub, read) { effect(() => sub(() => { dirty = true; }), [sub]); return read(); },
  };
  const env = {
    hooks,
    navigator: {
      clipboard: {
        writeText() { return returnHostile ? fakeThenable : Promise.resolve(); },
      },
    },
  };
  runInNewContext(shareCompiled, env);
  const { GenericAppShare: ShareComp } = env.hardeningBundle;

  // Poison Set.prototype.{add,delete,has,values} and Array.prototype[Symbol.iterator] INSIDE the VM realm!
  const poisonResult = runInNewContext(`(() => {
    let hits = 0;
    const origSetAdd = Set.prototype.add;
    Set.prototype.add = function() { hits++; throw new Error('poison Set.add'); };
    Set.prototype.delete = function() { hits++; throw new Error('poison Set.delete'); };
    Set.prototype.has = function() { hits++; throw new Error('poison Set.has'); };
    Set.prototype.values = function() { hits++; throw new Error('poison Set.values'); };
    Set.prototype[Symbol.iterator] = function() { hits++; throw new Error('poison Set.iter'); };
    Promise.prototype.then = function() { hits++; throw new Error('poison Promise.then'); };
    return { getHits: () => hits };
  })()`, env);

  const findBtn = node => {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) { for (let i = 0; i < node.length; i++) { const f = findBtn(node[i]); if (f) return f; } return null; }
    if (node.type === 'button') return node;
    return findBtn(node.props?.children);
  };
  const render = () => {
    for (let i = 0; dirty && i < 10; i++) {
      dirty = false; stateAt = refAt = memoAt = effectAt = 0;
      root = ShareComp({ appLink: 'https://app.example/' });
      for (const e of effects) if (e.pending) { e.pending = false; e.stop?.(); e.stop = e.cb(); }
    }
    return root;
  };
  render();
  const btn = findBtn(root);
  assert.ok(btn);
  btn.props.onClick();
  await turn();
  render();
  // Custom thenable must NEVER be invoked, and clipboardPending must be released (not stranded!)
  assert.equal(thenableHits, 0);
  assert.equal(findBtn(root).props.disabled, false);

  // Subsequent valid writeText resolves cleanly even with Promise.prototype.then & Set.prototype poisoned
  returnHostile = false;
  findBtn(root).props.onClick();
  await turn();
  render();
  assert.equal(findBtn(root).props.disabled, false);
  assert.equal(poisonResult.getHits(), 0);
  for (const e of effects) e.stop?.();
});

// ============================================================================
// 7. apps/web/src/ui/use-screen-counts.ts
// ============================================================================

test('useScreenCounts: captures WebIDL EventTarget/Document/PageTransitionEvent intrinsics and retires cleanly even when removeEventListener throws', () => {
  const states = [], effects = [];
  let stateAt = 0, effectAt = 0, dirty = true;
  const same = (a, b) => a && a.length === b.length && b.every((v, i) => Object.is(v, a[i]));
  const effect = (cb, deps) => {
    const at = effectAt++, prev = effects[at];
    if (!prev || !same(prev.deps, deps)) effects[at] = { cb, deps, pending: true, stop: prev?.stop };
  };
  const hooks = {
    useState(init) { const at = stateAt++; if (!(at in states)) states[at] = typeof init === 'function' ? init() : init;
      return [states[at], v => { const n = typeof v === 'function' ? v(states[at]) : v; if (!Object.is(n, states[at])) { states[at] = n; dirty = true; } }]; },
    useLayoutEffect: effect,
  };

  let vis = 'visible';
  let throwOnRemove = false;
  class FakeEventTarget {
    constructor() { this._map = new Map(); }
    addEventListener(type, fn) { this._map.set(type, fn); }
    removeEventListener(type, fn) {
      if (throwOnRemove) throw new Error('remove-boom');
      if (this._map.get(type) === fn) this._map.delete(type);
    }
  }
  class FakeWindow extends FakeEventTarget {}
  class FakeDocument extends FakeEventTarget {}
  Object.defineProperty(FakeDocument.prototype, 'visibilityState', { configurable: true, get() { return vis; } });
  class FakePageTransitionEvent {
    constructor(p) { this._p = p; }
  }
  Object.defineProperty(FakePageTransitionEvent.prototype, 'persisted', { configurable: true, get() { return this._p; } });

  const win = new FakeWindow();
  const doc = new FakeDocument();
  const env = {
    hooks,
    EventTarget: FakeEventTarget,
    Window: FakeWindow,
    Document: FakeDocument,
    PageTransitionEvent: FakePageTransitionEvent,
    window: win,
    document: doc,
  };
  runInNewContext(shareCompiled, env);

  // Tamper prototypes AFTER module load; captured intrinsics must still be used
  let tamperHits = 0;
  FakeEventTarget.prototype.addEventListener = () => { tamperHits++; throw new Error('tampered add'); };
  FakeEventTarget.prototype.removeEventListener = () => { tamperHits++; throw new Error('tampered remove'); };
  Object.defineProperty(FakeDocument.prototype, 'visibilityState', { configurable: true, get() { tamperHits++; return 'hidden'; } });
  Object.defineProperty(FakePageTransitionEvent.prototype, 'persisted', { configurable: true, get() { tamperHits++; return false; } });

  const { useScreenCounts: useCounts } = env.hardeningBundle;
  let ctrl;
  const render = (cat = 'home') => {
    for (let i = 0; dirty && i < 10; i++) {
      dirty = false; stateAt = effectAt = 0;
      ctrl = useCounts({}, 1, cat);
      for (const e of effects) if (e.pending) { e.pending = false; e.stop?.(); e.stop = e.cb(); }
    }
    return ctrl;
  };
  render('home');
  assert.equal(win._map.has('pagehide'), true);
  assert.equal(win._map.has('pageshow'), true);
  assert.equal(doc._map.has('visibilitychange'), true);
  assert.equal(tamperHits, 0);

  // Dispatch persisted pageshow using a genuine FakePageTransitionEvent
  win._map.get('pageshow')(new FakePageTransitionEvent(true));
  assert.equal(ctrl.getSnapshot().retired, true);
  assert.equal(tamperHits, 0);

  // Re-render creates fresh non-retired session; then test unmount cleanup even when removeEventListener throws
  render('home');
  assert.equal(ctrl.getSnapshot().retired, false);
  throwOnRemove = true;
  for (const e of effects) {
    try { e.stop?.(); } catch { /* ignore */ }
  }
  assert.equal(ctrl.getSnapshot().retired, true);
  assert.equal(tamperHits, 0);
});

test('GenericAppShare: captures browser WebIDL Navigator/Clipboard/HTMLInputElement, rejects non-Promises, and blocks null-getter fallthrough', async () => {
  const states = [], refs = [], memos = [], effects = [];
  let stateAt = 0, refAt = 0, memoAt = 0, effectAt = 0, dirty = true, root;
  const same = (a, b) => a && a.length === b.length && b.every((v, i) => Object.is(v, a[i]));
  const effect = (cb, deps) => {
    const at = effectAt++, prev = effects[at];
    if (!prev || !same(prev.deps, deps)) effects[at] = { cb, deps, pending: true, stop: prev?.stop };
  };
  const hooks = {
    useState(init) { const at = stateAt++; if (!(at in states)) states[at] = typeof init === 'function' ? init() : init;
      return [states[at], v => { const n = typeof v === 'function' ? v(states[at]) : v; if (!Object.is(n, states[at])) { states[at] = n; dirty = true; } }]; },
    useRef(init) { const at = refAt++; return refs[at] ??= { current: init }; },
    useMemo(fn, deps) { const at = memoAt++; if (!memos[at] || !same(memos[at].deps, deps)) memos[at] = { deps, value: fn() }; return memos[at].value; },
    useEffect: effect,
    useLayoutEffect: effect,
    useSyncExternalStore(sub, read) { effect(() => sub(() => { dirty = true; }), [sub]); return read(); },
  };

  const written = [];
  let clipMode = 'ok';
  let selectCalls = 0;
  class FakeWindow {}
  class FakeClipboard {
    writeText(val) {
      written.push(val);
      if (clipMode === 'non-promise') return { ok: true };
      return Promise.resolve();
    }
  }
  const realClip = new FakeClipboard();
  class FakeNavigator {}
  Object.defineProperty(FakeNavigator.prototype, 'clipboard', {
    configurable: true,
    get() { return clipMode === 'null' ? null : realClip; },
  });
  class FakeHTMLInputElement {
    select() { selectCalls++; }
  }
  const nav = new FakeNavigator();
  const env = {
    hooks,
    Window: FakeWindow,
    Navigator: FakeNavigator,
    Clipboard: FakeClipboard,
    HTMLInputElement: FakeHTMLInputElement,
    window: new FakeWindow(),
    navigator: nav,
  };
  runInNewContext(shareCompiled, env);

  // Tamper own navigator.clipboard, Navigator.prototype.clipboard, Clipboard.prototype.writeText, HTMLInputElement.prototype.select AFTER load
  let tamperHits = 0;
  const decoyClip = { writeText() { tamperHits++; return Promise.resolve(); } };
  Object.defineProperty(nav, 'clipboard', { configurable: true, writable: true, value: decoyClip });
  Object.defineProperty(FakeNavigator.prototype, 'clipboard', { configurable: true, get() { tamperHits++; return decoyClip; } });
  FakeClipboard.prototype.writeText = () => { tamperHits++; return Promise.resolve(); };
  FakeHTMLInputElement.prototype.select = () => { tamperHits++; };

  const { GenericAppShare: ShareComp } = env.hardeningBundle;
  const findNode = (node, pred) => {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) { for (let i = 0; i < node.length; i++) { const f = findNode(node[i], pred); if (f) return f; } return null; }
    if (pred(node)) return node;
    return findNode(node.props?.children, pred);
  };
  const render = () => {
    for (let i = 0; dirty && i < 10; i++) {
      dirty = false; stateAt = refAt = memoAt = effectAt = 0;
      root = ShareComp({ appLink: 'https://app.example/x/' });
      for (const e of effects) if (e.pending) { e.pending = false; e.stop?.(); e.stop = e.cb(); }
    }
    return root;
  };
  render();
  // Test input focus select uses captured HTMLInputElement.prototype.select
  const inp = findNode(root, n => n.type === 'input');
  inp.props.onFocus({ currentTarget: new FakeHTMLInputElement() });
  assert.equal(selectCalls, 1);
  assert.equal(tamperHits, 0);

  // Normal click uses captured Navigator.prototype.clipboard and Clipboard.prototype.writeText
  findNode(root, n => n.type === 'button').props.onClick();
  await turn();
  render();
  assert.deepEqual(written, ['https://app.example/x/']);
  assert.equal(tamperHits, 0);

  // Null return from native clipboard getter must NOT fall through to own nav.clipboard
  clipMode = 'null';
  findNode(root, n => n.type === 'button').props.onClick();
  await turn();
  render();
  assert.equal(findNode(root, n => n.type === 'button').props.disabled, false);
  assert.equal(tamperHits, 0);

  // Non-Promise return from writeText must fail closed to manual fallback (never copied)
  clipMode = 'non-promise';
  findNode(root, n => n.type === 'button').props.onClick();
  await turn();
  render();
  assert.equal(findNode(root, n => n.type === 'button').props.disabled, false);
  const statusNode = findNode(root, n => n.props?.role === 'status');
  assert.match(String(statusNode.props.children), /Copying is unavailable/);
  assert.equal(tamperHits, 0);
  for (const e of effects) e.stop?.();
});

test('ControlHelp: captures WebIDL EventTarget/Document/Node/KeyboardEvent/Event/HTMLElement intrinsics for Escape dismissal', () => {
  const states = [], refs = [], effects = [];
  let stateAt = 0, refAt = 0, effectAt = 0, dirty = true, root;
  const same = (a, b) => a && a.length === b.length && b.every((v, i) => Object.is(v, a[i]));
  const effect = (cb, deps) => {
    const at = effectAt++, prev = effects[at];
    if (!prev || !same(prev.deps, deps)) effects[at] = { cb, deps, pending: true, stop: prev?.stop };
  };
  const hooks = {
    useState(init) { const at = stateAt++; if (!(at in states)) states[at] = typeof init === 'function' ? init() : init;
      return [states[at], v => { const n = typeof v === 'function' ? v(states[at]) : v; if (!Object.is(n, states[at])) { states[at] = n; dirty = true; } }]; },
    useRef(init) { const at = refAt++; return refs[at] ??= { current: init }; },
    useEffect: effect,
  };

  let prevented = 0, stopped = 0, focused = 0;
  class FakeEventTarget {
    constructor() { this._listeners = new Map(); }
    addEventListener(type, fn, cap) { this._listeners.set(`${type}:${!!cap}`, fn); }
    removeEventListener(type, fn, cap) { if (this._listeners.get(`${type}:${!!cap}`) === fn) this._listeners.delete(`${type}:${!!cap}`); }
  }
  class FakeWindow extends FakeEventTarget {}
  class FakeNode extends FakeEventTarget {
    constructor() { super(); this._children = new Set(); }
    contains(other) { return other === this || this._children.has(other); }
  }
  class FakeHTMLElement extends FakeNode {
    focus() { focused++; }
  }
  class FakeDocument extends FakeNode {
    constructor() { super(); this._active = null; }
  }
  Object.defineProperty(FakeDocument.prototype, 'activeElement', { configurable: true, get() { return this._active; } });
  class FakeEvent {
    preventDefault() { prevented++; }
    stopPropagation() { stopped++; }
  }
  class FakeKeyboardEvent extends FakeEvent {
    constructor(k) { super(); this._key = k; }
  }
  Object.defineProperty(FakeKeyboardEvent.prototype, 'key', { configurable: true, get() { return this._key; } });

  const doc = new FakeDocument();
  const wrapperEl = new FakeHTMLElement();
  const triggerEl = new FakeHTMLElement();
  wrapperEl._children.add(triggerEl);
  doc._active = triggerEl;

  const env = {
    hooks,
    Window: FakeWindow,
    EventTarget: FakeEventTarget,
    Node: FakeNode,
    HTMLElement: FakeHTMLElement,
    Document: FakeDocument,
    Event: FakeEvent,
    KeyboardEvent: FakeKeyboardEvent,
    window: new FakeWindow(),
    document: doc,
  };
  runInNewContext(shareCompiled, env);

  // Tamper ALL WebIDL prototypes after module load
  let tamperHits = 0;
  FakeEventTarget.prototype.addEventListener = () => { tamperHits++; throw new Error('tamper add'); };
  FakeEventTarget.prototype.removeEventListener = () => { tamperHits++; throw new Error('tamper remove'); };
  FakeNode.prototype.contains = () => { tamperHits++; return false; };
  FakeHTMLElement.prototype.focus = () => { tamperHits++; };
  Object.defineProperty(FakeDocument.prototype, 'activeElement', { configurable: true, get() { tamperHits++; return null; } });
  FakeEvent.prototype.preventDefault = () => { tamperHits++; };
  FakeEvent.prototype.stopPropagation = () => { tamperHits++; };
  Object.defineProperty(FakeKeyboardEvent.prototype, 'key', { configurable: true, get() { tamperHits++; return 'Enter'; } });

  const { ControlHelp: HelpComp } = env.hardeningBundle;
  const render = () => {
    for (let i = 0; dirty && i < 10; i++) {
      dirty = false; stateAt = refAt = effectAt = 0;
      root = HelpComp({ controlId: 'unlock-passphrase', label: 'Passphrase' });
      // Wire wrapper and trigger refs
      if (refs[0]) refs[0].current = wrapperEl;
      if (refs[1]) refs[1].current = triggerEl;
      for (const e of effects) if (e.pending) { e.pending = false; e.stop?.(); e.stop = e.cb(); }
    }
    return root;
  };
  render();
  // Open tooltip via trigger click
  const btn = root.props.children[0];
  btn.props.onClick();
  render();
  assert.equal(doc._listeners.has('keydown:true'), true);
  assert.equal(tamperHits, 0);

  // Fire Escape keydown -> must close, preventDefault, stopPropagation, focus trigger, and remove listener
  doc._listeners.get('keydown:true')(new FakeKeyboardEvent('Escape'));
  render();
  assert.equal(prevented, 1);
  assert.equal(stopped, 1);
  assert.equal(focused, 1);
  assert.equal(doc._listeners.has('keydown:true'), false);
  assert.equal(tamperHits, 0);
  for (const e of effects) e.stop?.();
});
