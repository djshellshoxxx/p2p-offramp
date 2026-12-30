import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  compressedPoint,
  scalarOf,
  publicOf,
  publicFromDigest,
  deriveSharedDigest,
  derivePublic,
  parseRecipientUri,
} from '../src/math.ts';
import { compareOfflinePages } from '../src/pages.ts';
import { createOfflineStealth } from '../src/service.ts';
import { codeOf, bytesOf, hexOf } from '../src/shared.ts';
import { createEncryptedComparisonStore } from '../index.ts';
import {
  REF,
  CONTEXT,
  SPEND,
  ANNOUNCER,
  HASH,
  setup,
  val,
  fail,
  eventFor,
  requestFor,
  pageFor,
  deferred,
  tick,
  nativeFill,
} from './fixtures/helpers.mjs';

const vectors = JSON.parse(readFileSync(new URL('./fixtures/comparison-vectors.json', import.meta.url), 'utf8'));
const nativeDefineProperty = Object.defineProperty;
const nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const nativeDeleteProperty = Reflect.deleteProperty;
const nativeTypedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
const nativeSetProto = Set.prototype;
const nativeMapProto = Map.prototype;
const nativeWeakMapProto = WeakMap.prototype;
const nativeArrayProto = Array.prototype;
const nativePromiseProto = Promise.prototype;
const nativeThen = Promise.prototype.then;

const nativeMapSet = Map.prototype.set;
const nativeMapGet = Map.prototype.get;
const nativeReflectApply = Reflect.apply;

const nativeObjectCreate = Object.create;
const nativeObjectKeys = Object.keys;
const nativeHasOwn = Object.hasOwn;

function nullProtoDesc(desc) {
  const clean = nativeObjectCreate(null);
  const keys = nativeObjectKeys(desc);
  for (let i = 0; i < keys.length; i++) {
    clean[keys[i]] = desc[keys[i]];
  }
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
      nativeReflectApply(nativeMapSet, restores, [count++, restore]);
    }
    return work();
  } finally {
    for (let i = count - 1; i >= 0; i--) {
      nativeReflectApply(nativeMapGet, restores, [i])();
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
      nativeReflectApply(nativeMapSet, restores, [count++, restore]);
    }
    return await work();
  } finally {
    for (let i = count - 1; i >= 0; i--) {
      nativeReflectApply(nativeMapGet, restores, [i])();
    }
  }
}

const rejectsCode = (work, code) =>
  assert.throws(work, (error) => codeOf(error, 'TIMEOUT') === code && codeOf(error, 'LOCKED') === code);

test('math.ts rejects SharedArrayBuffer, detached ArrayBuffer, Uint8Array subclasses, Symbol.hasInstance spoofs, revoked Proxy, and non-function ownBuffer', () => {
  const validBytes = bytesOf(vectors.ephemeralScalarPublicFixtureHex);

  const sab = new SharedArrayBuffer(32);
  const sabView = new Uint8Array(sab);
  sabView.set(validBytes);

  const spoofedSab = new SharedArrayBuffer(32);
  const spoofedSabView = new Uint8Array(spoofedSab);
  spoofedSabView.set(validBytes);
  Object.setPrototypeOf(spoofedSab, ArrayBuffer.prototype);

  const detachedAb = new ArrayBuffer(32);
  const detachedView = new Uint8Array(detachedAb);
  detachedView.set(validBytes);
  structuredClone(detachedAb, { transfer: [detachedAb] });

  class SubU8 extends Uint8Array {}
  const subView = new SubU8(32);
  subView.set(validBytes);

  const revocable = Proxy.revocable(new Uint8Array(validBytes), {});
  revocable.revoke();

  let proxyTrapHits = 0;
  const liveProxy = new Proxy(
    new Uint8Array(validBytes),
    new Proxy({}, { get(_, trapName) { return (...args) => { proxyTrapHits++; return Reflect[trapName](...args); }; } }),
  );
  const int8View = new Int8Array(validBytes.buffer.slice(0));
  const clampedView = new Uint8ClampedArray(validBytes);
  const dataView = new DataView(validBytes.buffer.slice(0));

  for (const bad of [sabView, spoofedSabView, detachedView, subView, revocable.proxy, liveProxy, int8View, clampedView, dataView]) {
    rejectsCode(() => scalarOf(bad), 'INVALID_SCALAR');
    rejectsCode(() => publicOf(bad), 'INVALID_SCALAR');
    rejectsCode(() => publicFromDigest(SPEND, bad), 'HASH_SCALAR_EXCEPTION');
    rejectsCode(() => deriveSharedDigest(REF, bad, vectors.viewingPublicKeyHex), 'INVALID_SCALAR');
    rejectsCode(() => derivePublic(REF, bad, vectors.viewingPublicKeyHex, SPEND), 'INVALID_SCALAR');
  }
  assert.equal(proxyTrapHits, 0, 'strictCopyBytes must reject live Proxy(Uint8Array) via brand check with 0 trap hits');

  // Spoofed Symbol.hasInstance on Uint8Array must not admit plain objects
  const spoof = { byteLength: 32, length: 32 };
  withPatches(
    [[Uint8Array, Symbol.hasInstance, { configurable: true, value: () => true }]],
    () => {
      rejectsCode(() => scalarOf(spoof), 'INVALID_SCALAR');
      rejectsCode(() => publicFromDigest(SPEND, spoof), 'HASH_SCALAR_EXCEPTION');
    },
  );

  // Explicit non-function ownBuffer must fail with INVALID_INPUT
  rejectsCode(() => deriveSharedDigest(REF, validBytes, vectors.viewingPublicKeyHex, null), 'INVALID_INPUT');
  rejectsCode(() => deriveSharedDigest(REF, validBytes, vectors.viewingPublicKeyHex, 123), 'INVALID_INPUT');
});

