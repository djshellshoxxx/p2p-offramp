import test from 'node:test';
import assert from 'node:assert/strict';
import { G29_BUDGET, parseBudget } from '../src/budget.ts';
import { copyJobBytes, parseWorkerCommand, parseWorkerReply } from '../src/protocol.ts';
import { createProofJobs } from '../src/provider-boundary.ts';
import { encodeBase64url } from '../../schemas/index.ts';

const jobId = encodeBase64url(new Uint8Array(32).fill(17));
const identity = Object.freeze({ v: 1, jobId, generation: 3 });

const nativeDefineProperty = Object.defineProperty;
const nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const nativeDeleteProperty = Reflect.deleteProperty;
const nativeObjectCreate = Object.create;
const nativeObjectKeys = Object.keys;
const nativeHasOwn = Object.hasOwn;
const nativeMapSet = Map.prototype.set;
const nativeMapGet = Map.prototype.get;
const nativeReflectApply = Reflect.apply;
const nativeTypedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);

const EXPECTED_ACTIONS = Object.freeze({
  INVALID_INPUT: 'edit-input',
  UNSUPPORTED_VERSION: 'export',
  UNSUPPORTED_PROVIDER: 'change-provider',
  LIMIT_EXCEEDED: 'none',
});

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

const expectOk = (r) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.value;
};

const expectFail = (r, code) => {
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.error.code, code);
  assert.equal(r.error.retryable, code === 'TIMEOUT' || code === 'UNAVAILABLE');
  if (Object.hasOwn(EXPECTED_ACTIONS, code)) {
    assert.equal(r.error.action, EXPECTED_ACTIONS[code]);
  }
  assert.equal(r.error.messageKey, `core.error.${code.toLowerCase()}`);
  assert.match(r.error.correlationId, /^[0-9a-f]{32}$/);
  assert.equal(Object.isFrozen(r), true);
  assert.equal(Object.isFrozen(r.error), true);
};

