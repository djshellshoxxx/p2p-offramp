import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assessClaim,
  createLocationConsentController,
  decodeGeohash,
  encodeGeohash,
  regionFor,
  validateDiscoveryRegion,
} from '../index.ts';
import {
  checkSignal,
  codeOf,
  data,
  finite,
  hex,
  integer,
  list,
  listenSignal,
  randomId,
  vaultFailureCode,
  webCryptoFill,
} from '../src/shared.ts';
import { blurMarker } from '../src/blur.ts';
import { readConsent } from '../src/consent.ts';

const H = 'ab'.repeat(32);
const K = 'cd'.repeat(32);
const E = '12'.repeat(16);

const validClaim = (over = {}) => ({
  v: 1,
  lat: 0,
  lon: 0,
  accuracyM: 10,
  sampledAtMs: 100_000,
  receivedMonotonicMs: 1000,
  provenance: 'browser-reported',
  consentGeneration: 0,
  ...over,
});

const validMarker = (over = {}) => ({
  v: 1,
  latE6: 0,
  lonE6: 0,
  radiusM: 500,
  uncertaintyM: 510,
  epoch: E,
  expiresAtMs: 900_000,
  ...over,
});

function assertThrowsCode(fn, expectedCode, label) {
  let caught;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `${label}: expected throw`);
  // Use a non-matching fallback sentinel so accidental TypeErrors/ReferenceErrors never pass as INVALID_INPUT.
  const sentinel = expectedCode === 'INVALID_INPUT' ? 'TIMEOUT' : 'INVALID_INPUT';
  assert.equal(codeOf(caught, sentinel), expectedCode, `${label}: expected code ${expectedCode}`);
}

