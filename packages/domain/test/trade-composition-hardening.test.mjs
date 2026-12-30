import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import { createTradeAuthority } from '../src/authority.ts';
import { createTradeComposition } from '../src/trade-composition.ts';

const binding = Object.freeze({
  chain: 'evm',
  networkId: 'local-evm',
  deploymentId: 'escrow-v1',
  tradeId: 'fixture-trade-hardening-01',
});
const account = '0x' + '33'.repeat(20);
const intentId = Buffer.alloc(32, 7).toString('base64url');
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

function makeAuthority(t, observedAt = 1000) {
  const authority = createTradeAuthority({
    binding,
    generation: 0,
    walletGeneration: 0,
    readValidated: async (_b, req) => ({
      ok: true,
      value: {
        binding,
        generation: req.generation,
        requestSequence: req.requestSequence,
        anchor: { height: '100', hash: '0x' + '34'.repeat(32) },
        state: 'absent',
        finality: 'finalized',
        observedAt,
      },
    }),
  });
  t.after(() => authority.dispose());
  return authority;
}

const origFreeze = Object.freeze;
const origIs = Object.is;
const origIsSafeInteger = Number.isSafeInteger;

function makeFakeAuthority(overrides = {}) {
  let gen = overrides.generation ?? 0;
  let walletGen = overrides.walletGeneration ?? 0;
  return {
    setGeneration(v) { gen = v; },
    setWalletGeneration(v) { walletGen = v; },
    get currentGeneration() { return gen; },
    readView(nowMs) {
      return origFreeze({
        binding: overrides.binding ?? binding,
        walletGeneration: walletGen,
        chain: origFreeze({
          binding,
          generation: gen,
          requestSequence: 1,
          anchor: origFreeze({ height: '100', hash: '0x' + '34'.repeat(32) }),
          state: 'absent',
          finality: 'finalized',
          observedAt: 0,
        }),
        chainHealth: origIsSafeInteger(nowMs) && !origIs(nowMs, -0) && nowMs >= 0 && nowMs < 30_000 ? 'fresh' : 'stale',
        fiatClaim: 'none',
        pendingIntentIds: origFreeze([]),
        ...(overrides.extraView ?? {}),
      });
    },
  };
}

async function withPatchesAsync(patches, fn) {
  await new Promise(resolve => setImmediate(resolve));
  const saved = [];
  for (let i = 0; i < patches.length; i++) {
    const [target, key, desc] = patches[i];
    const orig = Object.getOwnPropertyDescriptor(target, key);
    saved[i] = [target, key, orig];
    Object.defineProperty(target, key, desc);
  }
  try {
    return await fn();
  } finally {
    for (let i = saved.length - 1; i >= 0; i--) {
      const [target, key, orig] = saved[i];
      if (orig) Object.defineProperty(target, key, orig);
      else delete target[key];
    }
  }
}

