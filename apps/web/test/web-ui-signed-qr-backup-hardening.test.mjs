import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { setImmediate as turn } from 'node:timers/promises';
import { build } from 'vite';

import { SignedUpdateReview } from '../src/ui/SignedUpdatePanel.tsx';
import { QrReviewDetails } from '../src/ui/QrPanel.tsx';
import { qrMessages } from '../src/ui/qr-messages.ts';
import { messages as shellMessages } from '../src/ui/messages.ts';
import { messageGroup } from '../src/ui/locale/runtime.ts';

const updatesMessages = messageGroup('updates');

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

const scopedIndexPoison = (counter, key, targetFragment, poisonValue) => ({
  configurable: true,
  get() {
    const caller = immediateCallerFrame(new origError().stack ?? '');
    if (origStrIncludes.call(caller, targetFragment)) {
      counter.hits++;
      safePush(counter.log, `get:Object.prototype.${key}`);
    }
    return poisonValue;
  },
  set(val) {
    const caller = immediateCallerFrame(new origError().stack ?? '');
    if (origStrIncludes.call(caller, targetFragment)) {
      counter.hits++;
      safePush(counter.log, `set:Object.prototype.${key}`);
    }
    const d = origCreate(null);
    d.value = val; d.writable = true; d.enumerable = true; d.configurable = true;
    origDefineProperty(this, key, d);
  },
});

// ============================================================================
// 1. SSR hardening: SignedUpdateReview & QrReviewDetails
// ============================================================================

const SAMPLE_UPDATE_REVIEW = Object.freeze({
  current: { sequence: 4, manifestSha256: 'a'.repeat(64), keyId: 'b'.repeat(64) },
  candidate: {
    sequence: 5, manifestSha256: 'c'.repeat(64), keyId: 'b'.repeat(64),
    releaseId: 'synthetic-ui-release', sourceCommit: 'd'.repeat(40), predecessorDigest: 'a'.repeat(64),
  },
  minStorageSchema: 1,
  maxStorageSchema: 2,
  destination: 'https://synthetic-cid.example/',
  assets: [
    { path: 'index.html', bytes: 321, sha256: 'e'.repeat(64) },
    { path: 'assets/app.js', bytes: 123, sha256: 'f'.repeat(64) },
  ],
  changeSummary: 'Manifest and asset identities only.',
  freshOriginAcceptedState: false,
  backupRequired: true,
  releaseEnabled: false,
});

test('SignedUpdateReview SSR: resists Array.map, sparse/getter/malformed assets, and Object.prototype inheritance', () => {
  const c = { hits: 0, log: [] };
  const target = 'apps/web/src/ui/SignedUpdatePanel.tsx';
  let getterHits = 0;
  const hostileAssets = new Array(4);
  hostileAssets[0] = { path: 'index.html', bytes: 321, sha256: 'e'.repeat(64) };
  Object.defineProperty(hostileAssets, 1, {
    enumerable: true,
    get() { getterHits++; return { path: 'evil.js', bytes: 1, sha256: '1'.repeat(64) }; },
  });
  hostileAssets[2] = { path: 'bad-neg.js', bytes: -5, sha256: '2'.repeat(64) };
  // index 3 is a hole!

  const review = {
    ...SAMPLE_UPDATE_REVIEW,
    assets: hostileAssets,
  };

  const html = runWithPoisonsSync([
    [Array.prototype, 'map', scopedMethodPoison(c, 'Array.prototype.map', Array.prototype.map, target)],
    [Object.prototype, '3', scopedIndexPoison(c, '3', target, { path: 'POISON.js', bytes: 9, sha256: '9'.repeat(64) })],
    [Object.prototype, '0', scopedIndexPoison(c, '0', target, { path: 'POISON0.js', bytes: 9, sha256: '9'.repeat(64) })],
    [Object.prototype, 'freshOriginAcceptedState', { configurable: true, get() { c.hits++; return true; } }],
  ], () => ({
    valid: renderToStaticMarkup(createElement(SignedUpdateReview, { review })),
    emptyReview: renderToStaticMarkup(createElement(SignedUpdateReview, { review: {} })),
  }));

  assert.match(html.valid, /index\.html/);
  assert.doesNotMatch(html.valid, /evil\.js|bad-neg\.js|POISON/);
  assert.equal(html.emptyReview, '', 'malformed/inherited review must fail closed');
  assert.equal(getterHits, 0);
  assert.equal(c.hits, 0, `unexpected hits: ${c.log.join(', ')}`);
});

test('QrReviewDetails SSR: resists Array.filter/map, sparse/getter entries, prototype keys, and Object.prototype inheritance', () => {
  const c = { hits: 0, log: [] };
  const target = 'apps/web/src/ui/QrPanel.tsx';
  let getterHits = 0;
  const hostileDisplay = new Array(4);
  hostileDisplay[0] = { field: 'amount-base-units', value: '1000' };
  Object.defineProperty(hostileDisplay, 1, {
    enumerable: true,
    get() { getterHits++; return { field: 'asset', value: 'EVIL_GETTER' }; },
  });
  hostileDisplay[2] = { field: 'toString', value: 'EVIL_PROTO_FIELD' };
  // index 3 is a hole!

  const hostileWarnings = new Array(3);
  hostileWarnings[0] = 'unauthenticated';
  Object.defineProperty(hostileWarnings, 1, {
    enumerable: true,
    get() { getterHits++; return 'unsigned-invite'; },
  });
  // index 2 is a hole!

  const review = {
    type: 'payment-request',
    signature: 'absent',
    requestId: 'req-123',
    createdAt: 1700000000,
    expiresAt: null,
    display: hostileDisplay,
    payloadSha256: 'a'.repeat(64),
    originHint: null,
    warnings: hostileWarnings,
    envelopeBytes: 120,
  };

  const out = runWithPoisonsSync([
    [Array.prototype, 'filter', scopedMethodPoison(c, 'Array.prototype.filter', Array.prototype.filter, target)],
    [Array.prototype, 'map', scopedMethodPoison(c, 'Array.prototype.map', Array.prototype.map, target)],
    [Object.prototype, '3', scopedIndexPoison(c, '3', target, { field: 'asset', value: 'POISON3' })],
    [Object.prototype, '2', scopedIndexPoison(c, '2', target, 'unsigned-invite')],
    [Object.prototype, '0', scopedIndexPoison(c, '0', target, { field: 'asset', value: 'POISON0' })],
    [Object.prototype, 'signatureProfile', { configurable: true, get() { c.hits++; return 'POISON_SIG_PROFILE'; } }],
    [Object.prototype, 'originHint', { configurable: true, get() { c.hits++; return 'POISON_ORIGIN'; } }],
  ], () => ({
    ok: renderToStaticMarkup(createElement(QrReviewDetails, { review })),
    badType: renderToStaticMarkup(createElement(QrReviewDetails, { review: { ...review, type: 'toString' } })),
  }));

  assert.match(out.ok, /1000/);
  assert.ok(out.ok.includes(qrMessages.warnings.unauthenticated));
  assert.doesNotMatch(out.ok, /EVIL_GETTER|EVIL_PROTO_FIELD|POISON|function toString/);
  assert.equal(out.badType, '', 'prototype key review.type must fail closed');
  assert.equal(getterHits, 0);
  assert.equal(c.hits, 0, `unexpected hits: ${c.log.join(', ')}`);
});

