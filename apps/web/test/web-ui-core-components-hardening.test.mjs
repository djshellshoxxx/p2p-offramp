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
import { probeStartupCapabilities } from '../src/compatibility/probe.ts';
import { createPrivacyViewReader } from '../../../packages/domain/index.ts';
import { englishGroup } from '../src/ui/locale/en.ts';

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

test('bundled locale preferences: null-proto config, rejects non-string writes, resists Object.prototype poisons, and supports both Window.prototype and [Global=Window] own getters', async () => {
  assert.equal(Object.getPrototypeOf(bundledLocaleConfiguration), null);
  assert.equal(Object.getPrototypeOf(bundledLocaleConfiguration.preferences), null);
  assert.equal(bundledLocaleConfiguration.developmentFixtures, false);
  assert.equal(bundledLocaleConfiguration.fixtures.length, 0);

  // Non-string write must always throw TypeError
  assert.throws(() => bundledLocaleConfiguration.preferences.write(123), TypeError);
  assert.throws(() => bundledLocaleConfiguration.preferences.write(Symbol('x')), TypeError);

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

  // Synthetic window (both data property and own getter) resists Object.prototype poisons
  const backing = new Map();
  const fakeStore = {
    getItem(k) { return backing.has(k) ? backing.get(k) : null; },
    setItem(k, v) { backing.set(k, String(v)); },
  };
  const fakeWin = {};
  Object.defineProperty(fakeWin, 'localStorage', { configurable: true, get() { return fakeStore; } });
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

  // Simulated browser WebIDL: BOTH Window.prototype.localStorage AND [Global=Window] own getter on window
  for (const kind of ['proto-getter', 'global-own-getter']) {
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
    const fakeBrowserWin = new FakeWindow();
    const getterDesc = {
      configurable: true,
      get() {
        if (mode === 'null') return null;
        if (mode === 'throw') throw new Error('SecurityError');
        return realStorage;
      },
    };
    if (kind === 'proto-getter') Object.defineProperty(FakeWindow.prototype, 'localStorage', getterDesc);
    else Object.defineProperty(fakeBrowserWin, 'localStorage', getterDesc);

    const prevWin2 = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const prevWindowCtor = Object.getOwnPropertyDescriptor(globalThis, 'Window');
    const prevStorageCtor = Object.getOwnPropertyDescriptor(globalThis, 'Storage');
    Object.defineProperty(globalThis, 'Window', { configurable: true, writable: true, value: FakeWindow });
    Object.defineProperty(globalThis, 'Storage', { configurable: true, writable: true, value: FakeStorage });
    Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: fakeBrowserWin });
    try {
      const mod = await import(`../src/ui/locale/bundled.ts?browser-webidl=${kind}`);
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
  }
});

// ============================================================================
// 2. apps/web/src/ui/design/StatusBadge.tsx
// ============================================================================

