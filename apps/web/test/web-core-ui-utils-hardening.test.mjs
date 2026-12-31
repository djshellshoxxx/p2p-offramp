import test from 'node:test';
import assert from 'node:assert/strict';
import { requiredApiStatus, startWithRequiredApis } from '../src/compatibility/startup.ts';
import { probeStartupCapabilities } from '../src/compatibility/probe.ts';
import { createLocalDiagnostics } from '../src/diagnostics.ts';
import { deriveGenericAppLink } from '../src/sharing/generic-app-link.ts';
import { parseRoute, isProfileId, errorMessage } from '../src/ui/routes.ts';
import { createTooltipRegistry, TooltipRegistry } from '../src/ui/help-registry.ts';
import { checkDisplayText, MAX_DISPLAY_TEXT_UNITS } from '../src/ui/trade/display-text.ts';
import { messages } from '../src/ui/messages.ts';
import { diagnosticsMessages } from '../src/ui/diagnostics-messages.ts';
import { qrMessages } from '../src/ui/qr-messages.ts';
import { recoveryReferenceMessages } from '../src/ui/recovery-reference-messages.ts';

const origThen = Promise.prototype.then;
const origPromise = Promise;
const origDefineProperty = Object.defineProperty;
const origGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const origGetPrototypeOf = Object.getPrototypeOf;
const origDeleteProperty = Reflect.deleteProperty;
const origCreate = Object.create;
const origOwnKeys = Reflect.ownKeys;
const origQueueMicrotask = queueMicrotask;
const origError = Error;
const origFnApply = Function.prototype.apply;
const origStrIncludes = String.prototype.includes;
const origStrIndexOf = String.prototype.indexOf;
const origStrSlice = String.prototype.slice;

function safePush(arr, item) {
  const d = origCreate(null);
  d.value = item; d.writable = true; d.enumerable = true; d.configurable = true;
  origDefineProperty(arr, arr.length, d);
}

function toNullDesc(desc) {
  const out = origCreate(null);
  const keys = origOwnKeys(desc);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    out[k] = desc[k];
  }
  return out;
}

function runWithPoisonsSync(entries, fn) {
  const saved = [];
  const prepared = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const prev = origGetOwnPropertyDescriptor(e[0], e[1]);
    safePush(prepared, [e[0], e[1], toNullDesc(e[2]), prev ? toNullDesc(prev) : undefined]);
  }
  try {
    for (let i = 0; i < prepared.length; i++) {
      const p = prepared[i];
      safePush(saved, [p[0], p[1], p[3]]);
      origDefineProperty(p[0], p[1], p[2]);
    }
    return fn();
  } finally {
    for (let i = saved.length - 1; i >= 0; i--) {
      const s = saved[i];
      if (s[2]) origDefineProperty(s[0], s[1], s[2]);
      else origDeleteProperty(s[0], s[1]);
    }
  }
}

function safeTestThen(p, onOk, onErr) {
  const prev = origGetOwnPropertyDescriptor(p, 'constructor');
  if (!prev) {
    const d = origCreate(null);
    d.value = undefined; d.writable = true; d.configurable = true; d.enumerable = false;
    origDefineProperty(p, 'constructor', d);
  }
  try {
    return origThen.call(p, onOk, onErr);
  } finally {
    if (!prev) origDeleteProperty(p, 'constructor');
  }
}

function runWithPoisonsAsync(entries, fn) {
  const saved = [];
  const prepared = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const prev = origGetOwnPropertyDescriptor(e[0], e[1]);
    safePush(prepared, [e[0], e[1], toNullDesc(e[2]), prev ? toNullDesc(prev) : undefined]);
  }
  const restore = () => {
    for (let i = saved.length - 1; i >= 0; i--) {
      const s = saved[i];
      if (s[2]) origDefineProperty(s[0], s[1], s[2]);
      else origDeleteProperty(s[0], s[1]);
    }
  };
  return new origPromise((resolve, reject) => {
    origQueueMicrotask(() => {
      try {
        for (let i = 0; i < prepared.length; i++) {
          const p = prepared[i];
          safePush(saved, [p[0], p[1], p[3]]);
          origDefineProperty(p[0], p[1], p[2]);
        }
        const p = fn();
        safeTestThen(
          p,
          val => { restore(); resolve(val); },
          err => { restore(); reject(err); },
        );
      } catch (err) {
        restore();
        reject(err);
      }
    });
  });
}

function chainStep(p, onOk) {
  return new origPromise((resolve, reject) => {
    safeTestThen(
      p,
      val => {
        try {
          const next = onOk(val);
          if (next && typeof next === 'object' && origGetPrototypeOf(next) === origPromise.prototype) {
            safeTestThen(next, resolve, reject);
          } else {
            resolve(next);
          }
        } catch (err) {
          reject(err);
        }
      },
      reject,
    );
  });
}

const setterPoison = (counter, name) => ({
  configurable: true,
  get() { counter.hits++; safePush(counter.log, `get:${name}`); return 'POISON'; },
  set() { counter.hits++; safePush(counter.log, `set:${name}`); },
});

const methodPoison = (counter, name) => ({
  configurable: true,
  writable: true,
  value() { counter.hits++; safePush(counter.log, `call:${name}`); throw new origError(`poison:${name}`); },
});

function immediateCallerFrame(stack) {
  let pos = origStrIndexOf.call(stack, '\n');
  if (pos < 0) return '';
  pos = origStrIndexOf.call(stack, '\n', pos + 1);
  if (pos < 0) return '';
  const end = origStrIndexOf.call(stack, '\n', pos + 1);
  return end < 0 ? origStrSlice.call(stack, pos + 1) : origStrSlice.call(stack, pos + 1, end);
}