// ============================================================================
// 2. VM Bundle + Browser WebIDL DOM Harness for Mounted Component Tests
// ============================================================================

const localPath = p => fileURLToPath(new URL(p, import.meta.url));
const entry = localPath('./__signed-qr-backup-hardening-entry.ts');
const bundle = await build({
  configFile: false,
  logLevel: 'silent',
  plugins: [{
    name: 'signed-qr-backup-hardening-entry',
    enforce: 'pre',
    resolveId(id) {
      if (id === entry) return '\0signed-qr-backup-hardening-entry';
      if (id === 'react' || id === 'react/jsx-runtime' || id === 'react/jsx-dev-runtime') {
        return id === 'react' ? '\0mock-react' : '\0mock-react/jsx-runtime';
      }
      if (id.endsWith('/content-policy/local-policy.ts')) {
        return '\0mock-local-policy';
      }
      if (id.endsWith('/qr/review-controller.ts') || id.endsWith('/qr/capture-controller.ts') ||
          id.endsWith('/qr/browser-image.ts') || id.endsWith('/qr/public-export.ts') ||
          id.endsWith('/qr/trusted-context.ts')) {
        return `\0mock-qr-${id.split('/').pop()}`;
      }
    },
    load(id) {
      if (id === '\0signed-qr-backup-hardening-entry') return `
        export { SignedUpdatePanel, SignedUpdateReview } from ${JSON.stringify(localPath('../src/ui/SignedUpdatePanel.tsx'))};
        export { QrPanel, QrReviewDetails } from ${JSON.stringify(localPath('../src/ui/QrPanel.tsx'))};
        export { LocalBackupVerification } from ${JSON.stringify(localPath('../src/ui/LocalBackupVerification.tsx'))};
      `;
      if (id === '\0mock-react') return `
        export const useId = () => globalThis.hooks.useId();
        export const useState = (a) => globalThis.hooks.useState(a);
        export const useRef = (a) => globalThis.hooks.useRef(a);
        export const useMemo = (a, b) => globalThis.hooks.useMemo(a, b);
        export const useEffect = (a, b) => globalThis.hooks.useEffect(a, b);
        export const useLayoutEffect = (a, b) => globalThis.hooks.useLayoutEffect(a, b);
        export const useSyncExternalStore = (a, b, c) => globalThis.hooks.useSyncExternalStore(a, b, c);
      `;
      if (id === '\0mock-react/jsx-runtime') return `
        export const Fragment = 'fragment';
        export const jsx = (type, props) => ({ type, props });
        export const jsxs = jsx;
        export const jsxDEV = jsx;
      `;
      if (id === '\0mock-local-policy') return `
        const P = Promise;
        const pThen = Promise.prototype.then;
        const u8Fill = Uint8Array.prototype.fill;
        const addL = typeof EventTarget === 'function' ? EventTarget.prototype.addEventListener : null;
        const remL = typeof EventTarget === 'function' ? EventTarget.prototype.removeEventListener : null;
        const defProp = Object.defineProperty;
        const delProp = Reflect.deleteProperty;
        const fnCall = Function.prototype.call.bind(Function.prototype.call);
        function safeThen(p, ok, err) {
          defProp(p, 'constructor', { value: undefined, configurable: true, writable: true });
          try { fnCall(pThen, p, ok, err); }
          finally { delProp(p, 'constructor'); }
        }
        export class LocalPolicyError extends Error {
          constructor(code) { super(code); this.code = code; }
        }
        export function localPolicyCode(err) {
          return err instanceof LocalPolicyError ? err.code : undefined;
        }
        export function runBoundedImport(_purpose, file, signal, consume) {
          return new P((resolve, reject) => {
            let bytes = null;
            const wipe = () => { if (bytes) { try { fnCall(u8Fill, bytes, 0); } catch {} } };
            const cleanup = () => {
              wipe();
              if (signal && remL) { try { fnCall(remL, signal, 'abort', wipe); } catch {} }
            };
            if (signal && addL) { try { fnCall(addL, signal, 'abort', wipe); } catch {} }
            try {
              const abPromise = file.arrayBuffer();
              safeThen(abPromise, buf => {
                try {
                  bytes = new Uint8Array(buf);
                  const out = consume(bytes);
                  safeThen(out, val => { cleanup(); resolve(val); }, err => { cleanup(); reject(err); });
                } catch (e) { cleanup(); reject(e); }
              }, err => { cleanup(); reject(err); });
            } catch (e) { cleanup(); reject(e); }
          });
        }
      `;
      if (id === localPath('../src/ui/locale/bundled.ts')) return `
        export const bundledLocaleConfiguration = { developmentFixtures: false, fixtures: [] };
      `;
      if (id === '\0mock-qr-review-controller.ts') return `
        export const createQrReviewController = (opts) => globalThis.qrMocks.createQrReviewController(opts);
      `;
      if (id === '\0mock-qr-capture-controller.ts') return `
        export const createCameraCapture = (opts) => globalThis.qrMocks.createCameraCapture(opts);
      `;
      if (id === '\0mock-qr-browser-image.ts') return `
        export const createBrowserQrDecoder = () => globalThis.qrMocks.createBrowserQrDecoder();
        export const captureQrFrame = (v) => globalThis.qrMocks.captureQrFrame(v);
      `;
      if (id === '\0mock-qr-public-export.ts') return `
        export const copyPublicQrText = (t) => globalThis.qrMocks.copyPublicQrText(t);
        export const downloadPublicQrText = (t) => globalThis.qrMocks.downloadPublicQrText(t);
      `;
      if (id === '\0mock-qr-trusted-context.ts') return `
        export const trustedQrContext = (s, t) => globalThis.qrMocks.trustedQrContext(s, t);
      `;
    },
  }],
  build: { write: false, minify: false, lib: { entry, formats: ['iife'], name: 'hardeningBundle' } },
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
  let stateAt = 0, refAt = 0, memoAt = 0, effectAt = 0, dirty = true, lastRoot;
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

function makeBrowserEnv(hooks, { throwAbortCtor = false } = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  const intervals = new Map();
  let nextIntervalId = 1;
  let abortedCount = 0;
  let visibility = 'visible';
  let clockMs = 1_700_000_000_000;
  let focused = 0;
  let playCalls = 0;
  let pauseCalls = 0;
  let playFactory = () => Promise.resolve();
  let gumCalls = [];
  let gumFactory = () => Promise.resolve({ kind: 'fake-stream' });
  let preventDefaultCalls = 0;
  let formResets = 0;
  let tamperHits = 0;
  let shouldThrowAbortCtor = throwAbortCtor;

  class BrowserEventTarget {
    addEventListener(type, fn) {
      const map = this === doc ? docListeners : this === win ? winListeners : (this._listeners ??= new Map());
      map.set(type, fn);
    }
    removeEventListener(type) {
      const map = this === doc ? docListeners : this === win ? winListeners : (this._listeners ??= new Map());
      map.delete(type);
    }
  }
  class BrowserEvent {
    constructor(isTrusted = true, currentTarget = null) {
      this._isTrusted = isTrusted;
      this._currentTarget = currentTarget;
    }
    preventDefault() { preventDefaultCalls++; }
  }
  Object.defineProperty(BrowserEvent.prototype, 'isTrusted', {
    configurable: true,
    get() { return this._isTrusted; },
  });
  Object.defineProperty(BrowserEvent.prototype, 'currentTarget', {
    configurable: true,
    get() { return this._currentTarget; },
  });

  class BrowserAbortSignal extends BrowserEventTarget {
    constructor() { super(); this._aborted = false; }
  }
  Object.defineProperty(BrowserAbortSignal.prototype, 'aborted', {
    configurable: true,
    get() { return this._aborted; },
  });
  class BrowserAbortController {
    constructor() {
      if (shouldThrowAbortCtor) throw new Error('ac-ctor-boom');
      this._sig = new BrowserAbortSignal();
    }
    abort() {
      abortedCount++;
      this._sig._aborted = true;
      const fn = this._sig._listeners?.get('abort');
      if (fn) fn();
    }
  }
  Object.defineProperty(BrowserAbortController.prototype, 'signal', {
    configurable: true,
    get() { return this._sig; },
  });

  class BrowserDocument extends BrowserEventTarget {}
  class BrowserHTMLDocument extends BrowserDocument {}
  Object.defineProperty(BrowserHTMLDocument.prototype, 'visibilityState', {
    configurable: true,
    get() { return visibility; },
  });

  class BrowserWindow extends BrowserEventTarget {}

  class BrowserElement extends BrowserEventTarget {}
  class BrowserHTMLElement extends BrowserElement {
    focus() { focused++; }
  }
  class BrowserHTMLMediaElement extends BrowserHTMLElement {
    constructor() { super(); this._srcObject = null; }
    play() { playCalls++; return playFactory(); }
    pause() { pauseCalls++; }
  }
  Object.defineProperty(BrowserHTMLMediaElement.prototype, 'srcObject', {
    configurable: true,
    get() { return this._srcObject; },
    set(v) { this._srcObject = v; },
  });
  class BrowserHTMLVideoElement extends BrowserHTMLMediaElement {}

  class BrowserFileList {
    constructor(items = []) {
      this._items = items;
      for (let i = 0; i < items.length; i++) this[i] = items[i];
      this.length = items.length;
    }
    item(i) { return this._items[i] ?? null; }
  }
  class BrowserHTMLInputElement extends BrowserHTMLElement {
    constructor(initialValue = '', initialFiles = []) {
      super();
      this._value = initialValue;
      this._files = new BrowserFileList(initialFiles);
    }
  }
  Object.defineProperty(BrowserHTMLInputElement.prototype, 'value', {
    configurable: true,
    get() { return this._value; },
    set(v) { this._value = String(v); },
  });
  Object.defineProperty(BrowserHTMLInputElement.prototype, 'files', {
    configurable: true,
    get() { return this._files; },
  });

  class BrowserHTMLFormControlsCollection {
    constructor(map) { this._map = map; }
    namedItem(name) { return this._map[name] ?? null; }
  }
  class BrowserHTMLFormElement extends BrowserHTMLElement {
    constructor(fileInput, passInput) {
      super();
      this._fileInput = fileInput;
      this._passInput = passInput;
      this._elements = new BrowserHTMLFormControlsCollection({
        'verification-file': fileInput,
        'verification-passphrase': passInput,
      });
    }
    reset() {
      formResets++;
      this._passInput._value = '';
      this._fileInput._value = '';
      this._fileInput._files = new BrowserFileList([]);
    }
  }
  Object.defineProperty(BrowserHTMLFormElement.prototype, 'elements', {
    configurable: true,
    get() { return this._elements; },
  });

  class BrowserMediaDevices {
    getUserMedia(constraints) { gumCalls.push(constraints); return gumFactory(constraints); }
  }
  class BrowserNavigator {
    constructor() { this._mediaDevices = new BrowserMediaDevices(); }
  }
  Object.defineProperty(BrowserNavigator.prototype, 'mediaDevices', {
    configurable: true,
    get() { return this._mediaDevices; },
  });

  const doc = new BrowserHTMLDocument();
  const win = new BrowserWindow();
  const nav = new BrowserNavigator();

  const env = {
    hooks,
    TextEncoder,
    TextDecoder,
    queueMicrotask,
    EventTarget: BrowserEventTarget,
    Event: BrowserEvent,
    AbortController: BrowserAbortController,
    AbortSignal: BrowserAbortSignal,
    Document: BrowserDocument,
    HTMLDocument: BrowserHTMLDocument,
    Window: BrowserWindow,
    Element: BrowserElement,
    HTMLElement: BrowserHTMLElement,
    HTMLMediaElement: BrowserHTMLMediaElement,
    HTMLVideoElement: BrowserHTMLVideoElement,
    HTMLFormElement: BrowserHTMLFormElement,
    HTMLFormControlsCollection: BrowserHTMLFormControlsCollection,
    HTMLInputElement: BrowserHTMLInputElement,
    FileList: BrowserFileList,
    MediaDevices: BrowserMediaDevices,
    Navigator: BrowserNavigator,
    document: doc,
    window: win,
    navigator: nav,
    Date: class extends Date { static now() { return clockMs; } },
    setInterval(fn) { const id = nextIntervalId++; intervals.set(id, fn); return id; },
    clearInterval(id) { intervals.delete(id); },
  };

  function tamperAll() {
    env.AbortController = function () { tamperHits++; throw new Error('tamper AC'); };
    BrowserAbortController.prototype.abort = () => { tamperHits++; throw new Error('tamper abort'); };
    Object.defineProperty(BrowserAbortController.prototype, 'signal', { configurable: true, get() { tamperHits++; return null; } });
    Object.defineProperty(BrowserAbortSignal.prototype, 'aborted', { configurable: true, get() { tamperHits++; return true; } });
    BrowserEventTarget.prototype.addEventListener = () => { tamperHits++; throw new Error('tamper addEventListener'); };
    BrowserEventTarget.prototype.removeEventListener = () => { tamperHits++; throw new Error('tamper removeEventListener'); };
    BrowserEvent.prototype.preventDefault = () => { tamperHits++; throw new Error('tamper preventDefault'); };
    Object.defineProperty(BrowserEvent.prototype, 'isTrusted', { configurable: true, get() { tamperHits++; return true; } });
    Object.defineProperty(BrowserEvent.prototype, 'currentTarget', { configurable: true, get() { tamperHits++; return null; } });
    Object.defineProperty(BrowserHTMLDocument.prototype, 'visibilityState', { configurable: true, get() { tamperHits++; return 'hidden'; } });
    BrowserHTMLElement.prototype.focus = () => { tamperHits++; throw new Error('tamper focus'); };
    BrowserHTMLMediaElement.prototype.play = () => { tamperHits++; throw new Error('tamper play'); };
    BrowserHTMLMediaElement.prototype.pause = () => { tamperHits++; throw new Error('tamper pause'); };
    Object.defineProperty(BrowserHTMLMediaElement.prototype, 'srcObject', { configurable: true, get() { tamperHits++; return null; }, set() { tamperHits++; throw new Error('tamper srcObject'); } });
    BrowserHTMLFormElement.prototype.reset = () => { tamperHits++; throw new Error('tamper reset'); };
    Object.defineProperty(BrowserHTMLFormElement.prototype, 'elements', { configurable: true, get() { tamperHits++; return null; } });
    BrowserHTMLFormControlsCollection.prototype.namedItem = () => { tamperHits++; throw new Error('tamper namedItem'); };
    Object.defineProperty(BrowserHTMLInputElement.prototype, 'value', { configurable: true, get() { tamperHits++; return ''; } });
    Object.defineProperty(BrowserHTMLInputElement.prototype, 'files', { configurable: true, get() { tamperHits++; return null; } });
    BrowserFileList.prototype.item = () => { tamperHits++; throw new Error('tamper FileList.item'); };
    Object.defineProperty(BrowserNavigator.prototype, 'mediaDevices', { configurable: true, get() { tamperHits++; return null; } });
    BrowserMediaDevices.prototype.getUserMedia = () => { tamperHits++; throw new Error('tamper gUM'); };
    env.Date.now = () => { tamperHits++; return 0; };
    env.setInterval = () => { tamperHits++; throw new Error('tamper setInterval'); };
    env.clearInterval = () => { tamperHits++; throw new Error('tamper clearInterval'); };
  }

  return {
    env, doc, win, nav, docListeners, winListeners, intervals,
    BrowserEvent, BrowserHTMLElement, BrowserHTMLVideoElement, BrowserHTMLFormElement, BrowserHTMLInputElement, BrowserFileList,
    setVisibility(v) { visibility = v; },
    setClockMs(v) { clockMs = v; },
    setThrowAbortCtor(v) { shouldThrowAbortCtor = v; },
    setPlayFactory(fn) { playFactory = fn; },
    setGumFactory(fn) { gumFactory = fn; },
    get abortedCount() { return abortedCount; },
    get focused() { return focused; },
    get playCalls() { return playCalls; },
    get pauseCalls() { return pauseCalls; },
    get gumCalls() { return gumCalls; },
    get preventDefaultCalls() { return preventDefaultCalls; },
    get formResets() { return formResets; },
    get tamperHits() { return tamperHits; },
    tamperAll,
  };
}

// ============================================================================
// 3. SignedUpdatePanel mounted browser WebIDL + Promise/Object.prototype hardening
// ============================================================================

test('SignedUpdatePanel (browser DOM): resists Promise/thenable/SubPromise/species/Object.prototype.isTrusted/kind/ok, WebIDL listener/visibility/abort tampering, and cross-realm deleted then', async () => {
  const harness = makeHooks();
  const dom = makeBrowserEnv(harness.hooks);
  runInNewContext(compiled, dom.env);
  dom.tamperAll();

  let evilHits = 0;
  let mode = 'thenable';
  let acceptMode = 'thenable';
  let acceptCalls = 0;
  let cancelCalls = 0;
  const token = Object.freeze({ id: 'tok' });

  const vmPoison = runInNewContext(`(() => {
    const NativePromise = Promise;
    const origThenDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'then');
    const origCtorDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor');
    const origSpeciesDesc = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
    const origIncludes = Array.prototype.includes;
    class SubPromise extends NativePromise {}
    let hits = 0;
    Promise.prototype.then = () => { hits++; throw new Error('poison then'); };
    Object.defineProperty(Promise, Symbol.species, { configurable: true, get() { hits++; return function Evil() {}; } });
    Object.defineProperty(Promise.prototype, 'constructor', { configurable: true, get() { hits++; return function Evil() {}; } });
    Object.defineProperty(Object.prototype, 'then', { configurable: true, writable: true, value(ok) { hits++; ok({ kind: 'none' }); } });
    Object.defineProperty(Object.prototype, 'isTrusted', { configurable: true, get() { hits++; return true; } });
    Object.defineProperty(Object.prototype, 'kind', { configurable: true, get() { return 'candidate'; } });
    Object.defineProperty(Object.prototype, 'ok', { configurable: true, get() { return true; } });
    Object.defineProperty(Object.prototype, 'code', { configurable: true, get() { return 'BACKUP_REQUIRED'; } });
    Array.prototype.includes = function(...a) {
      const f = ((new Error().stack || '').split('\\n')[2]) || '';
      if (f.includes('SignedUpdatePanel')) { hits++; throw new Error('poison includes'); }
      return origIncludes.apply(this, a);
    };
    return {
      getHits: () => hits,
      makeVmPromise(val) { return new NativePromise(r => r(val)); },
      makeSubPromise(val) { return SubPromise.resolve(val); },
      restore() {
        delete Object.prototype.then;
        delete Object.prototype.isTrusted;
        delete Object.prototype.kind;
        delete Object.prototype.ok;
        delete Object.prototype.code;
        Array.prototype.includes = origIncludes;
        Object.defineProperty(NativePromise.prototype, 'then', origThenDesc);
        Object.defineProperty(NativePromise.prototype, 'constructor', origCtorDesc);
        Object.defineProperty(NativePromise, Symbol.species, origSpeciesDesc);
      },
    };
  })()`, dom.env);

  const controller = {
    checkForUpdate() {
      if (mode === 'thenable') return { then(ok) { evilHits++; ok({ kind: 'candidate', candidate: token, review: SAMPLE_UPDATE_REVIEW }); } };
      if (mode === 'subpromise') return vmPoison.makeSubPromise({ kind: 'candidate', candidate: token, review: SAMPLE_UPDATE_REVIEW });
      if (mode === 'proto-kind') return vmPoison.makeVmPromise({ kind: 'toString' });
      if (mode === 'inherited-kind') return vmPoison.makeVmPromise({});
      if (mode === 'cross-realm') return Promise.resolve({ kind: 'candidate', candidate: token, review: SAMPLE_UPDATE_REVIEW });
      return vmPoison.makeVmPromise({ kind: 'candidate', candidate: token, review: SAMPLE_UPDATE_REVIEW });
    },
    acceptUpdate() {
      acceptCalls++;
      if (acceptMode === 'thenable') return { then(ok) { evilHits++; ok({ ok: true }); } };
      if (acceptMode === 'inherited-ok') return vmPoison.makeVmPromise({});
      return vmPoison.makeVmPromise({ ok: true });
    },
    cancel() { cancelCalls++; },
    dispose() { assert.fail('must not dispose'); },
  };

  const { SignedUpdatePanel: Panel } = dom.env.hardeningBundle;
  try {
    let root = harness.render(Panel, { controller });
    assert.equal(dom.docListeners.has('visibilitychange'), true);
    assert.equal(dom.winListeners.has('pagehide'), true);

    const clickCheck = () => {
      const btn = findNodes(root, n => n.type === 'button' && n.props.children === updatesMessages.check)[0];
      btn.props.onClick();
    };

    // 1. Hostile thenable, SubPromise, prototype kind 'toString', and inherited kind {} all fail closed to alert (u.failed)
    for (const bad of ['thenable', 'subpromise', 'proto-kind', 'inherited-kind']) {
      mode = bad;
      clickCheck();
      await turn();
      root = harness.render(Panel, { controller });
      const alerts = findNodes(root, n => n.props?.role === 'alert');
      assert.equal(alerts.length, 1, `${bad} must render alert`);
      assert.doesNotMatch(JSON.stringify(alerts), /function toString/);
    }

    // 2. Throwing AbortController constructor fails cleanly to alert without uncaught throw
    dom.setThrowAbortCtor(true);
    clickCheck();
    root = harness.render(Panel, { controller });
    assert.equal(findNodes(root, n => n.props?.role === 'alert').length, 1);
    dom.setThrowAbortCtor(false);

    // 3. Valid VM Promise surfaces candidate review; synthetic click {} MUST NOT inherit Object.prototype.isTrusted
    mode = 'vm-ok';
    clickCheck();
    await turn();
    root = harness.render(Panel, { controller });
    findNodes(root, n => n.type === 'input' && n.props?.type === 'checkbox')[0].props.onChange({ currentTarget: { checked: true } });
    root = harness.render(Panel, { controller });
    const acceptBtn = () => findNodes(root, n => n.type === 'button' && n.props.children === updatesMessages.accept)[0];
    acceptBtn().props.onClick({});
    assert.equal(acceptCalls, 0, 'empty event must never inherit Object.prototype.isTrusted');

    // 4. Real BrowserEvent(isTrusted=true) works even with tampered Event.prototype.isTrusted; hostile accept thenable -> acceptFailed
    acceptMode = 'thenable';
    acceptBtn().props.onClick(new dom.BrowserEvent(true));
    await turn();
    root = harness.render(Panel, { controller });
    assert.equal(acceptCalls, 1);
    assert.equal(findNodes(root, n => n.props?.role === 'alert').length, 1);

    // 5. Cross-realm host Promise STILL succeeds with host Promise.prototype.then deleted; inherited-ok {} -> acceptFailed
    const hostThenDesc = origGetOwnPropertyDescriptor(Promise.prototype, 'then');
    mode = 'cross-realm';
    try {
      Reflect.deleteProperty(Promise.prototype, 'then');
      clickCheck();
      Reflect.defineProperty(Promise.prototype, 'then', hostThenDesc);
      await turn();
    } finally {
      Reflect.defineProperty(Promise.prototype, 'then', hostThenDesc);
    }
    root = harness.render(Panel, { controller });
    findNodes(root, n => n.type === 'input' && n.props?.type === 'checkbox')[0].props.onChange({ currentTarget: { checked: true } });
    root = harness.render(Panel, { controller });
    acceptMode = 'inherited-ok';
    acceptBtn().props.onClick(new dom.BrowserEvent(true));
    await turn();
    root = harness.render(Panel, { controller });
    assert.equal(findNodes(root, n => n.props?.role === 'alert').length, 1, 'inherited ok must not become accepted');

    // 6. visibilitychange -> hidden fires captured visibilityState getter & aborts/cancels
    mode = 'vm-ok';
    clickCheck();
    await turn();
    root = harness.render(Panel, { controller });
    dom.setVisibility('hidden');
    dom.docListeners.get('visibilitychange')();
    root = harness.render(Panel, { controller });
    assert.ok(cancelCalls >= 1);
    assert.equal(findNodes(root, n => n.props?.role === 'status').some(n => JSON.stringify(n.props.children).includes(updatesMessages.cancelled)), true);

    harness.stop();
    assert.equal(dom.docListeners.size, 0, 'unmount removes visibilitychange via captured removeEventListener');
    assert.equal(dom.winListeners.size, 0, 'unmount removes pagehide via captured removeEventListener');
    assert.equal(evilHits, 0);
    assert.equal(dom.tamperHits, 0);
    assert.equal(vmPoison.getHits(), 0);
  } finally {
    vmPoison.restore();
    harness.stop();
  }
});

// ============================================================================
// 4. QrPanel mounted browser WebIDL + Promise/Timer/Media hardening
// ============================================================================

test('QrPanel (browser DOM): resists Promise/catch/thenable/SubPromise/Object.prototype.{ok,code}, WebIDL video/mediaDevices/timer/focus/listener tampering, and cross-realm deleted then', async () => {
  const harness = makeHooks();
  const dom = makeBrowserEnv(harness.hooks);

  let evilHits = 0;
  let reviewMode = 'thenable';
  let copyMode = 'thenable';
  let cameraCancelled = 0;
  let controllerCancelled = 0;
  let capturedCameraOpts = null;
  const subs = new Set();
  const camSubs = new Set();
  let snap = { phase: 'idle', busy: false, error: null, review: null, confirmed: false, matrix: null, comparison: null };
  let camSnap = { state: 'idle', error: null };
  const publishSnap = patch => { snap = { ...snap, ...patch }; for (const fn of subs) fn(); };

  const vmQr = runInNewContext(`(() => {
    const NativePromise = Promise;
    class SubPromise extends NativePromise {}
    return {
      makeVmPromise(val) { return new NativePromise(r => r(val)); },
      makeVmReject(err) { return new NativePromise((_, rej) => rej(err)); },
      makeSubPromise(val) { return SubPromise.resolve(val); },
    };
  })()`, dom.env);

  dom.env.qrMocks = {
    trustedQrContext: () => null,
    createBrowserQrDecoder: () => ({ decodeImage() {}, decodePixels() {}, cancel() {}, dispose() {} }),
    captureQrFrame: () => { throw new Error('no frame'); },
    downloadPublicQrText: () => {},
    createQrReviewController: () => ({
      subscribe: fn => { subs.add(fn); return () => subs.delete(fn); },
      getSnapshot: () => snap,
      confirmedText: () => ({ ok: true, value: 'p2p-qr-payload' }),
      reviewText() {
        if (reviewMode === 'thenable') return { then(ok) { evilHits++; ok({ ok: false, code: 'NO_CODE' }); } };
        if (reviewMode === 'subpromise') return vmQr.makeSubPromise({ ok: false, code: 'NO_CODE' });
        if (reviewMode === 'inherited-ok') return vmQr.makeVmPromise({});
        if (reviewMode === 'proto-code') return vmQr.makeVmPromise({ ok: false, code: 'toString' });
        if (reviewMode === 'cross-realm') return Promise.resolve({ ok: false, code: 'NO_CODE' });
        return vmQr.makeVmPromise({ ok: true });
      },
      cancel() { controllerCancelled++; publishSnap({ phase: 'idle', review: null, confirmed: false }); },
      dispose() {},
    }),
    createCameraCapture: opts => {
      capturedCameraOpts = opts;
      return {
        subscribe: fn => { camSubs.add(fn); return () => camSubs.delete(fn); },
        getSnapshot: () => camSnap,
        start: () => vmQr.makeVmPromise({ ok: true }),
        cancel() { cameraCancelled++; },
        dispose() {},
      };
    },
    copyPublicQrText() {
      if (copyMode === 'thenable') return { then(ok) { evilHits++; ok({ ok: true }); } };
      if (copyMode === 'inherited-ok') return vmQr.makeVmPromise({});
      return vmQr.makeVmPromise({ ok: true });
    },
  };

  runInNewContext(compiled, dom.env);
  dom.tamperAll();

  const vmPoison = runInNewContext(`(() => {
    const NativePromise = Promise;
    const origThenDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'then');
    const origCatchDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'catch');
    const origCtorDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor');
    const origSpeciesDesc = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
    let hits = 0;
    Promise.prototype.then = () => { hits++; throw new Error('poison then'); };
    Promise.prototype.catch = () => { hits++; throw new Error('poison catch'); };
    Object.defineProperty(Promise, Symbol.species, { configurable: true, get() { hits++; return function Evil() {}; } });
    Object.defineProperty(Promise.prototype, 'constructor', { configurable: true, get() { hits++; return function Evil() {}; } });
    Object.defineProperty(Object.prototype, 'then', { configurable: true, writable: true, value(ok) { hits++; ok({ ok: true }); } });
    Object.defineProperty(Object.prototype, 'ok', { configurable: true, get() { return true; } });
    Object.defineProperty(Object.prototype, 'code', { configurable: true, get() { return 'NO_CODE'; } });
    return {
      getHits: () => hits,
      observeVm(p, onOk, onErr) {
        Object.defineProperty(p, 'constructor', { value: undefined, configurable: true, writable: true });
        try { origThenDesc.value.call(p, onOk, onErr); }
        finally { delete p.constructor; }
      },
      restore() {
        delete Object.prototype.then;
        delete Object.prototype.ok;
        delete Object.prototype.code;
        Object.defineProperty(NativePromise.prototype, 'then', origThenDesc);
        Object.defineProperty(NativePromise.prototype, 'catch', origCatchDesc);
        Object.defineProperty(NativePromise.prototype, 'constructor', origCtorDesc);
        Object.defineProperty(NativePromise, Symbol.species, origSpeciesDesc);
      },
    };
  })()`, dom.env);
  const awaitVm = p => new Promise((res, rej) => vmPoison.observeVm(p, res, rej));

  const { QrPanel: Panel } = dom.env.hardeningBundle;
  const renderPanel = () => {
    const r = harness.render(Panel, { services: null, trade: null, scope: 1 });
    // Attach real BrowserHTMLVideoElement and BrowserHTMLElement to video/heading refs
    if (harness.refs[0] && !harness.refs[0].current) harness.refs[0].current = new dom.BrowserHTMLVideoElement();
    if (harness.refs[1] && !harness.refs[1].current) harness.refs[1].current = new dom.BrowserHTMLElement();
    return r;
  };

  try {
    let root = renderPanel();
    const submitText = () => {
      findNodes(root, n => n.props?.id === 'qr-public-text')[0].props.onChange({ currentTarget: { value: 'qr-text' } });
      root = renderPanel();
      findNodes(root, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
    };

    // 1. Hostile thenable, SubPromise, inherited-ok {}, and proto-code 'toString' all map safely to UNAVAILABLE
    for (const bad of ['thenable', 'subpromise', 'inherited-ok', 'proto-code']) {
      reviewMode = bad;
      submitText();
      await turn();
      root = renderPanel();
      const alerts = findNodes(root, n => n.props?.role === 'alert');
      assert.equal(alerts.length, 1, `${bad} must show alert`);
      assert.equal(alerts[0].props.children, qrMessages.errors.UNAVAILABLE);
    }

    // 2. Cross-realm host Promise works even when host Promise.prototype.then is deleted
    const hostThenDesc = origGetOwnPropertyDescriptor(Promise.prototype, 'then');
    reviewMode = 'cross-realm';
    try {
      Reflect.deleteProperty(Promise.prototype, 'then');
      submitText();
      Reflect.defineProperty(Promise.prototype, 'then', hostThenDesc);
      await turn();
    } finally {
      Reflect.defineProperty(Promise.prototype, 'then', hostThenDesc);
    }
    root = renderPanel();
    assert.equal(findNodes(root, n => n.props?.role === 'alert')[0].props.children, qrMessages.errors.NO_CODE);

    // 3. Camera request/attach/detach use captured WebIDL mediaDevices/getUserMedia/srcObject/play/pause and reject hostile play()
    dom.setGumFactory(() => vmQr.makeVmPromise({ id: 'stream-1' }));
    const streamRes = await awaitVm(capturedCameraOpts.request());
    assert.deepEqual(streamRes, { id: 'stream-1' });
    assert.equal(Object.getPrototypeOf(dom.gumCalls[0]), null, 'getUserMedia constraints use null prototype');

    dom.setPlayFactory(() => ({ then(_, rej) { evilHits++; rej(new Error('evil')); } }));
    const beforeCancel = cameraCancelled;
    capturedCameraOpts.attach({ id: 'stream-1' });
    assert.equal(dom.playCalls, 1);
    assert.equal(cameraCancelled, beforeCancel + 1, 'hostile play() thenable must cancel camera without calling its .then');
    capturedCameraOpts.detach();
    assert.equal(dom.pauseCalls, 1);
    assert.equal(harness.refs[0].current._srcObject, null);

    // 4. Review focus + expiry timer use captured focus/setInterval/Date.now/clearInterval; copy resists hostile thenable & inherited ok
    publishSnap({
      phase: 'review',
      confirmed: true,
      review: {
        type: 'payment-request', signature: 'absent', requestId: 'req-1',
        createdAt: 1_700_000_000, expiresAt: 1_700_000_120,
        display: [], payloadSha256: 'a'.repeat(64), originHint: null, warnings: [], envelopeBytes: 50,
      },
    });
    harness.markDirty();
    root = renderPanel();
    assert.equal(dom.focused, 1, 'captured HTMLElement.prototype.focus called on review');
    assert.equal(dom.intervals.size, 1, 'captured setInterval registered expiry timer');

    for (const cm of ['thenable', 'inherited-ok']) {
      copyMode = cm;
      findNodes(root, n => n.type === 'button' && n.props.children === qrMessages.copy)[0].props.onClick();
      await turn();
      root = renderPanel();
      assert.equal(findNodes(root, n => n.props?.role === 'alert')[0].props.children, qrMessages.copyUnavailable);
    }

    // Trigger expiry via captured Date.now
    dom.setClockMs(1_700_000_060 * 1000);
    for (const cb of [...dom.intervals.values()]) cb();
    root = renderPanel();
    assert.equal(findNodes(root, n => n.props?.role === 'alert')[0].props.children, qrMessages.errors.EXPIRED);
    assert.equal(dom.intervals.size, 0, 'captured clearInterval cleared expiry timer');

    // 5. Prototype error code in snapshot.error fails safely to UNAVAILABLE
    findNodes(root, n => n.type === 'button' && n.props.children === qrMessages.cancel)[0].props.onClick();
    root = renderPanel();
    publishSnap({ error: 'toString' });
    harness.markDirty();
    root = renderPanel();
    assert.equal(findNodes(root, n => n.props?.role === 'alert')[0].props.children, qrMessages.errors.UNAVAILABLE);

    harness.stop();
    assert.equal(dom.docListeners.size, 0);
    assert.equal(dom.winListeners.size, 0);
    assert.ok(controllerCancelled >= 1);
    assert.equal(evilHits, 0);
    assert.equal(dom.tamperHits, 0);
    assert.equal(vmPoison.getHits(), 0);
  } finally {
    vmPoison.restore();
    harness.stop();
  }
});

// ============================================================================
// 5. LocalBackupVerification mounted browser WebIDL + Promise/Form/RegExp hardening
// ============================================================================

test('LocalBackupVerification (browser DOM): resists RegExp/Promise/thenable/SubPromise/Object.prototype[0]/form-WebIDL tampering and wipes bytes', async () => {
  const harness = makeHooks();
  const dom = makeBrowserEnv(harness.hooks);
  runInNewContext(compiled, dom.env);
  dom.tamperAll();

  const profileId = 'a'.repeat(32);
  const receipt = Object.assign(Object.create(null), {
    profileId,
    revision: 7,
    scope: 'complete-profile-v1',
    envelopeSha256: 'b'.repeat(64),
    backupSha256: 'c'.repeat(64),
  });

  let evilHits = 0;
  let verifyMode = 'thenable';
  let lastCmd = null;
  let lastBytes = null;
  let holdVerify = null;

  const vmPoison = runInNewContext(`(() => {
    const NativePromise = Promise;
    const origThenDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'then');
    const origCtorDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor');
    const origSpeciesDesc = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
    const origRegExpTest = RegExp.prototype.test;
    class SubPromise extends NativePromise {}
    let hits = 0;
    Promise.prototype.then = () => { hits++; throw new Error('poison then'); };
    Object.defineProperty(Promise, Symbol.species, { configurable: true, get() { hits++; return function Evil() {}; } });
    Object.defineProperty(Promise.prototype, 'constructor', { configurable: true, get() { hits++; return function Evil() {}; } });
    Object.defineProperty(Object.prototype, 'then', { configurable: true, writable: true, value(ok) { hits++; ok(null); } });
    Object.defineProperty(Object.prototype, '0', {
      configurable: true,
      get() {
        const f = ((new Error().stack || '').split('\\n')[2]) || '';
        if (f.includes('LocalBackupVerification')) { hits++; }
        return { size: 4, arrayBuffer: async () => new Uint8Array([9, 9, 9, 9]).buffer };
      },
      set(v) {
        Object.defineProperty(this, '0', { value: v, writable: true, enumerable: true, configurable: true });
      },
    });
    Object.defineProperty(Object.prototype, 'profileId', { configurable: true, get() { return '${profileId}'; } });
    RegExp.prototype.test = function(...a) {
      const f = ((new Error().stack || '').split('\\n')[2]) || '';
      if (f.includes('LocalBackupVerification')) { hits++; throw new Error('poison regex test'); }
      return origRegExpTest.apply(this, a);
    };
    return {
      getHits: () => hits,
      makeVmPromise(val) { return new NativePromise(r => r(val)); },
      makeVmDeferred() { let res; const p = new NativePromise(r => { res = r; }); return { p, res }; },
      makeSubPromise(val) { return SubPromise.resolve(val); },
      observeVm(p, onOk, onErr) {
        Object.defineProperty(p, 'constructor', { value: undefined, configurable: true, writable: true });
        try { origThenDesc.value.call(p, onOk, onErr); }
        finally { delete p.constructor; }
      },
      restore() {
        delete Object.prototype.then;
        delete Object.prototype['0'];
        delete Object.prototype.profileId;
        RegExp.prototype.test = origRegExpTest;
        Object.defineProperty(NativePromise.prototype, 'then', origThenDesc);
        Object.defineProperty(NativePromise.prototype, 'constructor', origCtorDesc);
        Object.defineProperty(NativePromise, Symbol.species, origSpeciesDesc);
      },
    };
  })()`, dom.env);
  const awaitVm = p => new Promise((res, rej) => vmPoison.observeVm(p, res, rej));

  const verify = cmd => {
    lastCmd = cmd;
    lastBytes = cmd.bytes;
    if (verifyMode === 'thenable') return { then(ok) { evilHits++; ok(receipt); } };
    if (verifyMode === 'subpromise') return vmPoison.makeSubPromise(receipt);
    if (verifyMode === 'hold') { holdVerify = vmPoison.makeVmDeferred(); return holdVerify.p; }
    if (verifyMode === 'cross-realm') return Promise.resolve(receipt);
    return vmPoison.makeVmPromise(receipt);
  };

  const fileInput = new dom.BrowserHTMLInputElement();
  const passInput = new dom.BrowserHTMLInputElement();
  const formEl = new dom.BrowserHTMLFormElement(fileInput, passInput);

  const { LocalBackupVerification: Comp } = dom.env.hardeningBundle;
  const renderComp = (props = { profileId, busy: false, verify }) => {
    const r = harness.render(Comp, props);
    if (harness.refs[0] && !harness.refs[0].current) {
      harness.refs[0].current = formEl;
      harness.markDirty();
      return harness.render(Comp, props);
    }
    return r;
  };
  const selectFile = () => {
    const fakeFile = { size: 3, arrayBuffer: () => vmPoison.makeVmPromise(new Uint8Array([4, 5, 6]).buffer) };
    fileInput._files = new dom.BrowserFileList([fakeFile]);
    passInput._value = 'synthetic-pass';
  };
  const submitForm = () => {
    const root = renderComp();
    const ev = new dom.BrowserEvent(true, formEl);
    return findNodes(root, n => n.type === 'form')[0].props.onSubmit(ev);
  };

  try {
    renderComp();

    // 1. Empty FileList under Object.prototype[0] poison -> backupVerifyFileRequired (never adopts poisoned file!)
    passInput._value = 'synthetic-pass';
    await awaitVm(submitForm());
    let root = renderComp();
    assert.equal(findNodes(root, n => n.props?.role === 'alert')[0].props.children, shellMessages.backupVerifyFileRequired);
    assert.equal(lastCmd, null);
    assert.ok(dom.preventDefaultCalls >= 1);
    assert.ok(dom.formResets >= 1);

    // 2. Hostile thenable & SubPromise from verify -> PROTOCOL_ERROR alert, null-proto cmd, bytes wiped!
    for (const bad of ['thenable', 'subpromise']) {
      verifyMode = bad;
      selectFile();
      await awaitVm(submitForm());
      root = renderComp();
      assert.equal(Object.getPrototypeOf(lastCmd), null, 'verify command must have null prototype');
      assert.equal(findNodes(root, n => n.props?.role === 'alert')[0].props.children, shellMessages.errors.PROTOCOL_ERROR);
      assert.deepEqual(Array.from(lastBytes), [0, 0, 0], 'bytes wiped after hostile verify settlement');
    }

    // 3. Throwing AbortController constructor fails cleanly to PROTOCOL_ERROR without uncaught throw
    dom.setThrowAbortCtor(true);
    selectFile();
    await awaitVm(submitForm());
    root = renderComp();
    assert.equal(findNodes(root, n => n.props?.role === 'alert')[0].props.children, shellMessages.errors.PROTOCOL_ERROR);
    dom.setThrowAbortCtor(false);

    // 4. Cancel button invokes captured AbortController.prototype.abort() and wipes bytes
    verifyMode = 'hold';
    selectFile();
    const pending = submitForm();
    await turn();
    root = renderComp();
    const cancelBtn = findNodes(root, n => n.type === 'button' && n.props.type === 'button')[0];
    assert.ok(cancelBtn, 'cancel button rendered while working');
    const abortsBefore = dom.abortedCount;
    cancelBtn.props.onClick();
    assert.equal(dom.abortedCount, abortsBefore + 1);
    assert.deepEqual(Array.from(lastBytes), [0, 0, 0]);
    holdVerify.res(receipt);
    await awaitVm(pending);
    root = renderComp();
    assert.equal(findNodes(root, n => n.props?.['data-testid'] === 'local-backup-verification-result').length, 0);

    // 5. Valid VM Promise renders verified receipt
    verifyMode = 'vm-ok';
    selectFile();
    await awaitVm(submitForm());
    root = renderComp();
    assert.equal(findNodes(root, n => n.props?.['data-testid'] === 'local-backup-verification-result').length, 1);

    // 6. Cross-realm host Promise succeeds even when host Promise.prototype.then is deleted
    const hostThenDesc = origGetOwnPropertyDescriptor(Promise.prototype, 'then');
    verifyMode = 'cross-realm';
    selectFile();
    let crossPromise;
    try {
      Reflect.deleteProperty(Promise.prototype, 'then');
      crossPromise = submitForm();
      Reflect.defineProperty(Promise.prototype, 'then', hostThenDesc);
      await awaitVm(crossPromise);
    } finally {
      Reflect.defineProperty(Promise.prototype, 'then', hostThenDesc);
    }
    root = renderComp();
    assert.equal(findNodes(root, n => n.props?.['data-testid'] === 'local-backup-verification-result').length, 1);

    assert.equal(evilHits, 0);
    assert.equal(dom.tamperHits, 0);
    assert.equal(vmPoison.getHits(), 0);
  } finally {
    vmPoison.restore();
    harness.stop();
  }
});