test('protocol.ts copyJobBytes rejects prototype-spoofed TypedArrays/DataView/SharedArrayBuffer, shrunk ResizableArrayBuffer OOB views, subclasses, live/revoked Proxy, and -0 maximum', () => {
  // Prototype-spoofed Int8Array / Uint16Array / Float64Array / Uint8ClampedArray / DataView
  const fakeInt8 = new Int8Array([1, 2, 3, 4]);
  Object.setPrototypeOf(fakeInt8, Uint8Array.prototype);
  expectFail(copyJobBytes(fakeInt8, 8), 'INVALID_INPUT');

  const fakeU16 = new Uint16Array([0x0102, 0x0304]);
  Object.setPrototypeOf(fakeU16, Uint8Array.prototype);
  expectFail(copyJobBytes(fakeU16, 8), 'INVALID_INPUT');

  const fakeF64 = new Float64Array([1.5]);
  Object.setPrototypeOf(fakeF64, Uint8Array.prototype);
  expectFail(copyJobBytes(fakeF64, 8), 'INVALID_INPUT');

  const fakeClamped = new Uint8ClampedArray([1, 2, 3]);
  Object.setPrototypeOf(fakeClamped, Uint8Array.prototype);
  expectFail(copyJobBytes(fakeClamped, 8), 'INVALID_INPUT');

  const fakeDataView = new DataView(new ArrayBuffer(4));
  Object.setPrototypeOf(fakeDataView, Uint8Array.prototype);
  expectFail(copyJobBytes(fakeDataView, 8), 'INVALID_INPUT');

  // Prototype-spoofed SharedArrayBuffer
  const sab = new SharedArrayBuffer(4);
  new Uint8Array(sab).set([1, 2, 3, 4]);
  const sabView = new Uint8Array(sab);
  Object.setPrototypeOf(sab, ArrayBuffer.prototype);
  expectFail(copyJobBytes(sabView, 8), 'INVALID_INPUT');

  // ArrayBuffer subclass
  class SubAB extends ArrayBuffer {}
  const subAbView = new Uint8Array(new SubAB(4));
  expectFail(copyJobBytes(subAbView, 8), 'INVALID_INPUT');

  // Uint8Array subclass
  class SubU8 extends Uint8Array {}
  expectFail(copyJobBytes(new SubU8([1, 2, 3]), 8), 'INVALID_INPUT');

  // 0-byte detached ArrayBuffer
  const emptyDetachedAb = new ArrayBuffer(0);
  const emptyDetachedView = new Uint8Array(emptyDetachedAb);
  structuredClone(emptyDetachedAb, { transfer: [emptyDetachedAb] });
  expectFail(copyJobBytes(emptyDetachedView, 8), 'INVALID_INPUT');

  // Out-of-bounds view over shrunk ES2024 Resizable ArrayBuffer must be rejected as INVALID_INPUT (not copied as 0 bytes)
  const rab = new ArrayBuffer(8, { maxByteLength: 16 });
  const oobView = new Uint8Array(rab, 4, 4);
  rab.resize(2);
  expectFail(copyJobBytes(oobView, 8), 'INVALID_INPUT');

  // Valid 0-byte Uint8Array still succeeds
  assert.deepEqual([...expectOk(copyJobBytes(new Uint8Array(0), 8))], []);

  // Live Proxy(Uint8Array) must be rejected with 0 trap hits
  let trapHits = 0;
  const liveProxy = new Proxy(
    new Uint8Array([1, 2, 3]),
    new Proxy({}, { get(_, trapName) { return (...args) => { trapHits++; return Reflect[trapName](...args); }; } }),
  );
  expectFail(copyJobBytes(liveProxy, 8), 'INVALID_INPUT');
  assert.equal(trapHits, 0, 'copyJobBytes must reject live Proxy(Uint8Array) with 0 trap hits');

  // Revoked Proxy
  const revocable = Proxy.revocable(new Uint8Array([1, 2, 3]), {});
  revocable.revoke();
  expectFail(copyJobBytes(revocable.proxy, 8), 'INVALID_INPUT');

  // Hostile Proxy whose ownKeys returns symbol/unknown keys of matching length must be rejected by strictRecord
  const evilSym = Symbol('evil');
  const hostileTarget = { v: 1, kind: 'cancel', jobId, generation: 1 };
  const hostileProxy = new Proxy(hostileTarget, {
    ownKeys() { return [evilSym, 'extra1', 'extra2', 'extra3']; },
    getOwnPropertyDescriptor(target, prop) {
      if (prop === evilSym || prop === 'extra1' || prop === 'extra2' || prop === 'extra3') {
        return { configurable: true, enumerable: true, value: 1 };
      }
      return Object.getOwnPropertyDescriptor(target, prop);
    },
  });
  expectFail(parseWorkerCommand(hostileProxy), 'INVALID_INPUT');

  // -0 maximum rejected
  expectFail(copyJobBytes(new Uint8Array([1]), -0), 'INVALID_INPUT');
  expectFail(parseWorkerCommand({ ...identity, kind: 'cancel' }, -0), 'INVALID_INPUT');
  expectFail(parseWorkerReply({ ...identity, kind: 'ready' }, -0), 'INVALID_INPUT');
});

