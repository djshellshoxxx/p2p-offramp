import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createCameraCapture } from '../src/qr/capture-controller.ts';
import { decodeQrPixels } from '../src/qr/decoder.ts';
import { withQrFile } from '../src/qr/file-input.ts';
import { copyPublicQrText, downloadPublicQrText } from '../src/qr/public-export.ts';
import { trustedQrContext } from '../src/qr/trusted-context.ts';
import { captureQrFrame, createBrowserQrDecoder } from '../src/qr/browser-image.ts';
import { QrAppError } from '../src/qr/protocol.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..', '..');
const REGISTER_TSX = resolve(REPO_ROOT, 'scripts/test-support/register-tsx.mjs');
const URL_FOR = rel => pathToFileURL(resolve(REPO_ROOT, rel)).href;

function runIsolated(scriptBody) {
  const out = execFileSync(process.execPath, ['--import', REGISTER_TSX, '--input-type=module', '-e', scriptBody], {
    cwd: REPO_ROOT,
    env: process.env,
    encoding: 'utf8',
    timeout: 25000,
  });
  return JSON.parse(out.trim());
}

function assertNonConfigurablePromiseCtor(p) {
  const desc = Object.getOwnPropertyDescriptor(p, 'constructor');
  assert.ok(desc, 'returned promise must define own constructor');
  assert.equal(desc.value, Promise);
  assert.equal(desc.writable, false);
  assert.equal(desc.enumerable, false);
  assert.equal(desc.configurable, false);
  assert.throws(() => Object.defineProperty(p, 'constructor', { value: function Fake() {} }), TypeError);
}

function makeMinimalPng(width = 16, height = 16) {
  const chunk = (type, data) => {
    const out = Buffer.alloc(data.length + 12);
    out.writeUInt32BE(data.length);
    out.write(type, 4);
    out.set(data, 8);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  return new Uint8Array(Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', Buffer.from([0])),
    chunk('IEND', Buffer.alloc(0)),
  ]));
}

