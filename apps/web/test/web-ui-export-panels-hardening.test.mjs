import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { setImmediate as turn } from 'node:timers/promises';
import { build } from 'vite';

import { QrSymbol } from '../src/qr/display.tsx';
import { TradeGuide } from '../src/ui/guide/TradeGuide.tsx';
import { TradeSummary } from '../src/ui/trade/TradeSummary.tsx';
import { LockedBackup } from '../src/ui/LockedBackup.tsx';
import { LocalScreenAnalytics } from '../src/ui/LocalScreenAnalytics.tsx';
import { createScreenCounts } from '../src/analytics/screen-counts.ts';
import { diagnosticsMessages } from '../src/ui/diagnostics-messages.ts';
import { messages as shellMessages } from '../src/ui/messages.ts';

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

const scopedIndexPoison = (counter, targetFragment, poisonValue) => ({
  configurable: true,
  get() {
    const caller = immediateCallerFrame(new origError().stack ?? '');
    if (origStrIncludes.call(caller, targetFragment)) {
      counter.hits++;
      safePush(counter.log, 'get:Object.prototype.0');
    }
    return poisonValue;
  },
  set(val) {
    const caller = immediateCallerFrame(new origError().stack ?? '');
    if (origStrIncludes.call(caller, targetFragment)) {
      counter.hits++;
      safePush(counter.log, 'set:Object.prototype.0');
    }
    const d = origCreate(null);
    d.value = val; d.writable = true; d.enumerable = true; d.configurable = true;
    origDefineProperty(this, '0', d);
  },
});

// ============================================================================
// 1. apps/web/src/qr/display.tsx (QrSymbol) — M-4 coverage
// ============================================================================

test('QrSymbol: resists Array.push/join, Object.prototype.{size,rows,0}, row getters, non-binary chars, and non-string label', () => {
  const validMatrix = { size: 3, rows: ['101', '010', '111'] };
  const c = { hits: 0, log: [] };
  const target = 'apps/web/src/qr/display.tsx';
  const sparseRows = new Array(3);
  let getterHits = 0;
  const getterRows = ['101', '010', '111'];
  Object.defineProperty(getterRows, 0, { enumerable: true, get() { getterHits++; return '101'; } });
  const out = runWithPoisonsSync([
    [Array.prototype, 'push', scopedMethodPoison(c, 'Array.prototype.push', Array.prototype.push, target)],
    [Array.prototype, 'join', scopedMethodPoison(c, 'Array.prototype.join', Array.prototype.join, target)],
    [Number, 'isSafeInteger', scopedMethodPoison(c, 'Number.isSafeInteger', Number.isSafeInteger, target)],
    [Object.prototype, '0', scopedIndexPoison(c, target, '111')],
    [Object.prototype, 'size', { configurable: true, get() { c.hits++; return 3; } }],
    [Object.prototype, 'rows', { configurable: true, get() { c.hits++; return ['111', '111', '111']; } }],
  ], () => ({
    ok: renderToStaticMarkup(createElement(QrSymbol, { matrix: validMatrix, label: 'QR' })),
    inheritedMatrix: renderToStaticMarkup(createElement(QrSymbol, { matrix: {}, label: 'Inherited' })),
    badSize: renderToStaticMarkup(createElement(QrSymbol, { matrix: { size: 999999, rows: [] }, label: 'Bad' })),
    negSize: renderToStaticMarkup(createElement(QrSymbol, { matrix: { size: -1, rows: [] }, label: 'Bad' })),
    sparse: renderToStaticMarkup(createElement(QrSymbol, { matrix: { size: 3, rows: sparseRows }, label: 'Sparse' })),
    rowGetter: renderToStaticMarkup(createElement(QrSymbol, { matrix: { size: 3, rows: getterRows }, label: 'Getter' })),
    nonBinary: renderToStaticMarkup(createElement(QrSymbol, { matrix: { size: 3, rows: ['12x', '010', '111'] }, label: 'NonBin' })),
    badLabel: renderToStaticMarkup(createElement(QrSymbol, { matrix: validMatrix, label: 123 })),
    mismatch: renderToStaticMarkup(createElement(QrSymbol, { matrix: { size: 3, rows: ['101'] }, label: 'Mismatch' })),
  }));
  assert.match(out.ok, /viewBox="0 0 11 11"/);
  assert.match(out.ok, /M4 4h1v1h-1zM6 4h1v1h-1zM5 5h1v1h-1zM4 6h3v1h-3z/);
  for (const bad of [out.inheritedMatrix, out.badSize, out.negSize, out.sparse, out.rowGetter, out.nonBinary, out.badLabel, out.mismatch]) {
    assert.equal(bad, '');
  }
  assert.equal(getterHits, 0);
  assert.equal(c.hits, 0, `unexpected hits: ${c.log.join(', ')}`);
});

// ============================================================================
// 2. apps/web/src/ui/guide/TradeGuide.tsx
// ============================================================================

test('TradeGuide: resists Array.map and Array.prototype[Symbol.iterator] poisons', () => {
  const c = { hits: 0, log: [] };
  const target = 'apps/web/src/ui/guide/TradeGuide.tsx';
  const html = runWithPoisonsSync([
    [Array.prototype, 'map', scopedMethodPoison(c, 'Array.prototype.map', Array.prototype.map, target)],
    [Array.prototype, Symbol.iterator, scopedMethodPoison(c, 'Array.prototype[Symbol.iterator]', Array.prototype[Symbol.iterator], target)],
    [Object.prototype, '0', scopedIndexPoison(c, target, ['POISON', 'POISON'])],
  ], () => renderToStaticMarkup(createElement(TradeGuide)));
  assert.match(html, /guide-steps/);
  assert.doesNotMatch(html, /POISON/);
  assert.equal(c.hits, 0, `unexpected hits: ${c.log.join(', ')}`);
});

// ============================================================================
// 3. apps/web/src/ui/trade/TradeSummary.tsx — M-4 coverage
// ============================================================================