test('StatusBadge: rejects prototype-inherited, Symbol, and coercing tones cleanly without reading Object.prototype', () => {
  const c = { hits: 0, log: [] };
  let coerced = 0;
  const evilTone = { toString() { coerced++; return 'danger'; } };
  const htmls = runWithPoisonsSync([
    [Object.prototype, 'poisonTone', setterPoison(c, 'Object.prototype.poisonTone')],
  ], () => ({
    ok: renderToStaticMarkup(createElement(StatusBadge, { tone: 'success', label: 'Ready' })),
    proto: renderToStaticMarkup(createElement(StatusBadge, { tone: 'toString', label: 'Fallback' })),
    poisoned: renderToStaticMarkup(createElement(StatusBadge, { tone: 'poisonTone', label: 'Fallback2' })),
    sym: renderToStaticMarkup(createElement(StatusBadge, { tone: Symbol('x'), label: 'Fallback3' })),
    obj: renderToStaticMarkup(createElement(StatusBadge, { tone: evilTone, label: 'Fallback4' })),
  }));
  assert.match(htmls.ok, /tone-success/);
  assert.match(htmls.ok, /✓/);
  for (const h of [htmls.proto, htmls.poisoned, htmls.sym, htmls.obj]) {
    assert.match(h, /tone-neutral/);
    assert.doesNotMatch(h, /POISON|tone-toString|tone-danger|function/);
  }
  assert.equal(coerced, 0);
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

test('PrivacyStatusDetails: resists Array.map, Object.prototype[0] (dense & sparse), TOCTOU flip-flop getters, Symbol/object coercions, and malformed observedAt', () => {
  const p = englishGroup('privacy');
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

  let coerced = 0;
  const evilObj = { toString() { coerced++; return 'COERCED'; } };
  let reasonReads = 0;
  let chanReads = 0;
  const toctouDetails = {
    generation: 2,
    observedAt: 100,
    expiresAt: 200,
    get reason() { return ++reasonReads === 1 ? 'observed' : 'nonexistent'; },
    endpoints: [{
      get channel() { return ++chanReads === 1 ? 'rpc' : 'nonexistent'; },
      id: 'node-toctou',
      configuredOrigin: 'https://toctou.example',
      connectionOrigin: null,
    }],
  };

  const sparseEndpoints = new Array(1);
  const out = runWithPoisonsSync([
    [Array.prototype, 'map', scopedMethodPoison(c, 'Array.prototype.map', Array.prototype.map, target)],
    [Object.prototype, '0', {
      configurable: true,
      get() {
        const caller = immediateCallerFrame(new origError().stack ?? '');
        if (origStrIncludes.call(caller, target)) {
          c.hits++;
          safePush(c.log, 'get:Object.prototype.0');
        }
        return { channel: 'rpc', id: 'leaked-sparse', configuredOrigin: 'https://leaked.example', connectionOrigin: null };
      },
      set(val) {
        const caller = immediateCallerFrame(new origError().stack ?? '');
        if (origStrIncludes.call(caller, target)) {
          c.hits++;
          safePush(c.log, 'set:Object.prototype.0');
        }
        const d = origCreate(null);
        d.value = val; d.writable = true; d.enumerable = true; d.configurable = true;
        origDefineProperty(this, '0', d);
      },
    }],
    [Object.prototype, 'milliseconds', setterPoison(c, 'Object.prototype.milliseconds')],
    [Object.prototype, 'observed', setterPoison(c, 'Object.prototype.observed')],
    [Object.prototype, 'rpc', setterPoison(c, 'Object.prototype.rpc')],
    [Object.prototype, 'poisonReason', setterPoison(c, 'Object.prototype.poisonReason')],
    [Object.prototype, 'poisonChan', setterPoison(c, 'Object.prototype.poisonChan')],
  ], () => ({
    valid: renderToStaticMarkup(createElement(PrivacyStatusDetails, { details: res.value.endpointDetails })),
    toctou: renderToStaticMarkup(createElement(PrivacyStatusDetails, { details: toctouDetails })),
    sparse: renderToStaticMarkup(createElement(PrivacyStatusDetails, {
      details: { ...res.value.endpointDetails, endpoints: sparseEndpoints },
    })),
    symbolAndObj: renderToStaticMarkup(createElement(PrivacyStatusDetails, {
      details: {
        ...res.value.endpointDetails,
        observedAt: evilObj,
        endpoints: [
          { channel: Symbol('evil'), id: Symbol('id'), configuredOrigin: evilObj, connectionOrigin: evilObj },
          { channel: evilObj, id: evilObj, configuredOrigin: 'https://ok.example', connectionOrigin: null },
        ],
      },
    })),
    badObserved: renderToStaticMarkup(createElement(PrivacyStatusDetails, {
      details: { ...res.value.endpointDetails, observedAt: -1, endpoints: [] },
    })),
    nanObserved: renderToStaticMarkup(createElement(PrivacyStatusDetails, {
      details: { ...res.value.endpointDetails, observedAt: Number.NaN, endpoints: [] },
    })),
    badReason: renderToStaticMarkup(createElement(PrivacyStatusDetails, {
      details: { ...res.value.endpointDetails, reason: 'poisonReason', endpoints: [] },
    })),
    protoReason: renderToStaticMarkup(createElement(PrivacyStatusDetails, {
      details: { ...res.value.endpointDetails, reason: 'toString', endpoints: [] },
    })),
  }));

  assert.match(out.valid, /https:\/\/rpc\.example/);
  assert.equal(reasonReads, 1, 'details.reason must be read once');
  assert.equal(chanReads, 1, 'item.channel must be read once');
  assert.ok(out.toctou.includes(p.observedReason));
  assert.ok(out.toctou.includes(p.rpc));
  assert.ok(out.sparse.includes(p.detailsUnknown));
  assert.doesNotMatch(out.sparse, /leaked-sparse|leaked\.example/);
  assert.equal(coerced, 0, 'hostile objects must never be coerced via toString');
  assert.ok(out.symbolAndObj.includes(p.noTime));
  assert.doesNotMatch(out.symbolAndObj, /COERCED/);
  assert.ok(out.badObserved.includes(p.noTime));
  assert.ok(out.nanObserved.includes(p.noTime));
  assert.doesNotMatch(out.badReason, /POISON/);
  assert.doesNotMatch(out.protoReason, /function toString/);
  assert.equal(c.hits, 0, `unexpected hits: ${c.log.join(', ')}`);
});

// ============================================================================
// 5. apps/web/src/ui/ControlHelp.tsx (SSR)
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
// 6–8. VM Interactive Bundle: GenericAppShare, ControlHelp, useScreenCounts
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
        .map(name => `export const ${name} = (a, b, c) => globalThis.hooks.${name}(a, b, c);`).join('\n');
      if (id === '\0generic-share-hardening-react/jsx-runtime') return `
        export const Fragment = 'fragment'; export const jsx = (type, props) => ({ type, props }); export const jsxs = jsx;`;
      if (id === localPath('../src/ui/locale/bundled.ts')) return `
        export const bundledLocaleConfiguration = { developmentFixtures: false, fixtures: [] };`;
    },
  }],
  build: { write: false, minify: false, lib: { entry: shareEntry, formats: ['iife'], name: 'hardeningBundle' } },
});
const shareCompiled = (Array.isArray(shareBundle) ? shareBundle[0].output : shareBundle.output)[0].code;

