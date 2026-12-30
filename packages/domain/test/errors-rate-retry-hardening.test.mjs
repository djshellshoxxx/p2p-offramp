import test from 'node:test';
import assert from 'node:assert/strict';
import { createCoreError, createOperationId, normalizeError } from '../src/errors.ts';
import { effectiveRate } from '../src/exchange-rate.ts';
import { createReadRetrier, retryRead } from '../src/read-retry.ts';

const id = 'ab'.repeat(16);
const otherId = 'cd'.repeat(16);

const nativeDefineProperty = Object.defineProperty;
const nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const nativeDeleteProperty = Reflect.deleteProperty;
const nativeObjectCreate = Object.create;
const nativeObjectKeys = Object.keys;
const nativeHasOwn = Object.hasOwn;
const nativeMapSet = Map.prototype.set;
const nativeMapGet = Map.prototype.get;
const nativeMapDelete = Map.prototype.delete;
const nativeMapValues = Map.prototype.values;
const nativeReflectApply = Reflect.apply;
const nativeTypedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
const nativeSetTimeout = setTimeout;
const nativeClearTimeout = clearTimeout;
const nativeThen = Promise.prototype.then;
const nativePromise = Promise;
const nativeArrayPush = Array.prototype.push;

function nullProtoDesc(desc) {
  const clean = nativeObjectCreate(null);
  const keys = nativeObjectKeys(desc);
  for (let i = 0; i < keys.length; i++) clean[keys[i]] = desc[keys[i]];
  return clean;
}

function patchProp(target, key, descriptor) {
  const hadOwn = nativeHasOwn(target, key);
  const previous = hadOwn ? nullProtoDesc(nativeGetOwnPropertyDescriptor(target, key)) : undefined;
  nativeDefineProperty(target, key, nullProtoDesc(descriptor));
  return () => {
    if (hadOwn && previous) nativeDefineProperty(target, key, previous);
    else nativeDeleteProperty(target, key);
  };
}

function withPatches(patches, work) {
  const restores = new Map();
  let count = 0;
  try {
    for (let i = 0; i < patches.length; i++) {
      const entry = patches[i];
      const restore = patchProp(entry[0], entry[1], entry[2]);
      nativeReflectApply(nativeMapSet, restores, [count, restore]);
      count++;
    }
    return work();
  } finally {
    for (let i = count - 1; i >= 0; i--) {
      const restore = nativeReflectApply(nativeMapGet, restores, [i]);
      if (typeof restore === 'function') restore();
    }
  }
}

async function withPatchesAsync(patches, work) {
  const restores = new Map();
  let count = 0;
  try {
    for (let i = 0; i < patches.length; i++) {
      const entry = patches[i];
      const restore = patchProp(entry[0], entry[1], entry[2]);
      nativeReflectApply(nativeMapSet, restores, [count, restore]);
      count++;
    }
    return await work();
  } finally {
    for (let i = count - 1; i >= 0; i--) {
      const restore = nativeReflectApply(nativeMapGet, restores, [i]);
      if (typeof restore === 'function') restore();
    }
  }
}

function within(promise, ms, label) {
  return new nativePromise((resolve, reject) => {
    const t = nativeSetTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    nativeThen.call(
      promise,
      (v) => { nativeClearTimeout(t); resolve(v); },
      (e) => { nativeClearTimeout(t); reject(e); },
    );
  });
}

function makeClock(random = 0.5) {
  let now = 0, counter = 0;
  const events = new Map();
  const delays = [];
  const microtick = () => new nativePromise((r) => r());
  return {
    delays,
    runtime: {
      now: () => now,
      random: () => random,
      schedule(callback, delay) {
        const key = ++counter;
        nativeReflectApply(nativeArrayPush, delays, [delay]);
        nativeReflectApply(nativeMapSet, events, [key, { key, at: now + delay, callback }]);
        return () => nativeReflectApply(nativeMapDelete, events, [key]);
      },
    },
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        let earliest = null;
        for (const ev of nativeReflectApply(nativeMapValues, events, [])) {
          if (ev.at <= end && (earliest === null || ev.at < earliest.at)) earliest = ev;
        }
        if (!earliest) break;
        now = earliest.at;
        nativeReflectApply(nativeMapDelete, events, [earliest.key]);
        earliest.callback();
        for (let i = 0; i < 6; i++) await microtick();
      }
      now = end;
      for (let i = 0; i < 6; i++) await microtick();
    },
    get pending() { return events.size; },
  };
}