test('TradeSummary: resists Object.prototype inheritance, never echoes noncanonical fiatCurrency in price row, and fails cleanly on malformed review', () => {
  const review = {
    amountBaseUnits: '1000000000000000000',
    acceptBeforeSeconds: '1700000000',
    escrowExpirySeconds: '1700086400',
    asset: { id: 'ETH', decimals: 18 },
    agreement: { fiatMinorUnits: '250000', fiatScale: 2, fiatCurrency: 'USD' },
  };
  const badCurrencyReview = {
    ...review,
    agreement: { fiatMinorUnits: '250000', fiatScale: 2, fiatCurrency: 'EVIL_CURRENCY!' },
  };
  const c = { hits: 0, log: [] };
  const out = runWithPoisonsSync([
    [Object.prototype, 'amountBaseUnits', setterPoison(c, 'Object.prototype.amountBaseUnits')],
    [Object.prototype, 'decimals', setterPoison(c, 'Object.prototype.decimals')],
    [Object.prototype, 'fiatMinorUnits', setterPoison(c, 'Object.prototype.fiatMinorUnits')],
    [Object.prototype, 'fiatScale', setterPoison(c, 'Object.prototype.fiatScale')],
    [Object.prototype, 'fiatCurrency', setterPoison(c, 'Object.prototype.fiatCurrency')],
    [Object.prototype, 'asset', setterPoison(c, 'Object.prototype.asset')],
    [Object.prototype, 'agreement', setterPoison(c, 'Object.prototype.agreement')],
  ], () => ({
    ok: renderToStaticMarkup(createElement(TradeSummary, { review, nowSeconds: '1699990000' })),
    badCurrency: renderToStaticMarkup(createElement(TradeSummary, { review: badCurrencyReview, nowSeconds: '1699990000' })),
    empty: renderToStaticMarkup(createElement(TradeSummary, { review: {}, nowSeconds: '1699990000' })),
  }));
  assert.match(out.ok, /1 ETH/);
  assert.match(out.ok, /2500\.00 USD/);
  assert.doesNotMatch(out.badCurrency, /EVIL_CURRENCY/);
  assert.doesNotMatch(out.empty, /POISON/);
  assert.equal(c.hits, 0, `unexpected hits: ${c.log.join(', ')}`);
});

// ============================================================================
// 4. SSR tests for LockedBackup & LocalScreenAnalytics
// ============================================================================

test('LockedBackup SSR: resists Array.includes/map, sparse Object.prototype[0], and element getters', () => {
  const c = { hits: 0, log: [] };
  const target = 'apps/web/src/ui/LockedBackup.tsx';
  const sparseProfiles = new Array(2);
  sparseProfiles[1] = 'a'.repeat(32);
  let getterHits = 0;
  Object.defineProperty(sparseProfiles, 0, { enumerable: true, get() { getterHits++; return 'GETTER_PROFILE'; } });
  const html = runWithPoisonsSync([
    [Array.prototype, 'includes', scopedMethodPoison(c, 'Array.prototype.includes', Array.prototype.includes, target)],
    [Array.prototype, 'map', scopedMethodPoison(c, 'Array.prototype.map', Array.prototype.map, target)],
    [Object.prototype, '0', scopedIndexPoison(c, target, 'POISON_PROFILE')],
  ], () => renderToStaticMarkup(createElement(LockedBackup, {
    profiles: sparseProfiles,
    busy: false,
    send: async () => undefined,
  })));
  assert.match(html, new RegExp('a'.repeat(32)));
  assert.doesNotMatch(html, /POISON_PROFILE|GETTER_PROFILE/);
  assert.equal(getterHits, 0);
  assert.equal(c.hits, 0, `unexpected hits: ${c.log.join(', ')}`);
});

test('LocalScreenAnalytics SSR: resists Array.map, Object.hasOwn, and Number.isSafeInteger poisons', () => {
  const { controller, observer } = createScreenCounts();
  observer.commit('home', true);
  controller.optIn();
  const messages = {
    title: 'Counts', help: 'Help', off: 'Off', on: 'On', unavailable: 'Unavailable',
    optIn: 'Opt in', optOut: 'Opt out', clear: 'Clear', reviewExport: 'Review',
    previewTitle: 'Preview', download: 'Download', exportUnavailable: 'Export unavailable',
    screenColumn: 'Screen', countColumn: 'Count',
    categoryLabels: { home: 'Home', offers: 'Offers', trade: 'Trade', recovery: 'Recovery', settings: 'Settings' },
  };
  const c = { hits: 0, log: [] };
  const target = 'apps/web/src/ui/LocalScreenAnalytics.tsx';
  const html = runWithPoisonsSync([
    [Array.prototype, 'map', scopedMethodPoison(c, 'Array.prototype.map', Array.prototype.map, target)],
    [Object, 'hasOwn', scopedMethodPoison(c, 'Object.hasOwn', Object.hasOwn, target)],
    [Number, 'isSafeInteger', scopedMethodPoison(c, 'Number.isSafeInteger', Number.isSafeInteger, target)],
    [Object.prototype, '0', scopedIndexPoison(c, target, 'poison')],
  ], () => renderToStaticMarkup(createElement(LocalScreenAnalytics, { controller, messages })));
  assert.match(html, /Home/);
  assert.doesNotMatch(html, /poison/);
  assert.equal(c.hits, 0, `unexpected hits: ${c.log.join(', ')}`);
});

// ============================================================================
// 5–9. Interactive Browser-Shaped VM Bundle Tests (H-1..H-4, M-1..M-5, L-1..L-4)
// ============================================================================

