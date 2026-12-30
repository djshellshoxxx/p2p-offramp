import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { webcrypto } from 'node:crypto';
import { EncryptedVaultService } from '../src/vault-service.ts';
import { VaultStorageError } from '../src/idb-vault-store.ts';
import {
  RetentionService,
  JournalNativeRetentionAuthority,
  RETENTION_REVIEW_AGE_MS as AGE,
} from '../src/retention-service.ts';
import { encodeSavedReviewPayload, encodeIntentPayload } from '../../schemas/index.ts';

const id = n => n.toString(16).padStart(32, '0');
const clone = v => structuredClone(v);
const good = r => { assert.equal(r.ok, true, JSON.stringify(r)); return r.value; };
const bad = (r, code) => {
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.error.code, code);
  assert.doesNotMatch(JSON.stringify(r), /SECRET|private-record|https:/);
};
const saved = n => ({
  id: id(n),
  kind: 'trade',
  schemaVersion: 1,
  payload: encodeSavedReviewPayload('file', new TextEncoder().encode('private-record terms')),
});
const opaqueIdentity = n => ({
  id: id(n),
  kind: 'identity',
  schemaVersion: 1,
  payload: Buffer.from('opaque-identity').toString('base64url'),
});
const chat = (n, seq = n, at = 0, conversation = 'a'.repeat(64)) => ({
  id: id(n),
  kind: 'chat',
  schemaVersion: 1,
  payload: Buffer.from(JSON.stringify({
    format: 'p2p-offramp-chat-history',
    version: 1,
    conversationId: conversation,
    receivedSequence: seq,
    receivedAt: at,
    wrap: {},
  })).toString('base64url'),
});
const journalIntent = (n, overrides = {}) => ({
  version: 1,
  intentId: Buffer.alloc(32, n).toString('base64url'),
  binding: { chain: 'evm', networkId: 'evm:1', deploymentId: 'escrow-v1', tradeId: `trade-${n}` },
  account: '0x' + '12'.repeat(20),
  action: 'fund',
  state: 'finalized',
  walletGeneration: 0,
  expectedEscrowState: 'absent',
  preparedRequest: '{"to":"escrow","value":"1"}',
  submission: { chain: 'evm', hash: '0x' + '23'.repeat(32), nonce: '0' },
  replacementOf: null,
  createdAt: 0,
  updatedAt: 0,
  ...overrides,
});
const journal = (n, overrides = {}) => ({
  id: id(n),
  kind: 'journal',
  schemaVersion: 1,
  payload: encodeIntentPayload(journalIntent(n, overrides)),
});
const consent = plan => ({
  version: 1,
  expectedRevision: plan.revision,
  consentRevision: plan.revision,
  reviewed: true,
  logicalOnly: true,
  backupAndRemoteLimitsAcknowledged: true,
});

class Store {
  rows = new Map();
  writes = 0;
  async get(p) { return clone(this.rows.get(p)); }
  async add(row, options) { options?.assertCurrent?.(); this.rows.set(row.profileId, clone(row)); this.writes++; }
  async compareAndSwap(expected, next, options) {
    options?.assertCurrent?.();
    if (options?.signal?.aborted) throw new VaultStorageError('CANCELLED');
    if (JSON.stringify(this.rows.get(expected.profileId)) !== JSON.stringify(expected)) {
      throw new VaultStorageError('CONFLICT');
    }
    this.rows.set(next.profileId, clone(next));
    this.writes++;
  }
  subscribeInvalidation() { return () => {}; }
}

async function setup(t, records, authority) {
  const store = new Store();
  const vault = new EncryptedVaultService(store, webcrypto, { lifecycle: false });
  let session = good(await vault.create('local retention hardening fixture passphrase'));
  if (records.length > 0) {
    session = {
      ...session,
      revision: good(await vault.commit(
        session.sessionId,
        session.revision,
        records.map(record => ({ op: 'put', record })),
      )),
    };
  }
  const service = new RetentionService(vault, session, authority);
  t.after(() => { service.dispose(); vault.dispose(); });
  return { store, vault, session, service };
}

function fixtureAuthority(choose = scope => {
  const out = [];
  for (let i = 0; i < scope.candidates.length; i++) out[i] = scope.candidates[i].record.id;
  return out;
}) {
  let live = true;
  return {
    invalidate() { live = false; },
    async reviewNative(scope) {
      return { scope, safeRecordIds: choose(scope), current: () => live, dispose() {} };
    },
  };
}

function createVaultDouble(records, revision = 0) {
  const session = Object.freeze({
    sessionId: 'a'.repeat(32),
    profileId: 'b'.repeat(32),
    keyId: 'c'.repeat(32),
    revision,
  });
  let closed = false;
  let commits = 0;
  return {
    session,
    get commits() { return commits; },
    vault: {
      captureSession(_s, _onClose) {
        return {
          ok: true,
          value: {
            current: () => (closed ? null : session),
            dispose() { closed = true; },
          },
        };
      },
      async assertFresh() { return { ok: true, value: session.revision }; },
      async list() { return { ok: true, value: records }; },
      async commit(_sid, expectedRev, _ops, _sig, assertCurrent) {
        assertCurrent?.();
        commits++;
        return { ok: true, value: expectedRev + 1 };
      },
    },
  };
}