test('math.ts deriveSharedDigest wipes preimage and digest when ownBuffer throws and invokes ownBuffer detached', () => {
  const scalar = bytesOf(vectors.ephemeralScalarPublicFixtureHex);

  // Throw on first ownBuffer(preimage)
  const firstRun = [];
  const thisValues = [];
  assert.throws(() => {
    deriveSharedDigest(REF, scalar, vectors.viewingPublicKeyHex, function onBuf(buf) {
      thisValues.push(this);
      firstRun.push(buf);
      throw new Error('ownBuffer preimage failed');
    });
  }, /ownBuffer preimage failed/);
  assert.equal(firstRun.length, 1);
  assert.equal(thisValues[0], undefined);
  assert.equal(firstRun[0].every((b) => b === 0), true, 'preimage must be zeroed when ownBuffer(preimage) throws');

  // Throw on second ownBuffer(digest)
  const secondRun = [];
  assert.throws(() => {
    deriveSharedDigest(REF, scalar, vectors.viewingPublicKeyHex, (buf) => {
      secondRun.push(buf);
      if (secondRun.length === 2) throw new Error('ownBuffer digest failed');
    });
  }, /ownBuffer digest failed/);
  assert.equal(secondRun.length, 2);
  assert.equal(secondRun[0].every((b) => b === 0), true, 'preimage must be zeroed when ownBuffer(digest) throws');
  assert.equal(secondRun[1].every((b) => b === 0), true, 'digest must be zeroed when ownBuffer(digest) throws');

  // derivePublic wipes both when spendingPublicKeyHex is invalid
  const thirdRun = [];
  rejectsCode(
    () => derivePublic(REF, scalar, vectors.viewingPublicKeyHex, '04' + SPEND.slice(2), (buf) => { thirdRun.push(buf); }),
    'INVALID_POINT',
  );
  assert.equal(thirdRun.length, 2);
  assert.equal(thirdRun[0].every((b) => b === 0), true);
  assert.equal(thirdRun[1].every((b) => b === 0), true);
});

const nativeFreeze = Object.freeze;
const nativeArrayPush = Array.prototype.push;