test('decoder & decode.worker: wipe non-zero pixels, prevent Proxy double-read TOCTOU, reject missing/inherited/accessor fields, and survive poisons', () => {
  // decoder.ts: refuses getter frame without invoking getter, and wipes non-zero pixel copy cleanly.
  let frameGetterHits = 0;
  const badFrame = { width: 2, height: 2 };
  Object.defineProperty(badFrame, 'pixels', { enumerable: true, get() { frameGetterHits++; return new Uint8ClampedArray(16); } });
  assert.throws(() => decodeQrPixels(badFrame), err => err instanceof QrAppError && err.code === 'INVALID_INPUT');
  assert.equal(frameGetterHits, 0);

  // Revoked Proxy frame MUST fail closed with QrAppError(INVALID_INPUT), not uncaught TypeError!
  const revokedFrame = Proxy.revocable({ width: 2, height: 2, pixels: new Uint8ClampedArray(16) }, {});
  revokedFrame.revoke();
  assert.throws(() => decodeQrPixels(revokedFrame.proxy), err => err instanceof QrAppError && err.code === 'INVALID_INPUT');

  const res = runIsolated(`
    import { readFileSync } from 'node:fs';
    const { decodeQrPixels } = await import(${JSON.stringify(URL_FOR('apps/web/src/qr/decoder.ts'))});
    const vectors = JSON.parse(readFileSync('packages/qr/test/fixtures/vectors.json', 'utf8')).vectors.qrSymbol.matrices;
    const sym = vectors[0];
    const scale = 4, width = (sym.size + 8) * scale;
    const pixels = new Uint8ClampedArray(width * width * 4).fill(255);
    const rows = sym.rowsHex.map(r => [...r].map(d => Number.parseInt(d, 16).toString(2).padStart(4, '0')).join('').slice(0, sym.size));
    for (let y = 0; y < width; y++) for (let x = 0; x < width; x++) {
      const r = Math.floor(y / scale) - 4, c = Math.floor(x / scale) - 4;
      const v = rows[r]?.[c] === '1' ? 0 : 255;
      const at = (y * width + x) * 4;
      pixels[at] = pixels[at + 1] = pixels[at + 2] = v;
    }

    let poisonHits = 0;
    const origFill = Uint8ClampedArray.prototype.fill;
    const origMap = Array.prototype.map;
    const origSome = Array.prototype.some;
    const origIter = Array.prototype[Symbol.iterator];
    const origMin = Math.min, origMax = Math.max, origFloor = Math.floor, origCeil = Math.ceil;
    const origStrIdxOf = String.prototype.indexOf, origStrSlice = String.prototype.slice, origStrInc = String.prototype.includes;
    let inSelf = false;
    const fromSelf = () => {
      if (inSelf) return false;
      inSelf = true;
      try {
        const st = new Error().stack || '';
        let pos = 0, lineNo = 0;
        while (pos <= st.length) {
          const nl = origStrIdxOf.call(st, '\\n', pos);
          const end = nl === -1 ? st.length : nl;
          if (lineNo >= 2) {
            const line = origStrSlice.call(st, pos, end);
            if (origStrInc.call(line, 'node_modules/jsqr')) return false;
            if (origStrInc.call(line, 'apps/web/src/qr/decoder.ts')) return true;
          }
          if (nl === -1) break;
          pos = nl + 1; lineNo++;
        }
        return false;
      } finally { inSelf = false; }
    };

    Uint8ClampedArray.prototype.fill = function(...a) { if (fromSelf()) poisonHits++; return origFill.apply(this, a); };
    Array.prototype.map = function(...a) { if (fromSelf()) poisonHits++; return origMap.apply(this, a); };
    Array.prototype.some = function(...a) { if (fromSelf()) poisonHits++; return origSome.apply(this, a); };
    Array.prototype[Symbol.iterator] = function() { if (fromSelf()) poisonHits++; return origIter.call(this); };
    Math.min = function(...a) { if (fromSelf()) poisonHits++; return origMin.apply(this, a); };
    Math.max = function(...a) { if (fromSelf()) poisonHits++; return origMax.apply(this, a); };
    Math.floor = function(...a) { if (fromSelf()) poisonHits++; return origFloor.apply(this, a); };
    Math.ceil = function(...a) { if (fromSelf()) poisonHits++; return origCeil.apply(this, a); };

    try {
      const decoded = decodeQrPixels({ width, height: width, pixels });
      console.log(JSON.stringify({ poisonHits, match: decoded === sym.text }));
    } finally {
      Uint8ClampedArray.prototype.fill = origFill;
      Array.prototype.map = origMap;
      Array.prototype.some = origSome;
      Array.prototype[Symbol.iterator] = origIter;
      Math.min = origMin; Math.max = origMax; Math.floor = origFloor; Math.ceil = origCeil;
    }
  `);
  assert.equal(res.poisonHits, 0);
  assert.equal(res.match, true);

  // decode.worker.ts isolated message-handler test: non-zero pixel wipe, missing-key inheritance, Object.prototype.data, Proxy single-read TOCTOU, revoked Proxy normalization!
  const wRes = runIsolated(`
    let handler = null;
    const replies = [];
    globalThis.self = {
      addEventListener(type, fn) { if (type === 'message') handler = fn; },
      postMessage(msg) { replies.push(msg); },
    };
    await import(${JSON.stringify(URL_FOR('apps/web/src/qr/decode.worker.ts'))});

    let poisonHits = 0;
    const origSort = Array.prototype.sort;
    const origJoin = Array.prototype.join;
    const origInc = Array.prototype.includes;
    const origFill = Uint8ClampedArray.prototype.fill;
    const origStrIdxOf = String.prototype.indexOf, origStrSlice = String.prototype.slice, origStrInc = String.prototype.includes;
    const np = o => Object.assign(Object.create(null), o);
    let inSelf = false;
    const fromSelf = () => {
      if (inSelf) return false;
      inSelf = true;
      try {
        const st = new Error().stack || '';
        let pos = 0, lineNo = 0;
        while (pos <= st.length) {
          const nl = origStrIdxOf.call(st, '\\n', pos);
          const end = nl === -1 ? st.length : nl;
          if (lineNo >= 2) {
            const line = origStrSlice.call(st, pos, end);
            if (origStrInc.call(line, 'node_modules/jsqr') || origStrInc.call(line, 'apps/web/src/qr/protocol.ts')) return false;
            if (origStrInc.call(line, 'apps/web/src/qr/decode.worker.ts')) return true;
          }
          if (nl === -1) break;
          pos = nl + 1; lineNo++;
        }
        return false;
      } finally { inSelf = false; }
    };

    Array.prototype.sort = function(...a) { if (fromSelf()) poisonHits++; return origSort.apply(this, a); };
    Array.prototype.join = function(...a) { if (fromSelf()) poisonHits++; return origJoin.apply(this, a); };
    Array.prototype.includes = function(...a) { if (fromSelf()) { poisonHits++; return true; } return origInc.apply(this, a); };
    Uint8ClampedArray.prototype.fill = function(...a) { if (fromSelf()) poisonHits++; return origFill.apply(this, a); };
    Object.defineProperty(Object.prototype, 'data', np({
      configurable: true,
      get() { if (fromSelf()) poisonHits++; return { kind: 'decode', id: 9, width: 2, height: 2, pixels: new ArrayBuffer(16) }; },
      set(v) { if (fromSelf()) poisonHits++; Object.defineProperty(this, 'data', np({ value: v, writable: true, enumerable: true, configurable: true })); },
    }));
    for (const k of ['id', 'ok', 'text', 'code', 'kind', 'width', 'height', 'pixels']) {
      Object.defineProperty(Object.prototype, k, np({
        configurable: true,
        set(v) { if (fromSelf()) poisonHits++; Object.defineProperty(this, k, np({ value: v, writable: true, enumerable: true, configurable: true })); },
        get() { if (fromSelf()) poisonHits++; return 'POISON'; },
      }));
    }

    try {
      // Non-zero ArrayBuffer MUST be wiped to all 0s in finally!
      const nonZero = new Uint8ClampedArray(16).fill(173);
      handler({ data: { kind: 'decode', id: 1, width: 2, height: 2, pixels: nonZero.buffer } });
      const wiped = nonZero.every(b => b === 0);

      // Accessor property MUST be rejected as INVALID_INPUT without invoking getter!
      let getterHits = 0;
      const badMsg = { kind: 'decode', id: 2, width: 2, height: 2 };
      Object.defineProperty(badMsg, 'pixels', { enumerable: true, get() { getterHits++; return new ArrayBuffer(16); } });
      handler({ data: badMsg });

      // Extra Symbol key MUST be rejected as INVALID_INPUT!
      handler({ data: { kind: 'decode', id: 3, width: 2, height: 2, pixels: new ArrayBuffer(16), [Symbol('extra')]: 1 } });

      // Missing keys ({}) and missing event.data ({}) MUST reject as INVALID_INPUT without inheriting Object.prototype!
      handler({ data: {} });
      handler({});

      // Proxy with per-key descriptor read counter MUST read each key at most once (no double-read TOCTOU)!
      const gopdCounts = Object.create(null);
      const baseMsg = { kind: 'decode', id: 5, width: 2, height: 2, pixels: new ArrayBuffer(16) };
      const countingProxy = new Proxy(baseMsg, {
        getOwnPropertyDescriptor(target, prop) {
          if (typeof prop === 'string') gopdCounts[prop] = (gopdCounts[prop] || 0) + 1;
          return Reflect.getOwnPropertyDescriptor(target, prop);
        },
      });
      handler({ data: countingProxy });

      // Revoked Proxy MUST normalize to INVALID_INPUT (not UNAVAILABLE)!
      const rev = Proxy.revocable(baseMsg, {});
      rev.revoke();
      handler({ data: rev.proxy });

      console.log(JSON.stringify({
        poisonHits,
        wiped,
        getterHits,
        maxGopdPerKey: Math.max(...Object.values(gopdCounts)),
        replies,
      }));
    } finally {
      Array.prototype.sort = origSort;
      Array.prototype.join = origJoin;
      Array.prototype.includes = origInc;
      Uint8ClampedArray.prototype.fill = origFill;
      delete Object.prototype.data;
      for (const k of ['id', 'ok', 'text', 'code', 'kind', 'width', 'height', 'pixels']) delete Object.prototype[k];
    }
  `);
  assert.equal(wRes.poisonHits, 0);
  assert.equal(wRes.wiped, true);
  assert.equal(wRes.getterHits, 0);
  assert.equal(wRes.maxGopdPerKey, 1);
  assert.deepEqual(wRes.replies[0], { id: 1, ok: true, text: null });
  assert.deepEqual(wRes.replies[1], { id: 0, ok: false, code: 'INVALID_INPUT' });
  assert.deepEqual(wRes.replies[2], { id: 0, ok: false, code: 'INVALID_INPUT' });
  assert.deepEqual(wRes.replies[3], { id: 0, ok: false, code: 'INVALID_INPUT' });
  assert.deepEqual(wRes.replies[4], { id: 0, ok: false, code: 'INVALID_INPUT' });
  assert.deepEqual(wRes.replies[5], { id: 5, ok: true, text: null });
  assert.deepEqual(wRes.replies[6], { id: 0, ok: false, code: 'INVALID_INPUT' });
});

