import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { inspectQrImage, boundedDecodeDimensions } from '../src/qr/image-header.ts';
import { createQrDecodeClient } from '../src/qr/decode-client.ts';
import { createPrivacyPolicyController } from '../src/privacy/policy-controller.ts';

function makePng(width = 320, height = 240, extra = []) {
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
    ...extra.map(type => chunk(type, Buffer.alloc(0))),
    chunk('IDAT', Buffer.from([0])),
    chunk('IEND', Buffer.alloc(0)),
  ]));
}

function makeJpeg(width = 320, height = 240) {
  return new Uint8Array([
    255, 216, 255, 192, 0, 11, 8, height >> 8, height & 255, width >> 8, width & 255, 1, 1, 17, 0,
    255, 218, 0, 8, 1, 1, 0, 0, 63, 0, 1, 255, 0, 1, 255, 217,
  ]);
}

function withPatches(patches, fn) {
  const saved = [];
  for (let i = 0; i < patches.length; i++) {
    const [target, key, desc] = patches[i];
    saved[i] = [target, key, Object.getOwnPropertyDescriptor(target, key)];
    Object.defineProperty(target, key, desc);
  }
  try {
    return fn();
  } finally {
    for (let i = saved.length - 1; i >= 0; i--) {
      const [target, key, orig] = saved[i];
      if (orig) Object.defineProperty(target, key, orig);
      else delete target[key];
    }
  }
}

const tick = () => new Promise(resolve => setImmediate(resolve));