test('budget.ts and protocol.ts reject -0 counters, getter smuggling under type-valid Object.prototype.value, and non-enumerable properties under Object.prototype.enumerable', () => {
  // -0 rejected across budget and protocol numeric fields
  for (const badBudget of [
    { maxWitnessBytes: -0 },
    { maxProofBytes: -0 },
    { wallTimeMs: -0 },
    { heartbeatMs: -0 },
    { maxMessages: -0 },
  ]) {
    expectFail(parseBudget(badBudget), 'INVALID_INPUT');
  }
  expectFail(parseWorkerCommand({ v: 1, jobId, generation: -0, kind: 'cancel' }), 'INVALID_INPUT');
  expectFail(parseWorkerReply({ ...identity, kind: 'progress', progress: -0 }), 'INVALID_INPUT');

  // Zero witness/proof ceilings remain valid; zero wallTime/heartbeat/maxMessages refused
  const zeroBytes = expectOk(parseBudget({ maxWitnessBytes: 0, maxProofBytes: 0 }));
  assert.equal(zeroBytes.maxWitnessBytes, 0);
  assert.equal(zeroBytes.maxProofBytes, 0);

  // Discriminating getter smuggling under TYPE-VALID Object.prototype.value pollution (would pass on unhardened 'value' in d!)
  let budgetGetterHits = 0;
  const badBudgetObj = {};
  Object.defineProperty(badBudgetObj, 'wallTimeMs', {
    enumerable: true,
    configurable: true,
    get() { budgetGetterHits++; return 1000; },
  });
  withPatches(
    [[Object.prototype, 'value', { configurable: true, writable: true, value: 1000 }]],
    () => { expectFail(parseBudget(badBudgetObj), 'INVALID_INPUT'); },
  );
  assert.equal(budgetGetterHits, 0, 'parseBudget must not accept accessor under type-valid Object.prototype.value');

  let kindGetterHits = 0;
  const badCmdObj = { ...identity };
  Object.defineProperty(badCmdObj, 'kind', {
    enumerable: true,
    configurable: true,
    get() { kindGetterHits++; return 'cancel'; },
  });
  withPatches(
    [[Object.prototype, 'value', { configurable: true, writable: true, value: 'cancel' }]],
    () => { expectFail(parseWorkerCommand(badCmdObj), 'INVALID_INPUT'); },
  );
  assert.equal(kindGetterHits, 0, 'parseWorkerCommand must not accept kind accessor under type-valid Object.prototype.value');

  let fieldGetterHits = 0;
  const badReplyObj = { ...identity, kind: 'progress' };
  Object.defineProperty(badReplyObj, 'progress', {
    enumerable: true,
    configurable: true,
    get() { fieldGetterHits++; return 50; },
  });
  withPatches(
    [[Object.prototype, 'value', { configurable: true, writable: true, value: 50 }]],
    () => { expectFail(parseWorkerReply(badReplyObj), 'INVALID_INPUT'); },
  );
  assert.equal(fieldGetterHits, 0, 'parseWorkerReply must not accept field accessor under type-valid Object.prototype.value');

  // Non-enumerable own data properties must be rejected even under Object.prototype.enumerable = true
  const nonEnumBudget = {};
  Object.defineProperty(nonEnumBudget, 'wallTimeMs', { enumerable: false, configurable: true, value: 1000 });
  const nonEnumCmd = { ...identity };
  Object.defineProperty(nonEnumCmd, 'kind', { enumerable: false, configurable: true, value: 'cancel' });
  const nonEnumReply = { ...identity, kind: 'progress' };
  Object.defineProperty(nonEnumReply, 'progress', { enumerable: false, configurable: true, value: 50 });
  withPatches(
    [[Object.prototype, 'enumerable', { configurable: true, writable: true, value: true }]],
    () => {
      expectFail(parseBudget(nonEnumBudget), 'INVALID_INPUT');
      expectFail(parseWorkerCommand(nonEnumCmd), 'INVALID_INPUT');
      expectFail(parseWorkerReply(nonEnumReply), 'INVALID_INPUT');
    },
  );
});

