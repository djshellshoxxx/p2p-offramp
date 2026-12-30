import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { createSweepReminders, validateLocalSweepPlan } from '../index.ts';
import { aborted } from '../src/shared.ts';
import { EncryptedVaultService } from '../../storage/src/vault-service.ts';
import { VaultStorageError } from '../../storage/src/idb-vault-store.ts';
import { REAL_PASS, val, fail, deferred, FOREIGN, setup, consent, scope, policy, clock, MemoryRows } from './support/native-vault.mjs';
const fullPlan = over => ({ format: 'p2p-offramp-local-sweep-plan', version: 1, ...policy(), nonce: 'ab'.repeat(32), ...over });
function reminders(t, s, over = {}) {
  const time = clock(), owner = { live: true }, manager = val(createSweepReminders({ vault: s.vault, session: s.session, scope, isCurrent: () => owner.live, clock: time.port, ...over }));
  t.after(() => manager.dispose()); return { manager, time, owner };
}
test('returned vault diagnostics use only own data without invoking accessors or stranding admission', async t => {
  const scenarios = [
    ['code accessor', touch => ({ ok: false, error: { get code() { touch(); return 'CONFLICT'; } } }), 'UNAVAILABLE'],
    ['wrapper accessor', touch => ({ ok: false, get error() { touch(); return { code: 'CONFLICT' }; } }), 'UNAVAILABLE'],
    ['inherited code', () => ({ ok: false, error: Object.create({ code: 'CONFLICT' }) }), 'UNAVAILABLE'],
    ['inherited wrapper', () => Object.assign(Object.create({ error: { code: 'CONFLICT' } }), { ok: false }), 'UNAVAILABLE'],
    ['code descriptor trap', () => ({ ok: false, error: new Proxy({ code: 'CONFLICT' }, { getOwnPropertyDescriptor() { throw Error('PRIVATE_ERROR'); } }) }), 'UNAVAILABLE'],
    ['wrapper descriptor trap', () => new Proxy({ ok: false, error: { code: 'CONFLICT' } }, { getOwnPropertyDescriptor() { throw Error('PRIVATE_ERROR'); } }), 'UNAVAILABLE'],
    ['unknown code', () => ({ ok: false, error: { code: 'PRIVATE_ERROR' } }), 'UNAVAILABLE'],
    ['non-string code', touch => ({ ok: false, error: { code: { toString() { touch(); return 'CONFLICT'; } } } }), 'UNAVAILABLE'],
    ['own conflict', () => ({ ok: false, error: { code: 'CONFLICT' } }), 'CONFLICT'],
    ['own authentication failure', () => ({ ok: false, error: { code: 'AUTHENTICATION_FAILED' } }), 'UNAUTHORIZED'],
  ];
  for (const [name, make, expected] of scenarios) await t.test(name, async t => {
    const s = await setup(t), { manager } = reminders(t, s), original = s.vault.list.bind(s.vault);
    let reads = 0; const diagnostic = make(() => { reads++; });
    s.vault.list = async () => diagnostic;
    const writes = s.storage.writes, before = structuredClone([...s.storage.rows]);
    const result = await manager.load(); assert.equal(reads, 0, 'diagnostics never execute accessors'); fail(result, expected);
    assert.equal(s.storage.writes, writes); assert.deepEqual([...s.storage.rows], before);
    s.vault.list = original;
    assert.equal(val(await manager.load()), null, 'a refused diagnostic releases the physical slot');
  });
});
test('strict local plan binds exact account/network/generation/caps/fee/expiry/nonce and freezes detached fields', () => {
  const input = fullPlan(), checked = val(validateLocalSweepPlan(input)); input.assets[0].amountCap = '1';
  assert.notEqual(checked.assets[0].amountCap, '1'); assert.ok(Object.isFrozen(checked.assets[0]));
  for (const change of [p => p.version = 2, p => p.chain = 'solana', p => p.accountGeneration = -1, p => p.destination = '0x' + '00'.repeat(20),
    p => p.assets = [], p => p.assets = Array(17).fill({ id: 'ETH', amountCap: '1' }), p => p.assets.push({ ...p.assets[0] }),
    p => p.assets[0].amountCap = '01', p => p.assets[0].amountCap = (1n << 256n).toString(), p => p.feeCap = '-1', p => p.nonce = 'a',
    p => p.expiresAt = NaN, p => p.escrowTradeId = 'forbidden', p => p.policyRevision = 0]) {
    const bad = fullPlan(); change(bad); fail(validateLocalSweepPlan(bad));
  }
  let calls = 0; const bad = fullPlan(); Object.defineProperty(bad, 'destination', { get() { calls++; throw Error('PRIVATE_ERROR'); } });
  fail(validateLocalSweepPlan(bad)); assert.equal(calls, 0);
});
test('actual encrypted G02 plan preserves foreign rows and never exports transaction or spending material', async t => {
  const s = await setup(t); val(await s.vault.commit(s.session.sessionId, 0, [{ op: 'put', record: FOREIGN }]));
  const { manager } = reminders(t, s), made = val(await manager.createPlan(policy(), consent));
  assert.equal(made.persisted, true); assert.equal(made.sessionCurrent, true); assert.deepEqual(Object.keys(made.handle), ['kind']);
  const rows = val(await s.vault.list(s.session.sessionId)); assert.deepEqual(rows.find(r => r.id === FOREIGN.id), FOREIGN);
  assert.doesNotMatch(JSON.stringify([...s.storage.rows.values()]), /local-sweep|0x1111111111111111111111111111111111111111|12345678901234567890|feeCap/);
  assert.equal(val(await manager.inspect(made.handle)).state, 'draft');
  assert.doesNotMatch(JSON.stringify(made), /destination|amountCap|sessionId|privateKey/);
});
test('persisted schedule matures to readonly reminder and explicit review never sends or creates an intent', async t => {
  const s = await setup(t), { manager, time } = reminders(t, s), made = val(await manager.createPlan(policy(), consent));
  const scheduled = val(await manager.schedule(made.handle, 2000, 50_000)); fail(await manager.inspect(made.handle), 'CONFLICT');
  assert.equal(val(await manager.inspect(scheduled.handle)).state, 'scheduled');
  time.advance(1000); const view = val(await manager.inspect(scheduled.handle)); assert.equal(view.state, 'ready'); assert.equal(view.requiresFreshReview, true); assert.equal(view.executionSupported, false);
  const reviewed = val(await manager.prepareReady(scheduled.handle)); assert.equal(reviewed.requiresFreshWalletConsent, true); assert.equal(reviewed.executionSupported, false); assert.deepEqual(reviewed.plan.assets, policy().assets);
  assert.equal(Object.hasOwn(manager, 'executeNext'), false); assert.equal(Object.hasOwn(manager, 'authorizeSweep'), false);
  assert.equal(s.storage.writes, 3, 'readiness and review write/send nothing');
});
test('cancellation is atomic, revisioned and idempotent; stale or copied handles cannot resurrect readiness', async t => {
  const s = await setup(t), { manager, time } = reminders(t, s), made = val(await manager.createPlan(policy(), consent));
  const scheduled = val(await manager.schedule(made.handle, 2000, 50_000)), cancelled = val(await manager.cancel(scheduled.handle)), writes = s.storage.writes;
  assert.equal(val(await manager.inspect(cancelled.handle)).state, 'cancelled');
  val(await manager.cancel(cancelled.handle)); assert.equal(s.storage.writes, writes);
  fail(await manager.inspect(scheduled.handle), 'CONFLICT'); fail(await manager.inspect({ ...cancelled.handle }), 'CONFLICT');
  time.advance(10_000); fail(await manager.prepareReady(cancelled.handle), 'EXPIRED');
});
test('changing destination creates a fresh nonce and invalidates every previous pending handle in one replacement CAS', async t => {
  const s = await setup(t), { manager } = reminders(t, s), first = val(await manager.createPlan(policy(), consent));
  const before = val(await s.vault.list(s.session.sessionId))[0].payload;
  const next = val(await manager.createPlan(policy({ destination: '0x' + '33'.repeat(20) }), consent));
  fail(await manager.inspect(first.handle), 'CONFLICT'); assert.equal(val(await manager.inspect(next.handle)).state, 'draft');
  const after = val(await s.vault.list(s.session.sessionId))[0].payload; assert.notEqual(after, before);
  const a = JSON.parse(atob(before)), b = JSON.parse(atob(after)); assert.notEqual(a.plan.nonce, b.plan.nonce); assert.notEqual(a.planHash, b.planHash); assert.equal(b.generation, a.generation + 1);
});
test('clock rollback and forward jumps require fresh review; expiry never becomes execution authority', async t => {
  for (const direction of ['rollback', 'forward']) {
    const s = await setup(t), { manager, time } = reminders(t, s), made = val(await manager.createPlan(policy(), consent));
    const scheduled = val(await manager.schedule(made.handle, 2000, 50_000));
    if (direction === 'rollback') time.state.wall--; else time.state.wall += 10_000;
    const view = val(await manager.inspect(scheduled.handle)); assert.equal(view.clockUncertain, true); assert.notEqual(view.state, 'ready');
    fail(await manager.prepareReady(scheduled.handle), 'EXPIRED');
  }
});
test('reload authenticates encrypted plan but always requires new review and current exact wallet scope', async t => {
  const s = await setup(t), first = reminders(t, s), made = val(await first.manager.createPlan(policy(), consent)), scheduled = val(await first.manager.schedule(made.handle, 2000, 50_000));
  first.manager.dispose(); const next = reminders(t, s); const handle = val(await next.manager.load());
  fail(await next.manager.inspect(scheduled.handle), 'CONFLICT'); const view = val(await next.manager.inspect(handle)); assert.equal(view.requiresFreshReview, true);
  const wrong = reminders(t, s, { scope: { ...scope, accountGeneration: 8 } }); fail(await wrong.manager.load(), 'CONFLICT');
  s.vault.lockAll(); fail(await next.manager.load(), 'LOCKED');
});
test('other native service update is caught at freshness CAS and never overwritten', async t => {
  const s = await setup(t), { manager } = reminders(t, s), made = val(await manager.createPlan(policy(), consent));
  const other = new EncryptedVaultService(s.storage, crypto, { lifecycle: false }); t.after(() => other.dispose());
  const opened = val(await other.unlock(s.session.profileId, REAL_PASS)); val(await other.commit(opened.sessionId, opened.revision, [{ op: 'put', record: FOREIGN }]));
  const writes = s.storage.writes; assert.ok(['CONFLICT', 'LOCKED'].includes(fail(await manager.cancel(made.handle)))); assert.equal(s.storage.writes, writes);
  assert.deepEqual(val(await other.list(opened.sessionId)).find(r => r.id === FOREIGN.id), FOREIGN);
});
test('native durable write receipt survives late lock without publishing plaintext or a current session', async t => {
  const s = await setup(t), { manager } = reminders(t, s); s.storage.afterWrite = () => s.vault.lockAll();
  const made = val(await manager.createPlan(policy(), consent)); assert.equal(made.persisted, true); assert.equal(made.sessionCurrent, false);
  assert.doesNotMatch(JSON.stringify(made), /destination|amountCap|111111111|nonce|sessionId/); fail(await manager.inspect(made.handle), 'LOCKED');
  assert.equal(s.storage.rows.get(s.session.profileId).revision, 1);
});
test('post-commit owner change preserves durable receipt but retires its current scope and plaintext access', async t => {
  const s = await setup(t), { manager, owner } = reminders(t, s); s.storage.afterWrite = () => { owner.live = false; };
  const made = val(await manager.createPlan(policy(), consent)); assert.equal(made.persisted, true); assert.equal(made.sessionCurrent, false);
  fail(await manager.load(), 'LOCKED'); assert.equal(s.storage.rows.get(s.session.profileId).revision, 1);
});
test('ambiguous post-write response remains recoverable from actual encrypted state without retry or rollback', async t => {
  const s = await setup(t), { manager } = reminders(t, s); s.storage.afterWrite = () => { throw new VaultStorageError('STORAGE_UNAVAILABLE'); };
  fail(await manager.createPlan(policy(), consent), 'UNAVAILABLE'); assert.equal(s.storage.rows.get(s.session.profileId).revision, 1);
  s.storage.afterWrite = undefined;
  const other = new EncryptedVaultService(s.storage, crypto, { lifecycle: false }); t.after(() => other.dispose());
  const session = val(await other.unlock(s.session.profileId, REAL_PASS)), recovered = reminders(t, s, { vault: other, session });
  const handle = val(await recovered.manager.load()); assert.equal(val(await recovered.manager.inspect(handle)).state, 'draft'); assert.equal(s.storage.writes, 2);
});
test('cancelled held native CAS retains physical admission until drain and starts no overlapping plan', async t => {
  const s = await setup(t), { manager } = reminders(t, s), wait = deferred(), entered = deferred(), abort = new AbortController();
  s.storage.beforeWrite = async () => { entered.resolve(); await wait.promise; };
  const pending = manager.createPlan(policy(), consent, abort.signal); await entered.promise; abort.abort();
  fail(await manager.createPlan(policy(), consent), 'CONFLICT'); wait.resolve(); fail(await pending, 'CANCELLED'); assert.equal(s.storage.writes, 1);
  s.storage.beforeWrite = undefined; val(await manager.createPlan(policy(), consent));
});
test('invalid native-local record binding and hostile callbacks fail closed without retained leases or diagnostics', async t => {
  const s = await setup(t), { manager } = reminders(t, s); val(await manager.createPlan(policy(), consent));
  const row = val(await s.vault.list(s.session.sessionId))[0], value = JSON.parse(atob(row.payload)); value.planHash = 'ab'.repeat(32);
  val(await s.vault.commit(s.session.sessionId, s.storage.rows.get(s.session.profileId).revision, [{ op: 'put', record: { ...row, payload: Buffer.from(JSON.stringify(value)).toString('base64url') } }]));
  fail(await manager.load(), 'INTEGRITY_FAILURE');
  let captures = 0; const capture = s.vault.captureSession.bind(s.vault); s.vault.captureSession = (...args) => { captures++; return capture(...args); };
  fail(createSweepReminders({ vault: s.vault, session: s.session, scope, isCurrent: () => true, clock: { wall: null, monotonic: () => 0 } }), 'INVALID_INPUT'); assert.equal(captures, 0);
});
test('expiry is checked at actual native CAS after storage waits, so stale plans/schedules are not written', async t => {
  const s = await setup(t), { manager, time } = reminders(t, s);
  s.storage.beforeWrite = () => time.advance(500);
  // G02 intentionally maps a rejected trusted native write guard to CANCELLED.
  fail(await manager.createPlan(policy({ expiresAt: 1500 }), consent), 'CANCELLED'); assert.equal(s.storage.writes, 1);
  s.storage.beforeWrite = undefined; const made = val(await manager.createPlan(policy(), consent)), writes = s.storage.writes;
  s.storage.beforeWrite = () => time.advance(500);
  fail(await manager.schedule(made.handle, 1800, 2000), 'CANCELLED'); assert.equal(s.storage.writes, writes);
  assert.equal(val(await manager.inspect(made.handle)).state, 'draft');
});
test('native G02 idle expiry during awaited SHA256 suppresses private plan publication before delayed timer fires', async () => {
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, 'window'), oldDocument = Object.getOwnPropertyDescriptor(globalThis, 'document'), oldCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  let nativeTime = 0, vault, manager;
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: new EventTarget() });
  try {
    vault = new EncryptedVaultService(new MemoryRows(), webcrypto, { now: () => nativeTime }); const session = val(await vault.create(REAL_PASS));
    manager = val(createSweepReminders({ vault, session, scope, isCurrent: () => true, clock: { wall: () => 1000, monotonic: () => 0 } }));
    const made = val(await manager.createPlan(policy(), consent)), scheduled = val(await manager.schedule(made.handle, 1000, 50_000));
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: { getRandomValues: webcrypto.getRandomValues.bind(webcrypto), subtle: { async digest(...args) {
      const result = await webcrypto.subtle.digest(...args); nativeTime = 300_000; return result;
    } } } });
    const result = await manager.prepareReady(scheduled.handle); fail(result, 'LOCKED'); assert.equal(Object.hasOwn(result, 'value'), false);
    fail(vault.captureSession(session, () => {}), 'LOCKED');
  } finally {
    if (oldCrypto) Object.defineProperty(globalThis, 'crypto', oldCrypto); else delete globalThis.crypto;
    manager?.dispose(); vault?.dispose();
    if (oldWindow) Object.defineProperty(globalThis, 'window', oldWindow); else delete globalThis.window;
    if (oldDocument) Object.defineProperty(globalThis, 'document', oldDocument); else delete globalThis.document;
  }
});
test('a native destination replacement during awaited hashing invalidates an already pending old review', async t => {
  for (const separateNativeService of [false, true]) {
    const s = await setup(t), a = reminders(t, s), other = separateNativeService ? new EncryptedVaultService(s.storage, webcrypto, { lifecycle: false }) : s.vault;
    if (separateNativeService) t.after(() => other.dispose());
    const secondSession = separateNativeService ? val(await other.unlock(s.session.profileId, REAL_PASS)) : s.session;
    const b = reminders(t, s, { vault: other, session: secondSession });
    const made = val(await a.manager.createPlan(policy(), consent)), scheduled = val(await a.manager.schedule(made.handle, 1000, 50_000));
    // A separate native service authenticates the latest encrypted revision before its replacement.
    if (separateNativeService) { other.lockAll(); const latest = val(await other.unlock(s.session.profileId, REAL_PASS)); b.manager.dispose(); b.manager = reminders(t, s, { vault: other, session: latest }).manager; }
    const oldCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto'), entered = deferred(), held = deferred(); let first = true;
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: { getRandomValues: webcrypto.getRandomValues.bind(webcrypto), subtle: { async digest(...args) {
      const result = await webcrypto.subtle.digest(...args); if (first) { first = false; entered.resolve(); await held.promise; } return result;
    } } } });
    try {
      const pending = a.manager.prepareReady(scheduled.handle); await entered.promise;
      val(await b.manager.createPlan(policy({ destination: '0x' + '33'.repeat(20) }), consent)); held.resolve();
      const result = await pending; assert.ok(['CONFLICT', 'LOCKED'].includes(fail(result))); assert.equal(Object.hasOwn(result, 'value'), false);
    } finally { held.resolve(); if (oldCrypto) Object.defineProperty(globalThis, 'crypto', oldCrypto); else delete globalThis.crypto; }
  }
});
test('falsy and non-object handles never bypass sweep reminder ownership or mutate/leak plans', async t => {
  const s = await setup(t), { manager, time } = reminders(t, s);
  for (const badHandle of [undefined, null, 0, false, '', NaN, 123, []]) {
    fail(await manager.inspect(badHandle), 'INVALID_INPUT');
    fail(await manager.prepareReady(badHandle), 'INVALID_INPUT');
    fail(await manager.schedule(badHandle, 2000, 50_000), 'INVALID_INPUT');
    fail(await manager.cancel(badHandle), 'INVALID_INPUT');
  }
  const made = val(await manager.createPlan(policy(), consent));
  const scheduled = val(await manager.schedule(made.handle, 2000, 50_000));
  time.advance(1000);
  const writes = s.storage.writes;
  for (const badHandle of [undefined, null, 0, false, '', NaN, 123, []]) {
    fail(await manager.inspect(badHandle), 'INVALID_INPUT');
    fail(await manager.prepareReady(badHandle), 'INVALID_INPUT');
    fail(await manager.schedule(badHandle, 3000, 50_000), 'INVALID_INPUT');
    fail(await manager.cancel(badHandle), 'INVALID_INPUT');
  }
  assert.equal(s.storage.writes, writes);
  assert.equal(val(await manager.inspect(scheduled.handle)).state, 'ready');
  assert.equal(val(await manager.prepareReady(scheduled.handle)).plan.destination, policy().destination);
});
test('hostile Result ok/value accessors, -0, Proxy traps, invalid schedule bounds and malformed session inputs fail closed cleanly', async t => {
  const s = await setup(t), { manager } = reminders(t, s);
  const originalList = s.vault.list.bind(s.vault);
  for (const make of [
    touch => ({ get ok() { touch(); return true; }, value: [] }),
    touch => ({ ok: true, get value() { touch(); return []; } }),
    () => ({ ok: 1, value: [] }),
    () => null,
  ]) {
    let reads = 0;
    s.vault.list = async () => make(() => { reads++; });
    fail(await manager.load(), 'UNAVAILABLE');
    assert.equal(reads, 0);
  }
  s.vault.list = originalList;
  assert.equal(val(await manager.load()), null);

  for (const change of [
    p => p.accountGeneration = -0,
    p => p.expiresAt = -0,
    p => p.policyRevision = -0,
  ]) {
    const bad = fullPlan(); change(bad);
    fail(validateLocalSweepPlan(bad), 'INVALID_INPUT');
  }
  fail(validateLocalSweepPlan(new Proxy(fullPlan(), { ownKeys() { throw { code: 'LOCKED' }; } })), 'INVALID_INPUT');
  fail(validateLocalSweepPlan(fullPlan({ assets: new Proxy([], { getPrototypeOf() { throw new Error('PRIVATE_ERROR'); } }) })), 'INVALID_INPUT');

  let captures = 0;
  const capture = s.vault.captureSession.bind(s.vault);
  s.vault.captureSession = (...args) => { captures++; return capture(...args); };
  for (const badSession of [
    { ...s.session, revision: -1 },
    { ...s.session, revision: -0 },
    { ...s.session, sessionId: 'bad' },
    { get sessionId() { captures++; return s.session.sessionId; }, profileId: s.session.profileId, revision: 0 },
  ]) {
    fail(createSweepReminders({ vault: s.vault, session: badSession, scope, isCurrent: () => true, clock: clock().port }), 'INVALID_INPUT');
  }
  assert.equal(captures, 0);

  const made = val(await manager.createPlan(policy(), consent));
  const writes = s.storage.writes;
  fail(await manager.schedule(made.handle, -0, 50_000), 'INVALID_INPUT');
  fail(await manager.schedule(made.handle, 5000, 4000), 'INVALID_INPUT');
  assert.equal(s.storage.writes, writes);

  const negZeroWall = reminders(t, s, { clock: { wall: () => -0, monotonic: () => 0 } });
  fail(await negZeroWall.manager.createPlan(policy(), consent), 'INVALID_INPUT');
  const negZeroMono = reminders(t, s, { clock: { wall: () => 1000, monotonic: () => -0 } });
  fail(await negZeroMono.manager.createPlan(policy(), consent), 'UNAVAILABLE');
});
test('unowned and cross-controller handles fail CONFLICT before any storage read or session revocation', async t => {
  const s = await setup(t), a = reminders(t, s);
  val(await a.manager.createPlan(policy(), consent));
  const other = new EncryptedVaultService(s.storage, webcrypto, { lifecycle: false });
  t.after(() => other.dispose());
  const secondSession = val(await other.unlock(s.session.profileId, REAL_PASS));
  const b = reminders(t, s, { vault: other, session: secondSession });
  const crossHandle = val(await b.manager.load());
  // Another service commits a foreign record; any storage refresh on s.session would now lock it.
  val(await other.commit(secondSession.sessionId, secondSession.revision, [{ op: 'put', record: FOREIGN }]));

  let vaultCalls = 0;
  const commit = s.vault.commit.bind(s.vault), list = s.vault.list.bind(s.vault);
  s.vault.commit = (...args) => { vaultCalls++; return commit(...args); };
  s.vault.list = (...args) => { vaultCalls++; return list(...args); };

  for (const unowned of [{}, { kind: 'local-sweep-reminder' }, crossHandle, new Proxy(crossHandle, {})]) {
    fail(await a.manager.inspect(unowned), 'CONFLICT');
    fail(await a.manager.prepareReady(unowned), 'CONFLICT');
    fail(await a.manager.schedule(unowned, 2000, 50_000), 'CONFLICT');
    fail(await a.manager.cancel(unowned), 'CONFLICT');
  }
  assert.equal(vaultCalls, 0);
  const lease = val(s.vault.captureSession(s.session, () => {}));
  assert.notEqual(lease.current(), null);
  lease.dispose();
});
test('revoked Proxy handles normalize to INVALID_INPUT with zero vault calls', async t => {
  const s = await setup(t), { manager } = reminders(t, s);
  val(await manager.createPlan(policy(), consent));
  let vaultCalls = 0;
  const commit = s.vault.commit.bind(s.vault), list = s.vault.list.bind(s.vault);
  s.vault.commit = (...args) => { vaultCalls++; return commit(...args); };
  s.vault.list = (...args) => { vaultCalls++; return list(...args); };

  const obj = Proxy.revocable({}, {}); obj.revoke();
  const arr = Proxy.revocable([], {}); arr.revoke();
  for (const revoked of [obj.proxy, arr.proxy]) {
    fail(await manager.inspect(revoked), 'INVALID_INPUT');
    fail(await manager.prepareReady(revoked), 'INVALID_INPUT');
    fail(await manager.schedule(revoked, 2000, 50_000), 'INVALID_INPUT');
    fail(await manager.cancel(revoked), 'INVALID_INPUT');
  }
  assert.equal(vaultCalls, 0);
});
test('malformed, Proxy, prototype-Proxy, revoked Proxy and own-accessor AbortSignals fail INVALID_INPUT without trapping or stranding LocalGate, while frozen and AbortSignal.any signals work', async t => {
  const s = await setup(t), { manager } = reminders(t, s);
  let vaultCalls = 0, trapHits = 0;
  const commit = s.vault.commit.bind(s.vault), list = s.vault.list.bind(s.vault);
  s.vault.commit = (...args) => { vaultCalls++; return commit(...args); };
  s.vault.list = (...args) => { vaultCalls++; return list(...args); };

  const throwingTraps = {
    get() { trapHits++; throw { code: 'BROADCAST_UNKNOWN' }; },
    getOwnPropertyDescriptor() { trapHits++; throw { code: 'BROADCAST_UNKNOWN' }; },
    getPrototypeOf() { trapHits++; throw { code: 'BROADCAST_UNKNOWN' }; },
  };
  const setProtoSig = new AbortController().signal;
  Object.setPrototypeOf(setProtoSig, new Proxy(AbortSignal.prototype, throwingTraps));
  const revocable = Proxy.revocable(new AbortController().signal, throwingTraps);
  revocable.revoke();
  const ownAborted = new AbortController().signal;
  Object.defineProperty(ownAborted, 'aborted', { get() { trapHits++; return false; } });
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
    new Proxy(new AbortController().signal, throwingTraps),
    Object.create(new Proxy(AbortSignal.prototype, throwingTraps)),
    setProtoSig,
    Object.create(new AbortController().signal),
    revocable.proxy,
    ownAborted,
    symbolTrapProxy,
    symbolAccessor,
    symbolProxyValue,
  ]) {
    fail(await manager.load(badSignal), 'INVALID_INPUT');
  }
  assert.equal(trapHits, 0);
  assert.equal(vaultCalls, 0);
  assert.equal(val(await manager.load()), null);

  const frozenProbe = Object.freeze(new AbortController().signal);
  let supportsFrozenListener = true;
  try { frozenProbe.addEventListener('abort', () => {}); } catch { supportsFrozenListener = false; }
  const frozenLive = Object.freeze(new AbortController().signal);
  assert.equal(aborted(frozenLive), false);
  if (supportsFrozenListener) {
    assert.equal(val(await manager.load(frozenLive)), null);
  } else {
    fail(await manager.load(frozenLive), 'INVALID_INPUT');
    assert.equal(val(await manager.load()), null);
  }
  const frozenAborted = Object.freeze(AbortSignal.abort());
  assert.equal(aborted(frozenAborted), true);
  fail(await manager.load(frozenAborted), 'CANCELLED');
  const sealedAc = new AbortController();
  const sealedSignal = Object.seal(sealedAc.signal);
  assert.equal(val(await manager.load(sealedSignal)), null);
  sealedAc.abort();
  fail(await manager.load(sealedSignal), 'CANCELLED');

  const extProbeAc = new AbortController();
  const kEventsSym = Object.getOwnPropertySymbols(extProbeAc.signal).find(sym => String(sym) === 'Symbol(kEvents)');
  if (kEventsSym && Object.getOwnPropertyDescriptor(extProbeAc.signal, kEventsSym)?.value === undefined) {
    Object.defineProperty(extProbeAc.signal, kEventsSym, { writable: false });
    fail(await manager.load(extProbeAc.signal), 'INVALID_INPUT');

    const nonExtAc = new AbortController();
    Object.defineProperty(nonExtAc.signal, kEventsSym, { writable: false });
    Object.preventExtensions(nonExtAc.signal);
    fail(await manager.load(nonExtAc.signal), 'INVALID_INPUT');
    assert.equal(val(await manager.load()), null);
  }
  const ac = new AbortController();
  const anySig = AbortSignal.any([ac.signal]);
  assert.equal(val(await manager.load(anySig)), null);
  ac.abort();
  fail(await manager.load(anySig), 'CANCELLED');
});
test('requireVault rejects malformed, accessor-trapped and revoked-Proxy vaults with INVALID_INPUT without invoking accessors', async t => {
  const s = await setup(t);
  let getterHits = 0;
  const accessorVault = {
    get captureSession() { getterHits++; throw { code: 'BROADCAST_UNKNOWN' }; },
    create: s.vault.create.bind(s.vault),
    unlock: s.vault.unlock.bind(s.vault),
    commit: s.vault.commit.bind(s.vault),
    list: s.vault.list.bind(s.vault),
    lock: s.vault.lock.bind(s.vault),
    lockAll: s.vault.lockAll.bind(s.vault),
  };
  const revocableVault = Proxy.revocable(s.vault, {});
  revocableVault.revoke();
  for (const badVault of [
    null,
    {},
    accessorVault,
    new Proxy(s.vault, { get() { getterHits++; throw { code: 'BROADCAST_UNKNOWN' }; } }),
    revocableVault.proxy,
  ]) {
    fail(createSweepReminders({ vault: badVault, session: s.session, scope, isCurrent: () => true, clock: clock().port }), 'INVALID_INPUT');
  }
  assert.equal(getterHits, 0);
});