test('math.ts resists prototype/intrinsic tampering including fill, subarray, slice, buffer getter, RegExp.test, String methods, Array.from, and BigInt', () => {
  const scalar = bytesOf(vectors.ephemeralScalarPublicFixtureHex);
  const digest = bytesOf(vectors.profiles[0].hashedSharedSecretHex);
  const uri = 'st:eth:0x' + SPEND + vectors.viewingPublicKeyHex;
  const boom = () => { throw new Error('tampered intrinsic'); };

  // Part A: Pure math.ts paths that do not enter @noble/curves/@noble/hashes tolerate full TypedArray + BigInt tampering
  const expectedScalar = BigInt('0x' + vectors.ephemeralScalarPublicFixtureHex);
  withPatches(
    [
      [RegExp.prototype, 'test', { configurable: true, writable: true, value: boom }],
      [String.prototype, 'match', { configurable: true, writable: true, value: boom }],
      [String.prototype, 'slice', { configurable: true, writable: true, value: boom }],
      [String.prototype, 'startsWith', { configurable: true, writable: true, value: boom }],
      [String.prototype, 'padStart', { configurable: true, writable: true, value: boom }],
      [Number.prototype, 'toString', { configurable: true, writable: true, value: boom }],
      [Array, 'from', { configurable: true, writable: true, value: boom }],
      [nativeArrayProto, 'join', { configurable: true, writable: true, value: boom }],
      [nativeTypedArrayProto, 'fill', { configurable: true, writable: true, value: boom }],
      [nativeTypedArrayProto, 'slice', { configurable: true, writable: true, value: boom }],
      [nativeTypedArrayProto, 'subarray', { configurable: true, writable: true, value: boom }],
      [nativeTypedArrayProto, 'buffer', { configurable: true, get: boom }],
      [globalThis, 'BigInt', { configurable: true, writable: true, value: boom }],
      [Object, 'freeze', { configurable: true, writable: true, value: boom }],
    ],
    () => {
      assert.equal(scalarOf(scalar), expectedScalar);
    },
  );

  // Part B: Full math.ts surface under all intrinsics not required internally by @noble/curves/@noble/hashes
  const capturedOnError = [];
  withPatches(
    [
      [RegExp.prototype, 'test', { configurable: true, writable: true, value: boom }],
      [String.prototype, 'match', { configurable: true, writable: true, value: boom }],
      [String.prototype, 'slice', { configurable: true, writable: true, value: boom }],
      [String.prototype, 'startsWith', { configurable: true, writable: true, value: boom }],
      [Array, 'from', { configurable: true, writable: true, value: boom }],
      [nativeArrayProto, 'join', { configurable: true, writable: true, value: boom }],
      [nativeTypedArrayProto, 'slice', { configurable: true, writable: true, value: boom }],
    ],
    () => {
      const point = compressedPoint(SPEND);
      assert.equal(point.equals(compressedPoint(SPEND)), true);
      assert.equal(publicOf(scalar), vectors.ephemeralPublicKeyHex);
      const pub = publicFromDigest(SPEND, digest);
      assert.equal(pub.address, vectors.profiles[0].address);
      assert.equal(pub.viewTagHex, vectors.profiles[0].viewTagHex);
      const parsed = parseRecipientUri(uri);
      assert.equal(parsed.spendingPublicKeyHex, SPEND);
      assert.equal(parsed.viewingPublicKeyHex, vectors.viewingPublicKeyHex);
      const derived = derivePublic(REF, scalar, vectors.viewingPublicKeyHex, SPEND);
      assert.equal(derived.address, vectors.profiles[0].address);
      assert.equal(derived.viewTagHex, vectors.profiles[0].viewTagHex);

      // Poison TypedArray.prototype.fill right when ownBuffer throws (before keccak_256) and prove preimage is still wiped!
      let restoreFill;
      try {
        assert.throws(() => {
          deriveSharedDigest(REF, scalar, vectors.viewingPublicKeyHex, (buf) => {
            nativeReflectApply(nativeArrayPush, capturedOnError, [buf]);
            restoreFill = patchProp(nativeTypedArrayProto, 'fill', { configurable: true, writable: true, value: boom });
            throw new Error('fail-under-poisoned-fill');
          });
        }, /fail-under-poisoned-fill/);
      } finally {
        restoreFill?.();
      }
    },
  );
  assert.equal(capturedOnError[0].every((b) => b === 0), true, 'preimage must be zeroed even when TypedArray.prototype.fill is poisoned');
});