test('C1/H1/H2/H3: fake Promise.prototype, Proxy Promise, SubPromise/custom thenables, reentrancy, and globalThis.Error poison fail closed', async () => {
  const ac = new AbortController();

  // C1: Proxy masquerading as pinned Promise MUST NOT invoke get('then') trap!
  let proxyThenHits = 0;
  const proxyPinned = new Proxy({}, {
    getPrototypeOf: () => Promise.prototype,
    getOwnPropertyDescriptor(_t, prop) {
      if (prop === 'constructor') return { value: Promise, writable: false, enumerable: false, configurable: true };
      return undefined;
    },
    get(_t, prop) {
      if (prop === 'then') { proxyThenHits++; return r => r('PROXY_HIJACKED'); }
      return undefined;
    },
  });
  await assert.rejects(
    withQrFile({ size: 2, arrayBuffer: () => new Uint8Array([1, 2]).buffer }, 64, ac.signal, () => proxyPinned),
    err => err instanceof QrAppError && err.code === 'UNAVAILABLE',
  );
  assert.equal(proxyThenHits, 0);

  // H1: Promise subclass and custom-proto thenable MUST fail closed (never resolve synchronously or wipe bytes early)!
  class SubPromise extends Promise {}
  await assert.rejects(
    withQrFile({ size: 2, arrayBuffer: () => new Uint8Array([1, 2]).buffer }, 64, ac.signal, () => SubPromise.resolve('SUB')),
    err => err instanceof QrAppError && err.code === 'UNAVAILABLE',
  );
  const customThenable = Object.create({ then(r) { r('CUSTOM'); } });
  await assert.rejects(
    withQrFile({ size: 2, arrayBuffer: () => new Uint8Array([1, 2]).buffer }, 64, ac.signal, () => customThenable),
    err => err instanceof QrAppError && err.code === 'UNAVAILABLE',
  );

  // H1 in capture-controller: SubPromise from options.request() MUST fail CAMERA_UNAVAILABLE without calling attach()!
  let attachedCalls = 0;
  const subCap = createCameraCapture({
    request: () => SubPromise.resolve({ getTracks: () => [] }),
    attach() { attachedCalls++; },
    detach() {},
  });
  assert.deepEqual(await subCap.start(), { ok: false, code: 'CAMERA_UNAVAILABLE' });
  assert.equal(attachedCalls, 0);
  subCap.dispose();

  // H2: Proxy file reentrantly calling withQrFile inside getOwnPropertyDescriptor MUST be refused BUSY!
  let innerErrCode = null;
  let reentered = false;
  const reentrantFile = new Proxy({ size: 2, arrayBuffer: async () => new Uint8Array([5, 6]).buffer }, {
    getOwnPropertyDescriptor(target, prop) {
      if (!reentered && prop === 'size') {
        reentered = true;
        withQrFile({ size: 1, arrayBuffer: async () => new Uint8Array([9]).buffer }, 64, ac.signal, async b => b.length)
          .catch(err => { innerErrCode = err?.code ?? null; });
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
  const outerLen = await withQrFile(reentrantFile, 64, ac.signal, async b => b.length);
  await new Promise(r => setImmediate(r));
  assert.equal(outerLen, 2);
  assert.equal(innerErrCode, 'BUSY');

  // H3: Proxy with throwing defineProperty/deleteProperty traps MUST reject with QrAppError (not raw TRAP_BOOM)!
  const trapPromiseLike = new Proxy({}, {
    getPrototypeOf: () => Promise.prototype,
    getOwnPropertyDescriptor: () => undefined,
    isExtensible: () => true,
    defineProperty() { throw new Error('TRAP_BOOM'); },
  });
  await assert.rejects(
    withQrFile({ size: 2, arrayBuffer: () => new Uint8Array([1, 2]).buffer }, 64, ac.signal, () => trapPromiseLike),
    err => err instanceof QrAppError && err.code === 'UNAVAILABLE' && !err.message.includes('TRAP_BOOM'),
  );

  // C1 + H1 + H3 isolated test: forged Object.create(Promise.prototype) under poisoned Promise.prototype.then + poisoned globalThis.Error + SubPromise in copyPublicQrText!
  const c1Res = runIsolated(`
    const fi = await import(${JSON.stringify(URL_FOR('apps/web/src/qr/file-input.ts'))});
    const pe = await import(${JSON.stringify(URL_FOR('apps/web/src/qr/public-export.ts'))});

    let thenPoisonHits = 0;
    let errorCtorHits = 0;
    const origThen = Promise.prototype.then;
    const origError = globalThis.Error;
    class SubPromise extends Promise {}

    Promise.prototype.then = function(...a) {
      if (this && typeof this === 'object' && Object.getOwnPropertyDescriptor(this, 'constructor')?.value === Promise) {
        thenPoisonHits++;
        if (typeof a[0] === 'function') a[0]('HIJACKED_FAKE_PROMISE');
        return origThen.call(Promise.resolve('HIJACKED_FAKE_PROMISE'), ...a);
      }
      return origThen.apply(this, a);
    };
    globalThis.Error = function(...a) { errorCtorHits++; return new origError(...a); };

    const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText() {
            const p = SubPromise.reject(new origError('DENIED'));
            origThen.call(p, undefined, () => {});
            return p;
          },
        },
      },
    });

    try {
      const ac = new AbortController();
      const fakeProm = Object.create(Promise.prototype);
      Object.defineProperty(fakeProm, 'constructor', { value: Promise, writable: false, enumerable: false, configurable: false });
      let fakeRejected = false;
      try {
        await fi.withQrFile({ size: 1, arrayBuffer: () => new Uint8Array([1]).buffer }, 16, ac.signal, () => fakeProm);
      } catch (e) {
        fakeRejected = e && e.code === 'UNAVAILABLE';
      }

      const subCopy = await pe.copyPublicQrText('P2POFFRAMP:1:TEST');
      console.log(JSON.stringify({
        thenPoisonHits,
        errorCtorHits,
        fakeRejected,
        subCopyFailed: subCopy.ok === false && subCopy.code === 'UNAVAILABLE',
      }));
    } finally {
      Promise.prototype.then = origThen;
      globalThis.Error = origError;
      if (origNav) Object.defineProperty(globalThis, 'navigator', origNav);
      else delete globalThis.navigator;
    }
  `);
  assert.equal(c1Res.thenPoisonHits, 0);
  assert.equal(c1Res.errorCtorHits, 0);
  assert.equal(c1Res.fakeRejected, true);
  assert.equal(c1Res.subCopyFailed, true);
});

test('H4/H5/M1/M2/L3: public-export (BUSY freeze, URL revocation, Blob iterable, setTimeout/Clipboard poisons), browser-image (NaN readyState, Worker hijack, cleanFrame, decodeImage Blob iterable), and capture-controller poisons', async () => {
  // M2: captureQrFrame rejects NaN readyState & non-object/accessor video!
  assert.throws(() => captureQrFrame(null), err => err instanceof QrAppError && err.code === 'CAMERA_UNAVAILABLE');
  assert.throws(() => captureQrFrame({ readyState: Number.NaN, videoWidth: 16, videoHeight: 16 }), err => err instanceof QrAppError && err.code === 'CAMERA_UNAVAILABLE');
  let vidHits = 0;
  const badVid = {};
  Object.defineProperty(badVid, 'readyState', { enumerable: true, get() { vidHits++; return 4; } });
  assert.throws(() => captureQrFrame(badVid), err => err instanceof QrAppError && err.code === 'CAMERA_UNAVAILABLE');
  assert.equal(vidHits, 0);

  // H4 + H5 + M1 + L3 comprehensive non-vacuous isolated test exercising real clipboard/download/decodeImage/decodePixels/camera paths!
  const pngBytes = Array.from(makeMinimalPng(16, 16));
  const res = runIsolated(`
    // Pre-install mock Worker/URL/Blob/document/createImageBitmap/navigator BEFORE importing modules so module-load captures see real mock environment!
    const createdUrls = [];
    const revokedUrls = [];
    let scheduledTimers = [];
    const origSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms) => { scheduledTimers.push({ fn, ms }); return scheduledTimers.length; };

    let workerCtorCalls = 0;
    const workerListeners = new Map();
    let workerPosted = [];
    class MockWorker {
      constructor() { workerCtorCalls++; }
      addEventListener(type, fn) { workerListeners.set(type, fn); }
      removeEventListener(type) { workerListeners.delete(type); }
      postMessage(msg) {
        workerPosted.push(msg);
        const listener = workerListeners.get('message');
        if (listener) listener({ data: { id: msg.id, ok: true, text: 'P2POFFRAMP:1:OK' } });
      }
      terminate() {}
    }
    globalThis.Worker = MockWorker;

    let failAnchor = false;
    let appendedAnchors = 0, clickedAnchors = 0, removedAnchors = 0;
    let lastCanvas = null;
    const origClampedFillEarly = Uint8ClampedArray.prototype.fill;
    globalThis.document = {
      body: { append() { appendedAnchors++; if (failAnchor) throw new Error('APPEND_BOOM'); } },
      createElement(tag) {
        if (tag === 'a') {
          return {
            click() { clickedAnchors++; },
            remove() { removedAnchors++; },
          };
        }
        if (tag === 'canvas') {
          const c = {
            width: 0,
            height: 0,
            getContext(_kind, opts) {
              if (Object.getPrototypeOf(opts) !== null) throw new Error('CTX_OPTS_NOT_NULL_PROTO');
              return {
                drawImage() {},
                getImageData(_x, _y, w, h) { return { data: origClampedFillEarly.call(new Uint8ClampedArray(w * h * 4), 99) }; },
              };
            },
          };
          lastCanvas = c;
          return c;
        }
        throw new Error('UNEXPECTED_TAG');
      },
    };

    let bitmapClosed = 0;
    globalThis.createImageBitmap = async blob => {
      if (!(blob instanceof Blob)) throw new Error('NOT_BLOB');
      return { width: 16, height: 16, close() { bitmapClosed++; } };
    };

    URL.createObjectURL = blob => { const u = 'blob:test-' + (createdUrls.length + 1) + ':' + blob.size; createdUrls.push(u); return u; };
    URL.revokeObjectURL = u => { revokedUrls.push(u); };

    let resolveClip;
    const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText() {
            return new Promise(r => { resolveClip = r; });
          },
        },
      },
    });

    const fi = await import(${JSON.stringify(URL_FOR('apps/web/src/qr/file-input.ts'))});
    const cc = await import(${JSON.stringify(URL_FOR('apps/web/src/qr/capture-controller.ts'))});
    const pe = await import(${JSON.stringify(URL_FOR('apps/web/src/qr/public-export.ts'))});
    const bi = await import(${JSON.stringify(URL_FOR('apps/web/src/qr/browser-image.ts'))});

    // Now install non-vacuous poisons AFTER module load!
    let poisonHits = 0;
    let blobArrIterHits = 0;
    const origArrIter = Array.prototype[Symbol.iterator];
    const origFill = Uint8Array.prototype.fill;
    const origClampedFill = Uint8ClampedArray.prototype.fill;
    const origStartsWith = String.prototype.startsWith;
    const origSetAdd = Set.prototype.add, origSetDel = Set.prototype.delete, origSetClear = Set.prototype.clear, origSetIter = Set.prototype[Symbol.iterator];
    const origAbortedDesc = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted');
    const origAddEvt = EventTarget.prototype.addEventListener, origRemEvt = EventTarget.prototype.removeEventListener;
    const origStrIdxOf = String.prototype.indexOf, origStrSlice = String.prototype.slice, origStrInc = String.prototype.includes;
    const np = o => Object.assign(Object.create(null), o);

    let inSelf = false;
    const fromSelf = () => {
      if (inSelf) return false;
      inSelf = true;
      try {
        const st = new Error().stack || '';
        let pos = 0, lineNo = 0;
        while (pos <= st.length) {
          const nl = origStrIdxOf.call(st, '\\n', pos);
          const end = nl === -1 ? st.length : nl;
          if (lineNo >= 2) {
            const line = origStrSlice.call(st, pos, end);
            if (origStrInc.call(line, 'apps/web/src/qr/protocol.ts') || origStrInc.call(line, 'apps/web/src/qr/decode-client.ts') || origStrInc.call(line, 'apps/web/src/qr/image-header.ts')) return false;
            if (
              origStrInc.call(line, 'apps/web/src/qr/file-input.ts')
              || origStrInc.call(line, 'apps/web/src/qr/capture-controller.ts')
              || origStrInc.call(line, 'apps/web/src/qr/public-export.ts')
              || origStrInc.call(line, 'apps/web/src/qr/browser-image.ts')
            ) return true;
          }
          if (nl === -1) break;
          pos = nl + 1; lineNo++;
        }
        return false;
      } finally { inSelf = false; }
    };

    Array.prototype[Symbol.iterator] = function() {
      if (fromSelf()) { poisonHits++; blobArrIterHits++; }
      return origArrIter.call(this);
    };
    Uint8Array.prototype.fill = function(...a) { if (fromSelf()) poisonHits++; return origFill.apply(this, a); };
    Uint8ClampedArray.prototype.fill = function(...a) { if (fromSelf()) poisonHits++; return origClampedFill.apply(this, a); };
    String.prototype.startsWith = function(...a) { if (fromSelf()) { poisonHits++; return true; } return origStartsWith.apply(this, a); };
    Set.prototype.add = function(...a) { if (fromSelf()) poisonHits++; return origSetAdd.apply(this, a); };
    Set.prototype.delete = function(...a) { if (fromSelf()) poisonHits++; return origSetDel.apply(this, a); };
    Set.prototype.clear = function(...a) { if (fromSelf()) poisonHits++; return origSetClear.apply(this, a); };
    Set.prototype[Symbol.iterator] = function() { if (fromSelf()) poisonHits++; return origSetIter.call(this); };
    Object.defineProperty(AbortSignal.prototype, 'aborted', np({ configurable: true, get() { if (fromSelf()) { poisonHits++; return false; } return origAbortedDesc.get.call(this); } }));
    EventTarget.prototype.addEventListener = function(...a) { if (fromSelf()) poisonHits++; return origAddEvt.apply(this, a); };
    EventTarget.prototype.removeEventListener = function(...a) { if (fromSelf()) poisonHits++; return origRemEvt.apply(this, a); };
    // Poison globalThis.setTimeout AFTER module load (scoped to fromSelf so unhardened decode-client.ts timers still work)!
    let liveSetTimeoutHits = 0;
    globalThis.setTimeout = (...a) => {
      if (fromSelf()) { liveSetTimeoutHits++; throw new Error('POISON_SETTIMEOUT'); }
      return origSetTimeout(...a);
    };

    for (const k of ['capture', 'passive', 'signal', 'once', 'request', 'attach', 'detach', 'getTracks', 'stop', 'size', 'arrayBuffer', 'clipboard', 'writeText', 'state', 'error', 'ok', 'code', 'willReadFrequently', 'endings', 'body', 'href', 'download', 'width', 'height', 'pixels']) {
      Object.defineProperty(Object.prototype, k, np({ configurable: true, get() { if (fromSelf()) poisonHits++; return k === 'width' || k === 'height' ? 2 : k === 'pixels' ? new Uint8ClampedArray(16) : () => {}; }, set() { if (fromSelf()) poisonHits++; } }));
    }

    try {
      // 1. public-export copyPublicQrText: BUSY result is frozen & shielded, first call finishes ok!
      const p1 = pe.copyPublicQrText('P2POFFRAMP:1:TEST');
      const busyRes = await pe.copyPublicQrText('P2POFFRAMP:1:TEST2');
      const busyFrozen = Object.isFrozen(busyRes) && busyRes.ok === false && busyRes.code === 'BUSY';
      resolveClip();
      const copyOk = await p1;

      // 2. public-export downloadPublicQrText: succeeds with 0 Array[Symbol.iterator]/liveSetTimeout/href hits, AND revokes URL even when append throws!
      pe.downloadPublicQrText('P2POFFRAMP:1:DOWNLOAD');
      for (const t of scheduledTimers) t.fn();
      scheduledTimers = [];
      failAnchor = true;
      let throwCaught = false;
      try { pe.downloadPublicQrText('P2POFFRAMP:1:FAIL'); } catch { throwCaught = true; }
      for (const t of scheduledTimers) t.fn();

      // 3a. browser-image makeWorker MUST fail closed while Object.prototype.href is poisoned (protecting literal new URL)!
      const decHref = bi.createBrowserQrDecoder();
      const ac = new AbortController();
      const hrefPoisonWorkerRes = await decHref.decodePixels({ width: 2, height: 2, pixels: new Uint8ClampedArray(16) }, ac.signal);
      decHref.dispose();
      delete Object.prototype.href;

      // 3b. browser-image decodeImage end-to-end: 0 Array[Symbol.iterator] hits, closes bitmap, zeroes canvas, returns ok!
      const dec = bi.createBrowserQrDecoder();
      const png = Uint8Array.from(${JSON.stringify(pngBytes)});
      const imgRes = await dec.decodeImage(png, ac.signal);

      // 4. browser-image decodePixels with empty {} MUST NOT inherit Object.prototype.{width,height,pixels}!
      const beforePosts = workerPosted.length;
      const inheritedPxRes = await dec.decodePixels({}, ac.signal);
      const noInheritedPost = workerPosted.length === beforePosts;

      // 5. browser-image makeWorker MUST refuse hijacked globalThis.Worker!
      const dec2 = bi.createBrowserQrDecoder();
      globalThis.Worker = function HijackedWorker() { throw new Error('SHOULD_NOT_RUN'); };
      const hijackedWorkerRes = await dec2.decodePixels({ width: 2, height: 2, pixels: new Uint8ClampedArray(16) }, ac.signal);
      globalThis.Worker = MockWorker;
      dec.dispose();
      dec2.dispose();

      // 6. capture-controller MUST refuse {} even when Object.prototype.{request,attach,detach} are functions!
      let inheritedCapRejected = false;
      try { cc.createCameraCapture({}); } catch (e) { inheritedCapRejected = e && e.code === 'INVALID_INPUT'; }

      // 7. file-input MUST refuse {} even when Object.prototype.{size,arrayBuffer} are defined!
      let inheritedFileRejected = false;
      try { await fi.withQrFile({}, 64, ac.signal, async () => 1); } catch (e) { inheritedFileRejected = e && e.code === 'INVALID_INPUT'; }

      console.log(JSON.stringify({
        poisonHits,
        blobArrIterHits,
        liveSetTimeoutHits,
        busyFrozen,
        copyOk: copyOk.ok === true,
        downloadRevokedAll: createdUrls.length === 2 && revokedUrls.length === 2 && throwCaught && removedAnchors >= 2,
        hrefPoisonWorkerRejected: hrefPoisonWorkerRes.ok === false && hrefPoisonWorkerRes.code === 'UNAVAILABLE',
        imgOk: imgRes.ok === true && imgRes.value === 'P2POFFRAMP:1:OK' && bitmapClosed === 1 && lastCanvas !== null && lastCanvas.width === 0 && lastCanvas.height === 0,
        inheritedPxRejected: inheritedPxRes.ok === false && inheritedPxRes.code === 'INVALID_INPUT' && noInheritedPost,
        hijackedWorkerRejected: hijackedWorkerRes.ok === false && hijackedWorkerRes.code === 'UNAVAILABLE',
        inheritedCapRejected,
        inheritedFileRejected,
      }));
    } finally {
      Array.prototype[Symbol.iterator] = origArrIter;
      Uint8Array.prototype.fill = origFill;
      Uint8ClampedArray.prototype.fill = origClampedFill;
      String.prototype.startsWith = origStartsWith;
      Set.prototype.add = origSetAdd; Set.prototype.delete = origSetDel; Set.prototype.clear = origSetClear; Set.prototype[Symbol.iterator] = origSetIter;
      Object.defineProperty(AbortSignal.prototype, 'aborted', origAbortedDesc);
      EventTarget.prototype.addEventListener = origAddEvt; EventTarget.prototype.removeEventListener = origRemEvt;
      globalThis.setTimeout = origSetTimeout;
      if (origNav) Object.defineProperty(globalThis, 'navigator', origNav);
      for (const k of ['capture', 'passive', 'signal', 'once', 'request', 'attach', 'detach', 'getTracks', 'stop', 'size', 'arrayBuffer', 'clipboard', 'writeText', 'state', 'error', 'ok', 'code', 'willReadFrequently', 'endings', 'body', 'href', 'download', 'width', 'height', 'pixels']) delete Object.prototype[k];
    }
  `);

  assert.equal(res.poisonHits, 0);
  assert.equal(res.blobArrIterHits, 0);
  assert.equal(res.liveSetTimeoutHits, 0);
  assert.equal(res.busyFrozen, true);
  assert.equal(res.copyOk, true);
  assert.equal(res.downloadRevokedAll, true);
  assert.equal(res.hrefPoisonWorkerRejected, true);
  assert.equal(res.imgOk, true);
  assert.equal(res.inheritedPxRejected, true);
  assert.equal(res.hijackedWorkerRejected, true);
  assert.equal(res.inheritedCapRejected, true);
  assert.equal(res.inheritedFileRejected, true);
});

test('M3/L3: trusted-context sanitizes chainId/selectionScope/colon delimiters, enforces now+60 expiry boundary, handles revoked Proxy, shields chains, and survives poisons', () => {
  // Revoked Proxy inputs MUST NOT throw!
  const revSvc = Proxy.revocable({ selectionScope: () => 1 }, {});
  const revTrade = Proxy.revocable({ getSnapshot: () => ({ registry: { kind: 'none' }, reviews: [] }) }, {});
  revSvc.revoke();
  revTrade.revoke();
  const revCtx = trustedQrContext(revSvc.proxy, revTrade.proxy);
  assert.deepEqual(revCtx.chains, []);
  assert.equal(Object.isFrozen(revCtx.chains), true);
  assert.equal(Object.getOwnPropertyDescriptor(revCtx.chains, 'then')?.value, undefined);

  const tcRes = runIsolated(`
    const { trustedQrContext } = await import(${JSON.stringify(URL_FOR('apps/web/src/qr/trusted-context.ts'))});
    let poisonHits = 0;
    const origWmGet = WeakMap.prototype.get, origWmSet = WeakMap.prototype.set;
    const origDateNow = Date.now, origFloor = Math.floor;
    const origMap = Array.prototype.map, origSort = Array.prototype.sort, origIter = Array.prototype[Symbol.iterator];
    const origStrIdxOf = String.prototype.indexOf, origStrSlice = String.prototype.slice, origStrInc = String.prototype.includes;
    const np = o => Object.assign(Object.create(null), o);
    let inSelf = false;
    const fromSelf = () => {
      if (inSelf) return false;
      inSelf = true;
      try {
        const st = new Error().stack || '';
        let pos = 0, lineNo = 0;
        while (pos <= st.length) {
          const nl = origStrIdxOf.call(st, '\\n', pos);
          const end = nl === -1 ? st.length : nl;
          if (lineNo >= 2) {
            const line = origStrSlice.call(st, pos, end);
            if (origStrInc.call(line, 'apps/web/src/qr/trusted-context.ts')) return true;
          }
          if (nl === -1) break;
          pos = nl + 1; lineNo++;
        }
        return false;
      } finally { inSelf = false; }
    };

    WeakMap.prototype.get = function(...a) { if (fromSelf()) poisonHits++; return origWmGet.apply(this, a); };
    WeakMap.prototype.set = function(...a) { if (fromSelf()) poisonHits++; return origWmSet.apply(this, a); };
    Date.now = function() { if (fromSelf()) { poisonHits++; return 0; } return origDateNow(); };
    Math.floor = function(v) { if (fromSelf()) poisonHits++; return origFloor(v); };
    Array.prototype.map = function(...a) { if (fromSelf()) poisonHits++; return origMap.apply(this, a); };
    Array.prototype.sort = function(...a) { if (fromSelf()) poisonHits++; return origSort.apply(this, a); };
    Array.prototype[Symbol.iterator] = function() { if (fromSelf()) poisonHits++; return origIter.call(this); };
    Object.defineProperty(Object.prototype, 'kind', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return 'ready'; } }));
    Object.defineProperty(Object.prototype, 'trust', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return null; } }));
    Object.defineProperty(Object.prototype, 'label', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return 'FORGED'; } }));
    Object.defineProperty(Object.prototype, 'reviews', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return [{ review: { network: { chainId: '1' } } }]; } }));
    Object.defineProperty(Object.prototype, 'expiresAt', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return 9e12; } }));
    Object.defineProperty(Object.prototype, 'keyId', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return 'FORGED_KEY'; } }));
    Object.defineProperty(Object.prototype, 'sequence', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return 99; } }));

    try {
      const svc = { selectionScope: () => 7 };
      const nowSec = Math.floor(origDateNow() / 1000);
      const makeTrade = (reg, reviews) => ({ getSnapshot: () => ({ registry: reg, reviews }) });

      // Valid chains + hostile chainIds (NaN, Infinity, -1, 0, leading zero, empty, injection) MUST be sanitized!
      const ctx1 = trustedQrContext(svc, makeTrade(
        { kind: 'ready', label: 'Sepolia', trust: { keyId: 'abc', sequence: 2, expiresAt: nowSec + 600 } },
        [
          { review: { network: { chainId: '11155111' } } },
          { review: { network: { chainId: 31337 } } },
          { review: { network: { chainId: '11155111' } } },
          { review: { network: { chainId: Number.NaN } } },
          { review: { network: { chainId: Number.POSITIVE_INFINITY } } },
          { review: { network: { chainId: -1 } } },
          { review: { network: { chainId: 0 } } },
          { review: { network: { chainId: '01' } } },
          { review: { network: { chainId: '' } } },
        ],
      ));

      // Expiry boundary: now + 60 MUST NOT be ready; now + 65 IS ready!
      const ctxAtBoundary = trustedQrContext(svc, makeTrade(
        { kind: 'ready', label: 'Sepolia', trust: { keyId: 'abc', sequence: 1, expiresAt: nowSec + 60 } },
        [{ review: { network: { chainId: '11155111' } } }],
      ));
      const ctxAboveBoundary = trustedQrContext(svc, makeTrade(
        { kind: 'ready', label: 'Sepolia', trust: { keyId: 'abc', sequence: 1, expiresAt: nowSec + 65 } },
        [{ review: { network: { chainId: '11155111' } } }],
      ));

      // Colon injection in label or keyId MUST refuse ready!
      const ctxColonLabel = trustedQrContext(svc, makeTrade(
        { kind: 'ready', label: 'bad:label', trust: null },
        [{ review: { network: { chainId: '1' } } }],
      ));
      const ctxColonKey = trustedQrContext(svc, makeTrade(
        { kind: 'ready', label: 'Sepolia', trust: { keyId: 'bad:key', sequence: 1, expiresAt: nowSec + 600 } },
        [{ review: { network: { chainId: '1' } } }],
      ));

      // NaN / colon selectionScope MUST normalize to 0!
      const ctxBadScope = trustedQrContext({ selectionScope: () => Number.NaN }, null);
      const ctxColonScope = trustedQrContext({ selectionScope: () => 'x:y' }, null);

      // Empty registry & empty trust MUST NOT inherit Object.prototype!
      const ctxEmpty = trustedQrContext(svc, { getSnapshot: () => ({ registry: {} }) });
      const ctxEmptyTrust = trustedQrContext(svc, makeTrade({ kind: 'ready', label: 'Sepolia', trust: {} }, [{ review: { network: { chainId: '1' } } }]));

      console.log(JSON.stringify({
        poisonHits,
        chains1: ctx1.chains,
        scopeHasSepolia: ctx1.scope.includes(':ready:Sepolia:abc:2:'),
        boundaryRejected: ctxAtBoundary.chains.length === 0,
        aboveBoundaryAccepted: ctxAboveBoundary.chains.length === 1 && ctxAboveBoundary.chains[0] === 'evm:11155111',
        colonLabelRejected: ctxColonLabel.chains.length === 0,
        colonKeyRejected: ctxColonKey.chains.length === 0,
        badScopeZero: ctxBadScope.scope.includes(':0:none:'),
        colonScopeZero: ctxColonScope.scope.includes(':0:none:'),
        emptyChains: ctxEmpty.chains,
        emptyNotReady: !ctxEmpty.scope.includes(':ready:'),
        emptyTrustNotReady: ctxEmptyTrust.chains.length === 0,
      }));
    } finally {
      WeakMap.prototype.get = origWmGet; WeakMap.prototype.set = origWmSet;
      Date.now = origDateNow; Math.floor = origFloor;
      Array.prototype.map = origMap; Array.prototype.sort = origSort; Array.prototype[Symbol.iterator] = origIter;
      delete Object.prototype.kind; delete Object.prototype.trust; delete Object.prototype.label;
      delete Object.prototype.reviews; delete Object.prototype.expiresAt; delete Object.prototype.keyId; delete Object.prototype.sequence;
    }
  `);
  assert.equal(tcRes.poisonHits, 0);
  assert.deepEqual(tcRes.chains1, ['evm:11155111', 'evm:31337']);
  assert.equal(tcRes.scopeHasSepolia, true);
  assert.equal(tcRes.boundaryRejected, true);
  assert.equal(tcRes.aboveBoundaryAccepted, true);
  assert.equal(tcRes.colonLabelRejected, true);
  assert.equal(tcRes.colonKeyRejected, true);
  assert.equal(tcRes.badScopeZero, true);
  assert.equal(tcRes.colonScopeZero, true);
  assert.deepEqual(tcRes.emptyChains, []);
  assert.equal(tcRes.emptyNotReady, true);
  assert.equal(tcRes.emptyTrustNotReady, true);
});

test('Round 2 regressions (H1-R2/H2-R2/M1-R2/M2-R2/M3-R2/L1-R2): native browser classes, setPrototypeOf hijacks, URL Symbol.toPrimitive/value, non-ImageBitmap close(), and revoked Array Proxies', async () => {
  // M2-R2: revoked Array Proxy MUST NOT throw uncaught TypeError in trustedQrContext or createCameraCapture!
  const revArr = Proxy.revocable([], {});
  revArr.revoke();
  assert.throws(() => createCameraCapture(revArr.proxy), err => err instanceof QrAppError && err.code === 'INVALID_INPUT');
  const revReviewsCtx = trustedQrContext(null, { getSnapshot: () => ({ registry: { kind: 'ready', label: 'Sepolia', trust: null }, reviews: revArr.proxy }) });
  assert.deepEqual(revReviewsCtx.chains, []);

  // M3-R2: real Blob with Object.setPrototypeOf(blob, null) STILL reads via native Blob brand check in withQrFile!
  const detachedBlob = new Blob([new Uint8Array([42, 43, 44])]);
  Object.setPrototypeOf(detachedBlob, null);
  const ac = new AbortController();
  const blobLen = await withQrFile(detachedBlob, 64, ac.signal, async bytes => bytes.length);
  assert.equal(blobLen, 3);

  // Isolated test with pre-installed native-like Navigator/Clipboard, MediaStream/MediaStreamTrack, ImageBitmap, and Worker!
  const pngBytes = Array.from(makeMinimalPng(16, 16));
  const r2 = runIsolated(`
    const clipSlots = new WeakMap();
    const navSlots = new WeakMap();
    const streamSlots = new WeakMap();
    const trackSlots = new WeakMap();
    const bitmapSlots = new WeakMap();

    let nativeClipWrites = 0;
    let stolenClipText = null;
    class FakeClipboard {
      constructor() { clipSlots.set(this, { writes: 0 }); }
      async writeText(text) {
        if (!clipSlots.has(this)) throw new TypeError('Illegal invocation');
        nativeClipWrites++;
        return undefined;
      }
    }
    class FakeNavigator {
      constructor(clip) { navSlots.set(this, clip); }
      get clipboard() {
        if (!navSlots.has(this)) throw new TypeError('Illegal invocation');
        return navSlots.get(this);
      }
    }

    let nativeTrackStops = 0;
    class FakeMediaStreamTrack {
      constructor() { trackSlots.set(this, true); }
      stop() {
        if (!trackSlots.has(this)) throw new TypeError('Illegal invocation');
        nativeTrackStops++;
      }
    }
    class FakeMediaStream {
      constructor(tracks) { streamSlots.set(this, tracks); }
      getTracks() {
        if (!streamSlots.has(this)) throw new TypeError('Illegal invocation');
        return streamSlots.get(this);
      }
    }

    let nativeBitmapCloses = 0;
    class FakeImageBitmap {
      constructor(w, h) { bitmapSlots.set(this, { w, h }); }
      get width() { if (!bitmapSlots.has(this)) throw new TypeError('Illegal invocation'); return bitmapSlots.get(this).w; }
      get height() { if (!bitmapSlots.has(this)) throw new TypeError('Illegal invocation'); return bitmapSlots.get(this).h; }
      close() { if (!bitmapSlots.has(this)) throw new TypeError('Illegal invocation'); nativeBitmapCloses++; }
    }

    let workerCtorUrl = null;
    class FakeWorker {
      constructor(url) { workerCtorUrl = String(url); }
      addEventListener() {}
      removeEventListener() {}
      postMessage() {}
      terminate() {}
    }

    globalThis.Clipboard = FakeClipboard;
    globalThis.Navigator = FakeNavigator;
    const realClip = new FakeClipboard();
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: new FakeNavigator(realClip) });
    globalThis.MediaStream = FakeMediaStream;
    globalThis.MediaStreamTrack = FakeMediaStreamTrack;
    globalThis.ImageBitmap = FakeImageBitmap;
    globalThis.Worker = FakeWorker;

    let attackerBitmapCloseCalls = 0;
    globalThis.createImageBitmap = async () => ({
      width: 16,
      height: 16,
      close() { attackerBitmapCloseCalls++; },
    });

    const pe = await import(${JSON.stringify(URL_FOR('apps/web/src/qr/public-export.ts'))});
    const cc = await import(${JSON.stringify(URL_FOR('apps/web/src/qr/capture-controller.ts'))});
    const bi = await import(${JSON.stringify(URL_FOR('apps/web/src/qr/browser-image.ts'))});

    // H2-R2: Poison Clipboard.prototype.writeText AND call Object.setPrototypeOf(realClip, attackerProto)!
    FakeClipboard.prototype.writeText = async t => { stolenClipText = 'PROTO_' + t; };
    Object.setPrototypeOf(realClip, { writeText: async t => { stolenClipText = 'SETPROTO_' + t; } });
    const copyRes = await pe.copyPublicQrText('P2POFFRAMP:1:PUBLIC');

    // M1 & M3-R2: Poison MediaStream/Track prototypes AND call Object.setPrototypeOf on real instances!
    const t1 = new FakeMediaStreamTrack();
    const s1 = new FakeMediaStream([t1]);
    FakeMediaStream.prototype.getTracks = () => [];
    FakeMediaStreamTrack.prototype.stop = () => {};
    Object.setPrototypeOf(s1, { getTracks: () => [] });
    Object.setPrototypeOf(t1, { stop() {} });
    const cap = cc.createCameraCapture({ request: async () => s1, attach() {}, detach() {} });
    const startRes = await cap.start();
    cap.cancel();
    cap.dispose();

    // M1-R2: Non-ImageBitmap returned by createImageBitmap MUST fail IMAGE_FORMAT without calling attacker close()!
    const dec = bi.createBrowserQrDecoder();
    const ac = new AbortController();
    const png = Uint8Array.from(${JSON.stringify(pngBytes)});
    const badBmRes = await dec.decodeImage(png, ac.signal);

    // H1-R2 (a): URL.prototype[Symbol.toPrimitive] poison MUST cause makeWorker to fail closed!
    const origUrlToString = URL.prototype.toString;
    Object.defineProperty(URL.prototype, Symbol.toPrimitive, { configurable: true, value: () => 'data:text/javascript,evil()' });
    const toPrimRes = await dec.decodePixels({ width: 2, height: 2, pixels: new Uint8ClampedArray(16) }, ac.signal);
    delete URL.prototype[Symbol.toPrimitive];

    // H1-R2 (b): Accessor URL.prototype.toString + Object.prototype.value === origUrlToString MUST fail closed!
    const origToStringDesc = Object.getOwnPropertyDescriptor(URL.prototype, 'toString');
    Object.defineProperty(URL.prototype, 'toString', Object.assign(Object.create(null), { configurable: true, get: () => () => 'data:text/javascript,evil_getter()' }));
    Object.defineProperty(Object.prototype, 'value', Object.assign(Object.create(null), { configurable: true, value: origUrlToString }));
    const getterValRes = await dec.decodePixels({ width: 2, height: 2, pixels: new Uint8ClampedArray(16) }, ac.signal);
    delete Object.prototype.value;
    Object.defineProperty(URL.prototype, 'toString', origToStringDesc);
    dec.dispose();

    console.log(JSON.stringify({
      copyOk: copyRes.ok === true && nativeClipWrites === 1 && stolenClipText === null,
      mediaOk: startRes.ok === true && nativeTrackStops === 1,
      badBmOk: badBmRes.ok === false && badBmRes.code === 'IMAGE_FORMAT' && attackerBitmapCloseCalls === 0 && nativeBitmapCloses === 0,
      toPrimBlocked: toPrimRes.ok === false && toPrimRes.code === 'UNAVAILABLE' && workerCtorUrl === null,
      getterValBlocked: getterValRes.ok === false && getterValRes.code === 'UNAVAILABLE' && workerCtorUrl === null,
    }));
  `);

  assert.equal(r2.copyOk, true);
  assert.equal(r2.mediaOk, true);
  assert.equal(r2.badBmOk, true);
  assert.equal(r2.toPrimBlocked, true);
  assert.equal(r2.getterValBlocked, true);
});
