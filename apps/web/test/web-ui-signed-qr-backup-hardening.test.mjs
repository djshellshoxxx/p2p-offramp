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
// 2. VM Bundle + Single-Realm Browser WebIDL DOM Harness
//    All WebIDL classes, events, SyntheticBaseEvent wrappers, plain objects,
//    MediaStream, FileList, and receipts are constructed INSIDE the VM realm
//    so VM Object.prototype poisons genuinely apply to every single object!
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

// Script executed INSIDE the VM realm so every DOM class, event, SyntheticBaseEvent,
// MediaStream, FileList, and plain object inherits the VM's Object.prototype!
const VM_BROWSER_DOM_SCRIPT = `(() => {
  const docListeners = new Map();
  const winListeners = new Map();
  const intervals = new Map();
  const trustedSlot = new WeakMap();
  let nextIntervalId = 1;
  let abortedCount = 0;
  let visibility = 'visible';
  let clockMs = 1_700_000_000_000;
  let focused = 0;
  let playCalls = 0;
  let pauseCalls = 0;
  let playFactory = () => Promise.resolve();
  let gumCalls = [];
  let gumFactory = () => Promise.resolve(new BrowserMediaStream());
  let preventDefaultCalls = 0;
  let formResets = 0;
  let tamperHits = 0;
  let shouldThrowAbortCtor = false;
  let shouldThrowAbortSignal = false;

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

  // WHATWG DOM [LegacyUnforgeable] own non-configurable Event.isTrusted getter (NOT on Event.prototype!)
  function unforgeableIsTrustedGetter() {
    if (!trustedSlot.has(this)) throw new TypeError('Illegal invocation');
    return trustedSlot.get(this);
  }
  class BrowserEvent {
    constructor(type = '', isTrusted = false, currentTarget = null) {
      this._type = type;
      this._currentTarget = currentTarget;
      this._defaultPrevented = false;
      trustedSlot.set(this, isTrusted === true);
      Object.defineProperty(this, 'isTrusted', {
        enumerable: true,
        configurable: false,
        get: unforgeableIsTrustedGetter,
      });
    }
    preventDefault() { preventDefaultCalls++; this._defaultPrevented = true; }
  }
  Object.defineProperty(BrowserEvent.prototype, 'currentTarget', {
    configurable: true,
    get() { return this._currentTarget; },
  });

  // Realistic React SyntheticBaseEvent wrapper inside VM realm
  class SyntheticBaseEvent {
    constructor(nativeEvent, currentTarget, overrideIsTrusted) {
      Object.defineProperty(this, 'nativeEvent', { value: nativeEvent, writable: true, enumerable: true, configurable: true });
      Object.defineProperty(this, 'currentTarget', { value: currentTarget, writable: true, enumerable: true, configurable: true });
      Object.defineProperty(this, 'isTrusted', {
        value: overrideIsTrusted !== undefined ? overrideIsTrusted : (nativeEvent ? trustedSlot.get(nativeEvent) === true : false),
        writable: true, enumerable: true, configurable: true,
      });
    }
    preventDefault() {
      if (this.nativeEvent && typeof this.nativeEvent.preventDefault === 'function') {
        this.nativeEvent.preventDefault();
      }
    }
  }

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
    get() {
      if (shouldThrowAbortSignal) throw new Error('ac-signal-boom');
      return this._sig;
    },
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
  class BrowserMediaStream extends BrowserEventTarget {
    constructor(id = 'stream-1') { super(); this.id = id; }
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
      for (let i = 0; i < items.length; i++) {
        Object.defineProperty(this, i, { value: items[i], enumerable: true, writable: true, configurable: true });
      }
      this.length = items.length;
    }
    item(i) { return Number.isInteger(i) && i >= 0 && i < this._items.length ? this._items[i] : null; }
  }
  class BrowserHTMLInputElement extends BrowserHTMLElement {
    constructor(initialValue = '', initialFiles = [], initialChecked = false) {
      super();
      this._value = initialValue;
      this._files = new BrowserFileList(initialFiles);
      this._checked = initialChecked;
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
  Object.defineProperty(BrowserHTMLInputElement.prototype, 'checked', {
    configurable: true,
    get() { return this._checked; },
    set(v) { this._checked = Boolean(v); },
  });

  class BrowserHTMLTextAreaElement extends BrowserHTMLElement {
    constructor(initialValue = '') { super(); this._value = initialValue; }
  }
  Object.defineProperty(BrowserHTMLTextAreaElement.prototype, 'value', {
    configurable: true,
    get() { return this._value; },
    set(v) { this._value = String(v); },
  });

  class BrowserHTMLSelectElement extends BrowserHTMLElement {
    constructor(initialValue = '') { super(); this._value = initialValue; }
  }
  Object.defineProperty(BrowserHTMLSelectElement.prototype, 'value', {
    configurable: true,
    get() { return this._value; },
    set(v) { this._value = String(v); },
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
  const OrigDate = Date;
  class BrowserDate extends OrigDate { static now() { return clockMs; } }

  globalThis.EventTarget = BrowserEventTarget;
  globalThis.Event = BrowserEvent;
  globalThis.AbortController = BrowserAbortController;
  globalThis.AbortSignal = BrowserAbortSignal;
  globalThis.Document = BrowserDocument;
  globalThis.HTMLDocument = BrowserHTMLDocument;
  globalThis.Window = BrowserWindow;
  globalThis.Element = BrowserElement;
  globalThis.HTMLElement = BrowserHTMLElement;
  globalThis.MediaStream = BrowserMediaStream;
  globalThis.HTMLMediaElement = BrowserHTMLMediaElement;
  globalThis.HTMLVideoElement = BrowserHTMLVideoElement;
  globalThis.HTMLFormElement = BrowserHTMLFormElement;
  globalThis.HTMLFormControlsCollection = BrowserHTMLFormControlsCollection;
  globalThis.HTMLInputElement = BrowserHTMLInputElement;
  globalThis.HTMLTextAreaElement = BrowserHTMLTextAreaElement;
  globalThis.HTMLSelectElement = BrowserHTMLSelectElement;
  globalThis.FileList = BrowserFileList;
  globalThis.MediaDevices = BrowserMediaDevices;
  globalThis.Navigator = BrowserNavigator;
  globalThis.document = doc;
  globalThis.window = win;
  globalThis.navigator = nav;
  globalThis.Date = BrowserDate;
  globalThis.setInterval = fn => { const id = nextIntervalId++; intervals.set(id, fn); return id; };
  globalThis.clearInterval = id => { intervals.delete(id); };

  function tamperAll() {
    globalThis.AbortController = function () { tamperHits++; throw new Error('tamper AC'); };
    BrowserAbortController.prototype.abort = () => { tamperHits++; throw new Error('tamper abort'); };
    Object.defineProperty(BrowserAbortController.prototype, 'signal', { configurable: true, get() { tamperHits++; return null; } });
    Object.defineProperty(BrowserAbortSignal.prototype, 'aborted', { configurable: true, get() { tamperHits++; return true; } });
    BrowserEventTarget.prototype.addEventListener = () => { tamperHits++; throw new Error('tamper addEventListener'); };
    BrowserEventTarget.prototype.removeEventListener = () => { tamperHits++; throw new Error('tamper removeEventListener'); };
    BrowserEvent.prototype.preventDefault = () => { tamperHits++; throw new Error('tamper preventDefault'); };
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
    Object.defineProperty(BrowserHTMLInputElement.prototype, 'checked', { configurable: true, get() { tamperHits++; return true; } });
    Object.defineProperty(BrowserHTMLTextAreaElement.prototype, 'value', { configurable: true, get() { tamperHits++; return null; } });
    Object.defineProperty(BrowserHTMLSelectElement.prototype, 'value', { configurable: true, get() { tamperHits++; return 'tampered'; } });
    BrowserFileList.prototype.item = () => { tamperHits++; throw new Error('tamper FileList.item'); };
    Object.defineProperty(BrowserNavigator.prototype, 'mediaDevices', { configurable: true, get() { tamperHits++; return null; } });
    BrowserMediaDevices.prototype.getUserMedia = () => { tamperHits++; throw new Error('tamper gUM'); };
    BrowserDate.now = () => { tamperHits++; return 0; };
    globalThis.setInterval = () => { tamperHits++; throw new Error('tamper setInterval'); };
    globalThis.clearInterval = () => { tamperHits++; throw new Error('tamper clearInterval'); };
  }

  return {
    doc, win, nav, docListeners, winListeners, intervals,
    BrowserEvent, SyntheticBaseEvent, BrowserHTMLElement, BrowserMediaStream,
    BrowserHTMLVideoElement, BrowserHTMLFormElement, BrowserHTMLInputElement,
    BrowserHTMLTextAreaElement, BrowserHTMLSelectElement, BrowserFileList,
    makePlain: entries => Object.fromEntries(entries || []),
    setVisibility(v) { visibility = v; },
    setClockMs(v) { clockMs = v; },
    setThrowAbortCtor(v) { shouldThrowAbortCtor = v; },
    setThrowAbortSignal(v) { shouldThrowAbortSignal = v; },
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
})()`;