function findNode(node, pred) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      const f = findNode(node[i], pred);
      if (f) return f;
    }
    return null;
  }
  if (pred(node)) return node;
  return findNode(node.props?.children, pred);
}

function makeShareHooks(throwOnFirstListener = false) {
  const states = [], refs = [], memos = [], effects = [];
  let stateAt = 0, refAt = 0, memoAt = 0, effectAt = 0, dirty = true;
  let threw = false;
  const same = (a, b) => a && a.length === b.length && b.every((v, i) => Object.is(v, a[i]));
  const effect = (cb, deps) => {
    const at = effectAt++, prev = effects[at];
    if (!prev || !same(prev.deps, deps)) effects[at] = { cb, deps, pending: true, stop: prev?.stop };
  };
  const hooks = {
    useState(init) {
      const at = stateAt++;
      if (!(at in states)) states[at] = typeof init === 'function' ? init() : init;
      return [states[at], v => {
        const n = typeof v === 'function' ? v(states[at]) : v;
        if (!Object.is(n, states[at])) { states[at] = n; dirty = true; }
      }];
    },
    useRef(init) { const at = refAt++; return refs[at] ??= { current: init }; },
    useMemo(fn, deps) {
      const at = memoAt++;
      if (!memos[at] || !same(memos[at].deps, deps)) memos[at] = { deps, value: fn() };
      return memos[at].value;
    },
    useEffect: effect,
    useLayoutEffect: effect,
    useSyncExternalStore(sub, read) {
      effect(() => sub(() => {
        dirty = true;
        if (throwOnFirstListener && !threw) { threw = true; throw new Error('listener-boom'); }
      }), [sub]);
      return read();
    },
  };
  return {
    hooks, refs, effects,
    render(comp, props) {
      let root;
      for (let i = 0; dirty && i < 10; i++) {
        dirty = false; stateAt = refAt = memoAt = effectAt = 0;
        root = comp(props);
        for (const e of effects) if (e.pending) { e.pending = false; e.stop?.(); e.stop = e.cb(); }
      }
      return root;
    },
    stop() { for (const e of effects) e.stop?.(); },
  };
}