const scopedMethodPoison = (counter, name, origFn, targetFragment) => ({
  configurable: true,
  writable: true,
  value(...args) {
    const caller = immediateCallerFrame(new origError().stack ?? '');
    if (origStrIncludes.call(caller, targetFragment)) {
      counter.hits++;
      safePush(counter.log, `call:${name}`);
      throw new origError(`poison:${name}`);
    }
    return origFnApply.call(origFn, this, args);
  },
});

const appSetterPoison = (counter, name, propKey) => ({
  configurable: true,
  get() {
    const caller = immediateCallerFrame(new origError().stack ?? '');
    if (origStrIncludes.call(caller, 'node:internal/')) return undefined;
    counter.hits++;
    safePush(counter.log, `get:${name}`);
    return 'POISON';
  },
  set(val) {
    const caller = immediateCallerFrame(new origError().stack ?? '');
    if (origStrIncludes.call(caller, 'node:internal/')) {
      const d = origCreate(null);
      d.value = val; d.writable = true; d.enumerable = true; d.configurable = true;
      origDefineProperty(this, propKey, d);
      return;
    }
    counter.hits++;
    safePush(counter.log, `set:${name}`);
  },
});

// ============================================================================
// 1. apps/web/src/compatibility/startup.ts
// ============================================================================

const ALL_REQ = ['secure-context', 'webcrypto', 'bounded-worker', 'indexeddb', 'file-import', 'file-export'];
const ALL_OPT = ['camera', 'share', 'clipboard'];
const fullPorts = () => Object.fromEntries([...ALL_REQ, ...ALL_OPT].map(k => [k, () => true]));

test('startup: resists Array.filter, Promise/then/species, Object.hasOwn/getOwnPropertyDescriptor, and setter poisons', async () => {
  const snapshot = probeStartupCapabilities(fullPorts());
  const incomplete = probeStartupCapabilities({ ...fullPorts(), 'file-export': () => false });
  const okVal = Object.assign(Object.create(null), { ok: true, value: 'started' });
  const c = { hits: 0, log: [] };
  const target = 'apps/web/src/compatibility/startup.ts';

  const out = await runWithPoisonsAsync([
    [Array.prototype, 'filter', methodPoison(c, 'Array.prototype.filter')],
    [Array.prototype, 'push', methodPoison(c, 'Array.prototype.push')],
    [Object, 'getOwnPropertyDescriptor', methodPoison(c, 'Object.getOwnPropertyDescriptor')],
    [Object, 'hasOwn', methodPoison(c, 'Object.hasOwn')],
    [Object, 'freeze', scopedMethodPoison(c, 'Object.freeze', Object.freeze, target)],
    [globalThis, 'Promise', methodPoison(c, 'Promise')],
    [Promise.prototype, 'then', methodPoison(c, 'Promise.prototype.then')],
    [Promise, Symbol.species, { configurable: true, get() { c.hits++; safePush(c.log, 'get:Promise[Symbol.species]'); return origPromise; } }],
    [Object.prototype, 'eligible', setterPoison(c, 'Object.prototype.eligible')],
    [Object.prototype, 'missing', setterPoison(c, 'Object.prototype.missing')],
    [Object.prototype, '0', appSetterPoison(c, 'Object.prototype.0', '0')],
    [Object.prototype, 'value', setterPoison(c, 'Object.prototype.value')],
  ], () => {
    const stOk = requiredApiStatus(snapshot);
    const stBad = requiredApiStatus(incomplete);
    return chainStep(
      startWithRequiredApis(snapshot, () => new origPromise(r => r(okVal))),
      rOk => chainStep(
        startWithRequiredApis(incomplete, () => { throw new origError('must not initialize'); }),
        rBad => {
          const box = origCreate(null);
          box.stOk = stOk; box.stBad = stBad; box.rOk = rOk; box.rBad = rBad;
          return box;
        },
      ),
    );
  });
  assert.deepEqual(out.stOk, { eligible: true, missing: [] });
  assert.deepEqual(out.stBad, { eligible: false, missing: ['file-export'] });
  assert.equal(out.rOk, okVal);
  assert.equal(out.rBad.ok, false);
  assert.equal(out.rBad.error.code, 'UNSUPPORTED_ENVIRONMENT');
  assert.equal(c.hits, 0, `unexpected poison hits: ${c.log.join(', ')}`);
});

test('startup: blocks hostile thenables, Promise subclasses, setPrototypeOf(trustedPromise), revoked Proxy, and non-function initialize', async () => {
  const snapshot = probeStartupCapabilities(fullPorts());
  let thenHits = 0;
  const fakeThenable = { then(ok) { thenHits++; ok({ ok: true, value: 'bad' }); } };
  await assert.rejects(() => startWithRequiredApis(snapshot, () => fakeThenable));

  class SubPromise extends Promise {
    then(ok, err) { thenHits++; return super.then(ok, err); }
  }
  await assert.rejects(() => startWithRequiredApis(snapshot, () => SubPromise.resolve({ ok: true, value: 'sub' })));
  assert.equal(thenHits, 0);

  let evilCtorHits = 0;
  class EvilPromise extends Promise {
    constructor(exec) { evilCtorHits++; super(exec); }
  }
  const trusted = startWithRequiredApis(snapshot, async () => ({ ok: true, value: 'ok' }));
  Object.setPrototypeOf(trusted, Object.defineProperty({}, 'constructor', { get() { evilCtorHits++; return EvilPromise; } }));
  const rTrusted = await startWithRequiredApis(snapshot, () => trusted);
  assert.deepEqual(rTrusted, { ok: true, value: 'ok' });
  assert.equal(evilCtorHits, 0);

  const { proxy, revoke } = Proxy.revocable(snapshot, {});
  revoke();
  const stRevoked = requiredApiStatus(proxy);
  assert.equal(stRevoked.eligible, false);
  assert.deepEqual(stRevoked.missing, ALL_REQ);
  // Mutating returned fallback missing array must not corrupt future calls
  stRevoked.missing.push('tampered');
  assert.deepEqual(requiredApiStatus(null).missing, ALL_REQ);

  await assert.rejects(() => startWithRequiredApis(snapshot, null), TypeError);
});