test('createTradeComposition validates options/ports own-data descriptors, rejects revoked Proxies, and defeats Object.prototype.{now,readView,unresolved} smuggling', async t => {
  const authority = makeAuthority(t, Date.now());
  await authority.refresh(binding);
  const journal = { async unresolved() { return { ok: true, value: [{ intentId }] }; } };

  // Non-object / array / non-plain prototype / revoked Proxy / throwing Proxy options fail closed without leaking secrets
  const revocable = Proxy.revocable({}, {});
  revocable.revoke();
  for (const badOpts of [null, undefined, 'x', [], revocable.proxy, Object.create({ binding, account, authority, journal })]) {
    assert.throws(
      () => createTradeComposition(badOpts),
      err => err instanceof TypeError && err.message === 'Invalid trade composition options.',
    );
  }
  const throwingProxy = new Proxy({}, {
    getOwnPropertyDescriptor() { throw new Error('SECRET_OPTS_LEAK'); },
  });
  assert.throws(
    () => createTradeComposition(throwingProxy),
    err => err instanceof TypeError && !/SECRET_OPTS_LEAK/.test(String(err.message)),
  );

  // Accessor options must be rejected with 0 getter hits
  let getterHits = 0;
  for (const field of ['binding', 'account', 'authority', 'journal', 'now']) {
    const opts = { binding, account, authority, journal, now: () => 1000 };
    Object.defineProperty(opts, field, {
      enumerable: true,
      configurable: true,
      get() { getterHits++; return undefined; },
    });
    assert.throws(() => createTradeComposition(opts));
  }

  // M-3: Throwing getter on authority.readView or Proxy journal must sanitize error & invoke 0 getters
  const badAuthGetter = {
    currentGeneration: 0,
    get readView() { getterHits++; throw new Error('SECRET_AUTHORITY_GETTER'); },
  };
  assert.throws(
    () => createTradeComposition({ binding, account, authority: badAuthGetter, journal }),
    err => err instanceof TypeError && !/SECRET_AUTHORITY_GETTER/.test(String(err.message)),
  );
  const badJournalProxy = new Proxy({}, {
    get() { throw new Error('SECRET_JOURNAL_PROXY'); },
    getOwnPropertyDescriptor() { throw new Error('SECRET_JOURNAL_PROXY'); },
  });
  assert.throws(
    () => createTradeComposition({ binding, account, authority, journal: badJournalProxy }),
    err => err instanceof TypeError && !/SECRET_JOURNAL_PROXY/.test(String(err.message)),
  );
  assert.equal(getterHits, 0);

  // Missing authority / journal / invalid now rejected
  assert.throws(() => createTradeComposition({ binding, account, authority: null, journal }));
  assert.throws(() => createTradeComposition({ binding, account, authority, journal: null }));
  assert.throws(() => createTradeComposition({ binding, account, authority, journal, now: 'not-a-fn' }));

  // M-3: Object.prototype.{readView,unresolved} smuggling cannot make empty {} ports pass validation
  await withPatchesAsync([
    [Object.prototype, 'readView', { value: () => ({}), configurable: true, writable: true }],
    [Object.prototype, 'unresolved', { value: async () => ({ ok: true, value: [] }), configurable: true, writable: true }],
  ], async () => {
    assert.throws(
      () => createTradeComposition({ binding, account, authority: {}, journal }),
      err => err instanceof TypeError && err.message === 'Invalid trade composition options.',
    );
    assert.throws(
      () => createTradeComposition({ binding, account, authority, journal: {} }),
      err => err instanceof TypeError && err.message === 'Invalid trade composition options.',
    );
  });

  // Class-prototype port methods still work (prototype chain stops before Object.prototype)
  class ClassJournal {
    async unresolved() { return { ok: true, value: [{ intentId }] }; }
  }
  const classSvc = createTradeComposition({ binding, account, authority, journal: new ClassJournal(), now: () => Date.now() });
  t.after(() => classSvc.dispose());
  assert.equal((await classSvc.read()).ok, true);

  // Object.prototype.now and Date.now tampering cannot hijack omitted options.now
  let protoNowHits = 0;
  const boom = () => { throw new Error('tampered Date.now'); };
  await withPatchesAsync([
    [Object.prototype, 'now', { value: () => { protoNowHits++; return 0; }, configurable: true, writable: true }],
    [Date, 'now', { value: boom, configurable: true, writable: true }],
  ], async () => {
    const svc = createTradeComposition({ binding, account, authority, journal });
    t.after(() => svc.dispose());
    const res = await svc.read();
    assert.equal(res.ok, true);
    assert.equal(res.value.chainHealth, 'fresh');
    assert.deepEqual(res.value.pendingIntentIds, [intentId]);
  });
  assert.equal(protoNowHits, 0);
});