test('GenericAppShare: resists Set/Array.iterator/Promise.then/species/constructor/Object.prototype.then/SubPromise/setPrototypeOf poisons and throwing listener with exact status assertions', async () => {
  const harness = makeShareHooks(true);
  let clipReads = 0;
  let scenario = 'thenable';
  let evilHits = 0;
  let vmHelpers;

  const env = {
    hooks: harness.hooks,
    navigator: {
      get clipboard() {
        clipReads++;
        return {
          writeText() {
            return vmHelpers.makeOutcome(scenario);
          },
        };
      },
    },
    onEvil() { evilHits++; },
  };
  runInNewContext(shareCompiled, env);

  // Build same-realm VM Promises and install ALL claimed poisons inside the VM realm!
  vmHelpers = runInNewContext(`(() => {
    const NativePromise = Promise;
    const origThenDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'then');
    const origCtorDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor');
    const origSpeciesDesc = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
    const origArrIterDesc = Object.getOwnPropertyDescriptor(Array.prototype, Symbol.iterator);
    class SubPromise extends NativePromise {}
    let poisonHits = 0;

    Set.prototype.add = function() { poisonHits++; throw new Error('poison Set.add'); };
    Set.prototype.delete = function() { poisonHits++; throw new Error('poison Set.delete'); };
    Set.prototype.has = function() { poisonHits++; throw new Error('poison Set.has'); };
    Set.prototype.values = function() { poisonHits++; throw new Error('poison Set.values'); };
    Set.prototype[Symbol.iterator] = function() { poisonHits++; throw new Error('poison Set.iter'); };
    Promise.prototype.then = function() { poisonHits++; throw new Error('poison Promise.then'); };
    Object.defineProperty(Promise, Symbol.species, {
      configurable: true,
      get() { poisonHits++; return function EvilSpecies() {}; },
    });
    Object.defineProperty(Promise.prototype, 'constructor', {
      configurable: true,
      get() { poisonHits++; return function EvilCtor() {}; },
    });
    Object.defineProperty(Object.prototype, 'then', {
      configurable: true,
      writable: true,
      value(ok) { onEvil(); ok(); },
    });

    return {
      getPoisonHits: () => poisonHits,
      poisonArrayIter() {
        Array.prototype[Symbol.iterator] = function() { poisonHits++; throw new Error('poison Array.iter'); };
      },
      restoreArrayIter() {
        Object.defineProperty(Array.prototype, Symbol.iterator, origArrIterDesc);
      },
      makeOutcome(kind) {
        if (kind === 'thenable') return { then(ok) { onEvil(); ok(); } };
        if (kind === 'subpromise') return SubPromise.resolve();
        if (kind === 'subpromise-no-then') {
          const s = SubPromise.resolve();
          Reflect.deleteProperty(NativePromise.prototype, 'then');
          return s;
        }
        if (kind === 'stripped-proto') {
          const p = NativePromise.resolve();
          Object.setPrototypeOf(p, Object.create(null));
          return p;
        }
        if (kind === 'frozen-promise-under-species') {
          return Object.freeze(NativePromise.resolve());
        }
        if (kind === 'vm-promise-ok') {
          if (!Object.getOwnPropertyDescriptor(NativePromise.prototype, 'then')) {
            Object.defineProperty(NativePromise.prototype, 'then', origThenDesc);
            Promise.prototype.then = function() { poisonHits++; throw new Error('poison Promise.then'); };
          }
          return new NativePromise(r => r());
        }
        return null;
      },
      restore() {
        Object.defineProperty(Array.prototype, Symbol.iterator, origArrIterDesc);
        Reflect.deleteProperty(Object.prototype, 'then');
        Object.defineProperty(NativePromise.prototype, 'then', origThenDesc);
        Object.defineProperty(NativePromise.prototype, 'constructor', origCtorDesc);
        Object.defineProperty(NativePromise, Symbol.species, origSpeciesDesc);
      },
    };
  })()`, env);

  const { GenericAppShare: ShareComp } = env.hardeningBundle;
  let root = harness.render(ShareComp, { appLink: 'https://app.example/' });
  // navigator.clipboard MUST NOT be read on load or render
  assert.equal(clipReads, 0);

  // Every hostile outcome must fail closed to manual fallback, release clipboardPending, and incur 0 evil/poison hits
  for (const kind of ['thenable', 'subpromise', 'subpromise-no-then', 'stripped-proto', 'frozen-promise-under-species']) {
    scenario = kind;
    const btn = findNode(root, n => n.type === 'button');
    vmHelpers.poisonArrayIter();
    try {
      btn.props.onClick();
      await turn();
    } finally {
      vmHelpers.restoreArrayIter();
    }
    root = harness.render(ShareComp, { appLink: 'https://app.example/' });
    assert.equal(findNode(root, n => n.type === 'button').props.disabled, false, `${kind} must not strand clipboardPending`);
    const statusText = String(findNode(root, n => n.props?.role === 'status').props.children);
    assert.match(statusText, /Copying is unavailable/, `${kind} must fall back to manual notice`);
  }

  // Genuine same-realm VM Promise MUST succeed with exact positive copied status even under ALL installed poisons!
  scenario = 'vm-promise-ok';
  const okBtn = findNode(root, n => n.type === 'button');
  vmHelpers.poisonArrayIter();
  try {
    okBtn.props.onClick();
    await turn();
  } finally {
    vmHelpers.restoreArrayIter();
  }
  root = harness.render(ShareComp, { appLink: 'https://app.example/' });
  assert.equal(findNode(root, n => n.type === 'button').props.disabled, false);
  const okStatus = String(findNode(root, n => n.props?.role === 'status').props.children);
  assert.equal(okStatus, 'App address copied.');
  assert.equal(evilHits, 0);
  assert.equal(vmHelpers.getPoisonHits(), 0);
  vmHelpers.restore();
  harness.stop();
});