const localPath = p => fileURLToPath(new URL(p, import.meta.url));
const entry = localPath('./export-panels-hardening-entry.ts');
const bundle = await build({
  configFile: false,
  logLevel: 'silent',
  plugins: [{
    name: 'export-panels-hardening-fixture',
    enforce: 'pre',
    resolveId(id) {
      if (id === entry) return '\0export-panels-hardening';
      if (id === 'react' || id === 'react/jsx-runtime') return '\0export-panels-hardening-' + id;
    },
    load(id) {
      if (id === '\0export-panels-hardening') return `
        export { LockedBackup, downloadEncryptedBackup } from ${JSON.stringify(localPath('../src/ui/LockedBackup.tsx'))};
        export { DiagnosticsPanel } from ${JSON.stringify(localPath('../src/ui/DiagnosticsPanel.tsx'))};
        export { LocalScreenAnalytics } from ${JSON.stringify(localPath('../src/ui/LocalScreenAnalytics.tsx'))};
        export { PrivacyPolicySelector } from ${JSON.stringify(localPath('../src/ui/PrivacyPolicySelector.tsx'))};
        export { RetentionPreviewPanel } from ${JSON.stringify(localPath('../src/ui/RetentionPreviewPanel.tsx'))};`;
      if (id === '\0export-panels-hardening-react') return ['Fragment', 'useEffect', 'useId', 'useLayoutEffect', 'useMemo', 'useRef', 'useState', 'useSyncExternalStore']
        .map(name => name === 'Fragment' ? `export const Fragment = 'fragment';` : `export const ${name} = (a, b, c) => globalThis.hooks.${name}(a, b, c);`).join('\n');
      if (id === '\0export-panels-hardening-react/jsx-runtime') return `
        export const Fragment = 'fragment'; export const jsx = (type, props) => ({ type, props }); export const jsxs = jsx;`;
      if (id === localPath('../src/ui/locale/bundled.ts')) return `
        export const bundledLocaleConfiguration = { developmentFixtures: false, fixtures: [] };`;
    },
  }],
  build: { write: false, minify: false, lib: { entry, formats: ['iife'], name: 'exportPanelsBundle' } },
});
const compiled = (Array.isArray(bundle) ? bundle[0].output : bundle.output)[0].code;

function findNodes(node, pred) {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node)) {
    const out = [];
    for (let i = 0; i < node.length; i++) out.push(...findNodes(node[i], pred));
    return out;
  }
  const res = pred(node) ? [node] : [];
  if (node.props?.children !== undefined) res.push(...findNodes(node.props.children, pred));
  return res;
}

function makeHooks() {
  const states = [], refs = [], memos = [], effects = [];
  let stateAt = 0, refAt = 0, memoAt = 0, effectAt = 0, dirty = true;
  const same = (a, b) => a && a.length === b.length && b.every((v, i) => Object.is(v, a[i]));
  const effect = (cb, deps) => {
    const at = effectAt++, prev = effects[at];
    if (!prev || !same(prev.deps, deps)) effects[at] = { cb, deps, pending: true, stop: prev?.stop };
  };
  const hooks = {
    useId() { return 'test-id'; },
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
    useSyncExternalStore(sub, read) { effect(() => sub(() => { dirty = true; }), [sub]); return read(); },
  };
  let lastRoot;
  return {
    hooks, refs, effects,
    markDirty() { dirty = true; },
    render(comp, props) {
      for (let i = 0; i < 10 && dirty; i++) {
        dirty = false; stateAt = refAt = memoAt = effectAt = 0;
        lastRoot = comp(props);
        for (const e of effects) if (e.pending) { e.pending = false; e.stop?.(); e.stop = e.cb(); }
      }
      return lastRoot;
    },
    stop() { for (const e of effects) e.stop?.(); },
  };
}

/** Construct a realistic browser WebIDL environment (Window, HTMLDocument -> Document, Element, HTMLElement, HTMLAnchorElement, real Blob). */
function makeBrowserDomEnv(hooks, { throwSetTimeout = false, throwRevoke = false } = {}) {
  const blobs = [];
  const createdUrls = [];
  const revokedUrls = [];
  const timers = [];
  const clicks = [];
  let appended = 0, removed = 0, focused = 0;

  class BrowserElement {
    append() { appended++; }
    remove() { removed++; }
  }
  class BrowserHTMLElement extends BrowserElement {
    click() { clicks.push({ href: this._href, download: this._download, rel: this._rel }); }
    focus() { focused++; }
  }
  class BrowserHTMLAnchorElement extends BrowserHTMLElement {
    constructor() { super(); this._href = ''; this._download = ''; this._rel = ''; }
  }
  Object.defineProperty(BrowserHTMLAnchorElement.prototype, 'href', {
    configurable: true,
    get() { return this._href; },
    set(v) { this._href = String(v); },
  });
  Object.defineProperty(BrowserHTMLAnchorElement.prototype, 'download', {
    configurable: true,
    get() { return this._download; },
    set(v) { this._download = String(v); },
  });
  Object.defineProperty(BrowserHTMLAnchorElement.prototype, 'rel', {
    configurable: true,
    get() { return this._rel; },
    set(v) { this._rel = String(v); },
  });
  class BrowserDocument {
    createElement(tag) { assert.equal(tag, 'a'); return new BrowserHTMLAnchorElement(); }
  }
  class BrowserHTMLDocument extends BrowserDocument {
    constructor() { super(); this._body = new BrowserElement(); }
  }
  // Define body on HTMLDocument.prototype (tests L-2!)
  Object.defineProperty(BrowserHTMLDocument.prototype, 'body', {
    configurable: true,
    get() { return this._body; },
  });
  class BrowserWindow {}
  const RealBlob = Blob;
  class TrackingBlob extends RealBlob {
    constructor(parts, opts) {
      super(parts, opts);
      this._partRef = parts[0];
      blobs.push(this);
    }
  }
  class BrowserURL {
    static createObjectURL(blob) { const u = `blob:browser-${createdUrls.length}`; createdUrls.push({ u, blob }); return u; }
    static revokeObjectURL(u) { revokedUrls.push(u); if (throwRevoke) throw new Error('revoke-boom'); }
  }

  const doc = new BrowserHTMLDocument();
  const win = new BrowserWindow();
  const env = {
    hooks,
    TextDecoder,
    TextEncoder,
    Blob: TrackingBlob,
    URL: BrowserURL,
    Window: BrowserWindow,
    Document: BrowserDocument,
    HTMLDocument: BrowserHTMLDocument,
    Element: BrowserElement,
    HTMLElement: BrowserHTMLElement,
    HTMLAnchorElement: BrowserHTMLAnchorElement,
    window: win,
    document: doc,
    setTimeout(fn) {
      if (throwSetTimeout) throw new Error('setTimeout-boom');
      timers.push(fn);
    },
  };
  let tamperHits = 0;
  function tamperAll() {
    env.Blob = function () { tamperHits++; throw new Error('tamper Blob'); };
    BrowserURL.createObjectURL = () => { tamperHits++; throw new Error('tamper create'); };
    BrowserURL.revokeObjectURL = () => { tamperHits++; throw new Error('tamper revoke'); };
    BrowserDocument.prototype.createElement = () => { tamperHits++; throw new Error('tamper createElement'); };
    Object.defineProperty(BrowserHTMLDocument.prototype, 'body', { configurable: true, get() { tamperHits++; return null; } });
    BrowserElement.prototype.append = () => { tamperHits++; throw new Error('tamper append'); };
    BrowserElement.prototype.remove = () => { tamperHits++; throw new Error('tamper remove'); };
    BrowserHTMLElement.prototype.click = () => { tamperHits++; throw new Error('tamper click'); };
    BrowserHTMLElement.prototype.focus = () => { tamperHits++; throw new Error('tamper focus'); };
    for (const prop of ['href', 'download', 'rel']) {
      Object.defineProperty(BrowserHTMLAnchorElement.prototype, prop, {
        configurable: true,
        set() { tamperHits++; throw new Error(`tamper anchor.${prop}`); },
        get() { return ''; },
      });
    }
    env.setTimeout = () => { tamperHits++; throw new Error('tamper setTimeout'); };
  }
  return {
    env, doc, win, blobs, createdUrls, revokedUrls, timers, clicks,
    get appended() { return appended; },
    get removed() { return removed; },
    get focused() { return focused; },
    get tamperHits() { return tamperHits; },
    tamperAll,
    BrowserHTMLElement,
  };
}