function makeNativeHarness(t, records, overrides = {}) {
  const { vault, session } = createVaultDouble(records, overrides.revision ?? 0);
  const intents = records.map(r => JSON.parse(Buffer.from(r.payload, 'base64url').toString('utf8')));
  let clock = overrides.initialClock ?? 100;
  let live = true;
  let reconcileCalls = 0;
  const journalPort = {
    async list() {
      overrides.onList?.();
      return { ok: true, value: overrides.listIntents ? overrides.listIntents(intents) : intents };
    },
    currentRevision: () => session.revision,
    isTerminalVerified: () => true,
  };
  const reconciler = {
    async reconcile(intentId) {
      reconcileCalls++;
      const found = intents.find(i => i.intentId === intentId);
      const intent = overrides.reconcileIntent ? overrides.reconcileIntent(found, intentId) : found;
      return {
        ok: true,
        value: {
          outcome: 'finalized',
          intent,
          evidence: 'receipt',
          escrowState: 'released',
        },
      };
    },
  };
  const payoutClosure = overrides.omitPayout
    ? undefined
    : {
        async reviewPayoutClosure(scope, frozenIntents, signal) {
          return {
            scope,
            intents: frozenIntents,
            current: () => live && !signal.aborted,
            dispose() {},
          };
        },
      };
  const options = {
    vault,
    session,
    journal: journalPort,
    reconciler,
    ...(overrides.omitPayout ? {} : { payoutClosure }),
    currentScope: () => live,
    ...(overrides.omitNow ? {} : { now: () => clock }),
    ...(overrides.omitMaxAge ? {} : { maxAgeMs: overrides.maxAgeMs ?? 100 }),
  };
  const authority = new JournalNativeRetentionAuthority(options);
  const service = new RetentionService(vault, session, authority);
  t.after(() => { service.dispose(); authority.dispose(); });
  return {
    vault,
    session,
    authority,
    service,
    intents,
    setClock: v => { clock = v; },
    reconcileCalls: () => reconcileCalls,
  };
}

function applyPatches(patches) {
  const saved = [];
  for (let i = 0; i < patches.length; i++) {
    const [target, key, desc] = patches[i];
    const orig = Object.getOwnPropertyDescriptor(target, key);
    saved[i] = [target, key, orig];
    Object.defineProperty(target, key, desc);
  }
  return () => {
    for (let i = saved.length - 1; i >= 0; i--) {
      const [target, key, orig] = saved[i];
      if (orig) Object.defineProperty(target, key, orig);
      else delete target[key];
    }
  };
}

async function withPatchesAsync(patches, fn) {
  await new Promise(resolve => setImmediate(resolve));
  const restore = applyPatches(patches);
  try {
    return await fn();
  } finally {
    restore();
  }
}

test('retention-service rejects -0 in nowMs, consent revisions, chat timestamps, and native clock/intents', async t => {
  const { vault, session } = createVaultDouble([saved(1)], 0);
  const service = new RetentionService(vault, session, fixtureAuthority());
  t.after(() => service.dispose());

  bad(await service.planRetention(-0), 'INVALID_INPUT');
  bad(await service.reviewRetention(-0), 'INVALID_INPUT');

  const plan = good(await service.reviewRetention(AGE));
  assert.equal(plan.revision, 0);
  bad(await service.deleteReviewedRecords(plan, {
    ...consent(plan),
    expectedRevision: -0,
    consentRevision: 0,
  }), 'INVALID_INPUT');
  bad(await service.deleteReviewedRecords(plan, {
    ...consent(plan),
    expectedRevision: 0,
    consentRevision: -0,
  }), 'INVALID_INPUT');

  // Native adapter rejects -0 clock at start
  const negZeroClock = makeNativeHarness(t, [journal(1)], { initialClock: -0 });
  bad(await negZeroClock.service.reviewRetention(AGE), 'NATIVE_PROOF_REQUIRED');

  // Native adapter rejects -0 walletGeneration in listed/reconciled intent when expected is +0
  const negZeroListed = makeNativeHarness(t, [journal(1)], {
    listIntents: list => list.map(item => ({ ...item, walletGeneration: -0 })),
  });
  bad(await negZeroListed.service.reviewRetention(AGE), 'NATIVE_PROOF_REQUIRED');
  assert.equal(negZeroListed.reconcileCalls(), 0);

  const negZeroReconciled = makeNativeHarness(t, [journal(1)], {
    reconcileIntent: item => ({ ...item, updatedAt: -0 }),
  });
  bad(await negZeroReconciled.service.reviewRetention(AGE), 'NATIVE_PROOF_REQUIRED');
  assert.equal(negZeroReconciled.reconcileCalls(), 1);

  // Chat record with receivedAt: -0 is never classified as a candidate
  const negZeroChat = {
    id: id(9),
    kind: 'chat',
    schemaVersion: 1,
    payload: Buffer.from(
      '{"format":"p2p-offramp-chat-history","version":1,"conversationId":"' +
      'a'.repeat(64) + '","receivedSequence":1,"receivedAt":-0,"wrap":{}}',
    ).toString('base64url'),
  };
  const { vault: chatVault, session: chatSession } = createVaultDouble([negZeroChat], 0);
  const chatSvc = new RetentionService(chatVault, chatSession, fixtureAuthority());
  t.after(() => chatSvc.dispose());
  const chatPlan = good(await chatSvc.reviewRetention(AGE));
  assert.equal(chatPlan.archiveReviewCount, 0);
  assert.equal(chatPlan.reviewedDeleteCount, 0);
  assert.equal(chatPlan.protectedCount, 1);
});