test('inspectQrImage defeats own-getter hijacks, forged Uint8Array, RegExp/Array/DataView tampering, and non-number dimensions', () => {
  let getterHits = 0;
  const poisonedPng = makePng();
  for (const prop of ['length', 'byteLength', 'byteOffset', 'buffer']) {
    Object.defineProperty(poisonedPng, prop, {
      configurable: true,
      get() { getterHits++; throw new Error('SECRET_' + prop); },
    });
  }
  assert.deepEqual(inspectQrImage(poisonedPng), { format: 'png', width: 320, height: 240 });
  assert.equal(getterHits, 0);

  // Forged object with Uint8Array.prototype must be refused as IMAGE_FORMAT even if Symbol.hasInstance is spoofed
  const forged = Object.create(Uint8Array.prototype);
  Object.defineProperty(forged, 'byteLength', { value: 64, configurable: true });
  withPatches([
    [Uint8Array, Symbol.hasInstance, { value: () => true, configurable: true, writable: true }],
    [RegExp.prototype, 'test', { value: () => true, configurable: true, writable: true }],
    [Array.prototype, 'every', { value: () => true, configurable: true, writable: true }],
    [Array.prototype, 'includes', { value: () => false, configurable: true, writable: true }],
    [globalThis, 'DataView', { value: function () { throw new Error('tampered DataView'); }, configurable: true, writable: true }],
    [Math, 'min', { value: () => 99, configurable: true, writable: true }],
    [Math, 'max', { value: () => 99, configurable: true, writable: true }],
    [Math, 'floor', { value: () => 99, configurable: true, writable: true }],
    [Math, 'sqrt', { value: () => 99, configurable: true, writable: true }],
    [Number, 'isSafeInteger', { value: () => true, configurable: true, writable: true }],
  ], () => {
    assert.throws(() => inspectQrImage(forged), err => err.code === 'IMAGE_FORMAT');
    assert.deepEqual(inspectQrImage(makePng()), { format: 'png', width: 320, height: 240 });
    assert.deepEqual(inspectQrImage(makeJpeg()), { format: 'jpeg', width: 320, height: 240 });
    // APNG chunk (acTL) and invalid non-ASCII chunk type must still be refused when Array.includes & RegExp.test are poisoned
    assert.throws(() => inspectQrImage(makePng(320, 240, ['acTL'])), err => err.code === 'IMAGE_FORMAT');
    const badType = makePng();
    badType[37] = 0x31; // '1' inside IDAT chunk type
    assert.throws(() => inspectQrImage(badType), err => err.code === 'IMAGE_FORMAT');
    // JPEG with invalid component count (2) and invalid SOF marker (195) must still be refused when Array.includes returns false
    const badCompJpeg = makeJpeg();
    badCompJpeg[11] = 2; // components = 2 (invalid; length = 11 != 14 too)
    assert.throws(() => inspectQrImage(badCompJpeg), err => err.code === 'IMAGE_FORMAT');
    const badSofJpeg = makeJpeg();
    badSofJpeg[3] = 195; // SOF3 (unsupported)
    assert.throws(() => inspectQrImage(badSofJpeg), err => err.code === 'IMAGE_FORMAT');
    // boundedDecodeDimensions must stay accurate under tampered Math & Number.isSafeInteger
    const scaled = boundedDecodeDimensions(1600, 1200);
    assert.ok(scaled.width * scaled.height <= 1_000_000 && Math.max(scaled.width, scaled.height) <= 1024);
    assert.throws(() => boundedDecodeDimensions(-0, 10), err => err.code === 'IMAGE_FORMAT');
    assert.throws(() => boundedDecodeDimensions('10', 10), err => err.code === 'IMAGE_FORMAT');
  });

  // Subarray slice with non-zero byteOffset must parse identically
  const rawPng = makePng(640, 480);
  const padded = new Uint8Array(rawPng.length + 17);
  padded.set(rawPng, 9);
  assert.deepEqual(inspectQrImage(padded.subarray(9, 9 + rawPng.length)), { format: 'png', width: 640, height: 480 });

  // Detached ArrayBuffer backing a Uint8Array must refuse cleanly as IMAGE_FORMAT
  const ab = new ArrayBuffer(16);
  const detached = new Uint8Array(ab);
  structuredClone(ab, { transfer: [ab] });
  assert.throws(() => inspectQrImage(detached), err => err.code === 'IMAGE_FORMAT');

  // M1: Cyclic Proxy prototype chains must fail closed immediately without infinite loop
  const cyclicProxy = new Proxy({}, { getPrototypeOf() { return cyclicProxy; } });
  assert.throws(() => inspectQrImage(Object.create(cyclicProxy)), err => err.code === 'IMAGE_FORMAT');
  const cyclicU8 = new Uint8Array(16);
  Object.setPrototypeOf(cyclicU8, cyclicProxy);
  assert.throws(() => inspectQrImage(cyclicU8), err => err.code === 'IMAGE_FORMAT');
});