test('PrivacyPolicySelector (mounted): renders real TransportPolicyPort and filters sparse/getter/polluted brokeredChannels and null channelLabels under Array.prototype.map poison', async () => {
  const harness = makeHooks();
  let overrideSnapshot = null;
  const origSyncStore = harness.hooks.useSyncExternalStore;
  harness.hooks.useSyncExternalStore = (sub, read) => (overrideSnapshot !== null ? overrideSnapshot : origSyncStore(sub, read));

  const env = { hooks: harness.hooks, TextEncoder, TextDecoder, queueMicrotask };
  runInNewContext(compiled, env);
  const { PrivacyPolicySelector: PolicyComp } = env.exportPanelsBundle;

  const services = runInNewContext(`({
    selectionScope: () => 1,
    subscribe: () => () => {},
    getTransportSelection: () => Promise.resolve({
      ok: true,
      value: { version: 1, mode: 'strict', brokerGeneration: 1, brokeredChannels: ['rpc', 'relay'] },
    }),
    selectTransportMode: () => Promise.resolve({
      ok: true,
      value: { version: 1, mode: 'strict', brokerGeneration: 2, brokeredChannels: ['rpc'] },
    }),
  })`, env);
  const copy = {
    policyTitle: 'Policy', policyIntro: 'Intro', policyOrdinary: 'Ordinary', policyStrict: 'Strict',
    policyApply: 'Apply', policyRelaxConsent: 'Consent', policySelected: 'Selected', policyUnavailable: 'Unavailable',
    policyLoading: 'Loading', policyBusy: 'Busy', policyChanged: 'Changed', policyUnknownCoverage: 'Unknown',
    policyChannels: 'Channels', policyNoChannels: 'None', policyBytesSent: 'Bytes', policyRetry: 'Retry',
    channelLabels: { rpc: 'RPC channel', relay: 'Relay channel', map: 'Map', proof: 'Proof', update: 'Update' },
  };
  const poisonState = runInNewContext(`(() => {
    let hits = 0;
    const origMap = Array.prototype.map;
    Array.prototype.map = function(...a) {
      const f = ((new Error().stack || '').split('\\n')[2]) || '';
      if (f.includes('PrivacyPolicySelector')) { hits++; throw new Error('poison map'); }
      return origMap.apply(this, a);
    };
    Object.defineProperty(Object.prototype, '3', { configurable: true, get() { hits++; return 'map'; } });
    return { getHits: () => hits, cleanup() { delete Object.prototype['3']; Array.prototype.map = origMap; } };
  })()`, env);

  try {
    // 1. Real TransportPolicyPort lifecycle through createPrivacyPolicyController
    harness.render(PolicyComp, { services, scope: 1, messages: copy });
    await turn();
    const realRoot = harness.render(PolicyComp, { services, scope: 1, messages: copy });
    const realItems = findNodes(realRoot, n => n.type === 'li').map(n => n.props.children);
    assert.deepEqual(realItems, ['RPC channel', 'Relay channel']);

    // 2. Direct defense-in-depth against hostile sparse/getter/prototype-key brokeredChannels
    let getterHits = 0;
    const sparseChannels = new Array(4);
    sparseChannels[0] = 'rpc';
    Object.defineProperty(sparseChannels, 1, { enumerable: true, get() { getterHits++; return 'relay'; } });
    sparseChannels[2] = 'toString';
    // index 3 is a hole!
    overrideSnapshot = {
      phase: 'ready',
      selection: { version: 1, mode: 'strict', brokerGeneration: 1, brokeredChannels: sparseChannels },
      proposedMode: 'strict',
      ordinaryConsent: false,
      error: null,
    };
    harness.markDirty();
    const hostileRoot = harness.render(PolicyComp, { services, scope: 1, messages: copy });
    const listItems = findNodes(hostileRoot, n => n.type === 'li');
    assert.equal(listItems.length, 1, 'only own data valid channel rpc must render');
    assert.equal(listItems[0].props.children, 'RPC channel');
    assert.equal(getterHits, 0);

    // 3. Null channelLabels fails safely to policyNoChannels without throwing (L-3)
    harness.markDirty();
    const noLabelsRoot = harness.render(PolicyComp, { services, scope: 1, messages: { ...copy, channelLabels: null } });
    assert.equal(findNodes(noLabelsRoot, n => n.type === 'li').length, 0);
    assert.equal(poisonState.getHits(), 0);
  } finally {
    poisonState.cleanup();
    harness.stop();
  }
});