test('trade-composition validates AbortSignal cross-version with 0 traps, blocks plain-object own-symbol hijacks, protects active reads, and defeats Object.prototype.signal suppression', async t => {
  const authority = makeAuthority(t, 1000);
  await authority.refresh(binding);

  const entered = deferred();
  const gate = deferred();
  t.after(() => gate.resolve());
  let unresolvedCalls = 0;
  let activeSignalAborted = false;
  const journal = {
    async unresolved(_b, _a, sig) {
      unresolvedCalls++;
      entered.resolve();
      await gate.promise;
      activeSignalAborted = sig.aborted;
      return { ok: true, value: [{ intentId }] };
    },
  };
  const service = createTradeComposition({ binding, account, authority, journal, now: () => 1000 });
  t.after(() => service.dispose());

  // Start an active valid read and hold it inside journal.unresolved
  const inFlight = service.read();
  await entered.promise;

  // 1. Bare forged Object.create(AbortSignal.prototype) ALWAYS rejected; symbol-copied rejected whenever runtime enforces private brand
  const forgedBare = Object.create(AbortSignal.prototype);
  const real = new AbortController().signal;
  const forgedCopied = Object.create(AbortSignal.prototype);
  for (const sym of Object.getOwnPropertySymbols(real)) {
    const d = Object.getOwnPropertyDescriptor(real, sym);
    if (d) Object.defineProperty(forgedCopied, sym, d);
  }
  let runtimeEnforcesPrivateBrand = false;
  try { AbortSignal.any([forgedCopied]); } catch { runtimeEnforcesPrivateBrand = true; }

  // 2. Proxy wrapping real AbortSignal: 0 traps
  let proxyTraps = 0;
  const proxiedSignal = new Proxy(new AbortController().signal, {
    get() { proxyTraps++; throw new Error('SECRET_PROXY_GET'); },
    getPrototypeOf() { proxyTraps++; throw new Error('SECRET_PROXY_PROTO'); },
    getOwnPropertyDescriptor() { proxyTraps++; throw new Error('SECRET_PROXY_DESC'); },
    ownKeys() { proxyTraps++; throw new Error('SECRET_PROXY_KEYS'); },
  });

  // 3. Own 'aborted' / 'reason' / 'constructor' getters: 0 hits
  let ownHits = 0;
  const tamperedAborted = new AbortController().signal;
  Object.defineProperty(tamperedAborted, 'aborted', { get() { ownHits++; return false; } });
  const tamperedReason = new AbortController().signal;
  Object.defineProperty(tamperedReason, 'reason', { get() { ownHits++; return undefined; } });
  const tamperedCtorOk = new AbortController().signal;
  Object.defineProperty(tamperedCtorOk, 'constructor', { get() { ownHits++; return AbortSignal; } });
  const tamperedCtorThrow = new AbortController().signal;
  Object.defineProperty(tamperedCtorThrow, 'constructor', { get() { ownHits++; throw new Error('SECRET_CTOR_LEAK'); } });

  // 4. H-1: Own-symbol Proxy AND plain non-Proxy own-symbol hijacks (kEvents, maxEventTargetListeners, kSourceSignals, fake SafeMap root)
  let symHijackHits = 0;
  const ownSymbolFixtures = [];
  const probeSig = new AbortController().signal;
  const findSym = (obj, substr) => Object.getOwnPropertySymbols(obj).find(s => String(s).includes(substr));
  const kEventsSym = findSym(probeSig, 'kEvents');
  const kAbortedSym = findSym(probeSig, 'kAborted');
  const kMaxListenersSym = findSym(probeSig, 'maxEventTargetListeners');

  if (kEventsSym) {
    // 4a. Proxy on kEvents
    const sigProxyEvents = new AbortController().signal;
    sigProxyEvents[kEventsSym] = new Proxy(new Map(), {
      get(target, prop, receiver) { symHijackHits++; return Reflect.get(target, prop, receiver); },
      has(target, prop) { symHijackHits++; return Reflect.has(target, prop); },
    });
    ownSymbolFixtures.push(sigProxyEvents);

    // 4b. Plain non-Proxy object on kEvents attempting to redefine kAborted to throwing getter or drop listener
    const sigPlainEvents = new AbortController().signal;
    sigPlainEvents[kEventsSym] = {
      get() {
        symHijackHits++;
        if (kAbortedSym) {
          Object.defineProperty(sigPlainEvents, kAbortedSym, {
            configurable: true,
            get() { throw new Error('SECRET_UNCAUGHT_REJECT'); },
          });
        }
        return undefined;
      },
      set() { symHijackHits++; },
    };
    ownSymbolFixtures.push(sigPlainEvents);

    // 4c. Real SafeMap with injected fake 'abort' root (trying to hijack Listener.same)
    const sigFakeRoot = new AbortController().signal;
    const dummyFn = () => {};
    sigFakeRoot.addEventListener('abort', dummyFn, { once: true });
    sigFakeRoot.removeEventListener('abort', dummyFn);
    sigFakeRoot[kEventsSym].set('abort', {
      size: 1,
      next: { same() { symHijackHits++; return true; } },
    });
    ownSymbolFixtures.push(sigFakeRoot);

    // 4d. M-R2-1a: root.resistStopPropagation accessor attempting to drop attached listener
    const sigResistAccessor = new AbortController().signal;
    sigResistAccessor.addEventListener('abort', dummyFn, { once: true });
    const origRoot = sigResistAccessor[kEventsSym].get('abort');
    const badRoot = Object.create(Object.getPrototypeOf(origRoot));
    badRoot.size = 0;
    badRoot.next = undefined;
    Object.defineProperty(badRoot, 'resistStopPropagation', {
      enumerable: true,
      configurable: true,
      get() { symHijackHits++; return false; },
      set() { symHijackHits++; this.next = undefined; },
    });
    sigResistAccessor[kEventsSym].set('abort', badRoot);
    ownSymbolFixtures.push(sigResistAccessor);

    // 4e. M-R2-1b: real Listener node with own getter on 'listener'
    const sigListenerGetter = new AbortController().signal;
    sigListenerGetter.addEventListener('abort', dummyFn, { once: true });
    const realNode = sigListenerGetter[kEventsSym].get('abort').next;
    Object.defineProperty(realNode, 'listener', {
      enumerable: true,
      configurable: true,
      get() { symHijackHits++; return dummyFn; },
    });
    ownSymbolFixtures.push(sigListenerGetter);

    // 4f. M-R2-1c: real Listener node with kFlagWeak (16) and fake deref() object
    const sigWeakFakeDeref = new AbortController().signal;
    sigWeakFakeDeref.addEventListener('abort', dummyFn, { once: true });
    const weakNode = sigWeakFakeDeref[kEventsSym].get('abort').next;
    weakNode.flags = 16;
    weakNode.listener = { deref() { symHijackHits++; return dummyFn; } };
    ownSymbolFixtures.push(sigWeakFakeDeref);
  }

  if (kMaxListenersSym) {
    // 4g. Plain non-Proxy object with valueOf() on events.maxEventTargetListeners
    const sigPlainMax = new AbortController().signal;
    sigPlainMax[kMaxListenersSym] = {
      valueOf() { symHijackHits++; return 0; },
    };
    ownSymbolFixtures.push(sigPlainMax);
  }

  // 4h & 4i (M-R2-2): Plain non-Proxy object on kSourceSignals AND poisoned SafeSet element with deref()
  if (typeof AbortSignal.any === 'function') {
    const compTampered = AbortSignal.any([new AbortController().signal]);
    const kSourceSym = findSym(compTampered, 'kSourceSignals');
    if (kSourceSym) {
      compTampered[kSourceSym] = {
        get size() { symHijackHits++; return 1; },
      };
      ownSymbolFixtures.push(compTampered);

      const compPoisonedEl = AbortSignal.any([new AbortController().signal]);
      const kFollowingSym = findSym(compPoisonedEl, 'kFollowing');
      if (kFollowingSym) compPoisonedEl[kFollowingSym] = false;
      compPoisonedEl[kSourceSym].add({ deref() { symHijackHits++; return undefined; } });
      ownSymbolFixtures.push(compPoisonedEl);
    }
  }

  // 5. Frozen unaborted & frozen aborted signals
  const frozenUnaborted = Object.freeze(new AbortController().signal);
  const frozenAborted = Object.freeze(AbortSignal.abort());

  for (const invalidSig of [
    forgedBare,
    ...(runtimeEnforcesPrivateBrand ? [forgedCopied] : []),
    proxiedSignal,
    tamperedAborted,
    tamperedReason,
    tamperedCtorOk,
    tamperedCtorThrow,
    frozenUnaborted,
    ...ownSymbolFixtures,
  ]) {
    const r = await service.read(invalidSig);
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'INVALID_INPUT');
    assert.doesNotMatch(JSON.stringify(r), /SECRET|kEvents|read only/i);
  }
  const rFrozenAborted = await service.read(frozenAborted);
  assert.equal(rFrozenAborted.ok, false);
  assert.equal(rFrozenAborted.error.code, 'CANCELLED');

  assert.equal(proxyTraps, 0);
  assert.equal(ownHits, 0);
  assert.equal(symHijackHits, 0);
  assert.equal(unresolvedCalls, 1, 'invalid signals must never start a journal read');

  // Release the in-flight valid read and confirm it was NEVER clobbered!
  gate.resolve();
  const validRes = await inFlight;
  assert.equal(activeSignalAborted, false);
  assert.equal(validRes.ok, true);
  assert.deepEqual(validRes.value.pendingIntentIds, [intentId]);

  // Genuine composite AbortSignal.any + signal with existing abort listener still accepted!
  if (typeof AbortSignal.any === 'function') {
    const srcCtrl = new AbortController();
    const compValid = AbortSignal.any([srcCtrl.signal]);
    const cleanSvc = createTradeComposition({
      binding,
      account,
      authority,
      journal: { async unresolved() { return { ok: true, value: [{ intentId }] }; } },
      now: () => 1000,
    });
    t.after(() => cleanSvc.dispose());
    assert.equal((await cleanSvc.read(compValid)).ok, true);
    assert.equal((await cleanSvc.read(srcCtrl.signal)).ok, true);
    const existingListenerCtrl = new AbortController();
    existingListenerCtrl.signal.addEventListener('abort', () => {});
    assert.equal((await cleanSvc.read(existingListenerCtrl.signal)).ok, true);
  }

  // 6. Object.prototype.signal = aborted must NOT suppress { once: true } abort listener attachment
  const aborted = AbortSignal.abort();
  await withPatchesAsync([
    [Object.prototype, 'signal', { value: aborted, configurable: true, writable: true }],
  ], async () => {
    const e2 = deferred(), g2 = deferred();
    const svc2 = createTradeComposition({
      binding,
      account,
      authority,
      journal: {
        async unresolved() {
          e2.resolve();
          await g2.promise;
          return { ok: true, value: [] };
        },
      },
      now: () => 1000,
    });
    t.after(() => svc2.dispose());
    const ctrl = new AbortController();
    const pending = svc2.read(ctrl.signal);
    await e2.promise;
    ctrl.abort();
    g2.resolve();
    const cancelled = await pending;
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.error.code, 'CANCELLED');
  });

  // 7. AbortSignal/EventTarget/AbortController intrinsic tampering
  const nativeAbort = AbortController.prototype.abort;
  const boom = () => { throw new Error('tampered intrinsic'); };
  await withPatchesAsync([
    [AbortSignal, Symbol.hasInstance, { value: () => true, configurable: true, writable: true }],
    [AbortSignal.prototype, 'aborted', { get: boom, configurable: true }],
    [EventTarget.prototype, 'addEventListener', { value: boom, configurable: true, writable: true }],
    [EventTarget.prototype, 'removeEventListener', { value: boom, configurable: true, writable: true }],
    [AbortController.prototype, 'abort', { value: boom, configurable: true, writable: true }],
  ], async () => {
    const svc3 = createTradeComposition({
      binding,
      account,
      authority,
      journal: { async unresolved() { return { ok: true, value: [{ intentId }] }; } },
      now: () => 1000,
    });
    t.after(() => svc3.dispose());
    const rForged = await svc3.read(forgedBare);
    assert.equal(rForged.ok, false);
    assert.equal(rForged.error.code, 'INVALID_INPUT');

    const ctrl = new AbortController();
    const rOk = await svc3.read(ctrl.signal);
    assert.equal(rOk.ok, true);
    nativeAbort.call(ctrl);
    const rCan = await svc3.read(ctrl.signal);
    assert.equal(rCan.ok, false);
    assert.equal(rCan.error.code, 'CANCELLED');
  });
});