test('shared.ts hardening: Object.prototype.{value,get,signal}, kEvents/SafeMap/Listener guards, RegExp.exec, Array.prototype, bounds, and webCryptoFill/randomId RNG guards', () => {
  // Object.prototype.value pollution must not turn accessors into accepted values in vaultFailureCode, data, list, or checkSignal.
  let vaultGetterHits = 0;
  let dataGetterHits = 0;
  let listGetterHits = 0;
  const forgedErrObj = {};
  Object.defineProperty(forgedErrObj, 'error', {
    enumerable: true,
    get() { vaultGetterHits++; return { code: 'LOCKED' }; },
  });
  const forgedCodeObj = { error: {} };
  Object.defineProperty(forgedCodeObj.error, 'code', {
    enumerable: true,
    get() { vaultGetterHits++; return 'LOCKED'; },
  });
  const getterInput = {};
  Object.defineProperty(getterInput, 'a', {
    enumerable: true,
    get() { dataGetterHits++; return 1; },
  });
  const getterArr = [1];
  Object.defineProperty(getterArr, '0', {
    enumerable: true,
    get() { listGetterHits++; return 1; },
  });
  const trappedAc = new AbortController();
  const kEventsSym = Object.getOwnPropertySymbols(trappedAc.signal).find((s) => s.description === 'kEvents');
  assert.ok(kEventsSym);
  let sigGetterHits = 0;
  const origEvents = trappedAc.signal[kEventsSym];
  Object.defineProperty(trappedAc.signal, kEventsSym, {
    configurable: true,
    get() { sigGetterHits++; return origEvents; },
  });

  Object.defineProperty(Object.prototype, 'value', { configurable: true, writable: true, value: 'LOCKED' });
  try {
    assert.equal(vaultFailureCode(forgedCodeObj), 'LEDGER_UNAVAILABLE');
    Object.prototype.value = { code: 'LOCKED' };
    assert.equal(vaultFailureCode(forgedErrObj), 'LEDGER_UNAVAILABLE');
    assert.equal(vaultGetterHits, 0);

    assertThrowsCode(() => data(getterInput, ['a']), 'INVALID_INPUT', 'data accessor under Object.prototype.value');
    assert.equal(dataGetterHits, 0);

    assertThrowsCode(() => list(getterArr, 4), 'INVALID_INPUT', 'list accessor under Object.prototype.value');
    assert.equal(listGetterHits, 0);

    assertThrowsCode(() => checkSignal(trappedAc.signal), 'INVALID_INPUT', 'checkSignal kEvents accessor under Object.prototype.value');
    assert.equal(sigGetterHits, 0);
  } finally {
    delete Object.prototype.value;
  }

  // H1: Non-Proxy data tampering on Node Symbol(kEvents): plain object, shadowed SafeMap.get, and forged abort head must fail closed with 0 hits.
  {
    let kEventsHits = 0;
    const ac1 = new AbortController();
    ac1.signal[kEventsSym] = {
      get() { kEventsHits++; return undefined; },
      set() { kEventsHits++; return this; },
    };
    assertThrowsCode(() => listenSignal(ac1.signal, () => {}), 'INVALID_INPUT', 'plain object kEvents');
    assert.equal(kEventsHits, 0);

    const ac2 = new AbortController();
    const dummy = () => {};
    ac2.signal.addEventListener('abort', dummy);
    Object.defineProperty(ac2.signal[kEventsSym], 'get', {
      configurable: true,
      value(k) { kEventsHits++; return Map.prototype.get.call(this, k); },
    });
    assertThrowsCode(() => listenSignal(ac2.signal, () => {}), 'INVALID_INPUT', 'shadowed SafeMap.get on kEvents');
    assert.equal(kEventsHits, 0);

    const ac3 = new AbortController();
    ac3.signal.addEventListener('abort', dummy);
    ac3.signal[kEventsSym].set('abort', {
      size: 1,
      resistStopPropagation: false,
      get next() { kEventsHits++; return undefined; },
    });
    assertThrowsCode(() => listenSignal(ac3.signal, () => {}), 'INVALID_INPUT', 'forged abort list head in kEvents');
    assert.equal(kEventsHits, 0);

    // R2-H1: all 5 additional Node 24 EventTarget bypasses must fail closed with 0 hits.
    const acGood = new AbortController();
    acGood.signal.addEventListener('abort', dummy);
    const kMaxSym = Object.getOwnPropertySymbols(acGood.signal).find((s) => s.description === 'events.maxEventTargetListeners');
    if (kMaxSym) {
      const acMax = new AbortController();
      acMax.signal[kMaxSym] = { valueOf() { kEventsHits++; return 100; } };
      assertThrowsCode(() => listenSignal(acMax.signal, () => {}), 'INVALID_INPUT', 'object kMaxEventTargetListeners valueOf');
      assert.equal(kEventsHits, 0);
    }

    const acFlags = new AbortController();
    acFlags.signal.addEventListener('abort', dummy);
    const flagsNode = Map.prototype.get.call(acFlags.signal[kEventsSym], 'abort').next;
    flagsNode.flags = { valueOf() { kEventsHits++; return 0; } };
    assertThrowsCode(() => listenSignal(acFlags.signal, () => {}), 'INVALID_INPUT', 'Listener flags valueOf object');
    assert.equal(kEventsHits, 0);

    const acWeak = new AbortController();
    acWeak.signal.addEventListener('abort', dummy);
    const weakNode = Map.prototype.get.call(acWeak.signal[kEventsSym], 'abort').next;
    weakNode.flags = 0xffff;
    weakNode.listener = { deref() { kEventsHits++; return () => {}; } };
    assertThrowsCode(() => listenSignal(acWeak.signal, () => {}), 'INVALID_INPUT', 'forged weak Listener deref');
    assert.equal(kEventsHits, 0);

    const acSparse = new AbortController();
    acSparse.signal.addEventListener('abort', dummy);
    const sparseHead = Map.prototype.get.call(acSparse.signal[kEventsSym], 'abort');
    const listenerProto = Object.getPrototypeOf(sparseHead.next);
    sparseHead.next = Object.create(listenerProto);
    Object.defineProperty(Object.prototype, 'flags', { configurable: true, get() { kEventsHits++; return 0; } });
    try {
      assertThrowsCode(() => listenSignal(acSparse.signal, () => {}), 'INVALID_INPUT', 'sparse Listener node');
      assert.equal(kEventsHits, 0);
    } finally {
      delete Object.prototype.flags;
    }

    const acProto = new AbortController();
    acProto.signal.addEventListener('abort', dummy);
    const origWeakDesc = Object.getOwnPropertyDescriptor(listenerProto, 'weak');
    Object.defineProperty(listenerProto, 'weak', { configurable: true, get() { kEventsHits++; return false; } });
    try {
      assertThrowsCode(() => listenSignal(acProto.signal, () => {}), 'INVALID_INPUT', 'mutated Listener.prototype.weak getter');
      assert.equal(kEventsHits, 0);
    } finally {
      if (origWeakDesc) Object.defineProperty(listenerProto, 'weak', origWeakDesc);
    }

    // Genuine AbortSignal with an existing valid listener still succeeds.
    let firedGood = 0;
    const unlistenGood = listenSignal(acGood.signal, () => { firedGood++; });
    acGood.abort();
    assert.equal(firedGood, 1);
    unlistenGood();
  }

  // Object.prototype.signal pollution must not abort or hijack listenSignal registration.
  const preAborted = new AbortController();
  preAborted.abort();
  Object.defineProperty(Object.prototype, 'signal', { configurable: true, value: preAborted.signal });
  try {
    const liveAc = new AbortController();
    let fired = 0;
    const unlisten = listenSignal(liveAc.signal, () => { fired++; });
    liveAc.abort();
    assert.equal(fired, 1);
    unlisten();
  } finally {
    delete Object.prototype.signal;
  }

  // RegExp.prototype.exec tampering must not bypass hex().
  const origExec = RegExp.prototype.exec;
  RegExp.prototype.exec = () => ['ok'];
  try {
    assertThrowsCode(() => hex('zzzz', 4), 'INVALID_INPUT', 'hex under tampered RegExp.prototype.exec');
    assert.equal(hex('deadbeef', 8), 'deadbeef');
  } finally {
    RegExp.prototype.exec = origExec;
  }

  // Array.prototype.['0'] setter and prototype methods must not leak or corrupt data/list/randomId.
  const leaked = [];
  const origArrayFrom = Array.from;
  const origIncludes = Array.prototype.includes;
  const origSome = Array.prototype.some;
  const origPadStart = String.prototype.padStart;
  const origNumToString = Number.prototype.toString;
  Object.defineProperty(Array.prototype, '0', { configurable: true, set(v) { leaked.push(v); }, get() { return undefined; } });
  Array.from = () => { throw new Error('TAMPERED_ARRAY_FROM'); };
  Array.prototype.includes = () => { throw new Error('TAMPERED_INCLUDES'); };
  Array.prototype.some = () => { throw new Error('TAMPERED_SOME'); };
  String.prototype.padStart = () => { throw new Error('TAMPERED_PADSTART'); };
  Number.prototype.toString = () => { throw new Error('TAMPERED_TOSTRING'); };
  try {
    const parsedObj = data({ a: 1, b: 2 }, ['a'], ['b']);
    assert.equal(parsedObj.a, 1);
    assert.equal(parsedObj.b, 2);
    const parsedList = list([10, 20], 4);
    assert.equal(parsedList[0], 10);
    assert.equal(parsedList[1], 20);
    const id = randomId((buf) => { buf.fill(0x5a); });
    assert.equal(id, '5a'.repeat(16));
    assert.equal(leaked.length, 0);
  } finally {
    delete Array.prototype['0'];
    Array.from = origArrayFrom;
    Array.prototype.includes = origIncludes;
    Array.prototype.some = origSome;
    String.prototype.padStart = origPadStart;
    Number.prototype.toString = origNumToString;
  }

  // Bounds validation for list/hex/integer/finite.
  assertThrowsCode(() => list([], -1), 'INVALID_INPUT', 'list negative limit');
  assertThrowsCode(() => list([], -0), 'INVALID_INPUT', 'list -0 limit');
  assertThrowsCode(() => hex('ab', 0), 'INVALID_INPUT', 'hex 0 length');
  assertThrowsCode(() => hex('ab', -2), 'INVALID_INPUT', 'hex negative length');
  assertThrowsCode(() => integer(5, 10, 1), 'INVALID_INPUT', 'integer inverted bounds');
  assertThrowsCode(() => finite(5, 10, 1), 'INVALID_INPUT', 'finite inverted bounds');

  // randomId: hostile fill detaching buffer must yield RNG_UNAVAILABLE, not INVALID_INPUT, and invoke fill detached.
  let fillThis = 'unset';
  assert.equal(randomId(function (buf) { fillThis = this; buf.fill(1); }), '01'.repeat(16));
  assert.equal(fillThis, undefined);
  for (const hostile of [
    (b) => { b.buffer.transfer(); },
    (b) => { b.buffer.transfer(); throw new Error('rng fail'); },
  ]) {
    assertThrowsCode(() => randomId(hostile), 'RNG_UNAVAILABLE', 'randomId detached buffer');
  }

  // webCryptoFill: single globalThis.crypto read + silent all-zero no-op RNG fails even on pre-filled non-zero buffer (M2), and zeroes buffer.
  const origCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  try {
    let reads = 0;
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      get() { reads++; return { getRandomValues() {} }; },
    });
    const staleBuf = new Uint8Array(16).fill(0xaa);
    assertThrowsCode(() => webCryptoFill(staleBuf), 'RNG_UNAVAILABLE', 'webCryptoFill silent zero no-op with stale non-zero input');
    assert.equal(reads, 1, 'globalThis.crypto must be read once');
    assert.ok(staleBuf.every((b) => b === 0), 'webCryptoFill must wipe stale bytes on failure');

    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: null });
    assertThrowsCode(() => webCryptoFill(new Uint8Array(16)), 'RNG_UNAVAILABLE', 'webCryptoFill null crypto');
  } finally {
    Object.defineProperty(globalThis, 'crypto', origCrypto);
  }
});

