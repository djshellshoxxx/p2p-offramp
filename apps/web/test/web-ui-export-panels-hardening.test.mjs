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
import { PrivacyPolicySelector } from '../src/ui/PrivacyPolicySelector.tsx';
import { LockedBackup, downloadEncryptedBackup } from '../src/ui/LockedBackup.tsx';
import { LocalScreenAnalytics } from '../src/ui/LocalScreenAnalytics.tsx';
import { DiagnosticsPanel } from '../src/ui/DiagnosticsPanel.tsx';
import { RetentionPreviewPanel } from '../src/ui/RetentionPreviewPanel.tsx';
import { createScreenCounts } from '../src/analytics/screen-counts.ts';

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
// 1. apps/web/src/qr/display.tsx (QrSymbol)
// ============================================================================

test('QrSymbol: resists Array.push/join and sparse Object.prototype[0] poisons and refuses malformed/oversized matrices', () => {
  const validMatrix = { size: 3, rows: ['101', '010', '111'] };
  const c = { hits: 0, log: [] };
  const target = 'apps/web/src/qr/display.tsx';
  const sparseRows = new Array(3);
  const out = runWithPoisonsSync([
    [Array.prototype, 'push', scopedMethodPoison(c, 'Array.prototype.push', Array.prototype.push, target)],
    [Array.prototype, 'join', scopedMethodPoison(c, 'Array.prototype.join', Array.prototype.join, target)],
    [Number, 'isSafeInteger', scopedMethodPoison(c, 'Number.isSafeInteger', Number.isSafeInteger, target)],
    [Object.prototype, '0', scopedIndexPoison(c, target, '111')],
  ], () => ({
    ok: renderToStaticMarkup(createElement(QrSymbol, { matrix: validMatrix, label: 'QR' })),
    badSize: renderToStaticMarkup(createElement(QrSymbol, { matrix: { size: 999999, rows: [] }, label: 'Bad' })),
    negSize: renderToStaticMarkup(createElement(QrSymbol, { matrix: { size: -1, rows: [] }, label: 'Bad' })),
    sparse: renderToStaticMarkup(createElement(QrSymbol, { matrix: { size: 3, rows: sparseRows }, label: 'Sparse' })),
    mismatch: renderToStaticMarkup(createElement(QrSymbol, { matrix: { size: 3, rows: ['101'] }, label: 'Mismatch' })),
  }));
  assert.match(out.ok, /viewBox="0 0 11 11"/);
  assert.match(out.ok, /M4 4h1v1h-1zM6 4h1v1h-1zM5 5h1v1h-1zM4 6h3v1h-3z/);
  assert.equal(out.badSize, '');
  assert.equal(out.negSize, '');
  assert.equal(out.sparse, '');
  assert.equal(out.mismatch, '');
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
// 3. apps/web/src/ui/trade/TradeSummary.tsx
// ============================================================================

test('TradeSummary: passes null-prototype rate input without inheriting Object.prototype poisons', () => {
  const review = {
    amountBaseUnits: '1000000000000000000',
    acceptBeforeSeconds: '1700000000',
    escrowExpirySeconds: '1700086400',
    asset: { id: 'ETH', decimals: 18 },
    agreement: { fiatMinorUnits: '250000', fiatScale: 2, fiatCurrency: 'USD' },
  };
  const c = { hits: 0, log: [] };
  const html = runWithPoisonsSync([
    [Object.prototype, 'amountBaseUnits', setterPoison(c, 'Object.prototype.amountBaseUnits')],
    [Object.prototype, 'decimals', setterPoison(c, 'Object.prototype.decimals')],
    [Object.prototype, 'fiatMinorUnits', setterPoison(c, 'Object.prototype.fiatMinorUnits')],
    [Object.prototype, 'fiatScale', setterPoison(c, 'Object.prototype.fiatScale')],
  ], () => renderToStaticMarkup(createElement(TradeSummary, { review, nowSeconds: '1699990000' })));
  assert.match(html, /1 ETH/);
  assert.match(html, /2500\.00 USD/);
  assert.equal(c.hits, 0, `unexpected hits: ${c.log.join(', ')}`);
});

// ============================================================================
// 4. apps/web/src/ui/PrivacyPolicySelector.tsx
// ============================================================================

test('PrivacyPolicySelector: resists Array.map and sparse/inherited channelLabels poisons', () => {
  const copy = {
    policyTitle: 'Policy', policyIntro: 'Intro', policyOrdinary: 'Ordinary', policyStrict: 'Strict',
    policyApply: 'Apply', policyRelaxConsent: 'Consent', policySelected: 'Selected', policyUnavailable: 'Unavailable',
    policyLoading: 'Loading', policyBusy: 'Busy', policyChanged: 'Changed', policyUnknownCoverage: 'Unknown',
    policyChannels: 'Channels', policyNoChannels: 'None', policyBytesSent: 'Bytes', policyRetry: 'Retry',
    channelLabels: { rpc: 'RPC channel', relay: 'Relay channel', map: 'Map', proof: 'Proof', update: 'Update' },
  };
  const c = { hits: 0, log: [] };
  const target = 'apps/web/src/ui/PrivacyPolicySelector.tsx';
  const html = runWithPoisonsSync([
    [Array.prototype, 'map', scopedMethodPoison(c, 'Array.prototype.map', Array.prototype.map, target)],
    [Object.prototype, 'poisonChannel', setterPoison(c, 'Object.prototype.poisonChannel')],
  ], () => renderToStaticMarkup(createElement(PrivacyPolicySelector, { services: null, messages: copy })));
  assert.match(html, /Policy/);
  assert.equal(c.hits, 0, `unexpected hits: ${c.log.join(', ')}`);
});

// ============================================================================
// 5. apps/web/src/ui/LockedBackup.tsx
// ============================================================================

test('LockedBackup: resists Array.includes/map and sparse Object.prototype[0] poisons during SSR', () => {
  const c = { hits: 0, log: [] };
  const target = 'apps/web/src/ui/LockedBackup.tsx';
  const sparseProfiles = new Array(2);
  sparseProfiles[1] = 'a'.repeat(32);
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
  assert.doesNotMatch(html, /POISON_PROFILE/);
  assert.equal(c.hits, 0, `unexpected hits: ${c.log.join(', ')}`);
});

// ============================================================================
// 6. apps/web/src/ui/LocalScreenAnalytics.tsx
// ============================================================================

test('LocalScreenAnalytics: resists Array.map, Object.hasOwn, and Number.isSafeInteger poisons during SSR', () => {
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
// 7–8. VM Interactive Bundle: LockedBackup download, LocalScreenAnalytics download,
//      DiagnosticsPanel download/zeroize/lookup, RetentionPreviewPanel AbortController/Date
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
        export { downloadEncryptedBackup } from ${JSON.stringify(localPath('../src/ui/LockedBackup.tsx'))};
        export { DiagnosticsPanel } from ${JSON.stringify(localPath('../src/ui/DiagnosticsPanel.tsx'))};
        export { LocalScreenAnalytics } from ${JSON.stringify(localPath('../src/ui/LocalScreenAnalytics.tsx'))};
        export { RetentionPreviewPanel } from ${JSON.stringify(localPath('../src/ui/RetentionPreviewPanel.tsx'))};`;
      if (id === '\0export-panels-hardening-react') return ['Fragment', 'useEffect', 'useLayoutEffect', 'useMemo', 'useRef', 'useState', 'useSyncExternalStore']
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

test('LockedBackup downloadEncryptedBackup: captures URL/Blob/Uint8Array/document/setTimeout intrinsics and wipes copied buffer', () => {
  const capturedParts = [];
  const createdUrls = [];
  const revokedUrls = [];
  const timers = [];
  let clicked = 0, removed = 0, appended = 0;

  class FakeBlob {
    constructor(parts, opts) {
      // Capture reference to parts[0] to assert zeroization after download returns, and snapshot bytes before wipe
      this._partRef = parts[0];
      this._snapshot = Uint8Array.from(parts[0]);
      this._type = opts?.type;
      capturedParts.push(this);
    }
  }
  class FakeAnchor {
    constructor() { this.href = ''; this.download = ''; }
    click() { clicked++; }
    remove() { removed++; }
  }
  class FakeDocument {
    constructor() { this.body = { append() { appended++; } }; }
    createElement(tag) { assert.equal(tag, 'a'); return new FakeAnchor(); }
  }
  const fakeUrl = {
    createObjectURL(blob) { const u = `blob:locked-${createdUrls.length}`; createdUrls.push({ u, blob }); return u; },
    revokeObjectURL(u) { revokedUrls.push(u); },
  };
  const env = {
    hooks: {},
    Blob: FakeBlob,
    URL: fakeUrl,
    Document: FakeDocument,
    HTMLAnchorElement: FakeAnchor,
    document: new FakeDocument(),
    setTimeout(fn) { timers.push(fn); },
  };
  runInNewContext(compiled, env);

  // Tamper ALL globals/prototypes AFTER module load!
  let tamperHits = 0;
  env.Blob = function () { tamperHits++; throw new Error('tamper Blob'); };
  env.URL = { createObjectURL() { tamperHits++; throw new Error('tamper create'); }, revokeObjectURL() { tamperHits++; throw new Error('tamper revoke'); } };
  fakeUrl.createObjectURL = () => { tamperHits++; throw new Error('tamper fn create'); };
  fakeUrl.revokeObjectURL = () => { tamperHits++; throw new Error('tamper fn revoke'); };
  FakeDocument.prototype.createElement = () => { tamperHits++; throw new Error('tamper createElement'); };
  FakeAnchor.prototype.click = () => { tamperHits++; throw new Error('tamper click'); };
  FakeAnchor.prototype.remove = () => { tamperHits++; throw new Error('tamper remove'); };
  env.setTimeout = () => { tamperHits++; throw new Error('tamper setTimeout'); };
  runInNewContext(`Uint8Array.from = () => { throw new Error('tamper Uint8Array.from'); }; Uint8Array.prototype.fill = () => { throw new Error('tamper fill'); };`, env);

  const src = new Uint8Array([1, 2, 3, 4]);
  const msg = env.exportPanelsBundle.downloadEncryptedBackup(src);
  assert.match(msg, /Unchecked encrypted file prepared/);
  assert.equal(clicked, 1);
  assert.equal(removed, 1);
  assert.equal(appended, 1);
  assert.equal(timers.length, 1);
  assert.deepEqual(Array.from(capturedParts[0]._snapshot), [1, 2, 3, 4]);
  assert.deepEqual(Array.from(capturedParts[0]._partRef), [0, 0, 0, 0], 'copied backup buffer must be zeroized in finally');
  assert.deepEqual(Array.from(src), [1, 2, 3, 4], 'caller source bytes unchanged');
  timers[0]();
  assert.deepEqual(revokedUrls, ['blob:locked-0']);
  assert.equal(tamperHits, 0);
});

test('LocalScreenAnalytics download: captures Blob/URL/Document/Anchor WebIDL intrinsics and revokes URL', () => {
  const { controller, observer } = createScreenCounts();
  observer.commit('settings', true);
  controller.optIn();
  const preview = controller.reviewExport();
  assert.ok(preview);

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
    useSyncExternalStore(sub, read) { effect(() => sub(() => { dirty = true; }), [sub]); return read(); },
  };
  const clicked = [], revoked = [];
  let removed = 0, appended = 0;
  class FakeBlob { constructor(parts, opts) { this.parts = parts; this.type = opts?.type; } }
  class FakeAnchor {
    constructor() { this.href = ''; this.download = ''; this.rel = ''; }
    click() { clicked.push({ href: this.href, download: this.download, rel: this.rel }); }
    remove() { removed++; }
  }
  class FakeDocument {
    constructor() { this.body = { append() { appended++; } }; }
    createElement(tag) { assert.equal(tag, 'a'); return new FakeAnchor(); }
  }
  const fakeUrl = { createObjectURL: () => 'blob:analytics-0', revokeObjectURL: u => { revoked.push(u); } };
  const env = {
    hooks,
    Blob: FakeBlob,
    URL: fakeUrl,
    Document: FakeDocument,
    HTMLAnchorElement: FakeAnchor,
    document: new FakeDocument(),
  };
  runInNewContext(compiled, env);

  let tamperHits = 0;
  env.Blob = () => { tamperHits++; throw new Error('tamper Blob'); };
  fakeUrl.createObjectURL = () => { tamperHits++; throw new Error('tamper create'); };
  fakeUrl.revokeObjectURL = () => { tamperHits++; throw new Error('tamper revoke'); };
  FakeDocument.prototype.createElement = () => { tamperHits++; throw new Error('tamper createElement'); };
  FakeAnchor.prototype.click = () => { tamperHits++; throw new Error('tamper click'); };
  FakeAnchor.prototype.remove = () => { tamperHits++; throw new Error('tamper remove'); };

  const messages = {
    title: 'Counts', help: 'Help', off: 'Off', on: 'On', unavailable: 'Unavailable',
    optIn: 'Opt in', optOut: 'Opt out', clear: 'Clear', reviewExport: 'Review',
    previewTitle: 'Preview', download: 'Download', exportUnavailable: 'Export unavailable',
    screenColumn: 'Screen', countColumn: 'Count',
    categoryLabels: { home: 'Home', offers: 'Offers', trade: 'Trade', recovery: 'Recovery', settings: 'Settings' },
  };
  const { LocalScreenAnalytics: AnalyticsComp } = env.exportPanelsBundle;
  let root;
  const render = () => {
    for (let i = 0; i < 10 && dirty; i++) {
      dirty = false; stateAt = effectAt = 0;
      root = AnalyticsComp({ controller, messages });
      for (const e of effects) if (e.pending) { e.pending = false; e.stop?.(); e.stop = e.cb(); }
    }
    return root;
  };
  render();
  findNodes(root, n => n.props?.id === 'local-screen-counts-download')[0].props.onClick();
  assert.deepEqual(clicked, [{ href: 'blob:analytics-0', download: 'p2p-offramp-screen-counts.json', rel: 'noopener noreferrer' }]);
  assert.equal(appended, 1);
  assert.equal(removed, 1);
  assert.deepEqual(revoked, ['blob:analytics-0']);
  assert.equal(tamperHits, 0);
  for (const e of effects) e.stop?.();
});

test('DiagnosticsPanel: captures TextDecoder/Uint8Array/Blob/URL/setTimeout intrinsics, wipes download copy, and resists prototype-inherited error/warning/notice keys', async () => {
  const states = [], refs = [], effects = [];
  let stateAt = 0, refAt = 0, effectAt = 0, dirty = true;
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
    useLayoutEffect: effect,
  };

  const blobs = [];
  const revoked = [];
  const timers = [];
  class FakeBlob {
    constructor(parts) { this.part = parts[0]; this.snap = Uint8Array.from(parts[0]); blobs.push(this); }
  }
  class FakeAnchor {
    constructor() { this.href = ''; this.download = ''; }
    click() {}
    remove() {}
  }
  class FakeDocument {
    constructor() { this.body = { append() {} }; }
    createElement() { return new FakeAnchor(); }
  }
  const fakeUrl = {
    createObjectURL() { return 'blob:diag-0'; },
    revokeObjectURL(u) { revoked.push(u); },
  };
  const env = {
    hooks,
    TextDecoder,
    TextEncoder,
    Blob: FakeBlob,
    URL: fakeUrl,
    Document: FakeDocument,
    HTMLAnchorElement: FakeAnchor,
    document: new FakeDocument(),
    setTimeout(fn) { timers.push(fn); },
  };
  runInNewContext(compiled, env);

  // Tamper prototypes & globals AFTER load
  let tamperHits = 0;
  env.Blob = () => { tamperHits++; throw new Error('tamper Blob'); };
  fakeUrl.createObjectURL = () => { tamperHits++; throw new Error('tamper create'); };
  fakeUrl.revokeObjectURL = () => { tamperHits++; throw new Error('tamper revoke'); };
  FakeDocument.prototype.createElement = () => { tamperHits++; throw new Error('tamper createElement'); };
  env.setTimeout = () => { tamperHits++; throw new Error('tamper setTimeout'); };
  runInNewContext(`
    const origMap = Array.prototype.map, origIncludes = Array.prototype.includes, origFilter = Array.prototype.filter;
    const callerFrame = () => { const s = new Error().stack || ''; const lines = s.split('\\n'); return lines[2] || ''; };
    TextDecoder.prototype.decode = () => { throw new Error('tamper decode'); };
    Uint8Array.prototype.fill = () => { throw new Error('tamper fill'); };
    Array.prototype.map = function(...a) { if (callerFrame().includes('DiagnosticsPanel')) throw new Error('tamper map'); return origMap.apply(this, a); };
    Array.prototype.includes = function(...a) { if (callerFrame().includes('DiagnosticsPanel')) throw new Error('tamper includes'); return origIncludes.apply(this, a); };
    Array.prototype.filter = function(...a) { if (callerFrame().includes('DiagnosticsPanel')) throw new Error('tamper filter'); return origFilter.apply(this, a); };
  `, env);

  const previewBytes = new TextEncoder().encode('{"v":1,"events":[]}');
  const exportBytes = new Uint8Array(previewBytes);
  const service = {
    collectDiagnostics: () => ({
      ok: true,
      value: {
        configured: true,
        warnings: ['CAP_REACHED', 'toString'],
        events: [{ timeBucket: '2026-01-01T00:00:00.000Z', module: 'vault', operation: 'unlock', errorCode: 'LOCKED' }],
      },
    }),
    previewExport: () => ({
      ok: true,
      value: { bytes: previewBytes, rows: [{ event: 1, field: 'module', value: 'vault' }], warnings: [] },
    }),
    confirmExport: () => ({ ok: true, value: exportBytes }),
    clearDiagnostics: () => ({ ok: true, value: undefined }),
  };

  const { DiagnosticsPanel: DiagComp } = env.exportPanelsBundle;
  const render = () => {
    let root;
    for (let i = 0; i < 10 && dirty; i++) {
      dirty = false; stateAt = refAt = effectAt = 0;
      root = DiagComp({ service });
      for (const e of effects) if (e.pending) { e.pending = false; e.stop?.(); e.stop = e.cb(); }
    }
    return root;
  };
  let root = render();
  // Verify prototype-inherited warning 'toString' was NOT rendered
  const noticeNodes = findNodes(root, n => n.type === 'p' && n.props?.className === 'notice');
  assert.equal(noticeNodes.length, 1);
  // Select first event checkbox, preview, then download
  const checkbox = findNodes(root, n => n.type === 'input' && n.props?.type === 'checkbox')[0];
  checkbox.props.onChange({ currentTarget: { checked: true } });
  root = render();
  const { diagnosticsMessages } = await import('../src/ui/diagnostics-messages.ts');
  const previewBtn = findNodes(root, n => n.type === 'button' && n.props?.children === diagnosticsMessages.preview)[0];
  assert.ok(previewBtn);
  previewBtn.props.onClick();
  root = render();
  const textarea = findNodes(root, n => n.type === 'textarea')[0];
  assert.equal(textarea.props.value, '{"v":1,"events":[]}');
  const dlBtn = findNodes(root, n => n.type === 'button' && n.props?.children === diagnosticsMessages.download)[0];
  assert.ok(dlBtn);
  dlBtn.props.onClick();
  root = render();

  assert.equal(blobs.length, 1);
  assert.deepEqual(Array.from(blobs[0].part), new Array(previewBytes.length).fill(0), 'copied download bytes must be zeroized');
  assert.deepEqual(Array.from(exportBytes), new Array(previewBytes.length).fill(0), 'export bytes must be zeroized');
  assert.equal(timers.length, 1);
  timers[0]();
  assert.deepEqual(revoked, ['blob:diag-0']);
  assert.equal(tamperHits, 0);
  for (const e of effects) e.stop?.();
});

test('RetentionPreviewPanel: captures AbortController/Date.now intrinsics and passes null-prototype locale vars', async () => {
  const states = [], refs = [], effects = [];
  let stateAt = 0, refAt = 0, effectAt = 0, dirty = true;
  const same = (a, b) => a && a.length === b.length && b.every((v, i) => Object.is(v, a[i]));
  const effect = (cb, deps) => {
    const at = effectAt++, prev = effects[at];
    if (!prev || !same(prev.deps, deps)) effects[at] = { cb, deps, pending: true, stop: prev?.stop };
  };
  const hooks = {
    useState(init) { const at = stateAt++; if (!(at in states)) states[at] = typeof init === 'function' ? init() : init;
      return [states[at], v => { const n = typeof v === 'function' ? v(states[at]) : v; if (!Object.is(n, states[at])) { states[at] = n; dirty = true; } }]; },
    useRef(init) { const at = refAt++; return refs[at] ??= { current: init }; },
    useLayoutEffect: effect,
    useSyncExternalStore(sub, read) { effect(() => sub(() => { dirty = true; }), [sub]); return read(); },
  };
  let nowReads = 0;
  let abortedCount = 0;
  class FakeSignal { constructor() { this._aborted = false; } }
  Object.defineProperty(FakeSignal.prototype, 'aborted', { configurable: true, get() { return this._aborted; } });
  class FakeAbortController {
    constructor() { this.signal = new FakeSignal(); }
    abort() { abortedCount++; this.signal._aborted = true; }
  }
  const env = {
    hooks,
    TextEncoder, TextDecoder,
    AbortController: FakeAbortController,
    AbortSignal: FakeSignal,
    Date: class extends Date { static now() { nowReads++; return 1_800_000_000_000; } },
  };
  runInNewContext(compiled, env);

  // Tamper AbortController, AbortSignal.prototype.aborted, Date.now, and Object.prototype vars AFTER load!
  let tamperHits = 0;
  env.AbortController = function () { tamperHits++; throw new Error('tamper AC'); };
  FakeAbortController.prototype.abort = () => { tamperHits++; throw new Error('tamper abort'); };
  Object.defineProperty(FakeSignal.prototype, 'aborted', { configurable: true, get() { tamperHits++; return true; } });
  env.Date.now = () => { tamperHits++; return 0; };
  runInNewContext(`
    for (const k of ['archive', 'reviewed', 'protected', 'revision']) {
      Object.defineProperty(Object.prototype, k, { configurable: true, get() { throw new Error('poison:' + k); }, set() { throw new Error('poison:' + k); } });
    }
  `, env);

  const snapshot = { state: 'unlocked' };
  let capturedNow = null;
  let capturedSignal = null;
  const services = {
    profileId: 'a'.repeat(32),
    current: snapshot,
    getSnapshot: () => snapshot,
    selectionScope: () => 1,
    subscribe: () => () => {},
    planRetention(nowMs, signal) {
      capturedNow = nowMs;
      capturedSignal = signal;
      return Promise.resolve({
        ok: true,
        value: { version: 1, revision: 5, archiveReviewCount: 2, reviewedDeleteCount: 1, protectedCount: 3, logicalOnly: true, backupAndRemoteCopiesUnaffected: true },
      });
    },
  };

  const { RetentionPreviewPanel: RetComp } = env.exportPanelsBundle;
  const render = () => {
    let root;
    for (let i = 0; i < 10 && dirty; i++) {
      dirty = false; stateAt = refAt = effectAt = 0;
      root = RetComp({ services });
      for (const e of effects) if (e.pending) { e.pending = false; e.stop?.(); e.stop = e.cb(); }
    }
    return root;
  };
  let root = render();
  const planBtn = findNodes(root, n => n.type === 'button')[0];
  planBtn.props.onClick();
  await turn();
  root = render();
  assert.equal(capturedNow, 1_800_000_000_000);
  assert.ok(capturedSignal instanceof FakeSignal);
  assert.equal(nowReads, 1);
  assert.equal(tamperHits, 0);
  for (const e of effects) e.stop?.();
});