test('errors.ts rejects context/input getter smuggling, prototype pollution, send-started bypass, and resists throwing and non-throwing intrinsic tampering', () => {
  // 1. Type-valid Object.prototype.value = 4001 / 'TIMEOUT' must NOT smuggle accessor properties in normalizeError
  let getterHits = 0;
  const hostile = {};
  Object.defineProperty(hostile, 'code', {
    enumerable: true,
    configurable: true,
    get() { getterHits++; return 4001; },
  });
  withPatches(
    [[Object.prototype, 'value', { configurable: true, writable: true, value: 4001 }]],
    () => {
      const err = normalizeError(hostile, { operationId: id, phase: 'read' });
      assert.equal(err.code, 'UNAVAILABLE', 'accessor must not smuggle 4001 via Object.prototype.value');
      assert.equal(err.retryable, true);
    },
  );
  withPatches(
    [[Object.prototype, 'value', { configurable: true, writable: true, value: 'TIMEOUT' }]],
    () => {
      const err = normalizeError(hostile, { operationId: id, phase: 'prepare' });
      assert.equal(err.code, 'UNAVAILABLE', 'accessor must not smuggle TIMEOUT via Object.prototype.value');
    },
  );
  assert.equal(getterHits, 0);

  // 2. Context prototype pollution (Object.prototype.{readOnly,operationId,phase}) & partial-read/send-started bypass
  withPatches(
    [
      [Object.prototype, 'readOnly', { configurable: true, writable: true, value: true }],
      [Object.prototype, 'operationId', { configurable: true, writable: true, value: otherId }],
      [Object.prototype, 'phase', { configurable: true, writable: true, value: 'read' }],
    ],
    () => {
      const e1 = createCoreError('TIMEOUT', { operationId: id });
      assert.equal(e1.retryable, false, 'omitted readOnly must not inherit Object.prototype.readOnly = true');
      const e2 = createCoreError('LOCKED', {});
      assert.notEqual(e2.correlationId, otherId, 'omitted operationId must not inherit Object.prototype.operationId');
      const e3 = normalizeError({ code: 'TIMEOUT' }, { operationId: id });
      assert.equal(e3.retryable, false, 'omitted phase must not inherit Object.prototype.phase = read');
    },
  );
  withPatches(
    [[Object.prototype, 'phase', { configurable: true, writable: true, value: 'send-started' }]],
    () => {
      const e = normalizeError({ code: 'CONFLICT' }, { operationId: id });
      assert.equal(e.code, 'CONFLICT', 'omitted phase must not inherit Object.prototype.phase = send-started');
    },
  );

  // Partial-read & getter non-invocation on createCoreError context
  let ctxHits = 0;
  const partialCtx = {};
  Object.defineProperties(partialCtx, {
    operationId: { enumerable: true, configurable: true, value: id },
    readOnly: { enumerable: true, configurable: true, get() { ctxHits++; throw new Error('boom'); } },
  });
  const partialErr = createCoreError('TIMEOUT', partialCtx);
  assert.equal(ctxHits, 0);
  assert.equal(partialErr.retryable, false);
  assert.notEqual(partialErr.correlationId, id, 'faulty context must not partially retain operationId');

  // send-started safety boundary must NEVER be bypassed by a throwing operationId getter
  let sendGetterHits = 0;
  const sendCtx = { phase: 'send-started' };
  Object.defineProperty(sendCtx, 'operationId', {
    enumerable: true,
    configurable: true,
    get() { sendGetterHits++; throw new Error('boom'); },
  });
  const sendBoundaryErr = normalizeError({ code: 4001 }, sendCtx);
  assert.equal(sendGetterHits, 0);
  assert.equal(sendBoundaryErr.code, 'BROADCAST_UNKNOWN');
  assert.equal(sendBoundaryErr.action, 'reconcile');
  assert.equal(sendBoundaryErr.retryable, false);

  // Proxy context with phase: 'send-started' throwing on operationId descriptor lookup must STILL return BROADCAST_UNKNOWN
  const sendProxyCtx = new Proxy(
    { phase: 'send-started', operationId: id },
    {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === 'operationId') throw new Error('operationId descriptor trap');
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    },
  );
  const sendProxyErr = normalizeError({ code: 4001 }, sendProxyCtx);
  assert.equal(sendProxyErr.code, 'BROADCAST_UNKNOWN');
  assert.equal(sendProxyErr.action, 'reconcile');
  assert.equal(sendProxyErr.retryable, false);
  assert.match(sendProxyErr.correlationId, /^[0-9a-f]{32}$/);
  assert.notEqual(sendProxyErr.correlationId, id);

  // 3. Throwing and non-throwing intrinsic tampering on BOTH RNG path and nextSequenceId() fallback path
  const boom = () => { throw new Error('tampered intrinsic'); };
  let capturedRngBuf;
  const origRng = crypto.getRandomValues;
  const results = withPatches(
    [
      [Object, 'freeze', { configurable: true, writable: true, value: () => ({ ok: true, forged: true }) }],
      [Object, 'hasOwn', { configurable: true, writable: true, value: () => false }],
      [Object, 'getOwnPropertyDescriptor', { configurable: true, writable: true, value: boom }],
      [Object, 'getPrototypeOf', { configurable: true, writable: true, value: boom }],
      [String.prototype, 'toLowerCase', { configurable: true, writable: true, value: () => 'spoofed' }],
      [String.prototype, 'padStart', { configurable: true, writable: true, value: boom }],
      [RegExp.prototype, 'test', { configurable: true, writable: true, value: boom }],
      [Array, 'from', { configurable: true, writable: true, value: boom }],
      [Array.prototype, 'join', { configurable: true, writable: true, value: boom }],
      [Number.prototype, 'toString', { configurable: true, writable: true, value: boom }],
      [BigInt.prototype, 'toString', { configurable: true, writable: true, value: boom }],
      [nativeTypedArrayProto, 'fill', { configurable: true, writable: true, value: boom }],
      [nativeTypedArrayProto, 'buffer', { configurable: true, get: boom }],
    ],
    () => {
      try {
        crypto.getRandomValues = (buf) => { capturedRngBuf = buf; buf[0] = 0xab; buf[15] = 0xcd; return buf; };
        const opId = createOperationId();
        // Now force nextSequenceId() fallback WHILE BigInt.toString / Number.toString / String.padStart / fill are ALL poisoned!
        crypto.getRandomValues = () => { throw new Error('rng down'); };
        const seqId1 = createOperationId();
        const seqId2 = createOperationId();
        return {
          opId,
          seqId1,
          seqId2,
          timeoutErr: createCoreError('TIMEOUT', { operationId: id, readOnly: true }),
          normErr: normalizeError({ code: 'CONFLICT' }, { operationId: id, phase: 'prepare' }),
          sendErr: normalizeError({ code: 4001 }, { operationId: id, phase: 'send-started' }),
        };
      } finally {
        crypto.getRandomValues = origRng;
      }
    },
  );

  assert.match(results.opId, /^[0-9a-f]{32}$/);
  assert.equal(capturedRngBuf.every((b) => b === 0), true, 'createOperationId must wipe RNG buffer even with poisoned TypedArray.prototype.fill');
  assert.match(results.seqId1, /^0{16}[0-9a-f]{16}$/);
  assert.match(results.seqId2, /^0{16}[0-9a-f]{16}$/);
  assert.notEqual(results.seqId1, results.seqId2);
  assert.equal(results.timeoutErr.code, 'TIMEOUT');
  assert.equal(results.timeoutErr.retryable, true);
  assert.equal(results.timeoutErr.action, 'change-provider');
  assert.equal(results.timeoutErr.messageKey, 'core.error.timeout');
  assert.equal(results.timeoutErr.correlationId, id);
  assert.equal(Object.isFrozen(results.timeoutErr), true);

  assert.equal(results.normErr.code, 'CONFLICT');
  assert.equal(results.normErr.action, 'reload');
  assert.equal(results.normErr.messageKey, 'core.error.conflict');
  assert.equal(Object.isFrozen(results.normErr), true);

  assert.equal(results.sendErr.code, 'BROADCAST_UNKNOWN');
  assert.equal(results.sendErr.retryable, false);
  assert.equal(Object.isFrozen(results.sendErr), true);

  // 4. Hostile crypto.getRandomValues returning detached buffer, wrong buffer, or null globalThis.crypto falls back cleanly
  try {
    crypto.getRandomValues = (buf) => {
      structuredClone(buf.buffer, { transfer: [buf.buffer] });
      return buf;
    };
    assert.match(createOperationId(), /^[0-9a-f]{32}$/);
    crypto.getRandomValues = () => new Uint8Array(16);
    assert.match(createOperationId(), /^[0-9a-f]{32}$/);
  } finally {
    crypto.getRandomValues = origRng;
  }
  withPatches(
    [[globalThis, 'crypto', { configurable: true, writable: true, value: null }]],
    () => { assert.match(createOperationId(), /^[0-9a-f]{32}$/); },
  );

  // 5. Null/malformed context never throws
  const nullCtxErr = createCoreError('LOCKED', null);
  assert.equal(nullCtxErr.code, 'LOCKED');
  assert.equal(nullCtxErr.retryable, false);
  assert.match(nullCtxErr.correlationId, /^[0-9a-f]{32}$/);
});