test('pages.ts resists Map/Set/Array/RegExp/Promise/setTimeout/BigInt/JSON/Object.prototype tampering and rejects getter smuggling under Object.prototype.value', async () => {
  const boom = () => { throw new Error('tampered intrinsic'); };
  const signal = new AbortController().signal;
  let committedCount = 0;
  const emptyCandidates = nativeFreeze([]);
  const existingIds = new Set();
  const mockStore = nativeFreeze({
    signal,
    binding: nativeFreeze({ profileId: REF, context: CONTEXT, viewingPublicKeyHex: vectors.viewingPublicKeyHex, spendingPublicKeyHex: SPEND }),
    guard() {},
    release() {},
    async read() {
      return nativeFreeze({ revision: 0, cursor: null, candidates: emptyCandidates, existingIds });
    },
    async commit() {
      committedCount++;
    },
  });

  // 1. Multi-page comparison with empty logs under heavy tampering (isolates pages.ts from unowned announcer.ts)
  let pageCalls = 0;
  const multiSource = {
    async readOfflinePage(query) {
      pageCalls++;
      if (query.token === null) return pageFor(query, [], { nextToken: 'page_2.a-b', complete: false });
      return pageFor(query, [], { nextToken: null, complete: true });
    },
  };

  await tick();
  const report = await withPatchesAsync(
    [
      [RegExp.prototype, 'test', { configurable: true, writable: true, value: boom }],
      [nativeMapProto, 'get', { configurable: true, writable: true, value: boom }],
      [nativeMapProto, 'set', { configurable: true, writable: true, value: boom }],
      [nativeMapProto, 'has', { configurable: true, writable: true, value: boom }],
      [nativeMapProto, 'size', { configurable: true, get: boom }],
      [nativeSetProto, 'has', { configurable: true, writable: true, value: boom }],
      [nativeSetProto, 'add', { configurable: true, writable: true, value: boom }],
      [nativeArrayProto, 'push', { configurable: true, writable: true, value: boom }],
      [nativeArrayProto, '0', { configurable: true, set: boom, get: boom }],
      [nativeArrayProto, 'includes', { configurable: true, writable: true, value: boom }],
      [nativeArrayProto, 'some', { configurable: true, writable: true, value: boom }],
      [nativeArrayProto, Symbol.iterator, { configurable: true, writable: true, value: boom }],
      [Array, 'from', { configurable: true, writable: true, value: boom }],
      [Object.prototype, 'value', { configurable: true, writable: true, value: 'polluted' }],
      [Object.prototype, 'get', { configurable: true, writable: true, value: boom }],
      [globalThis, 'BigInt', { configurable: true, writable: true, value: boom }],
      [BigInt.prototype, 'toString', { configurable: true, writable: true, value: boom }],
      [JSON, 'stringify', { configurable: true, writable: true, value: boom }],
      [globalThis, 'Promise', { configurable: true, writable: true, value: boom }],
      [globalThis, 'setTimeout', { configurable: true, writable: true, value: boom }],
      [Object, 'freeze', { configurable: true, writable: true, value: boom }],
    ],
    () =>
      compareOfflinePages({
        input: requestFor(),
        profileId: REF,
        context: CONTEXT,
        source: multiSource,
        store: mockStore,
        signal,
        guard() {},
        matches: () => true,
      }),
  );
  assert.equal(pageCalls, 2);
  assert.equal(report.pages, 2);
  assert.equal(report.added, 0);
  assert.equal(committedCount, 1);

  // 2. Getter smuggling under Object.prototype.value pollution must not execute getters on request/page
  let getterHits = 0;
  const getterRequest = {
    ...requestFor(),
  };
  Object.defineProperty(getterRequest, 'anchorHash', {
    enumerable: true,
    configurable: true,
    get() { getterHits++; return HASH; },
  });
  await withPatchesAsync(
    [[Object.prototype, 'value', { configurable: true, writable: true, value: 'polluted' }]],
    async () => {
      await assert.rejects(
        () => compareOfflinePages({
          input: getterRequest,
          profileId: REF,
          context: CONTEXT,
          source: multiSource,
          store: mockStore,
          signal,
          guard() {},
          matches: () => true,
        }),
        (err) => codeOf(err, 'TIMEOUT') === 'INVALID_INPUT',
      );
    },
  );
  assert.equal(getterHits, 0, 'strictData must ignore inherited Object.prototype.value and never invoke getters');

  // 3. Existing snapshot.candidates + 33 new matching events + yieldToCancellation under Map/Set/Array.push/Array['0']/Promise/setTimeout/JSON/Object.prototype.toJSON tampering
  const svc = val(createOfflineStealth({ profileId: REF, context: CONTEXT, isCurrent: () => true }));
  const v = val(svc.createViewingKey());
  const uri = val(svc.recipientMetaAddress(v, SPEND)).uri;
  const claim = val(svc.generateAnnouncement(uri));
  svc.close();

  const priorHash = '0x' + 'aa'.repeat(32);
  const priorEvent = eventFor(claim, { blockNumber: 1n, blockHash: priorHash, logIndex: 0n });
  const priorCandidates = nativeFreeze([priorEvent]);
  const priorCursor = nativeFreeze({ blockNumber: 1n, blockHash: priorHash });
  const events = Array.from({ length: 33 }, (_, i) => eventFor(claim, { blockNumber: 2n, logIndex: BigInt(i) }));
  let eventCommitCount = 0;
  let committedAdditionsLength = -1;
  const store2 = nativeFreeze({
    signal,
    binding: mockStore.binding,
    guard() {},
    release() {},
    async read() {
      return nativeFreeze({ revision: 1, cursor: priorCursor, candidates: priorCandidates, existingIds });
    },
    async commit(_snapshot, additions) {
      eventCommitCount++;
      committedAdditionsLength = additions.length;
    },
  });

  await tick();
  const matchReport = await withPatchesAsync(
    [
      [nativeMapProto, 'get', { configurable: true, writable: true, value: boom }],
      [nativeMapProto, 'set', { configurable: true, writable: true, value: boom }],
      [nativeMapProto, 'has', { configurable: true, writable: true, value: boom }],
      [nativeMapProto, 'size', { configurable: true, get: boom }],
      [nativeSetProto, 'has', { configurable: true, writable: true, value: boom }],
      [nativeSetProto, 'add', { configurable: true, writable: true, value: boom }],
      [nativeArrayProto, 'push', { configurable: true, writable: true, value: boom }],
      [nativeArrayProto, '0', { configurable: true, set: boom, get: boom }],
      [JSON, 'stringify', { configurable: true, writable: true, value: boom }],
      [Object.prototype, 'toJSON', { configurable: true, writable: true, value: boom }],
      [globalThis, 'Promise', { configurable: true, writable: true, value: boom }],
      [globalThis, 'setTimeout', { configurable: true, writable: true, value: boom }],
      [Object.prototype, 'get', { configurable: true, writable: true, value: boom }],
    ],
    () =>
      compareOfflinePages({
        input: requestFor({ fromBlock: 2n, toBlock: 2n, expectedCursor: priorCursor }),
        profileId: REF,
        context: CONTEXT,
        source: { async readOfflinePage(q) { return pageFor(q, events); } },
        store: store2,
        signal,
        guard() {},
        matches: () => true,
      }),
  );
  assert.equal(matchReport.added, 33);
  assert.equal(matchReport.compared, 34);
  assert.equal(matchReport.tracked, 34);
  assert.equal(eventCommitCount, 1);
  assert.equal(committedAdditionsLength, 33);
});

