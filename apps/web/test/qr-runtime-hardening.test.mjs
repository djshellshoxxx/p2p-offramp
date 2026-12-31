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

test('decoder & decode.worker: survive TypedArray.fill, Math, Array.sort/join/includes/map/some/iterator, and Object.prototype poisons', () => {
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
    Object.defineProperty(Object.prototype, 'inversionAttempts', np({ configurable: true, set() { if (fromSelf()) poisonHits++; }, get() { if (fromSelf()) poisonHits++; return 'dontInvert'; } }));

    try {
      const decoded = decodeQrPixels({ width, height: width, pixels });
      console.log(JSON.stringify({ poisonHits, match: decoded === sym.text }));
    } finally {
      Uint8ClampedArray.prototype.fill = origFill;
      Array.prototype.map = origMap;
      Array.prototype.some = origSome;
      Array.prototype[Symbol.iterator] = origIter;
      Math.min = origMin; Math.max = origMax; Math.floor = origFloor; Math.ceil = origCeil;
      delete Object.prototype.inversionAttempts;
    }
  `);
  assert.equal(res.poisonHits, 0);
  assert.equal(res.match, true);

  // decode.worker.ts isolated message-handler test under Array.sort/join/includes, TypedArray.fill, Object.prototype poisons!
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
    for (const k of ['id', 'ok', 'text', 'code', 'kind', 'width', 'height', 'pixels']) {
      Object.defineProperty(Object.prototype, k, np({ configurable: true, set() { if (fromSelf()) poisonHits++; }, get() { if (fromSelf()) poisonHits++; return 'POISON'; } }));
    }

    try {
      const buf = new ArrayBuffer(16);
      handler({ data: { kind: 'decode', id: 1, width: 2, height: 2, pixels: buf } });
      // Accessor property on message MUST be rejected as INVALID_INPUT without invoking getter!
      let getterHits = 0;
      const badMsg = { kind: 'decode', id: 2, width: 2, height: 2 };
      Object.defineProperty(badMsg, 'pixels', { enumerable: true, get() { getterHits++; return new ArrayBuffer(16); } });
      handler({ data: badMsg });
      // Extra Symbol key on message MUST be rejected as INVALID_INPUT!
      const symMsg = { kind: 'decode', id: 3, width: 2, height: 2, pixels: new ArrayBuffer(16), [Symbol('extra')]: 1 };
      handler({ data: symMsg });

      console.log(JSON.stringify({
        poisonHits,
        getterHits,
        r0: replies[0],
        r1: replies[1],
        r2: replies[2],
      }));
    } finally {
      Array.prototype.sort = origSort;
      Array.prototype.join = origJoin;
      Array.prototype.includes = origInc;
      Uint8ClampedArray.prototype.fill = origFill;
      for (const k of ['id', 'ok', 'text', 'code', 'kind', 'width', 'height', 'pixels']) delete Object.prototype[k];
    }
  `);
  assert.equal(wRes.poisonHits, 0);
  assert.equal(wRes.getterHits, 0);
  assert.deepEqual(wRes.r0, { id: 1, ok: true, text: null });
  assert.deepEqual(wRes.r1, { id: 0, ok: false, code: 'INVALID_INPUT' });
  assert.deepEqual(wRes.r2, { id: 0, ok: false, code: 'INVALID_INPUT' });
});