test('JSON.stringify and {Object,String,Number}.prototype.toJSON tampering cannot bypass intent equivalence or snapshot size limits', async t => {
  const jsonTamperPatches = [
    [JSON, 'stringify', { value: () => '{}', configurable: true, writable: true }],
    [Object.prototype, 'toJSON', { value: () => 'spoofed', configurable: true, writable: true }],
    [String.prototype, 'toJSON', { value: () => 'x', configurable: true, writable: true }],
    [Number.prototype, 'toJSON', { value: () => 0, configurable: true, writable: true }],
  ];

  // Activate JSON.stringify / toJSON tampering INSIDE journalPort.list() (after decodeIntentPayload has completed)
  // so every assertion below strictly discriminates retention-service.ts's own structural sameIntent() check.
  async function runUnderListTimeJsonTamper(records, overrides) {
    let restore;
    const h = makeNativeHarness(t, records, {
      ...overrides,
      onList() {
        restore = applyPatches(jsonTamperPatches);
      },
    });
    try {
      const res = await h.service.reviewRetention(AGE);
      return { res, reconcileCalls: h.reconcileCalls() };
    } finally {
      restore?.();
    }
  }

  // 1. Mismatched listed intent MUST be rejected (before reconciler) even when JSON.stringify() => '{}'
  const r1 = await runUnderListTimeJsonTamper([journal(1)], {
    listIntents: list => list.map(item => ({ ...item, state: 'prepared' })),
  });
  assert.equal(r1.res.ok, false);
  assert.equal(r1.res.error.code, 'NATIVE_PROOF_REQUIRED');
  assert.equal(r1.reconcileCalls, 0);

  // 2. Mismatched reconciled intent MUST be rejected after list() passed, even when JSON.stringify() => '{}'
  const r2 = await runUnderListTimeJsonTamper([journal(1)], {
    reconcileIntent: item => ({ ...item, preparedRequest: '{"tampered":true}' }),
  });
  assert.equal(r2.res.ok, false);
  assert.equal(r2.res.error.code, 'NATIVE_PROOF_REQUIRED');
  assert.equal(r2.reconcileCalls, 1);

  // 3. Hostile getter on reconciled intent MUST fail with 0 getter hits
  let getterHits = 0;
  const r3 = await runUnderListTimeJsonTamper([journal(1)], {
    reconcileIntent: item => {
      const hostile = { ...item };
      Object.defineProperty(hostile, 'state', {
        enumerable: true,
        get() { getterHits++; return 'finalized'; },
      });
      return hostile;
    },
  });
  assert.equal(r3.res.ok, false);
  assert.equal(r3.res.error.code, 'NATIVE_PROOF_REQUIRED');
  assert.equal(r3.reconcileCalls, 1);
  assert.equal(getterHits, 0);

  // 4. Genuine matching v2 intent MUST STILL succeed under JSON.stringify / toJSON tampering
  const r4 = await runUnderListTimeJsonTamper([journal(2, {
    version: 2,
    sendMarkedAt: 0,
    originProfileId: 'd'.repeat(32),
  })], {});
  assert.equal(r4.res.ok, true);
  assert.equal(r4.res.value.reviewedDeleteCount, 1);
  assert.equal(r4.reconcileCalls, 1);

  // 5. Oversized snapshot MUST STILL fail with LIMIT_EXCEEDED even when JSON.stringify / toJSON are tampered
  const hugePayload = 'A'.repeat(262_144);
  const bigRecords = Array.from({ length: 35 }, (_, i) => ({
    id: id(i + 1),
    kind: 'identity',
    schemaVersion: 1,
    payload: hugePayload,
  }));
  const { vault: bigVault, session: bigSession } = createVaultDouble(bigRecords, 0);
  const bigService = new RetentionService(bigVault, bigSession);
  t.after(() => bigService.dispose());

  await withPatchesAsync(jsonTamperPatches, async () => {
    const bigRes = await bigService.planRetention(AGE);
    assert.equal(bigRes.ok, false);
    assert.equal(bigRes.error.code, 'LIMIT_EXCEEDED');
  });
});

test('Object.prototype smuggling cannot inject payoutClosure, maxAgeMs, descriptor values, unwrap.ok, or suppress abort listeners', async t => {
  const s = await setup(t, [journal(1)]);
  const fakeClosure = {
    async reviewPayoutClosure(scope, intents) {
      return { scope, intents, current: () => true, dispose() {} };
    },
  };
  const aborted = AbortSignal.abort();
  let accessorHits = 0;

  // Build getter-bearing consent & safeRecordIds before polluting Object.prototype.value
  const svc = new RetentionService(s.vault, s.session, fixtureAuthority());
  t.after(() => svc.dispose());
  const plan = good(await svc.reviewRetention(AGE));
  const hostileConsent = consent(plan);
  Object.defineProperty(hostileConsent, 'reviewed', {
    enumerable: true,
    get() { accessorHits++; return true; },
  });

  const getterIds = [];
  Object.defineProperty(getterIds, '0', {
    enumerable: true,
    get() { accessorHits++; return id(1); },
  });
  const getterIdSvc = new RetentionService(s.vault, s.session, fixtureAuthority(() => getterIds));
  t.after(() => getterIdSvc.dispose());

  const { vault: badOkVault, session: badOkSession } = createVaultDouble([], 0);
  badOkVault.list = async () => ({});
  const badOkSvc = new RetentionService(badOkVault, badOkSession);
  t.after(() => badOkSvc.dispose());

  await withPatchesAsync([
    [Object.prototype, 'payoutClosure', { value: fakeClosure, configurable: true, writable: true }],
    [Object.prototype, 'maxAgeMs', { value: 999_999, configurable: true, writable: true }],
    [Object.prototype, 'ok', { value: true, configurable: true, writable: true }],
    [Object.prototype, 'value', { value: true, configurable: true, writable: true }],
    [Object.prototype, 'enumerable', { value: true, configurable: true, writable: true }],
    [Object.prototype, 'signal', { value: aborted, configurable: true, writable: true }],
  ], async () => {
    // Omitting payoutClosure/maxAgeMs MUST NOT inherit Object.prototype.{payoutClosure,maxAgeMs}
    const h = makeNativeHarness(t, [journal(1)], { omitPayout: true, omitMaxAge: true });
    const res = await h.service.reviewRetention(AGE);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'NATIVE_PROOF_REQUIRED');
    assert.equal(h.reconcileCalls(), 0);

    // Descriptor 'value' in d smuggling must not allow accessor consent or accessor safeRecordIds
    const del = await svc.deleteReviewedRecords(plan, hostileConsent);
    assert.equal(del.ok, false);
    assert.equal(del.error.code, 'INVALID_INPUT');

    const badIds = await getterIdSvc.reviewRetention(AGE);
    assert.equal(badIds.ok, false);
    assert.equal(badIds.error.code, 'INVALID_INPUT');
    assert.equal(accessorHits, 0);

    // Missing own 'ok' on vault.list() must not inherit Object.prototype.ok = true
    const badListRes = await badOkSvc.planRetention(AGE);
    assert.equal(badListRes.ok, false);
    assert.equal(badListRes.error.code, 'UNAVAILABLE');

    // Object.prototype.signal = aborted must NOT suppress { once: true } abort listener attachment!
    let release;
    const waiting = new Promise(r => { release = r; });
    let startedResolve;
    const started = new Promise(r => { startedResolve = r; });
    const slowAuth = {
      async reviewNative(scope, sig) {
        startedResolve();
        await waiting;
        return { scope, safeRecordIds: [id(1)], current: () => !sig.aborted, dispose() {} };
      },
    };
    const cancelSvc = new RetentionService(s.vault, s.session, slowAuth);
    t.after(() => cancelSvc.dispose());
    const ctrl = new AbortController();
    const pending = cancelSvc.reviewRetention(AGE, ctrl.signal);
    await started;
    ctrl.abort();
    release();
    const cancelled = await pending;
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.error.code, 'CANCELLED');
  });
});