const nativeSetTimeout = setTimeout;
const nativeClearTimeout = clearTimeout;
function within(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const t = nativeSetTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    nativeThen.call(
      promise,
      (v) => { nativeClearTimeout(t); resolve(v); },
      (e) => { nativeClearTimeout(t); reject(e); },
    );
  });
}

test('service.ts defends against Object.prototype.signal pollution on cancel, vault lock, and idle store close', async (t) => {
  // 1. Caller cancellation must fire promptly under Object.prototype.signal = AbortSignal.abort()
  {
    const s = await setup(t);
    const entered = deferred(), waiting = deferred(), abort = new AbortController();
    try {
      await withPatchesAsync(
        [[Object.prototype, 'signal', { configurable: true, writable: true, value: AbortSignal.abort() }]],
        async () => {
          const pending = s.run(
            requestFor(),
            { async readOfflinePage(q) { entered.resolve(); await waiting.promise; return pageFor(q, []); } },
            abort.signal,
          );
          await entered.promise;
          abort.abort();
          fail(await within(pending, 500, 'caller abort under Object.prototype.signal'), 'CANCELLED');
        },
      );
    } finally {
      waiting.resolve();
      await tick();
      await tick();
    }
  }

  // 2. Vault lock during active comparePages must synchronously wipe viewing secret and return LOCKED
  {
    const s = await setup(t);
    let secret;
    const view = nativeFill(
      (bytes) => { if (!secret) secret = bytes; bytes.fill(0); bytes[31] = 11; return bytes; },
      () => val(s.service.createViewingKey()),
    );
    const store = val(createEncryptedComparisonStore({
      profileId: REF, context: CONTEXT, viewingPublicKeyHex: view.viewingPublicKeyHex,
      spendingPublicKeyHex: SPEND, vault: s.vault, session: s.session, isCurrent: () => true,
    }));
    t.after(() => store.close());
    const entered = deferred(), waiting = deferred();
    try {
      await withPatchesAsync(
        [[Object.prototype, 'signal', { configurable: true, writable: true, value: AbortSignal.abort() }]],
        async () => {
          const pending = s.service.comparePages(
            view, SPEND, requestFor(),
            { async readOfflinePage(q) { entered.resolve(); await waiting.promise; return pageFor(q, []); } },
            store,
          );
          await entered.promise;
          assert.equal(secret[31], 11);
          s.vault.lock(s.session.sessionId);
          assert.equal(secret.every((b) => b === 0), true, 'vault lock must still wipe viewing secret under Object.prototype.signal pollution');
          fail(await within(pending, 500, 'vault lock under Object.prototype.signal'), 'LOCKED');
        },
      );
    } finally {
      waiting.resolve();
      await tick();
      await tick();
    }
  }

  // 3. Completed comparison followed by store.close() must wipe idle viewing secret
  {
    const s = await setup(t);
    let secret;
    const view = nativeFill(
      (bytes) => { if (!secret) secret = bytes; bytes.fill(0); bytes[31] = 13; return bytes; },
      () => val(s.service.createViewingKey()),
    );
    const store = val(createEncryptedComparisonStore({
      profileId: REF, context: CONTEXT, viewingPublicKeyHex: view.viewingPublicKeyHex,
      spendingPublicKeyHex: SPEND, vault: s.vault, session: s.session, isCurrent: () => true,
    }));
    t.after(() => store.close());
    await withPatchesAsync(
      [[Object.prototype, 'signal', { configurable: true, writable: true, value: AbortSignal.abort() }]],
      async () => {
        val(await within(s.service.comparePages(view, SPEND, requestFor(), { async readOfflinePage(q) { return pageFor(q, []); } }, store), 500, 'completed comparePages'));
        assert.equal(secret[31], 13);
        store.close();
        assert.equal(secret.every((b) => b === 0), true, 'store close must wipe idle secret under Object.prototype.signal pollution');
      },
    );
  }

  // 4. Non-AbortSignal Object.prototype.signal must not cause service.ts addEventListener calls to fail (use in-memory stub vault to isolate from vault-service.ts)
  {
    const service = val(createOfflineStealth({ profileId: REF, context: CONTEXT, isCurrent: () => true }));
    t.after(() => service.close());
    const view = val(service.createViewingKey());
    let rev = 0;
    const stubVault = {
      captureSession(_session, _onRevoked) {
        return { ok: true, value: { current: () => ({ sessionId: 's1', revision: rev }), dispose() {} } };
      },
      async commit(_sid, expectedRev, mutations) {
        if (mutations.length > 0) rev = expectedRev + 1;
        return { ok: true, value: rev };
      },
      async list() {
        return { ok: true, value: [] };
      },
    };
    const store = val(createEncryptedComparisonStore({
      profileId: REF, context: CONTEXT, viewingPublicKeyHex: view.viewingPublicKeyHex,
      spendingPublicKeyHex: SPEND, vault: stubVault, session: { sessionId: 's1', profileId: 'p1', revision: 0 }, isCurrent: () => true,
    }));
    t.after(() => store.close());
    const abort = new AbortController();
    await withPatchesAsync(
      [
        [Object.prototype, 'signal', { configurable: true, writable: true, value: 'not-a-signal' }],
        [Object.prototype, 'capture', { configurable: true, writable: true, value: true }],
        [Object.prototype, 'passive', { configurable: true, writable: true, value: true }],
        [Object.prototype, 'once', { configurable: true, writable: true, value: false }],
      ],
      async () => {
        const report = val(await service.comparePages(
          view, SPEND, requestFor(),
          { async readOfflinePage(q) { return pageFor(q, []); } },
          store, abort.signal,
        ));
        assert.equal(report.pages, 1);
      },
    );
  }
});