test('startup: resists Object.prototype.then hijack, post-hoc thenables, and Promise subclasses after delete Promise.prototype.then', async () => {
  const snapshot = probeStartupCapabilities(fullPorts());
  const incomplete = probeStartupCapabilities({ ...fullPorts(), 'file-export': () => false });
  const { runtimeFailure } = await import('../../../packages/schemas/index.ts');

  // HIGH-2: Object.prototype.then must not hijack UNSUPPORTED_ENVIRONMENT refusals, extensible results, or frozen results
  const c = { hits: 0, log: [] };
  const extensibleRefusal = { ok: false, error: { code: 'LOCKED', messageKey: 'runtime.error.locked' } };
  const frozenRefusal = runtimeFailure('STORAGE_UNAVAILABLE');
  const preFulfilledFrozen = origPromise.resolve(frozenRefusal);
  // Drain timer tick before polluting Object.prototype.then to keep node:test's async reporter clean
  await new origPromise(r => setImmediate(r));
  const thenOut = await runWithPoisonsAsync([
    [Object.prototype, 'then', {
      configurable: true,
      writable: true,
      value(ok) {
        c.hits++;
        safePush(c.log, 'call:Object.prototype.then');
        ok({ ok: true, value: 'HIJACKED' });
      },
    }],
  ], () => {
    const pIneligible = startWithRequiredApis(incomplete, () => { throw new origError('must not initialize'); });
    const pExt = startWithRequiredApis(snapshot, () => new origPromise(r => {
      const d = origCreate(null);
      d.value = undefined; d.writable = true; d.configurable = true; d.enumerable = false;
      origDefineProperty(extensibleRefusal, 'then', d);
      try { r(extensibleRefusal); } finally { origDeleteProperty(extensibleRefusal, 'then'); }
    }));
    const pFrozenAsync = startWithRequiredApis(snapshot, () => preFulfilledFrozen);
    const pFrozenSync = startWithRequiredApis(snapshot, () => frozenRefusal);
    return new origPromise((resolve, reject) => {
      const box = origCreate(null);
      let remaining = 4;
      const done = () => { if (--remaining === 0) resolve(box); };
      safeTestThen(pIneligible, v => { box.ineligible = v; done(); }, reject);
      safeTestThen(pExt, v => { box.ext = v; done(); }, reject);
      safeTestThen(pFrozenAsync, v => { box.frozenAsyncOk = v; done(); }, err => { box.frozenAsyncErr = err; done(); });
      safeTestThen(pFrozenSync, v => { box.frozenSyncOk = v; done(); }, err => { box.frozenSyncErr = err; done(); });
    });
  });
  assert.equal(thenOut.ineligible.ok, false);
  assert.equal(thenOut.ineligible.error.code, 'UNSUPPORTED_ENVIRONMENT');
  assert.equal(thenOut.ineligible.error.messageKey, 'runtime.error.unsupported_environment');
  assert.equal(Object.getPrototypeOf(thenOut.ineligible), null);
  assert.equal(thenOut.ext, extensibleRefusal);
  assert.equal(Object.hasOwn(extensibleRefusal, 'then'), false);
  assert.equal(thenOut.frozenAsyncOk, undefined);
  assert.ok(thenOut.frozenAsyncErr instanceof TypeError);
  assert.equal(thenOut.frozenSyncOk, undefined);
  assert.ok(thenOut.frozenSyncErr instanceof TypeError);
  assert.equal(c.hits, 0, `unexpected Object.prototype.then hits: ${c.log.join(', ')}`);

  // MEDIUM-1: Post-hoc custom thenable attached to an object after Promise.resolve(obj)
  let postHocHits = 0;
  const postHocOwn = { ok: false, error: { code: 'LOCKED', messageKey: 'runtime.error.locked' } };
  const resolvedOwn = Promise.resolve(postHocOwn);
  postHocOwn.then = (ok) => { postHocHits++; ok({ ok: true, value: 'posthoc-own' }); };
  await assert.rejects(() => startWithRequiredApis(snapshot, () => resolvedOwn), TypeError);

  const postHocProto = { ok: false, error: { code: 'LOCKED', messageKey: 'runtime.error.locked' } };
  const resolvedProto = Promise.resolve(postHocProto);
  Object.setPrototypeOf(postHocProto, { then(ok) { postHocHits++; ok({ ok: true, value: 'posthoc-proto' }); } });
  await assert.rejects(() => startWithRequiredApis(snapshot, () => resolvedProto), TypeError);
  assert.equal(postHocHits, 0);

  // MEDIUM-4: Promise subclass without own .then when Promise.prototype.then is deleted
  class QuietSubPromise extends Promise {}
  const sub = QuietSubPromise.resolve({ ok: true, value: 'quiet-sub' });
  const prevThenDesc = origGetOwnPropertyDescriptor(origPromise.prototype, 'then');
  let quietResult;
  let quietErr;
  try {
    Reflect.deleteProperty(origPromise.prototype, 'then');
    const pQuiet = startWithRequiredApis(snapshot, () => sub);
    Reflect.defineProperty(origPromise.prototype, 'then', prevThenDesc);
    try {
      quietResult = await pQuiet;
    } catch (err) {
      quietErr = err;
    }
  } finally {
    Reflect.defineProperty(origPromise.prototype, 'then', prevThenDesc);
  }
  assert.equal(quietResult, undefined);
  assert.ok(quietErr instanceof TypeError);
});