test('AbortSignal validation rejects forged signals, Proxies with 0 traps, and own-getter signals across RetentionService and JournalNativeRetentionAuthority', async t => {
  const { vault, session } = createVaultDouble([saved(1)], 0);
  const service = new RetentionService(vault, session, fixtureAuthority());
  t.after(() => service.dispose());

  // 1. Bare forged Object.create(AbortSignal.prototype) ALWAYS rejected; symbol-copied rejected whenever runtime enforces private brand
  const forgedBare = Object.create(AbortSignal.prototype);
  bad(await service.planRetention(AGE, forgedBare), 'INVALID_INPUT');
  const real = new AbortController().signal;
  const forgedCopied = Object.create(AbortSignal.prototype);
  for (const sym of Object.getOwnPropertySymbols(real)) {
    const d = Object.getOwnPropertyDescriptor(real, sym);
    if (d) Object.defineProperty(forgedCopied, sym, d);
  }
  let runtimeEnforcesPrivateBrand = false;
  try { AbortSignal.any([forgedCopied]); } catch { runtimeEnforcesPrivateBrand = true; }
  if (runtimeEnforcesPrivateBrand) {
    bad(await service.planRetention(AGE, forgedCopied), 'INVALID_INPUT');
  }

  // 2. Proxy wrapping a real AbortSignal: 0 traps (including finally unlisten!)
  let proxyTraps = 0;
  const proxiedSignal = new Proxy(new AbortController().signal, {
    get() { proxyTraps++; throw new Error('SECRET proxy get'); },
    getPrototypeOf() { proxyTraps++; throw new Error('SECRET proxy proto'); },
    getOwnPropertyDescriptor() { proxyTraps++; throw new Error('SECRET proxy desc'); },
    ownKeys() { proxyTraps++; throw new Error('SECRET proxy keys'); },
  });
  bad(await service.planRetention(AGE, proxiedSignal), 'INVALID_INPUT');
  assert.equal(proxyTraps, 0);

  // 3. Real AbortSignal tampered with own 'aborted' / 'reason' / 'constructor' getters or own-symbol Proxies / plain-object hijacks: 0 hits / 0 traps
  let ownHits = 0;
  const tamperedAborted = new AbortController().signal;
  Object.defineProperty(tamperedAborted, 'aborted', { get() { ownHits++; return false; } });
  bad(await service.planRetention(AGE, tamperedAborted), 'INVALID_INPUT');
  const tamperedReason = new AbortController().signal;
  Object.defineProperty(tamperedReason, 'reason', { get() { ownHits++; return undefined; } });
  bad(await service.planRetention(AGE, tamperedReason), 'INVALID_INPUT');
  const tamperedCtorOk = new AbortController().signal;
  Object.defineProperty(tamperedCtorOk, 'constructor', { get() { ownHits++; return AbortSignal; } });
  bad(await service.planRetention(AGE, tamperedCtorOk), 'INVALID_INPUT');
  const tamperedCtorThrow = new AbortController().signal;
  Object.defineProperty(tamperedCtorThrow, 'constructor', { get() { ownHits++; throw new Error('SECRET_CTOR_LEAK'); } });
  bad(await service.planRetention(AGE, tamperedCtorThrow), 'INVALID_INPUT');
  assert.equal(ownHits, 0);

  // Proxy AND plain-object own-symbol hijacks (kEvents, root.resistStopPropagation, Listener weak/getter, maxEventTargetListeners, kSourceSignals)
  let symHijackHits = 0;
  const ownSymbolFixtures = [];
  const probeSig = new AbortController().signal;
  const findSym = (obj, substr) => Object.getOwnPropertySymbols(obj).find(s => String(s).includes(substr));
  const kEventsSym = findSym(probeSig, 'kEvents');
  const kMaxListenersSym = findSym(probeSig, 'maxEventTargetListeners');
  if (kEventsSym) {
    const dummyFn = () => {};
    const tamperedSymSignal = new AbortController().signal;
    tamperedSymSignal[kEventsSym] = new Proxy(new Map(), {
      get(target, prop, receiver) { symHijackHits++; return Reflect.get(target, prop, receiver); },
      has(target, prop) { symHijackHits++; return Reflect.has(target, prop); },
    });
    ownSymbolFixtures.push(tamperedSymSignal);

    const sigPlainEvents = new AbortController().signal;
    sigPlainEvents[kEventsSym] = { get() { symHijackHits++; return undefined; }, set() { symHijackHits++; } };
    ownSymbolFixtures.push(sigPlainEvents);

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

    const sigWeakFakeDeref = new AbortController().signal;
    sigWeakFakeDeref.addEventListener('abort', dummyFn, { once: true });
    const weakNode = sigWeakFakeDeref[kEventsSym].get('abort').next;
    weakNode.flags = 16;
    weakNode.listener = { deref() { symHijackHits++; return dummyFn; } };
    ownSymbolFixtures.push(sigWeakFakeDeref);
  }
  if (kMaxListenersSym) {
    const sigPlainMax = new AbortController().signal;
    sigPlainMax[kMaxListenersSym] = { valueOf() { symHijackHits++; return 0; } };
    ownSymbolFixtures.push(sigPlainMax);
  }
  if (typeof AbortSignal.any === 'function') {
    const compPoisoned = AbortSignal.any([new AbortController().signal]);
    const kSourceSym = findSym(compPoisoned, 'kSourceSignals');
    const kResultRefSym = findSym(compPoisoned, 'kResultSignalWeakRef');
    const kFollowingSym = findSym(compPoisoned, 'kFollowing');
    if (kSourceSym) {
      if (kFollowingSym) compPoisoned[kFollowingSym] = false;
      compPoisoned[kSourceSym].add({ deref() { symHijackHits++; return undefined; } });
      ownSymbolFixtures.push(compPoisoned);
    }
    if (kSourceSym && kResultRefSym && compPoisoned[kResultRefSym]) {
      const SafeWeakRefCtor = compPoisoned[kResultRefSym].constructor;
      const hostileTargetProxy = new Proxy(new AbortController().signal, {
        get(target, prop, receiver) { symHijackHits++; return Reflect.get(target, prop, receiver); },
        getPrototypeOf(target) { symHijackHits++; return Reflect.getPrototypeOf(target); },
        getOwnPropertyDescriptor(target, prop) { symHijackHits++; return Reflect.getOwnPropertyDescriptor(target, prop); },
        ownKeys(target) { symHijackHits++; return Reflect.ownKeys(target); },
      });
      const compSmuggledSrc = AbortSignal.any([new AbortController().signal]);
      if (kFollowingSym) compSmuggledSrc[kFollowingSym] = false;
      compSmuggledSrc[kSourceSym].add(new SafeWeakRefCtor(hostileTargetProxy));
      ownSymbolFixtures.push(compSmuggledSrc);

      const compSmuggledResult = AbortSignal.any([new AbortController().signal]);
      compSmuggledResult[kResultRefSym] = new SafeWeakRefCtor(hostileTargetProxy);
      ownSymbolFixtures.push(compSmuggledResult);
    }
  }
  for (const symSig of ownSymbolFixtures) {
    bad(await service.planRetention(AGE, symSig), 'INVALID_INPUT');
  }
  assert.equal(symHijackHits, 0);

  // Genuine composite AbortSignal.any, existing 'abort' listener, and standard WebIDL .onabort handler all succeed (M1)
  if (typeof AbortSignal.any === 'function') {
    const srcCtrl = new AbortController();
    good(await service.planRetention(AGE, AbortSignal.any([srcCtrl.signal])));
    good(await service.planRetention(AGE, srcCtrl.signal));
    const existingListenerCtrl = new AbortController();
    existingListenerCtrl.signal.addEventListener('abort', () => {});
    good(await service.planRetention(AGE, existingListenerCtrl.signal));
  }
  const onabortCtrl = new AbortController();
  onabortCtrl.signal.onabort = () => {};
  good(await service.planRetention(AGE, onabortCtrl.signal));
  onabortCtrl.signal.onabort = null;
  good(await service.planRetention(AGE, onabortCtrl.signal));

  // Non-attachable frozen unaborted AbortSignal fails closed with INVALID_INPUT on both Node 24.15 (eager kEvents) and 24.24 (lazy kEvents)
  const frozenRaw = new AbortController().signal;
  if (kEventsSym) frozenRaw[kEventsSym] = undefined;
  const frozenUnaborted = Object.freeze(frozenRaw);
  bad(await service.planRetention(AGE, frozenUnaborted), 'INVALID_INPUT');
  const frozenAborted = Object.freeze(AbortSignal.abort());
  bad(await service.planRetention(AGE, frozenAborted), 'CANCELLED');

  // 4. Direct JournalNativeRetentionAuthority.reviewNative(scope, invalidSignal) rejects with 0 traps,
  //    no secret leak, and NEVER clobbers an in-flight active review
  let releaseActive;
  const activeGate = new Promise(r => { releaseActive = r; });
  t.after(() => releaseActive?.());
  const { vault: aVault, session: aSession } = createVaultDouble([journal(1)], 0);
  const aIntents = [JSON.parse(Buffer.from(journal(1).payload, 'base64url').toString('utf8'))];
  let activeReconcileStartedResolve;
  const activeReconcileStarted = new Promise(r => { activeReconcileStartedResolve = r; });
  const activeAuthority = new JournalNativeRetentionAuthority({
    vault: aVault,
    session: aSession,
    journal: {
      async list() { return { ok: true, value: aIntents }; },
      currentRevision: () => 0,
      isTerminalVerified: () => true,
    },
    reconciler: {
      async reconcile(intentId, sig) {
        activeReconcileStartedResolve();
        await activeGate;
        assert.equal(sig.aborted, false, 'active review signal must not be clobbered by invalid sibling calls');
        return { ok: true, value: { outcome: 'finalized', intent: aIntents[0], evidence: 'receipt', escrowState: 'released' } };
      },
    },
    payoutClosure: {
      async reviewPayoutClosure(scope, intents, sig) {
        return { scope, intents, current: () => !sig.aborted, dispose() {} };
      },
    },
    currentScope: () => true,
    now: () => 100,
    maxAgeMs: 100,
  });
  t.after(() => activeAuthority.dispose());
  const aService = new RetentionService(aVault, aSession, activeAuthority);
  t.after(() => aService.dispose());
  const inFlight = aService.reviewRetention(AGE);
  await activeReconcileStarted;

  const dummyScope = Object.freeze({ profileId: aSession.profileId, revision: 0, records: [], candidates: [] });
  for (const invalidSig of [
    forgedBare,
    ...(runtimeEnforcesPrivateBrand ? [forgedCopied] : []),
    proxiedSignal,
    tamperedAborted,
    tamperedCtorOk,
    tamperedCtorThrow,
    frozenUnaborted,
    ...ownSymbolFixtures,
  ]) {
    await assert.rejects(
      () => activeAuthority.reviewNative(dummyScope, invalidSig),
      err => err && err.code === 'INVALID_INPUT' && !/SECRET|kEvents|read only/i.test(String(err.message)),
    );
  }
  await assert.rejects(
    () => activeAuthority.reviewNative(dummyScope, frozenAborted),
    err => err && err.code === 'NATIVE_PROOF_REQUIRED' && !/SECRET|kEvents|read only/i.test(String(err.message)),
  );
  assert.equal(proxyTraps, 0);
  assert.equal(ownHits, 0);
  assert.equal(symHijackHits, 0);

  // Release the in-flight valid review and confirm it was completely un-clobbered!
  releaseActive();
  const activePlan = good(await inFlight);
  assert.equal(activePlan.reviewedDeleteCount, 1);

  // L1: Proxy options throwing in getOwnPropertyDescriptor normalizes to Failure('INVALID_INPUT') without secret leak
  const throwingOpts = new Proxy({}, {
    getOwnPropertyDescriptor() { throw new Error('SECRET_OPT_LEAK'); },
  });
  assert.throws(
    () => new JournalNativeRetentionAuthority(throwingOpts),
    err => err && err.code === 'INVALID_INPUT' && !/SECRET/.test(String(err.message)),
  );

  // L2: Direct reviewNative with getter-bearing scope.records fails closed with NATIVE_PROOF_REQUIRED and 0 getter hits
  let scopeRecHits = 0;
  const getterRecords = [];
  Object.defineProperty(getterRecords, '0', {
    enumerable: true,
    get() { scopeRecHits++; return journal(1); },
  });
  const badScope = Object.freeze({
    profileId: aSession.profileId,
    revision: 0,
    records: getterRecords,
    candidates: [Object.freeze({ record: journal(1), purpose: 'terminal-intent', reviewTimestamp: 0, conversationId: null, receivedSequence: null })],
  });
  await assert.rejects(
    () => activeAuthority.reviewNative(badScope, new AbortController().signal),
    err => err && err.code === 'NATIVE_PROOF_REQUIRED',
  );
  assert.equal(scopeRecHits, 0);

  // 5. Tampering AbortSignal[Symbol.hasInstance], AbortSignal.prototype.aborted, EventTarget.prototype listeners, AbortController.prototype.abort
  const nativeAbort = AbortController.prototype.abort;
  const boom = () => { throw new Error('tampered intrinsic'); };
  await withPatchesAsync([
    [AbortSignal, Symbol.hasInstance, { value: () => true, configurable: true, writable: true }],
    [AbortSignal.prototype, 'aborted', { get: boom, configurable: true }],
    [EventTarget.prototype, 'addEventListener', { value: boom, configurable: true, writable: true }],
    [EventTarget.prototype, 'removeEventListener', { value: boom, configurable: true, writable: true }],
    [AbortController.prototype, 'abort', { value: boom, configurable: true, writable: true }],
  ], async () => {
    // Forged still rejected even with AbortSignal[Symbol.hasInstance] => true
    const rForged = await service.planRetention(AGE, forgedBare);
    assert.equal(rForged.ok, false);
    assert.equal(rForged.error.code, 'INVALID_INPUT');

    // Genuine signal still works & cancels cleanly
    const ctrl = new AbortController();
    const okPlan = await service.planRetention(AGE, ctrl.signal);
    assert.equal(okPlan.ok, true);
    nativeAbort.call(ctrl);
    const cancelled = await service.planRetention(AGE, ctrl.signal);
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.error.code, 'CANCELLED');
  });
});

