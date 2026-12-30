import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { createDecoyProfile, createDuressController } from '../index.ts';
import { aborted } from '../src/shared.ts';
import { EncryptedVaultService } from '../../storage/src/vault-service.ts';
import { REAL_PASS, DECOY_PASS, val, fail, deferred, FOREIGN, setup, consent, MemoryRows } from './support/native-vault.mjs';
const options = s => ({ vault: s.vault, normalSession: s.session, isCurrent: () => true, now: () => 1000 });
const controller = (t, s, over = {}) => { const c = val(createDuressController({ ...options(s), ...over })); t.after(() => c.dispose()); return c; };
const decoy = async s => { const made = val(await createDecoyProfile(s.vault, DECOY_PASS)); assert.equal(made.initialized, true); return made.decoy; };

test('actual G02 creates independently keyed ciphertext-only decoy without copying real records', async t => {
  const s = await setup(t); val(await s.vault.commit(s.session.sessionId, 0, [{ op: 'put', record: FOREIGN }]));
  const before = structuredClone(s.storage.rows.get(s.session.profileId)), d = await decoy(s), row = s.storage.rows.get(d.profileId);
  assert.notEqual(row.profileId, before.profileId); assert.notEqual(row.keyId, before.keyId); assert.notEqual(row.wrappedKey.salt, before.wrappedKey.salt);
  assert.deepEqual(s.storage.rows.get(s.session.profileId), before); assert.doesNotMatch(JSON.stringify(row), /local-decoy|passphrase|fixture password|foreign future/);
  const opened = val(await s.vault.unlock(d.profileId, DECOY_PASS)), rows = val(await s.vault.list(opened.sessionId));
  assert.equal(rows.length, 1); assert.equal(rows[0].kind, 'preference');
  assert.doesNotMatch(JSON.stringify(d), /sessionId|passphrase|keyId/); assert.equal(Object.isFrozen(d), true);
});
test('enrollment uses actual normal lease, opaque created descriptor and explicit consent; foreign preferences survive', async t => {
  const s = await setup(t), d = await decoy(s), c = controller(t, s);
  val(await s.vault.commit(s.session.sessionId, 0, [{ op: 'put', record: FOREIGN }]));
  fail(await c.enrollDuress({ ...d }, consent), 'UNAUTHORIZED'); fail(await c.enrollDuress(d, { explainedLimits: true, explicit: false }), 'UNAUTHORIZED');
  const receipt = val(await c.enrollDuress(d, consent)); assert.equal(receipt.policyRevision, 1); assert.equal(receipt.persisted, true);
  assert.deepEqual(val(await s.vault.list(s.session.sessionId)).find(r => r.id === FOREIGN.id), FOREIGN);
  fail(createDuressController({ ...options(s), normalSession: { ...s.session, profileId: d.profileId } }), 'LOCKED');
});
test('actual reload stays gated by normal G02 authentication; disabling is revisioned and never deletes data', async t => {
  const s = await setup(t), d = await decoy(s), c = controller(t, s); val(await c.enrollDuress(d, consent)); c.dispose();
  s.vault.lockAll(); fail(createDuressController(options(s)), 'LOCKED');
  const fresh = val(await s.vault.unlock(s.session.profileId, REAL_PASS)), next = controller(t, s, { normalSession: fresh });
  assert.deepEqual(val(await next.load()), { enabled: true, policyRevision: 1 });
  const disabled = val(await next.disableDuress(consent)); assert.equal(disabled.policyRevision, 2); assert.equal(val(await next.load()).enabled, false);
  fail(await next.enterCredential({ purpose: 'decoy', passphrase: DECOY_PASS }, 1), 'CONFLICT');
  assert.equal(s.storage.rows.size, 2); assert.equal(val(await s.vault.list(fresh.sessionId)).length, 1);
});
test('duress locks real sessions before native decoy unlock and exposes only readonly demo metadata', async t => {
  const s = await setup(t), d = await decoy(s), c = controller(t, s); val(await c.enrollDuress(d, consent));
  const before = structuredClone(s.storage.rows.get(s.session.profileId)), unlock = s.vault.unlock.bind(s.vault); let calls = 0;
  s.vault.unlock = async (...args) => { calls++; fail(s.vault.captureSession(s.session, () => {}), 'LOCKED'); return unlock(...args); };
  const view = val(await c.enterCredential({ purpose: 'decoy', passphrase: DECOY_PASS }, 1));
  assert.deepEqual(view, { mode: 'decoy-session', profileId: d.profileId, readOnly: true, demo: true, walletAuthority: false, notificationsHidden: true });
  assert.equal(calls, 1); assert.deepEqual(s.storage.rows.get(s.session.profileId), before); assert.doesNotMatch(JSON.stringify(view), /sessionId|private|keyId/);
  c.lockAll(); assert.equal(c.inspect().phase, 'closed'); assert.equal(c.inspect().notificationsHidden, false);
});
test('wrong decoy credential leaves real data locked, retains source and never creates a normal session', async t => {
  const s = await setup(t), d = await decoy(s), c = controller(t, s); val(await c.enrollDuress(d, consent));
  const before = structuredClone(s.storage.rows.get(s.session.profileId));
  fail(await c.enterCredential({ purpose: 'decoy', passphrase: 'wrong independent decoy passphrase' }, 1), 'UNAUTHORIZED');
  fail(await s.vault.list(s.session.sessionId), 'LOCKED'); assert.deepEqual(s.storage.rows.get(s.session.profileId), before); assert.equal(c.inspect().phase, 'locked-error');
});
test('native decoy with imported real/future records refuses demo exposure instead of silently filtering', async t => {
  const s = await setup(t), d = await decoy(s), c = controller(t, s);
  const opened = val(await s.vault.unlock(d.profileId, DECOY_PASS)); val(await s.vault.commit(opened.sessionId, opened.revision, [{ op: 'put', record: { ...FOREIGN, kind: 'chat' } }]));
  val(await c.enrollDuress(d, consent)); fail(await c.enterCredential({ purpose: 'decoy', passphrase: DECOY_PASS }, 1), 'INTEGRITY_FAILURE');
  assert.equal(c.inspect().phase, 'locked-error'); fail(await s.vault.list(s.session.sessionId), 'LOCKED');
});
test('cancelled ignored native decrypt retains admission through physical drain and cannot revive a session', async t => {
  let wait, entered; const provider = { getRandomValues: b => crypto.getRandomValues(b), subtle: new Proxy(crypto.subtle, { get(target, key) {
    if (key === 'decrypt') return async (...args) => { const result = await target.decrypt(...args); if (wait) { entered.resolve(); await wait.promise; } return result; };
    const value = target[key]; return typeof value === 'function' ? value.bind(target) : value;
  } }) };
  const s = await setup(t, provider), d = await decoy(s), c = controller(t, s); val(await c.enrollDuress(d, consent));
  wait = deferred(); entered = deferred(); const pending = c.enterCredential({ purpose: 'decoy', passphrase: DECOY_PASS }, 1);
  await entered.promise; c.cancel(); fail(await c.load(), 'CONFLICT'); fail(await c.enterCredential({ purpose: 'decoy', passphrase: DECOY_PASS }, 1), 'CONFLICT');
  wait.resolve(); const error = fail(await pending); assert.ok(['LOCKED', 'CANCELLED'].includes(error)); assert.notEqual(c.inspect().phase, 'decoy-session');
  fail(await s.vault.list(s.session.sessionId), 'LOCKED');
});
test('another native service commit is detected by explicit freshness CAS; no instant broadcast is claimed', async t => {
  const s = await setup(t), d = await decoy(s), c = controller(t, s); val(await c.enrollDuress(d, consent));
  const other = new EncryptedVaultService(s.storage, crypto, { lifecycle: false }); t.after(() => other.dispose());
  const opened = val(await other.unlock(s.session.profileId, REAL_PASS)); val(await other.commit(opened.sessionId, opened.revision, [{ op: 'put', record: FOREIGN }]));
  assert.equal(c.inspect().enrolled, true, 'cached state is explicitly point-in-time');
  assert.ok(['CONFLICT', 'LOCKED'].includes(fail(await c.load()))); assert.equal(c.inspect().phase, 'closed');
});
test('hostile metadata/getters, owner retirement and clock failures return fixed errors with no accessor execution', async t => {
  const s = await setup(t), d = await decoy(s); let getters = 0;
  const c = controller(t, s), bad = { explainedLimits: true, get explicit() { getters++; throw Error('PRIVATE_ERROR'); } };
  fail(await c.enrollDuress(d, bad), 'INVALID_INPUT'); assert.equal(getters, 0);
  const owner = { live: true }, retiring = controller(t, s, { isCurrent: () => owner.live }); owner.live = false;
  fail(await retiring.load(), 'LOCKED'); assert.equal(retiring.inspect().phase, 'closed');
  const broken = controller(t, s, { now() { throw new Proxy({}, { getOwnPropertyDescriptor() { throw Error('PRIVATE_ERROR'); } }); } });
  fail(await broken.enrollDuress(d, consent), 'UNAVAILABLE');
});
test('native durable decoy creation remains discoverable when marker initialization is cancelled', async t => {
  const s = await setup(t), abort = new AbortController(); let count = 0;
  s.storage.afterWrite = () => { if (++count === 1) abort.abort(); };
  const made = val(await createDecoyProfile(s.vault, DECOY_PASS, abort.signal));
  assert.equal(made.persisted, true); assert.equal(made.initialized, false); assert.equal(made.decoy, null); assert.equal(s.storage.rows.has(made.profileId), true);
});
test('five decoy credential attempts survive controller replacement; denial still locks real data and never limits normal recovery', async t => {
  const s = await setup(t), d = await decoy(s); let c = controller(t, s); val(await c.enrollDuress(d, consent)); let current = s.session;
  for (let i = 0; i < 5; i++) {
    if (i) { current = val(await s.vault.unlock(s.session.profileId, REAL_PASS)); c = controller(t, s, { normalSession: current }); val(await c.load()); }
    fail(await c.enterCredential({ purpose: 'decoy', passphrase: 'wrong decoy credential fixture' }, 1), 'UNAUTHORIZED'); c.dispose();
  }
  current = val(await s.vault.unlock(s.session.profileId, REAL_PASS)); c = controller(t, s, { normalSession: current }); val(await c.load());
  let unlocks = 0; const unlock = s.vault.unlock.bind(s.vault); s.vault.unlock = (...args) => { unlocks++; return unlock(...args); };
  fail(await c.enterCredential({ purpose: 'decoy', passphrase: DECOY_PASS }, 1), 'LIMIT_EXCEEDED'); assert.equal(unlocks, 0);
  fail(await s.vault.list(current.sessionId), 'LOCKED'); val(await s.vault.unlock(s.session.profileId, REAL_PASS)); assert.equal(unlocks, 1);
});
test('throwing native lease cleanup cannot leak creation diagnostics, retain an unlocked decoy or strand admission', async t => {
  const s = await setup(t), capture = s.vault.captureSession.bind(s.vault), create = s.vault.create.bind(s.vault); let opened, disposals = 0;
  s.vault.create = async (...args) => { const result = await create(...args); if (result.ok) opened = result.value; return result; };
  s.vault.captureSession = (...args) => { const result = capture(...args); if (!result.ok) return result; const lease = result.value;
    return { ok: true, value: { current: () => lease.current(), dispose() { disposals++; lease.dispose(); throw Error('PRIVATE_ERROR_DISPOSE'); } } }; };
  const made = val(await createDecoyProfile(s.vault, DECOY_PASS)); assert.equal(made.initialized, true);
  fail(await s.vault.list(opened.sessionId), 'LOCKED');
  const second = val(await createDecoyProfile(s.vault, DECOY_PASS)); assert.equal(second.initialized, true); assert.notEqual(second.profileId, made.profileId);
  assert.equal(disposals, 2); fail(await s.vault.list(opened.sessionId), 'LOCKED');
});
test('throwing native lease cleanup cannot bypass real lock or remaining owned-decoy cleanup', async t => {
  const s = await setup(t), d = await decoy(s), capture = s.vault.captureSession.bind(s.vault), unlock = s.vault.unlock.bind(s.vault); let opened, disposals = 0;
  s.vault.unlock = async (...args) => { const result = await unlock(...args); if (result.ok) opened = result.value; return result; };
  s.vault.captureSession = (...args) => { const result = capture(...args); if (!result.ok) return result; const lease = result.value;
    return { ok: true, value: { current: () => lease.current(), dispose() { disposals++; lease.dispose(); throw Error('PRIVATE_ERROR_DISPOSE'); } } }; };
  const c = controller(t, s); val(await c.enrollDuress(d, consent));
  val(await c.enterCredential({ purpose: 'decoy', passphrase: DECOY_PASS }, 1)); fail(await s.vault.list(s.session.sessionId), 'LOCKED');
  assert.doesNotThrow(() => c.dispose()); assert.doesNotThrow(() => c.dispose()); assert.equal(disposals, 2);
  fail(await s.vault.list(opened.sessionId), 'LOCKED');
});
test('idle decoy inspection rechecks actual native G02 lifetime even when the browser idle timer is delayed', async () => {
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, 'window'), oldDocument = Object.getOwnPropertyDescriptor(globalThis, 'document'); let vault, c, nativeTime = 0;
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() }); Object.defineProperty(globalThis, 'document', { configurable: true, value: new EventTarget() });
  try {
    vault = new EncryptedVaultService(new MemoryRows(), webcrypto, { now: () => nativeTime }); const session = val(await vault.create(REAL_PASS));
    const made = val(await createDecoyProfile(vault, DECOY_PASS)); c = val(createDuressController({ vault, normalSession: session, isCurrent: () => true, now: () => 1000 }));
    val(await c.enrollDuress(made.decoy, consent)); val(await c.enterCredential({ purpose: 'decoy', passphrase: DECOY_PASS }, 1));
    assert.equal(c.inspect().phase, 'decoy-session'); nativeTime = 300_000;
    assert.equal(c.inspect().phase, 'closed'); assert.equal(c.inspect().notificationsHidden, false);
  } finally {
    c?.dispose(); vault?.dispose();
    if (oldWindow) Object.defineProperty(globalThis, 'window', oldWindow); else delete globalThis.window;
    if (oldDocument) Object.defineProperty(globalThis, 'document', oldDocument); else delete globalThis.document;
  }
});
test('a different native service changing decoy data during decrypt is detected before any demo view', async t => {
  let entered, held; const provider = { getRandomValues: b => webcrypto.getRandomValues(b), subtle: new Proxy(webcrypto.subtle, { get(target, key) {
    if (key === 'decrypt') return async (...args) => { const result = await target.decrypt(...args); if (held) { entered.resolve(); await held.promise; } return result; };
    const value = target[key]; return typeof value === 'function' ? value.bind(target) : value;
  } }) };
  const s = await setup(t, provider), d = await decoy(s), c = controller(t, s); val(await c.enrollDuress(d, consent));
  const other = new EncryptedVaultService(s.storage, webcrypto, { lifecycle: false }); t.after(() => other.dispose());
  const opened = val(await other.unlock(d.profileId, DECOY_PASS)); held = deferred(); entered = deferred();
  const pending = c.enterCredential({ purpose: 'decoy', passphrase: DECOY_PASS }, 1); await entered.promise;
  val(await other.commit(opened.sessionId, opened.revision, [{ op: 'put', record: { ...FOREIGN, kind: 'chat' } }])); held.resolve();
  assert.ok(['LOCKED', 'CONFLICT'].includes(fail(await pending))); assert.notEqual(c.inspect().phase, 'decoy-session');
});
test('late decrypt failure cannot restore notification or phase state after explicit controller retirement', async t => {
  let entered, held; const provider = { getRandomValues: b => webcrypto.getRandomValues(b), subtle: new Proxy(webcrypto.subtle, { get(target, key) {
    if (key === 'decrypt') return async (...args) => { const result = await target.decrypt(...args); if (held) { entered.resolve(); await held.promise; } return result; };
    const value = target[key]; return typeof value === 'function' ? value.bind(target) : value;
  } }) };
  const s = await setup(t, provider), d = await decoy(s), c = controller(t, s); val(await c.enrollDuress(d, consent)); held = deferred(); entered = deferred();
  const pending = c.enterCredential({ purpose: 'decoy', passphrase: DECOY_PASS }, 1); await entered.promise;
  c.lockAll(); assert.equal(c.inspect().phase, 'closed'); assert.equal(c.inspect().notificationsHidden, false); held.resolve(); fail(await pending, 'LOCKED');
  assert.equal(c.inspect().phase, 'closed'); assert.equal(c.inspect().notificationsHidden, false);
});
test('lone surrogate passphrases, malformed normalSession, hostile Proxy traps and -0 timestamps fail with INVALID_INPUT without locking or burning attempts', async t => {
  const s = await setup(t), d = await decoy(s), c = controller(t, s);
  val(await c.enrollDuress(d, consent));
  let creates = 0;
  const create = s.vault.create.bind(s.vault);
  s.vault.create = (...args) => { creates++; return create(...args); };
  fail(await createDecoyProfile(s.vault, 'aaaaaaaaaaaa\ud800'), 'INVALID_INPUT');
  assert.equal(creates, 0);

  let unlocks = 0;
  const unlock = s.vault.unlock.bind(s.vault);
  s.vault.unlock = (...args) => { unlocks++; return unlock(...args); };
  fail(await c.enterCredential({ purpose: 'decoy', passphrase: 'aaaaaaaaaaaa\ud800' }, 1), 'INVALID_INPUT');
  assert.equal(unlocks, 0);
  assert.equal(c.inspect().phase, 'normal-session');
  assert.equal(val(await s.vault.list(s.session.sessionId)).length, 1);

  for (let i = 0; i < 4; i++) {
    const current = i === 0 ? s.session : val(await s.vault.unlock(s.session.profileId, REAL_PASS));
    const ctrl = i === 0 ? c : controller(t, s, { normalSession: current });
    if (i > 0) val(await ctrl.load());
    fail(await ctrl.enterCredential({ purpose: 'decoy', passphrase: 'wrong decoy credential fixture' }, 1), 'UNAUTHORIZED');
    ctrl.dispose();
  }
  const fifthSession = val(await s.vault.unlock(s.session.profileId, REAL_PASS));
  const fifthCtrl = controller(t, s, { normalSession: fifthSession });
  val(await fifthCtrl.load());
  assert.equal(val(await fifthCtrl.enterCredential({ purpose: 'decoy', passphrase: DECOY_PASS }, 1)).mode, 'decoy-session');

  const s2 = await setup(t), d2 = await decoy(s2);
  let captures = 0;
  const capture = s2.vault.captureSession.bind(s2.vault);
  s2.vault.captureSession = (...args) => { captures++; return capture(...args); };
  for (const badSession of [
    { ...s2.session, revision: -1 },
    { ...s2.session, revision: -0 },
    { ...s2.session, sessionId: 'bad' },
    { get sessionId() { captures++; return s2.session.sessionId; }, profileId: s2.session.profileId, revision: 0 },
  ]) {
    fail(createDuressController({ ...options(s2), normalSession: badSession }), 'INVALID_INPUT');
  }
  assert.equal(captures, 0);

  const c2 = controller(t, s2);
  fail(await c2.enrollDuress(d2, new Proxy(consent, { ownKeys() { throw { code: 'LOCKED' }; } })), 'INVALID_INPUT');
  const negZeroNow = controller(t, s2, { now: () => -0 });
  fail(await negZeroNow.enrollDuress(d2, consent), 'INVALID_INPUT');
});
test('cancel during decoy list phase after openingPrefs lease registration keeps closed state consistent', async t => {
  const s = await setup(t), d = await decoy(s), c = controller(t, s);
  val(await c.enrollDuress(d, consent));
  const entered = deferred(), held = deferred(), list = s.vault.list.bind(s.vault);
  s.vault.list = async (sessionId, ...rest) => {
    const res = await list(sessionId, ...rest);
    if (sessionId !== s.session.sessionId) { entered.resolve(); await held.promise; }
    return res;
  };
  const pending = c.enterCredential({ purpose: 'decoy', passphrase: DECOY_PASS }, 1);
  await entered.promise;
  c.cancel();
  assert.equal(c.inspect().phase, 'closed');
  assert.equal(c.inspect().notificationsHidden, false);
  held.resolve();
  fail(await pending, 'LOCKED');
  assert.equal(c.inspect().phase, 'closed');
});
test('malformed, Proxy, prototype-Proxy, revoked Proxy and own-accessor AbortSignals fail INVALID_INPUT without trapping or stranding LocalGate, while frozen and AbortSignal.any signals work', async t => {
  const s = await setup(t), c = controller(t, s);
  let trapHits = 0;
  const throwingTraps = {
    get() { trapHits++; throw { code: 'BROADCAST_UNKNOWN' }; },
    getOwnPropertyDescriptor() { trapHits++; throw { code: 'BROADCAST_UNKNOWN' }; },
    getPrototypeOf() { trapHits++; throw { code: 'BROADCAST_UNKNOWN' }; },
    has() { trapHits++; throw { code: 'BROADCAST_UNKNOWN' }; },
  };
  const realSig = new AbortController().signal;
  const directProxy = new Proxy(realSig, throwingTraps);
  const protoProxyCreate = Object.create(new Proxy(AbortSignal.prototype, throwingTraps));
  const setProtoSig = new AbortController().signal;
  Object.setPrototypeOf(setProtoSig, new Proxy(AbortSignal.prototype, throwingTraps));
  const derivedFromReal = Object.create(realSig);
  const revocable = Proxy.revocable(new AbortController().signal, throwingTraps);
  revocable.revoke();

  const ownAborted = new AbortController().signal;
  Object.defineProperty(ownAborted, 'aborted', { get() { trapHits++; return false; } });
  const ownReason = new AbortController().signal;
  Object.defineProperty(ownReason, 'reason', { get() { trapHits++; return undefined; } });
  const ownConstructor = new AbortController().signal;
  Object.defineProperty(ownConstructor, 'constructor', { get() { trapHits++; return AbortSignal; } });

  const symbolTrapProxy = new Proxy(new AbortController().signal, {
    get(target, prop, receiver) {
      if (typeof prop === 'symbol') { trapHits++; throw { code: 'BROADCAST_UNKNOWN' }; }
      return Reflect.get(target, prop, receiver);
    },
    set(target, prop, value, receiver) {
      if (typeof prop === 'symbol') { trapHits++; throw { code: 'BROADCAST_UNKNOWN' }; }
      return Reflect.set(target, prop, value, receiver);
    },
  });

  const symbolAccessor = new AbortController().signal;
  Object.defineProperty(symbolAccessor, Symbol('hostile'), { get() { trapHits++; throw { code: 'BROADCAST_UNKNOWN' }; } });
  const symbolProxyValue = new AbortController().signal;
  Object.defineProperty(symbolProxyValue, Symbol('hostileProxy'), { value: new Proxy({}, throwingTraps) });

  for (const badSignal of [
    directProxy,
    protoProxyCreate,
    setProtoSig,
    derivedFromReal,
    revocable.proxy,
    ownAborted,
    ownReason,
    ownConstructor,
    symbolTrapProxy,
    symbolAccessor,
    symbolProxyValue,
  ]) {
    fail(await c.load(badSignal), 'INVALID_INPUT');
  }
  assert.equal(trapHits, 0);
  // LocalGate.active must remain unset after signal rejection so subsequent calls succeed.
  assert.deepEqual(val(await c.load()), { enabled: false, policyRevision: 0 });

  // Valid frozen and AbortSignal.any signals: fail-closed INVALID_INPUT without wedging LocalGate if the runtime rejects frozen listener registration.
  const frozenProbe = Object.freeze(new AbortController().signal);
  let supportsFrozenListener = true;
  try { frozenProbe.addEventListener('abort', () => {}); } catch { supportsFrozenListener = false; }
  const frozenLive = Object.freeze(new AbortController().signal);
  assert.equal(aborted(frozenLive), false);
  if (supportsFrozenListener) {
    assert.deepEqual(val(await c.load(frozenLive)), { enabled: false, policyRevision: 0 });
  } else {
    fail(await c.load(frozenLive), 'INVALID_INPUT');
    assert.deepEqual(val(await c.load()), { enabled: false, policyRevision: 0 });
  }
  const frozenAborted = Object.freeze(AbortSignal.abort());
  assert.equal(aborted(frozenAborted), true);
  fail(await c.load(frozenAborted), 'CANCELLED');

  const sealedAc = new AbortController();
  const sealedSignal = Object.seal(sealedAc.signal);
  assert.deepEqual(val(await c.load(sealedSignal)), { enabled: false, policyRevision: 0 });
  sealedAc.abort();
  fail(await c.load(sealedSignal), 'CANCELLED');

  // If addEventListener throws for any reason (e.g. non-writable Symbol(kEvents)), fail closed with INVALID_INPUT and no gate wedge.
  const extProbeAc = new AbortController();
  const kEventsSym = Object.getOwnPropertySymbols(extProbeAc.signal).find(sym => String(sym) === 'Symbol(kEvents)');
  if (kEventsSym && Object.getOwnPropertyDescriptor(extProbeAc.signal, kEventsSym)?.value === undefined) {
    Object.defineProperty(extProbeAc.signal, kEventsSym, { writable: false });
    fail(await c.load(extProbeAc.signal), 'INVALID_INPUT');

    const nonExtAc = new AbortController();
    Object.defineProperty(nonExtAc.signal, kEventsSym, { writable: false });
    Object.preventExtensions(nonExtAc.signal);
    fail(await c.load(nonExtAc.signal), 'INVALID_INPUT');
    assert.deepEqual(val(await c.load()), { enabled: false, policyRevision: 0 });
  }

  const ac1 = new AbortController(), ac2 = new AbortController();
  const combinedLive = AbortSignal.any([ac1.signal, ac2.signal]);
  assert.deepEqual(val(await c.load(combinedLive)), { enabled: false, policyRevision: 0 });
  ac2.abort();
  fail(await c.load(combinedLive), 'CANCELLED');
});
test('malformed, accessor-trapped and revoked-Proxy vaults fail INVALID_INPUT cleanly without invoking accessors', async t => {
  const s = await setup(t);
  let getterHits = 0;
  const accessorVault = {
    get create() { getterHits++; throw { code: 'BROADCAST_UNKNOWN' }; },
    unlock: s.vault.unlock.bind(s.vault),
    commit: s.vault.commit.bind(s.vault),
    list: s.vault.list.bind(s.vault),
    lock: s.vault.lock.bind(s.vault),
    lockAll: s.vault.lockAll.bind(s.vault),
    captureSession: s.vault.captureSession.bind(s.vault),
  };
  const throwingProxyVault = new Proxy(s.vault, {
    get() { getterHits++; throw { code: 'BROADCAST_UNKNOWN' }; },
    getOwnPropertyDescriptor() { getterHits++; throw { code: 'BROADCAST_UNKNOWN' }; },
  });
  const revocableVault = Proxy.revocable(s.vault, {});
  revocableVault.revoke();

  for (const badVault of [null, 42, [], {}, accessorVault, throwingProxyVault, revocableVault.proxy]) {
    fail(createDuressController({ ...options(s), vault: badVault }), 'INVALID_INPUT');
    fail(await createDecoyProfile(badVault, DECOY_PASS), 'INVALID_INPUT');
  }
  assert.equal(getterHits, 0);
});