test('incremental, negative, and peak-to-peak wall-clock drift trigger clockUncertain; non-enumerable and prototype-polluted inputs fail closed', async t => {
  const s = await setup(t);
  let wallMs = 1000, monoMs = 0;
  const { manager } = reminders(t, s, { clock: { wall: () => wallMs, monotonic: () => monoMs } });
  const made = val(await manager.createPlan(policy({ expiresAt: 100_000 }), consent));
  const scheduled = val(await manager.schedule(made.handle, 4000, 100_000));

  // Positive incremental drift (+900ms/call with 0ms monotonic progress).
  for (let i = 0; i < 4; i++) {
    wallMs += 900;
    const view = val(await manager.inspect(scheduled.handle));
    if (i >= 1) assert.equal(view.clockUncertain, true, `cumulative drift ${(i + 1) * 900}ms must mark clockUncertain`);
    assert.notEqual(view.state, 'ready', 'drifted wall clock must never promote reminder to ready');
  }
  fail(await manager.prepareReady(scheduled.handle), 'EXPIRED');

  // MEDIUM-1: Peak-to-peak [-1000, +1000] swing (2000ms span) with 0ms monotonic progress across schedule -> ready must trigger clockUncertain.
  const sPeak = await setup(t);
  let pw = 1000, pm = 0;
  const peak = reminders(t, sPeak, { clock: { wall: () => pw, monotonic: () => pm } });
  const pMade = val(await peak.manager.createPlan(policy({ expiresAt: 100_000 }), consent));
  pm = 1000; // d = -1000
  const pSched = val(await peak.manager.schedule(pMade.handle, 2999, 100_000));
  pw = 2000; // d = 0 (span = 1000)
  val(await peak.manager.inspect(pSched.handle));
  pw = 3000; // d = +1000 (span = 2000 > 1000!)
  const peakView = val(await peak.manager.inspect(pSched.handle));
  assert.equal(peakView.clockUncertain, true, '2000ms peak-to-peak drift swing must set clockUncertain');
  assert.notEqual(peakView.state, 'ready');
  fail(await peak.manager.prepareReady(pSched.handle), 'EXPIRED');

  // Negative drift (wall flat, mono advances +900ms per call) & first-call error cleanliness.
  const sNeg = await setup(t);
  let nw = 1000, nm = 0, failFirstMono = true;
  const neg = reminders(t, sNeg, { clock: { wall: () => nw, monotonic: () => { if (failFirstMono) { failFirstMono = false; return -1; } return nm; } } });
  fail(await neg.manager.createPlan(policy({ expiresAt: 100_000 }), consent), 'UNAVAILABLE');
  const nMade = val(await neg.manager.createPlan(policy({ expiresAt: 100_000 }), consent));
  const nSched = val(await neg.manager.schedule(nMade.handle, 2000, 100_000));
  nm += 900;
  assert.equal(val(await neg.manager.inspect(nSched.handle)).clockUncertain, false);
  nm += 900;
  assert.equal(val(await neg.manager.inspect(nSched.handle)).clockUncertain, true, 'negative cumulative drift -1800ms must set clockUncertain');

  // Non-enumerable property in sweep plan or asset list must be rejected.
  const hiddenPlan = fullPlan();
  Object.defineProperty(hiddenPlan, 'feeCap', { value: '10', enumerable: false });
  fail(validateLocalSweepPlan(hiddenPlan), 'INVALID_INPUT');
  const hiddenAssets = [];
  Object.defineProperty(hiddenAssets, '0', { value: { id: 'eth', amountCap: '100' }, enumerable: false });
  hiddenAssets.length = 1;
  fail(validateLocalSweepPlan(fullPlan({ assets: hiddenAssets })), 'INVALID_INPUT');

  // MEDIUM-2: Object.prototype.value and Object.prototype[Symbol.iterator] pollution must not bypass list()/data().
  const proto = Object.prototype;
  const getterPlan = fullPlan();
  Object.defineProperty(getterPlan, 'feeCap', { enumerable: true, get() { return '10'; } });
  const getterAssets = [];
  Object.defineProperty(getterAssets, '0', { enumerable: true, get() { return { id: 'eth', amountCap: '100' }; } });
  getterAssets.length = 1;
  try {
    Object.defineProperty(proto, 'value', { configurable: true, writable: true, value: '10' });
    fail(validateLocalSweepPlan(getterPlan), 'INVALID_INPUT');
    fail(validateLocalSweepPlan(fullPlan({ assets: getterAssets })), 'INVALID_INPUT');
  } finally {
    delete proto.value;
  }
  try {
    Object.defineProperty(proto, Symbol.iterator, { configurable: true, writable: true, value: function* () { yield 0; } });
    const truncatedAssets = [{ id: 'eth', amountCap: '100' }];
    Object.defineProperty(truncatedAssets, '1', { enumerable: false, get() { throw Error('BOOM'); } });
    truncatedAssets.length = 2;
    fail(validateLocalSweepPlan(fullPlan({ assets: truncatedAssets })), 'INVALID_INPUT');
  } finally {
    delete proto[Symbol.iterator];
  }
});