test('service.ts resists Set/WeakMap/fill/AbortController/AbortSignal/Number/RegExp/String/Object.prototype.value tampering and invokes isCurrent detached', () => {
  const boom = () => { throw new Error('tampered intrinsic'); };
  const thisValues = [];
  const s = val(createOfflineStealth({
    profileId: REF,
    context: CONTEXT,
    isCurrent() { nativeReflectApply(nativeArrayPush, thisValues, [this]); return true; },
  }));

  let viewSecret;
  let senderSecret;
  let matchResult;
  let view;
  let uri;
  withPatches(
    [
      [nativeSetProto, 'has', { configurable: true, writable: true, value: boom }],
      [nativeSetProto, 'add', { configurable: true, writable: true, value: boom }],
      [nativeSetProto, 'delete', { configurable: true, writable: true, value: boom }],
      [nativeSetProto, 'clear', { configurable: true, writable: true, value: boom }],
      [nativeSetProto, 'forEach', { configurable: true, writable: true, value: boom }],
      [nativeSetProto, 'size', { configurable: true, get: boom }],
      [nativeSetProto, Symbol.iterator, { configurable: true, writable: true, value: boom }],
      [nativeWeakMapProto, 'set', { configurable: true, writable: true, value: boom }],
      [nativeTypedArrayProto, 'slice', { configurable: true, writable: true, value: boom }],
      [AbortController.prototype, 'abort', { configurable: true, writable: true, value: boom }],
      [AbortController.prototype, 'signal', { configurable: true, get: boom }],
      [AbortSignal.prototype, 'aborted', { configurable: true, get: boom }],
      [Number, 'isFinite', { configurable: true, writable: true, value: boom }],
      [RegExp.prototype, 'test', { configurable: true, writable: true, value: boom }],
      [String.prototype, 'slice', { configurable: true, writable: true, value: boom }],
      [String.prototype, 'startsWith', { configurable: true, writable: true, value: boom }],
      [Object.prototype, 'value', { configurable: true, writable: true, value: 'polluted' }],
    ],
    () => {
      view = nativeFill(
        (bytes) => { if (!viewSecret) viewSecret = bytes; bytes.fill(0); bytes[31] = 17; return bytes; },
        () => val(s.createViewingKey()),
      );
      uri = val(s.recipientMetaAddress(view, SPEND)).uri;
      const claim = nativeFill(
        (bytes) => { if (!senderSecret) senderSecret = bytes; bytes.fill(0); bytes[31] = 19; return bytes; },
        () => val(s.generateAnnouncement(uri, 'abcd')),
      );
      matchResult = val(s.matchAnnouncement(view, SPEND, claim));
      assert.equal(senderSecret.byteLength, 32);
      assert.equal(senderSecret.every((b) => b === 0), true, 'ephemeral secret must be wiped despite poisoned Set/WeakMap');
    },
  );
  // Prove service.ts views lookup does not use live WeakMap.prototype.get (outside Noble's wNAF WeakMap cache)
  withPatches(
    [
      [nativeWeakMapProto, 'get', { configurable: true, writable: true, value: boom }],
      [nativeWeakMapProto, 'set', { configurable: true, writable: true, value: boom }],
    ],
    () => {
      assert.equal(val(s.recipientMetaAddress(view, SPEND)).uri, uri);
    },
  );
  // Hostile crypto.getRandomValues detaching the output ArrayBuffer must fail closed with RNG_UNAVAILABLE
  {
    const detachResult = nativeFill(
      (bytes) => {
        structuredClone(bytes.buffer, { transfer: [bytes.buffer] });
        return bytes;
      },
      () => s.createViewingKey(),
    );
    fail(detachResult, 'RNG_UNAVAILABLE');
  }
  // Now poison TypedArray.prototype.fill + Set/AbortController/AbortSignal and prove view.close() & service.close() still zero viewSecret!
  withPatches(
    [
      [nativeTypedArrayProto, 'fill', { configurable: true, writable: true, value: boom }],
      [nativeSetProto, 'delete', { configurable: true, writable: true, value: boom }],
      [nativeSetProto, 'clear', { configurable: true, writable: true, value: boom }],
      [nativeSetProto, 'forEach', { configurable: true, writable: true, value: boom }],
      [nativeSetProto, Symbol.iterator, { configurable: true, writable: true, value: boom }],
      [AbortController.prototype, 'abort', { configurable: true, writable: true, value: boom }],
    ],
    () => {
      view.close();
      s.close();
    },
  );
  assert.equal(viewSecret.every((b) => b === 0), true, 'view secret must be wiped despite poisoned fill/Set');
  assert.equal(matchResult.match, true);
  assert.ok(thisValues.length > 0 && thisValues.every((v) => v === undefined), 'isCurrent must be invoked detached');

  // Getter smuggling under Object.prototype.value on createOfflineStealth must not run getter
  let getterHits = 0;
  const badOpts = { profileId: REF, context: CONTEXT };
  Object.defineProperty(badOpts, 'isCurrent', {
    enumerable: true,
    configurable: true,
    get() { getterHits++; return () => true; },
  });
  withPatches(
    [[Object.prototype, 'value', { configurable: true, writable: true, value: 'polluted' }]],
    () => {
      fail(createOfflineStealth(badOpts), 'INVALID_INPUT');
    },
  );
  assert.equal(getterHits, 0);
});