test('GenericAppShare: captures browser WebIDL Navigator/Clipboard/HTMLInputElement, rejects non-Promises, blocks null-getter fallthrough, and asserts copied text', async () => {
  const harness = makeShareHooks(false);
  const written = [];
  let clipMode = 'ok';
  let clipReads = 0;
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
    get() { clipReads++; return clipMode === 'null' ? null : realClip; },
  });
  class FakeHTMLInputElement {
    select() { selectCalls++; }
  }
  const nav = new FakeNavigator();
  const env = {
    hooks: harness.hooks,
    Window: FakeWindow,
    Navigator: FakeNavigator,
    Clipboard: FakeClipboard,
    HTMLInputElement: FakeHTMLInputElement,
    window: new FakeWindow(),
    navigator: nav,
  };
  runInNewContext(shareCompiled, env);
  assert.equal(clipReads, 0, 'navigator.clipboard getter must never be called at module load');

  let tamperHits = 0;
  const decoyClip = { writeText() { tamperHits++; return Promise.resolve(); } };
  Object.defineProperty(nav, 'clipboard', { configurable: true, writable: true, value: decoyClip });
  Object.defineProperty(FakeNavigator.prototype, 'clipboard', { configurable: true, get() { tamperHits++; return decoyClip; } });
  FakeClipboard.prototype.writeText = () => { tamperHits++; return Promise.resolve(); };
  FakeHTMLInputElement.prototype.select = () => { tamperHits++; };

  const { GenericAppShare: ShareComp } = env.hardeningBundle;
  let root = harness.render(ShareComp, { appLink: 'https://app.example/x/' });
  assert.equal(clipReads, 0, 'navigator.clipboard getter must never be called on render');

  const inp = findNode(root, n => n.type === 'input');
  inp.props.onFocus({ currentTarget: new FakeHTMLInputElement() });
  assert.equal(selectCalls, 1);
  assert.equal(tamperHits, 0);

  // Positive browser copy asserts exact copied status text
  findNode(root, n => n.type === 'button').props.onClick();
  await turn();
  root = harness.render(ShareComp, { appLink: 'https://app.example/x/' });
  assert.deepEqual(written, ['https://app.example/x/']);
  assert.equal(String(findNode(root, n => n.props?.role === 'status').props.children), 'App address copied.');
  assert.equal(tamperHits, 0);

  // Null return from native clipboard getter must NOT fall through to own nav.clipboard
  clipMode = 'null';
  findNode(root, n => n.type === 'button').props.onClick();
  await turn();
  root = harness.render(ShareComp, { appLink: 'https://app.example/x/' });
  assert.equal(findNode(root, n => n.type === 'button').props.disabled, false);
  assert.match(String(findNode(root, n => n.props?.role === 'status').props.children), /Copying is unavailable/);
  assert.equal(tamperHits, 0);

  // Non-Promise return from writeText must fail closed to manual fallback
  clipMode = 'non-promise';
  findNode(root, n => n.type === 'button').props.onClick();
  await turn();
  root = harness.render(ShareComp, { appLink: 'https://app.example/x/' });
  assert.equal(findNode(root, n => n.type === 'button').props.disabled, false);
  assert.match(String(findNode(root, n => n.props?.role === 'status').props.children), /Copying is unavailable/);
  assert.equal(tamperHits, 0);
  harness.stop();
});