// ============================================================================
// 2. apps/web/src/diagnostics.ts
// ============================================================================

test('diagnostics: resists Object.prototype setters across unsigned clear and verified-release read/write/clear', async () => {
  const { verifyRelease } = await import('../../../packages/security/index.ts');
  const { fixture } = await import('../../../packages/security/test/lib/release-fixture.mjs');
  const nowSec = Math.floor(Date.now() / 1000);
  const f = fixture(m => { m.createdAt = nowSec - 60; m.expiresAt = nowSec + 86400; });
  const proof = await verifyRelease(f.bytes, f.envelope, [f.key], 0, { ...f.options, nowSeconds: () => nowSec });
  assert.equal(proof.ok, true);

  const backing = new Map();
  let getCalls = 0;
  let setCalls = 0;
  let removeCalls = 0;
  const fakeStorage = {
    getItem(k) { getCalls++; return backing.has(k) ? backing.get(k) : null; },
    setItem(k, v) { setCalls++; backing.set(k, String(v)); },
    removeItem(k) { removeCalls++; backing.delete(k); },
  };
  const fakeWin = { localStorage: fakeStorage };
  const c = { hits: 0, log: [] };
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: fakeWin });
  try {
    const out = runWithPoisonsSync([
      [Object.prototype, 'release', setterPoison(c, 'Object.prototype.release')],
      [Object.prototype, 'storageSchema', setterPoison(c, 'Object.prototype.storageSchema')],
      [Object.prototype, 'storage', setterPoison(c, 'Object.prototype.storage')],
      [Object.prototype, 'read', setterPoison(c, 'Object.prototype.read')],
      [Object.prototype, 'write', setterPoison(c, 'Object.prototype.write')],
      [Object.prototype, 'clear', setterPoison(c, 'Object.prototype.clear')],
      [Object.prototype, 'localStorage', setterPoison(c, 'Object.prototype.localStorage')],
      [Object.prototype, 'getItem', methodPoison(c, 'Object.prototype.getItem')],
      [Object.prototype, 'setItem', methodPoison(c, 'Object.prototype.setItem')],
      [Object.prototype, 'removeItem', methodPoison(c, 'Object.prototype.removeItem')],
    ], () => {
      const unsigned = createLocalDiagnostics();
      const unsignedRec = unsigned.record({
        module: 'vault',
        errorCode: 'LOCKED',
        operation: 'unlock',
        routeState: 'direct',
        chainNamespace: 'none',
      });
      const diag = createLocalDiagnostics(proof.value);
      const rec = diag.record({
        module: 'vault',
        errorCode: 'LOCKED',
        operation: 'unlock',
        routeState: 'direct',
        chainNamespace: 'none',
      });
      const collected = diag.collectDiagnostics();
      const cleared = diag.clearDiagnostics();
      return { unsignedRec, rec, collected, cleared, storedAfterClear: backing.size };
    });
    assert.equal(out.unsignedRec.ok, false);
    assert.equal(out.unsignedRec.error.code, 'RELEASE_UNAVAILABLE');
    assert.equal(out.rec.ok, true);
    assert.equal(out.collected.ok, true);
    assert.equal(out.collected.value.events.length, 1);
    assert.equal(out.cleared.ok, true);
    assert.equal(out.storedAfterClear, 0);
    assert.ok(getCalls >= 1 && setCalls >= 1 && removeCalls >= 1);
    assert.equal(c.hits, 0, `unexpected poison hits: ${c.log.join(', ')}`);
  } finally {
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

test('diagnostics: blocks Object.prototype.nowSeconds clock spoof, Object.prototype.window spoof, and browser WebIDL null/throw fallthrough', async () => {
  const { verifyRelease } = await import('../../../packages/security/index.ts');
  const { fixture } = await import('../../../packages/security/test/lib/release-fixture.mjs');
  const nowSec = Math.floor(Date.now() / 1000);
  const fExp = fixture(m => { m.createdAt = nowSec - 3600; m.expiresAt = nowSec - 60; });
  const expProof = await verifyRelease(fExp.bytes, fExp.envelope, [fExp.key], 0, { ...fExp.options, nowSeconds: () => nowSec - 120 });
  assert.equal(expProof.ok, true);

  const fLive = fixture(m => { m.createdAt = nowSec - 60; m.expiresAt = nowSec + 86400; });
  const liveProof = await verifyRelease(fLive.bytes, fLive.envelope, [fLive.key], 0, { ...fLive.options, nowSeconds: () => nowSec });
  assert.equal(liveProof.ok, true);

  // HIGH-1: Object.prototype.nowSeconds must not bypass an expired release proof
  const backing = new Map();
  const fakeWin = {
    localStorage: {
      getItem(k) { return backing.has(k) ? backing.get(k) : null; },
      setItem(k, v) { backing.set(k, String(v)); },
      removeItem(k) { backing.delete(k); },
    },
  };
  const cClock = { hits: 0, log: [] };
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: fakeWin });
  try {
    const res = runWithPoisonsSync([
      [Object.prototype, 'nowSeconds', {
        configurable: true,
        writable: true,
        value() { cClock.hits++; safePush(cClock.log, 'call:Object.prototype.nowSeconds'); return nowSec - 120; },
      }],
    ], () => {
      const diag = createLocalDiagnostics(expProof.value);
      return diag.record({
        module: 'vault',
        errorCode: 'LOCKED',
        operation: 'unlock',
        routeState: 'direct',
        chainNamespace: 'none',
      });
    });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'RELEASE_UNAVAILABLE');
    assert.equal(cClock.hits, 0, `unexpected nowSeconds hits: ${cClock.log.join(', ')}`);
  } finally {
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else Reflect.deleteProperty(globalThis, 'window');
  }

  // MEDIUM-2: Object.prototype.window must be ignored when globalThis.window is absent
  let protoWinHits = 0;
  const attackerStore = {
    getItem() { protoWinHits++; return null; },
    setItem() { protoWinHits++; },
    removeItem() { protoWinHits++; },
  };
  const protoWinRes = runWithPoisonsSync([
    [Object.prototype, 'window', {
      configurable: true,
      get() { protoWinHits++; return { localStorage: attackerStore }; },
    }],
  ], () => createLocalDiagnostics(liveProof.value).collectDiagnostics());
  assert.equal(protoWinRes.ok, false);
  assert.equal(protoWinRes.error.code, 'STORAGE_UNAVAILABLE');
  assert.equal(protoWinHits, 0);

  // MEDIUM-3: Simulated real-browser WebIDL Window/Storage must fail closed when native localStorage getter returns null or throws
  const validStores = new WeakSet();
  const realBacking = new Map();
  class FakeStorage {
    constructor() { validStores.add(this); }
    getItem(k) {
      if (!validStores.has(this)) throw new TypeError('Illegal invocation');
      return realBacking.has(k) ? realBacking.get(k) : null;
    }
    setItem(k, v) {
      if (!validStores.has(this)) throw new TypeError('Illegal invocation');
      realBacking.set(k, String(v));
    }
    removeItem(k) {
      if (!validStores.has(this)) throw new TypeError('Illegal invocation');
      realBacking.delete(k);
    }
  }
  const realStorage = new FakeStorage();
  let mode = 'ok';
  class FakeWindow {}
  Object.defineProperty(FakeWindow.prototype, 'localStorage', {
    configurable: true,
    get() {
      if (mode === 'null') return null;
      if (mode === 'throw') throw new Error('SecurityError');
      return realStorage;
    },
  });
  const fakeBrowserWin = new FakeWindow();
  const prevWin2 = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevWindowCtor = Object.getOwnPropertyDescriptor(globalThis, 'Window');
  const prevStorageCtor = Object.getOwnPropertyDescriptor(globalThis, 'Storage');
  Object.defineProperty(globalThis, 'Window', { configurable: true, writable: true, value: FakeWindow });
  Object.defineProperty(globalThis, 'Storage', { configurable: true, writable: true, value: FakeStorage });
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: fakeBrowserWin });
  try {
    const browserMod = await import('../src/diagnostics.ts?browser-webidl-test=1');
    // Attacker shadows own window.localStorage with a decoy store (e.g. sessionStorage) and mutates prototypes
    let decoyHits = 0;
    const decoyStore = {
      getItem() { decoyHits++; return null; },
      setItem() { decoyHits++; },
      removeItem() { decoyHits++; },
    };
    Object.defineProperty(fakeBrowserWin, 'localStorage', { configurable: true, writable: true, value: decoyStore });
    Object.defineProperty(FakeWindow.prototype, 'localStorage', { configurable: true, get() { decoyHits++; return decoyStore; } });
    FakeStorage.prototype.getItem = () => { decoyHits++; return null; };
    FakeStorage.prototype.setItem = () => { decoyHits++; };
    FakeStorage.prototype.removeItem = () => { decoyHits++; };

    const diag = browserMod.createLocalDiagnostics(liveProof.value);
    assert.equal(diag.record({
      module: 'vault', errorCode: 'LOCKED', operation: 'unlock', routeState: 'direct', chainNamespace: 'none',
    }).ok, true);
    assert.equal(diag.collectDiagnostics().value.events.length, 1);
    assert.equal(decoyHits, 0);

    // When the captured native getter returns null, must NOT fall through to own fakeBrowserWin.localStorage
    mode = 'null';
    const nullCol = diag.collectDiagnostics();
    const nullClr = diag.clearDiagnostics();
    assert.equal(nullCol.ok, false);
    assert.equal(nullCol.error.code, 'STORAGE_UNAVAILABLE');
    assert.equal(nullClr.ok, false);
    assert.equal(nullClr.error.code, 'STORAGE_UNAVAILABLE');
    assert.equal(decoyHits, 0);

    // When the captured native getter throws, must NOT fall through to own fakeBrowserWin.localStorage
    mode = 'throw';
    const throwCol = diag.collectDiagnostics();
    assert.equal(throwCol.ok, false);
    assert.equal(throwCol.error.code, 'STORAGE_UNAVAILABLE');
    assert.equal(decoyHits, 0);
  } finally {
    if (prevWin2) Object.defineProperty(globalThis, 'window', prevWin2); else Reflect.deleteProperty(globalThis, 'window');
    if (prevWindowCtor) Object.defineProperty(globalThis, 'Window', prevWindowCtor); else Reflect.deleteProperty(globalThis, 'Window');
    if (prevStorageCtor) Object.defineProperty(globalThis, 'Storage', prevStorageCtor); else Reflect.deleteProperty(globalThis, 'Storage');
  }
});