test('createQrDecodeClient defeats reply accessor/hidden-key/Symbol/prototype-tampering attacks and releases lock on bad worker', async () => {
  const listeners = new Map();
  let terminated = 0;
  const worker = {
    addEventListener(type, cb) { listeners.set(type, cb); },
    removeEventListener(type) { listeners.delete(type); },
    postMessage() {},
    terminate() { terminated++; },
  };
  const opts = { makeWorker: () => worker, schedule: () => 1, clear() {} };
  const client = createQrDecodeClient(opts);
  // Post-construction mutation of options.makeWorker must not take effect
  let swappedCalled = false;
  opts.makeWorker = () => { swappedCalled = true; throw new Error('swapped'); };

  // 1. Accessor on reply.text must never be invoked (even with Object.prototype.value smuggling)
  let getterHits = 0;
  const replyWithGetter = { id: 1, ok: true };
  Object.defineProperty(replyWithGetter, 'text', {
    enumerable: true,
    configurable: true,
    get() { getterHits++; return 'stolen'; },
  });
  let p = client.decode({ width: 1, height: 1, pixels: new Uint8ClampedArray(4) });
  withPatches([
    [Object.prototype, 'value', { value: 'smuggled', configurable: true, writable: true }],
  ], () => {
    listeners.get('message')({ data: replyWithGetter });
  });
  assert.equal((await p).code, 'DECODER_PROTOCOL');
  assert.equal(getterHits, 0);
  assert.equal(swappedCalled, false);

  // 2. Non-enumerable hidden key or Symbol key on reply must be refused as DECODER_PROTOCOL
  const replyWithHidden = { id: 2, ok: true, text: 'ok' };
  Object.defineProperty(replyWithHidden, 'hidden', { value: 1, enumerable: false, configurable: true });
  p = client.decode({ width: 1, height: 1, pixels: new Uint8ClampedArray(4) });
  listeners.get('message')({ data: replyWithHidden });
  assert.equal((await p).code, 'DECODER_PROTOCOL');

  const replyWithSymbol = { id: 3, ok: true, text: 'ok', [Symbol('extra')]: 1 };
  p = client.decode({ width: 1, height: 1, pixels: new Uint8ClampedArray(4) });
  listeners.get('message')({ data: replyWithSymbol });
  assert.equal((await p).code, 'DECODER_PROTOCOL');

  // 3. Reply/frame/error guards must hold when Array.prototype, TypedArray.prototype, Number.isSafeInteger,
  //    Uint8ClampedArray[Symbol.hasInstance], Object.freeze, and Error.prototype.name are tampered (H1, M3, L3)
  const { refuse } = await import('../src/qr/protocol.ts');
  let qrAppErrorProto;
  try { refuse('UNAVAILABLE'); } catch (e) { qrAppErrorProto = Object.getPrototypeOf(e); }
  const TypedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
  const badU32 = new Uint32Array([0x12345678]);
  const h1Pixels = new Uint8ClampedArray([1, 2, 3, 4]);
  const res = await (async () => {
    const saved = [];
    const patches = [
      [Array.prototype, 'includes', { value: () => true, configurable: true, writable: true }],
      [Array.prototype, 'sort', { value: () => ['code', 'id', 'ok'], configurable: true, writable: true }],
      [Array.prototype, 'join', { value: () => 'code,id,ok', configurable: true, writable: true }],
      [Array.prototype, Symbol.iterator, { value: () => { throw new Error('tampered array iter'); }, configurable: true, writable: true }],
      [TypedArrayProto, 'fill', { value: () => { throw new Error('tampered fill'); }, configurable: true, writable: true }],
      [TypedArrayProto, 'set', { value: () => { throw new Error('tampered set'); }, configurable: true, writable: true }],
      [Number, 'isSafeInteger', { value: () => true, configurable: true, writable: true }],
      [Uint8ClampedArray, Symbol.hasInstance, { value: () => true, configurable: true, writable: true }],
      [Object, 'freeze', { value: () => { throw new Error('tampered freeze'); }, configurable: true, writable: true }],
      [Error.prototype, 'name', { value: 'Error', writable: false, configurable: true }],
    ];
    for (let i = 0; i < patches.length; i++) {
      const entry = patches[i];
      const t = entry[0], k = entry[1], d = entry[2];
      saved[i] = [t, k, Object.getOwnPropertyDescriptor(t, k)];
      Object.defineProperty(t, k, d);
    }
    try {
      const pending = client.decode({ width: 1, height: 1, pixels: new Uint8ClampedArray(4) });
      listeners.get('message')({ data: { id: 4, ok: false, code: 'FORGED_CODE' } });
      const r1 = await pending;
      const pending2 = client.decode({ width: 1, height: 1, pixels: new Uint8ClampedArray(4) });
      listeners.get('message')({ data: { id: 5, ok: true, text: 'hello' } });
      const r2 = await pending2;
      // M3: non-integer width & non-Uint8ClampedArray views must be refused even under tampered Number.isSafeInteger / Symbol.hasInstance
      const r3 = await client.decode({ width: 1.5, height: 2, pixels: new Uint8ClampedArray(12) });
      const r4 = await client.decode({ width: 1, height: 1, pixels: badU32 });
      // L3: oversized frame still reports IMAGE_TOO_LARGE even with readonly Error.prototype.name
      const r5 = await client.decode({ width: 2000, height: 2000, pixels: new Uint8ClampedArray(4) });
      // H1: throwing postMessage under tampered Object.freeze & Array.includes must still clean up worker/timer/pixels & reject smuggled codes
      let h1Term = 0, h1Clear = 0;
      const forgedErr = Object.assign(Object.create(qrAppErrorProto), { code: 'SMUGGLED_ARBITRARY_CODE' });
      const h1Client = createQrDecodeClient({
        makeWorker: () => ({
          addEventListener() {},
          removeEventListener() {},
          postMessage() { throw forgedErr; },
          terminate() { h1Term++; },
        }),
        schedule: () => 99,
        clear() { h1Clear++; },
      });
      const r6 = await h1Client.decode({ width: 1, height: 1, pixels: h1Pixels });
      h1Client.dispose();
      // Subsequent decode must NOT be wedged as BUSY (counter advanced across r3/r4/r5 -> id 9)
      const pending3 = client.decode({ width: 1, height: 1, pixels: new Uint8ClampedArray(4) });
      listeners.get('message')({ data: { id: 9, ok: true, text: 'recovered' } });
      const r7 = await pending3;
      return { r1, r2, r3, r4, r5, r6, r7, h1Term, h1Clear };
    } finally {
      for (let i = saved.length - 1; i >= 0; i--) {
        const entry = saved[i];
        const t = entry[0], k = entry[1], orig = entry[2];
        if (orig) Object.defineProperty(t, k, orig);
        else delete t[k];
      }
    }
  })();
  assert.equal(res.r1.ok, false);
  assert.equal(res.r1.code, 'DECODER_PROTOCOL');
  assert.equal(res.r2.ok, true);
  assert.equal(res.r2.value, 'hello');
  assert.equal(res.r3.code, 'INVALID_INPUT');
  assert.equal(res.r4.code, 'INVALID_INPUT');
  assert.equal(res.r5.code, 'IMAGE_TOO_LARGE');
  assert.equal(res.r6.code, 'UNAVAILABLE');
  assert.equal(res.h1Term, 1);
  assert.equal(res.h1Clear, 1);
  assert.equal(res.r7.ok, true);
  assert.equal(res.r7.value, 'recovered');
  assert.ok(terminated >= 6);
  client.dispose();

  // 4. Non-object return from makeWorker and non-function schedule must fail cleanly as UNAVAILABLE without wedging admission
  const badClient = createQrDecodeClient({ makeWorker: () => null });
  assert.equal((await badClient.decode({ width: 1, height: 1, pixels: new Uint8ClampedArray(4) })).code, 'UNAVAILABLE');
  badClient.dispose();

  let badSchedWorkerCalls = 0;
  const badSched = createQrDecodeClient({ makeWorker: () => { badSchedWorkerCalls++; return worker; }, schedule: 'not-a-fn' });
  assert.equal((await badSched.decode({ width: 1, height: 1, pixels: new Uint8ClampedArray(4) })).code, 'UNAVAILABLE');
  assert.equal(badSchedWorkerCalls, 0);
  badSched.dispose();

  // 5. M2: options.schedule and options.clear must be invoked with this === undefined (matching native browser setTimeout/clearTimeout)
  let scheduleThis = 'unset', clearThis = 'unset';
  const thisCheckClient = createQrDecodeClient({
    makeWorker: () => worker,
    schedule(cb, ms) { scheduleThis = this; return setTimeout(cb, ms); },
    clear(id) { clearThis = this; clearTimeout(id); },
  });
  const thisPending = thisCheckClient.decode({ width: 1, height: 1, pixels: new Uint8ClampedArray(4) });
  listeners.get('message')({ data: { id: 1, ok: true, text: 'unbound-ok' } });
  assert.equal((await thisPending).value, 'unbound-ok');
  assert.equal(scheduleThis, undefined);
  assert.equal(clearThis, undefined);
  thisCheckClient.dispose();

  // 6. Cancellation triggered inside worker.addEventListener getter must terminate worker without registering or posting
  let addedAfterCancel = 0, postedAfterCancel = 0, termOnCancel = 0;
  let cancelClient;
  cancelClient = createQrDecodeClient({
    makeWorker: () => ({
      get addEventListener() { cancelClient.cancel(); return () => { addedAfterCancel++; }; },
      removeEventListener() {},
      postMessage() { postedAfterCancel++; },
      terminate() { termOnCancel++; },
    }),
  });
  assert.equal((await cancelClient.decode({ width: 1, height: 1, pixels: new Uint8ClampedArray(4) })).code, 'CANCELLED');
  assert.equal(addedAfterCancel, 0);
  assert.equal(postedAfterCancel, 0);
  assert.equal(termOnCancel, 1);
  cancelClient.dispose();

  // 7. L1: Cancellation triggered inside worker.terminate getter must read the getter only once and still terminate once
  let getTermCount = 0, termInvoked = 0;
  let termGetterClient;
  termGetterClient = createQrDecodeClient({
    makeWorker: () => ({
      get terminate() { getTermCount++; termGetterClient.cancel(); return () => { termInvoked++; }; },
      addEventListener() {},
      removeEventListener() {},
      postMessage() {},
    }),
  });
  assert.equal((await termGetterClient.decode({ width: 1, height: 1, pixels: new Uint8ClampedArray(4) })).code, 'CANCELLED');
  assert.equal(getTermCount, 1);
  assert.equal(termInvoked, 1);
  termGetterClient.dispose();

  // 8. R2-L1 & R2-L2 (isolated realm): frame-getter cancellation still zeroes copied pixels, and
  //    a worker missing a callable terminate() never gets listeners, timer, or pixels posted
  const decodeClientUrl = JSON.stringify(new URL('../src/qr/decode-client.ts', import.meta.url).href);
  const regUrl = new URL('../../../scripts/test-support/register-tsx.mjs', import.meta.url).href;
  const r2Script = `
    // Intercept Uint8ClampedArray before module load to observe the copied buffer created inside copyPixelsChecked
    const OrigU8C = Uint8ClampedArray;
    const copies = [];
    globalThis.Uint8ClampedArray = function TrackedU8C(...args) {
      const inst = new OrigU8C(...args);
      copies.push(inst);
      return inst;
    };
    globalThis.Uint8ClampedArray.prototype = OrigU8C.prototype;
    const { createQrDecodeClient } = await import(${decodeClientUrl});

    // R2-L1: frame getter cancels after returning valid non-zero pixels -> copied buffer must be wiped to 0
    let c1;
    c1 = createQrDecodeClient({ makeWorker() { throw new Error('must not build worker'); } });
    const srcPixels = new OrigU8C([9, 8, 7, 6]);
    const frame = { get width() { c1.cancel(); return 1; }, height: 1, pixels: srcPixels };
    const r1 = await c1.decode(frame);
    if (r1.code !== 'CANCELLED') throw new Error('expected CANCELLED: ' + r1.code);
    if (copies.length !== 1) throw new Error('expected 1 copy, got ' + copies.length);
    if (copies[0][0] !== 0 || copies[0][1] !== 0 || copies[0][2] !== 0 || copies[0][3] !== 0) {
      throw new Error('copied pixels not zeroed on frame-getter cancel');
    }
    c1.dispose();

    // R2-L2: worker with non-callable terminate must refuse UNAVAILABLE before addEventListener/schedule/postMessage
    let added = 0, scheduled = 0, posted = 0;
    const c2 = createQrDecodeClient({
      makeWorker: () => ({
        terminate: null,
        addEventListener() { added++; },
        removeEventListener() {},
        postMessage() { posted++; },
      }),
      schedule() { scheduled++; return 1; },
      clear() {},
    });
    const r2 = await c2.decode({ width: 1, height: 1, pixels: new OrigU8C([1, 2, 3, 4]) });
    if (r2.code !== 'UNAVAILABLE') throw new Error('expected UNAVAILABLE: ' + r2.code);
    if (added !== 0 || scheduled !== 0 || posted !== 0) {
      throw new Error('unterminatable worker received work: ' + [added, scheduled, posted].join(','));
    }
    c2.dispose();
  `;
  execFileSync(process.execPath, ['--import', regUrl, '--input-type=module', '-e', r2Script], {
    stdio: 'pipe',
  });

  const healthyClient = createQrDecodeClient({ makeWorker: () => worker, schedule: () => 1, clear() {} });
  const healthy = healthyClient.decode({ width: 1, height: 1, pixels: new Uint8ClampedArray(4) });
  listeners.get('message')({ data: { id: 1, ok: true, text: null } });
  const healthyRes = await healthy;
  assert.equal(healthyRes.ok, true);
  assert.equal(healthyRes.value, null);
  healthyClient.dispose();
});

