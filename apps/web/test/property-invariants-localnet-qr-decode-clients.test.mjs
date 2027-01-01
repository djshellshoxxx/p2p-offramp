import test from 'node:test';
import assert from 'node:assert/strict';

import { MAX_CANDIDATE_TEXT_CHARS, DECODE_TIMEOUT_MS } from '../src/qr/protocol.ts';
import { createQrDecodeClient } from '../src/qr/decode-client.ts';
import { trustedQrContext } from '../src/qr/trusted-context.ts';
import { captureQrFrame, createBrowserQrDecoder } from '../src/qr/browser-image.ts';
import { NATIVE_PAYMENT_PREFLIGHT_LIMITS } from '../../../packages/wallet/localnet.ts';
import { createLocalnetClient } from '../src/localnet/client.ts';

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randHex(rng, len) {
  const chars = '0123456789abcdef';
  let out = '';
  for (let i = 0; i < len; i++) out += chars[Math.floor(rng() * 16)];
  return out;
}

function makeFrame(width, height, fillByte = 0x55) {
  return { width, height, pixels: new Uint8ClampedArray(width * height * 4).fill(fillByte) };
}

class MockDecodeWorker extends EventTarget {
  posted = [];
  terminated = 0;
  onPost = null;
  onAddListener = null;
  addEventListener(type, fn) {
    super.addEventListener(type, fn);
    this.onAddListener?.(type, fn, this);
  }
  postMessage(msg, transfer) {
    this.posted.push({ msg, transfer });
    this.onPost?.(msg, transfer, this);
  }
  emit(type, data) {
    if (type === 'message') this.dispatchEvent(new MessageEvent('message', { data }));
    else this.dispatchEvent(new Event(type));
  }
  terminate() {
    this.terminated++;
  }
}

class MockLocalnetWorker extends EventTarget {
  sent = [];
  terminated = 0;
  onPost = null;
  postMessage(msg) {
    this.sent.push(structuredClone(msg));
    this.onPost?.(msg, this);
  }
  emit(data) {
    this.dispatchEvent(new MessageEvent('message', { data }));
  }
  terminate() {
    this.terminated++;
  }
}

function makeEip1193Provider(opts = {}) {
  const listeners = new Map();
  let removed = 0;
  let requestCalls = 0;
  const provider = {
    removed: () => removed,
    requestCount: () => requestCalls,
    listenerCount: () => [...listeners.values()].reduce((acc, s) => acc + s.size, 0),
    emit(event, ...args) {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
    },
    async request(req) {
      requestCalls++;
      if (opts.onRequest) {
        const override = await opts.onRequest(req);
        if (override !== undefined) return override;
      }
      if (req.method === 'eth_chainId') return '0x7a69';
      if (req.method === 'eth_requestAccounts' || req.method === 'eth_accounts') {
        return [opts.account ?? '0x1111111111111111111111111111111111111111'];
      }
      if (req.method === 'eth_sendTransaction') return `0x${'ab'.repeat(32)}`;
      return '0x0';
    },
    on(event, fn) {
      if (opts.throwOnEvent === event) throw new Error('on-boom');
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      opts.onSubscribe?.(event);
    },
    removeListener(event, fn) {
      if (listeners.get(event)?.delete(fn)) removed++;
    },
  };
  return provider;
}

const VALID_LOCALNET_CFG = Object.freeze({
  ReleaseEnabled: 0,
  network: Object.freeze({ chainIdentity: '31337' }),
});