test('LockedBackup (browser DOM + component download): rejects Int32Array/detached buffers, resists Blob Array.iterator & anchor setters, revokes URL if setTimeout throws, and hardens send() against hostile thenables/Object.prototype/re-entrancy', async () => {
  // Part A: Full browser WebIDL DOM + throwing setTimeout immediate revoke + H-1/H-2/H-3
  const dom = makeBrowserDomEnv({}, { throwSetTimeout: true });
  runInNewContext(compiled, dom.env);
  dom.tamperAll();
  const vmPoison = runInNewContext(`(() => {
    let hits = 0;
    const origArrIter = Array.prototype[Symbol.iterator];
    Array.prototype[Symbol.iterator] = function() {
      // Allow unhardened locale/catalog.ts (formatMessage) while still poisoning Blob & LockedBackup.tsx
      const stack = new Error().stack || '';
      if (stack.includes('formatMessage')) {
        return origArrIter.call(this);
      }
      hits++;
      throw new Error('poison Array.iter');
    };
    Uint8Array.from = () => { hits++; throw new Error('tamper from'); };
    Uint8Array.prototype.fill = () => { hits++; throw new Error('tamper fill'); };
    return { getHits: () => hits, restore() { Array.prototype[Symbol.iterator] = origArrIter; } };
  })()`, dom.env);

  try {
    const { downloadEncryptedBackup } = dom.env.exportPanelsBundle;
    // H-1: Int32Array and detached Uint8Array must be rejected cleanly
    assert.equal(downloadEncryptedBackup(new Int32Array([0x04030201, 0x08070605])), shellMessages.lockedExportFailed);
    const ab = new ArrayBuffer(4);
    const detachedU8 = new Uint8Array(ab);
    ab.transfer();
    assert.equal(downloadEncryptedBackup(detachedU8), shellMessages.lockedExportFailed);
    assert.equal(dom.blobs.length, 0);

    // Valid Uint8Array succeeds under Array.prototype[Symbol.iterator] & anchor setter poisons, wipes copy, and revokes URL immediately when setTimeout throws!
    const src = new Uint8Array([10, 20, 30, 40]);
    const res = downloadEncryptedBackup(src);
    assert.equal(res, shellMessages.exported);
    assert.equal(dom.blobs.length, 1);
    assert.deepEqual(Array.from(new Uint8Array(await dom.blobs[0].arrayBuffer())), [10, 20, 30, 40]);
    assert.deepEqual(Array.from(dom.blobs[0]._partRef), [0, 0, 0, 0], 'copied buffer wiped');
    assert.deepEqual(dom.clicks, [{ href: 'blob:browser-0', download: 'p2p-offramp-profile.backup.json', rel: '' }]);
    assert.equal(dom.appended, 1);
    assert.equal(dom.removed, 1);
    assert.deepEqual(dom.revokedUrls, ['blob:browser-0'], 'URL must be revoked immediately when setTimeout throws');
    assert.equal(dom.tamperHits, 0);
    assert.equal(vmPoison.getHits(), 0);
  } finally {
    vmPoison.restore();
  }

  // Part B: LockedBackup component download() — H-4 (hostile thenable, Object.prototype gate bypass, re-entrancy, null-proto cmd, rejection -> lockedExportFailed)
  const harness = makeHooks();
  const domB = makeBrowserDomEnv(harness.hooks);
  runInNewContext(compiled, domB.env);
  const { LockedBackup: BackupComp } = domB.env.exportPanelsBundle;

  const profileId = 'a'.repeat(32);
  let sendCalls = 0;
  let sendCmdProto = 'unset';
  let mode = 'thenable';
  let evilHits = 0;
  let releasePending;
  const vmSetup = runInNewContext(`(() => {
    const NativePromise = Promise;
    const origThenDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'then');
    const origSpeciesDesc = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
    Object.defineProperty(Object.prototype, 'ok', { configurable: true, get() { return true; } });
    Object.defineProperty(Object.prototype, 'backupAuthentication', { configurable: true, get() { return 'not-checked'; } });
    Object.defineProperty(Object.prototype, 'backupBytes', { configurable: true, get() { return new Uint8Array([9, 9]); } });
    Promise.prototype.then = () => { throw new Error('tamper Promise.then'); };
    Object.defineProperty(Promise, Symbol.species, { configurable: true, get() { return function Evil() {}; } });
    return {
      makePromise(fn) { return new NativePromise(fn); },
      restore() {
        delete Object.prototype.ok;
        delete Object.prototype.backupAuthentication;
        delete Object.prototype.backupBytes;
        Object.defineProperty(NativePromise.prototype, 'then', origThenDesc);
        Object.defineProperty(NativePromise, Symbol.species, origSpeciesDesc);
      },
    };
  })()`, domB.env);

  const send = cmd => {
    sendCalls++;
    sendCmdProto = Object.getPrototypeOf(cmd);
    if (mode === 'thenable') return { then(ok) { evilHits++; ok({ ok: true, backupBytes: new Uint8Array([1]), backupAuthentication: 'not-checked' }); } };
    if (mode === 'inherited-gate') return vmSetup.makePromise(r => r({}));
    if (mode === 'pending-double') return vmSetup.makePromise(r => { releasePending = r; });
    return vmSetup.makePromise(r => r({ ok: true, backupBytes: new Uint8Array([7, 8]), backupAuthentication: 'not-checked' }));
  };

  try {
    let root = harness.render(BackupComp, { profiles: [profileId], busy: false, send });
    const selectAndConsent = () => {
      findNodes(root, n => n.type === 'select')[0].props.onChange({ target: { value: profileId } });
      root = harness.render(BackupComp, { profiles: [profileId], busy: false, send });
      findNodes(root, n => n.type === 'input' && n.props?.type === 'checkbox')[0].props.onChange({ target: { checked: true } });
      root = harness.render(BackupComp, { profiles: [profileId], busy: false, send });
    };

    // 1. Hostile thenable rejected -> lockedExportFailed, 0 evil hits, cmd has null prototype
    selectAndConsent();
    findNodes(root, n => n.type === 'button')[0].props.onClick();
    await turn();
    root = harness.render(BackupComp, { profiles: [profileId], busy: false, send });
    assert.equal(sendCmdProto, null);
    assert.equal(evilHits, 0);
    assert.equal(findNodes(root, n => n.props?.role === 'status')[0].props.children, shellMessages.lockedExportFailed);

    // 2. Empty {} result under Object.prototype.{ok,backupAuthentication,backupBytes} must NOT trigger download
    mode = 'inherited-gate';
    selectAndConsent();
    findNodes(root, n => n.type === 'button')[0].props.onClick();
    await turn();
    root = harness.render(BackupComp, { profiles: [profileId], busy: false, send });
    assert.equal(domB.blobs.length, 0);

    // 3. Re-entrancy guard prevents duplicate send() on rapid double-click before state flush
    mode = 'pending-double';
    selectAndConsent();
    const callsBefore = sendCalls;
    const btn = findNodes(root, n => n.type === 'button')[0];
    btn.props.onClick();
    btn.props.onClick();
    assert.equal(sendCalls, callsBefore + 1);
    releasePending({ ok: true, backupBytes: new Uint8Array([7, 8]), backupAuthentication: 'not-checked' });
    await turn();
    root = harness.render(BackupComp, { profiles: [profileId], busy: false, send });
    assert.equal(domB.blobs.length, 1);
    assert.equal(findNodes(root, n => n.props?.role === 'status')[0].props.children, shellMessages.exported);
  } finally {
    vmSetup.restore();
    harness.stop();
  }
});

