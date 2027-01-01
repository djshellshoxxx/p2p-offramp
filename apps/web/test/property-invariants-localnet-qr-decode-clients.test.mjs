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
  const provider = {
    removed: () => removed,
    listenerCount: () => [...listeners.values()].reduce((acc, s) => acc + s.size, 0),
    emit(event, ...args) {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
    },
    async request(req) {
      if (req.method === 'eth_chainId') return '0x7a69';
      if (req.method === 'eth_requestAccounts') return [opts.account ?? '0x1111111111111111111111111111111111111111'];
      if (req.method === 'eth_sendTransaction') return `0x${'ab'.repeat(32)}`;
      return '0x0';
    },
    on(event, fn) {
      if (opts.throwOnEvent === event) throw new Error('on-boom');
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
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

test('PBT: createQrDecodeClient protocol validation, timeout termination, singleton physicalDecoderOwner, and reentrant cancellation invariants', async () => {
  const SEED = 0x96010001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=qr-decode-client`;

  assert.equal(DECODE_TIMEOUT_MS, 1000, `${tag}: pinned DECODE_TIMEOUT_MS`);

  // 1. Valid decode round-trips (string & null) + caller pixel non-mutation + exact transfer list + worker terminated + timer cleared
  for (let i = 0; i < 4; i++) {
    let worker = null;
    let scheduledMs = null;
    const clearedIds = [];
    const expectedText = i === 0 ? null : `QR-DECODED-${i}-${randHex(rng, 16)}`;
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

  // 3. Exhaustive reply protocol violations -> DECODER_PROTOCOL + worker.terminate(); allowed error codes forwarded; error/messageerror events handled
  const badReplies = [
    ['null', () => null],
    ['null-proto', (id) => Object.assign(Object.create(null), { id, ok: true, text: 'a' })],
    ['wrong-id', (id) => ({ id: id + 1, ok: true, text: 'a' })],
    ['extra-key-ok', (id) => ({ id, ok: true, text: 'a', extra: 1 })],
    ['non-string-text', (id) => ({ id, ok: true, text: 123 })],
    ['text-over-max', (id) => ({ id, ok: true, text: 'X'.repeat(MAX_CANDIDATE_TEXT_CHARS + 1) })],
    ['disallowed-error-code', (id) => ({ id, ok: false, code: 'INTERNAL_SECRET' })],
    ['non-boolean-ok', (id) => ({ id, ok: 'yes', text: 'a' })],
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

  // Timeout fires -> DECODE_TIMEOUT + terminates worker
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
  }

  // 4. Cross-instance physicalDecoderOwner BUSY exclusivity + cancel() frees slot + reentrant cancel across every callbackActive hook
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

  // Re-entrant cancel across makeWorker, addEventListener, schedule, and postMessage + throwing makeWorker/postMessage recovery
  for (const hook of ['makeWorker', 'addEventListener', 'schedule', 'postMessage']) {
    let returnedWorker = null;
    let clearCalled = 0;
    let client;
    client = createQrDecodeClient({
      makeWorker() {
        if (hook === 'makeWorker') client.cancel();
        returnedWorker = new MockDecodeWorker();
        if (hook === 'addEventListener') {
          returnedWorker.onAddListener = (type) => { if (type === 'error') client.cancel(); };
        }
        if (hook === 'postMessage') {
          returnedWorker.onPost = () => client.cancel();
        }
        return returnedWorker;
      },
      schedule() {
        if (hook === 'schedule') client.cancel();
        return 99;
      },
      clear() { clearCalled++; },
    });
    try {
      assert.deepEqual(await client.decode(makeFrame(4, 4)), { ok: false, code: 'CANCELLED' }, `${tag}: reentrant cancel in ${hook} -> CANCELLED`);
      assert.equal(returnedWorker.terminated, 1, `${tag}: worker terminated after reentrant cancel in ${hook}`);
      if (hook === 'schedule' || hook === 'postMessage') {
        assert.equal(clearCalled, 1, `${tag}: timer cleared after reentrant cancel in ${hook}`);
      }
    } finally { client.dispose(); }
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

    // Verify physicalDecoderOwner slot is NOT leaked by running a fresh decode client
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
      assert.deepEqual(await probe.decode(makeFrame(4, 4)), { ok: true, value: 'RECOVERED' }, `${tag}: slot released after all reentrant/throw paths`);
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

  // 2. Incomplete EIP-1193 provider (missing removeListener) & throwing provider.on rollback -> walletAvailable=false -> WALLET_REQUIRED
  {
    const worker = new MockLocalnetWorker();
    const partialProvider = { request: async () => '0x0', on() {} }; // missing removeListener
    const client = createLocalnetClient(VALID_LOCALNET_CFG, partialProvider, { createWorker: () => worker, lifecycle: false });
    try {
      assert.equal(client.walletAvailable, false, `${tag}: incomplete provider refused`);
      const res = await client.request({ type: 'profile.create', passphrase: 'local-pbt-passphrase-01' });
      assert.equal(res.code, 'WALLET_REQUIRED', `${tag}: incomplete provider returns WALLET_REQUIRED`);
      // backup.verify zeroes input bytes even on WALLET_REQUIRED!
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

  // 3. Full client flow: locked privacy barrier, selectLockedWallet, unlock, wallet.request fencing, payment.check binding,
  //    backup.verify zeroing & receipt profile check, wallet.event invalidation, pending cap (8), and dispose cleanup
  const profileId = randHex(rng, 32);
  const tradeId = randHex(rng, 64);
  const account = `0x${randHex(rng, 40)}`;
  const providerA = makeEip1193Provider({ account });
  const providerB = makeEip1193Provider({ account });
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

  const client = createLocalnetClient(VALID_LOCALNET_CFG, providerA, { createWorker: () => worker, lifecycle: false });
  try {
    assert.equal(client.walletAvailable, true, `${tag}: providerA attached`);
    assert.equal(providerA.listenerCount(), 3, `${tag}: subscribed to accountsChanged, chainChanged, disconnect`);

    // selectLockedWallet refused before worker sends locked snapshot
    assert.equal(client.selectLockedWallet(providerB), false, `${tag}: selectLockedWallet refused before locked snapshot`);

    // Unsolicited ready snapshot while privateBlocked=true is redacted to locked blank!
    worker.emit({ kind: 'snapshot', snapshot: makeReadySnap() });
    assert.equal(client.snapshot().phase, 'locked', `${tag}: locked barrier redacts unsolicited ready snapshot`);
    assert.deepEqual(client.snapshot().ads, [], `${tag}: locked barrier strips ads`);
    assert.deepEqual(client.snapshot().trades, [], `${tag}: locked barrier strips trades`);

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
    const sentBeforeWalletReq = worker.sent.length;
    const chainIdPosted = Promise.withResolvers();
    worker.onPost = (msg) => {
      if (msg.kind === 'wallet.result' && msg.id === 1) chainIdPosted.resolve(msg);
    };
    worker.emit({ kind: 'wallet.request', id: 1, request: { method: 'eth_chainId' } });
    const chainIdReply = await chainIdPosted.promise;
    assert.deepEqual(chainIdReply, { kind: 'wallet.result', id: 1, ok: true, value: '0x7a69' }, `${tag}: recovery read eth_chainId allowed`);

    worker.onPost = null;
    worker.emit({ kind: 'wallet.request', id: 2, request: { method: 'eth_accounts' } });
    assert.deepEqual(worker.sent.at(-1), { kind: 'wallet.result', id: 2, ok: false, code: 4100 }, `${tag}: non-recovery eth_accounts refused before connectId`);

    // review.confirm blocked with UNAUTHORIZED while selected && connectId === null
    assert.equal((await client.request({ type: 'review.confirm', reviewId: 'r1' })).code, 'UNAUTHORIZED', `${tag}: review.confirm blocked before wallet.connect`);

    // Non-increasing wallet.request id (id <= lastWalletId) silently ignored!
    const countBeforeReplayId = worker.sent.length;
    worker.emit({ kind: 'wallet.request', id: 2, request: { method: 'eth_chainId' } });
    assert.equal(worker.sent.length, countBeforeReplayId, `${tag}: duplicate wallet.request id ignored`);
    assert.ok(worker.sent.length > sentBeforeWalletReq, `${tag}: wallet results posted`);

    // wallet.connect establishes connectId so eth_requestAccounts succeeds during connect and remains open when snapshot.wallet is set
    const connectDone = Promise.withResolvers();
    let connectResultMsg = null;
    worker.onPost = (msg, w) => {
      if (msg.kind === 'command' && msg.command.type === 'wallet.connect') {
        queueMicrotask(() => w.emit({ kind: 'wallet.request', id: 3, request: { method: 'eth_requestAccounts' } }));
      } else if (msg.kind === 'wallet.result' && msg.id === 3) {
        connectResultMsg = msg;
        connectDone.resolve();
      }
    };
    const connectP = client.request({ type: 'wallet.connect' });
    await connectDone.promise;
    assert.deepEqual(connectResultMsg, { kind: 'wallet.result', id: 3, ok: true, value: [account] }, `${tag}: eth_requestAccounts authorized during wallet.connect`);
    const connectCmd = worker.sent.findLast(m => m.kind === 'command' && m.command.type === 'wallet.connect');
    worker.emit({ kind: 'result', id: connectCmd.id, result: { ok: true, snapshot: makeReadySnap() } });
    assert.equal((await connectP).ok, true, `${tag}: wallet.connect resolved ok`);

    // payment.check grant binding: valid matching trade renders payment, unsolicited snapshot strips it!
    const nowMs = Date.now();
    const monoNowMs = performance.timeOrigin + performance.now();
    const validPayment = {
      termsHash: tradeId,
      instructions: 'Bank ref XYZ',
      startedAtMs: nowMs,
      monotonicStartedAtMs: monoNowMs,
      lifetimeMs: NATIVE_PAYMENT_PREFLIGHT_LIMITS.freshnessMs,
      expiresAtMs: nowMs + NATIVE_PAYMENT_PREFLIGHT_LIMITS.freshnessMs,
      escrowExpirySeconds: String(Math.floor(nowMs / 1000) + 3600),
      fiatCurrency: 'USD',
      fiatMinorUnits: '5000',
      fiatScale: 2,
    };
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

    // Active review -> REVIEW_PENDING + zeroes caller bytes
    worker.emit({ kind: 'snapshot', snapshot: makeReadySnap({ review: { id: 'rev-1', action: 'offer' } }) });
    const revPendingBytes = new Uint8Array([7, 7, 7, 7]);
    assert.equal((await client.request({
      type: 'backup.verify', profileId, bytes: revPendingBytes, passphrase: 'local-pbt-passphrase-01',
    })).code, 'REVIEW_PENDING', `${tag}: active review blocks backup.verify`);
    assert.equal(revPendingBytes.every(b => b === 0), true, `${tag}: REVIEW_PENDING zeroes caller bytes`);
    worker.emit({ kind: 'snapshot', snapshot: makeReadySnap() });

    // Pending command in flight -> backup.verify returns BUSY + zeroes caller bytes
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

    // postMessage throw -> INVALID_INPUT + zeroes caller bytes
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

    // Positive backup.verify with matching receipt -> ok: true + exact receipt + zeroes caller bytes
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

    // Spoofed receipt profileId -> CANCELLED + zeroes caller bytes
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

    // Provider event ('accountsChanged') forwards wallet.event to Worker
    providerB.emit('accountsChanged', ['0x2222222222222222222222222222222222222222']);
    assert.deepEqual(
      worker.sent.at(-1),
      { kind: 'wallet.event', event: 'accountsChanged', value: ['0x2222222222222222222222222222222222222222'] },
      `${tag}: accountsChanged forwarded as wallet.event`,
    );

    // Pending cap of 8: 9th concurrent command returns BUSY; profile.lock retires pending commands with LOCKED!
    worker.onPost = () => {};
    const eightPending = [];
    for (let i = 0; i < 8; i++) eightPending.push(client.request({ type: 'status' }));
    const ninth = await client.request({ type: 'status' });
    assert.equal(ninth.code, 'BUSY', `${tag}: 9th concurrent command -> BUSY`);

    const lockP = client.request({ type: 'profile.lock' });
    for (const p of eightPending) {
      assert.equal((await p).code, 'LOCKED', `${tag}: profile.lock cancelled pending command with LOCKED`);
    }
    // Resolve lock cleanly
    const lockCmd = worker.sent.at(-1);
    worker.emit({ kind: 'result', id: lockCmd.id, result: { ok: true, snapshot: makeLockedSnap() } });
    assert.equal((await lockP).ok, true, `${tag}: profile.lock resolved`);

    // Re-entrant selectLockedWallet interrupted by non-locked snapshot during previous.removeListener returns false
    const interruptingProvider = makeEip1193Provider({ account });
    const origRemove = providerB.removeListener.bind(providerB);
    providerB.removeListener = (ev, fn) => {
      origRemove(ev, fn);
      if (ev === 'accountsChanged') worker.emit({ kind: 'snapshot', snapshot: makeReadySnap() });
    };
    // Drain retired commands first so canSelect() is true before selectLockedWallet
    for (let id = lockCmd.id - 8; id < lockCmd.id; id++) {
      worker.emit({ kind: 'result', id, result: { ok: true, snapshot: makeLockedSnap() } });
    }
    assert.equal(client.selectLockedWallet(interruptingProvider), false, `${tag}: interrupted selectLockedWallet returns false`);
    assert.equal(interruptingProvider.listenerCount(), 0, `${tag}: rejected candidate has 0 attached listeners`);

    // messageerror disposes client and terminates Worker
    worker.dispatchEvent(new Event('messageerror'));
    assert.equal(worker.terminated, 1, `${tag}: messageerror terminated Worker`);
  } finally {
    client.dispose();
  }
  assert.equal(worker.terminated, 1, `${tag}: dispose idempotent after messageerror`);
  assert.equal(providerB.listenerCount(), 0, `${tag}: dispose detached wallet listeners`);
  assert.equal((await client.request({ type: 'status' })).code, 'LOCKED', `${tag}: post-dispose request -> LOCKED`);

  // 4. Retired command overflow (>32) permanently disables selectLockedWallet while keeping profile.lock working, and lifecycle:true removes pagehide/document listeners cleanly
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

      // Retire 5 batches of 8 commands (40 > 32) without draining Worker results -> retired becomes null -> selectLockedWallet permanently refused!
      for (let round = 0; round < 5; round++) {
        const batch = Array.from({ length: 8 }, () => lcClient.request({ type: 'status' }));
        const lp = lcClient.request({ type: 'profile.lock' });
        for (const q of batch) assert.equal((await q).code, 'LOCKED', `${tag}: overflow round=${round} retired with LOCKED`);
        const lCmd = w2.sent.at(-1);
        w2.emit({ kind: 'result', id: lCmd.id, result: { ok: true, snapshot: makeLockedSnap() } });
        assert.equal((await lp).ok, true, `${tag}: overflow round=${round} lock still succeeds`);
      }
      assert.equal(lcClient.selectLockedWallet(makeEip1193Provider({ account })), false, `${tag}: retired overflow (>32) disables selectLockedWallet`);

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

test('PBT: trustedQrContext scope/expiry/chain sorting and browser-image captureQrFrame/createBrowserQrDecoder bounds & cleanup', async () => {
  const SEED = 0x96030001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=qr-trusted-and-browser-image`;

  // 1. trustedQrContext: WeakMap stable owner IDs, selectionScope reflection, trust expiry <= now+60 cutoff, deduplicated sorted chains, frozen output
  const nowSec = Math.floor(Date.now() / 1000);
  const svcA = { selectionScope: () => 2 };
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

  const ctxA1 = trustedQrContext(svcA, makeTradeCtrl({ trust: { keyId: 'k1', sequence: 3, expiresAt: nowSec + 120 } }));
  const ctxA2 = trustedQrContext(svcA, makeTradeCtrl({ trust: { keyId: 'k1', sequence: 3, expiresAt: nowSec + 120 } }));
  const ctxB = trustedQrContext(svcB, makeTradeCtrl({ trust: null }));
  assert.equal(ctxA1.scope, ctxA2.scope, `${tag}: same AppServices owner gets stable owner ID`);
  assert.notEqual(ctxA1.scope.split(':')[0], ctxB.scope.split(':')[0], `${tag}: distinct AppServices owners get distinct owner IDs`);
  assert.deepEqual(ctxA1.chains, ['evm:1', 'evm:10', 'evm:31337'], `${tag}: chains deduplicated and lexicographically sorted`);
  assert.equal(Object.isFrozen(ctxA1.chains), true, `${tag}: chains frozen`);

  // Trust expiring at now + 60 (boundary <= now + 60) is NOT ready -> empties chains and trust scope!
  const ctxExpiring = trustedQrContext(svcA, makeTradeCtrl({ trust: { keyId: 'k1', sequence: 3, expiresAt: nowSec + 60 } }));
  assert.deepEqual(ctxExpiring.chains, [], `${tag}: trust expiresAt <= now+60 treated as not ready`);
  assert.equal(ctxExpiring.scope.endsWith('::'), true, `${tag}: expiring trust omits label/trust metadata`);

  // 2. captureQrFrame & createBrowserQrDecoder: readyState < 2, canvas zeroing, bitmap dimension/rotation match vs mismatch, bitmap.close(), AbortSignal & pixel zeroing
  const origDoc = globalThis.document;
  const origWorker = globalThis.Worker;
  const origCreateBitmap = globalThis.createImageBitmap;
  const createdCanvases = [];
  const createdElementTags = [];
  const createdWorkers = [];
  let nextBitmap = null;
  let lastDecodedPixels = null;

  try {
    globalThis.document = {
      createElement(name) {
        createdElementTags.push(name);
        const canvas = {
          width: 0,
          height: 0,
          getContext(kind) {
            if (kind !== '2d') return null;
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
    globalThis.createImageBitmap = async () => nextBitmap;
    globalThis.Worker = class extends MockDecodeWorker {
      constructor(_url, opts) {
        super();
        this.name = opts?.name;
        createdWorkers.push(this);
        this.onPost = (msg, _t, w) => queueMicrotask(() => w.emit('message', { id: msg.id, ok: true, text: `DECODED-${randHex(rng, 6)}` }));
      }
    };

    // captureQrFrame refuses readyState < 2 with CAMERA_UNAVAILABLE, succeeds on readyState >= 2 and zeroes canvas in finally
    assert.throws(() => captureQrFrame({ readyState: 1, videoWidth: 64, videoHeight: 64 }), err => err?.code === 'CAMERA_UNAVAILABLE', `${tag}: readyState < 2 -> CAMERA_UNAVAILABLE`);
    const frame = captureQrFrame({ readyState: 2, videoWidth: 64, videoHeight: 48 });
    assert.equal(frame.width, 64, `${tag}: captured width`);
    assert.equal(frame.height, 48, `${tag}: captured height`);
    assert.equal(createdCanvases.at(-1).width, 0, `${tag}: captureQrFrame zeroes canvas.width in finally`);
    assert.equal(createdCanvases.at(-1).height, 0, `${tag}: captureQrFrame zeroes canvas.height in finally`);

    const decoder = createBrowserQrDecoder();
    try {
      // Pre-aborted signal -> CANCELLED before decoding and still zeroes pixels in decodePixels!
      const aborted = new AbortController();
      aborted.abort();
      const preFrame = makeFrame(8, 8, 0xcc);
      assert.deepEqual(await decoder.decodePixels(preFrame, aborted.signal), { ok: false, code: 'CANCELLED' }, `${tag}: pre-aborted decodePixels -> CANCELLED`);
      assert.equal(preFrame.pixels.every(b => b === 0), true, `${tag}: decodePixels zeroes caller pixels in finally`);

      // Valid PNG with exact header dimensions AND 90-degree rotated bitmap dimensions both succeed and close bitmap + zero pixels
      const png16x8 = makeMinimalPng(16, 8);
      for (const [label, bw, bh] of [['exact', 16, 8], ['rotated-90', 8, 16]]) {
        let closed = 0;
        nextBitmap = { width: bw, height: bh, close() { closed++; } };
        const res = await decoder.decodeImage(png16x8, new AbortController().signal);
        assert.equal(res.ok, true, `${tag}: decodeImage ${label} ok`);
        assert.equal(closed, 1, `${tag}: decodeImage ${label} closed ImageBitmap`);
        assert.equal(createdWorkers.at(-1).name, 'public-qr-decoder', `${tag}: decoder Worker name pinned`);
        assert.equal(lastDecodedPixels.every(b => b === 0), true, `${tag}: decodeImage ${label} zeroed pixel buffer`);
      }
      assert.equal(createdElementTags.length > 0 && createdElementTags.every(n => n === 'canvas'), true, `${tag}: only canvas elements created`);

      // Dimension mismatch (bitmap 20x8 vs header 16x8) -> IMAGE_FORMAT + bitmap.close()!
      let mismatchClosed = 0;
      nextBitmap = { width: 20, height: 8, close() { mismatchClosed++; } };
      assert.deepEqual(
        await decoder.decodeImage(png16x8, new AbortController().signal),
        { ok: false, code: 'IMAGE_FORMAT' },
        `${tag}: bitmap/header dimension mismatch -> IMAGE_FORMAT`,
      );
      assert.equal(mismatchClosed, 1, `${tag}: mismatched ImageBitmap still closed in finally`);
    } finally {
      decoder.dispose();
    }
  } finally {
    if (origDoc === undefined) delete globalThis.document; else globalThis.document = origDoc;
    if (origWorker === undefined) delete globalThis.Worker; else globalThis.Worker = origWorker;
    if (origCreateBitmap === undefined) delete globalThis.createImageBitmap; else globalThis.createImageBitmap = origCreateBitmap;
  }
});