test('blur.ts, geohash.ts & location-claim.ts hardening: detached RNG buffer, early bounds checks, prototype/Math/Set/String iterator tampering', () => {
  // blurMarker: hostile fill detaching random.buffer must throw RNG_UNAVAILABLE (not INVALID_INPUT) and invoke fill detached.
  let fillThis = 'unset';
  const okBlur = blurMarker(validClaim(), 500, E, 0, 900_000, function (b) { fillThis = this; b.fill(0); });
  assert.equal(okBlur.latE6, 0);
  assert.equal(fillThis, undefined);
  for (const hostile of [
    (b) => { b.buffer.transfer(); },
    (b) => { b.buffer.transfer(); throw new Error('rng boom'); },
  ]) {
    assertThrowsCode(() => blurMarker(validClaim(), 500, E, 0, 900_000, hostile), 'RNG_UNAVAILABLE', 'blurMarker detached buffer');
  }

  // L3: blurMarker validates accuracyM > 0, valid epoch, and expiresAtMs > nowMs before consuming RNG.
  let rngCalls = 0;
  const countFill = (b) => { rngCalls++; b.fill(1); };
  assertThrowsCode(() => blurMarker(validClaim({ accuracyM: 0 }), 500, E, 0, 900_000, countFill), 'INACCURATE', 'blurMarker zero accuracy');
  assertThrowsCode(() => blurMarker(validClaim(), 500, 'not-hex', 0, 900_000, countFill), 'INVALID_INPUT', 'blurMarker invalid epoch');
  assertThrowsCode(() => blurMarker(validClaim(), 500, E, 900_000, 900_000, countFill), 'EXPIRED', 'blurMarker already expired');
  assert.equal(rngCalls, 0);

  // Baseline valid region & non-zero blur output before tampering.
  const baselineRegion = regionFor(validMarker(), 0);
  assert.equal(baselineRegion.ok, true);
  const baselineBlur = blurMarker(validClaim({ lat: 42.6, lon: -5.6 }), 500, E, 0, 900_000, (b) => b.fill(0x5a));

  // Tamper Math, Number, Set.prototype.size, String.prototype.{indexOf,[Symbol.iterator]}, Array.prototype.{map,sort,some,at,0,[Symbol.iterator]}.
  const origMathSin = Math.sin;
  const origMathCos = Math.cos;
  const origMathHypot = Math.hypot;
  const origMathRound = Math.round;
  const origMathSqrt = Math.sqrt;
  const origMathAtan2 = Math.atan2;
  const origNumber = globalThis.Number;
  const origStrIndexOf = String.prototype.indexOf;
  const origStrIter = String.prototype[Symbol.iterator];
  const origArrMap = Array.prototype.map;
  const origArrSort = Array.prototype.sort;
  const origArrSome = Array.prototype.some;
  const origArrAt = Array.prototype.at;
  const origArrIter = Array.prototype[Symbol.iterator];
  const origSetSize = Object.getOwnPropertyDescriptor(Set.prototype, 'size');
  const leaked = [];
  Object.defineProperty(Array.prototype, '0', { configurable: true, set(v) { leaked.push(v); }, get() { return undefined; } });
  Math.sin = () => 0;
  Math.cos = () => 0;
  Math.hypot = () => 0;
  Math.round = () => 0;
  Math.sqrt = () => 0;
  Math.atan2 = () => 0;
  globalThis.Number = () => { throw new Error('TAMPERED_NUMBER'); };
  String.prototype.indexOf = () => 0;
  String.prototype[Symbol.iterator] = () => { throw new Error('TAMPERED_STR_ITER'); };
  Array.prototype.map = () => { throw new Error('TAMPERED_MAP'); };
  Array.prototype.sort = () => { throw new Error('TAMPERED_SORT'); };
  Array.prototype.some = () => false;
  Array.prototype.at = () => { throw new Error('TAMPERED_AT'); };
  Array.prototype[Symbol.iterator] = () => { throw new Error('TAMPERED_ARR_ITER'); };
  Object.defineProperty(Set.prototype, 'size', { configurable: true, get() { return 999; } });
  let reg;
  let tamperedBlur;
  try {
    const encoded = encodeGeohash(42.6, -5.6, 5);
    assert.equal(encoded.ok, true);
    assert.equal(encoded.value, 'ezs42');
    assert.equal(decodeGeohash('ezs42').ok, true);
    const badGeohash = decodeGeohash('!!!!!');
    assert.equal(badGeohash.ok, false);
    assert.equal(badGeohash.error.code, 'INVALID_INPUT');

    reg = regionFor(validMarker(), 0);
    assert.equal(reg.ok, true);

    assert.equal(validateDiscoveryRegion(baselineRegion.value, 0).ok, true);
    // Unsorted cells, duplicate cells, and tampered diagonalM must still fail with INVALID_INPUT under tampering!
    const reversedCells = [
      baselineRegion.value.cells[8],
      baselineRegion.value.cells[7],
      baselineRegion.value.cells[6],
      baselineRegion.value.cells[5],
      baselineRegion.value.cells[4],
      baselineRegion.value.cells[3],
      baselineRegion.value.cells[2],
      baselineRegion.value.cells[1],
      baselineRegion.value.cells[0],
    ];
    const revRes = validateDiscoveryRegion({ ...baselineRegion.value, cells: reversedCells }, 0);
    assert.equal(revRes.ok, false);
    assert.equal(revRes.error.code, 'INVALID_INPUT');
    const diagRes = validateDiscoveryRegion({ ...baselineRegion.value, diagonalM: 1 }, 0);
    assert.equal(diagRes.ok, false);
    assert.equal(diagRes.error.code, 'INVALID_INPUT');

    // blurMarker with non-zero uniform fill matches pre-tamper baseline under Math tampering.
    tamperedBlur = blurMarker(validClaim({ lat: 42.6, lon: -5.6 }), 500, E, 0, 900_000, (b) => b.fill(0x5a));

    // assessClaim velocity check still catches impossible travel under Math tampering!
    const teleport = assessClaim(validClaim({ lat: 1, receivedMonotonicMs: 2000 }), 100_000, 2000, 0, validClaim());
    assert.equal(teleport.ok, true);
    assert.equal(teleport.value.status, 'uncertain');
    assert.equal(teleport.value.reason, 'inconsistent');
    assert.equal(leaked.length, 0);
  } finally {
    delete Array.prototype['0'];
    Math.sin = origMathSin;
    Math.cos = origMathCos;
    Math.hypot = origMathHypot;
    Math.round = origMathRound;
    Math.sqrt = origMathSqrt;
    Math.atan2 = origMathAtan2;
    globalThis.Number = origNumber;
    String.prototype.indexOf = origStrIndexOf;
    String.prototype[Symbol.iterator] = origStrIter;
    Array.prototype.map = origArrMap;
    Array.prototype.sort = origArrSort;
    Array.prototype.some = origArrSome;
    Array.prototype.at = origArrAt;
    Array.prototype[Symbol.iterator] = origArrIter;
    if (origSetSize) Object.defineProperty(Set.prototype, 'size', origSetSize);
  }
  assert.deepEqual(reg.value, baselineRegion.value);
  assert.deepEqual(tamperedBlur, baselineBlur);
});