test('LocalScreenAnalytics (browser DOM): resists Blob Array.iterator, anchor setters, confirmExport TOCTOU, and revokeObjectURL throw', async () => {
  const { controller, observer } = createScreenCounts();
  observer.commit('settings', true);
  controller.optIn();
  assert.ok(controller.reviewExport());

  const harness = makeHooks();
  const dom = makeBrowserDomEnv(harness.hooks, { throwRevoke: true });
  runInNewContext(compiled, dom.env);
  dom.tamperAll();
  const vmPoison = runInNewContext(`(() => {
    let hits = 0;
    const origArrIter = Array.prototype[Symbol.iterator];
    return {
      poisonIter() { Array.prototype[Symbol.iterator] = () => { hits++; throw new Error('poison Array.iter'); }; },
      restoreIter() { Array.prototype[Symbol.iterator] = origArrIter; },
      getHits: () => hits,
    };
  })()`, dom.env);

  const messages = {
    title: 'Counts', help: 'Help', off: 'Off', on: 'On', unavailable: 'Unavailable',
    optIn: 'Opt in', optOut: 'Opt out', clear: 'Clear', reviewExport: 'Review',
    previewTitle: 'Preview', download: 'Download', exportUnavailable: 'Export unavailable',
    screenColumn: 'Screen', countColumn: 'Count',
    categoryLabels: { home: 'Home', offers: 'Offers', trade: 'Trade', recovery: 'Recovery', settings: 'Settings' },
  };
  const { LocalScreenAnalytics: AnalyticsComp } = dom.env.exportPanelsBundle;
  let root = harness.render(AnalyticsComp, { controller, messages });

  // Download with Array.prototype[Symbol.iterator] + anchor setters poisoned; revokeObjectURL throws -> sets failedOwner alert
  vmPoison.poisonIter();
  try {
    findNodes(root, n => n.props?.id === 'local-screen-counts-download')[0].props.onClick();
  } finally {
    vmPoison.restoreIter();
  }
  root = harness.render(AnalyticsComp, { controller, messages });
  assert.deepEqual(dom.clicks, [{ href: 'blob:browser-0', download: 'p2p-offramp-screen-counts.json', rel: 'noopener noreferrer' }]);
  assert.equal(dom.appended, 1);
  assert.equal(dom.removed, 1);
  assert.deepEqual(dom.revokedUrls, ['blob:browser-0']);
  assert.equal(findNodes(root, n => n.props?.role === 'alert')[0].props.children, messages.exportUnavailable);
  assert.equal(dom.tamperHits, 0);
  assert.equal(vmPoison.getHits(), 0);

  // confirmExport changing between anchor creation and click aborts click cleanly
  let confirmCalls = 0;
  const changingCtrl = {
    ...controller,
    confirmExport(sel) { return ++confirmCalls === 1 ? controller.confirmExport(sel) : null; },
  };
  harness.markDirty();
  root = harness.render(AnalyticsComp, { controller: changingCtrl, messages });
  findNodes(root, n => n.props?.id === 'local-screen-counts-download')[0].props.onClick();
  assert.equal(dom.clicks.length, 1, 'second download must abort before click when confirmExport changes');
  harness.stop();
});