test('createPrivacyPolicyController defeats Object.prototype.value smuggling, -0 expectedScope, extra reply keys, and Set/Array prototype tampering', async () => {
  const makePort = (scopeVal = 0) => {
    const listeners = new Set();
    let mode = 'ordinary';
    let gen = 0;
    let nextReply = null;
    let subscribeCalls = 0, scopeCalls = 0;
    const port = {
      selectionScope: () => { scopeCalls++; return scopeVal; },
      subscribe(cb) { subscribeCalls++; listeners.add(cb); return () => listeners.delete(cb); },
      async getTransportSelection() {
        if (nextReply) { const r = nextReply; nextReply = null; return r; }
        return { ok: true, value: { version: 1, mode, brokerGeneration: gen, brokeredChannels: [] } };
      },
      async selectTransportMode(input) {
        if (input.mode !== mode) gen++;
        mode = input.mode;
        return { ok: true, value: { version: 1, mode, brokerGeneration: gen, brokeredChannels: [] } };
      },
    };
    return {
      port,
      setNextReply: r => { nextReply = r; },
      setScope: s => { scopeVal = s; },
      get subscribeCalls() { return subscribeCalls; },
      get scopeCalls() { return scopeCalls; },
    };
  };

  // 1. L2: Invalid expectedScope (-0, NaN, -1) must short-circuit with LOCKED without subscribing or reading selectionScope
  for (const badScope of [-0, Number.NaN, -1, 1.5]) {
    const negZero = makePort(0);
    const negZeroCtrl = createPrivacyPolicyController(negZero.port, badScope);
    const offNeg = negZeroCtrl.activate();
    await tick();
    assert.equal(negZeroCtrl.getSnapshot().phase, 'unavailable');
    assert.equal(negZeroCtrl.getSnapshot().error, 'LOCKED');
    assert.equal(negZero.subscribeCalls, 0);
    assert.equal(negZero.scopeCalls, 0);
    offNeg();
  }

  // 2. H2: Object.prototype.value smuggling must NOT accept accessors on outer reply OR inner selection.mode/brokeredChannels
  let getterHits = 0;
  const smuggleOuter = makePort(1);
  const accessorReply = { ok: true };
  Object.defineProperty(accessorReply, 'value', {
    enumerable: true,
    configurable: true,
    get() { getterHits++; return { version: 1, mode: 'strict', brokerGeneration: 0, brokeredChannels: [] }; },
  });
  smuggleOuter.setNextReply(accessorReply);

  const smuggleInner = makePort(1);
  const innerModeAccessor = { version: 1, brokerGeneration: 0, brokeredChannels: [] };
  Object.defineProperty(innerModeAccessor, 'mode', {
    enumerable: true,
    configurable: true,
    get() { getterHits++; return 'strict'; },
  });
  smuggleInner.setNextReply({ ok: true, value: innerModeAccessor });

  const outerCtrl = createPrivacyPolicyController(smuggleOuter.port, 1);
  const innerCtrl = createPrivacyPolicyController(smuggleInner.port, 1);
  const savedVal = Object.getOwnPropertyDescriptor(Object.prototype, 'value');
  Object.defineProperty(Object.prototype, 'value', { value: 'ordinary', configurable: true, writable: true });
  let offOuter, offInner;
  try {
    offOuter = outerCtrl.activate();
    offInner = innerCtrl.activate();
    await tick();
  } finally {
    if (savedVal) Object.defineProperty(Object.prototype, 'value', savedVal);
    else delete Object.prototype.value;
  }
  assert.equal(outerCtrl.getSnapshot().phase, 'error');
  assert.equal(outerCtrl.getSnapshot().error, 'PROTOCOL_ERROR');
  assert.equal(innerCtrl.getSnapshot().phase, 'error');
  assert.equal(innerCtrl.getSnapshot().error, 'PROTOCOL_ERROR');
  assert.equal(getterHits, 0);
  offOuter();
  offInner();

  // 3. Extra unknown keys, Symbol keys, or non-string error.messageKey on transport reply must be refused as PROTOCOL_ERROR
  const extraKey = makePort(1);
  extraKey.setNextReply({ ok: true, value: { version: 1, mode: 'ordinary', brokerGeneration: 0, brokeredChannels: [] }, extra: 'forged' });
  const extraCtrl = createPrivacyPolicyController(extraKey.port, 1);
  const offExtra = extraCtrl.activate();
  await tick();
  assert.equal(extraCtrl.getSnapshot().phase, 'error');
  assert.equal(extraCtrl.getSnapshot().error, 'PROTOCOL_ERROR');
  offExtra();

  const badMsgKey = makePort(1);
  badMsgKey.setNextReply({ ok: false, error: { code: 'BUSY', messageKey: 123 } });
  const badMsgCtrl = createPrivacyPolicyController(badMsgKey.port, 1);
  const offBadMsg = badMsgCtrl.activate();
  await tick();
  assert.equal(badMsgCtrl.getSnapshot().phase, 'error');
  assert.equal(badMsgCtrl.getSnapshot().error, 'PROTOCOL_ERROR');
  offBadMsg();

  const badPortCtrl = createPrivacyPolicyController({ selectionScope: () => 1 }, 1);
  const offBadPort = badPortCtrl.activate();
  assert.equal(badPortCtrl.getSnapshot().phase, 'unavailable');
  assert.equal(badPortCtrl.getSnapshot().error, 'LOCKED');
  offBadPort();

  // 4. H2: Full simultaneous intrinsic poisoning across activate(), refresh(), channel validation, choose(), apply(), and observer catch-up
  const ctrlUrl = JSON.stringify(new URL('../src/privacy/policy-controller.ts', import.meta.url).href);
  const script = `
    const { createPrivacyPolicyController } = await import(${ctrlUrl});
    const origSetAdd = Set.prototype.add;
    const origSetDelete = Set.prototype.delete;
    const listeners = new Set();
    let mode = 'strict';
    let gen = 0;
    let evilNext = false;
    const port = {
      selectionScope: () => 1,
      subscribe(cb) { origSetAdd.call(listeners, cb); return () => origSetDelete.call(listeners, cb); },
      async getTransportSelection() {
        if (evilNext) {
          evilNext = false;
          return { ok: true, value: { version: 1, mode, brokerGeneration: gen, brokeredChannels: ['evil_channel'] } };
        }
        return { ok: true, value: { version: 1, mode, brokerGeneration: gen, brokeredChannels: ['relay', 'rpc'] } };
      },
      async selectTransportMode(input) {
        if (input.mode !== mode) gen++;
        mode = input.mode;
        return { ok: true, value: { version: 1, mode, brokerGeneration: gen, brokeredChannels: ['relay', 'rpc'] } };
      },
    };
    const ctrl = createPrivacyPolicyController(port, 1);
    // Swap port methods after construction; controller must keep its captured references.
    port.selectionScope = () => { throw new Error('swapped selectionScope'); };
    port.subscribe = () => { throw new Error('swapped subscribe'); };
    port.getTransportSelection = () => { throw new Error('swapped getTransportSelection'); };
    port.selectTransportMode = () => { throw new Error('swapped selectTransportMode'); };

    let hits = 0;
    const boom = () => { hits++; throw new Error('tampered'); };
    Object.defineProperty(Set.prototype, Symbol.iterator, { value: boom, configurable: true, writable: true });
    Object.defineProperty(Set.prototype, 'add', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Set.prototype, 'has', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Set.prototype, 'delete', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Set.prototype, 'clear', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Set.prototype, 'forEach', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Array.prototype, Symbol.iterator, { value: boom, configurable: true, writable: true });
    Object.defineProperty(Array.prototype, 'some', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Array.prototype, 'includes', { value: () => true, configurable: true, writable: true });
    Object.defineProperty(Array.prototype, 'filter', { value: function () { return this; }, configurable: true, writable: true });
    Object.defineProperty(Array.prototype, 'join', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Object, 'freeze', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Number, 'isSafeInteger', { value: () => false, configurable: true, writable: true });
    Object.defineProperty(Object, 'is', { value: () => false, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'queueMicrotask', { value: boom, configurable: true, writable: true });
    Object.defineProperty(String.prototype, 'toLowerCase', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Promise, 'resolve', { value: boom, configurable: true, writable: true });

    let observedCount = 0;
    const unsub1 = ctrl.subscribe(() => { observedCount++; });
    const stop = ctrl.activate();
    await new Promise(r => setImmediate(r));
    if (ctrl.getSnapshot().phase !== 'ready') throw new Error('not ready: ' + ctrl.getSnapshot().phase);
    const chans = ctrl.getSnapshot().selection.brokeredChannels;
    if (chans.length !== 2 || chans[0] !== 'rpc' || chans[1] !== 'relay') throw new Error('channels wrong order');

    // Unacknowledged strict -> ordinary relaxation fails closed with pre-frozen INVALID_INPUT
    ctrl.choose('ordinary');
    const refused = await ctrl.apply();
    if (refused.ok !== false || refused.error.code !== 'INVALID_INPUT') throw new Error('expected INVALID_INPUT');

    // Acknowledged strict -> ordinary relaxation with observer catch-up succeeds end-to-end under simultaneous poisoning
    let mutatorRan = 0;
    const unsub2 = ctrl.subscribe(() => {
      if (mutatorRan++ === 0) ctrl.acknowledgeOrdinary(true);
    });
    ctrl.choose('ordinary');
    await new Promise(r => setImmediate(r));
    if (observedCount < 2 || mutatorRan !== 1) throw new Error('observer catch-up failed');
    const applied = await ctrl.apply();
    if (!applied.ok || applied.value.mode !== 'ordinary' || applied.value.brokerGeneration !== 1) throw new Error('apply failed');

    // Evil channel must still be refused even when Array.prototype.{includes,filter} are poisoned
    evilNext = true;
    const evilRes = await ctrl.refresh();
    if (evilRes.ok !== false || evilRes.error.code !== 'PROTOCOL_ERROR') throw new Error('evil channel admitted');

    unsub1();
    unsub2();
    stop();
    if (ctrl.getSnapshot().phase !== 'unavailable') throw new Error('stop failed');
    if (hits !== 0) throw new Error('tampered intrinsic hit: ' + hits);
  `;
  const regUrl = new URL('../../../scripts/test-support/register-tsx.mjs', import.meta.url).href;
  execFileSync(process.execPath, ['--import', regUrl, '--input-type=module', '-e', script], {
    stdio: 'pipe',
  });
});