test('enterCredential post-return CANCELLED/CONFLICT, re-entrancy, lockAll failure, non-enumerable/prototype-polluted descriptors and LocalGate options fail closed', async t => {
  // Case 1a: external abort fires during LocalGate's post-work guard() -> exact phase='locked-error' and decoy locked.
  const s1b = await setup(t), d1b = await decoy(s1b);
  const abort1b = new AbortController();
  let decoySessionId = null, decoyCommitDone = false, postCommitIsCurrent = 0;
  const origUnlockB = s1b.vault.unlock.bind(s1b.vault);
  s1b.vault.unlock = async (...args) => {
    const res = await origUnlockB(...args);
    if (res.ok && res.value.profileId === d1b.profileId) decoySessionId = res.value.sessionId;
    return res;
  };
  const origListB = s1b.vault.list.bind(s1b.vault);
  const origCommitB = s1b.vault.commit.bind(s1b.vault);
  s1b.vault.commit = async (sid, ...rest) => {
    const res = await origCommitB(sid, ...rest);
    if (sid === decoySessionId) decoyCommitDone = true;
    return res;
  };
  const c1b = controller(t, s1b, {
    isCurrent: () => {
      if (decoyCommitDone && ++postCommitIsCurrent === 3) abort1b.abort();
      return true;
    },
  });
  val(await c1b.enrollDuress(d1b, consent));
  fail(await c1b.enterCredential({ purpose: 'decoy', passphrase: DECOY_PASS }, 1, abort1b.signal), 'CANCELLED');
  assert.equal(postCommitIsCurrent, 3, 'abort must fire inside LocalGate post-work guard');
  assert.equal(c1b.inspect().phase, 'locked-error', 'cancelled enterCredential must transition cleanly to locked-error');
  assert.ok(decoySessionId, 'decoy was unlocked during attempt');
  fail(await origListB(decoySessionId), 'LOCKED');

  // Case 1b: post-work revisionGuard CONFLICT rolls back unlocked decoy and sets exact phase='locked-error'.
  const sConf = await setup(t), dConf = await decoy(sConf);
  let confDecoySid = null, confCommitDone = false, confIsCurrent = 0;
  const origUnlockConf = sConf.vault.unlock.bind(sConf.vault);
  sConf.vault.unlock = async (...args) => {
    const res = await origUnlockConf(...args);
    if (res.ok && res.value.profileId === dConf.profileId) confDecoySid = res.value.sessionId;
    return res;
  };
  const origCaptureConf = sConf.vault.captureSession.bind(sConf.vault);
  let bumpDecoyRev = false;
  sConf.vault.captureSession = (sess, onRevoked) => {
    const wrapped = origCaptureConf(sess, onRevoked);
    if (!wrapped.ok || sess.profileId !== dConf.profileId) return wrapped;
    const realLease = wrapped.value;
    return {
      ok: true,
      value: {
        current: () => {
          const cur = realLease.current();
          if (!cur) return null;
          return bumpDecoyRev ? Object.freeze({ ...cur, revision: cur.revision + 1 }) : cur;
        },
        dispose: () => realLease.dispose(),
      },
    };
  };
  const origListConf = sConf.vault.list.bind(sConf.vault);
  const origCommitConf = sConf.vault.commit.bind(sConf.vault);
  sConf.vault.commit = async (sid, ...rest) => {
    const res = await origCommitConf(sid, ...rest);
    if (sid === confDecoySid) confCommitDone = true;
    return res;
  };
  const cConf = controller(t, sConf, {
    isCurrent: () => {
      if (confCommitDone && ++confIsCurrent === 3) bumpDecoyRev = true;
      return true;
    },
  });
  val(await cConf.enrollDuress(dConf, consent));
  fail(await cConf.enterCredential({ purpose: 'decoy', passphrase: DECOY_PASS }, 1), 'CONFLICT');
  assert.equal(cConf.inspect().phase, 'locked-error');
  assert.ok(confDecoySid);
  fail(await origListConf(confDecoySid), 'LOCKED');

  // Case 1c (CRITICAL-1 & HIGH-1): re-entrant cancel() with throwing lockAll() or dispose() inside post-work isCurrent
  // never publishes decoy-session; and queueMicrotask(ctrl.load) during post-work guard never causes post-resolution CONFLICT.
  const sRe = await setup(t), dRe = await decoy(sRe);
  let reDecoySid = null, reCommitDone = false, reCalls = 0, cRe;
  const origUnlockRe = sRe.vault.unlock.bind(sRe.vault);
  sRe.vault.unlock = async (...args) => {
    const res = await origUnlockRe(...args);
    if (res.ok && res.value.profileId === dRe.profileId) reDecoySid = res.value.sessionId;
    return res;
  };
  const origListRe = sRe.vault.list.bind(sRe.vault);
  const origCommitRe = sRe.vault.commit.bind(sRe.vault);
  sRe.vault.commit = async (sid, ...rest) => {
    const res = await origCommitRe(sid, ...rest);
    if (sid === reDecoySid) reCommitDone = true;
    return res;
  };
  const origLockAllRe = sRe.vault.lockAll.bind(sRe.vault);
  let throwOnLockAll = false;
  sRe.vault.lockAll = () => { if (throwOnLockAll) throw Error('LOCKALL_BOOM'); return origLockAllRe(); };
  cRe = controller(t, sRe, {
    isCurrent: () => {
      if (reCommitDone && ++reCalls === 3) { throwOnLockAll = true; cRe.cancel(); }
      return true;
    },
  });
  val(await cRe.enrollDuress(dRe, consent));
  fail(await cRe.enterCredential({ purpose: 'decoy', passphrase: DECOY_PASS }, 1), 'LOCKED');
  sRe.vault.lockAll = origLockAllRe;
  assert.equal(cRe.inspect().phase, 'closed');
  fail(await origListRe(reDecoySid), 'LOCKED');

  const sDisp = await setup(t), dDisp = await decoy(sDisp);
  let dispDecoySid = null, dispCommitDone = false, dispCalls = 0, cDisp;
  const origUnlockDisp = sDisp.vault.unlock.bind(sDisp.vault);
  sDisp.vault.unlock = async (...args) => {
    const res = await origUnlockDisp(...args);
    if (res.ok && res.value.profileId === dDisp.profileId) dispDecoySid = res.value.sessionId;
    return res;
  };
  const origListDisp = sDisp.vault.list.bind(sDisp.vault);
  const origCommitDisp = sDisp.vault.commit.bind(sDisp.vault);
  sDisp.vault.commit = async (sid, ...rest) => {
    const res = await origCommitDisp(sid, ...rest);
    if (sid === dispDecoySid) dispCommitDone = true;
    return res;
  };
  cDisp = controller(t, sDisp, {
    isCurrent: () => {
      if (dispCommitDone && ++dispCalls === 3) cDisp.dispose();
      return true;
    },
  });
  val(await cDisp.enrollDuress(dDisp, consent));
  fail(await cDisp.enterCredential({ purpose: 'decoy', passphrase: DECOY_PASS }, 1), 'LOCKED');
  assert.equal(cDisp.inspect().phase, 'closed');
  fail(await origListDisp(dispDecoySid), 'LOCKED');

  // HIGH-1 microtask check: queued load() during post-work guard must not leave LocalGate busy after enterCredential resolves.
  const sGap = await setup(t), dGap = await decoy(sGap);
  let gapDecoySid = null, gapCommitDone = false, gapCalls = 0, cGap, gapLoadPromise;
  const origUnlockGap = sGap.vault.unlock.bind(sGap.vault);
  sGap.vault.unlock = async (...args) => {
    const res = await origUnlockGap(...args);
    if (res.ok && res.value.profileId === dGap.profileId) gapDecoySid = res.value.sessionId;
    return res;
  };
  const origCommitGap = sGap.vault.commit.bind(sGap.vault);
  sGap.vault.commit = async (sid, ...rest) => {
    const res = await origCommitGap(sid, ...rest);
    if (sid === gapDecoySid) gapCommitDone = true;
    return res;
  };
  cGap = controller(t, sGap, {
    isCurrent: () => {
      if (gapCommitDone && ++gapCalls === 3) queueMicrotask(() => { gapLoadPromise = cGap.load(); });
      return true;
    },
  });
  val(await cGap.enrollDuress(dGap, consent));
  assert.equal(val(await cGap.enterCredential({ purpose: 'decoy', passphrase: DECOY_PASS }, 1)).mode, 'decoy-session');
  assert.equal(cGap.inspect().phase, 'decoy-session');
  if (gapLoadPromise) fail(await gapLoadPromise, 'LOCKED');
  fail(await cGap.load(), 'LOCKED'); // Not phantom CONFLICT!

  // Case 1d (MEDIUM-3): vault.lockAll() throwing during enterCredential transitions phase to locked-error (never stuck in switching).
  const sLockThrow = await setup(t), dLockThrow = await decoy(sLockThrow), cLockThrow = controller(t, sLockThrow);
  val(await cLockThrow.enrollDuress(dLockThrow, consent));
  const realLockAll = sLockThrow.vault.lockAll.bind(sLockThrow.vault);
  sLockThrow.vault.lockAll = () => { realLockAll(); throw Error('LOCKALL_FAILED'); };
  fail(await cLockThrow.enterCredential({ purpose: 'decoy', passphrase: DECOY_PASS }, 1), 'UNAVAILABLE');
  sLockThrow.vault.lockAll = realLockAll;
  assert.equal(cLockThrow.inspect().phase, 'locked-error');

  // Case 2 (MEDIUM-2): non-enumerable properties and Object.prototype.value pollution must be rejected by data()/unwrap()/aborted().
  const s2 = await setup(t), d2 = await decoy(s2), c2 = controller(t, s2);
  const hiddenConsent = {};
  Object.defineProperty(hiddenConsent, 'explainedLimits', { value: true, enumerable: false });
  Object.defineProperty(hiddenConsent, 'explicit', { value: true, enumerable: false });
  fail(await c2.enrollDuress(d2, hiddenConsent), 'INVALID_INPUT');
  val(await c2.enrollDuress(d2, consent));
  const hiddenCred = { purpose: 'decoy' };
  Object.defineProperty(hiddenCred, 'passphrase', { value: DECOY_PASS, enumerable: false });
  fail(await c2.enterCredential(hiddenCred, 1), 'INVALID_INPUT');

  const proto = Object.prototype;
  const symGetterSig = new AbortController().signal;
  Object.defineProperty(symGetterSig, Symbol('bad'), { get() { return 1; } });
  try {
    Object.defineProperty(proto, 'value', { configurable: true, writable: true, value: true });
    fail(await c2.enrollDuress(d2, { explainedLimits: true, get explicit() { return false; } }), 'INVALID_INPUT');
    fail(await c2.load(symGetterSig), 'INVALID_INPUT');
  } finally {
    delete proto.value;
  }

  // Case 3: isolated Object.prototype.signal and isolated Object.prototype.capture pollution on LocalGate.
  try {
    Object.defineProperty(proto, 'signal', { configurable: true, writable: true, value: AbortSignal.abort() });
    const ac = new AbortController();
    const entered = deferred(), held = deferred();
    const origList2 = s2.vault.list.bind(s2.vault);
    s2.vault.list = async (...args) => { entered.resolve(); await held.promise; return origList2(...args); };
    const pending = c2.load(ac.signal);
    await entered.promise;
    ac.abort();
    held.resolve();
    fail(await pending, 'CANCELLED');
    s2.vault.list = origList2;
  } finally {
    delete proto.signal;
  }
  try {
    Object.defineProperty(proto, 'capture', { configurable: true, writable: true, value: true });
    const cleanAc = new AbortController();
    val(await c2.load(cleanAc.signal));
    const evSym = Reflect.ownKeys(cleanAc.signal).find(k => typeof k === 'symbol' && String(k).includes('kEvents'));
    assert.ok(evSym, 'Node 24 AbortSignal exposes kEvents symbol for listener cleanup verification');
    assert.equal(cleanAc.signal[evSym]?.get?.('abort')?.size ?? 0, 0, 'LocalGate must remove abort listener under isolated Object.prototype.capture=true');
  } finally {
    delete proto.capture;
  }
});