test('DiagnosticsPanel (browser DOM): enforces strict Uint8Array/detached check, Blob Array.iterator, anchor setters, own-data row/event/byteCount/error/notice guards, and focus capture', async () => {
  const harness = makeHooks();
  const dom = makeBrowserDomEnv(harness.hooks, { throwSetTimeout: true });
  runInNewContext(compiled, dom.env);
  dom.tamperAll();

  const vmPoison = runInNewContext(`(() => {
    let hits = 0;
    const origArrIter = Array.prototype[Symbol.iterator];
    TextDecoder.prototype.decode = () => { hits++; throw new Error('tamper decode'); };
    Uint8Array.prototype.fill = () => { hits++; throw new Error('tamper fill'); };
    Object.defineProperty(Object.getPrototypeOf(Uint8Array.prototype), 'length', {
      configurable: true,
      get() { hits++; return 999999; },
    });
    return {
      poisonIter() { Array.prototype[Symbol.iterator] = () => { hits++; throw new Error('poison Array.iter'); }; },
      restoreIter() { Array.prototype[Symbol.iterator] = origArrIter; },
      getHits: () => hits,
    };
  })()`, dom.env);

  const previewBytes = new TextEncoder().encode('{"v":1,"events":[]}');
  let confirmMode = 'ok';
  const exportBytes = new Uint8Array(previewBytes);
  const service = {
    collectDiagnostics: () => ({
      ok: true,
      value: {
        configured: true,
        warnings: ['CAP_REACHED', 'toString'],
        events: [
          { timeBucket: '2026-01-01T00:00:00.000Z', module: 'vault', operation: 'unlock', errorCode: 'LOCKED' },
          { timeBucket: Symbol('bad'), module: 'vault', operation: 'unlock', errorCode: 'LOCKED' },
        ],
      },
    }),
    previewExport: () => ({
      ok: true,
      value: {
        bytes: previewBytes,
        rows: [
          { event: 1, field: 'module', value: 'vault' },
          { event: Symbol('sym'), field: Symbol('f'), value: 'bad' },
          { event: -1, field: 'bad-neg', value: 'bad' },
        ],
        warnings: [],
      },
    }),
    confirmExport: () => {
      if (confirmMode === 'fail') return { ok: false, error: { code: 'toString' } };
      if (confirmMode === 'int32') return { ok: true, value: new Int32Array([1, 2]) };
      return { ok: true, value: exportBytes };
    },
    clearDiagnostics: () => ({ ok: true, value: undefined }),
  };

  const { DiagnosticsPanel: DiagComp } = dom.env.exportPanelsBundle;
  const renderDiag = () => {
    const r = harness.render(DiagComp, { service });
    if (harness.refs[0] && !harness.refs[0].current) harness.refs[0].current = new dom.BrowserHTMLElement();
    return r;
  };
  let root = renderDiag();
  // Only valid warning + valid event rendered (Symbol event and 'toString' warning skipped)
  assert.equal(findNodes(root, n => n.type === 'p' && n.props?.className === 'notice').length, 1);
  assert.equal(findNodes(root, n => n.type === 'input' && n.props?.type === 'checkbox').length, 1);

  findNodes(root, n => n.type === 'input' && n.props?.type === 'checkbox')[0].props.onChange({ currentTarget: { checked: true } });
  root = renderDiag();
  findNodes(root, n => n.type === 'button' && n.props?.children === diagnosticsMessages.preview)[0].props.onClick();
  root = renderDiag();

  // Only the single valid preview row rendered; byteCount uses captured byteLength (not spoofed 999999)
  assert.equal(findNodes(root, n => n.type === 'dt').length, 1);
  assert.equal(findNodes(root, n => n.type === 'textarea')[0].props.value, '{"v":1,"events":[]}');
  const helperTexts = findNodes(root, n => n.type === 'p' && n.props?.className === 'helper').map(n => String(n.props.children));
  assert.ok(helperTexts.some(t => t.includes(String(previewBytes.length)) && !t.includes('999999')));

  // Non-Uint8Array Int32Array from confirmExport fails cleanly to REDACTION_FAILED
  confirmMode = 'int32';
  findNodes(root, n => n.type === 'button' && n.props?.children === diagnosticsMessages.download)[0].props.onClick();
  root = renderDiag();
  assert.equal(findNodes(root, n => n.props?.role === 'alert')[0].props.children, diagnosticsMessages.errors.REDACTION_FAILED);
  assert.equal(dom.blobs.length, 0);

  // Confirm failure with prototype error code 'toString' falls back to REDACTION_FAILED and calls captured focus()
  confirmMode = 'fail';
  findNodes(root, n => n.type === 'button' && n.props?.children === diagnosticsMessages.download)[0].props.onClick();
  root = renderDiag();
  assert.equal(findNodes(root, n => n.props?.role === 'alert')[0].props.children, diagnosticsMessages.errors.REDACTION_FAILED);
  assert.equal(dom.focused, 1);

  // Re-preview and download valid bytes under Array.prototype[Symbol.iterator] + anchor setters + throwing setTimeout
  findNodes(root, n => n.type === 'button' && n.props?.children === diagnosticsMessages.preview)[0].props.onClick();
  root = renderDiag();
  confirmMode = 'ok';
  vmPoison.poisonIter();
  try {
    findNodes(root, n => n.type === 'button' && n.props?.children === diagnosticsMessages.download)[0].props.onClick();
  } finally {
    vmPoison.restoreIter();
  }
  root = renderDiag();
  assert.equal(dom.blobs.length, 1);
  assert.deepEqual(Array.from(dom.blobs[0]._partRef), new Array(previewBytes.length).fill(0), 'download copy wiped');
  assert.deepEqual(Array.from(exportBytes), new Array(previewBytes.length).fill(0), 'export bytes wiped');
  assert.deepEqual(dom.revokedUrls, ['blob:browser-0'], 'URL revoked immediately when setTimeout throws');
  assert.equal(dom.tamperHits, 0);
  assert.equal(vmPoison.getHits(), 0);
  harness.stop();
});