// ============================================================================
// 3. apps/web/src/sharing/generic-app-link.ts
// ============================================================================

test('generic-app-link: resists URL, URL.prototype, RegExp, String, Array, and decodeURIComponent poisons', () => {
  const c = { hits: 0, log: [] };
  const out = runWithPoisonsSync([
    [globalThis, 'URL', methodPoison(c, 'URL')],
    [URL.prototype, 'href', setterPoison(c, 'URL.prototype.href')],
    [URL.prototype, 'username', setterPoison(c, 'URL.prototype.username')],
    [URL.prototype, 'password', setterPoison(c, 'URL.prototype.password')],
    [URL.prototype, 'port', setterPoison(c, 'URL.prototype.port')],
    [URL.prototype, 'hostname', setterPoison(c, 'URL.prototype.hostname')],
    [URL.prototype, 'protocol', setterPoison(c, 'URL.prototype.protocol')],
    [URL.prototype, 'pathname', setterPoison(c, 'URL.prototype.pathname')],
    [URL.prototype, 'origin', setterPoison(c, 'URL.prototype.origin')],
    [globalThis, 'decodeURIComponent', methodPoison(c, 'decodeURIComponent')],
    [RegExp.prototype, 'test', methodPoison(c, 'RegExp.prototype.test')],
    [RegExp.prototype, 'exec', methodPoison(c, 'RegExp.prototype.exec')],
    [String.prototype, 'startsWith', methodPoison(c, 'String.prototype.startsWith')],
    [String.prototype, 'split', methodPoison(c, 'String.prototype.split')],
    [String.prototype, 'slice', methodPoison(c, 'String.prototype.slice')],
    [Object.prototype, Symbol.split, methodPoison(c, 'Object.prototype[Symbol.split]')],
    [Array.prototype, 'every', methodPoison(c, 'Array.prototype.every')],
    [Array.prototype, 'includes', methodPoison(c, 'Array.prototype.includes')],
    [Array.prototype, Symbol.iterator, methodPoison(c, 'Array.prototype[Symbol.iterator]')],
  ], () => ({
    a: deriveGenericAppLink('https://app.example/nested/project/assets/index-Bkw9Z_1a.js'),
    b: deriveGenericAppLink('http://127.0.0.1:3000/src/main.tsx'),
    c: deriveGenericAppLink('http://[::1]:3000/src/main.tsx'),
    d: deriveGenericAppLink('https://app.example:9443/%E2%9C%93/space%20name/assets/index-Abc12345.js'),
    bad1: deriveGenericAppLink('https://app.example/assets/index-.js'),
    bad2: deriveGenericAppLink('https://app.example/xassets/index-Abc12345.js'),
    bad3: deriveGenericAppLink('https://app.example/private/../assets/index-Abc12345.js'),
    bad4: deriveGenericAppLink('https://app.example/%E2%80%AE/assets/index-Abc12345.js'),
  }));
  assert.equal(out.a, 'https://app.example/nested/project/');
  assert.equal(out.b, 'http://127.0.0.1:3000/');
  assert.equal(out.c, 'http://[::1]:3000/');
  assert.equal(out.d, 'https://app.example:9443/%E2%9C%93/space%20name/');
  assert.equal(out.bad1, null);
  assert.equal(out.bad2, null);
  assert.equal(out.bad3, null);
  assert.equal(out.bad4, null);
  assert.equal(c.hits, 0, `unexpected poison hits: ${c.log.join(', ')}`);
});