test('PBT: createQrDecodeClient protocol validation, timeout/dispose termination, singleton physicalDecoderOwner, and callbackActive cancellation invariants', async () => {
  const SEED = 0x96010001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=qr-decode-client`;

  assert.equal(DECODE_TIMEOUT_MS, 1000, `${tag}: pinned DECODE_TIMEOUT_MS`);

  // 1. Valid decode round-trips (null, randomized text, and inclusive MAX_CANDIDATE_TEXT_CHARS=4096 boundary, L1)
  const expectedPayloads = [
    null,
    `QR-DECODED-1-${randHex(rng, 16)}`,
    'A'.repeat(MAX_CANDIDATE_TEXT_CHARS),
    `QR-DECODED-3-${randHex(rng, 24)}`,
  ];
  for (let i = 0; i < expectedPayloads.length; i++) {
    let worker = null;
    let scheduledMs = null;
    const clearedIds = [];
    const expectedText = expectedPayloads[i];
    const client = createQrDecodeClient({
      makeWorker() {
        worker = new MockDecodeWorker();
        worker.onPost = (msg, _transfer, w) => {
          queueMicrotask(() => w.emit('message', { id: msg.id, ok: true, text: expectedText }));
        };
        return worker;
      },
      schedule(_fn, ms) { scheduledMs = ms; return 42 + i; },
      clear(id) { clearedIds.push(id); },
    });
    try {
      const frame = makeFrame(8, 8, 0x33 + i);
      const snapshot = new Uint8ClampedArray(frame.pixels);
      const res = await client.decode(frame);
      assert.deepEqual(res, { ok: true, value: expectedText }, `${tag}: iter=${i} decode ok`);
      assert.equal(Object.isFrozen(res), true, `${tag}: iter=${i} result frozen`);
      assert.deepEqual(frame.pixels, snapshot, `${tag}: iter=${i} caller pixels untouched`);
      assert.equal(worker.posted.length, 1, `${tag}: iter=${i} posted exactly 1 decode message`);
      const { msg, transfer } = worker.posted[0];
      assert.equal(msg.kind, 'decode', `${tag}: iter=${i} kind=decode`);
      assert.equal(transfer.length, 1, `${tag}: iter=${i} transfers 1 buffer`);
      assert.equal(transfer[0], msg.pixels, `${tag}: iter=${i} transfers exact pixel ArrayBuffer`);
      assert.equal(scheduledMs, DECODE_TIMEOUT_MS, `${tag}: iter=${i} scheduled exact timeout`);
      assert.deepEqual(clearedIds, [42 + i], `${tag}: iter=${i} timer cleared with exact handle`);
      assert.equal(worker.terminated, 1, `${tag}: iter=${i} worker terminated after completion`);
    } finally { client.dispose(); }
  }

  // 2. Invalid frame refused BEFORE makeWorker()
  {
    let factoryCalls = 0;
    const client = createQrDecodeClient({ makeWorker: () => { factoryCalls++; return new MockDecodeWorker(); } });
    try {
      assert.deepEqual(await client.decode({ width: 0, height: 0, pixels: new Uint8ClampedArray(0) }), { ok: false, code: 'INVALID_INPUT' }, `${tag}: 0x0 frame`);
      assert.deepEqual(await client.decode({ width: 1025, height: 1, pixels: new Uint8ClampedArray(0) }), { ok: false, code: 'IMAGE_TOO_LARGE' }, `${tag}: oversize frame`);
      assert.equal(factoryCalls, 0, `${tag}: invalid frames never construct Worker`);
    } finally { client.dispose(); }
  }

  // 3. Exhaustive reply protocol violations (including unshadowed raw.ok !== false at decode-client.ts:65, M1)
  const badReplies = [
    ['null', () => null],
    ['null-proto', (id) => Object.assign(Object.create(null), { id, ok: true, text: 'a' })],
    ['wrong-id', (id) => ({ id: id + 1, ok: true, text: 'a' })],
    ['extra-key-ok', (id) => ({ id, ok: true, text: 'a', extra: 1 })],
    ['extra-key-err', (id) => ({ id, ok: false, code: 'UNAVAILABLE', extra: 1 })],
    ['non-string-text', (id) => ({ id, ok: true, text: 123 })],
    ['text-over-max', (id) => ({ id, ok: true, text: 'X'.repeat(MAX_CANDIDATE_TEXT_CHARS + 1) })],
    ['disallowed-error-code', (id) => ({ id, ok: false, code: 'INTERNAL_SECRET' })],
    ['forbidden-worker-code-cancelled', (id) => ({ id, ok: false, code: 'CANCELLED' })],
    ['forbidden-worker-code-busy', (id) => ({ id, ok: false, code: 'BUSY' })],
    ['non-string-code', (id) => ({ id, ok: false, code: 500 })],
    ['non-boolean-ok-text-keys', (id) => ({ id, ok: 'yes', text: 'a' })],
    ['non-boolean-ok-err-string', (id) => ({ id, ok: 'no', code: 'UNAVAILABLE' })],
    ['non-boolean-ok-err-zero', (id) => ({ id, ok: 0, code: 'UNAVAILABLE' })],
  ];
  for (const [label, makeReply] of badReplies) {
    let worker = null;
    const client = createQrDecodeClient({
      makeWorker() {
        worker = new MockDecodeWorker();
        worker.onPost = (msg, _t, w) => queueMicrotask(() => w.emit('message', makeReply(msg.id)));
        return worker;
      },
      schedule: () => 1,
      clear: () => {},
    });
    try {
      assert.deepEqual(await client.decode(makeFrame(4, 4)), { ok: false, code: 'DECODER_PROTOCOL' }, `${tag}: bad reply ${label} -> DECODER_PROTOCOL`);
      assert.equal(worker.terminated, 1, `${tag}: bad reply ${label} terminated Worker`);
    } finally { client.dispose(); }
  }

  for (const allowedCode of ['IMAGE_TOO_LARGE', 'INVALID_INPUT', 'MULTIPLE_CODES', 'QR_TOO_LARGE', 'UNAVAILABLE']) {
    let worker = null;
    const client = createQrDecodeClient({
      makeWorker() {
        worker = new MockDecodeWorker();
        worker.onPost = (msg, _t, w) => queueMicrotask(() => w.emit('message', { id: msg.id, ok: false, code: allowedCode }));
        return worker;
      },
      schedule: () => 1,
      clear: () => {},
    });
    try {
      assert.deepEqual(await client.decode(makeFrame(4, 4)), { ok: false, code: allowedCode }, `${tag}: allowed code ${allowedCode} forwarded`);
      assert.equal(worker.terminated, 1, `${tag}: allowed error terminated Worker`);
    } finally { client.dispose(); }
  }

  // Worker error -> UNAVAILABLE; messageerror -> DECODER_PROTOCOL; timeout -> DECODE_TIMEOUT + terminate
  for (const [eventType, expectedCode] of [['error', 'UNAVAILABLE'], ['messageerror', 'DECODER_PROTOCOL']]) {
    let worker = null;
    const client = createQrDecodeClient({
      makeWorker() {
        worker = new MockDecodeWorker();
        worker.onPost = (_m, _t, w) => queueMicrotask(() => w.emit(eventType));
        return worker;
      },
      schedule: () => 1,
      clear: () => {},
    });
    try {
      assert.deepEqual(await client.decode(makeFrame(4, 4)), { ok: false, code: expectedCode }, `${tag}: ${eventType} -> ${expectedCode}`);
      assert.equal(worker.terminated, 1, `${tag}: ${eventType} terminated Worker`);
    } finally { client.dispose(); }
  }

  // Timeout fires -> DECODE_TIMEOUT + terminates worker; active dispose() -> CANCELLED + terminates worker + clears timer (L1)
  {
    let worker = null;
    let triggerTimeout = null;
    const client = createQrDecodeClient({
      makeWorker() { worker = new MockDecodeWorker(); return worker; },
      schedule(fn) { triggerTimeout = fn; return 77; },
      clear: () => {},
    });
    try {
      const p = client.decode(makeFrame(4, 4));
      assert.ok(triggerTimeout, `${tag}: timeout scheduled`);
      triggerTimeout();
      assert.deepEqual(await p, { ok: false, code: 'DECODE_TIMEOUT' }, `${tag}: timeout -> DECODE_TIMEOUT`);
      assert.equal(worker.terminated, 1, `${tag}: timeout terminated Worker`);
    } finally { client.dispose(); }

    let activeWorker = null;
    let activeCleared = 0;
    let factoryAfterDispose = 0;
    const disposeActive = createQrDecodeClient({
      makeWorker() { factoryAfterDispose++; activeWorker = new MockDecodeWorker(); return activeWorker; },
      schedule: () => 88,
      clear() { activeCleared++; },
    });
    const inFlight = disposeActive.decode(makeFrame(4, 4));
    disposeActive.dispose();
    assert.deepEqual(await inFlight, { ok: false, code: 'CANCELLED' }, `${tag}: active dispose() resolves CANCELLED`);
    assert.equal(activeWorker.terminated, 1, `${tag}: active dispose() terminated Worker`);
    assert.equal(activeCleared, 1, `${tag}: active dispose() cleared timer`);
    const beforePostDispose = factoryAfterDispose;
    assert.deepEqual(await disposeActive.decode(makeFrame(4, 4)), { ok: false, code: 'CANCELLED' }, `${tag}: post-dispose decode -> CANCELLED`);
    assert.equal(factoryAfterDispose, beforePostDispose, `${tag}: post-dispose decode never constructs Worker`);
  }

  // 4. Cross-instance physicalDecoderOwner BUSY exclusivity + cancel() frees slot
  {
    let w1 = null;
    let w2Constructed = 0;
    const c1 = createQrDecodeClient({
      makeWorker() { w1 = new MockDecodeWorker(); return w1; },
      schedule: () => 10,
      clear: () => {},
    });
    const c2 = createQrDecodeClient({
      makeWorker() { w2Constructed++; return new MockDecodeWorker(); },
      schedule: () => 20,
      clear: () => {},
    });
    try {
      const p1 = c1.decode(makeFrame(4, 4));
      assert.deepEqual(await c1.decode(makeFrame(4, 4)), { ok: false, code: 'BUSY' }, `${tag}: same-client concurrent decode -> BUSY`);
      assert.deepEqual(await c2.decode(makeFrame(4, 4)), { ok: false, code: 'BUSY' }, `${tag}: cross-client physicalDecoderOwner -> BUSY`);
      assert.equal(w2Constructed, 0, `${tag}: c2 never constructed Worker while c1 active`);
      c1.cancel();
      assert.deepEqual(await p1, { ok: false, code: 'CANCELLED' }, `${tag}: c1.cancel() -> CANCELLED`);
      assert.equal(w1.terminated, 1, `${tag}: cancel terminated Worker`);
    } finally {
      c1.dispose();
      c2.dispose();
    }
    assert.deepEqual(await c1.decode(makeFrame(4, 4)), { ok: false, code: 'CANCELLED' }, `${tag}: disposed client -> CANCELLED`);
  }

  // 5. Unshadowed callbackActive admission pinning AND early-stop guards across ALL 5 hooks (copyQrPixels, makeWorker, addEventListener, schedule, postMessage, H4)
  for (const hook of ['copyQrPixels', 'makeWorker', 'addEventListener', 'schedule', 'postMessage']) {
    let returnedWorker = null;
    let makeWorkerCalls = 0;
    let addListenerCalls = 0;
    let scheduleCalls = 0;
    let clearCalls = 0;
    let nestedOtherDecode = null;
    let otherWorkerCalls = 0;
    const otherClient = createQrDecodeClient({
      makeWorker() {
        otherWorkerCalls++;
        const w = new MockDecodeWorker();
        w.onPost = (m, _t, wk) => queueMicrotask(() => wk.emit('message', { id: m.id, ok: true, text: 'OTHER_OK' }));
        return w;
      },
      schedule: () => 1,
      clear: () => {},
    });
    let client;
    const triggerReentrantCancel = () => {
      client.cancel();
      // Synchronously probe cross-client admission while callbackActive === true -> MUST be BUSY (decode-client.ts:40)!
      nestedOtherDecode = otherClient.decode(makeFrame(4, 4));
    };
    client = createQrDecodeClient({
      makeWorker() {
        makeWorkerCalls++;
        if (hook === 'makeWorker') triggerReentrantCancel();
        returnedWorker = new MockDecodeWorker();
        returnedWorker.onAddListener = (type) => {
          addListenerCalls++;
          if (hook === 'addEventListener' && type === 'error') triggerReentrantCancel();
        };
        returnedWorker.onPost = () => {
          if (hook === 'postMessage') triggerReentrantCancel();
        };
        return returnedWorker;
      },
      schedule() {
        scheduleCalls++;
        if (hook === 'schedule') triggerReentrantCancel();
        return 99;
      },
      clear() { clearCalls++; },
    });
    try {
      const frame = hook === 'copyQrPixels'
        ? (() => {
            const base = makeFrame(4, 4);
            let triggered = false;
            return {
              get width() {
                if (!triggered) { triggered = true; triggerReentrantCancel(); }
                return base.width;
              },
              height: base.height,
              pixels: base.pixels,
            };
          })()
        : makeFrame(4, 4);

      assert.deepEqual(await client.decode(frame), { ok: false, code: 'CANCELLED' }, `${tag}: reentrant cancel in ${hook} -> CANCELLED`);
      assert.ok(nestedOtherDecode, `${tag}: nested probe ran inside ${hook}`);
      assert.deepEqual(await nestedOtherDecode, { ok: false, code: 'BUSY' }, `${tag}: callbackActive pinned admission during ${hook}`);
      assert.equal(otherWorkerCalls, 0, `${tag}: nested probe constructed 0 Workers during ${hook}`);

      if (hook === 'copyQrPixels') {
        assert.equal(makeWorkerCalls, 0, `${tag}: copyQrPixels early-stop skipped makeWorker`);
        assert.equal(scheduleCalls, 0, `${tag}: copyQrPixels early-stop skipped schedule`);
      } else if (hook === 'makeWorker') {
        assert.equal(returnedWorker.terminated, 1, `${tag}: makeWorker terminated returned Worker`);
        assert.equal(addListenerCalls, 0, `${tag}: makeWorker early-stop skipped addEventListener`);
        assert.equal(scheduleCalls, 0, `${tag}: makeWorker early-stop skipped schedule`);
        assert.equal(returnedWorker.posted.length, 0, `${tag}: makeWorker early-stop skipped postMessage`);
      } else if (hook === 'addEventListener') {
        assert.equal(returnedWorker.terminated, 1, `${tag}: addEventListener terminated Worker`);
        assert.equal(addListenerCalls, 2, `${tag}: addEventListener early-stop halted after 'error' (skipped 'messageerror')`);
        assert.equal(scheduleCalls, 0, `${tag}: addEventListener early-stop skipped schedule`);
        assert.equal(returnedWorker.posted.length, 0, `${tag}: addEventListener early-stop skipped postMessage`);
      } else if (hook === 'schedule') {
        assert.equal(returnedWorker.terminated, 1, `${tag}: schedule terminated Worker`);
        assert.equal(clearCalls, 1, `${tag}: schedule cleared timer`);
        assert.equal(returnedWorker.posted.length, 0, `${tag}: schedule early-stop skipped postMessage`);
      } else {
        assert.equal(returnedWorker.terminated, 1, `${tag}: postMessage terminated Worker`);
        assert.equal(clearCalls, 1, `${tag}: postMessage cleared timer`);
        assert.equal(returnedWorker.posted.length, 1, `${tag}: postMessage ran once before cancel`);
      }

      // Admission slot MUST be cleanly released once callback exits!
      assert.deepEqual(await otherClient.decode(makeFrame(4, 4)), { ok: true, value: 'OTHER_OK' }, `${tag}: slot released after ${hook}`);
    } finally {
      client.dispose();
      otherClient.dispose();
    }
  }

  // Throwing makeWorker() and throwing postMessage() return UNAVAILABLE and release physicalDecoderOwner cleanly
  {
    const badFactory = createQrDecodeClient({
      makeWorker() { throw new Error('worker-ctor-boom'); },
      schedule: () => 1,
      clear: () => {},
    });
    try {
      assert.deepEqual(await badFactory.decode(makeFrame(4, 4)), { ok: false, code: 'UNAVAILABLE' }, `${tag}: throwing makeWorker -> UNAVAILABLE`);
    } finally { badFactory.dispose(); }

    let wThrow = null;
    let clearedOnThrow = 0;
    const badPost = createQrDecodeClient({
      makeWorker() {
        wThrow = new MockDecodeWorker();
        wThrow.onPost = () => { throw new Error('post-boom'); };
        return wThrow;
      },
      schedule: () => 55,
      clear() { clearedOnThrow++; },
    });
    try {
      assert.deepEqual(await badPost.decode(makeFrame(4, 4)), { ok: false, code: 'UNAVAILABLE' }, `${tag}: throwing postMessage -> UNAVAILABLE`);
      assert.equal(wThrow.terminated, 1, `${tag}: throwing postMessage terminated Worker`);
      assert.equal(clearedOnThrow, 1, `${tag}: throwing postMessage cleared timer`);
    } finally { badPost.dispose(); }

    const probe = createQrDecodeClient({
      makeWorker() {
        const w = new MockDecodeWorker();
        w.onPost = (m, _t, wk) => queueMicrotask(() => wk.emit('message', { id: m.id, ok: true, text: 'RECOVERED' }));
        return w;
      },
      schedule: () => 1,
      clear: () => {},
    });
    try {
      assert.deepEqual(await probe.decode(makeFrame(4, 4)), { ok: true, value: 'RECOVERED' }, `${tag}: slot released after all throw paths`);
    } finally { probe.dispose(); }
  }
});

test('PBT: createLocalnetClient config/wallet gating, locked privacy barrier, selectLockedWallet, payment.check binding, backup.verify zeroing, and wallet.request fencing', async () => {
  const SEED = 0x96020001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=localnet-client`;

  // 1. Rejects non-zero ReleaseEnabled or non-31337 chainIdentity before Worker construction
  let constructed = 0;
  assert.throws(
    () => createLocalnetClient({ ReleaseEnabled: 1, network: { chainIdentity: '31337' } }, null, { createWorker: () => { constructed++; return new MockLocalnetWorker(); }, lifecycle: false }),
    /LOCALNET_CONFIG_INVALID/,
    `${tag}: ReleaseEnabled=1 refused`,
  );
  assert.throws(
    () => createLocalnetClient({ ReleaseEnabled: 0, network: { chainIdentity: '1' } }, null, { createWorker: () => { constructed++; return new MockLocalnetWorker(); }, lifecycle: false }),
    /LOCALNET_CONFIG_INVALID/,
    `${tag}: non-31337 chain refused`,
  );
  assert.equal(constructed, 0, `${tag}: invalid config never creates Worker`);

  // 2. Incomplete EIP-1193 provider & throwing provider.on rollback -> walletAvailable=false -> WALLET_REQUIRED
  {
    const worker = new MockLocalnetWorker();
    const partialProvider = { request: async () => '0x0', on() {} }; // missing removeListener
    const client = createLocalnetClient(VALID_LOCALNET_CFG, partialProvider, { createWorker: () => worker, lifecycle: false });
    try {
      assert.equal(client.walletAvailable, false, `${tag}: incomplete provider refused`);
      const res = await client.request({ type: 'profile.create', passphrase: 'local-pbt-passphrase-01' });
      assert.equal(res.code, 'WALLET_REQUIRED', `${tag}: incomplete provider returns WALLET_REQUIRED`);
      const vBytes = new Uint8Array([1, 2, 3, 4]);
      const vRes = await client.request({ type: 'backup.verify', profileId: randHex(rng, 32), bytes: vBytes, passphrase: 'local-pbt-passphrase-01' });
      assert.equal(vRes.code, 'WALLET_REQUIRED', `${tag}: backup.verify without wallet -> WALLET_REQUIRED`);
      assert.equal(vBytes.every(b => b === 0), true, `${tag}: backup.verify zeroed bytes on WALLET_REQUIRED`);
    } finally { client.dispose(); }

    const brokenProvider = makeEip1193Provider({ throwOnEvent: 'chainChanged' });
    const brokenClient = createLocalnetClient(VALID_LOCALNET_CFG, brokenProvider, { createWorker: () => new MockLocalnetWorker(), lifecycle: false });
    try {
      assert.equal(brokenClient.walletAvailable, false, `${tag}: throwing on('chainChanged') fails closed`);
      assert.equal(brokenProvider.removed(), 1, `${tag}: already-registered accountsChanged listener rolled back`);
      assert.equal(brokenProvider.listenerCount(), 0, `${tag}: zero leaked listeners after attachWallet rollback`);
    } finally { brokenClient.dispose(); }
  }

  // 3. Full client flow
  const profileId = randHex(rng, 32);
  const tradeId = randHex(rng, 64);
  const account = `0x${randHex(rng, 40)}`;
  let holdChainIdResolver = null;
  const providerA = makeEip1193Provider({ account });
  const providerB = makeEip1193Provider({
    account,
    onRequest: async (req) => {
      if (req.method === 'eth_chainId' && holdChainIdResolver) {
        const resolver = holdChainIdResolver;
        holdChainIdResolver = null;
        resolver.entered.resolve();
        await resolver.release.promise;
        return '0x7a69';
      }
      return undefined;
    },
  });
  const worker = new MockLocalnetWorker();

  const makeLockedSnap = (extra = {}) => ({
    version: 1, phase: 'locked', profileIds: [profileId], profileId: null,
    publicKey: null, wallet: null, relay: 'closed', ads: [], sessions: [], trades: [], review: null, error: null,
    ...extra,
  });

  const makeReadySnap = (extra = {}) => ({
    version: 1, phase: 'ready', profileIds: [profileId], profileId,
    publicKey: randHex(rng, 64),
    wallet: { account, chainId: '31337' },
    relay: 'open',
    ads: [{ id: 'ad-1' }],
    sessions: [],
    trades: [{
      id: tradeId,
      role: 'buyer',
      buyer: account,
      canCheckPayment: true,
      manualRiskAcknowledged: true,
      payment: null,
    }],
    review: null,
    error: null,
    ...extra,
  });

  const makeValidFundReview = (id = 'r1') => ({
    id,
    action: 'fund',
    expiresAtMs: Date.now() + 60_000,
    monotonicExpiresAtMs: performance.timeOrigin + performance.now() + 60_000,
    fields: [],
    manualRisk: null,
    walletRequests: [{ method: 'eth_sendTransaction', params: [{ to: account }] }],
  });

  const makeValidPayment = (overrides = {}) => ({
    termsHash: tradeId,
    instructions: 'Bank ref XYZ',
    mixedScript: false,
    startedAtMs: Date.now(),
    monotonicStartedAtMs: performance.timeOrigin + performance.now(),
    lifetimeMs: NATIVE_PAYMENT_PREFLIGHT_LIMITS.freshnessMs,
    ...overrides,
  });

  const client = createLocalnetClient(VALID_LOCALNET_CFG, providerA, { createWorker: () => worker, lifecycle: false });
  try {
    assert.equal(client.walletAvailable, true, `${tag}: providerA attached`);
    assert.equal(providerA.listenerCount(), 3, `${tag}: subscribed to accountsChanged, chainChanged, disconnect`);

    // Observer exception isolation (client.ts:90, 255, M5)
    const observedPhases = [];
    const unsubThrow = client.subscribe(() => { throw new Error('rogue-observer'); });
    const unsubGood = client.subscribe(s => { observedPhases.push(s.phase); });

    // While privateBlocked=true, unlocked-only command refused LOCKED (client.ts:218, M5)
    assert.equal((await client.request({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '1000', currency: 'USD' })).code, 'LOCKED', `${tag}: privateBlocked refuses ad.publish with LOCKED`);

    // selectLockedWallet refused before worker sends locked snapshot
    assert.equal(client.selectLockedWallet(providerB), false, `${tag}: selectLockedWallet refused before locked snapshot`);

    // Unsolicited ready snapshot while privateBlocked=true is redacted to locked blank!
    worker.emit({ kind: 'snapshot', snapshot: makeReadySnap() });
    assert.equal(client.snapshot().phase, 'locked', `${tag}: locked barrier redacts unsolicited ready snapshot`);
    assert.deepEqual(client.snapshot().ads, [], `${tag}: locked barrier strips ads`);
    assert.deepEqual(client.snapshot().trades, [], `${tag}: locked barrier strips trades`);
    assert.deepEqual(observedPhases, ['locked'], `${tag}: healthy observer ran despite throwing observer`);
    unsubThrow();
    unsubGood();

    // Worker sends true locked snapshot -> selectLockedWallet(providerB) succeeds, detaching providerA!
    worker.emit({ kind: 'snapshot', snapshot: makeLockedSnap() });
    assert.equal(client.selectLockedWallet(providerB), true, `${tag}: selectLockedWallet succeeds on clean locked state`);
    assert.equal(providerA.listenerCount(), 0, `${tag}: providerA listeners detached`);
    assert.equal(providerB.listenerCount(), 3, `${tag}: providerB listeners attached`);

    // Unlock profile
    worker.onPost = (msg, w) => {
      if (msg.kind === 'command' && msg.command.type === 'profile.unlock') {
        queueMicrotask(() => w.emit({ kind: 'result', id: msg.id, result: { ok: true, snapshot: makeReadySnap() } }));
      }
    };
    const unlocked = await client.request({ type: 'profile.unlock', profileId, passphrase: 'local-pbt-passphrase-01' });
    assert.equal(unlocked.ok, true, `${tag}: unlock ok`);
    assert.equal(unlocked.snapshot.phase, 'ready', `${tag}: ready after unlock`);
    assert.equal(client.selectLockedWallet(providerA), false, `${tag}: selectLockedWallet refused while unlocked`);

    // wallet.request fencing after selectLockedWallet (selected=true, connectId=null):
    // recovery reads allowed (eth_chainId), non-recovery reads (eth_accounts) refused with 4100 until wallet.connect!
    const chainIdPosted = Promise.withResolvers();
    worker.onPost = (msg) => {
      if (msg.kind === 'wallet.result' && msg.id === 1) chainIdPosted.resolve(msg);
    };
    worker.emit({ kind: 'wallet.request', id: 1, request: { method: 'eth_chainId' } });
    assert.deepEqual(await chainIdPosted.promise, { kind: 'wallet.result', id: 1, ok: true, value: '0x7a69' }, `${tag}: recovery read eth_chainId allowed`);

    worker.onPost = null;
    worker.emit({ kind: 'wallet.request', id: 2, request: { method: 'eth_accounts' } });
    assert.deepEqual(worker.sent.at(-1), { kind: 'wallet.result', id: 2, ok: false, code: 4100 }, `${tag}: non-recovery eth_accounts refused before connectId`);

    // Unshadowed H1: emit a COMPLETE, valid, unexpired LocalnetReview while selected && connectId === null -> review.confirm MUST fail UNAUTHORIZED without posting!
    worker.emit({ kind: 'snapshot', snapshot: makeReadySnap({ review: makeValidFundReview('r1') }) });
    const sentBeforeBlockedConfirm = worker.sent.length;
    assert.equal((await client.request({ type: 'review.confirm', reviewId: 'r1' })).code, 'UNAUTHORIZED', `${tag}: valid review.confirm blocked while selected && connectId===null`);
    assert.equal(worker.sent.length, sentBeforeBlockedConfirm, `${tag}: blocked review.confirm never posted to Worker`);

    // Unshadowed H2: async replay of non-increasing & non-safe-integer wallet.request IDs MUST drop silently (checked after macrotask + provider requestCount)!
    const sentBeforeReplay = worker.sent.length;
    const reqsBeforeReplay = providerB.requestCount();
    for (const badId of [2, 1, 0, -1, 1.5, Number.NaN]) {
      worker.emit({ kind: 'wallet.request', id: badId, request: { method: 'eth_chainId' } });
      worker.emit({ kind: 'wallet.request', id: badId, request: { method: 'eth_accounts' } });
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(worker.sent.length, sentBeforeReplay, `${tag}: replayed/non-safe-integer wallet.request IDs emit zero replies`);
    assert.equal(providerB.requestCount(), reqsBeforeReplay, `${tag}: replayed/non-safe-integer wallet.request IDs never call provider`);

    // wallet.connect resolving with wallet: null clears connectId (client.ts:151, M5)
    worker.onPost = (msg, w) => {
      if (msg.kind === 'command' && msg.command.type === 'wallet.connect') {
        queueMicrotask(() => w.emit({ kind: 'result', id: msg.id, result: { ok: true, snapshot: makeReadySnap({ wallet: null }) } }));
      }
    };
    assert.equal((await client.request({ type: 'wallet.connect' })).ok, true, `${tag}: wallet.connect with null wallet settled`);
    worker.onPost = null;
    worker.emit({ kind: 'wallet.request', id: 3, request: { method: 'eth_accounts' } });
    assert.deepEqual(worker.sent.at(-1), { kind: 'wallet.result', id: 3, ok: false, code: 4100 }, `${tag}: null wallet connect cleared connectId`);

    // wallet.connect resolving with wallet populated keeps connectId open -> authorizes eth_requestAccounts, post-connect eth_accounts, AND valid review.confirm + eth_sendTransaction (H1, M5, L2)!
    const connectDone = Promise.withResolvers();
    let connectResultMsg = null;
    worker.onPost = (msg, w) => {
      if (msg.kind === 'command' && msg.command.type === 'wallet.connect') {
        queueMicrotask(() => w.emit({ kind: 'wallet.request', id: 4, request: { method: 'eth_requestAccounts' } }));
      } else if (msg.kind === 'wallet.result' && msg.id === 4) {
        connectResultMsg = msg;
        connectDone.resolve();
      }
    };
    const connectP = client.request({ type: 'wallet.connect' });
    await connectDone.promise;
    assert.deepEqual(connectResultMsg, { kind: 'wallet.result', id: 4, ok: true, value: [account] }, `${tag}: eth_requestAccounts authorized during wallet.connect`);
    const connectCmd = worker.sent.findLast(m => m.kind === 'command' && m.command.type === 'wallet.connect');
    worker.emit({ kind: 'result', id: connectCmd.id, result: { ok: true, snapshot: makeReadySnap({ review: makeValidFundReview('r1') }) } });
    assert.equal((await connectP).ok, true, `${tag}: wallet.connect resolved ok`);

    // Post-connect eth_accounts succeeds (proving connectId stayed open!)
    const postConnectAccts = Promise.withResolvers();
    worker.onPost = (msg) => {
      if (msg.kind === 'wallet.result' && msg.id === 5) postConnectAccts.resolve(msg);
    };
    worker.emit({ kind: 'wallet.request', id: 5, request: { method: 'eth_accounts' } });
    assert.deepEqual(await postConnectAccts.promise, { kind: 'wallet.result', id: 5, ok: true, value: [account] }, `${tag}: post-connect eth_accounts authorized`);

    // Post-connect valid review.confirm IS dispatched AND authorizes eth_sendTransaction (H1, L2)
    const sendTxPosted = Promise.withResolvers();
    let sendTxReply = null;
    worker.onPost = (msg, w) => {
      if (msg.kind === 'command' && msg.command.type === 'review.confirm') {
        queueMicrotask(() => w.emit({ kind: 'wallet.request', id: 6, request: { method: 'eth_sendTransaction', params: [{ to: account }] } }));
      } else if (msg.kind === 'wallet.result' && msg.id === 6) {
        sendTxReply = msg;
        sendTxPosted.resolve();
      }
    };
    const confirmP = client.request({ type: 'review.confirm', reviewId: 'r1' });
    await sendTxPosted.promise;
    assert.deepEqual(sendTxReply, { kind: 'wallet.result', id: 6, ok: true, value: `0x${'ab'.repeat(32)}` }, `${tag}: post-connect review.confirm authorized eth_sendTransaction`);
    const confirmCmd = worker.sent.findLast(m => m.kind === 'command' && m.command.type === 'review.confirm');
    worker.emit({ kind: 'result', id: confirmCmd.id, result: { ok: true, snapshot: makeReadySnap() } });
    assert.equal((await confirmP).ok, true, `${tag}: post-connect review.confirm resolved ok`);

    // payment.check grant binding (L3 exact LocalnetPayment schema + M5 negative payment gates + unsolicited strip)
    const validPayment = makeValidPayment();
    worker.onPost = (msg, w) => {
      if (msg.kind === 'command' && msg.command.type === 'payment.check') {
        const snapWithPay = makeReadySnap();
        snapWithPay.trades[0].payment = validPayment;
        queueMicrotask(() => w.emit({ kind: 'result', id: msg.id, result: { ok: true, snapshot: snapWithPay } }));
      }
    };
    const payRes = await client.request({ type: 'payment.check', tradeId });
    assert.equal(payRes.ok, true, `${tag}: payment.check ok`);
    assert.equal(payRes.snapshot.trades[0].payment?.instructions, 'Bank ref XYZ', `${tag}: matching payment.check displays payment`);

    // Unsolicited snapshot containing payment MUST strip payment (checkedTradeId !== trade.id)!
    const spoofSnap = makeReadySnap();
    spoofSnap.trades[0].payment = validPayment;
    worker.emit({ kind: 'snapshot', snapshot: spoofSnap });
    assert.equal(client.snapshot().trades[0].payment, null, `${tag}: unsolicited snapshot strips payment grant`);

    // All payment display gates in client.ts:82-84 strip payment even on matching payment.check result (M5)
    const badPaymentVariants = [
      ['wrong-termsHash', () => { const s = makeReadySnap(); s.trades[0].payment = makeValidPayment({ termsHash: '0'.repeat(64) }); return s; }],
      ['canCheckPayment-false', () => { const s = makeReadySnap(); s.trades[0].canCheckPayment = false; s.trades[0].payment = makeValidPayment(); return s; }],
      ['seller-role', () => { const s = makeReadySnap(); s.trades[0].role = 'seller'; s.trades[0].payment = makeValidPayment(); return s; }],
      ['buyer-mismatch', () => { const s = makeReadySnap(); s.trades[0].buyer = `0x${'22'.repeat(20)}`; s.trades[0].payment = makeValidPayment(); return s; }],
      ['manualRisk-false', () => { const s = makeReadySnap(); s.trades[0].manualRiskAcknowledged = false; s.trades[0].payment = makeValidPayment(); return s; }],
      ['phase-working', () => { const s = makeReadySnap({ phase: 'working' }); s.trades[0].payment = makeValidPayment(); return s; }],
      ['expired-lifetime', () => { const s = makeReadySnap(); s.trades[0].payment = makeValidPayment({ lifetimeMs: 0 }); return s; }],
    ];
    for (const [label, makeSnap] of badPaymentVariants) {
      worker.onPost = (msg, w) => {
        if (msg.kind === 'command' && msg.command.type === 'payment.check') {
          queueMicrotask(() => w.emit({ kind: 'result', id: msg.id, result: { ok: true, snapshot: makeSnap() } }));
        }
      };
      const res = await client.request({ type: 'payment.check', tradeId });
      assert.equal(res.snapshot.trades[0].payment, null, `${tag}: payment gate strips ${label}`);
    }

    // M5: accountsChanged invalidates active payment, in-flight wallet.request (walletEpoch++ -> 4100), AND connectId!
    worker.onPost = (msg, w) => {
      if (msg.kind === 'command' && msg.command.type === 'payment.check') {
        const s = makeReadySnap();
        s.trades[0].payment = makeValidPayment();
        queueMicrotask(() => w.emit({ kind: 'result', id: msg.id, result: { ok: true, snapshot: s } }));
      }
    };
    assert.equal((await client.request({ type: 'payment.check', tradeId })).snapshot.trades[0].payment?.instructions, 'Bank ref XYZ', `${tag}: payment active before accountsChanged`);

    const enteredInFlight = Promise.withResolvers();
    const releaseInFlight = Promise.withResolvers();
    holdChainIdResolver = { entered: enteredInFlight, release: releaseInFlight };
    const staleWalletReply = Promise.withResolvers();
    worker.onPost = (msg) => {
      if (msg.kind === 'wallet.result' && msg.id === 7) staleWalletReply.resolve(msg);
    };
    worker.emit({ kind: 'wallet.request', id: 7, request: { method: 'eth_chainId' } });
    await enteredInFlight.promise;
    try {
      providerB.emit('accountsChanged', ['0x2222222222222222222222222222222222222222']);
      assert.deepEqual(
        worker.sent.at(-1),
        { kind: 'wallet.event', event: 'accountsChanged', value: ['0x2222222222222222222222222222222222222222'] },
        `${tag}: accountsChanged forwarded as wallet.event`,
      );
      assert.equal(client.snapshot().trades[0].payment, null, `${tag}: accountsChanged invalidated active payment`);
    } finally {
      releaseInFlight.resolve();
    }
    assert.deepEqual(await staleWalletReply.promise, { kind: 'wallet.result', id: 7, ok: false, code: 4100 }, `${tag}: accountsChanged invalidated in-flight wallet.request with 4100`);
    worker.onPost = null;
    worker.emit({ kind: 'wallet.request', id: 8, request: { method: 'eth_accounts' } });
    assert.deepEqual(worker.sent.at(-1), { kind: 'wallet.result', id: 8, ok: false, code: 4100 }, `${tag}: accountsChanged reset connectId`);

    // backup.verify: wrong profileId -> UNAUTHORIZED + zeroes; REVIEW_PENDING -> zeroes; BUSY -> zeroes; postMessage throw -> INVALID_INPUT + zeroes; positive receipt -> ok:true; mismatched receipt -> CANCELLED + zeroes
    const badProfBytes = new Uint8Array([9, 8, 7, 6]);
    const wrongProfVerify = await client.request({
      type: 'backup.verify',
      profileId: '0'.repeat(32),
      bytes: badProfBytes,
      passphrase: 'local-pbt-passphrase-01',
    });
    assert.equal(wrongProfVerify.code, 'UNAUTHORIZED', `${tag}: backup.verify wrong profile -> UNAUTHORIZED`);
    assert.equal(badProfBytes.every(b => b === 0), true, `${tag}: backup.verify wrong profile zeroes bytes`);

    worker.emit({ kind: 'snapshot', snapshot: makeReadySnap({ review: makeValidFundReview('rev-1') }) });
    const revPendingBytes = new Uint8Array([7, 7, 7, 7]);
    assert.equal((await client.request({
      type: 'backup.verify', profileId, bytes: revPendingBytes, passphrase: 'local-pbt-passphrase-01',
    })).code, 'REVIEW_PENDING', `${tag}: active review blocks backup.verify`);
    assert.equal(revPendingBytes.every(b => b === 0), true, `${tag}: REVIEW_PENDING zeroes caller bytes`);
    worker.emit({ kind: 'snapshot', snapshot: makeReadySnap() });

    worker.onPost = () => {};
    const inflightStatus = client.request({ type: 'status' });
    const busyVerifyBytes = new Uint8Array([8, 8, 8, 8]);
    assert.equal((await client.request({
      type: 'backup.verify', profileId, bytes: busyVerifyBytes, passphrase: 'local-pbt-passphrase-01',
    })).code, 'BUSY', `${tag}: pending job blocks backup.verify with BUSY`);
    assert.equal(busyVerifyBytes.every(b => b === 0), true, `${tag}: BUSY backup.verify zeroes caller bytes`);
    const statusCmd = worker.sent.at(-1);
    worker.emit({ kind: 'result', id: statusCmd.id, result: { ok: true, snapshot: makeReadySnap() } });
    assert.equal((await inflightStatus).ok, true, `${tag}: in-flight status settled`);

    worker.onPost = () => { throw new Error('post-clone-error'); };
    const postErrBytes = new Uint8Array([4, 5, 6, 7]);
    const postErrVerify = await client.request({
      type: 'backup.verify',
      profileId,
      bytes: postErrBytes,
      passphrase: 'local-pbt-passphrase-01',
    });
    assert.equal(postErrVerify.code, 'INVALID_INPUT', `${tag}: backup.verify postMessage throw -> INVALID_INPUT`);
    assert.equal(postErrBytes.every(b => b === 0), true, `${tag}: backup.verify postMessage throw still zeroes bytes`);

    const validReceipt = {
      profileId,
      revision: 2,
      scope: 'complete-profile-v1',
      envelopeSha256: 'a'.repeat(64),
      backupSha256: 'b'.repeat(64),
    };
    worker.onPost = (msg, w) => {
      if (msg.kind === 'command' && msg.command.type === 'backup.verify') {
        queueMicrotask(() => w.emit({
          kind: 'result',
          id: msg.id,
          result: { ok: true, backupVerification: validReceipt, snapshot: makeReadySnap() },
        }));
      }
    };
    const okVerifyBytes = new Uint8Array([1, 3, 5, 7]);
    const okVerify = await client.request({
      type: 'backup.verify',
      profileId,
      bytes: okVerifyBytes,
      passphrase: 'local-pbt-passphrase-01',
    });
    assert.equal(okVerify.ok, true, `${tag}: matching backup.verify returns ok=true`);
    assert.deepEqual(okVerify.backupVerification, validReceipt, `${tag}: matching backup.verify preserves exact receipt`);
    assert.equal(okVerifyBytes.every(b => b === 0), true, `${tag}: matching backup.verify zeroes caller bytes`);

    worker.onPost = (msg, w) => {
      if (msg.kind === 'command' && msg.command.type === 'backup.verify') {
        queueMicrotask(() => w.emit({
          kind: 'result',
          id: msg.id,
          result: {
            ok: true,
            backupVerification: {
              profileId: 'f'.repeat(32),
              revision: 0,
              scope: 'complete-profile-v1',
              envelopeSha256: '1'.repeat(64),
              backupSha256: '2'.repeat(64),
            },
            snapshot: makeReadySnap(),
          },
        }));
      }
    };
    const vInputBytes = new Uint8Array([10, 20, 30, 40]);
    const spoofVerify = await client.request({
      type: 'backup.verify',
      profileId,
      bytes: vInputBytes,
      passphrase: 'local-pbt-passphrase-01',
    });
    assert.equal(spoofVerify.code, 'CANCELLED', `${tag}: mismatched receipt profileId rejected CANCELLED`);
    assert.equal(vInputBytes.every(b => b === 0), true, `${tag}: backup.verify zeroed caller bytes in finally`);

    // Pending cap of 8 + walletCalls > 0 blocking selectLockedWallet (M5)
    worker.onPost = () => {};
    const eightPending = [];
    for (let i = 0; i < 8; i++) eightPending.push(client.request({ type: 'status' }));
    const ninth = await client.request({ type: 'status' });
    assert.equal(ninth.code, 'BUSY', `${tag}: 9th concurrent command -> BUSY`);

    // Start an in-flight recovery wallet call while unlocked, then lock + drain all 8 retired commands -> walletCalls === 1 still blocks selectLockedWallet!
    const callEntered = Promise.withResolvers();
    const callRelease = Promise.withResolvers();
    const callFinished = Promise.withResolvers();
    holdChainIdResolver = { entered: callEntered, release: callRelease };
    worker.onPost = (msg) => {
      if (msg.kind === 'wallet.result' && msg.id === 9) callFinished.resolve();
    };
    worker.emit({ kind: 'wallet.request', id: 9, request: { method: 'eth_chainId' } });
    await callEntered.promise;
    const lockP = client.request({ type: 'profile.lock' });
    for (const p of eightPending) assert.equal((await p).code, 'LOCKED', `${tag}: profile.lock cancelled pending command with LOCKED`);
    const lockCmd = worker.sent.findLast(m => m.kind === 'command' && m.command.type === 'profile.lock');
    worker.emit({ kind: 'result', id: lockCmd.id, result: { ok: true, snapshot: makeLockedSnap() } });
    assert.equal((await lockP).ok, true, `${tag}: profile.lock resolved`);
    // Drain all 8 retired commands so ONLY walletCalls > 0 blocks canSelect()!
    for (let id = lockCmd.id - 8; id < lockCmd.id; id++) {
      worker.emit({ kind: 'result', id, result: { ok: true, snapshot: makeLockedSnap() } });
    }
    try {
      assert.equal(client.selectLockedWallet(makeEip1193Provider({ account })), false, `${tag}: active walletCalls>0 blocks selectLockedWallet`);
    } finally {
      callRelease.resolve();
    }
    await callFinished.promise;
    await new Promise(resolve => setImmediate(resolve)); // wait for .finally(() => walletCalls--)

    // Unshadowed M2 (part 1): interruption during previous.removeListener emits ready THEN locked so canSelect() is STILL true -> ONLY selectionInterrupted triggers false!
    let removeHookFired = false;
    const interruptingProvider = makeEip1193Provider({ account });
    const origRemove = providerB.removeListener.bind(providerB);
    providerB.removeListener = (ev, fn) => {
      origRemove(ev, fn);
      if (ev === 'accountsChanged') {
        removeHookFired = true;
        worker.emit({ kind: 'snapshot', snapshot: makeReadySnap() });
        worker.emit({ kind: 'snapshot', snapshot: makeLockedSnap() });
      }
    };
    assert.equal(client.selectLockedWallet(interruptingProvider), false, `${tag}: selectionInterrupted during removeListener returns false even when workerLocked restored`);
    assert.equal(removeHookFired, true, `${tag}: removeListener hook genuinely executed`);
    assert.equal(providerB.listenerCount(), 0, `${tag}: previous providerB detached before refusal`);
    assert.equal(client.walletAvailable, false, `${tag}: client has no active wallet after interrupted selection`);
    assert.equal(interruptingProvider.listenerCount(), 0, `${tag}: rejected candidate has 0 attached listeners`);

    // Unshadowed M2 (part 2): interruption during candidate provider.on('chainChanged') restores locked state -> ONLY selectionInterrupted rejects & rolls back candidate.dispose()!
    let candInterruptFired = false;
    const candProvider = makeEip1193Provider({
      account,
      onSubscribe(ev) {
        if (ev === 'chainChanged') {
          candInterruptFired = true;
          worker.emit({ kind: 'snapshot', snapshot: makeReadySnap() });
          worker.emit({ kind: 'snapshot', snapshot: makeLockedSnap() });
        }
      },
    });
    assert.equal(client.selectLockedWallet(candProvider), false, `${tag}: selectionInterrupted during candidate.on returns false`);
    assert.equal(candInterruptFired, true, `${tag}: candidate.on hook genuinely executed`);
    assert.ok(candProvider.removed() >= 2, `${tag}: candidate.dispose() rolled back attached listeners`);
    assert.equal(candProvider.listenerCount(), 0, `${tag}: candidate has 0 leaked listeners after rollback`);

    // messageerror disposes client and terminates Worker
    worker.dispatchEvent(new Event('messageerror'));
    assert.equal(worker.terminated, 1, `${tag}: messageerror terminated Worker`);
  } finally {
    client.dispose();
  }
  assert.equal(worker.terminated, 1, `${tag}: dispose idempotent after messageerror`);
  assert.equal(providerB.listenerCount(), 0, `${tag}: dispose detached wallet listeners`);
  assert.equal((await client.request({ type: 'status' })).code, 'LOCKED', `${tag}: post-dispose request -> LOCKED`);

  // Unknown Worker message kind disposes client (client.ts:128, 179, M5)
  {
    const wBad = new MockLocalnetWorker();
    const badClient = createLocalnetClient(VALID_LOCALNET_CFG, makeEip1193Provider({ account }), { createWorker: () => wBad, lifecycle: false });
    try {
      wBad.emit({ kind: 'unexpected.kind' });
      assert.equal(wBad.terminated, 1, `${tag}: unknown Worker message kind terminates Worker`);
    } finally { badClient.dispose(); }
  }

  // 4. Unshadowed H3 (retired <= 32 recovers on drain, retired > 32 permanently nulls retired even after draining ALL IDs!) + lifecycle visibilitychange forgetPayment & pagehide teardown
  {
    const origAdd = globalThis.addEventListener;
    const origRemove = globalThis.removeEventListener;
    const origDoc = globalThis.document;
    const globalSpy = new EventTarget();
    const activeGlobal = new Map();
    const docSpy = new EventTarget();
    const activeDoc = new Map();
    const origDocAdd = docSpy.addEventListener.bind(docSpy);
    const origDocRemove = docSpy.removeEventListener.bind(docSpy);
    docSpy.addEventListener = (type, fn, opts) => {
      if (!activeDoc.has(type)) activeDoc.set(type, new Set());
      activeDoc.get(type).add(fn);
      return origDocAdd(type, fn, opts);
    };
    docSpy.removeEventListener = (type, fn, opts) => {
      activeDoc.get(type)?.delete(fn);
      if (activeDoc.get(type)?.size === 0) activeDoc.delete(type);
      return origDocRemove(type, fn, opts);
    };
    docSpy.visibilityState = 'visible';

    let lcClient = null;
    try {
      globalThis.addEventListener = (type, fn, opts) => {
        if (!activeGlobal.has(type)) activeGlobal.set(type, new Set());
        activeGlobal.get(type).add(fn);
        return globalSpy.addEventListener(type, fn, opts);
      };
      globalThis.removeEventListener = (type, fn, opts) => {
        activeGlobal.get(type)?.delete(fn);
        if (activeGlobal.get(type)?.size === 0) activeGlobal.delete(type);
        return globalSpy.removeEventListener(type, fn, opts);
      };
      globalThis.document = docSpy;

      const w2 = new MockLocalnetWorker();
      const p2 = makeEip1193Provider({ account });
      lcClient = createLocalnetClient(VALID_LOCALNET_CFG, p2, { createWorker: () => w2, lifecycle: true });
      assert.deepEqual([...activeGlobal.keys()], ['pagehide'], `${tag}: lifecycle registers pagehide`);
      assert.deepEqual([...activeDoc.keys()].sort(), ['freeze', 'resume', 'visibilitychange'], `${tag}: lifecycle registers document visibility/freeze/resume`);

      // Test document.visibilityState === 'hidden' & visibilitychange forgetPayment() (M5)
      w2.onPost = (msg, w) => {
        if (msg.kind === 'command' && msg.command.type === 'profile.unlock') {
          queueMicrotask(() => w.emit({ kind: 'result', id: msg.id, result: { ok: true, snapshot: makeReadySnap() } }));
        } else if (msg.kind === 'command' && msg.command.type === 'payment.check') {
          const s = makeReadySnap();
          s.trades[0].payment = makeValidPayment();
          queueMicrotask(() => w.emit({ kind: 'result', id: msg.id, result: { ok: true, snapshot: s } }));
        }
      };
      assert.equal((await lcClient.request({ type: 'profile.unlock', profileId, passphrase: 'local-pbt-passphrase-01' })).ok, true, `${tag}: lc unlock ok`);
      docSpy.visibilityState = 'hidden';
      assert.equal((await lcClient.request({ type: 'payment.check', tradeId })).snapshot.trades[0].payment, null, `${tag}: hidden visibilityState strips payment`);
      docSpy.visibilityState = 'visible';
      assert.equal((await lcClient.request({ type: 'payment.check', tradeId })).snapshot.trades[0].payment?.instructions, 'Bank ref XYZ', `${tag}: visible payment.check displays payment`);
      docSpy.dispatchEvent(new Event('visibilitychange'));
      assert.equal(lcClient.snapshot().trades[0].payment, null, `${tag}: visibilitychange clears active payment via forgetPayment`);

      // H3 Part A: Retire EXACTLY 32 commands (4 rounds of 8), drain all 32 IDs -> selectLockedWallet MUST recover (returns true)!
      w2.onPost = () => {};
      const retired32 = [];
      for (let round = 0; round < 4; round++) {
        const startIdx = w2.sent.length;
        const batch = Array.from({ length: 8 }, () => lcClient.request({ type: 'status' }));
        for (let j = startIdx; j < w2.sent.length; j++) retired32.push(w2.sent[j].id);
        const lp = lcClient.request({ type: 'profile.lock' });
        for (const q of batch) assert.equal((await q).code, 'LOCKED', `${tag}: boundary-32 round=${round} retired with LOCKED`);
        const lCmd = w2.sent.at(-1);
        w2.emit({ kind: 'result', id: lCmd.id, result: { ok: true, snapshot: makeLockedSnap() } });
        assert.equal((await lp).ok, true, `${tag}: boundary-32 round=${round} lock ok`);
      }
      assert.equal(retired32.length, 32, `${tag}: exactly 32 retired IDs recorded`);
      for (const id of retired32) w2.emit({ kind: 'result', id, result: { ok: true, snapshot: makeLockedSnap() } });
      assert.equal(lcClient.selectLockedWallet(makeEip1193Provider({ account })), true, `${tag}: draining <= 32 retired commands restores selectLockedWallet`);

      // H3 Part B: Retire 33 commands (4 rounds of 8 + 1) without draining -> retired becomes null -> even AFTER draining ALL 33 IDs, selectLockedWallet MUST stay false!
      const retired33 = [];
      for (const batchLen of [8, 8, 8, 8, 1]) {
        const startIdx = w2.sent.length;
        const batch = Array.from({ length: batchLen }, () => lcClient.request({ type: 'status' }));
        for (let j = startIdx; j < w2.sent.length; j++) retired33.push(w2.sent[j].id);
        const lp = lcClient.request({ type: 'profile.lock' });
        for (const q of batch) assert.equal((await q).code, 'LOCKED', `${tag}: overflow-33 batch=${batchLen} retired with LOCKED`);
        const lCmd = w2.sent.at(-1);
        w2.emit({ kind: 'result', id: lCmd.id, result: { ok: true, snapshot: makeLockedSnap() } });
        assert.equal((await lp).ok, true, `${tag}: overflow-33 batch=${batchLen} lock ok`);
      }
      assert.equal(retired33.length, 33, `${tag}: exactly 33 retired IDs recorded`);
      for (const id of retired33) w2.emit({ kind: 'result', id, result: { ok: true, snapshot: makeLockedSnap() } });
      assert.equal(lcClient.selectLockedWallet(makeEip1193Provider({ account })), false, `${tag}: >32 retired overflow permanently disables selectLockedWallet even after draining all 33 IDs`);

      // pagehide disposes client and tears down ALL global & document listeners
      globalSpy.dispatchEvent(new Event('pagehide'));
      assert.equal(w2.terminated, 1, `${tag}: pagehide terminated localnet Worker`);
      assert.deepEqual([...activeGlobal.keys()], [], `${tag}: pagehide removed global listeners`);
      assert.deepEqual([...activeDoc.keys()], [], `${tag}: pagehide removed document listeners`);
    } finally {
      lcClient?.dispose();
      if (origAdd === undefined) delete globalThis.addEventListener; else globalThis.addEventListener = origAdd;
      if (origRemove === undefined) delete globalThis.removeEventListener; else globalThis.removeEventListener = origRemove;
      if (origDoc === undefined) delete globalThis.document; else globalThis.document = origDoc;
    }
  }
});

function makeMinimalPng(width, height) {
  const bytes = [];
  const pushU32 = v => bytes.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  const pushChunk = (type, data) => {
    pushU32(data.length);
    for (let i = 0; i < 4; i++) bytes.push(type.charCodeAt(i));
    for (const b of data) bytes.push(b);
    pushU32(0); // CRC unchecked by header preflight
  };
  bytes.push(137, 80, 78, 71, 13, 10, 26, 10);
  const ihdr = new Uint8Array(13);
  new DataView(ihdr.buffer).setUint32(0, width);
  new DataView(ihdr.buffer).setUint32(4, height);
  ihdr[8] = 8; ihdr[9] = 2;
  pushChunk('IHDR', ihdr);
  pushChunk('IDAT', new Uint8Array([0x78, 0x01, 0x01, 0x00, 0x00, 0xff, 0xff, 0x00, 0x00, 0x00, 0x01]));
  pushChunk('IEND', new Uint8Array(0));
  return new Uint8Array(bytes);
}

function makeMinimalJpeg(width, height) {
  // SOI + SOF0 (8-bit, 3 components, length = 17) + SOS (length = 6) + minimal scan byte + EOI
  return new Uint8Array([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 17, 8, (height >> 8) & 0xff, height & 0xff, (width >> 8) & 0xff, width & 0xff, 3,
    1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0,
    0xff, 0xda, 0x00, 6, 1, 1, 0, 0,
    0x00,
    0xff, 0xd9,
  ]);
}

test('PBT: trustedQrContext exact scope/expiry/chain sorting and browser-image captureQrFrame/createBrowserQrDecoder bounds & cleanup', async () => {
  const SEED = 0x96030001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=qr-trusted-and-browser-image`;

  // 1. trustedQrContext: pinned Date.now, exact full scope strings, selectionScope mutation, trust===null, exact now+61 vs now+60 boundary, non-ready kind (M3)
  const origDateNow = Date.now;
  try {
    const pinnedSec = 1_800_000_000;
    Date.now = () => pinnedSec * 1000;
    let scopeA = 2;
    const svcA = { selectionScope: () => scopeA };
    const svcB = { selectionScope: () => 5 };
    const makeTradeCtrl = ({ kind = 'ready', label = 'reg-v1', trust = null, chainIds = ['10', '1', '10', '31337'] }) => ({
      getSnapshot: () => ({
        registry: kind === null ? null : { kind, label, trust },
        reviews: chainIds.map(chainId => ({ review: { network: { chainId } } })),
      }),
    });

    const ctxNull = trustedQrContext(null, null);
    assert.equal(Object.isFrozen(ctxNull), true, `${tag}: null trustedQrContext frozen`);
    assert.deepEqual(ctxNull, { scope: '0:0:none::', chains: [] }, `${tag}: null inputs produce empty trusted context`);

    const ctxA1 = trustedQrContext(svcA, makeTradeCtrl({ trust: { keyId: 'k1', sequence: 3, expiresAt: pinnedSec + 61 } }));
    const ownerA = ctxA1.scope.split(':')[0];
    assert.equal(ctxA1.scope, `${ownerA}:2:ready:reg-v1:k1:3:${pinnedSec + 61}`, `${tag}: exact scope with expiresAt=now+61`);
    assert.deepEqual(ctxA1.chains, ['evm:1', 'evm:10', 'evm:31337'], `${tag}: chains deduplicated and lexicographically sorted`);
    assert.equal(Object.isFrozen(ctxA1.chains), true, `${tag}: chains frozen`);

    // Mutate selectionScope on svcA -> same owner ID, updated selectionScope reflected in scope!
    scopeA = 9;
    const ctxA2 = trustedQrContext(svcA, makeTradeCtrl({ trust: { keyId: 'k1', sequence: 3, expiresAt: pinnedSec + 61 } }));
    assert.equal(ctxA2.scope, `${ownerA}:9:ready:reg-v1:k1:3:${pinnedSec + 61}`, `${tag}: selectionScope change reflected with same owner ID`);

    // trust: null is ready -> non-empty chains and exact label with empty trust suffix
    const ctxB = trustedQrContext(svcB, makeTradeCtrl({ trust: null }));
    const ownerB = ctxB.scope.split(':')[0];
    assert.notEqual(ownerA, ownerB, `${tag}: distinct AppServices owners get distinct owner IDs`);
    assert.equal(ctxB.scope, `${ownerB}:5:ready:reg-v1:`, `${tag}: trust===null ready scope exact`);
    assert.deepEqual(ctxB.chains, ['evm:1', 'evm:10', 'evm:31337'], `${tag}: trust===null exposes sorted chains`);

    // Exact boundary expiresAt === now + 60 is NOT ready -> empties chains and omits label/trust
    const ctxExpiring = trustedQrContext(svcA, makeTradeCtrl({ trust: { keyId: 'k1', sequence: 3, expiresAt: pinnedSec + 60 } }));
    assert.equal(ctxExpiring.scope, `${ownerA}:9:ready::`, `${tag}: expiresAt===now+60 omits label & trust metadata`);
    assert.deepEqual(ctxExpiring.chains, [], `${tag}: expiresAt===now+60 empties chains`);

    // Non-ready registry kind ('error') with valid trust and populated reviews -> NOT ready!
    const ctxError = trustedQrContext(svcA, makeTradeCtrl({ kind: 'error', trust: { keyId: 'k1', sequence: 3, expiresAt: pinnedSec + 120 } }));
    assert.equal(ctxError.scope, `${ownerA}:9:error::`, `${tag}: non-ready kind omits label & trust`);
    assert.deepEqual(ctxError.chains, [], `${tag}: non-ready kind empties chains`);
  } finally {
    Date.now = origDateNow;
  }

  // 2. captureQrFrame & createBrowserQrDecoder: readyState < 2, null 2d context, downscaling, unshadowed pre/mid aborts, JPEG/PNG MIME, corrupt preflight, bitmap.close(), canvas & pixel zeroing (M4)
  const origDoc = globalThis.document;
  const origWorker = globalThis.Worker;
  const origCreateBitmap = globalThis.createImageBitmap;
  const createdCanvases = [];
  const createdElementTags = [];
  const createdWorkers = [];
  const bitmapBlobTypes = [];
  let returnNullContext = false;
  let createBitmapCalls = 0;
  let nextBitmapFn = null;
  let workerMode = 'auto'; // 'auto' | 'hold'
  let lastDecodedPixels = null;

  try {
    globalThis.document = {
      createElement(name) {
        createdElementTags.push(name);
        const canvas = {
          width: 0,
          height: 0,
          getContext(kind) {
            if (kind !== '2d' || returnNullContext) return null;
            return {
              drawImage() {},
              getImageData(_x, _y, w, h) {
                lastDecodedPixels = new Uint8ClampedArray(w * h * 4).fill(0xaa);
                return { data: lastDecodedPixels };
              },
            };
          },
        };
        createdCanvases.push(canvas);
        return canvas;
      },
    };
    globalThis.createImageBitmap = async (blob) => {
      createBitmapCalls++;
      bitmapBlobTypes.push(blob.type);
      return nextBitmapFn(blob);
    };
    globalThis.Worker = class extends MockDecodeWorker {
      constructor(_url, opts) {
        super();
        this.name = opts?.name;
        createdWorkers.push(this);
        if (workerMode === 'auto') {
          this.onPost = (msg, _t, w) => queueMicrotask(() => w.emit('message', { id: msg.id, ok: true, text: `DECODED-${randHex(rng, 6)}` }));
        }
      }
    };

    // captureQrFrame: readyState < 2 -> CAMERA_UNAVAILABLE; null 2d context -> UNAVAILABLE + canvas zeroed; 2048x1024 downscaled to 1024x512
    assert.throws(() => captureQrFrame({ readyState: 1, videoWidth: 64, videoHeight: 64 }), err => err?.code === 'CAMERA_UNAVAILABLE', `${tag}: readyState < 2 -> CAMERA_UNAVAILABLE`);
    returnNullContext = true;
    assert.throws(() => captureQrFrame({ readyState: 2, videoWidth: 64, videoHeight: 48 }), err => err?.code === 'UNAVAILABLE', `${tag}: null 2d context -> UNAVAILABLE`);
    assert.equal(createdCanvases.at(-1).width, 0, `${tag}: null 2d context still zeroes canvas.width`);
    assert.equal(createdCanvases.at(-1).height, 0, `${tag}: null 2d context still zeroes canvas.height`);
    returnNullContext = false;

    assert.throws(() => captureQrFrame({ readyState: 2, videoWidth: 2048, videoHeight: 1024 }), err => err?.code === 'IMAGE_TOO_LARGE', `${tag}: >2M pixels refused with IMAGE_TOO_LARGE`);
    const downscaled = captureQrFrame({ readyState: 2, videoWidth: 2000, videoHeight: 1000 });
    assert.equal(downscaled.width, 1024, `${tag}: boundedDecodeDimensions downscaled width to 1024`);
    assert.equal(downscaled.height, 512, `${tag}: boundedDecodeDimensions preserved aspect height 512`);
    assert.equal(createdCanvases.at(-1).width, 0, `${tag}: captureQrFrame zeroes canvas.width in finally`);
    assert.equal(createdCanvases.at(-1).height, 0, `${tag}: captureQrFrame zeroes canvas.height in finally`);

    const decoder = createBrowserQrDecoder();
    try {
      // Unshadowed pre-aborted decodePixels: CANCELLED with ZERO Workers constructed + pixels zeroed (M4)
      const aborted = new AbortController();
      aborted.abort();
      const preFrame = makeFrame(8, 8, 0xcc);
      assert.deepEqual(await decoder.decodePixels(preFrame, aborted.signal), { ok: false, code: 'CANCELLED' }, `${tag}: pre-aborted decodePixels -> CANCELLED`);
      assert.equal(createdWorkers.length, 0, `${tag}: pre-aborted decodePixels never constructed Worker`);
      assert.equal(preFrame.pixels.every(b => b === 0), true, `${tag}: pre-aborted decodePixels zeroed caller pixels`);

      // Mid-flight decodePixels abort terminates Worker and zeroes caller pixels (M4)
      workerMode = 'hold';
      const midAc = new AbortController();
      const midFrame = makeFrame(8, 8, 0xdd);
      const midP = decoder.decodePixels(midFrame, midAc.signal);
      midAc.abort();
      assert.deepEqual(await midP, { ok: false, code: 'CANCELLED' }, `${tag}: mid-flight decodePixels abort -> CANCELLED`);
      assert.equal(createdWorkers.at(-1).terminated, 1, `${tag}: mid-flight decodePixels abort terminated Worker`);
      assert.equal(midFrame.pixels.every(b => b === 0), true, `${tag}: mid-flight decodePixels abort zeroed caller pixels`);
      workerMode = 'auto';

      // Pre-aborted decodeImage & corrupt bytes refused BEFORE createImageBitmap (M4)
      const png16x8 = makeMinimalPng(16, 8);
      assert.deepEqual(await decoder.decodeImage(png16x8, aborted.signal), { ok: false, code: 'CANCELLED' }, `${tag}: pre-aborted decodeImage -> CANCELLED`);
      assert.deepEqual(await decoder.decodeImage(new Uint8Array([0, 1, 2, 3]), new AbortController().signal), { ok: false, code: 'IMAGE_FORMAT' }, `${tag}: corrupt image bytes -> IMAGE_FORMAT`);
      assert.equal(createBitmapCalls, 0, `${tag}: pre-aborted & corrupt decodeImage never call createImageBitmap`);

      // Mid-createImageBitmap abort closes bitmap without creating canvas or Worker (browser-image.ts:43, 48, M4)
      const midImgAc = new AbortController();
      const canvasesBeforeMidImg = createdCanvases.length;
      const workersBeforeMidImg = createdWorkers.length;
      let midImgClosed = 0;
      nextBitmapFn = async () => {
        midImgAc.abort();
        return { width: 16, height: 8, close() { midImgClosed++; } };
      };
      assert.deepEqual(await decoder.decodeImage(png16x8, midImgAc.signal), { ok: false, code: 'CANCELLED' }, `${tag}: mid-createImageBitmap abort -> CANCELLED`);
      assert.equal(midImgClosed, 1, `${tag}: mid-createImageBitmap abort closed ImageBitmap`);
      assert.equal(createdCanvases.length, canvasesBeforeMidImg, `${tag}: mid-createImageBitmap abort created 0 canvases`);
      assert.equal(createdWorkers.length, workersBeforeMidImg, `${tag}: mid-createImageBitmap abort created 0 Workers`);

      // Valid PNG (exact & rotated-90) and valid JPEG (exact MIME 'image/jpeg') succeed, close bitmap, and zero pixels
      const jpeg12x10 = makeMinimalJpeg(12, 10);
      for (const [label, bytes, bw, bh, expectedMime] of [
        ['png-exact', png16x8, 16, 8, 'image/png'],
        ['png-rotated-90', png16x8, 8, 16, 'image/png'],
        ['jpeg-exact', jpeg12x10, 12, 10, 'image/jpeg'],
      ]) {
        let closed = 0;
        nextBitmapFn = async () => ({ width: bw, height: bh, close() { closed++; } });
        const res = await decoder.decodeImage(bytes, new AbortController().signal);
        assert.equal(res.ok, true, `${tag}: decodeImage ${label} ok`);
        assert.equal(closed, 1, `${tag}: decodeImage ${label} closed ImageBitmap`);
        assert.equal(bitmapBlobTypes.at(-1), expectedMime, `${tag}: decodeImage ${label} Blob MIME=${expectedMime}`);
        assert.equal(createdWorkers.at(-1).name, 'public-qr-decoder', `${tag}: decoder Worker name pinned`);
        assert.equal(lastDecodedPixels.every(b => b === 0), true, `${tag}: decodeImage ${label} zeroed pixel buffer`);
      }
      assert.equal(createdElementTags.length > 0 && createdElementTags.every(n => n === 'canvas'), true, `${tag}: only canvas elements created`);

      // Dimension mismatch (bitmap 20x8 vs header 16x8) -> IMAGE_FORMAT + bitmap.close() + 0 new Workers!
      const workersBeforeMismatch = createdWorkers.length;
      let mismatchClosed = 0;
      nextBitmapFn = async () => ({ width: 20, height: 8, close() { mismatchClosed++; } });
      assert.deepEqual(
        await decoder.decodeImage(png16x8, new AbortController().signal),
        { ok: false, code: 'IMAGE_FORMAT' },
        `${tag}: bitmap/header dimension mismatch -> IMAGE_FORMAT`,
      );
      assert.equal(mismatchClosed, 1, `${tag}: mismatched ImageBitmap still closed in finally`);
      assert.equal(createdWorkers.length, workersBeforeMismatch, `${tag}: dimension mismatch never constructed Worker`);
    } finally {
      decoder.dispose();
    }
  } finally {
    if (origDoc === undefined) delete globalThis.document; else globalThis.document = origDoc;
    if (origWorker === undefined) delete globalThis.Worker; else globalThis.Worker = origWorker;
    if (origCreateBitmap === undefined) delete globalThis.createImageBitmap; else globalThis.createImageBitmap = origCreateBitmap;
  }
});