test('idle expiry, revision drift, or throwing lease check during onFinalize(true) vetoes DecoyView publication and locks decoy', async t => {
  // Part 1: Zero-mock unmocked EncryptedVaultService idle expiry landing on the final onFinalize(true) current() check.
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const oldDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: new EventTarget() });
  try {
    // Probe exact number of vault clock ticks consumed by a clean enterCredential().
    let probeCalls = 0, counting = false;
    const probeVault = new EncryptedVaultService(new MemoryRows(), webcrypto, {
      now: () => { if (counting) probeCalls++; return counting ? 100 : 0; },
    });
    const probeSession = val(await probeVault.create(REAL_PASS));
    const probeMade = val(await createDecoyProfile(probeVault, DECOY_PASS));
    const probeCtrl = val(createDuressController({ vault: probeVault, normalSession: probeSession, isCurrent: () => true, now: () => 1000 }));
    val(await probeCtrl.enrollDuress(probeMade.decoy, consent));
    counting = true;
    val(await probeCtrl.enterCredential({ purpose: 'decoy', passphrase: DECOY_PASS }, 1));
    counting = false;
    probeCtrl.dispose();
    probeVault.dispose();
    assert.ok(probeCalls > 1, 'unmocked vault must observe clock ticks during enterCredential');

    // Now expire the native idle clock on that exact final tick (inside onFinalize(true)).
    let calls = 0, active = false, expiredDecoySid = null;
    const vault = new EncryptedVaultService(new MemoryRows(), webcrypto, {
      now: () => {
        if (!active) return 0;
        calls++;
        return calls >= probeCalls ? 400_000 : 100;
      },
    });
    const origUnlock = vault.unlock.bind(vault);
    vault.unlock = async (...args) => {
      const res = await origUnlock(...args);
      if (res.ok) expiredDecoySid = res.value.sessionId;
      return res;
    };
    const session = val(await vault.create(REAL_PASS));
    const made = val(await createDecoyProfile(vault, DECOY_PASS));
    const ctrl = val(createDuressController({ vault, normalSession: session, isCurrent: () => true, now: () => 1000 }));
    val(await ctrl.enrollDuress(made.decoy, consent));
    active = true;
    const res = await ctrl.enterCredential({ purpose: 'decoy', passphrase: DECOY_PASS }, 1);
    active = false;
    try {
      assert.equal(calls, probeCalls, 'idle expiry must trigger on the exact final onFinalize(true) current() check');
      fail(res, 'LOCKED');
      assert.equal(ctrl.inspect().phase, 'closed');
      assert.ok(expiredDecoySid);
      fail(await vault.list(expiredDecoySid), 'LOCKED');
    } finally {
      ctrl.dispose();
      vault.dispose();
    }
  } finally {
    if (oldWindow) Object.defineProperty(globalThis, 'window', oldWindow); else delete globalThis.window;
    if (oldDocument) Object.defineProperty(globalThis, 'document', oldDocument); else delete globalThis.document;
  }

  // Part 2: Throwing lease.current(), revision bump, and synchronous AbortSignal abort on the onFinalize(true) check fail closed and lock the decoy.
  for (const mode of ['throw', 'revision-bump', 'abort']) {
    const s = await setup(t), d = await decoy(s);
    const ac = new AbortController();
    let decoySid = null, commitDone = false, currentAfterCommit = 0, disposedDecoy = false;
    const origUnlock = s.vault.unlock.bind(s.vault);
    s.vault.unlock = async (...args) => {
      const res = await origUnlock(...args);
      if (res.ok && res.value.profileId === d.profileId) decoySid = res.value.sessionId;
      return res;
    };
    const origCommit = s.vault.commit.bind(s.vault);
    s.vault.commit = async (sid, ...rest) => {
      const res = await origCommit(sid, ...rest);
      if (sid === decoySid) commitDone = true;
      return res;
    };
    const origCapture = s.vault.captureSession.bind(s.vault);
    s.vault.captureSession = (sess, onRevoked) => {
      const wrapped = origCapture(sess, onRevoked);
      if (!wrapped.ok || sess.profileId !== d.profileId) return wrapped;
      const realLease = wrapped.value;
      return {
        ok: true,
        value: {
          current: () => {
            const cur = realLease.current();
            if (!cur) return null;
            if (commitDone) {
              currentAfterCommit++;
              // Call 7 after commit is onFinalize(true)'s finalDecoy.current() check; trigger on the last call
              // by detecting post-guard invocation via a marker set in isCurrent.
              if (triggerInFinalize) {
                if (mode === 'throw') throw Error('LEASE_CURRENT_BOOM');
                if (mode === 'abort') { ac.abort(); return cur; }
                return Object.freeze({ ...cur, revision: cur.revision + 1 });
              }
            }
            return cur;
          },
          dispose: () => { disposedDecoy = true; realLease.dispose(); },
        },
      };
    };
    let postCommitIsCurrent = 0, triggerInFinalize = false;
    const origList = s.vault.list.bind(s.vault);
    const c = controller(t, s, {
      isCurrent: () => {
        if (commitDone && ++postCommitIsCurrent === 3) {
          // LocalGate's post-work guard calls revisionGuard() right after isCurrent() #3;
          // we defer triggering until after revisionGuard's single current() check via counter.
          currentAfterCommit = 1000;
        }
        return true;
      },
    });
    // Refine: wrap captureSession to arm triggerInFinalize right after fresh() (1001) and revisionGuard() (1002),
    // landing directly on onFinalize(true)'s finalDecoy.current() call.
    const wrappedCapture = s.vault.captureSession;
    s.vault.captureSession = (sess, onRevoked) => {
      const res = wrappedCapture(sess, onRevoked);
      if (!res.ok || sess.profileId !== d.profileId) return res;
      const inner = res.value;
      return {
        ok: true,
        value: {
          current: () => {
            if (currentAfterCommit === 1002) triggerInFinalize = true;
            return inner.current();
          },
          dispose: () => inner.dispose(),
        },
      };
    };
    val(await c.enrollDuress(d, consent));
    const outcome = await c.enterCredential({ purpose: 'decoy', passphrase: DECOY_PASS }, 1, ac.signal);
    assert.equal(triggerInFinalize, true, `mode=${mode} must fire inside onFinalize(true)`);
    fail(outcome, mode === 'throw' ? 'LOCKED' : mode === 'abort' ? 'CANCELLED' : 'CONFLICT');
    assert.equal(c.inspect().phase, 'locked-error');
    assert.equal(disposedDecoy, true);
    assert.ok(decoySid);
    fail(await origList(decoySid), 'LOCKED');
  }
});