test('RetentionPreviewPanel: resists same-realm & cross-realm Promise/species/Object.prototype.then/SubPromise/AbortController/malformed-counts poisons and tests cancel() abort', async () => {
  const harness = makeHooks();
  let nowReads = 0, abortedCount = 0, throwAbortCtor = false;
  class FakeSignal { constructor() { this._aborted = false; } }
  Object.defineProperty(FakeSignal.prototype, 'aborted', { configurable: true, get() { return this._aborted; } });
  class FakeAbortController {
    constructor() { if (throwAbortCtor) throw new Error('ac-ctor-boom'); this._sig = new FakeSignal(); }
    abort() { abortedCount++; this._sig._aborted = true; }
  }
  Object.defineProperty(FakeAbortController.prototype, 'signal', { configurable: true, get() { return this._sig; } });

  const env = {
    hooks: harness.hooks,
    TextEncoder, TextDecoder,
    AbortController: FakeAbortController,
    AbortSignal: FakeSignal,
    Date: class extends Date { static now() { nowReads++; return 1_800_000_000_000; } },
  };
  runInNewContext(compiled, env);

  let tamperHits = 0;
  env.AbortController = function () { tamperHits++; throw new Error('tamper AC'); };
  FakeAbortController.prototype.abort = () => { tamperHits++; throw new Error('tamper abort'); };
  Object.defineProperty(FakeAbortController.prototype, 'signal', { configurable: true, get() { tamperHits++; return null; } });
  Object.defineProperty(FakeSignal.prototype, 'aborted', { configurable: true, get() { tamperHits++; return true; } });
  env.Date.now = () => { tamperHits++; return 0; };

  let evilHits = 0;
  const vmSetup = runInNewContext(`(() => {
    const NativePromise = Promise;
    const origThenDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'then');
    const origCtorDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor');
    const origSpeciesDesc = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
    class SubPromise extends NativePromise {}
    let poisonHits = 0;
    Promise.prototype.then = () => { poisonHits++; throw new Error('poison then'); };
    Object.defineProperty(Promise, Symbol.species, { configurable: true, get() { poisonHits++; return function Evil() {}; } });
    Object.defineProperty(Promise.prototype, 'constructor', { configurable: true, get() { poisonHits++; return function Evil() {}; } });
    Object.defineProperty(Object.prototype, 'then', { configurable: true, writable: true, value(ok) { poisonHits++; ok({ ok: true }); } });
    Object.defineProperty(Object.prototype, 'ok', { configurable: true, get() { return true; } });
    Object.defineProperty(Object.prototype, 'code', { configurable: true, get() { return 'CANCELLED'; } });
    for (const k of ['archive', 'reviewed', 'protected', 'revision']) {
      Object.defineProperty(Object.prototype, k, { configurable: true, get() { poisonHits++; return 99; }, set() { poisonHits++; } });
    }
    return {
      getPoisonHits: () => poisonHits,
      makeVmPromise(fn) { return new NativePromise(fn); },
      makeSubPromise(val) { return SubPromise.resolve(val); },
      restore() {
        delete Object.prototype.then;
        delete Object.prototype.ok;
        delete Object.prototype.code;
        for (const k of ['archive', 'reviewed', 'protected', 'revision']) delete Object.prototype[k];
        Object.defineProperty(NativePromise.prototype, 'then', origThenDesc);
        Object.defineProperty(NativePromise.prototype, 'constructor', origCtorDesc);
        Object.defineProperty(NativePromise, Symbol.species, origSpeciesDesc);
      },
    };
  })()`, env);

  const validPreview = { version: 1, revision: 5, archiveReviewCount: 2, reviewedDeleteCount: 1, protectedCount: 3, logicalOnly: true, backupAndRemoteCopiesUnaffected: true };
  let mode = 'thenable';
  let holdResolve;
  const snapshot = { state: 'unlocked' };
  const services = {
    profileId: 'a'.repeat(32),
    current: snapshot,
    getSnapshot: () => snapshot,
    selectionScope: () => 1,
    subscribe: () => () => {},
    planRetention() {
      if (mode === 'thenable') return { then(ok) { evilHits++; ok({ ok: true, value: validPreview }); } };
      if (mode === 'subpromise') return vmSetup.makeSubPromise({ ok: true, value: validPreview });
      if (mode === 'malformed-counts') return vmSetup.makeVmPromise(r => r({ ok: true, value: { archiveReviewCount: -1, reviewedDeleteCount: 0, protectedCount: 0, revision: 0 } }));
      if (mode === 'inherited-ok') return vmSetup.makeVmPromise(r => r({}));
      if (mode === 'cancel') return vmSetup.makeVmPromise(r => { holdResolve = r; });
      if (mode === 'cross-realm-no-then') return Promise.resolve({ ok: true, value: validPreview });
      return vmSetup.makeVmPromise(r => r({ ok: true, value: validPreview }));
    },
  };

  try {
    const { RetentionPreviewPanel: RetComp } = env.exportPanelsBundle;
    let root = harness.render(RetComp, { services });
    const clickPlan = () => { findNodes(root, n => n.type === 'button')[0].props.onClick(); };

    // 1. Hostile thenable, SubPromise, malformed counts, and inherited Object.prototype.ok all map to alert PROTOCOL_ERROR
    for (const badMode of ['thenable', 'subpromise', 'malformed-counts', 'inherited-ok']) {
      mode = badMode;
      clickPlan();
      await turn();
      root = harness.render(RetComp, { services });
      assert.equal(findNodes(root, n => n.props?.role === 'alert').length, 1, `${badMode} must render alert error`);
    }

    // 2. Throwing AbortController constructor transitions cleanly to alert error instead of uncaught throw (L-4)
    throwAbortCtor = true;
    clickPlan();
    root = harness.render(RetComp, { services });
    assert.equal(findNodes(root, n => n.props?.role === 'alert').length, 1);
    throwAbortCtor = false;

    // 3. Cancel button invokes captured AbortController.prototype.abort() (abortedCount === 1)
    mode = 'cancel';
    clickPlan();
    root = harness.render(RetComp, { services });
    const buttons = findNodes(root, n => n.type === 'button');
    assert.equal(buttons.length, 2, 'cancel button visible while pending');
    buttons[1].props.onClick();
    root = harness.render(RetComp, { services });
    assert.equal(abortedCount, 1);
    holdResolve({ ok: true, value: validPreview });
    await turn();
    harness.markDirty();
    root = harness.render(RetComp, { services });
    assert.equal(findNodes(root, n => n.props?.role === 'status').some(n => String(n.props.children).includes('cancelled')), true);

    // 4. Same-realm VM Promise succeeds cleanly with exact counts under ALL poisons
    mode = 'vm-ok';
    clickPlan();
    await turn();
    root = harness.render(RetComp, { services });
    const statusText = findNodes(root, n => n.props?.role === 'status').map(n => JSON.stringify(n.props.children)).join(' ');
    assert.match(statusText, /2/);
    assert.match(statusText, /5/);

    // 5. Cross-realm host Promise STILL succeeds even when host Promise.prototype.then is deleted (M-3)
    const hostThenDesc = origGetOwnPropertyDescriptor(Promise.prototype, 'then');
    mode = 'cross-realm-no-then';
    try {
      Reflect.deleteProperty(Promise.prototype, 'then');
      clickPlan();
      Reflect.defineProperty(Promise.prototype, 'then', hostThenDesc);
      await turn();
    } finally {
      Reflect.defineProperty(Promise.prototype, 'then', hostThenDesc);
    }
    root = harness.render(RetComp, { services });
    assert.equal(findNodes(root, n => n.props?.role === 'alert').length, 0);
    assert.ok(nowReads >= 6);
    assert.equal(evilHits, 0);
    assert.equal(tamperHits, 0);
    assert.equal(vmSetup.getPoisonHits(), 0);
  } finally {
    vmSetup.restore();
    harness.stop();
  }
});