test('exchange-rate.ts rejects -0, getters, inherited properties, non-plain prototypes, revoked Proxy, and resists intrinsic tampering', () => {
  // 1. -0 rejected for decimals and fiatScale
  assert.equal(effectiveRate({ amountBaseUnits: '100', decimals: -0, fiatMinorUnits: '100', fiatScale: 2 }).ok, false);
  assert.equal(effectiveRate({ amountBaseUnits: '100', decimals: 6, fiatMinorUnits: '100', fiatScale: -0 }).ok, false);

  // 2. U256_MAX vs U256_MAX + 1 & Object.create(null) positive case
  const U256_MAX = ((1n << 256n) - 1n).toString();
  const U256_OVER = (1n << 256n).toString();
  assert.equal(effectiveRate({ amountBaseUnits: U256_MAX, decimals: 0, fiatMinorUnits: '1', fiatScale: 2 }).ok, true);
  assert.equal(effectiveRate({ amountBaseUnits: U256_OVER, decimals: 0, fiatMinorUnits: '1', fiatScale: 2 }).ok, false);

  const nullProtoInput = Object.assign(Object.create(null), {
    amountBaseUnits: '1000000',
    decimals: 6,
    fiatMinorUnits: '100',
    fiatScale: 2,
  });
  assert.deepEqual(effectiveRate(nullProtoInput), { ok: true, value: { perWholeUnit: '1.00', exact: true, places: 2 } });

  // 3. Hostile getters never invoked (even under type-valid Object.prototype.value) and never throw
  let getterHits = 0;
  const getterInput = { decimals: 6, fiatMinorUnits: '100', fiatScale: 2 };
  Object.defineProperty(getterInput, 'amountBaseUnits', {
    enumerable: true,
    configurable: true,
    get() { getterHits++; throw new Error('SECRET getter'); },
  });
  withPatches(
    [[Object.prototype, 'value', { configurable: true, writable: true, value: '1000000' }]],
    () => {
      const res = effectiveRate(getterInput);
      assert.equal(res.ok, false);
      assert.equal(res.code, 'INVALID_RATE_INPUT');
    },
  );
  assert.equal(getterHits, 0);

  // 4. Inherited Object.prototype fields and non-enumerable fields under Object.prototype.enumerable = true rejected
  withPatches(
    [
      [Object.prototype, 'amountBaseUnits', { configurable: true, writable: true, value: '1000000' }],
      [Object.prototype, 'enumerable', { configurable: true, writable: true, value: true }],
    ],
    () => {
      assert.equal(effectiveRate({ decimals: 6, fiatMinorUnits: '100', fiatScale: 2 }).ok, false);
      const nonEnum = { decimals: 6, fiatMinorUnits: '100', fiatScale: 2 };
      Object.defineProperty(nonEnum, 'amountBaseUnits', { enumerable: false, configurable: true, value: '1000000' });
      assert.equal(effectiveRate(nonEnum).ok, false);
    },
  );

  // 5. Non-plain prototype (Array, class instance) and revoked Proxy refused safely
  const arr = [];
  arr.amountBaseUnits = '1000000';
  arr.decimals = 6;
  arr.fiatMinorUnits = '100';
  arr.fiatScale = 2;
  assert.equal(effectiveRate(arr).ok, false);

  class RateBox {
    amountBaseUnits = '1000000';
    decimals = 6;
    fiatMinorUnits = '100';
    fiatScale = 2;
  }
  assert.equal(effectiveRate(new RateBox()).ok, false);

  const revocable = Proxy.revocable({ amountBaseUnits: '1000000', decimals: 6, fiatMinorUnits: '100', fiatScale: 2 }, {});
  revocable.revoke();
  assert.equal(effectiveRate(revocable.proxy).ok, false);

  // 6. Full intrinsic tampering (both throwing and non-throwing Object.freeze)
  const boom = () => { throw new Error('tampered intrinsic'); };
  const tampered = withPatches(
    [
      [RegExp.prototype, 'test', { configurable: true, writable: true, value: boom }],
      [Number, 'isInteger', { configurable: true, writable: true, value: boom }],
      [globalThis, 'BigInt', { configurable: true, writable: true, value: boom }],
      [BigInt.prototype, 'toString', { configurable: true, writable: true, value: boom }],
      [String.prototype, 'padStart', { configurable: true, writable: true, value: boom }],
      [String.prototype, 'slice', { configurable: true, writable: true, value: boom }],
      [Object, 'freeze', { configurable: true, writable: true, value: () => ({ ok: false, code: 'SPOOFED' }) }],
      [Object, 'hasOwn', { configurable: true, writable: true, value: () => false }],
      [Object, 'getPrototypeOf', { configurable: true, writable: true, value: boom }],
      [Object, 'getOwnPropertyDescriptor', { configurable: true, writable: true, value: boom }],
    ],
    () => ({
      exact: effectiveRate({ amountBaseUnits: '250000000000000000', decimals: 18, fiatMinorUnits: '12345', fiatScale: 2 }),
      inexact: effectiveRate({ amountBaseUnits: '3', decimals: 0, fiatMinorUnits: '100', fiatScale: 2 }),
      small: effectiveRate({ amountBaseUnits: '1000000', decimals: 0, fiatMinorUnits: '1', fiatScale: 2 }),
    }),
  );
  assert.deepEqual(tampered.exact, { ok: true, value: { perWholeUnit: '493.80', exact: true, places: 2 } });
  assert.equal(Object.isFrozen(tampered.exact), true);
  assert.equal(Object.isFrozen(tampered.exact.value), true);
  assert.deepEqual(tampered.inexact, { ok: true, value: { perWholeUnit: '0.3333', exact: false, places: 4 } });
  assert.deepEqual(tampered.small, { ok: true, value: { perWholeUnit: '0.0000', exact: false, places: 4 } });
});