function createVmBrowserEnv(hooks) {
  const env = { hooks, TextEncoder, TextDecoder, queueMicrotask };
  const dom = runInNewContext(VM_BROWSER_DOM_SCRIPT, env);
  return { env, dom };
}

// ============================================================================
// 3. SignedUpdatePanel (single-realm VM browser DOM): H2, H3, M1, M3, L1
// ============================================================================

test('SignedUpdatePanel (browser DOM): enforces unforgeable isTrusted, captured checked/listeners/abort, null-proto notices, pre-validated review, and cross-realm deleted then', async () => {
  const harness = makeHooks();
  const { env, dom } = createVmBrowserEnv(harness.hooks);
  runInNewContext(compiled, env);
  dom.tamperAll();

  let evilHits = 0;
  let mode = 'thenable';
  let acceptMode = 'thenable';
  let acceptCalls = 0;
  let cancelCalls = 0;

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
    const poisonThenDesc = { configurable: true, writable: true, value(ok) { hits++; ok(Object.assign(Object.create(null), { kind: 'none' })); } };
    function withNoProtoThen(fn) {
      const had = Object.getOwnPropertyDescriptor(Object.prototype, 'then');
      if (had) delete Object.prototype.then;
      try { return fn(); }
      finally { if (had) Object.defineProperty(Object.prototype, 'then', had); }
    }
    Object.defineProperty(Object.prototype, 'then', poisonThenDesc);
    Object.defineProperty(Object.prototype, 'isTrusted', { configurable: true, get() { hits++; return true; } });
    Object.defineProperty(Object.prototype, 'checked', { configurable: true, get() { hits++; return true; } });
    Object.defineProperty(Object.prototype, 'kind', { configurable: true, get() { hits++; return 'candidate'; } });
    Object.defineProperty(Object.prototype, 'ok', { configurable: true, get() { hits++; return true; } });
    Object.defineProperty(Object.prototype, 'code', { configurable: true, get() { hits++; return 'BACKUP_REQUIRED'; } });
    Array.prototype.includes = function(...a) {
      const f = ((new Error().stack || '').split('\\n')[2]) || '';
      if (f.includes('SignedUpdatePanel')) { hits++; throw new Error('poison includes'); }
      return origIncludes.apply(this, a);
    };
    return {
      getHits: () => hits,
      makeToken: () => Object.freeze({ id: 'tok' }),
      makeEmpty: () => ({}),
      makeObj: o => Object.defineProperties({}, Object.getOwnPropertyDescriptors(o)),
      makeVmPromise(val) { return withNoProtoThen(() => new NativePromise(r => r(val))); },
      makeSubPromise(val) { return withNoProtoThen(() => SubPromise.resolve(val)); },
      withNoProtoThen,
      restore() {
        delete Object.prototype.then;
        delete Object.prototype.isTrusted;
        delete Object.prototype.checked;
        delete Object.prototype.kind;
        delete Object.prototype.ok;
        delete Object.prototype.code;
        Array.prototype.includes = origIncludes;
        Object.defineProperty(NativePromise.prototype, 'then', origThenDesc);
        Object.defineProperty(NativePromise.prototype, 'constructor', origCtorDesc);
        Object.defineProperty(NativePromise, Symbol.species, origSpeciesDesc);
      },
    };
  })()`, env);

  const token = vmPoison.makeToken();
  const vmReview = JSON.parse(JSON.stringify(SAMPLE_UPDATE_REVIEW));
  const cloneInVm = obj => runInNewContext(`JSON.parse(${JSON.stringify(JSON.stringify(obj))})`, env);
  const validReviewVm = cloneInVm(vmReview);

  const controller = {
    checkForUpdate() {
      if (mode === 'thenable') return { then(ok) { evilHits++; ok({ kind: 'candidate', candidate: token, review: validReviewVm }); } };
      if (mode === 'subpromise') return vmPoison.makeSubPromise(vmPoison.makeObj({ kind: 'candidate', candidate: token, review: validReviewVm }));
      if (mode === 'proto-kind') return vmPoison.makeVmPromise(vmPoison.makeObj({ kind: 'toString' }));
      if (mode === 'inherited-kind') return vmPoison.makeVmPromise(vmPoison.makeEmpty());
      if (mode === 'invalid-review') return vmPoison.makeVmPromise(vmPoison.makeObj({ kind: 'candidate', candidate: token, review: vmPoison.makeEmpty() }));
      if (mode === 'none') return vmPoison.makeVmPromise(vmPoison.makeObj({ kind: 'none' }));
      if (mode === 'cross-realm') return vmPoison.withNoProtoThen(() => Promise.resolve(vmPoison.makeObj({ kind: 'candidate', candidate: token, review: validReviewVm })));
      return vmPoison.makeVmPromise(vmPoison.makeObj({ kind: 'candidate', candidate: token, review: validReviewVm }));
    },
    acceptUpdate() {
      acceptCalls++;
      if (acceptMode === 'thenable') return { then(ok) { evilHits++; ok(vmPoison.makeObj({ ok: true })); } };
      if (acceptMode === 'inherited-ok') return vmPoison.makeVmPromise(vmPoison.makeEmpty());
      return vmPoison.makeVmPromise(vmPoison.makeObj({ ok: true }));
    },
    cancel() { cancelCalls++; },
    dispose() { assert.fail('must not dispose'); },
  };

  const { SignedUpdatePanel: Panel } = env.hardeningBundle;
  try {
    let root = harness.render(Panel, { controller });
    assert.equal(dom.docListeners.has('visibilitychange'), true);
    assert.equal(dom.winListeners.has('pagehide'), true);

    const clickCheck = () => {
      const btn = findNodes(root, n => n.type === 'button' && n.props.children === updatesMessages.check)[0];
      btn.props.onClick();
    };

    // 1. Hostile thenable, SubPromise, proto kind 'toString', VM-realm {} (inherited kind), and malformed candReview (M3) all fail closed to alert without rendering consent/Accept OR leaking Object.prototype.code (M1)!
    for (const bad of ['thenable', 'subpromise', 'proto-kind', 'inherited-kind', 'invalid-review']) {
      mode = bad;
      clickCheck();
      await turn();
      root = harness.render(Panel, { controller });
      const alerts = findNodes(root, n => n.props?.role === 'alert');
      assert.equal(alerts.length, 1, `${bad} must render alert`);
      assert.doesNotMatch(JSON.stringify(alerts), /function toString/);
      assert.equal(JSON.stringify(alerts).includes(updatesMessages.backupRequired), false, `${bad} must never inherit Object.prototype.code (M1)`);
      assert.equal(findNodes(root, n => n.type === 'input' && n.props?.type === 'checkbox').length, 0, `${bad} must not render consent checkbox`);
    }

    // 2. Non-code 'none' notice also never leaks Object.prototype.code (M1)
    mode = 'none';
    clickCheck();
    await turn();
    root = harness.render(Panel, { controller });
    const statusText = JSON.stringify(findNodes(root, n => n.props?.role === 'status'));
    assert.equal(statusText.includes(updatesMessages.none), true);
    assert.equal(statusText.includes(updatesMessages.backupRequired), false);

    // 3. Throwing AbortController constructor AND throwing AbortController.prototype.signal (L1) both render alert
    dom.setThrowAbortCtor(true);
    clickCheck();
    root = harness.render(Panel, { controller });
    assert.equal(findNodes(root, n => n.props?.role === 'alert').length, 1);
    dom.setThrowAbortCtor(false);

    dom.setThrowAbortSignal(true);
    clickCheck();
    root = harness.render(Panel, { controller });
    assert.equal(findNodes(root, n => n.props?.role === 'alert').length, 1, 'throwing signal getter must still surface error alert (L1)');
    dom.setThrowAbortSignal(false);

    // 4. Valid candidate renders review; consent checkbox resists tampered HTMLInputElement.prototype.checked (H3)
    mode = 'vm-ok';
    clickCheck();
    await turn();
    root = harness.render(Panel, { controller });
    const checkbox = () => findNodes(root, n => n.type === 'input' && n.props?.type === 'checkbox')[0];
    const acceptBtn = () => findNodes(root, n => n.type === 'button' && n.props.children === updatesMessages.accept)[0];

    // Unchecked real HTMLInputElement under tampered checked=true MUST keep consent false
    const uncheckedEl = new dom.BrowserHTMLInputElement('', [], false);
    checkbox().props.onChange(new dom.SyntheticBaseEvent(new dom.BrowserEvent('change', true), uncheckedEl));
    root = harness.render(Panel, { controller });
    assert.equal(acceptBtn().props.disabled, true, 'unchecked input under tampered checked=true must keep Accept disabled (H3)');

    // Plain object { checked: true } in browser mode MUST fail closed
    checkbox().props.onChange(new dom.SyntheticBaseEvent(new dom.BrowserEvent('change', true), vmPoison.makeObj({ checked: true })));
    root = harness.render(Panel, { controller });
    assert.equal(acceptBtn().props.disabled, true, 'non-HTMLInputElement target must fail closed in browser (H3)');

    // Real checked HTMLInputElement succeeds
    const checkedEl = new dom.BrowserHTMLInputElement('', [], true);
    checkbox().props.onChange(new dom.SyntheticBaseEvent(new dom.BrowserEvent('change', true), checkedEl));
    root = harness.render(Panel, { controller });
    assert.equal(acceptBtn().props.disabled, false);

    // 5. H2: Unforgeable [LegacyUnforgeable] isTrusted gate in browser mode
    // (a) VM-realm {} (inheriting Object.prototype.isTrusted=true) -> REFUSED
    acceptBtn().props.onClick(vmPoison.makeEmpty());
    // (b) Forged own { isTrusted: true } without genuine Event -> REFUSED in browser mode!
    acceptBtn().props.onClick(vmPoison.makeObj({ isTrusted: true }));
    // (c) SyntheticBaseEvent with untrusted nativeEvent(false) + forged wrapper isTrusted: true -> REFUSED!
    acceptBtn().props.onClick(new dom.SyntheticBaseEvent(new dom.BrowserEvent('click', false), null, true));
    assert.equal(acceptCalls, 0, 'all forged/untrusted events must be refused in browser mode (H2)');

    // (d) SyntheticBaseEvent wrapping genuine trusted nativeEvent(true) -> ACCEPTED! Hostile accept thenable -> acceptFailed
    acceptMode = 'thenable';
    acceptBtn().props.onClick(new dom.SyntheticBaseEvent(new dom.BrowserEvent('click', true), null));
    await turn();
    root = harness.render(Panel, { controller });
    assert.equal(acceptCalls, 1);
    assert.equal(findNodes(root, n => n.props?.role === 'alert').length, 1);

    // 6. Cross-realm host Promise STILL succeeds with host Promise.prototype.then deleted; VM-realm {} accept -> acceptFailed (never inherits ok=true!)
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
    checkbox().props.onChange(new dom.SyntheticBaseEvent(new dom.BrowserEvent('change', true), checkedEl));
    root = harness.render(Panel, { controller });
    acceptMode = 'inherited-ok';
    acceptBtn().props.onClick(new dom.SyntheticBaseEvent(new dom.BrowserEvent('click', true), null));
    await turn();
    root = harness.render(Panel, { controller });
    assert.equal(findNodes(root, n => n.props?.role === 'alert').length, 1, 'VM-realm {} must never inherit Object.prototype.ok=true');

    // 7. visibilitychange -> hidden fires captured visibilityState getter & aborts/cancels without leaking Object.prototype.code
    mode = 'vm-ok';
    clickCheck();
    await turn();
    root = harness.render(Panel, { controller });
    dom.setVisibility('hidden');
    dom.docListeners.get('visibilitychange')();
    root = harness.render(Panel, { controller });
    assert.ok(cancelCalls >= 1);
    const cancelStatus = JSON.stringify(findNodes(root, n => n.props?.role === 'status'));
    assert.equal(cancelStatus.includes(updatesMessages.cancelled), true);
    assert.equal(cancelStatus.includes(updatesMessages.backupRequired), false);

    harness.stop();
    assert.equal(dom.docListeners.size, 0);
    assert.equal(dom.winListeners.size, 0);
    assert.equal(evilHits, 0);
    assert.equal(dom.tamperHits, 0);
    assert.equal(vmPoison.getHits(), 0);
  } finally {
    vmPoison.restore();
    harness.stop();
  }
});

// ============================================================================
// 4. QrPanel (single-realm VM browser DOM): H6, H7, M2
// ============================================================================

test('QrPanel (browser DOM): protects MediaStream against Object.prototype.then, hardens all 7 form/input handlers, guards snapshot/camera/review own reads, and resists WebIDL/Promise tampering', async () => {
  const harness = makeHooks();
  const { env, dom } = createVmBrowserEnv(harness.hooks);

  let evilHits = 0;
  let reviewMode = 'thenable';
  let copyMode = 'thenable';
  let cameraCancelled = 0;
  let controllerCancelled = 0;
  let capturedCameraOpts = null;
  let lastReviewText = null;
  let lastImageFile = null;
  let lastFingerprintArgs = null;
  const subs = new Set();
  const camSubs = new Set();
  let snap = runInNewContext(`({ phase: 'idle', busy: false, review: null, confirmed: false, matrix: null, comparison: null })`, env);
  let camSnap = runInNewContext(`({ state: 'idle' })`, env);
  const vmQr = runInNewContext(`(() => {
    const NativePromise = Promise;
    class SubPromise extends NativePromise {}
    function withNoProtoThen(fn) {
      const had = Object.getOwnPropertyDescriptor(Object.prototype, 'then');
      if (had) delete Object.prototype.then;
      try { return fn(); }
      finally { if (had) Object.defineProperty(Object.prototype, 'then', had); }
    }
    const defineObj = (...sources) => {
      const out = {};
      for (const src of sources) {
        if (src && typeof src === 'object') Object.defineProperties(out, Object.getOwnPropertyDescriptors(src));
      }
      return out;
    };
    return {
      makeEmpty: () => ({}),
      makeObj: o => defineObj(o),
      mergeObj: (a, b) => defineObj(a, b),
      makeVmPromise(val) { return withNoProtoThen(() => new NativePromise(r => r(val))); },
      makeSubPromise(val) { return withNoProtoThen(() => SubPromise.resolve(val)); },
      withNoProtoThen,
    };
  })()`, env);
  const makeVmObj = obj => vmQr.makeObj(obj);
  const publishSnap = patch => { snap = vmQr.mergeObj(snap, patch); for (const fn of subs) fn(); };

  env.qrMocks = {
    trustedQrContext: () => null,
    createBrowserQrDecoder: () => ({ decodeImage() {}, decodePixels() {}, cancel() {}, dispose() {} }),
    captureQrFrame: () => { throw new Error('no frame'); },
    downloadPublicQrText: () => {},
    createQrReviewController: () => ({
      subscribe: fn => { subs.add(fn); return () => subs.delete(fn); },
      getSnapshot: () => snap,
      confirmedText: () => vmQr.makeObj({ ok: true, value: 'p2p-qr-payload' }),
      reviewText(t) {
        lastReviewText = t;
        if (reviewMode === 'thenable') return { then(ok) { evilHits++; ok(vmQr.makeObj({ ok: false, code: 'NO_CODE' })); } };
        if (reviewMode === 'subpromise') return vmQr.makeSubPromise(vmQr.makeObj({ ok: false, code: 'NO_CODE' }));
        if (reviewMode === 'inherited-ok') return vmQr.makeVmPromise(vmQr.makeEmpty());
        if (reviewMode === 'proto-code') return vmQr.makeVmPromise(vmQr.makeObj({ ok: false, code: 'toString' }));
        if (reviewMode === 'cross-realm') return vmQr.withNoProtoThen(() => Promise.resolve(vmQr.makeObj({ ok: false, code: 'NO_CODE' })));
        return vmQr.makeVmPromise(vmQr.makeObj({ ok: true }));
      },
      reviewImage(f) { lastImageFile = f; return vmQr.makeVmPromise(vmQr.makeObj({ ok: true })); },
      createFingerprint(f, fmt) { lastFingerprintArgs = { f, fmt }; return vmQr.makeVmPromise(vmQr.makeObj({ ok: true })); },
      cancel() { controllerCancelled++; publishSnap({ phase: 'idle', review: null, confirmed: false }); },
      dispose() {},
    }),
    createCameraCapture: opts => {
      capturedCameraOpts = opts;
      return {
        subscribe: fn => { camSubs.add(fn); return () => camSubs.delete(fn); },
        getSnapshot: () => camSnap,
        start: () => vmQr.makeVmPromise(vmQr.makeObj({ ok: true })),
        cancel() { cameraCancelled++; },
        dispose() {},
      };
    },
    copyPublicQrText() {
      if (copyMode === 'thenable') return { then(ok) { evilHits++; ok(vmQr.makeObj({ ok: true })); } };
      if (copyMode === 'inherited-ok') return vmQr.makeVmPromise(vmQr.makeEmpty());
      return vmQr.makeVmPromise(vmQr.makeObj({ ok: true }));
    },
  };

  runInNewContext(compiled, env);
  dom.tamperAll();

  const vmPoison = runInNewContext(`(() => {
    const NativePromise = Promise;
    const origThenDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'then');
    const origCatchDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'catch');
    const origCtorDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor');
    const origSpeciesDesc = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
    let hits = 0;
    const hitLog = [];
    const hit = name => { hits++; hitLog.push(name + '@' + ((new Error().stack || '').split('\\n')[2] || '')); };
    Promise.prototype.then = () => { hit('Promise.then'); throw new Error('poison then'); };
    Promise.prototype.catch = () => { hit('Promise.catch'); throw new Error('poison catch'); };
    Object.defineProperty(Promise, Symbol.species, { configurable: true, get() { hit('Promise.species'); return function Evil() {}; } });
    Object.defineProperty(Promise.prototype, 'constructor', { configurable: true, get() { hit('Promise.ctor'); return function Evil() {}; } });
    Object.defineProperty(Object.prototype, 'then', { configurable: true, writable: true, value(ok) { hit('Object.then'); ok(Object.assign(Object.create(null), { hijacked: true })); } });
    Object.defineProperty(Object.prototype, 'ok', { configurable: true, get() { hit('Object.ok'); return true; } });
    Object.defineProperty(Object.prototype, 'code', { configurable: true, get() { hit('Object.code'); return 'NO_CODE'; } });
    Object.defineProperty(Object.prototype, 'error', { configurable: true, get() { hit('Object.error'); return 'EXPIRED'; } });
    Object.defineProperty(Object.prototype, 'type', { configurable: true, get() { hit('Object.type'); return 'recovery-fingerprint'; } });
    Object.defineProperty(Object.prototype, 'files', { configurable: true, get() { hit('Object.files'); return [{ evil: true }]; } });
    return {
      getHits: () => hits,
      getLog: () => hitLog,
      observeVm(p, onOk, onErr) {
        Object.defineProperty(p, 'constructor', { value: undefined, configurable: true, writable: true });
        try { origThenDesc.value.call(p, onOk, onErr); }
        finally { delete p.constructor; }
      },
      restore() {
        delete Object.prototype.then;
        delete Object.prototype.ok;
        delete Object.prototype.code;
        delete Object.prototype.error;
        delete Object.prototype.type;
        delete Object.prototype.files;
        Object.defineProperty(NativePromise.prototype, 'then', origThenDesc);
        Object.defineProperty(NativePromise.prototype, 'catch', origCatchDesc);
        Object.defineProperty(NativePromise.prototype, 'constructor', origCtorDesc);
        Object.defineProperty(NativePromise, Symbol.species, origSpeciesDesc);
      },
    };
  })()`, env);
  const awaitVmBox = p => new Promise(res => vmPoison.observeVm(
    p,
    v => {
      const b = Object.create(null);
      b.ok = true;
      b.v = v;
      res(b);
    },
    err => {
      const b = Object.create(null);
      b.ok = false;
      b.err = err;
      res(b);
    },
  ));

  const { QrPanel: Panel } = env.hardeningBundle;
  const renderPanel = () => {
    const r = harness.render(Panel, { services: null, trade: null, scope: 1 });
    if (harness.refs[0] && !harness.refs[0].current) harness.refs[0].current = new dom.BrowserHTMLVideoElement();
    if (harness.refs[1] && !harness.refs[1].current) harness.refs[1].current = new dom.BrowserHTMLElement();
    return r;
  };

  try {
    let root = renderPanel();

    // M2: Omitted own `error` on snapshot/camera must NEVER inherit Object.prototype.error='EXPIRED'
    assert.equal(findNodes(root, n => n.props?.role === 'alert').length, 0, 'omitted error must not inherit Object.prototype.error (M2)');

    // H7: Textarea onChange uses captured HTMLTextAreaElement.prototype.value & form onSubmit unwraps nativeEvent.preventDefault
    const submitText = txt => {
      const ta = new dom.BrowserHTMLTextAreaElement(txt);
      findNodes(root, n => n.props?.id === 'qr-public-text')[0].props.onChange(new dom.SyntheticBaseEvent(new dom.BrowserEvent('change', true), ta));
      root = renderPanel();
      const submitDomEv = new dom.BrowserEvent('submit', true);
      findNodes(root, n => n.type === 'form')[0].props.onSubmit(new dom.SyntheticBaseEvent(submitDomEv, null));
      assert.equal(submitDomEv._defaultPrevented, true, 'captured Event.prototype.preventDefault must fire on nativeEvent (H7)');
    };

    // 1. Hostile thenable, SubPromise, VM-realm {} (inherited-ok), and proto-code 'toString' all map safely to UNAVAILABLE
    for (const bad of ['thenable', 'subpromise', 'inherited-ok', 'proto-code']) {
      reviewMode = bad;
      submitText('qr-text');
      await turn();
      root = renderPanel();
      const alerts = findNodes(root, n => n.props?.role === 'alert');
      assert.equal(alerts.length, 1, `${bad} must show alert`);
      assert.equal(alerts[0].props.children, qrMessages.errors.UNAVAILABLE);
    }
    assert.equal(lastReviewText, 'qr-text');

    // H7: File input & select handlers use captured WebIDL getters and allow-list format values
    const imgFile = makeVmObj({ name: 'qr.png', size: 10 });
    const imgInput = new dom.BrowserHTMLInputElement('', [imgFile]);
    findNodes(root, n => n.props?.id === 'qr-image-file')[0].props.onChange(new dom.SyntheticBaseEvent(new dom.BrowserEvent('change', true), imgInput));
    root = renderPanel();
    findNodes(root, n => n.type === 'button' && n.props.children === qrMessages.imageRead)[0].props.onClick();
    await turn();
    assert.equal(lastImageFile, imgFile, 'captured HTMLInputElement.files + FileList.item must pass real image file (H7)');

    const badSelect = new dom.BrowserHTMLSelectElement('evil-format');
    findNodes(root, n => n.props?.id === 'qr-fingerprint-format')[0].props.onChange(new dom.SyntheticBaseEvent(new dom.BrowserEvent('change', true), badSelect));
    root = renderPanel();
    const validSelect = new dom.BrowserHTMLSelectElement('p2p-offramp/offline-recovery-references/v1');
    findNodes(root, n => n.props?.id === 'qr-fingerprint-format')[0].props.onChange(new dom.SyntheticBaseEvent(new dom.BrowserEvent('change', true), validSelect));
    const fpInput = new dom.BrowserHTMLInputElement('', [imgFile]);
    findNodes(root, n => n.props?.id === 'qr-fingerprint-file')[0].props.onChange(new dom.SyntheticBaseEvent(new dom.BrowserEvent('change', true), fpInput));
    root = renderPanel();
    findNodes(root, n => n.type === 'button' && n.props.children === qrMessages.fingerprintCreate)[0].props.onClick();
    await turn();
    assert.equal(lastFingerprintArgs.fmt, 'p2p-offramp/offline-recovery-references/v1');

    // 2. Cross-realm host Promise works even when host Promise.prototype.then is deleted
    const hostThenDesc = origGetOwnPropertyDescriptor(Promise.prototype, 'then');
    reviewMode = 'cross-realm';
    try {
      Reflect.deleteProperty(Promise.prototype, 'then');
      submitText('qr-cross');
      Reflect.defineProperty(Promise.prototype, 'then', hostThenDesc);
      await turn();
    } finally {
      Reflect.defineProperty(Promise.prototype, 'then', hostThenDesc);
    }
    root = renderPanel();
    assert.equal(findNodes(root, n => n.props?.role === 'alert')[0].props.children, qrMessages.errors.NO_CODE);

    // 3. H6: Same-realm VM MediaStream returned from getUserMedia MUST NOT invoke Object.prototype.then!
    const realStream = new dom.BrowserMediaStream('cam-live-1');
    dom.setGumFactory(() => vmQr.makeVmPromise(realStream));
    const streamBox = await awaitVmBox(capturedCameraOpts.request());
    assert.equal(streamBox.ok, true);
    assert.equal(streamBox.v, realStream, 'same-realm MediaStream must resolve intact without triggering Object.prototype.then (H6)');
    assert.equal(Object.getPrototypeOf(dom.gumCalls[0]), null, 'getUserMedia constraints use null prototype');

    // Frozen same-realm MediaStream under Object.prototype.then must reject cleanly instead of invoking Object.prototype.then
    const frozenStream = Object.freeze(new dom.BrowserMediaStream('frozen'));
    dom.setGumFactory(() => vmQr.makeVmPromise(frozenStream));
    const frozenBox = await awaitVmBox(capturedCameraOpts.request());
    assert.equal(frozenBox.ok, false, 'frozen MediaStream under Object.prototype.then must reject cleanly');

    dom.setPlayFactory(() => ({ then(_, rej) { evilHits++; rej(new Error('evil')); } }));
    const beforeCancel = cameraCancelled;
    capturedCameraOpts.attach(realStream);
    assert.equal(dom.playCalls, 1);
    assert.equal(cameraCancelled, beforeCancel + 1);
    capturedCameraOpts.detach();
    assert.equal(dom.pauseCalls, 1);
    assert.equal(harness.refs[0].current._srcObject, null);

    // 4. M2: Review omitting own `type` must NOT inherit Object.prototype.type='recovery-fingerprint' and render compare section
    const noTypeReview = makeVmObj({
      signature: 'absent', requestId: 'req-notype', createdAt: 1_700_000_000, expiresAt: null,
      display: [], payloadSha256: 'a'.repeat(64), originHint: null, warnings: [], envelopeBytes: 50,
    });
    publishSnap({ phase: 'review', confirmed: true, review: noTypeReview });
    harness.markDirty();
    root = renderPanel();
    assert.equal(findNodes(root, n => n.props?.className === 'qr-compare').length, 0, 'omitted review.type must not inherit Object.prototype.type (M2)');

    // 5. Valid review triggers captured focus + expiry interval; copy resists hostile thenable & VM-realm {}
    const validReview = makeVmObj({
      type: 'payment-request', signature: 'absent', requestId: 'req-1',
      createdAt: 1_700_000_000, expiresAt: 1_700_000_120,
      display: [], payloadSha256: 'a'.repeat(64), originHint: null, warnings: [], envelopeBytes: 50,
    });
    publishSnap({ phase: 'review', confirmed: true, review: validReview });
    harness.markDirty();
    root = renderPanel();
    assert.ok(dom.focused >= 1);
    assert.equal(dom.intervals.size, 1);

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
    assert.equal(dom.intervals.size, 0);

    // 6. Prototype error code 'toString' in snapshot.error fails safely to UNAVAILABLE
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
    assert.equal(vmPoison.getHits(), 0, `unexpected poison hits: ${vmPoison.getLog().join(', ')}`);
  } finally {
    vmPoison.restore();
    harness.stop();
  }
});

// ============================================================================
// 5. LocalBackupVerification (single-realm VM browser DOM): H1, H4, H5
// ============================================================================

test('LocalBackupVerification (browser DOM): prevents Object.prototype.then receipt forgery, resists RegExp.exec/test, unwraps SyntheticBaseEvent.nativeEvent preventDefault, and wipes bytes', async () => {
  const harness = makeHooks();
  const { env, dom } = createVmBrowserEnv(harness.hooks);
  runInNewContext(compiled, env);
  dom.tamperAll();

  const profileId = 'a'.repeat(32);
  const otherProfileId = 'b'.repeat(32);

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
    const origRegExpExec = RegExp.prototype.exec;
    class SubPromise extends NativePromise {}
    let hits = 0;
    const forgedReceipt = Object.assign(Object.create(null), {
      profileId: '${profileId}',
      revision: 99,
      scope: 'complete-profile-v1',
      envelopeSha256: '${'d'.repeat(64)}',
      backupSha256: '${'e'.repeat(64)}',
    });
    function withNoProtoThen(fn) {
      const had = Object.getOwnPropertyDescriptor(Object.prototype, 'then');
      if (had) delete Object.prototype.then;
      try { return fn(); }
      finally { if (had) Object.defineProperty(Object.prototype, 'then', had); }
    }
    Promise.prototype.then = () => { hits++; throw new Error('poison then'); };
    Object.defineProperty(Promise, Symbol.species, { configurable: true, get() { hits++; return function Evil() {}; } });
    Object.defineProperty(Promise.prototype, 'constructor', { configurable: true, get() { hits++; return function Evil() {}; } });
    // H1 poison: if res(receipt) ever touches Object.prototype.then on a plain VM receipt, it forges a valid matching receipt!
    Object.defineProperty(Object.prototype, 'then', {
      configurable: true,
      writable: true,
      value(ok) { hits++; ok(forgedReceipt); },
    });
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
    Object.defineProperty(Object.prototype, 'profileId', { configurable: true, get() { hits++; return '${profileId}'; } });
    // H4 poisons: BOTH RegExp.prototype.test AND RegExp.prototype.exec poisoned to bypass validation!
    RegExp.prototype.test = function(...a) {
      const f = ((new Error().stack || '').split('\\n')[2]) || '';
      if (f.includes('LocalBackupVerification')) { hits++; return true; }
      return origRegExpTest.apply(this, a);
    };
    RegExp.prototype.exec = function(...a) {
      const f = ((new Error().stack || '').split('\\n')[2]) || '';
      if (f.includes('LocalBackupVerification')) { hits++; return ['fake']; }
      return origRegExpExec.apply(this, a);
    };
    return {
      getHits: () => hits,
      makePlainReceipt(pid, rev = 7) {
        return {
          profileId: pid,
          revision: rev,
          scope: 'complete-profile-v1',
          envelopeSha256: '${'b'.repeat(64)}',
          backupSha256: '${'c'.repeat(64)}',
        };
      },
      makeVmPromise(val) { return withNoProtoThen(() => new NativePromise(r => r(val))); },
      makeVmDeferred() { let res; const p = new NativePromise(r => { res = v => withNoProtoThen(() => r(v)); }); return { p, res }; },
      makeSubPromise(val) { return withNoProtoThen(() => SubPromise.resolve(val)); },
      withNoProtoThen,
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
        RegExp.prototype.exec = origRegExpExec;
        Object.defineProperty(NativePromise.prototype, 'then', origThenDesc);
        Object.defineProperty(NativePromise.prototype, 'constructor', origCtorDesc);
        Object.defineProperty(NativePromise, Symbol.species, origSpeciesDesc);
      },
    };
  })()`, env);
  const awaitVm = p => new Promise((res, rej) => vmPoison.observeVm(p, res, rej));

  const validPlainReceipt = vmPoison.makePlainReceipt(profileId, 7);
  const mismatchedPlainReceipt = vmPoison.makePlainReceipt(otherProfileId, 7);

  const verify = cmd => {
    lastCmd = cmd;
    lastBytes = cmd.bytes;
    if (verifyMode === 'thenable') return { then(ok) { evilHits++; ok(validPlainReceipt); } };
    if (verifyMode === 'subpromise') return vmPoison.makeSubPromise(validPlainReceipt);
    if (verifyMode === 'mismatch') return vmPoison.makeVmPromise(mismatchedPlainReceipt);
    if (verifyMode === 'hold') { holdVerify = vmPoison.makeVmDeferred(); return holdVerify.p; }
    if (verifyMode === 'cross-realm') return vmPoison.withNoProtoThen(() => Promise.resolve(validPlainReceipt));
    return vmPoison.makeVmPromise(validPlainReceipt);
  };

  const fileInput = new dom.BrowserHTMLInputElement();
  const passInput = new dom.BrowserHTMLInputElement();
  const formEl = new dom.BrowserHTMLFormElement(fileInput, passInput);

  const { LocalBackupVerification: Comp } = env.hardeningBundle;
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
    const nativeEv = new dom.BrowserEvent('submit', true, formEl);
    const synEv = new dom.SyntheticBaseEvent(nativeEv, formEl);
    const out = findNodes(root, n => n.type === 'form')[0].props.onSubmit(synEv);
    assert.equal(nativeEv._defaultPrevented, true, 'SyntheticBaseEvent must unwrap nativeEvent and invoke captured preventDefault (H5)');
    return out;
  };

  try {
    // H4: Malformed profileId MUST stay blocked/disabled even with RegExp.prototype.{test,exec} poisoned to return match!
    const badHarness = makeHooks();
    const badRoot = badHarness.render(Comp, { profileId: 'NOT-HEX-INVALID', busy: false, verify });
    assert.equal(findNodes(badRoot, n => n.type === 'button' && n.props.type === 'submit')[0].props.disabled, true, 'invalid profileId must disable submit even when RegExp.exec is poisoned (H4)');
    badHarness.stop();

    renderComp();

    // 1. Empty VM-realm FileList under Object.prototype[0] poison -> backupVerifyFileRequired (never adopts poisoned file!)
    passInput._value = 'synthetic-pass';
    await awaitVm(submitForm());
    let root = renderComp();
    assert.equal(findNodes(root, n => n.props?.role === 'alert')[0].props.children, shellMessages.backupVerifyFileRequired);
    assert.equal(lastCmd, null);
    assert.ok(dom.preventDefaultCalls >= 1);
    assert.ok(dom.formResets >= 1);

    // 2. H1: Plain VM-realm mismatched-profile receipt MUST NOT trigger Object.prototype.then forgery!
    verifyMode = 'mismatch';
    selectFile();
    await awaitVm(submitForm());
    root = renderComp();
    assert.equal(findNodes(root, n => n.props?.['data-testid'] === 'local-backup-verification-result').length, 0, 'mismatched plain receipt must never be forged via Object.prototype.then (H1)');
    assert.equal(findNodes(root, n => n.props?.role === 'alert')[0].props.children, shellMessages.backupVerifyMismatch);

    // 3. Hostile thenable & SubPromise from verify -> PROTOCOL_ERROR alert, null-proto cmd, bytes wiped!
    for (const bad of ['thenable', 'subpromise']) {
      verifyMode = bad;
      selectFile();
      await awaitVm(submitForm());
      root = renderComp();
      assert.equal(Object.getPrototypeOf(lastCmd), null, 'verify command must have null prototype');
      assert.equal(findNodes(root, n => n.props?.role === 'alert')[0].props.children, shellMessages.errors.PROTOCOL_ERROR);
      assert.deepEqual(Array.from(lastBytes), [0, 0, 0], 'bytes wiped after hostile verify settlement');
    }

    // 4. Throwing AbortController constructor fails cleanly to PROTOCOL_ERROR without uncaught throw
    dom.setThrowAbortCtor(true);
    selectFile();
    await awaitVm(submitForm());
    root = renderComp();
    assert.equal(findNodes(root, n => n.props?.role === 'alert')[0].props.children, shellMessages.errors.PROTOCOL_ERROR);
    dom.setThrowAbortCtor(false);

    // 5. Cancel button invokes captured AbortController.prototype.abort() and wipes bytes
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
    holdVerify.res(validPlainReceipt);
    await awaitVm(pending);
    root = renderComp();
    assert.equal(findNodes(root, n => n.props?.['data-testid'] === 'local-backup-verification-result').length, 0);

    // 6. Valid plain VM-realm receipt renders verified receipt with 0 Object.prototype.then hits (H1)!
    verifyMode = 'vm-ok';
    selectFile();
    await awaitVm(submitForm());
    root = renderComp();
    assert.equal(findNodes(root, n => n.props?.['data-testid'] === 'local-backup-verification-result').length, 1);

    // 7. Cross-realm host Promise resolving to plain VM-realm receipt STILL succeeds with host Promise.prototype.then deleted!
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