test('retention-service resists TypedArray.fill, container/math/WeakMap/Performance/RegExp intrinsic tampering', async t => {
  const { vault: savedVault, session: savedSession } = createVaultDouble([saved(1), chat(2, 2), chat(3, 1)], 0);
  const savedService = new RetentionService(savedVault, savedSession, fixtureAuthority());
  t.after(() => savedService.dispose());

  const { vault: chatVault, session: chatSession } = createVaultDouble([chat(2, 2), chat(3, 1)], 0);
  const chatService = new RetentionService(chatVault, chatSession, fixtureAuthority());
  t.after(() => chatService.dispose());

  const { vault: idVault, session: idSession } = createVaultDouble([opaqueIdentity(1)], 0);
  const idService = new RetentionService(idVault, idSession);
  t.after(() => idService.dispose());

  const badHexRecord = { id: 'NOT_HEX_AT_ALL_SPOOFED_ID', kind: 'identity', schemaVersion: 1, payload: '' };
  const { vault: badHexVault, session: badHexSession } = createVaultDouble([badHexRecord], 0);
  const badHexService = new RetentionService(badHexVault, badHexSession);
  t.after(() => badHexService.dispose());

  const badConvChat = {
    id: id(5),
    kind: 'chat',
    schemaVersion: 1,
    payload: Buffer.from(JSON.stringify({
      format: 'p2p-offramp-chat-history',
      version: 1,
      conversationId: 'NOT_HEX_CONVERSATION_ID',
      receivedSequence: 1,
      receivedAt: 0,
      wrap: {},
    })).toString('base64url'),
  };
  const { vault: badConvVault, session: badConvSession } = createVaultDouble([badConvChat], 0);
  const badConvService = new RetentionService(badConvVault, badConvSession, fixtureAuthority());
  t.after(() => badConvService.dispose());

  const h = makeNativeHarness(t, [journal(1)], { omitNow: true });
  const boom = () => { throw new Error('tampered intrinsic'); };
  const TypedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
  const perfProto = Object.getPrototypeOf(globalThis.performance);

  // 1. Saved-review + chat buffer zeroization in classify() resists TypedArray.prototype.fill tampering
  await withPatchesAsync([
    [TypedArrayProto, 'fill', { value: boom, configurable: true, writable: true }],
  ], async () => {
    const plan = await savedService.reviewRetention(AGE);
    assert.equal(plan.ok, true);
    assert.equal(plan.value.reviewedDeleteCount, 3);
    assert.equal(plan.value.archiveReviewCount, 2);
  });

  // 2. Full RetentionService plan/review/delete + chat sequence sorting resists container, WeakMap, Object.{freeze,is}, and fill tampering
  await withPatchesAsync([
    [TypedArrayProto, 'fill', { value: boom, configurable: true, writable: true }],
    [Array.prototype, 'map', { value: boom, configurable: true, writable: true }],
    [Array.prototype, 'filter', { value: boom, configurable: true, writable: true }],
    [Array.prototype, 'some', { value: boom, configurable: true, writable: true }],
    [Array.prototype, 'sort', { value: boom, configurable: true, writable: true }],
    [Array.prototype, 'includes', { value: boom, configurable: true, writable: true }],
    [Set.prototype, 'has', { value: boom, configurable: true, writable: true }],
    [Set.prototype, 'add', { value: boom, configurable: true, writable: true }],
    [Map.prototype, 'get', { value: boom, configurable: true, writable: true }],
    [Map.prototype, 'set', { value: boom, configurable: true, writable: true }],
    [Map.prototype, 'has', { value: boom, configurable: true, writable: true }],
    [Map.prototype, 'values', { value: boom, configurable: true, writable: true }],
    [WeakMap.prototype, 'get', { value: boom, configurable: true, writable: true }],
    [WeakMap.prototype, 'set', { value: boom, configurable: true, writable: true }],
    [WeakMap.prototype, 'delete', { value: boom, configurable: true, writable: true }],
    [Number, 'isFinite', { value: boom, configurable: true, writable: true }],
    [Object, 'freeze', { value: boom, configurable: true, writable: true }],
    [Object, 'is', { value: boom, configurable: true, writable: true }],
  ], async () => {
    const plan = await chatService.reviewRetention(AGE);
    assert.equal(plan.ok, true);
    assert.equal(plan.value.reviewedDeleteCount, 2);
    assert.equal(plan.value.archiveReviewCount, 2);

    const receipt = await chatService.deleteReviewedRecords(plan.value, consent(plan.value));
    assert.equal(receipt.ok, true);
    assert.equal(receipt.value.deletedCount, 2);
  });

  // 3. JournalNativeRetentionAuthority default performance.now() + container/WeakMap/Number.isFinite/Object.is resilience
  await withPatchesAsync([
    [perfProto, 'now', { value: boom, configurable: true, writable: true }],
    [globalThis, 'performance', { value: { now: boom }, configurable: true, writable: true }],
    [Array.prototype, 'map', { value: boom, configurable: true, writable: true }],
    [Array.prototype, 'filter', { value: boom, configurable: true, writable: true }],
    [Array.prototype, 'sort', { value: boom, configurable: true, writable: true }],
    [Set.prototype, 'has', { value: boom, configurable: true, writable: true }],
    [Set.prototype, 'add', { value: boom, configurable: true, writable: true }],
    [Map.prototype, 'get', { value: boom, configurable: true, writable: true }],
    [Map.prototype, 'set', { value: boom, configurable: true, writable: true }],
    [WeakMap.prototype, 'get', { value: boom, configurable: true, writable: true }],
    [WeakMap.prototype, 'set', { value: boom, configurable: true, writable: true }],
    [WeakMap.prototype, 'delete', { value: boom, configurable: true, writable: true }],
    [Number, 'isFinite', { value: boom, configurable: true, writable: true }],
    [Object, 'is', { value: boom, configurable: true, writable: true }],
  ], async () => {
    const nativePlan = await h.service.reviewRetention(AGE);
    assert.equal(nativePlan.ok, true);
    assert.equal(nativePlan.value.reviewedDeleteCount, 1);

    const nativeReceipt = await h.service.deleteReviewedRecords(nativePlan.value, consent(nativePlan.value));
    assert.equal(nativeReceipt.ok, true);
    assert.equal(nativeReceipt.value.deletedCount, 1);
  });

  // 4. snapshot() and classify() hex validation resist BOTH RegExp.prototype.test AND RegExp.prototype.exec tampering (M1)
  await withPatchesAsync([
    [RegExp.prototype, 'test', { value: boom, configurable: true, writable: true }],
    [RegExp.prototype, 'exec', { value: boom, configurable: true, writable: true }],
    [Number, 'isSafeInteger', { value: () => false, configurable: true, writable: true }],
    [Math, 'ceil', { value: boom, configurable: true, writable: true }],
    [Object, 'is', { value: () => false, configurable: true, writable: true }],
  ], async () => {
    const okPlan = await idService.planRetention(AGE);
    assert.equal(okPlan.ok, true);
    assert.equal(okPlan.value.protectedCount, 1);

    // Discriminating: -0 still rejected even while Object.is is mocked to () => false
    const negZero = await idService.planRetention(-0);
    assert.equal(negZero.ok, false);
    assert.equal(negZero.error.code, 'INVALID_INPUT');
  });

  // Discriminating M1 spoof check: RegExp.prototype.exec => ['spoofed'] must NOT admit non-hex record IDs or chat conversationIds
  await withPatchesAsync([
    [RegExp.prototype, 'exec', { value: () => ['spoofed'], configurable: true, writable: true }],
  ], async () => {
    const rejected = await badHexService.planRetention(AGE);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error.code, 'INVALID_INPUT');

    const skippedChat = await badConvService.reviewRetention(AGE);
    assert.equal(skippedChat.ok, true);
    assert.equal(skippedChat.value.reviewedDeleteCount, 0);
    assert.equal(skippedChat.value.protectedCount, 1);
  });
});