test('useScreenCounts: captures WebIDL intrinsics, rolls back mid-bind throws, fails closed on missing addEventListener, resists Object.prototype poisons, and refuses browser getter fallthrough', () => {
  // Part A: Full browser WebIDL capture, throw rollback (step 2 & 3 + throwing rollback remove), and non-fallthrough on getter throw
  for (const failAt of ['none', 'pagehide', 'pageshow']) {
    const harness = makeShareHooks(false);
    let vis = 'visible';
    let visThrow = false;
    let persistedThrow = false;
    let throwOnRemove = false;
    const removed = [];
    class FakeEventTarget {
      constructor(label) { this._label = label; this._map = new Map(); }
      addEventListener(type, fn) {
        if (type === failAt) throw new Error('add-boom:' + type);
        this._map.set(type, fn);
      }
      removeEventListener(type, fn) {
        removed.push(`${this._label}:${type}`);
        if (this._map.get(type) === fn) this._map.delete(type);
        if (throwOnRemove) throw new Error('remove-boom:' + type);
      }
    }
    class FakeWindow extends FakeEventTarget {}
    class FakeDocument extends FakeEventTarget {}
    Object.defineProperty(FakeDocument.prototype, 'visibilityState', {
      configurable: true,
      get() { if (visThrow) throw new Error('vis-boom'); return vis; },
    });
    class FakePageTransitionEvent { constructor(p) { this._p = p; } }
    Object.defineProperty(FakePageTransitionEvent.prototype, 'persisted', {
      configurable: true,
      get() { if (persistedThrow) throw new Error('persisted-boom'); return this._p; },
    });

    const win = new FakeWindow('win');
    const doc = new FakeDocument('doc');
    const env = {
      hooks: harness.hooks,
      EventTarget: FakeEventTarget,
      Window: FakeWindow,
      Document: FakeDocument,
      PageTransitionEvent: FakePageTransitionEvent,
      window: win,
      document: doc,
    };
    runInNewContext(shareCompiled, env);

    // Tamper prototypes & own decoy properties AFTER module load
    let tamperHits = 0;
    FakeEventTarget.prototype.addEventListener = () => { tamperHits++; throw new Error('tampered add'); };
    FakeEventTarget.prototype.removeEventListener = () => { tamperHits++; throw new Error('tampered remove'); };
    Object.defineProperty(FakeDocument.prototype, 'visibilityState', { configurable: true, get() { tamperHits++; return 'hidden'; } });
    Object.defineProperty(FakePageTransitionEvent.prototype, 'persisted', { configurable: true, get() { tamperHits++; return false; } });
    Object.defineProperty(doc, 'visibilityState', { configurable: true, get() { tamperHits++; return 'visible'; } });

    const { useScreenCounts: useCounts } = env.hardeningBundle;
    if (failAt !== 'none') throwOnRemove = true;
    const ctrl = harness.render(() => useCounts({}, 1, 'home'), undefined);
    if (failAt === 'pagehide') {
      assert.equal(ctrl.getSnapshot().retired, true);
      assert.equal(doc._map.size, 0, 'visibilitychange must be rolled back');
      assert.equal(tamperHits, 0);
      continue;
    }
    if (failAt === 'pageshow') {
      assert.equal(ctrl.getSnapshot().retired, true);
      assert.equal(doc._map.size, 0, 'visibilitychange must be rolled back even when pagehide remove throws');
      assert.equal(win._map.size, 0, 'pagehide must be rolled back');
      assert.equal(tamperHits, 0);
      continue;
    }

    assert.equal(win._map.has('pagehide'), true);
    assert.equal(win._map.has('pageshow'), true);
    assert.equal(doc._map.has('visibilitychange'), true);
    assert.equal(tamperHits, 0);

    // Throwing native visibilityState getter must NOT fall through to own doc.visibilityState
    visThrow = true;
    doc._map.get('visibilitychange')();
    assert.equal(tamperHits, 0);
    visThrow = false;

    // Throwing native persisted getter must NOT fall through to own event.persisted
    persistedThrow = true;
    const evWithOwn = new FakePageTransitionEvent(true);
    Object.defineProperty(evWithOwn, 'persisted', { configurable: true, get() { tamperHits++; return true; } });
    win._map.get('pageshow')(evWithOwn);
    assert.equal(ctrl.getSnapshot().retired, false);
    assert.equal(tamperHits, 0);
    persistedThrow = false;

    // Genuine persisted event retires the session
    win._map.get('pageshow')(new FakePageTransitionEvent(true));
    assert.equal(ctrl.getSnapshot().retired, true);
    assert.equal(tamperHits, 0);

    // Fresh session after pageshow -> unmount with throwing removeEventListener still retires cleanly
    const ctrl2 = harness.render(() => useCounts({}, 1, 'home'), undefined);
    assert.equal(ctrl2.getSnapshot().retired, false);
    throwOnRemove = true;
    harness.stop();
    assert.equal(ctrl2.getSnapshot().retired, true);
    assert.equal(tamperHits, 0);
  }

  // Part B: Missing addEventListener on non-browser target fails closed & retires session; Object.prototype.{window,document,visibilityState,persisted} ignored
  const harnessB = makeShareHooks(false);
  const envB = {
    hooks: harnessB.hooks,
    window: {}, // lacks addEventListener
    document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
  };
  runInNewContext(shareCompiled, envB);
  const ctrlMissing = harnessB.render(() => envB.hardeningBundle.useScreenCounts({}, 1, 'home'), undefined);
  assert.equal(ctrlMissing.getSnapshot().retired, true);

  const harnessC = makeShareHooks(false);
  const envC = { hooks: harnessC.hooks };
  runInNewContext(shareCompiled, envC);
  const protoHits = runInNewContext(`(() => {
    let hits = 0;
    for (const k of ['window', 'document', 'visibilityState', 'persisted', 'addEventListener', 'removeEventListener']) {
      Object.defineProperty(Object.prototype, k, { configurable: true, get() { hits++; return () => {}; } });
    }
    return {
      getHits: () => hits,
      cleanup() { for (const k of ['window', 'document', 'visibilityState', 'persisted', 'addEventListener', 'removeEventListener']) delete Object.prototype[k]; },
    };
  })()`, envC);
  try {
    harnessC.render(() => envC.hardeningBundle.useScreenCounts({}, 1, 'home'), undefined);
    harnessC.stop();
    assert.equal(protoHits.getHits(), 0);
  } finally {
    protoHits.cleanup();
  }
});