test('consent.ts hardening: readConsent allow-list, revoke under tampered prototypes, non-stuck revoking, disposed/reentrant grant/explain guards, and detached callbacks', () => {
  const req = (over = {}) => ({
    tradeHash: H,
    recipientKey: K,
    radiusM: 500,
    collect: false,
    shareCoarse: false,
    mapFetch: false,
    directNetwork: false,
    ...over,
  });

  const callbackThisValues = [];
  const track = (fn) => function (...args) { callbackThisValues.push(this); return fn(...args); };
  const clock = { wall: 1_700_000_000_000, mono: 1000 };
  let throwClearOnce = false;
  const ctrlRes = createLocationConsentController({
    isUserGesture: track(() => true),
    isForeground: track(() => true),
    isOwnerCurrent: track(() => true),
    wallNowMs: track(() => clock.wall),
    monotonicNowMs: track(() => clock.mono),
    randomFill: track((b) => b.fill(7)),
    setTimer: track(() => 42),
    clearTimer: track(() => { if (throwClearOnce) { throwClearOnce = false; throw new Error('clearTimer boom'); } }),
  });
  assert.equal(ctrlRes.ok, true);
  const ctrl = ctrlRes.value;

  // 1. Grant consent with ALL 4 permissions set to false; bogus keys must never grant a ConsentScope.
  const ex = ctrl.explain(req());
  assert.equal(ex.ok, true);
  const capRes = ctrl.grant(ex.value);
  assert.equal(capRes.ok, true);
  const cap = capRes.value;

  for (const bogus of ['toString', 'valueOf', 'constructor', 'v', 'sessionId', 'tradeHash', 'expiresAtMs']) {
    assertThrowsCode(() => readConsent(cap, bogus), 'CONSENT_REVOKED', `readConsent bogus permission ${bogus}`);
  }
  for (const perm of ['collect', 'shareCoarse', 'mapFetch', 'directNetwork']) {
    assertThrowsCode(() => readConsent(cap, perm), 'CONSENT_REVOKED', `readConsent denied permission ${perm}`);
  }
  assert.ok(callbackThisValues.length > 0);
  for (const thisVal of callbackThisValues) assert.equal(thisVal, undefined);

  // 2. Non-stuck revoking when clearTimer and cleanup throw inside end(), plus generation-scoped cleanup unregister.
  let genBCleanupCalls = 0;
  const sharedCleanup = () => { genBCleanupCalls++; };
  const unregA = ctrl.registerCleanup(cap, sharedCleanup);
  assert.equal(unregA.ok, true);
  assert.equal(ctrl.registerCleanup(cap, () => { throw new Error('cleanup boom'); }).ok, true);
  throwClearOnce = true;
  ctrl.revoke('pause');
  assert.equal(genBCleanupCalls, 1);
  assert.equal(ctrl.inspect().state, 'paused');

  // Subsequent explain/grant/revoke still work after throwing clearTimer & cleanup during end().
  const ex2 = ctrl.explain(req({ shareCoarse: true }));
  assert.equal(ex2.ok, true);
  const cap2 = ctrl.grant(ex2.value);
  assert.equal(cap2.ok, true);
  assert.equal(ctrl.registerCleanup(cap2.value, sharedCleanup).ok, true);
  // Stale gen A unregister thunk must NOT unregister gen B's cleanup.
  unregA.value();

  // 3. Revoke succeeds under tampered Array.prototype.includes, Set.prototype[Symbol.iterator], and AbortController.prototype.abort.
  const origIncludes = Array.prototype.includes;
  const origSetIter = Set.prototype[Symbol.iterator];
  const origAbort = AbortController.prototype.abort;
  Array.prototype.includes = () => false;
  Set.prototype[Symbol.iterator] = () => { throw new Error('TAMPERED_SET_ITER'); };
  AbortController.prototype.abort = () => { throw new Error('TAMPERED_ABORT'); };
  try {
    ctrl.revoke('lock');
  } finally {
    Array.prototype.includes = origIncludes;
    Set.prototype[Symbol.iterator] = origSetIter;
    AbortController.prototype.abort = origAbort;
  }
  assert.equal(ctrl.inspect().state, 'revoked');
  assert.equal(ctrl.inspect().consent, null);
  assert.equal(genBCleanupCalls, 2);
  assertThrowsCode(() => readConsent(cap2.value, 'shareCoarse'), 'CONSENT_REVOKED', 'revoked cap2');
  ctrl.dispose();

  // 4. M3: explain() must NEVER revive a disposed controller (via cleanup during teardown or wallNowMs callback).
  {
    const c1 = createLocationConsentController({
      isUserGesture: () => true, isForeground: () => true, isOwnerCurrent: () => true,
      wallNowMs: () => 1000, monotonicNowMs: () => 100, randomFill: (b) => b.fill(1),
      setTimer: () => 1, clearTimer: () => {},
    }).value;
    const g1 = c1.grant(c1.explain(req({ shareCoarse: true })).value).value;
    c1.registerCleanup(g1, () => { c1.dispose(); });
    const revived = c1.explain(req({ shareCoarse: true }));
    assert.deepEqual(revived, { ok: false, error: { code: 'CONSENT_REVOKED' } });
    assert.equal(c1.inspect().state, 'revoked');

    let disposeInClock = false;
    let c2;
    c2 = createLocationConsentController({
      isUserGesture: () => true, isForeground: () => true, isOwnerCurrent: () => true,
      wallNowMs: () => { if (disposeInClock) { disposeInClock = false; c2.dispose(); } return 1000; },
      monotonicNowMs: () => 100, randomFill: (b) => b.fill(1),
      setTimer: () => 1, clearTimer: () => {},
    }).value;
    disposeInClock = true;
    const revived2 = c2.explain(req({ shareCoarse: true }));
    assert.deepEqual(revived2, { ok: false, error: { code: 'CONSENT_REVOKED' } });
    assert.equal(c2.inspect().state, 'revoked');
  }

  // 5. M4 + L1 + L2: setTimer never sees premature active consent, reentrant revoke('hide')/dispose() preserves state & generation without double-end,
  // clock advance >= MAX_CONSENT_MS during randomFill refuses grant as expired, and reentrant dispose() during revoke('pause') leaves state === 'revoked'.
  {
    let seenConsentDuringSetTimer = 'unset';
    let clearedHandles = 0;
    let cPause;
    cPause = createLocationConsentController({
      isUserGesture: () => true, isForeground: () => true, isOwnerCurrent: () => true,
      wallNowMs: () => 1000, monotonicNowMs: () => 100, randomFill: (b) => b.fill(2),
      setTimer: () => {
        seenConsentDuringSetTimer = cPause.inspect().consent;
        cPause.revoke('hide');
        return 77;
      },
      clearTimer: () => { clearedHandles++; },
    }).value;
    const exPause = cPause.explain(req({ shareCoarse: true })).value;
    assert.deepEqual(cPause.grant(exPause), { ok: false, error: { code: 'CONSENT_REVOKED' } });
    assert.equal(seenConsentDuringSetTimer, null, 'active consent must not be published before setTimer succeeds');
    assert.equal(clearedHandles, 1);
    assert.equal(cPause.inspect().state, 'paused');
    assert.equal(cPause.inspect().generation, 1);
    cPause.dispose();

    // L1: clock advancing >= MAX_CONSENT_MS during randomFill fails closed with expired state.
    const t = { wall: 1000, mono: 100 };
    const cExp = createLocationConsentController({
      isUserGesture: () => true, isForeground: () => true, isOwnerCurrent: () => true,
      wallNowMs: () => t.wall, monotonicNowMs: () => t.mono,
      randomFill: (b) => { b.fill(3); t.wall += 2_000_000; },
      setTimer: () => 88, clearTimer: () => {},
    }).value;
    const exExp = cExp.explain(req({ shareCoarse: true })).value;
    assert.deepEqual(cExp.grant(exExp), { ok: false, error: { code: 'CONSENT_REVOKED' } });
    assert.equal(cExp.inspect().state, 'expired');
    cExp.dispose();

    // L2: reentrant dispose() inside cleanup during revoke('pause') ends in state === 'revoked'.
    const cDisp = createLocationConsentController({
      isUserGesture: () => true, isForeground: () => true, isOwnerCurrent: () => true,
      wallNowMs: () => 1000, monotonicNowMs: () => 100, randomFill: (b) => b.fill(4),
      setTimer: () => 99, clearTimer: () => {},
    }).value;
    const capDisp = cDisp.grant(cDisp.explain(req({ shareCoarse: true })).value).value;
    cDisp.registerCleanup(capDisp, () => { cDisp.dispose(); });
    cDisp.revoke('pause');
    assert.equal(cDisp.inspect().state, 'revoked');

    // R2-H2: reentrant explain()/grant() during explain() owner callback must fail with CONFLICT, never leaving active !== null while state === 'explaining'.
    let nestedExplainRes;
    let reenterOnce = false;
    let cReenter;
    cReenter = createLocationConsentController({
      isUserGesture: () => true, isForeground: () => true,
      isOwnerCurrent: () => {
        if (reenterOnce) {
          reenterOnce = false;
          nestedExplainRes = cReenter.explain(req({ radiusM: 1000, shareCoarse: true }));
        }
        return true;
      },
      wallNowMs: () => 1000, monotonicNowMs: () => 100, randomFill: (b) => b.fill(5),
      setTimer: () => 100, clearTimer: () => {},
    }).value;
    const initialCap = cReenter.grant(cReenter.explain(req({ shareCoarse: true })).value).value;
    assert.ok(initialCap);
    reenterOnce = true;
    const outerEx = cReenter.explain(req({ radiusM: 500, shareCoarse: true }));
    assert.equal(outerEx.ok, true);
    assert.deepEqual(nestedExplainRes, { ok: false, error: { code: 'CONFLICT' } });
    assert.equal(cReenter.inspect().state, 'explaining');
    assert.equal(cReenter.inspect().consent, null);
    cReenter.dispose();
  }
});