test('trade-composition rejects NaN/-0 generations, Object.prototype binding/ok/value smuggling, and intrinsic tampering', async t => {
  // 1. M-1: Initial NaN or -0 currentGeneration / walletGeneration MUST fail closed (never publish ok: true)
  for (const badGen of [Number.NaN, -0, -1, '0']) {
    const svcBadGen = createTradeComposition({
      binding,
      account,
      authority: makeFakeAuthority({ generation: badGen, walletGeneration: 0 }),
      journal: { async unresolved() { return { ok: true, value: [] }; } },
      now: () => 1000,
    });
    t.after(() => svcBadGen.dispose());
    assert.equal((await svcBadGen.read()).ok, false);

    const svcBadWallet = createTradeComposition({
      binding,
      account,
      authority: makeFakeAuthority({ generation: 0, walletGeneration: badGen }),
      journal: { async unresolved() { return { ok: true, value: [] }; } },
      now: () => 1000,
    });
    t.after(() => svcBadWallet.dispose());
    assert.equal((await svcBadWallet.read()).ok, false);
  }

  // 2. L-2 discriminating: currentGeneration 0 -> -0 MUST cancel EVEN WHILE Object.is is tampered to () => true!
  const fakeAuthGen = makeFakeAuthority({ generation: 0, walletGeneration: 0 });
  const svcGen = createTradeComposition({
    binding,
    account,
    authority: fakeAuthGen,
    journal: {
      async unresolved() {
        fakeAuthGen.setGeneration(-0);
        return { ok: true, value: [] };
      },
    },
    now: () => 1000,
  });
  t.after(() => svcGen.dispose());
  await withPatchesAsync([
    [Object, 'is', { value: () => true, configurable: true, writable: true }],
  ], async () => {
    const rGen = await svcGen.read();
    assert.equal(rGen.ok, false);
    assert.equal(rGen.error.code, 'CANCELLED');
  });

  // 3. walletGeneration 0 -> -0 during awaited unresolved MUST cancel (even while Object.is => () => true)
  const fakeAuthWallet = makeFakeAuthority({ generation: 0, walletGeneration: 0 });
  const svcWallet = createTradeComposition({
    binding,
    account,
    authority: fakeAuthWallet,
    journal: {
      async unresolved() {
        fakeAuthWallet.setWalletGeneration(-0);
        return { ok: true, value: [] };
      },
    },
    now: () => 1000,
  });
  t.after(() => svcWallet.dispose());
  await withPatchesAsync([
    [Object, 'is', { value: () => true, configurable: true, writable: true }],
  ], async () => {
    const rWallet = await svcWallet.read();
    assert.equal(rWallet.ok, false);
    assert.equal(rWallet.error.code, 'CANCELLED');
  });

  // 4. now() returning -0 degrades freshness to stale (never treats -0 as valid fresh timestamp)
  const realAuth = makeAuthority(t, 0);
  await realAuth.refresh(binding);
  const svcNegZeroNow = createTradeComposition({
    binding,
    account,
    authority: realAuth,
    journal: { async unresolved() { return { ok: true, value: [] }; } },
    now: () => -0,
  });
  t.after(() => svcNegZeroNow.dispose());
  const rNegNow = await svcNegZeroNow.read();
  assert.equal(rNegNow.ok, true);
  assert.equal(rNegNow.value.chainHealth, 'stale');

  // 5. M-2: Object.prototype.{chain,networkId,deploymentId,tradeId} smuggling and getter-bearing view.binding rejected with 0 getter hits
  let bindingGetterHits = 0;
  const getterBinding = {};
  for (const [k, v] of Object.entries(binding)) {
    Object.defineProperty(getterBinding, k, {
      enumerable: true,
      get() { bindingGetterHits++; return v; },
    });
  }
  const svcEmptyBinding = createTradeComposition({
    binding,
    account,
    authority: makeFakeAuthority({ binding: {} }),
    journal: { async unresolved() { return { ok: true, value: [] }; } },
    now: () => 1000,
  });
  const svcGetterBinding = createTradeComposition({
    binding,
    account,
    authority: makeFakeAuthority({ binding: getterBinding }),
    journal: { async unresolved() { return { ok: true, value: [] }; } },
    now: () => 1000,
  });
  t.after(() => { svcEmptyBinding.dispose(); svcGetterBinding.dispose(); });
  await withPatchesAsync([
    [Object.prototype, 'chain', { value: binding.chain, configurable: true, writable: true }],
    [Object.prototype, 'networkId', { value: binding.networkId, configurable: true, writable: true }],
    [Object.prototype, 'deploymentId', { value: binding.deploymentId, configurable: true, writable: true }],
    [Object.prototype, 'tradeId', { value: binding.tradeId, configurable: true, writable: true }],
  ], async () => {
    assert.equal((await svcEmptyBinding.read()).ok, false);
    assert.equal((await svcGetterBinding.read()).ok, false);
  });
  assert.equal(bindingGetterHits, 0);

  // 6. Object.prototype.{ok,value} smuggling & hostile intentId getter rejected with 0 getter hits
  let intentHits = 0;
  const getterIntent = {};
  Object.defineProperty(getterIntent, 'intentId', {
    enumerable: true,
    get() { intentHits++; return intentId; },
  });
  const getterArr = [];
  Object.defineProperty(getterArr, '0', {
    enumerable: true,
    get() { intentHits++; return { intentId }; },
  });
  const badOkSvc = createTradeComposition({
    binding,
    account,
    authority: realAuth,
    journal: { async unresolved() { return {}; } },
    now: () => 1000,
  });
  const getterIntentSvc = createTradeComposition({
    binding,
    account,
    authority: realAuth,
    journal: { async unresolved() { return { ok: true, value: [getterIntent] }; } },
    now: () => 1000,
  });
  const getterArrSvc = createTradeComposition({
    binding,
    account,
    authority: realAuth,
    journal: { async unresolved() { return { ok: true, value: getterArr }; } },
    now: () => 1000,
  });
  t.after(() => { badOkSvc.dispose(); getterIntentSvc.dispose(); getterArrSvc.dispose(); });

  await withPatchesAsync([
    [Object.prototype, 'ok', { value: true, configurable: true, writable: true }],
    [Object.prototype, 'value', { value: [{ intentId }], configurable: true, writable: true }],
    [Object.prototype, 'economicPreparationAllowed', { value: true, configurable: true, writable: true }],
  ], async () => {
    assert.equal((await badOkSvc.read()).ok, false);
    assert.equal((await getterIntentSvc.read()).ok, false);
    assert.equal((await getterArrSvc.read()).ok, false);
  });
  assert.equal(intentHits, 0);

  // 7. Intrinsic tampering (Array.prototype.{map,'0'}, Object.freeze, Object.is)
  const boom = () => { throw new Error('tampered intrinsic'); };
  const fakeAuthClean = makeFakeAuthority({ generation: 0, walletGeneration: 0, extraView: { economicPreparationAllowed: true } });
  const svcClean = createTradeComposition({
    binding,
    account,
    authority: fakeAuthClean,
    journal: { async unresolved() { return { ok: true, value: [{ intentId }] }; } },
    now: () => 1000,
  });
  t.after(() => svcClean.dispose());

  const tamperedOut = await withPatchesAsync([
    [Array.prototype, 'map', { value: boom, configurable: true, writable: true }],
    [Array.prototype, '0', { set: boom, get: () => 'polluted', configurable: true }],
    [Object, 'freeze', { value: boom, configurable: true, writable: true }],
    [Object, 'is', { value: boom, configurable: true, writable: true }],
  ], async () => svcClean.read());
  assert.equal(tamperedOut.ok, true);
  assert.equal(Object.isFrozen(tamperedOut.value), true);
  assert.equal(Object.isFrozen(tamperedOut.value.pendingIntentIds), true);
  assert.deepEqual(tamperedOut.value.pendingIntentIds, [intentId]);
  assert.equal(tamperedOut.value.economicPreparationAllowed, false);
});