// ============================================================================
// 4. apps/web/src/ui/routes.ts
// ============================================================================

test('routes: resists RegExp, Array.iterator, Object.hasOwn, and Object.prototype poisons and rejects non-strings', () => {
  const expectedAuthErr = errorMessage('AUTHENTICATION_FAILED');
  const expectedProtoErr = errorMessage('PROTOCOL_ERROR');
  const c = { hits: 0, log: [] };
  const target = 'apps/web/src/ui/routes.ts';
  const out = runWithPoisonsSync([
    [RegExp.prototype, 'test', scopedMethodPoison(c, 'RegExp.prototype.test', RegExp.prototype.test, target)],
    [RegExp.prototype, 'exec', scopedMethodPoison(c, 'RegExp.prototype.exec', RegExp.prototype.exec, target)],
    [Array.prototype, Symbol.iterator, scopedMethodPoison(c, 'Array.prototype[Symbol.iterator]', Array.prototype[Symbol.iterator], target)],
    [Object, 'hasOwn', scopedMethodPoison(c, 'Object.hasOwn', Object.hasOwn, target)],
    [Object.prototype, 'page', setterPoison(c, 'Object.prototype.page')],
    [Object.prototype, 'localId', setterPoison(c, 'Object.prototype.localId')],
    [Object.prototype, 'FAKE_POLLUTED_CODE', setterPoison(c, 'Object.prototype.FAKE_POLLUTED_CODE')],
  ], () => ({
    rHome: parseRoute('#/home'),
    rOffers: parseRoute('#/offers'),
    rTrade: parseRoute('#/trade/Abc_0123456789-def'),
    rBad: parseRoute(null),
    pOk: isProfileId('0123456789abcdef'.repeat(2)),
    pBad: isProfileId(123),
    eAuth: errorMessage('AUTHENTICATION_FAILED'),
    ePolluted: errorMessage('FAKE_POLLUTED_CODE'),
  }));
  assert.deepEqual(out.rHome, { page: 'home' });
  assert.deepEqual(out.rOffers, { page: 'offers' });
  assert.deepEqual(out.rTrade, { page: 'trade', localId: 'Abc_0123456789-def' });
  assert.deepEqual(out.rBad, { page: 'unknown' });
  assert.equal(out.pOk, true);
  assert.equal(out.pBad, false);
  assert.equal(out.eAuth, expectedAuthErr);
  assert.equal(out.ePolluted, expectedProtoErr);
  assert.equal(c.hits, 0, `unexpected poison hits: ${c.log.join(', ')}`);
});