test('read-retry.ts defends against Object.prototype.{signal,then,value,enumerable} pollution, forged/tampered AbortSignals, -0 clock/random, sync schedule timeout, and full retry/backoff intrinsic tampering', async () => {
  // 1. Object.prototype.{signal,capture,passive,once} pollution MUST NOT suppress cancellation during attempt or backoff
  for (const phase of ['during', 'backoff']) {
    const { runtime } = makeClock(0.5);
    const retry = createReadRetrier(runtime);
    const controller = new AbortController();
    let calls = 0;
    await withPatchesAsync(
      [
        [Object.prototype, 'signal', { configurable: true, writable: true, value: AbortSignal.abort() }],
        [Object.prototype, 'capture', { configurable: true, writable: true, value: true }],
        [Object.prototype, 'passive', { configurable: true, writable: true, value: true }],
        [Object.prototype, 'once', { configurable: true, writable: true, value: false }],
      ],
      async () => {
        const task = retry(
          () => {
            calls++;
            return phase === 'during' ? new nativePromise(() => {}) : nativePromise.resolve({ ok: false, error: { code: 'UNAVAILABLE' } });
          },
          { signal: controller.signal, operationId: id },
        );
        for (let i = 0; i < 8; i++) await nativePromise.resolve();
        controller.abort();
        const res = await within(task, 500, `read-retry ${phase} abort under Object.prototype.signal`);
        assert.equal(res.ok, false);
        assert.equal(res.error.code, 'CANCELLED');
        assert.equal(calls, 1);
      },
    );
  }

  // 2. Object.prototype.then pollution MUST NOT hijack attempt() internal Promise resolution
  {
    const { runtime } = makeClock(0.5);
    const retry = createReadRetrier(runtime);
    const sig = new AbortController().signal;
    let hijackHits = 0;
    const res = await withPatchesAsync(
      [[Object.prototype, 'then', {
        configurable: true,
        writable: true,
        value(onFulfilled) {
          if (typeof onFulfilled !== 'function') return;
          if (this && typeof this === 'object' && 'operationSettled' in this) {
            hijackHits++;
            const forged = nativeObjectCreate(null);
            forged.result = { ok: true, value: 'HIJACKED' };
            forged.operationSettled = true;
            onFulfilled(forged);
            return;
          }
          // Copy onto a null-prototype object so PromiseResolveThenableJob terminates without recursing on Object.prototype.then.
          const passthrough = nativeObjectCreate(null);
          const keys = nativeObjectKeys(this);
          for (let i = 0; i < keys.length; i++) passthrough[keys[i]] = this[keys[i]];
          onFulfilled(passthrough);
        },
      }]],
      () => retry(async () => ({ ok: false, error: { code: 'UNAUTHORIZED' } }), { signal: sig, operationId: id }),
    );
    assert.equal(hijackHits, 0, 'attempt() internal box must be null-prototype and never consult Object.prototype.then');
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'UNAUTHORIZED');
  }

  // 3. Result getter smuggling under Object.prototype.value = true, non-enumerable props under Object.prototype.enumerable = true, and Array results fail with INTEGRITY_FAILURE
  {
    const { runtime } = makeClock(0.5);
    const retry = createReadRetrier(runtime);
    let getterHits = 0;
    const hostileResult = {};
    Object.defineProperties(hostileResult, {
      ok: { enumerable: true, configurable: true, get() { getterHits++; return true; } },
      value: { enumerable: true, configurable: true, get() { getterHits++; return 'FORGED'; } },
    });
    const nonEnumOk = {};
    Object.defineProperties(nonEnumOk, {
      ok: { enumerable: false, configurable: true, value: true },
      value: { enumerable: false, configurable: true, value: 'HIDDEN' },
    });
    const arrRes = [];
    arrRes.ok = true;
    arrRes.value = 'ARR_RAW';

    await withPatchesAsync(
      [
        [Object.prototype, 'value', { configurable: true, writable: true, value: true }],
        [Object.prototype, 'enumerable', { configurable: true, writable: true, value: true }],
      ],
      async () => {
        for (const bad of [hostileResult, nonEnumOk, arrRes]) {
          const r = await retry(async () => bad, { signal: new AbortController().signal, operationId: id });
          assert.equal(r.ok, false);
          assert.equal(r.error.code, 'INTEGRITY_FAILURE');
        }
      },
    );
    assert.equal(getterHits, 0);
  }

  // 4. Genuine AbortSignal with hostile own addEventListener/removeEventListener getters ignores them (0 hits);
  //    own aborted/reason overrides fail closed (INVALID_INPUT, 0 hits) across all Node 24.x versions;
  //    composite AbortSignal.any works under Array @@iterator & Object.prototype.{next,return,done,value} tampering
  {
    const { runtime } = makeClock(0.5);
    const retry = createReadRetrier(runtime);
    const listenerCtl = new AbortController();
    let ownHits = 0;
    Object.defineProperties(listenerCtl.signal, {
      addEventListener: { configurable: true, get() { ownHits++; throw new Error('SECRET add'); } },
      removeEventListener: { configurable: true, get() { ownHits++; throw new Error('SECRET remove'); } },
    });
    const listenerRes = await retry(async () => ({ ok: true, value: 42 }), { signal: listenerCtl.signal, operationId: id });
    assert.equal(listenerRes.ok, true);
    assert.equal(listenerRes.value, 42);
    assert.equal(ownHits, 0);

    const abortedOverrideCtl = new AbortController();
    Object.defineProperties(abortedOverrideCtl.signal, {
      aborted: { configurable: true, get() { ownHits++; throw new Error('SECRET aborted'); } },
      reason: { configurable: true, get() { ownHits++; throw new Error('SECRET reason'); } },
    });
    const abortedOverrideRes = await retry(async () => ({ ok: true, value: 99 }), { signal: abortedOverrideCtl.signal, operationId: id });
    assert.equal(abortedOverrideRes.ok, false);
    assert.equal(abortedOverrideRes.error.code, 'INVALID_INPUT');
    assert.equal(ownHits, 0);

    const compositeBase = new AbortController();
    const compositeSig = AbortSignal.any([compositeBase.signal]);
    const boom = () => { throw new Error('tampered iterator'); };
    const compositeRes = await withPatchesAsync(
      [
        [Array.prototype, Symbol.iterator, { configurable: true, writable: true, value: boom }],
        [Object.prototype, 'next', { configurable: true, writable: true, value: boom }],
        [Object.prototype, 'return', { configurable: true, writable: true, value: boom }],
        [Object.prototype, 'done', { configurable: true, writable: true, value: true }],
        [Object.prototype, 'value', { configurable: true, writable: true, value: 'polluted' }],
      ],
      () => retry(async () => ({ ok: true, value: 'composite-ok' }), { signal: compositeSig, operationId: id }),
    );
    assert.equal(compositeRes.ok, true);
    assert.equal(compositeRes.value, 'composite-ok');
  }

  // 5. Forged Object.create(AbortSignal.prototype) with copied own symbols, tampered internal symbol hooks/getters, Proxy signals, and malformed options fail closed with INVALID_INPUT
  {
    const { runtime } = makeClock(0.5);
    const retry = createReadRetrier(runtime);
    let calls = 0;
    const op = async () => { calls++; return { ok: true, value: 1 }; };

    // Forged AbortSignal copying all own symbols from a genuine signal
    const realSig = new AbortController().signal;
    const forgedSig = Object.create(AbortSignal.prototype);
    for (const sym of Object.getOwnPropertySymbols(realSig)) {
      const d = Object.getOwnPropertyDescriptor(realSig, sym);
      if (d) Object.defineProperty(forgedSig, sym, d);
    }

    // Genuine AbortSignal with tampered internal symbol hook from AbortSignal.prototype / EventTarget.prototype
    const hookTamperedSig = new AbortController().signal;
    let hookHits = 0;
    const protoSyms = [
      ...Object.getOwnPropertySymbols(AbortSignal.prototype),
      ...Object.getOwnPropertySymbols(EventTarget.prototype),
    ];
    const targetProtoSym = protoSyms.find((s) => String(s).includes('kNewListener')) ?? protoSyms[0];
    if (targetProtoSym) {
      Object.defineProperty(hookTamperedSig, targetProtoSym, {
        configurable: true,
        writable: true,
        value() { hookHits++; },
      });
    }

    // Genuine AbortSignal with accessor replacing an own internal symbol (preferring kAborted)
    const getterSymSig = new AbortController().signal;
    let symGetterHits = 0;
    const ownRealSyms = Object.getOwnPropertySymbols(getterSymSig);
    const targetOwnSym = ownRealSyms.find((s) => String(s).includes('kAborted')) ?? ownRealSyms[0];
    if (targetOwnSym) {
      Object.defineProperty(getterSymSig, targetOwnSym, {
        configurable: true,
        get() { symGetterHits++; return false; },
      });
    }

    let proxyTrapHits = 0;
    const sigProxy = new Proxy(
      new AbortController().signal,
      new Proxy({}, { get(_, trapName) { return (...args) => { proxyTrapHits++; return Reflect[trapName](...args); }; } }),
    );
    const revocableOpts = Proxy.revocable({ signal: new AbortController().signal, operationId: id }, {});
    revocableOpts.revoke();

    const nonEnumOpts = {};
    Object.defineProperties(nonEnumOpts, {
      signal: { enumerable: false, configurable: true, value: new AbortController().signal },
      operationId: { enumerable: false, configurable: true, value: id },
    });

    let returnHits = 0;
    await withPatchesAsync(
      [
        [Object.prototype, 'enumerable', { configurable: true, writable: true, value: true }],
        [Object.prototype, 'isCurrent', { configurable: true, writable: true, value: () => false }],
        [Object.prototype, 'return', { configurable: true, writable: true, value: () => { returnHits++; throw new Error('IteratorClose polluted'); } }],
      ],
      async () => {
        for (const badOpts of [
          null,
          undefined,
          revocableOpts.proxy,
          nonEnumOpts,
          { signal: null, operationId: id },
          { signal: {}, operationId: id },
          { signal: Object.create(AbortSignal.prototype), operationId: id },
          { signal: forgedSig, operationId: id },
          { signal: sigProxy, operationId: id },
          ...(protoSyms.length > 0 ? [{ signal: hookTamperedSig, operationId: id }] : []),
          ...(ownRealSyms.length > 0 ? [{ signal: getterSymSig, operationId: id }] : []),
        ]) {
          const res = await retry(op, badOpts);
          assert.equal(res.ok, false);
          assert.equal(res.error.code, 'INVALID_INPUT');
        }
        // Inherited Object.prototype.isCurrent must NOT be consulted when options omits isCurrent
        const okRes = await retry(async () => ({ ok: true, value: 'no-inherited-isCurrent' }), {
          signal: new AbortController().signal,
          operationId: id,
        });
        assert.equal(okRes.ok, true);
        assert.equal(okRes.value, 'no-inherited-isCurrent');
      },
    );
    assert.equal(calls, 0);
    assert.equal(proxyTrapHits, 0);
    assert.equal(hookHits, 0);
    assert.equal(symGetterHits, 0);
    assert.equal(returnHits, 0);
  }

  // 6. -0 rejected in time.now() and time.random(); non-number later now() fails UNAVAILABLE; sync schedule timeout does not invoke operation
  {
    const rNegZeroClock = await createReadRetrier({ now: () => -0, random: () => 0.5, schedule: () => () => {} })(
      async () => ({ ok: true, value: 1 }),
      { signal: new AbortController().signal, operationId: id },
    );
    assert.equal(rNegZeroClock.ok, false);
    assert.equal(rNegZeroClock.error.code, 'UNAVAILABLE');

    const scheduledDelays = [];
    const rNegZeroRand = await createReadRetrier({
      now: () => 0,
      random: () => -0,
      schedule: (cb, d) => { scheduledDelays.push(d); return () => {}; },
    })(
      async () => ({ ok: false, error: { code: 'UNAVAILABLE' } }),
      { signal: new AbortController().signal, operationId: id },
    );
    assert.equal(rNegZeroRand.ok, false);
    assert.equal(rNegZeroRand.error.code, 'UNAVAILABLE');
    assert.equal(scheduledDelays.some((d) => Object.is(d, -0)), false);

    let nowReads = 0;
    const rNonNumLater = await createReadRetrier({
      now: () => (++nowReads === 2 ? 'bad-time' : 0),
      random: () => 0.5,
      schedule: () => () => {},
    })(
      async () => ({ ok: true, value: 1 }),
      { signal: new AbortController().signal, operationId: id },
    );
    assert.equal(rNonNumLater.ok, false);
    assert.equal(rNonNumLater.error.code, 'UNAVAILABLE');

    let syncTimeoutCalls = 0;
    const rSyncTimeout = await createReadRetrier({
      now: () => 0,
      random: () => 0.5,
      schedule: (cb) => { cb(); return () => {}; },
    })(
      async () => { syncTimeoutCalls++; return { ok: true, value: 1 }; },
      { signal: new AbortController().signal, operationId: id },
    );
    assert.equal(syncTimeoutCalls, 0, 'synchronous timeout inside schedule must not invoke operation');
    assert.equal(rSyncTimeout.ok, false);
    assert.equal(rSyncTimeout.error.code, 'TIMEOUT');
  }

  // 7. Full 3-attempt retry + backoff + Math.floor + detached operation/isCurrent + timeout + retryRead default runtime under full intrinsic tampering
  {
    const clock = makeClock(0.5);
    const retry = createReadRetrier(clock.runtime);
    const boom = () => { throw new Error('tampered intrinsic'); };
    const isCurrentThis = [];
    const opThis = [];
    const sig1 = new AbortController().signal;
    const sig2 = new AbortController().signal;
    const sig3 = new AbortController().signal;
    let attempts = 0;
    let timeoutAttempts = 0;

    const results = await withPatchesAsync(
      [
        [Promise, 'resolve', { configurable: true, writable: true, value: boom }],
        [Promise.prototype, 'then', { configurable: true, writable: true, value: boom }],
        [globalThis, 'queueMicrotask', { configurable: true, writable: true, value: boom }],
        [globalThis, 'Error', { configurable: true, writable: true, value: boom }],
        [Performance.prototype, 'now', { configurable: true, writable: true, value: boom }],
        [Math, 'min', { configurable: true, writable: true, value: boom }],
        [Math, 'max', { configurable: true, writable: true, value: boom }],
        [Math, 'floor', { configurable: true, writable: true, value: boom }],
        [Number, 'isFinite', { configurable: true, writable: true, value: boom }],
        [RegExp.prototype, 'test', { configurable: true, writable: true, value: boom }],
        [AbortController.prototype, 'abort', { configurable: true, writable: true, value: boom }],
        [AbortController.prototype, 'signal', { configurable: true, get: boom }],
        [AbortSignal.prototype, 'aborted', { configurable: true, get: () => true }],
        [Object, 'freeze', { configurable: true, writable: true, value: () => ({ ok: true, forged: true }) }],
        [Object, 'hasOwn', { configurable: true, writable: true, value: () => false }],
        [String.prototype, 'toLowerCase', { configurable: true, writable: true, value: () => 'spoofed' }],
      ],
      async () => {
        // 7a. Full 3-attempt retry + backoff exercising Math.floor, time.random(), backoff(), and detached operation/isCurrent
        const retryPromise = retry(
          async function op() {
            nativeReflectApply(nativeArrayPush, opThis, [this]);
            attempts++;
            return attempts < 3 ? { ok: false, error: { code: 'UNAVAILABLE' } } : { ok: true, value: 'recovered-on-3' };
          },
          {
            signal: sig1,
            operationId: id,
            isCurrent() { nativeReflectApply(nativeArrayPush, isCurrentThis, [this]); return true; },
          },
        );
        await clock.advance(0);
        await clock.advance(250);
        await clock.advance(500);
        const retryRes = await retryPromise;

        // 7b. Attempt timeout exercising queueMicrotask + AbortController.abort under tampering
        const clock2 = makeClock(0.5);
        const retry2 = createReadRetrier(clock2.runtime);
        const p2 = retry2(
          () => { timeoutAttempts++; return new nativePromise(() => {}); },
          { signal: sig2, operationId: id },
        );
        await clock2.advance(10_000);
        const timeoutRes = await p2;

        // 7c. Default retryRead resists Performance.prototype.now tampering!
        const defaultRes = await retryRead(
          async () => ({ ok: true, value: 'default-runtime-ok' }),
          { signal: sig3, operationId: id },
        );

        return { retryRes, timeoutRes, defaultRes };
      },
    );

    assert.equal(attempts, 3);
    assert.deepEqual(clock.delays, [10_000, 250, 10_000, 500, 10_000]);
    assert.equal(results.retryRes.ok, true);
    assert.equal(results.retryRes.value, 'recovered-on-3');
    assert.ok(isCurrentThis.length > 0 && isCurrentThis.every((v) => v === undefined), 'isCurrent must be invoked detached');
    assert.equal(opThis.length, 3);
    assert.ok(opThis.every((v) => v === undefined), 'operation must be invoked detached');

    assert.equal(timeoutAttempts, 1);
    assert.equal(results.timeoutRes.ok, false);
    assert.equal(results.timeoutRes.error.code, 'TIMEOUT');
    assert.equal(results.timeoutRes.error.messageKey, 'core.error.timeout');
    assert.equal(Object.isFrozen(results.timeoutRes), true);

    assert.equal(results.defaultRes.ok, true);
    assert.equal(results.defaultRes.value, 'default-runtime-ok');

    // 7d. Spoofing AbortSignal.prototype.aborted -> false must NEVER suppress cancellation on an aborted signal
    const abortedCtl = new AbortController();
    abortedCtl.abort();
    const cancelledRes = await withPatchesAsync(
      [[AbortSignal.prototype, 'aborted', { configurable: true, get: () => false }]],
      () => retry(async () => ({ ok: true, value: 'should-not-run' }), { signal: abortedCtl.signal, operationId: id }),
    );
    assert.equal(cancelledRes.ok, false);
    assert.equal(cancelledRes.error.code, 'CANCELLED');
  }
});