test('service.ts comparePages resists Promise.race and Promise.prototype.{then,catch,finally} tampering and always drains cleanly', async (t) => {
  const s = await setup(t);
  const boom = () => { throw new Error('tampered promise intrinsic'); };

  // 1. Normal completion while Promise.race / then / catch / finally / setTimeout / clearTimeout remain poisoned across the full async lifecycle
  {
    const result = await withPatchesAsync(
      [
        [Promise, 'race', { configurable: true, writable: true, value: boom }],
        [nativePromiseProto, 'then', { configurable: true, writable: true, value: boom }],
        [nativePromiseProto, 'catch', { configurable: true, writable: true, value: boom }],
        [nativePromiseProto, 'finally', { configurable: true, writable: true, value: boom }],
        [globalThis, 'setTimeout', { configurable: true, writable: true, value: boom }],
        [globalThis, 'clearTimeout', { configurable: true, writable: true, value: boom }],
      ],
      () => s.run(requestFor(), { async readOfflinePage(q) { return pageFor(q, []); } }),
    );
    assert.equal(val(result).pages, 1);
    // Physical slot must have been released by cleanup()!
    val(s.service.createViewingKey());
  }

  // 2. Cancellation while Promise.race / then / catch / finally are poisoned throughout the full async lifecycle
  {
    const s2 = await setup(t);
    const entered = deferred(), waiting = deferred(), abort = new AbortController();
    const restores = [
      patchProp(Promise, 'race', { configurable: true, writable: true, value: boom }),
      patchProp(nativePromiseProto, 'then', { configurable: true, writable: true, value: boom }),
      patchProp(nativePromiseProto, 'catch', { configurable: true, writable: true, value: boom }),
      patchProp(nativePromiseProto, 'finally', { configurable: true, writable: true, value: boom }),
      patchProp(globalThis, 'setTimeout', { configurable: true, writable: true, value: boom }),
      patchProp(globalThis, 'clearTimeout', { configurable: true, writable: true, value: boom }),
    ];
    try {
      const pending = s2.run(
        requestFor(),
        { async readOfflinePage(q) { entered.resolve(); await waiting.promise; return pageFor(q, []); } },
        abort.signal,
      );
      await entered.promise;
      abort.abort();
      const cancelled = await pending;
      fail(cancelled, 'CANCELLED');
      // Still holding physical admission until ignored source drains
      fail(s2.service.createViewingKey(), 'CONFLICT');
      waiting.resolve();
      await tick();
      await tick();
      // Released cleanly after drain!
      val(s2.service.createViewingKey());
    } finally {
      for (let i = restores.length - 1; i >= 0; i--) restores[i]();
    }
  }

  // 3. comparePages error path under WeakMap.prototype.get poisoning must settle promptly with INVALID_INPUT and zero unhandled rejections
  {
    const s3 = await setup(t);
    const unhandled = [];
    const onUnhandled = (reason) => { nativeReflectApply(nativeArrayPush, unhandled, [reason]); };
    process.on('unhandledRejection', onUnhandled);
    try {
      let result;
      let restoreWeakMap;
      try {
        // Poison WeakMap.prototype.get inside readOfflinePage (after beginStore) to exercise the
        // detached drain IIFE catch/safeCodeOf/finally path directly.
        const pending = s3.run(requestFor(), {
          async readOfflinePage() {
            restoreWeakMap = patchProp(nativeWeakMapProto, 'get', { configurable: true, writable: true, value: boom });
            throw new Error('source failed under WeakMap.get tamper');
          },
        });
        result = await within(pending, 500, 'comparePages error path under WeakMap.prototype.get tamper');
      } finally {
        restoreWeakMap?.();
      }
      fail(result, 'INVALID_INPUT');
      await tick();
      await tick();
      assert.equal(unhandled.length, 0, 'comparePages drain IIFE must never emit unhandledRejection');
      // Physical admission slot must be cleanly released!
      val(s3.service.createViewingKey());
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }
});