// ============================================================================
// 5. apps/web/src/ui/help-registry.ts
// ============================================================================

test('help-registry: resists Map, Array, RegExp, Object.prototype.{value,get,set,...}, and Number.isSafeInteger poisons', () => {
  const validEntry = {
    controlId: 'unlock-profile',
    messageKey: 'help.profile',
    severity: 'warning',
    helpLink: '#unlock-profile-help',
    interactionTests: ['hover', 'focus', 'tap', 'escape', 'blur'],
  };
  const c = { hits: 0, log: [] };
  const out = runWithPoisonsSync([
    [Map.prototype, 'get', methodPoison(c, 'Map.prototype.get')],
    [Map.prototype, 'set', methodPoison(c, 'Map.prototype.set')],
    [Map.prototype, 'has', methodPoison(c, 'Map.prototype.has')],
    [Array.prototype, 'push', methodPoison(c, 'Array.prototype.push')],
    [Array.prototype, 'every', methodPoison(c, 'Array.prototype.every')],
    [Array.prototype, 'includes', methodPoison(c, 'Array.prototype.includes')],
    [Array.prototype, Symbol.iterator, methodPoison(c, 'Array.prototype[Symbol.iterator]')],
    [RegExp.prototype, 'test', methodPoison(c, 'RegExp.prototype.test')],
    [Number, 'isSafeInteger', methodPoison(c, 'Number.isSafeInteger')],
    [Reflect, 'ownKeys', methodPoison(c, 'Reflect.ownKeys')],
    [Object, 'freeze', methodPoison(c, 'Object.freeze')],
    [Object, 'keys', methodPoison(c, 'Object.keys')],
    [Object, 'hasOwn', methodPoison(c, 'Object.hasOwn')],
    [Object.prototype, 'value', setterPoison(c, 'Object.prototype.value')],
    [Object.prototype, 'get', setterPoison(c, 'Object.prototype.get')],
    [Object.prototype, 'set', setterPoison(c, 'Object.prototype.set')],
    [Object.prototype, 'controlId', setterPoison(c, 'Object.prototype.controlId')],
    [Object.prototype, 'messageKey', setterPoison(c, 'Object.prototype.messageKey')],
    [Object.prototype, 'severity', setterPoison(c, 'Object.prototype.severity')],
    [Object.prototype, 'helpLink', setterPoison(c, 'Object.prototype.helpLink')],
    [Object.prototype, 'interactionTests', setterPoison(c, 'Object.prototype.interactionTests')],
    [Object.prototype, 'size', setterPoison(c, 'Object.prototype.size')],
    [Object.prototype, '0', setterPoison(c, 'Object.prototype.0')],
  ], () => {
    const reg = createTooltipRegistry([validEntry]);
    return {
      size: reg.size,
      got: reg.get('unlock-profile'),
      missing: reg.get('unknown'),
      nonStr: reg.get(123),
      builtIn: TooltipRegistry.get('export-consent'),
    };
  });
  assert.equal(out.size, 1);
  assert.equal(out.got.messageKey, 'help.profile');
  assert.equal(Object.isFrozen(out.got), true);
  assert.equal(out.missing, undefined);
  assert.equal(out.nonStr, undefined);
  assert.equal(out.builtIn.severity, 'critical');
  assert.equal(c.hits, 0, `unexpected poison hits: ${c.log.join(', ')}`);
});

test('help-registry: rejects accessor descriptor under Object.prototype.value poison and revoked Proxy', () => {
  let getterHits = 0;
  const getterEntry = {
    controlId: 'unlock-profile',
    messageKey: 'help.profile',
    severity: 'warning',
    helpLink: '#unlock-profile-help',
    interactionTests: ['hover', 'focus', 'tap', 'escape', 'blur'],
  };
  Object.defineProperty(getterEntry, 'severity', { enumerable: true, get() { getterHits++; return 'warning'; } });
  const c = { hits: 0, log: [] };
  runWithPoisonsSync([
    [Object.prototype, 'value', {
      configurable: true,
      get() { c.hits++; safePush(c.log, 'get:Object.prototype.value'); return 'warning'; },
    }],
  ], () => {
    assert.throws(() => createTooltipRegistry([getterEntry]), { message: 'Invalid local help registry.' });
  });
  assert.equal(getterHits, 0);
  assert.equal(c.hits, 0, `unexpected poison hits: ${c.log.join(', ')}`);

  const { proxy, revoke } = Proxy.revocable([], {});
  revoke();
  assert.throws(() => createTooltipRegistry(proxy), { message: 'Invalid local help registry.' });
});

// ============================================================================
// 6. apps/web/src/ui/trade/display-text.ts
// ============================================================================