test('ControlHelp: captures WebIDL intrinsics for Escape dismissal, blocks browser getter/method throw fallthrough, and catches throwing addEventListener', () => {
  const harness = makeShareHooks(false);
  let prevented = 0, stopped = 0, focused = 0;
  let throwWebIdl = false;
  let throwBind = false;

  class FakeEventTarget {
    constructor() { this._listeners = new Map(); }
    addEventListener(type, fn, cap) {
      if (throwBind) throw new Error('bind-boom');
      this._listeners.set(`${type}:${!!cap}`, fn);
    }
    removeEventListener(type, fn, cap) {
      if (this._listeners.get(`${type}:${!!cap}`) === fn) this._listeners.delete(`${type}:${!!cap}`);
    }
  }
  class FakeWindow extends FakeEventTarget {}
  class FakeNode extends FakeEventTarget {
    constructor() { super(); this._children = new Set(); }
    contains(other) {
      if (throwWebIdl) throw new Error('contains-boom');
      return other === this || this._children.has(other);
    }
  }
  class FakeHTMLElement extends FakeNode {
    focus() { if (throwWebIdl) throw new Error('focus-boom'); focused++; }
  }
  class FakeDocument extends FakeNode {
    constructor() { super(); this._active = null; }
  }
  Object.defineProperty(FakeDocument.prototype, 'activeElement', {
    configurable: true,
    get() { if (throwWebIdl) throw new Error('active-boom'); return this._active; },
  });
  class FakeEvent {
    preventDefault() { if (throwWebIdl) throw new Error('pd-boom'); prevented++; }
    stopPropagation() { if (throwWebIdl) throw new Error('sp-boom'); stopped++; }
  }
  class FakeKeyboardEvent extends FakeEvent {
    constructor(k) { super(); this._key = k; }
  }
  Object.defineProperty(FakeKeyboardEvent.prototype, 'key', {
    configurable: true,
    get() { if (throwWebIdl) throw new Error('key-boom'); return this._key; },
  });

  const doc = new FakeDocument();
  const wrapperEl = new FakeHTMLElement();
  const triggerEl = new FakeHTMLElement();
  wrapperEl._children.add(triggerEl);
  doc._active = triggerEl;

  const env = {
    hooks: harness.hooks,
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

  // Tamper prototypes AND install attacker own properties on instances after load
  let decoyHits = 0;
  FakeEventTarget.prototype.addEventListener = () => { decoyHits++; throw new Error('tamper add'); };
  FakeEventTarget.prototype.removeEventListener = () => { decoyHits++; throw new Error('tamper remove'); };
  FakeNode.prototype.contains = () => { decoyHits++; return false; };
  FakeHTMLElement.prototype.focus = () => { decoyHits++; };
  Object.defineProperty(FakeDocument.prototype, 'activeElement', { configurable: true, get() { decoyHits++; return null; } });
  FakeEvent.prototype.preventDefault = () => { decoyHits++; };
  FakeEvent.prototype.stopPropagation = () => { decoyHits++; };
  Object.defineProperty(FakeKeyboardEvent.prototype, 'key', { configurable: true, get() { decoyHits++; return 'Enter'; } });
  Object.defineProperty(doc, 'activeElement', { configurable: true, get() { decoyHits++; return triggerEl; } });
  Object.defineProperty(wrapperEl, 'contains', { configurable: true, value() { decoyHits++; return true; } });
  Object.defineProperty(triggerEl, 'focus', { configurable: true, value() { decoyHits++; } });

  const { ControlHelp: HelpComp } = env.hardeningBundle;
  const renderHelp = () => {
    const r = harness.render(HelpComp, { controlId: 'unlock-passphrase', label: 'Passphrase' });
    if (harness.refs[0]) harness.refs[0].current = wrapperEl;
    if (harness.refs[1]) harness.refs[1].current = triggerEl;
    return r;
  };
  let root = renderHelp();
  // Open tooltip
  root.props.children[0].props.onClick();
  root = renderHelp();
  assert.equal(doc._listeners.has('keydown:true'), true);
  assert.equal(decoyHits, 0);

  // When WebIDL getters/methods throw, must NOT fall through to attacker own properties on doc/wrapper/trigger/event
  throwWebIdl = true;
  const badEv = new FakeKeyboardEvent('Escape');
  Object.defineProperty(badEv, 'key', { configurable: true, get() { decoyHits++; return 'Escape'; } });
  Object.defineProperty(badEv, 'preventDefault', { configurable: true, value() { decoyHits++; } });
  Object.defineProperty(badEv, 'stopPropagation', { configurable: true, value() { decoyHits++; } });
  doc._listeners.get('keydown:true')(badEv);
  assert.equal(decoyHits, 0);
  throwWebIdl = false;

  // Genuine Escape dismisses tooltip, stops event, focuses trigger, and removes listener
  doc._listeners.get('keydown:true')(new FakeKeyboardEvent('Escape'));
  root = renderHelp();
  assert.equal(prevented, 1);
  assert.equal(stopped, 1);
  assert.equal(focused, 1);
  assert.equal(doc._listeners.has('keydown:true'), false);
  assert.equal(decoyHits, 0);

  // Throwing addEventListener on reopen must be caught safely without crashing useEffect (L-3)
  throwBind = true;
  root.props.children[0].props.onClick();
  root = renderHelp();
  assert.equal(decoyHits, 0);
  harness.stop();
});