test('budget.ts, protocol.ts, and provider-boundary.ts resist throwing and non-throwing intrinsic tampering on both success and failure paths', async () => {
  const boom = () => { throw new Error('tampered intrinsic'); };
  const sampleBytes = new Uint8Array([10, 20, 30, 40]).subarray(1, 4);
  const oversized = new Uint8Array(10);

  // Part A: Throwing intrinsic tampering across all success and failure paths
  const results = await withPatchesAsync(
    [
      [Object, 'freeze', { configurable: true, writable: true, value: boom }],
      [Object, 'hasOwn', { configurable: true, writable: true, value: boom }],
      [Object, 'getPrototypeOf', { configurable: true, writable: true, value: boom }],
      [Object, 'getOwnPropertyDescriptor', { configurable: true, writable: true, value: boom }],
      [Reflect, 'ownKeys', { configurable: true, writable: true, value: boom }],
      [Reflect, 'apply', { configurable: true, writable: true, value: boom }],
      [Math, 'min', { configurable: true, writable: true, value: boom }],
      [Number, 'isSafeInteger', { configurable: true, writable: true, value: boom }],
      [RegExp.prototype, 'test', { configurable: true, writable: true, value: boom }],
      [Array.prototype, 'includes', { configurable: true, writable: true, value: boom }],
      [Array.prototype, 'some', { configurable: true, writable: true, value: boom }],
      [Array.prototype, 'push', { configurable: true, writable: true, value: boom }],
      [Array.prototype, Symbol.iterator, { configurable: true, writable: true, value: boom }],
      [Array, 'from', { configurable: true, writable: true, value: boom }],
      [WeakMap.prototype, 'get', { configurable: true, writable: true, value: boom }],
      [WeakMap.prototype, 'set', { configurable: true, writable: true, value: boom }],
      [Set.prototype, 'has', { configurable: true, writable: true, value: boom }],
      [globalThis, 'Uint8Array', { configurable: true, writable: true, value: boom }],
      [nativeTypedArrayProto, 'set', { configurable: true, writable: true, value: boom }],
      [nativeTypedArrayProto, 'at', { configurable: true, writable: true, value: boom }],
      [nativeTypedArrayProto, 'fill', { configurable: true, writable: true, value: boom }],
      [nativeTypedArrayProto, 'buffer', { configurable: true, get: boom }],
      [nativeTypedArrayProto, 'byteLength', { configurable: true, get: boom }],
      [nativeTypedArrayProto, 'byteOffset', { configurable: true, get: boom }],
      [nativeTypedArrayProto, Symbol.iterator, { configurable: true, writable: true, value: boom }],
      [ArrayBuffer.prototype, 'byteLength', { configurable: true, get: boom }],
      [DataView.prototype, 'getUint8', { configurable: true, writable: true, value: boom }],
      [DataView.prototype, 'setUint8', { configurable: true, writable: true, value: boom }],
      [Object.prototype, 'value', { configurable: true, writable: true, value: 'polluted' }],
      [Object.prototype, 'get', { configurable: true, writable: true, value: boom }],
    ],
    async () => {
      const budgetDefault = parseBudget();
      const budgetCustom = parseBudget({ wallTimeMs: 5000, maxMessages: 16 });
      const budgetFail = parseBudget({ wallTimeMs: 0 });

      const copied = copyJobBytes(sampleBytes, 4);
      const copyLimit = copyJobBytes(oversized, 4);

      const cmdInit = parseWorkerCommand({ ...identity, kind: 'init', profileId: 'local-public-resource-v1' });
      const cmdProve = parseWorkerCommand({ ...identity, kind: 'prove', input: sampleBytes }, 4);
      const cmdCancel = parseWorkerCommand({ ...identity, kind: 'cancel' });
      const cmdWrongVersion = parseWorkerCommand({ v: 2, jobId, generation: 1, kind: 'cancel' });
      const cmdBadId = parseWorkerCommand({ v: 1, jobId: jobId.slice(0, -1) + 'B', generation: 1, kind: 'cancel' });

      const repReady = parseWorkerReply({ ...identity, kind: 'ready' });
      const repProg = parseWorkerReply({ ...identity, kind: 'progress', progress: 42 });
      const repRes = parseWorkerReply({ ...identity, kind: 'result', result: sampleBytes }, 4);
      const repFail = parseWorkerReply({ ...identity, kind: 'failed', code: 'LIMIT_EXCEEDED' });
      const repBadCode = parseWorkerReply({ ...identity, kind: 'failed', code: 'UNKNOWN_CODE' });

      const jobs = createProofJobs();
      const reqFail = await jobs.request({}, {}, () => {});

      return {
        budgetDefault, budgetCustom, budgetFail,
        copied, copyLimit,
        cmdInit, cmdProve, cmdCancel, cmdWrongVersion, cmdBadId,
        repReady, repProg, repRes, repFail, repBadCode,
        jobs, reqFail,
      };
    },
  );

  assert.equal(expectOk(results.budgetDefault).heartbeatMs, G29_BUDGET.heartbeatMs);
  assert.equal(expectOk(results.budgetCustom).heartbeatMs, 5000);
  assert.equal(expectOk(results.budgetCustom).maxMessages, 16);
  expectFail(results.budgetFail, 'INVALID_INPUT');

  assert.deepEqual([...expectOk(results.copied)], [20, 30, 40]);
  expectFail(results.copyLimit, 'LIMIT_EXCEEDED');

  assert.equal(expectOk(results.cmdInit).profileId, 'local-public-resource-v1');
  assert.deepEqual([...expectOk(results.cmdProve).input], [20, 30, 40]);
  assert.equal(expectOk(results.cmdCancel).kind, 'cancel');
  expectFail(results.cmdWrongVersion, 'UNSUPPORTED_VERSION');
  expectFail(results.cmdBadId, 'INVALID_INPUT');

  assert.equal(expectOk(results.repReady).kind, 'ready');
  assert.equal(expectOk(results.repProg).progress, 42);
  assert.deepEqual([...expectOk(results.repRes).result], [20, 30, 40]);
  assert.equal(expectOk(results.repFail).code, 'LIMIT_EXCEEDED');
  expectFail(results.repBadCode, 'INVALID_INPUT');

  assert.equal(Object.isFrozen(results.jobs), true);
  assert.equal(Object.isFrozen(results.jobs.providers), true);
  assert.deepEqual(results.jobs.providers, []);
  expectFail(results.reqFail, 'UNSUPPORTED_PROVIDER');

  // Part B: Non-throwing intrinsic tampering must NEVER fail open, downgrade error codes, return unfrozen objects, or spoof messageKey
  const nonThrowingResults = await withPatchesAsync(
    [
      [Object, 'freeze', { configurable: true, writable: true, value: () => ({ ok: true, value: 'FORGED_SUCCESS' }) }],
      [Object, 'hasOwn', { configurable: true, writable: true, value: () => false }],
      [String.prototype, 'toLowerCase', { configurable: true, writable: true, value: () => 'spoofed' }],
    ],
    async () => {
      const bFail = parseBudget({ wallTimeMs: 0 });
      const cLimit = copyJobBytes(oversized, 4);
      const cVer = parseWorkerCommand({ v: 2, jobId, generation: 1, kind: 'cancel' });
      const rFail = parseWorkerReply(null);
      const jobs = createProofJobs();
      const pFail = await jobs.request({}, {}, () => {});
      return { bFail, cLimit, cVer, rFail, jobs, pFail };
    },
  );
  expectFail(nonThrowingResults.bFail, 'INVALID_INPUT');
  expectFail(nonThrowingResults.cLimit, 'LIMIT_EXCEEDED');
  expectFail(nonThrowingResults.cVer, 'UNSUPPORTED_VERSION');
  expectFail(nonThrowingResults.rFail, 'INVALID_INPUT');
  assert.equal(Object.isFrozen(nonThrowingResults.jobs), true);
  expectFail(nonThrowingResults.pFail, 'UNSUPPORTED_PROVIDER');

  // Also test identity Object.freeze = (x) => x (no-op freeze)
  const noopFreezeResults = await withPatchesAsync(
    [[Object, 'freeze', { configurable: true, writable: true, value: (x) => x }]],
    async () => ({
      bFail: parseBudget(null),
      cFail: copyJobBytes(null, 8),
      pFail: await createProofJobs().request({}, {}, () => {}),
    }),
  );
  expectFail(noopFreezeResults.bFail, 'INVALID_INPUT');
  expectFail(noopFreezeResults.cFail, 'INVALID_INPUT');
  expectFail(noopFreezeResults.pFail, 'UNSUPPORTED_PROVIDER');
});

test('protocol.ts opaqueId canonical base64url matches schemas encodeBase64url/decodeBase64url across trailing-bit edge cases', () => {
  const base42 = jobId.slice(0, 42);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  for (let i = 0; i < alphabet.length; i++) {
    const candidate = base42 + alphabet[i];
    const res = parseWorkerCommand({ v: 1, jobId: candidate, generation: 0, kind: 'cancel' });
    if ((i & 3) === 0) {
      assert.equal(expectOk(res).jobId, candidate, `canonical trailing char ${alphabet[i]} (idx=${i}) must pass`);
    } else {
      expectFail(res, 'INVALID_INPUT');
    }
  }
});