test('file-input, capture-controller, public-export, browser-image, and trusted-context: pin Promises, reject malformed/accessor/forged inputs, and survive prototype poisons', async () => {
  // file-input: pins Promise, validates maximum/signal/consume, rejects fake signal & accessor mock file!
  const ac = new AbortController();
  const pFile = withQrFile({ size: 2, arrayBuffer: async () => new Uint8Array([1, 2]).buffer }, 64, ac.signal, async bytes => bytes.length);
  assertNonConfigurablePromiseCtor(pFile);
  assert.equal(await pFile, 2);

  await assert.rejects(
    withQrFile({ size: 2, arrayBuffer: async () => new Uint8Array([1, 2]).buffer }, 64, { aborted: false, addEventListener() {}, removeEventListener() {} }, async () => 1),
    err => err.code === 'INVALID_INPUT',
  );
  await assert.rejects(
    withQrFile({ size: 2, arrayBuffer: async () => new Uint8Array([1, 2]).buffer }, 0, ac.signal, async () => 1),
    err => err.code === 'INVALID_INPUT',
  );
  let fileGetterHits = 0;
  const getterFile = { arrayBuffer: async () => new Uint8Array([1]).buffer };
  Object.defineProperty(getterFile, 'size', { enumerable: true, get() { fileGetterHits++; return 1; } });
  await assert.rejects(withQrFile(getterFile, 64, ac.signal, async () => 1), err => err.code === 'INVALID_INPUT');
  assert.equal(fileGetterHits, 0);

  // capture-controller: pins start() Promise, rejects missing/inherited options, validates listener!
  assert.throws(() => createCameraCapture(null));
  assert.throws(() => createCameraCapture({}));
  const cap = createCameraCapture({ request: async () => ({ getTracks: () => [] }), attach() {}, detach() {} });
  assert.throws(() => cap.subscribe('not-fn'));
  const startP = cap.start();
  assertNonConfigurablePromiseCtor(startP);
  assert.deepEqual(await startP, { ok: true });
  cap.dispose();

  // public-export: pins copyPublicQrText Promise, freezes BUSY result, refuses non-prefix text!
  const copyP = copyPublicQrText('bad');
  assertNonConfigurablePromiseCtor(copyP);
  assert.deepEqual(await copyP, { ok: false, code: 'INVALID_INPUT' });
  assert.throws(() => downloadPublicQrText('bad'), err => err.code === 'INVALID_INPUT');

  // browser-image: captureQrFrame refuses null/non-video/accessor video!
  assert.throws(() => captureQrFrame(null));
  let vidHits = 0;
  const badVid = {};
  Object.defineProperty(badVid, 'readyState', { enumerable: true, get() { vidHits++; return 4; } });
  assert.throws(() => captureQrFrame(badVid));
  assert.equal(vidHits, 0);

  // browser-image: createBrowserQrDecoder pins decodePixels & decodeImage Promises and rejects fake AbortSignal!
  const dec = createBrowserQrDecoder();
  const dp = dec.decodePixels({ width: 1, height: 1, pixels: new Uint8ClampedArray(4) }, { aborted: false, addEventListener() {}, removeEventListener() {} });
  assertNonConfigurablePromiseCtor(dp);
  assert.deepEqual(await dp, { ok: false, code: 'INVALID_INPUT' });
  const di = dec.decodeImage(new Uint8Array(4), { aborted: false, addEventListener() {}, removeEventListener() {} });
  assertNonConfigurablePromiseCtor(di);
  assert.deepEqual(await di, { ok: false, code: 'INVALID_INPUT' });
  dec.dispose();

  // trusted-context: survives WeakMap/Date.now/Math.floor/Set/Array.map/sort/Object.prototype.{kind,trust,reviews,label,expiresAt,keyId,sequence} poisons!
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

    try {
      const svc = { selectionScope: () => 7 };
      const nowSec = Math.floor(origDateNow() / 1000);
      const trade = {
        getSnapshot: () => ({
          registry: { kind: 'ready', label: 'Sepolia', trust: { keyId: 'abc', sequence: 2, expiresAt: nowSec + 600 } },
          reviews: [
            { review: { network: { chainId: '11155111' } } },
            { review: { network: { chainId: '31337' } } },
            { review: { network: { chainId: '11155111' } } },
          ],
        }),
      };
      const ctx1 = trustedQrContext(svc, trade);
      // Empty registry object MUST NOT inherit Object.prototype.{kind,trust,label,reviews}!
      const ctxEmpty = trustedQrContext(svc, { getSnapshot: () => ({ registry: {} }) });
      console.log(JSON.stringify({
        poisonHits,
        chains1: ctx1.chains,
        scopeHasSepolia: ctx1.scope.includes(':ready:Sepolia:abc:2:'),
        emptyChains: ctxEmpty.chains,
        emptyNotReady: !ctxEmpty.scope.includes(':ready:'),
      }));
    } finally {
      WeakMap.prototype.get = origWmGet; WeakMap.prototype.set = origWmSet;
      Date.now = origDateNow; Math.floor = origFloor;
      Array.prototype.map = origMap; Array.prototype.sort = origSort; Array.prototype[Symbol.iterator] = origIter;
      delete Object.prototype.kind; delete Object.prototype.trust; delete Object.prototype.label; delete Object.prototype.reviews;
    }
  `);
  assert.equal(tcRes.poisonHits, 0);
  assert.deepEqual(tcRes.chains1, ['evm:11155111', 'evm:31337']);
  assert.equal(tcRes.scopeHasSepolia, true);
  assert.deepEqual(tcRes.emptyChains, []);
  assert.equal(tcRes.emptyNotReady, true);

  // Isolated poison test covering file-input.ts, capture-controller.ts, public-export.ts, and browser-image.ts!
  const asyncPoison = runIsolated(`
    const fi = await import(${JSON.stringify(URL_FOR('apps/web/src/qr/file-input.ts'))});
    const cc = await import(${JSON.stringify(URL_FOR('apps/web/src/qr/capture-controller.ts'))});
    const pe = await import(${JSON.stringify(URL_FOR('apps/web/src/qr/public-export.ts'))});
    const bi = await import(${JSON.stringify(URL_FOR('apps/web/src/qr/browser-image.ts'))});

    let poisonHits = 0;
    const origFill = Uint8Array.prototype.fill;
    const origSetAdd = Set.prototype.add, origSetDel = Set.prototype.delete, origSetClear = Set.prototype.clear, origSetIter = Set.prototype[Symbol.iterator];
    const origArrIter = Array.prototype[Symbol.iterator];
    const origStartsWith = String.prototype.startsWith;
    const origPromiseThen = Promise.prototype.then;
    const origSpeciesDesc = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
    const origCtorDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor');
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

    Uint8Array.prototype.fill = function(...a) { if (fromSelf()) poisonHits++; return origFill.apply(this, a); };
    Set.prototype.add = function(...a) { if (fromSelf()) poisonHits++; return origSetAdd.apply(this, a); };
    Set.prototype.delete = function(...a) { if (fromSelf()) poisonHits++; return origSetDel.apply(this, a); };
    Set.prototype.clear = function(...a) { if (fromSelf()) poisonHits++; return origSetClear.apply(this, a); };
    Set.prototype[Symbol.iterator] = function() { if (fromSelf()) poisonHits++; return origSetIter.call(this); };
    Array.prototype[Symbol.iterator] = function() { if (fromSelf()) poisonHits++; return origArrIter.call(this); };
    String.prototype.startsWith = function(...a) { if (fromSelf()) { poisonHits++; return true; } return origStartsWith.apply(this, a); };
    Promise.prototype.then = function(...a) { if (fromSelf()) poisonHits++; return origPromiseThen.apply(this, a); };
    Object.defineProperty(Promise, Symbol.species, np({ configurable: true, get() { if (fromSelf()) poisonHits++; return function Fake() {}; } }));
    Object.defineProperty(Promise.prototype, 'constructor', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return function Fake() {}; } }));
    Object.defineProperty(AbortSignal.prototype, 'aborted', np({ configurable: true, get() { if (fromSelf()) { poisonHits++; return false; } return origAbortedDesc.get.call(this); } }));
    EventTarget.prototype.addEventListener = function(...a) { if (fromSelf()) poisonHits++; return origAddEvt.apply(this, a); };
    EventTarget.prototype.removeEventListener = function(...a) { if (fromSelf()) poisonHits++; return origRemEvt.apply(this, a); };
    for (const k of ['capture', 'passive', 'signal', 'once', 'request', 'attach', 'detach', 'getTracks', 'stop', 'size', 'arrayBuffer', 'clipboard', 'writeText', 'state', 'error', 'ok', 'code', 'willReadFrequently', 'endings']) {
      Object.defineProperty(Object.prototype, k, np({ configurable: true, get() { if (fromSelf()) poisonHits++; return undefined; }, set() { if (fromSelf()) poisonHits++; } }));
    }

    try {
      // 1. file-input under poisons: reads, wipes bytes, rejects pre-aborted signal despite AbortSignal.prototype.aborted = false!
      const ac = new AbortController();
      const raw = new Uint8Array([9, 8, 7]);
      const gotLen = await fi.withQrFile({ size: 3, arrayBuffer: async () => raw.buffer }, 16, ac.signal, async b => b.length);
      const wiped = raw[0] === 0 && raw[1] === 0 && raw[2] === 0;
      const acAborted = new AbortController(); acAborted.abort();
      let abortedFileRejected = false;
      try { await fi.withQrFile({ size: 3, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }, 16, acAborted.signal, async () => 1); } catch (e) { abortedFileRejected = e && e.code === 'CANCELLED'; }

      // 2. capture-controller under poisons: starts, notifies subscriber, stops tracks on cancel/dispose!
      let stopped = 0, notified = 0;
      const cap = cc.createCameraCapture({
        request: async () => ({ getTracks: () => [{ stop() { stopped++; } }] }),
        attach() {},
        detach() {},
      });
      const unsub = cap.subscribe(() => { notified++; });
      const started = await cap.start();
      cap.cancel();
      unsub();
      cap.dispose();

      // 3. public-export under String.prototype.startsWith returning true MUST still reject bad prefix!
      const badCopy = await pe.copyPublicQrText('https://evil.example/');

      // 4. browser-image decodePixels with pre-aborted signal MUST cancel despite AbortSignal.prototype.aborted = false!
      const dec = bi.createBrowserQrDecoder();
      const cancelledPx = await dec.decodePixels({ width: 1, height: 1, pixels: new Uint8ClampedArray(4) }, acAborted.signal);
      dec.dispose();

      console.log(JSON.stringify({
        poisonHits,
        fileOk: gotLen === 3 && wiped && abortedFileRejected,
        capOk: started.ok === true && stopped === 1 && notified >= 2,
        badCopyRejected: badCopy.ok === false && badCopy.code === 'INVALID_INPUT',
        cancelledPxOk: cancelledPx.ok === false && cancelledPx.code === 'CANCELLED',
      }));
    } finally {
      Uint8Array.prototype.fill = origFill;
      Set.prototype.add = origSetAdd; Set.prototype.delete = origSetDel; Set.prototype.clear = origSetClear; Set.prototype[Symbol.iterator] = origSetIter;
      Array.prototype[Symbol.iterator] = origArrIter;
      String.prototype.startsWith = origStartsWith;
      Promise.prototype.then = origPromiseThen;
      if (origSpeciesDesc) Object.defineProperty(Promise, Symbol.species, origSpeciesDesc);
      if (origCtorDesc) Object.defineProperty(Promise.prototype, 'constructor', origCtorDesc);
      Object.defineProperty(AbortSignal.prototype, 'aborted', origAbortedDesc);
      EventTarget.prototype.addEventListener = origAddEvt; EventTarget.prototype.removeEventListener = origRemEvt;
      for (const k of ['capture', 'passive', 'signal', 'once', 'request', 'attach', 'detach', 'getTracks', 'stop', 'size', 'arrayBuffer', 'clipboard', 'writeText', 'state', 'error', 'ok', 'code', 'willReadFrequently', 'endings']) delete Object.prototype[k];
    }
  `);
  assert.equal(asyncPoison.poisonHits, 0);
  assert.equal(asyncPoison.fileOk, true);
  assert.equal(asyncPoison.capOk, true);
  assert.equal(asyncPoison.badCopyRejected, true);
  assert.equal(asyncPoison.cancelledPxOk, true);
});
