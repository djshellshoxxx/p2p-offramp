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

  // 3. Reply with unknown error code must still be refused when Array.prototype.includes/sort/join/iterator are tampered
  const TypedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
  const res = await (async () => {
    const saved = [];
    const patches = [
      [Array.prototype, 'includes', { value: () => true, configurable: true, writable: true }],
      [Array.prototype, 'sort', { value: () => ['code', 'id', 'ok'], configurable: true, writable: true }],
      [Array.prototype, 'join', { value: () => 'code,id,ok', configurable: true, writable: true }],
      [Array.prototype, Symbol.iterator, { value: () => { throw new Error('tampered array iter'); }, configurable: true, writable: true }],
      [TypedArrayProto, 'fill', { value: () => { throw new Error('tampered fill'); }, configurable: true, writable: true }],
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
      return { r1, r2 };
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
  assert.ok(terminated >= 5);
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

  // 5. Cancellation triggered inside worker.addEventListener getter must terminate worker without registering or posting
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
    const port = {
      selectionScope: () => scopeVal,
      subscribe(cb) { listeners.add(cb); return () => listeners.delete(cb); },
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
    return { port, setNextReply: r => { nextReply = r; }, setScope: s => { scopeVal = s; } };
  };

  // 1. expectedScope = -0 must NEVER match observed scope 0
  const negZero = makePort(0);
  const negZeroCtrl = createPrivacyPolicyController(negZero.port, -0);
  const offNeg = negZeroCtrl.activate();
  await tick();
  assert.equal(negZeroCtrl.getSnapshot().phase, 'unavailable');
  assert.equal(negZeroCtrl.getSnapshot().error, 'LOCKED');
  offNeg();

  // 2. Object.prototype.value smuggling must NOT accept accessor descriptors on reply.ok / reply.value / reply.error.code
  let getterHits = 0;
  const smuggle = makePort(1);
  const accessorReply = { ok: true };
  Object.defineProperty(accessorReply, 'value', {
    enumerable: true,
    configurable: true,
    get() { getterHits++; return { version: 1, mode: 'strict', brokerGeneration: 0, brokeredChannels: [] }; },
  });
  smuggle.setNextReply(accessorReply);
  const smuggleCtrl = createPrivacyPolicyController(smuggle.port, 1);
  const savedVal = Object.getOwnPropertyDescriptor(Object.prototype, 'value');
  Object.defineProperty(Object.prototype, 'value', { value: { version: 1, mode: 'ordinary', brokerGeneration: 0, brokeredChannels: [] }, configurable: true, writable: true });
  let offSmuggle;
  try {
    offSmuggle = smuggleCtrl.activate();
    await tick();
  } finally {
    if (savedVal) Object.defineProperty(Object.prototype, 'value', savedVal);
    else delete Object.prototype.value;
  }
  assert.equal(smuggleCtrl.getSnapshot().phase, 'error');
  assert.equal(smuggleCtrl.getSnapshot().error, 'PROTOCOL_ERROR');
  assert.equal(getterHits, 0);
  offSmuggle();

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

  // 4. Post-construction port method swapping cannot hijack an active controller,
  //    and tampered Set/Array/Object.freeze/queueMicrotask/String.toLowerCase/Promise.resolve cannot break controller operations
  const ctrlUrl = JSON.stringify(new URL('../src/privacy/policy-controller.ts', import.meta.url).href);
  const script = `
    const { createPrivacyPolicyController } = await import(${ctrlUrl});
    const origSetAdd = Set.prototype.add;
    const origSetDelete = Set.prototype.delete;
    const listeners = new Set();
    let mode = 'strict';
    let gen = 0;
    const port = {
      selectionScope: () => 1,
      subscribe(cb) { origSetAdd.call(listeners, cb); return () => origSetDelete.call(listeners, cb); },
      async getTransportSelection() {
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
    // First poison intrinsics NOT used by origin/main's unmerged transport-selection.ts during activation
    Object.defineProperty(Set.prototype, Symbol.iterator, { value: boom, configurable: true, writable: true });
    Object.defineProperty(Set.prototype, 'delete', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Set.prototype, 'clear', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Set.prototype, 'forEach', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Array.prototype, 'join', { value: boom, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'queueMicrotask', { value: boom, configurable: true, writable: true });
    Object.defineProperty(String.prototype, 'toLowerCase', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Promise, 'resolve', { value: boom, configurable: true, writable: true });

    let observedCount = 0;
    const unsub1 = ctrl.subscribe(() => { observedCount++; });
    const stop = ctrl.activate();
    await new Promise(r => setImmediate(r));
    if (ctrl.getSnapshot().phase !== 'ready') throw new Error('not ready: ' + ctrl.getSnapshot().phase);
    if (ctrl.getSnapshot().selection.brokeredChannels.length !== 2) throw new Error('channels missing');

    // Now also poison Set.{add,has}, Array[Symbol.iterator], and Object.freeze for controller-only operations
    Object.defineProperty(Set.prototype, 'add', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Set.prototype, 'has', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Array.prototype, Symbol.iterator, { value: boom, configurable: true, writable: true });
    Object.defineProperty(Object, 'freeze', { value: boom, configurable: true, writable: true });

    let mutatorRan = 0;
    const unsub2 = ctrl.subscribe(() => {
      if (mutatorRan++ === 0) ctrl.acknowledgeOrdinary(false);
    });
    ctrl.choose('ordinary');
    // Unacknowledged strict -> ordinary relaxation must fail closed with pre-frozen INVALID_INPUT via captured Promise.resolve
    const refused = await ctrl.apply();
    if (refused.ok !== false || refused.error.code !== 'INVALID_INPUT') throw new Error('expected INVALID_INPUT');
    await new Promise(r => setImmediate(r));
    if (observedCount < 2 || mutatorRan !== 1) throw new Error('observer catch-up failed: ' + observedCount + ',' + mutatorRan);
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