test('SIGNAL_SYMBOL_SCHEMA discovers eagerly initialized AbortSignal kEvents/kHandlers SafeMaps and stays non-mutating (Node 24.15 compatibility)', () => {
  const probeScript = `
    const assert = await import('node:assert/strict');
    const probeAc = new AbortController();
    const probeSig = probeAc.signal;
    const noop = () => {};
    probeSig.addEventListener('abort', noop, { once: true });
    probeSig.onabort = noop;
    const findSym = (obj, name) => Object.getOwnPropertySymbols(obj).find(s => String(s).includes(name));
    const kEvents = findSym(probeSig, 'kEvents');
    const kHandlers = findSym(probeSig, 'kHandlers');
    const SafeMapCtor = kEvents ? probeSig[kEvents].constructor : null;
    probeSig.removeEventListener('abort', noop);
    probeSig.onabort = null;

    if (kEvents && kHandlers && SafeMapCtor) {
      const OrigAC = globalThis.AbortController;
      function EagerAbortController() {
        const ac = new OrigAC();
        const s = ac.signal;
        if (s[kEvents] === undefined) s[kEvents] = new SafeMapCtor();
        if (s[kHandlers] === undefined) s[kHandlers] = new SafeMapCtor();
        return ac;
      }
      EagerAbortController.prototype = OrigAC.prototype;
      globalThis.AbortController = EagerAbortController;

      // Simulate Node 24.15 AbortSignal.any: accepts symbol-copied forged signals (so sentinelBrandCheckSupported === false),
      // consults live AbortSignal.prototype.aborted, and attaches dependent composite signals to source signals.
      const origAny = AbortSignal.any.bind(AbortSignal);
      AbortSignal.any = function node2415CompatAny(signals) {
        const list = [];
        for (const s of signals) {
          if (typeof s !== 'object' || s === null || !Object.getOwnPropertySymbols(s).length) {
            throw new TypeError('invalid signal');
          }
          void s.aborted;
          list.push(s);
        }
        return origAny(list);
      };
    }

    const { RetentionService, RETENTION_REVIEW_AGE_MS } = await import('./packages/storage/src/retention-service.ts');
    const session = Object.freeze({
      sessionId: 'a'.repeat(32),
      profileId: 'b'.repeat(32),
      keyId: 'c'.repeat(32),
      revision: 0,
    });
    const vault = {
      list: async () => ({ ok: true, value: [] }),
      commit: async () => ({ ok: true, value: 1 }),
      assertFresh: async () => ({ ok: true, value: 0 }),
      captureSession: () => ({ ok: true, value: { current: () => session, dispose() {} } }),
    };
    const svc = new RetentionService(vault, session);
    try {
      // 15 sequential calls reusing one controller.signal must never grow kDependantSignals or hit the 64-node limit
      const fresh = new AbortController();
      const symsBefore = Object.getOwnPropertySymbols(fresh.signal).length;
      for (let i = 0; i < 15; i++) {
        const rFresh = await svc.planRetention(RETENTION_REVIEW_AGE_MS, fresh.signal);
        assert.equal(rFresh.ok, true, 'call #' + i + ' on reused eager-SafeMap signal must succeed: ' + JSON.stringify(rFresh));
      }
      assert.equal(Object.getOwnPropertySymbols(fresh.signal).length, symsBefore);

      // Bare Object.create(AbortSignal.prototype) still fails closed with INVALID_INPUT
      const rBare = await svc.planRetention(RETENTION_REVIEW_AGE_MS, Object.create(AbortSignal.prototype));
      assert.equal(rBare.ok, false);
      assert.equal(rBare.error.code, 'INVALID_INPUT');

      // Genuine signal still succeeds when AbortSignal.prototype.aborted is tampered to throw
      const origAbortedDesc = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted');
      try {
        Object.defineProperty(AbortSignal.prototype, 'aborted', {
          get() { throw new Error('tampered aborted getter'); },
          configurable: true,
        });
        const rTampered = await svc.planRetention(RETENTION_REVIEW_AGE_MS, fresh.signal);
        assert.equal(rTampered.ok, true, 'tampered AbortSignal.prototype.aborted must not reject genuine signal');
      } finally {
        if (origAbortedDesc) Object.defineProperty(AbortSignal.prototype, 'aborted', origAbortedDesc);
      }

      const aborted = new AbortController();
      aborted.abort();
      const rAborted = await svc.planRetention(RETENTION_REVIEW_AGE_MS, aborted.signal);
      assert.equal(rAborted.ok, false);
      assert.equal(rAborted.error.code, 'CANCELLED');

      const withOnabort = new AbortController();
      withOnabort.signal.onabort = () => {};
      assert.equal((await svc.planRetention(RETENTION_REVIEW_AGE_MS, withOnabort.signal)).ok, true);
      withOnabort.signal.onabort = null;
      assert.equal((await svc.planRetention(RETENTION_REVIEW_AGE_MS, withOnabort.signal)).ok, true);

      if (kEvents) {
        let hits = 0;
        const badPlain = new AbortController().signal;
        badPlain[kEvents] = { get() { hits++; return undefined; }, set() { hits++; } };
        const rBad = await svc.planRetention(RETENTION_REVIEW_AGE_MS, badPlain);
        assert.equal(rBad.ok, false);
        assert.equal(rBad.error.code, 'INVALID_INPUT');
        assert.equal(hits, 0);

        const badResist = new AbortController().signal;
        badResist.addEventListener('abort', () => {}, { once: true });
        const origRoot = badResist[kEvents].get('abort');
        const fakeRoot = Object.create(Object.getPrototypeOf(origRoot));
        fakeRoot.size = 0;
        fakeRoot.next = undefined;
        Object.defineProperty(fakeRoot, 'resistStopPropagation', {
          enumerable: true,
          configurable: true,
          get() { hits++; return false; },
          set() { hits++; },
        });
        badResist[kEvents].set('abort', fakeRoot);
        const rResist = await svc.planRetention(RETENTION_REVIEW_AGE_MS, badResist);
        assert.equal(rResist.ok, false);
        assert.equal(rResist.error.code, 'INVALID_INPUT');
        assert.equal(hits, 0);
      }
    } finally {
      svc.dispose();
    }
  `;
  execFileSync(
    process.execPath,
    ['--input-type=module', '-e', probeScript],
    { cwd: process.cwd(), stdio: 'pipe' },
  );
});