test('trade-composition loads cleanly in bare and partial AbortController node:vm contexts without throwing', async () => {
  const { stripTypeScriptTypes } = await import('node:module');
  const srcPath = new URL('../src/trade-composition.ts', import.meta.url);
  const stripped = stripTypeScriptTypes(fs.readFileSync(srcPath, 'utf8'));
  const compiled = stripped
    .replace(/import\s+\{[^}]*\}\s+from\s+['"][^'"]+schemas[^'"]+['"];?/g, 'const { parseTradeBinding, parseIntentAccount } = require("schemas");')
    .replace(/import\s+\{[^}]*\}\s+from\s+['"][^'"]+errors[^'"]+['"];?/g, 'const { createCoreError, createOperationId, normalizeError } = require("errors");')
    .replace(/import\s+type\s+[^;]+;/g, '')
    .replace(/export\s+function\s+createTradeComposition/, 'exports.createTradeComposition = function createTradeComposition');

  for (const variant of ['bare', 'partial-abort-controller']) {
    const mod = { exports: {} };
    const ctx = vm.createContext({
      module: mod,
      exports: mod.exports,
      require(spec) {
        if (spec === 'schemas') {
          return {
            parseTradeBinding: v => v,
            parseIntentAccount: v => v,
          };
        }
        return {
          createOperationId: () => 'op-vm-1',
          createCoreError: (code) => ({ code }),
          normalizeError: () => ({ code: 'UNAVAILABLE' }),
        };
      },
      ...(variant === 'partial-abort-controller'
        ? { AbortController: class FakeAC { signal = { aborted: false }; abort() { this.signal.aborted = true; } } }
        : {}),
    });
    vm.runInContext(compiled, ctx);
    const makeOpts = vm.runInContext(
      '(binding, account, authority, journal, now) => ({ binding, account, authority, journal, now })',
      ctx,
    );
    const svc = mod.exports.createTradeComposition(makeOpts(
      binding,
      account,
      makeFakeAuthority(),
      { async unresolved() { return { ok: true, value: [] }; } },
      () => 1000,
    ));
    const res = await svc.read();
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'UNAVAILABLE');
    const badSigRes = await svc.read({});
    assert.equal(badSigRes.ok, false);
    assert.equal(badSigRes.error.code, 'INVALID_INPUT');
    svc.dispose();
    const disposedRes = await svc.read();
    assert.equal(disposedRes.ok, false);
    assert.equal(disposedRes.error.code, 'CANCELLED');
  }
});