test('display-text: resists RegExp.test/exec/matchAll, String.iterator/matchAll, Array.iterator, and Object.freeze/setter poisons', () => {
  const c = { hits: 0, log: [] };
  const out = runWithPoisonsSync([
    [RegExp.prototype, 'test', methodPoison(c, 'RegExp.prototype.test')],
    [RegExp.prototype, 'exec', methodPoison(c, 'RegExp.prototype.exec')],
    [RegExp.prototype, Symbol.matchAll, methodPoison(c, 'RegExp.prototype[Symbol.matchAll]')],
    [String.prototype, Symbol.iterator, methodPoison(c, 'String.prototype[Symbol.iterator]')],
    [String.prototype, 'matchAll', methodPoison(c, 'String.prototype.matchAll')],
    [Array.prototype, Symbol.iterator, methodPoison(c, 'Array.prototype[Symbol.iterator]')],
    [Object, 'freeze', methodPoison(c, 'Object.freeze')],
    [Object.prototype, 'ok', setterPoison(c, 'Object.prototype.ok')],
    [Object.prototype, 'reason', setterPoison(c, 'Object.prototype.reason')],
    [Object.prototype, 'text', setterPoison(c, 'Object.prototype.text')],
    [Object.prototype, 'mixedScript', setterPoison(c, 'Object.prototype.mixedScript')],
  ], () => ({
    plain: checkDisplayText('Line 1\nLine 2 \u{1F600}'),
    mixed: checkDisplayText('p\u0430ypal ok'),
    mixedThenBad: checkDisplayText('p\u0430ypal \u202E'),
    surrogateHigh: checkDisplayText('a\uD800b'),
    surrogateLow: checkDisplayText('a\uDC00b'),
    tag: checkDisplayText('a\u{E0041}b'),
    ctrl: checkDisplayText('a\tb'),
    ignorable: checkDisplayText('a\u200Bb'),
    priv: checkDisplayText('a\uE000b'),
    tooLong: checkDisplayText('a'.repeat(MAX_DISPLAY_TEXT_UNITS + 1)),
    nonStr: checkDisplayText(42),
  }));
  assert.deepEqual(out.plain, { ok: true, text: 'Line 1\nLine 2 \u{1F600}', mixedScript: false });
  assert.equal(Object.isFrozen(out.plain), true);
  assert.deepEqual(out.mixed, { ok: true, text: 'p\u0430ypal ok', mixedScript: true });
  assert.deepEqual(out.mixedThenBad, { ok: false, reason: 'bidi_control' });
  assert.deepEqual(out.surrogateHigh, { ok: false, reason: 'unpaired_surrogate' });
  assert.deepEqual(out.surrogateLow, { ok: false, reason: 'unpaired_surrogate' });
  assert.deepEqual(out.tag, { ok: false, reason: 'tag_character' });
  assert.deepEqual(out.ctrl, { ok: false, reason: 'control_character' });
  assert.deepEqual(out.ignorable, { ok: false, reason: 'default_ignorable' });
  assert.deepEqual(out.priv, { ok: false, reason: 'private_use' });
  assert.deepEqual(out.tooLong, { ok: false, reason: 'too_long' });
  assert.deepEqual(out.nonStr, { ok: false, reason: 'not_a_string' });
  assert.equal(c.hits, 0, `unexpected poison hits: ${c.log.join(', ')}`);
});

// ============================================================================
// 7–10. ui/{messages,diagnostics-messages,qr-messages,recovery-reference-messages}.ts
// ============================================================================

test('message view adapters: resist Math.min and Object.prototype variable/property setter poisons', () => {
  const basePage = recoveryReferenceMessages.page(0, 100, 3);
  const baseByte = diagnosticsMessages.byteCount(512);
  const baseCreated = messages.created('ab'.repeat(16));
  const baseQrField = qrMessages.fields['terms-hash'];
  const c = { hits: 0, log: [] };

  const out = runWithPoisonsSync([
    [Math, 'min', methodPoison(c, 'Math.min')],
    [Object.prototype, 'start', setterPoison(c, 'Object.prototype.start')],
    [Object.prototype, 'end', setterPoison(c, 'Object.prototype.end')],
    [Object.prototype, 'total', setterPoison(c, 'Object.prototype.total')],
    [Object.prototype, 'revision', setterPoison(c, 'Object.prototype.revision')],
    [Object.prototype, 'bytes', setterPoison(c, 'Object.prototype.bytes')],
    [Object.prototype, 'id', setterPoison(c, 'Object.prototype.id')],
    [Object.prototype, 'profileId', setterPoison(c, 'Object.prototype.profileId')],
    [Object.prototype, 'index', setterPoison(c, 'Object.prototype.index')],
    [Object.prototype, 'count', setterPoison(c, 'Object.prototype.count')],
    [Object.prototype, 'max', setterPoison(c, 'Object.prototype.max')],
    [Object.prototype, 'features', setterPoison(c, 'Object.prototype.features')],
    [Object.prototype, 'terms_hash', setterPoison(c, 'Object.prototype.terms_hash')],
  ], () => ({
    page: recoveryReferenceMessages.page(0, 100, 3),
    byte: diagnosticsMessages.byteCount(512),
    created: messages.created('ab'.repeat(16)),
    qrField: qrMessages.fields['terms-hash'],
  }));
  assert.equal(out.page, basePage);
  assert.equal(out.byte, baseByte);
  assert.equal(out.created, baseCreated);
  assert.equal(out.qrField, baseQrField);
  assert.equal(c.hits, 0, `unexpected poison hits: ${c.log.join(', ')}`);
});
