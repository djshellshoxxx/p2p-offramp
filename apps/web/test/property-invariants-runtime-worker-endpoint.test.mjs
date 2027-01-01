import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  EncryptedVaultService,
  EncryptedBackupService,
  BackupError,
} from '../../../packages/storage/index.ts';
import {
  RUNTIME_IDLE_TIMEOUT_MS,
  RUNTIME_REQUEST_TIMEOUT_MS,
  RUNTIME_DISPOSE_TIMEOUT_MS,
  MAX_SAVED_REVIEWS,
  MAX_SAVED_REVIEW_BYTES,
  SAVED_REVIEW_SCHEMA_VERSION,
  encodeBase64url,
  encodeSavedReviewPayload,
} from '../../../packages/schemas/index.ts';
import { AppRuntime } from '../src/runtime/app-runtime.ts';
import { createVaultWorkerEndpoint } from '../src/runtime/worker-endpoint.ts';
import { startAppServices } from '../src/app-services.ts';

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng, min, max) {
  return min + Math.floor(rng() * (max - min + 1));
}

function pick(rng, items) {
  return items[Math.floor(rng() * items.length)];
}

function randomBytes(rng, len) {
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = Math.floor(rng() * 256);
  return out;
}

function randomHex(rng, len) {
  const chars = '0123456789abcdef';
  let out = '';
  for (let i = 0; i < len; i++) out += chars[Math.floor(rng() * 16)];
  return out;
}

const VALID_CONFIG = Object.freeze({ version: 1, ReleaseEnabled: 0, connectOrigins: [] });
const LOCKED_STATUS = Object.freeze({ state: 'locked', handle: null });
const PASS_A = 'runtime-worker-pbt-passphrase-alpha-01';
const PASS_B = 'runtime-worker-pbt-passphrase-bravo-02';
const PASS_C = 'runtime-worker-pbt-passphrase-charlie-03';
const TEMPLATE_DEFAULTS = Object.freeze({
  networkId: 'local-evm',
  deploymentId: 'escrow-local-v1',
  assetId: 'native',
  amountBaseUnits: '123456789',
  fiatCurrency: 'USD',
  fiatMinorUnits: '100',
  fiatScale: 2,
});
const TEMPLATE_CHANGE = Object.freeze({
  kind: 'put-template',
  slot: 0,
  defaults: TEMPLATE_DEFAULTS,
});
const TEMPLATE_CONSENT = Object.freeze({
  reviewed: true,
  logicalOnly: true,
  backupAndRemoteLimitsAcknowledged: true,
});

const clone = value => structuredClone(value);
const flush = () => new Promise(resolve => setImmediate(resolve));

function requireOk(result, label) {
  assert.equal(result.ok, true, `${label}: expected ok=true, got ${JSON.stringify(result)}`);
  return result.value;
}

function requireErr(result, expectedCode, label) {
  assert.equal(result.ok, false, `${label}: expected ok=false, got ${JSON.stringify(result)}`);
  assert.equal(result.error.code, expectedCode, `${label}: expected code=${expectedCode}, got ${result.error.code}`);
  assert.doesNotMatch(JSON.stringify(result.error), /SECRET|passphrase|sessionId|wrappedKey|https:\/\//i, `${label}: error leaked forbidden detail`);
}

let savedSecureDescriptor;
beforeEach(() => {
  savedSecureDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'isSecureContext');
  Object.defineProperty(globalThis, 'isSecureContext', { configurable: true, value: true });
});
afterEach(() => {
  if (savedSecureDescriptor) Object.defineProperty(globalThis, 'isSecureContext', savedSecureDescriptor);
  else delete globalThis.isSecureContext;
});

class InMemoryVaultStore {
  rows = new Map();
  writes = 0;
  subscribeInvalidation() { return () => {}; }
  async get(id) { return clone(this.rows.get(id)); }
  async listProfileIds() {
    return Object.freeze({ profileIds: Object.freeze([...this.rows.keys()]), truncated: false });
  }
  async add(row, options) {
    options?.assertCurrent?.();
    this.rows.set(row.profileId, clone(row));
    this.writes++;
  }
  async compareAndSwap(expected, next, options) {
    options?.assertCurrent?.();
    if (JSON.stringify(this.rows.get(expected.profileId)) !== JSON.stringify(expected)) {
      throw Object.assign(new Error('CONFLICT'), { code: 'CONFLICT' });
    }
    this.rows.set(next.profileId, clone(next));
    this.writes++;
  }
}

/** Deterministic in-memory fake vault faithful to EncryptedVaultService contracts (multi-listener revoke Set, empty-mutation no-bump). */
class FastFakeVault {
  profiles = new Map(); // profileId -> { passphrase, revision, records: Map<string, PrivateRecordV1> }
  activeSessions = new Map(); // sessionId -> { profileId, revision, alive, onRevokes: Set<() => void> }
  nextProfileNum = 1;
  nextSessionNum = 1;
  commits = 0;
  lockCalls = 0;
  lockAllCalls = 0;
  disposed = 0;
  capturedVerifyBytes = [];
  nextError = null;
  captureHook = null;
  assertFreshHook = null;

  seedProfile(profileId, passphrase) {
    this.profiles.set(profileId, {
      passphrase,
      revision: 0,
      records: new Map(),
    });
  }

  #newProfileId() {
    return (this.nextProfileNum++).toString(16).padStart(32, '0');
  }

  #newSessionId() {
    return `S${(this.nextSessionNum++).toString(36).padStart(42, '0')}`;
  }

  async listProfiles() {
    if (this.nextError) { const code = this.nextError; this.nextError = null; return { ok: false, error: { code, message: 'SECRET-internal' } }; }
    return { ok: true, value: Object.freeze({ profileIds: Object.freeze([...this.profiles.keys()]), truncated: false }) };
  }

  async create(passphrase, signal, assertCurrent) {
    if (signal?.aborted) return { ok: false, error: { code: 'CANCELLED' } };
    if (this.nextError) { const code = this.nextError; this.nextError = null; return { ok: false, error: { code, message: 'SECRET-internal' } }; }
    assertCurrent?.();
    const profileId = this.#newProfileId();
    this.seedProfile(profileId, passphrase);
    const sessionId = this.#newSessionId();
    this.activeSessions.set(sessionId, { profileId, revision: 0, alive: true, onRevokes: new Set() });
    return { ok: true, value: { sessionId, profileId, revision: 0 } };
  }

  async unlock(profileId, passphrase, signal) {
    if (signal?.aborted) return { ok: false, error: { code: 'CANCELLED' } };
    if (this.nextError) { const code = this.nextError; this.nextError = null; return { ok: false, error: { code, message: 'SECRET-internal' } }; }
    const row = this.profiles.get(profileId);
    if (!row) return { ok: false, error: { code: 'NOT_FOUND' } };
    if (row.passphrase !== passphrase) return { ok: false, error: { code: 'AUTHENTICATION_FAILED' } };
    const sessionId = this.#newSessionId();
    this.activeSessions.set(sessionId, { profileId, revision: row.revision, alive: true, onRevokes: new Set() });
    return { ok: true, value: { sessionId, profileId, revision: row.revision } };
  }

  captureSession(session, onRevoke) {
    if (this.captureHook) {
      const fn = this.captureHook;
      this.captureHook = null;
      return fn(session, onRevoke);
    }
    const entry = this.activeSessions.get(session.sessionId);
    if (!entry || !entry.alive) return { ok: false, error: { code: 'LOCKED' } };
    if (typeof onRevoke === 'function') entry.onRevokes.add(onRevoke);
    let leaseLive = true;
    return {
      ok: true,
      value: {
        current: () => {
          if (!leaseLive || !entry.alive) return null;
          const row = this.profiles.get(entry.profileId);
          return row ? { sessionId: session.sessionId, profileId: entry.profileId, revision: entry.revision } : null;
        },
        dispose: () => {
          leaseLive = false;
          if (typeof onRevoke === 'function') entry.onRevokes.delete(onRevoke);
        },
      },
    };
  }

  lock(sessionId) {
    this.lockCalls++;
    const entry = this.activeSessions.get(sessionId);
    if (!entry || !entry.alive) return;
    entry.alive = false;
    for (const cb of [...entry.onRevokes]) cb();
    entry.onRevokes.clear();
  }

  lockAll() {
    this.lockAllCalls++;
    for (const entry of this.activeSessions.values()) {
      if (entry.alive) {
        entry.alive = false;
        for (const cb of [...entry.onRevokes]) cb();
        entry.onRevokes.clear();
      }
    }
  }

  async assertFresh(sessionId, signal) {
    if (this.assertFreshHook) {
      const res = await this.assertFreshHook(sessionId, signal);
      if (res !== undefined) return res;
    }
    if (signal?.aborted) return { ok: false, error: { code: 'CANCELLED' } };
    const entry = this.activeSessions.get(sessionId);
    if (!entry || !entry.alive) return { ok: false, error: { code: 'LOCKED' } };
    const row = this.profiles.get(entry.profileId);
    if (!row || row.revision !== entry.revision) return { ok: false, error: { code: 'CONFLICT' } };
    return { ok: true, value: row.revision };
  }

  async list(sessionId, kind) {
    const entry = this.activeSessions.get(sessionId);
    if (!entry || !entry.alive) return { ok: false, error: { code: 'LOCKED' } };
    const row = this.profiles.get(entry.profileId);
    if (!row) return { ok: false, error: { code: 'NOT_FOUND' } };
    const all = [...row.records.values()];
    return { ok: true, value: kind ? all.filter(r => r.kind === kind) : all };
  }

  async commit(sessionId, expectedRevision, mutations, signal, assertCurrent) {
    if (signal?.aborted) return { ok: false, error: { code: 'CANCELLED' } };
    if (this.nextError) { const code = this.nextError; this.nextError = null; return { ok: false, error: { code, message: 'SECRET-internal' } }; }
    assertCurrent?.();
    const entry = this.activeSessions.get(sessionId);
    if (!entry || !entry.alive) return { ok: false, error: { code: 'LOCKED' } };
    const row = this.profiles.get(entry.profileId);
    if (!row || row.revision !== expectedRevision || entry.revision !== expectedRevision) {
      return { ok: false, error: { code: 'CONFLICT' } };
    }
    if (mutations.length === 0) {
      return { ok: true, value: row.revision };
    }
    for (const m of mutations) {
      if (m.op === 'put') row.records.set(m.record.id, clone(m.record));
      else if (m.op === 'delete') row.records.delete(m.id);
    }
    row.revision++;
    entry.revision = row.revision;
    this.commits++;
    return { ok: true, value: row.revision };
  }

  async verifyBackup(sessionId, bytes, passphrase, signal, assertCurrent) {
    this.capturedVerifyBytes.push(bytes);
    if (signal?.aborted) return { ok: false, error: { code: 'CANCELLED' } };
    assertCurrent?.();
    const entry = this.activeSessions.get(sessionId);
    if (!entry || !entry.alive) return { ok: false, error: { code: 'LOCKED' } };
    const row = this.profiles.get(entry.profileId);
    if (!row) return { ok: false, error: { code: 'NOT_FOUND' } };
    if (row.passphrase !== passphrase) {
      return { ok: false, error: { code: 'AUTHENTICATION_FAILED' } };
    }
    return {
      ok: true,
      value: Object.freeze({
        profileId: entry.profileId,
        revision: row.revision,
        scope: 'complete-profile-v1',
        envelopeSha256: '1'.repeat(64),
        backupSha256: '2'.repeat(64),
      }),
    };
  }

  dispose() {
    this.disposed++;
    this.lockAll();
  }
}

class FastFakeBackup {
  disposed = 0;
  nextError = null;
  async exportWithStatus() {
    if (this.nextError) { const err = this.nextError; this.nextError = null; throw err; }
    throw new BackupError('NOT_FOUND');
  }
  async restore() {
    if (this.nextError) { const err = this.nextError; this.nextError = null; throw err; }
    return { newProfileId: '9'.repeat(32), records: 0 };
  }
  dispose() {
    this.disposed++;
  }
}

class BridgedPort extends EventTarget {
  sent = [];
  received = [];
  terminated = 0;
  handler = null;
  cleanup = null;
  postMessage(command) {
    const copied = clone(command);
    this.sent.push(copied);
    queueMicrotask(() => this.handler?.(copied));
  }
  reply(message) {
    const copied = clone(message);
    this.received.push(copied);
    queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: copied })));
  }
  terminate() {
    this.terminated++;
    this.cleanup?.();
  }
}

function makeMockPort(customHandler) {
  const port = new BridgedPort();
  port.handler = command => {
    if (customHandler) {
      const handled = customHandler(command, port);
      if (handled === true) return;
    }
    const { version, requestId, generation, operation } = command;
    port.reply({ version, requestId, generation, operation, kind: 'response', result: { ok: true, value: LOCKED_STATUS } });
  };
  return port;
}

// Create one real encrypted backup once for cross-profile exportEncrypted verification
const REAL_BACKUP_SAMPLE = await (async () => {
  const store = new InMemoryVaultStore();
  const vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
  const backup = new EncryptedBackupService(store);
  try {
    const session = requireOk(await vault.create(PASS_A), 'fixture vault create');
    const exported = await backup.exportWithStatus(session.profileId);
    return { profileId: session.profileId, exported };
  } finally {
    vault.dispose();
    backup.dispose();
  }
})();

test('PBT: AppRuntime config/env gating, protocol attacks, #acceptStatus/#profileCommand bindings, abort/BUSY/lifecycle/timers, and verifyBackup zeroing', async t => {
  const SEEDS = [0x94010001, 0x94010002];

  assert.equal(RUNTIME_IDLE_TIMEOUT_MS, 300_000, 'seed=0x0 tag=app-runtime: pinned RUNTIME_IDLE_TIMEOUT_MS');
  assert.equal(RUNTIME_REQUEST_TIMEOUT_MS, 30_000, 'seed=0x0 tag=app-runtime: pinned RUNTIME_REQUEST_TIMEOUT_MS');
  assert.equal(RUNTIME_DISPOSE_TIMEOUT_MS, 1_000, 'seed=0x0 tag=app-runtime: pinned RUNTIME_DISPOSE_TIMEOUT_MS');
  assert.equal(MAX_SAVED_REVIEWS, 8, 'seed=0x0 tag=app-runtime: pinned MAX_SAVED_REVIEWS');

  for (const seed of SEEDS) {
    const rng = mulberry32(seed);
    const ctx = `seed=0x${seed.toString(16)} tag=app-runtime`;
    let workerConstructions = 0;
    const badConfigs = [
      null,
      undefined,
      'invalid',
      42,
      { version: 2, ReleaseEnabled: 0, connectOrigins: [] },
      { version: 1, ReleaseEnabled: 1, connectOrigins: [] },
      { version: 1, ReleaseEnabled: true, connectOrigins: [] },
      { version: 1, ReleaseEnabled: 0, connectOrigins: ['https://evil.invalid'] },
      { version: 1, ReleaseEnabled: 0, connectOrigins: [], extra: randomHex(rng, 8) },
    ];
    for (let i = 0; i < badConfigs.length; i++) {
      const res = await AppRuntime.start(badConfigs[i], {
        createWorker: () => { workerConstructions++; return makeMockPort(); },
        lifecycle: false,
      });
      requireErr(res, 'INVALID_INPUT', `${ctx} badConfig[${i}]`);
    }
    assert.equal(workerConstructions, 0, `${ctx}: invalid configs must never construct Worker`);

    // Insecure context & throwing createWorker -> UNSUPPORTED_ENVIRONMENT
    Object.defineProperty(globalThis, 'isSecureContext', { configurable: true, value: false });
    try {
      const res = await AppRuntime.start(VALID_CONFIG, {
        createWorker: () => { workerConstructions++; return makeMockPort(); },
        lifecycle: false,
      });
      requireErr(res, 'UNSUPPORTED_ENVIRONMENT', `${ctx} insecureContext`);
      assert.equal(workerConstructions, 0, `${ctx}: insecure context must not construct Worker`);
    } finally {
      Object.defineProperty(globalThis, 'isSecureContext', { configurable: true, value: true });
    }
    const throwRes = await AppRuntime.start(VALID_CONFIG, {
      createWorker: () => { throw new Error('SECRET worker spawn crash'); },
      lifecycle: false,
    });
    requireErr(throwRes, 'UNSUPPORTED_ENVIRONMENT', `${ctx} throwing createWorker`);

    // Malicious init returning unlocked state -> PROTOCOL_ERROR + terminate
    const badInitPort = makeMockPort((cmd, p) => {
      if (cmd.operation === 'init') {
        p.reply({
          version: 1, requestId: cmd.requestId, generation: cmd.generation, operation: 'init',
          kind: 'response',
          result: { ok: true, value: { state: 'unlocked', handle: { id: 'A'.repeat(43), generation: 0, purpose: 'vault', profileId: randomHex(rng, 32) } } },
        });
        return true;
      }
      return false;
    });
    requireErr(await AppRuntime.start(VALID_CONFIG, { createWorker: () => badInitPort, lifecycle: false }), 'PROTOCOL_ERROR', `${ctx} init unlocked`);
    assert.equal(badInitPort.terminated, 1, `${ctx}: bad init terminates Worker`);

    const profileA = randomHex(rng, 32);
    const candidateB = randomHex(rng, 32);
    const profileB = candidateB === profileA ? 'f'.repeat(32) : candidateB;
    const handleIdA = encodeBase64url(randomBytes(rng, 32));
    const handleIdB = encodeBase64url(randomBytes(rng, 32));

    // Stale generation & unknown requestId <= sequence ignored; future generation / requestId > sequence / op mismatch / malformed data / worker error -> close!
    {
      const port = makeMockPort((cmd, p) => {
        if (cmd.operation === 'unlock') {
          p.reply({
            version: 1, requestId: cmd.requestId, generation: cmd.generation, operation: 'unlock',
            kind: 'response',
            result: { ok: true, value: { state: 'unlocked', handle: { id: handleIdA, generation: cmd.generation, purpose: 'vault', profileId: cmd.profileId } } },
          });
          return true;
        }
        return false;
      });
      const rt = requireOk(await AppRuntime.start(VALID_CONFIG, { createWorker: () => port, lifecycle: false }), `${ctx} stale-gen start`);
      try {
        requireOk(await rt.lock(), `${ctx} lock to gen 1`);
        const h = requireOk(await rt.unlock(profileA, PASS_A), `${ctx} unlock gen 1`);
        port.reply({ version: 1, requestId: 999, generation: 0, operation: 'status', kind: 'response', result: { ok: true, value: LOCKED_STATUS } });
        port.reply({ version: 1, requestId: 1, generation: 1, operation: 'status', kind: 'response', result: { ok: true, value: LOCKED_STATUS } });
        await flush();
        assert.equal(rt.isCurrent(h), true, `${ctx}: stale generation & old requestId ignored`);
        assert.equal(port.terminated, 0, `${ctx}: open after ignored messages`);

        // Unsolicited kind: 'locked' triggers lock() and revokes active handle (app-runtime.ts:179)!
        port.reply({ version: 1, kind: 'locked', generation: 1 });
        await flush();
        assert.equal(rt.isCurrent(h), false, `${ctx}: unsolicited locked revoked handle`);
        assert.equal(rt.current.state, 'locked', `${ctx}: unsolicited locked transitioned to locked`);
        assert.equal(port.sent.some(c => c.operation === 'lock' && c.generation === 2), true, `${ctx}: unsolicited locked dispatched lock generation 2`);
        assert.equal(port.terminated, 0, `${ctx}: unsolicited locked does not terminate Worker`);

        // Future generation -> PROTOCOL_ERROR + terminate
        port.reply({ version: 1, requestId: 1, generation: 9, operation: 'status', kind: 'response', result: { ok: true, value: LOCKED_STATUS } });
        await flush();
        assert.equal(port.terminated, 1, `${ctx}: future generation terminates Worker`);
        requireErr(await rt.status(), 'LOCKED', `${ctx}: closed runtime refuses status`);
      } finally { await rt.dispose(); }
    }

    // Malformed MessageEvent.data, worker 'error', worker 'messageerror', requestId > sequence, op mismatch -> terminal close
    for (const [label, trigger, expectedCode] of [
      ['requestId>seq', p => p.reply({ version: 1, requestId: 99, generation: 0, operation: 'status', kind: 'response', result: { ok: true, value: LOCKED_STATUS } }), 'PROTOCOL_ERROR'],
      ['op-mismatch', (p, cmd) => p.reply({ version: 1, requestId: cmd.requestId, generation: cmd.generation, operation: 'status', kind: 'response', result: { ok: true, value: LOCKED_STATUS } }), 'PROTOCOL_ERROR'],
      ['malformed-data', p => p.dispatchEvent(new MessageEvent('message', { data: { bogus: true } })), 'PROTOCOL_ERROR'],
      ['worker-error', p => p.dispatchEvent(new Event('error')), 'STORAGE_UNAVAILABLE'],
      ['worker-messageerror', p => p.dispatchEvent(new Event('messageerror')), 'STORAGE_UNAVAILABLE'],
    ]) {
      const held = Promise.withResolvers();
      const port = makeMockPort(cmd => { if (cmd.operation === 'listProfiles') { held.resolve(cmd); return true; } return false; });
      const rt = requireOk(await AppRuntime.start(VALID_CONFIG, { createWorker: () => port, lifecycle: false }), `${ctx} ${label} start`);
      try {
        const pending = rt.listProfiles();
        const heldCmd = await held.promise;
        trigger(port, heldCmd);
        requireErr(await pending, expectedCode, `${ctx} ${label} settles pending with ${expectedCode}`);
        assert.equal(port.terminated, 1, `${ctx} ${label} terminates Worker`);
      } finally { await rt.dispose(); }
    }

    // Unsolicited kind:'closed' propagates exact closed code to pending request and terminates Worker (app-runtime.ts:178)
    for (const closeCode of ['STORAGE_UNAVAILABLE', 'UNSUPPORTED_ENVIRONMENT', 'PROTOCOL_ERROR']) {
      const held = Promise.withResolvers();
      const port = makeMockPort(cmd => { if (cmd.operation === 'listProfiles') { held.resolve(cmd); return true; } return false; });
      const rt = requireOk(await AppRuntime.start(VALID_CONFIG, { createWorker: () => port, lifecycle: false }), `${ctx} closed-${closeCode} start`);
      try {
        const pending = rt.listProfiles();
        await held.promise;
        port.reply({ version: 1, kind: 'closed', generation: 0, code: closeCode });
        requireErr(await pending, closeCode, `${ctx} closed-${closeCode} settles pending with exact code`);
        assert.equal(port.terminated, 1, `${ctx} closed-${closeCode} terminates Worker`);
        requireErr(await rt.status(), 'LOCKED', `${ctx} closed-${closeCode} subsequent status returns LOCKED`);
      } finally { await rt.dispose(); }
    }

    // Mid-flight AbortSignal abort -> CANCELLED, advances generation, sends lock, ignores late old-gen reply (app-runtime.ts:229,232)
    {
      const unlockHeld = Promise.withResolvers();
      let heldCmd = null;
      const port = makeMockPort((cmd, p) => {
        if (cmd.operation === 'unlock' && !heldCmd) {
          heldCmd = cmd;
          unlockHeld.resolve();
          return true;
        }
        return false;
      });
      const rt = requireOk(await AppRuntime.start(VALID_CONFIG, { createWorker: () => port, lifecycle: false }), `${ctx} mid-abort start`);
      try {
        const ac = new AbortController();
        const pending = rt.unlock(profileA, PASS_A, ac.signal);
        await unlockHeld.promise;
        // Concurrent public command while unlock in-flight -> BUSY (app-runtime.ts:215)!
        requireErr(await rt.listProfiles(), 'BUSY', `${ctx}: AppRuntime concurrent public command -> BUSY`);
        ac.abort();
        requireErr(await pending, 'CANCELLED', `${ctx}: mid-flight abort settles CANCELLED`);
        assert.equal(rt.current.state, 'locked', `${ctx}: mid-flight abort stays locked`);
        assert.equal(port.sent.some(c => c.operation === 'lock' && c.generation === 1), true, `${ctx}: mid-flight abort sends generation 1 lock`);
        // Late old-generation unlock reply is ignored
        port.reply({
          version: 1, requestId: heldCmd.requestId, generation: 0, operation: 'unlock',
          kind: 'response',
          result: { ok: true, value: { state: 'unlocked', handle: { id: handleIdA, generation: 0, purpose: 'vault', profileId: profileA } } },
        });
        await flush();
        assert.equal(rt.current.state, 'locked', `${ctx}: late old-gen unlock reply ignored after abort`);
      } finally { await rt.dispose(); }
    }

    // #acceptStatus guards: unlock wrong profileId, unlock returning locked, status returning unlocked while locked, status returning mismatched handle, clock throw in #arm()
    const acceptStatusCases = [
      {
        label: 'unlock-wrong-profileId',
        setupUnlocked: false,
        op: 'unlock',
        invoke: rt => rt.unlock(profileA, PASS_A),
        replyVal: cmd => ({ state: 'unlocked', handle: { id: handleIdA, generation: cmd.generation, purpose: 'vault', profileId: profileB } }),
      },
      {
        label: 'unlock-returns-locked',
        setupUnlocked: false,
        op: 'unlock',
        invoke: rt => rt.unlock(profileA, PASS_A),
        replyVal: () => LOCKED_STATUS,
      },
      {
        label: 'create-returns-locked',
        setupUnlocked: false,
        op: 'create',
        invoke: rt => rt.create(PASS_A),
        replyVal: () => LOCKED_STATUS,
      },
      {
        label: 'status-unlocked-while-locked',
        setupUnlocked: false,
        op: 'status',
        invoke: rt => rt.status(),
        replyVal: cmd => ({ state: 'unlocked', handle: { id: handleIdA, generation: cmd.generation, purpose: 'vault', profileId: profileA } }),
      },
      {
        label: 'status-mismatched-handle',
        setupUnlocked: true,
        op: 'status',
        invoke: rt => rt.status(),
        replyVal: cmd => ({ state: 'unlocked', handle: { id: handleIdB, generation: cmd.generation, purpose: 'vault', profileId: profileA } }),
      },
    ];
    for (const ac of acceptStatusCases) {
      const port = makeMockPort((cmd, p) => {
        if (cmd.operation === 'unlock' && ac.setupUnlocked) {
          p.reply({ version: 1, requestId: cmd.requestId, generation: cmd.generation, operation: 'unlock', kind: 'response', result: { ok: true, value: { state: 'unlocked', handle: { id: handleIdA, generation: cmd.generation, purpose: 'vault', profileId: cmd.profileId } } } });
          return true;
        }
        if (cmd.operation === ac.op) {
          p.reply({ version: 1, requestId: cmd.requestId, generation: cmd.generation, operation: ac.op, kind: 'response', result: { ok: true, value: ac.replyVal(cmd) } });
          return true;
        }
        return false;
      });
      const rt = requireOk(await AppRuntime.start(VALID_CONFIG, { createWorker: () => port, lifecycle: false }), `${ctx} ${ac.label} start`);
      try {
        if (ac.setupUnlocked) requireOk(await rt.unlock(profileA, PASS_A), `${ctx} ${ac.label} setup unlock`);
        requireErr(await ac.invoke(rt), 'PROTOCOL_ERROR', `${ctx} ${ac.label}`);
        assert.equal(port.terminated, 1, `${ctx} ${ac.label}: terminates Worker`);
      } finally { await rt.dispose(); }
    }

    // Clock throw inside #arm() during opening closes with UNSUPPORTED_ENVIRONMENT before publishing handle (app-runtime.ts:160)
    {
      const port = makeMockPort((cmd, p) => {
        if (cmd.operation === 'unlock') {
          p.reply({ version: 1, requestId: cmd.requestId, generation: cmd.generation, operation: 'unlock', kind: 'response', result: { ok: true, value: { state: 'unlocked', handle: { id: handleIdA, generation: cmd.generation, purpose: 'vault', profileId: cmd.profileId } } } });
          return true;
        }
        return false;
      });
      const rt = requireOk(await AppRuntime.start(VALID_CONFIG, { createWorker: () => port, lifecycle: false, now: () => { throw new Error('SECRET arm clock'); } }), `${ctx} arm-throw start`);
      try {
        requireErr(await rt.unlock(profileA, PASS_A), 'UNSUPPORTED_ENVIRONMENT', `${ctx}: clock throw in #arm() -> UNSUPPORTED_ENVIRONMENT`);
        assert.equal(rt.current.state, 'locked', `${ctx}: never publishes handle on #arm() throw`);
        assert.equal(port.terminated, 1, `${ctx}: #arm() throw terminates Worker`);
      } finally { await rt.dispose(); }
    }

    // exportEncrypted cross-profile envelope guard (app-runtime.ts:205-207)
    {
      const otherId = REAL_BACKUP_SAMPLE.profileId === 'a'.repeat(32) ? 'b'.repeat(32) : 'a'.repeat(32);
      const port = makeMockPort((cmd, p) => {
        if (cmd.operation === 'exportEncrypted') {
          p.reply({ version: 1, requestId: cmd.requestId, generation: cmd.generation, operation: 'exportEncrypted', kind: 'response', result: { ok: true, value: REAL_BACKUP_SAMPLE.exported } });
          return true;
        }
        return false;
      });
      const rt = requireOk(await AppRuntime.start(VALID_CONFIG, { createWorker: () => port, lifecycle: false }), `${ctx} export-cross-profile start`);
      try {
        requireErr(await rt.exportEncrypted(otherId), 'PROTOCOL_ERROR', `${ctx}: exportEncrypted cross-profile envelope -> PROTOCOL_ERROR`);
        assert.equal(port.terminated, 1, `${ctx}: exportEncrypted cross-profile terminates Worker`);
      } finally { await rt.dispose(); }
    }

    // verifyBackup / checkBackupVerification wrong profileId -> PROTOCOL_ERROR + terminate;
    // AND verifyBackup zeroes command.bytes synchronously in postMessage finally (even on throw!)
    for (const mode of ['verifyBackup-wrong-profile', 'checkBackup-wrong-profile', 'verifyBackup-postMessage-throws']) {
      let seenCommandRef = null;
      let bytesNonZeroInsidePost = false;
      const port = new EventTarget();
      port.terminated = 0;
      port.terminate = () => { port.terminated++; };
      port.postMessage = command => {
        if (command.operation === 'verifyBackup') {
          seenCommandRef = command;
          bytesNonZeroInsidePost = command.bytes.some(b => b !== 0);
          if (mode === 'verifyBackup-postMessage-throws') throw new Error('SECRET transport failure');
          queueMicrotask(() => {
            port.dispatchEvent(new MessageEvent('message', {
              data: {
                version: 1, requestId: command.requestId, generation: command.generation, operation: 'verifyBackup',
                kind: 'response',
                result: { ok: true, value: { profileId: profileB, revision: 0, scope: 'complete-profile-v1', envelopeSha256: '1'.repeat(64), backupSha256: '2'.repeat(64) } },
              },
            }));
          });
          return;
        }
        if (command.operation === 'checkBackupVerification') {
          queueMicrotask(() => {
            port.dispatchEvent(new MessageEvent('message', {
              data: {
                version: 1, requestId: command.requestId, generation: command.generation, operation: 'checkBackupVerification',
                kind: 'response',
                result: { ok: true, value: { verification: { profileId: profileB, revision: 0, scope: 'complete-profile-v1', envelopeSha256: '1'.repeat(64), backupSha256: '2'.repeat(64) } } },
              },
            }));
          });
          return;
        }
        const value = command.operation === 'unlock'
          ? { state: 'unlocked', handle: { id: handleIdA, generation: command.generation, purpose: 'vault', profileId: command.profileId } }
          : LOCKED_STATUS;
        queueMicrotask(() => {
          port.dispatchEvent(new MessageEvent('message', {
            data: { version: 1, requestId: command.requestId, generation: command.generation, operation: command.operation, kind: 'response', result: { ok: true, value } },
          }));
        });
      };

      const rt = requireOk(await AppRuntime.start(VALID_CONFIG, { createWorker: () => port, lifecycle: false }), `${ctx} mode=${mode}`);
      try {
        requireOk(await rt.unlock(profileA, PASS_A), `${ctx} mode=${mode} unlock`);
        if (mode === 'checkBackup-wrong-profile') {
          requireErr(await rt.checkBackupVerification(), 'PROTOCOL_ERROR', `${ctx} mode=${mode}`);
          assert.equal(port.terminated, 1, `${ctx} mode=${mode}: wrong receipt profileId terminates`);
        } else {
          const callerBytes = randomBytes(rng, 32);
          callerBytes[0] = 0x5a;
          const callerCopy = new Uint8Array(callerBytes);
          const expectedCode = mode === 'verifyBackup-postMessage-throws' ? 'STORAGE_UNAVAILABLE' : 'PROTOCOL_ERROR';
          requireErr(await rt.verifyBackup(callerBytes, PASS_A), expectedCode, `${ctx} mode=${mode}`);
          assert.equal(bytesNonZeroInsidePost, true, `${ctx} mode=${mode}: bytes intact during postMessage`);
          assert.equal(seenCommandRef.bytes.every(b => b === 0), true, `${ctx} mode=${mode}: command.bytes zeroed in finally`);
          assert.deepEqual(callerBytes, callerCopy, `${ctx} mode=${mode}: caller input buffer untouched`);
          assert.equal(port.terminated, 1, `${ctx} mode=${mode}: worker terminated`);
        }
      } finally { await rt.dispose(); }
    }

    // Complete #profileCommand accept() binding validators (including setReviewFavorite wrong recordId & commitTradeTemplateChange changed:false delta)
    const bindingCases = [
      { tag: 'deleteTermsReview-wrong-recordId', op: 'deleteTermsReview', invoke: rt => rt.deleteTermsReview('a'.repeat(32)), replyValue: { recordId: 'b'.repeat(32) }, expectOk: false },
      { tag: 'setReviewFavorite-wrong-recordId', op: 'setReviewFavorite', invoke: rt => rt.setReviewFavorite('a'.repeat(32), true, 3), replyValue: { recordId: 'b'.repeat(32), favorite: true, revision: 4 }, expectOk: false },
      { tag: 'setReviewFavorite-wrong-revision', op: 'setReviewFavorite', invoke: rt => rt.setReviewFavorite('a'.repeat(32), true, 3), replyValue: { recordId: 'a'.repeat(32), favorite: true, revision: 3 }, expectOk: false },
      { tag: 'setReviewFavorite-wrong-favorite', op: 'setReviewFavorite', invoke: rt => rt.setReviewFavorite('a'.repeat(32), true, 3), replyValue: { recordId: 'a'.repeat(32), favorite: false, revision: 4 }, expectOk: false },
      { tag: 'previewTradeTemplateChange-wrong-revision', op: 'previewTradeTemplateChange', invoke: rt => rt.previewTradeTemplateChange(2, TEMPLATE_CHANGE), replyValue: { previewId: 'c'.repeat(32), revision: 1, change: TEMPLATE_CHANGE, affectedTemplateCount: 1, clearsRepeatDefault: false, logicalOnly: true, backupAndRemoteCopiesUnaffected: true }, expectOk: false },
      { tag: 'previewTradeTemplateChange-mutated-change', op: 'previewTradeTemplateChange', invoke: rt => rt.previewTradeTemplateChange(2, TEMPLATE_CHANGE), replyValue: { previewId: 'c'.repeat(32), revision: 2, change: { ...TEMPLATE_CHANGE, slot: 1 }, affectedTemplateCount: 1, clearsRepeatDefault: false, logicalOnly: true, backupAndRemoteCopiesUnaffected: true }, expectOk: false },
      { tag: 'commitTradeTemplateChange-sessionNotCurrent', op: 'commitTradeTemplateChange', invoke: rt => rt.commitTradeTemplateChange('c'.repeat(32), 2, TEMPLATE_CONSENT), replyValue: { persisted: true, sessionCurrent: false, changed: true, revision: 3 }, expectOk: false },
      { tag: 'commitTradeTemplateChange-wrong-revision-delta-true', op: 'commitTradeTemplateChange', invoke: rt => rt.commitTradeTemplateChange('c'.repeat(32), 2, TEMPLATE_CONSENT), replyValue: { persisted: true, sessionCurrent: true, changed: true, revision: 2 }, expectOk: false },
      { tag: 'commitTradeTemplateChange-wrong-revision-delta-false', op: 'commitTradeTemplateChange', invoke: rt => rt.commitTradeTemplateChange('c'.repeat(32), 2, TEMPLATE_CONSENT), replyValue: { persisted: true, sessionCurrent: true, changed: false, revision: 3 }, expectOk: false },
      { tag: 'commitTradeTemplateChange-valid-changed-false', op: 'commitTradeTemplateChange', invoke: rt => rt.commitTradeTemplateChange('c'.repeat(32), 2, TEMPLATE_CONSENT), replyValue: { persisted: true, sessionCurrent: true, changed: false, revision: 2 }, expectOk: true },
      { tag: 'listRecoveryReferences-wrong-offset', op: 'listRecoveryReferences', invoke: rt => rt.listRecoveryReferences(64, 2), replyValue: { authority: 'unverified-offline-reference', revision: 2, offset: 0, nextOffset: null, totalJournalRecords: 0, unsupported: 0, items: [] }, expectOk: false },
      { tag: 'listRecoveryReferences-wrong-revision', op: 'listRecoveryReferences', invoke: rt => rt.listRecoveryReferences(0, 2), replyValue: { authority: 'unverified-offline-reference', revision: 3, offset: 0, nextOffset: null, totalJournalRecords: 0, unsupported: 0, items: [] }, expectOk: false },
    ];
    for (const c of bindingCases) {
      const port = makeMockPort((cmd, p) => {
        if (cmd.operation === 'unlock') {
          p.reply({ version: 1, requestId: cmd.requestId, generation: cmd.generation, operation: 'unlock', kind: 'response', result: { ok: true, value: { state: 'unlocked', handle: { id: handleIdA, generation: cmd.generation, purpose: 'vault', profileId: cmd.profileId } } } });
          return true;
        }
        if (cmd.operation === c.op) {
          p.reply({ version: 1, requestId: cmd.requestId, generation: cmd.generation, operation: c.op, kind: 'response', result: { ok: true, value: c.replyValue } });
          return true;
        }
        return false;
      });
      const rt = requireOk(await AppRuntime.start(VALID_CONFIG, { createWorker: () => port, lifecycle: false }), `${ctx} ${c.tag} start`);
      try {
        requireOk(await rt.unlock(profileA, PASS_A), `${ctx} ${c.tag} unlock`);
        const res = await c.invoke(rt);
        if (c.expectOk) requireOk(res, `${ctx} ${c.tag}`);
        else requireErr(res, 'PROTOCOL_ERROR', `${ctx} ${c.tag}`);
        assert.equal(port.terminated, 0, `${ctx} ${c.tag}: reply passed parseRuntimeMessage and hit #profileCommand accept()`);
      } finally { await rt.dispose(); }
    }
  }

  // Document/Window lifecycle (lifecycle: true): trusted vs untrusted activity (pointerdown + keydown), activity waiter retirement by public command, pagehide, exact listener removal, observer coalescing/isolation, timeouts & concurrent dispose!
  {
    const ctx = 'seed=0x0 tag=app-runtime-lifecycle';
    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    const spyTarget = () => {
      const target = new EventTarget();
      const active = new Map(); // key = `${type}|${capture}` -> Set<listener>
      const origAdd = target.addEventListener.bind(target);
      const origRemove = target.removeEventListener.bind(target);
      const normCapture = opts => (typeof opts === 'boolean' ? opts : Boolean(opts?.capture));
      target.addEventListener = (type, listener, opts) => {
        const key = `${type}|${normCapture(opts)}`;
        if (!active.has(key)) active.set(key, new Set());
        active.get(key).add(listener);
        return origAdd(type, listener, opts);
      };
      target.removeEventListener = (type, listener, opts) => {
        const key = `${type}|${normCapture(opts)}`;
        active.get(key)?.delete(listener);
        if (active.get(key)?.size === 0) active.delete(key);
        return origRemove(type, listener, opts);
      };
      target.activeKeys = () => [...active.keys()].sort();
      return target;
    };
    const mockWindow = spyTarget();
    const mockDoc = spyTarget();
    let clock = 10_000;
    let holdActivity = false;
    let heldActivityCmd = null;
    const handleId = encodeBase64url(new Uint8Array(32).fill(7));
    const port = makeMockPort((cmd, p) => {
      if (cmd.operation === 'activity' && holdActivity) { heldActivityCmd = cmd; return true; }
      if (cmd.operation === 'unlock') {
        p.reply({ version: 1, requestId: cmd.requestId, generation: cmd.generation, operation: 'unlock', kind: 'response', result: { ok: true, value: { state: 'unlocked', handle: { id: handleId, generation: cmd.generation, purpose: 'vault', profileId: cmd.profileId } } } });
        return true;
      }
      if (cmd.operation === 'listProfiles') {
        p.reply({ version: 1, requestId: cmd.requestId, generation: cmd.generation, operation: 'listProfiles', kind: 'response', result: { ok: true, value: { profileIds: ['a'.repeat(32)], truncated: false } } });
        return true;
      }
      if (cmd.operation === 'activity' || cmd.operation === 'status') {
        p.reply({ version: 1, requestId: cmd.requestId, generation: cmd.generation, operation: cmd.operation, kind: 'response', result: { ok: true, value: { state: 'unlocked', handle: { id: handleId, generation: cmd.generation, purpose: 'vault', profileId: 'a'.repeat(32) } } } });
        return true;
      }
      return false;
    });
    let rt = null;
    try {
      globalThis.window = mockWindow;
      globalThis.document = mockDoc;
      rt = requireOk(await AppRuntime.start(VALID_CONFIG, { createWorker: () => port, lifecycle: true, now: () => clock }), `${ctx} start`);
      assert.deepEqual(mockWindow.activeKeys(), ['pagehide|false'], `${ctx}: window registers pagehide listener`);
      assert.deepEqual(mockDoc.activeKeys(), ['keydown|true', 'pointerdown|true'], `${ctx}: document registers capture keydown & pointerdown listeners`);

      // Observer isolation, coalescing, and unsubscribe-before-flush (app-runtime.ts:92-108)
      const observedStates = [];
      let unsubRemoved = () => {};
      let removedRan = 0;
      const unsubThrow = rt.subscribe(() => { throw new Error('SECRET rogue observer'); });
      const unsubMain = rt.subscribe(() => {
        observedStates.push(rt.current.state);
        unsubRemoved();
      });
      unsubRemoved = rt.subscribe(() => { removedRan++; });

      const h = requireOk(await rt.unlock('a'.repeat(32), PASS_A), `${ctx} unlock`);
      await flush();
      assert.deepEqual(observedStates, ['unlocked'], `${ctx}: healthy observer ran despite throwing observer`);
      assert.equal(removedRan, 0, `${ctx}: observer unsubscribed mid-flush skipped`);
      unsubThrow();
      unsubMain();

      // Untrusted pointerdown and keydown do NOT extend deadline; trusted pointerdown & keydown DO extend deadline & send activity
      clock += RUNTIME_IDLE_TIMEOUT_MS - 1;
      mockDoc.dispatchEvent(new Event('pointerdown')); // isTrusted === false
      mockDoc.dispatchEvent(new Event('keydown')); // isTrusted === false
      assert.equal(port.sent.some(c => c.operation === 'activity'), false, `${ctx}: untrusted events send no activity`);

      holdActivity = true;
      const trustedPointer = new Event('pointerdown');
      Object.defineProperty(trustedPointer, 'isTrusted', { value: true });
      mockDoc.dispatchEvent(trustedPointer);
      await flush();
      assert.ok(heldActivityCmd, `${ctx}: trusted pointerdown sent activity`);
      // Public command (listProfiles) retires pending activity waiter instead of returning BUSY (app-runtime.ts:219-221)!
      const listRes = requireOk(await rt.listProfiles(), `${ctx}: public command succeeds while activity pending`);
      assert.deepEqual(listRes, { profileIds: ['a'.repeat(32)], truncated: false }, `${ctx}: listProfiles settled cleanly`);
      // Late activity reply is safely ignored
      port.reply({ version: 1, requestId: heldActivityCmd.requestId, generation: heldActivityCmd.generation, operation: 'activity', kind: 'response', result: { ok: true, value: { state: 'unlocked', handle: { id: handleId, generation: heldActivityCmd.generation, purpose: 'vault', profileId: 'a'.repeat(32) } } } });
      await flush();
      // Deadline was extended by trusted pointerdown: original + 300_000 is still unlocked!
      clock += 2;
      assert.equal(rt.isCurrent(h), true, `${ctx}: trusted pointerdown extended idle deadline`);

      // Trusted keydown also sends activity and extends deadline past the pointerdown deadline!
      holdActivity = false;
      const activityCountBeforeKeydown = port.sent.filter(c => c.operation === 'activity').length;
      clock += RUNTIME_IDLE_TIMEOUT_MS - 3; // 1ms before pointerdown-extended deadline
      const trustedKeydown = new Event('keydown');
      Object.defineProperty(trustedKeydown, 'isTrusted', { value: true });
      mockDoc.dispatchEvent(trustedKeydown);
      await flush();
      assert.equal(
        port.sent.filter(c => c.operation === 'activity').length,
        activityCountBeforeKeydown + 1,
        `${ctx}: trusted keydown sent activity`,
      );
      clock += 2; // past pointerdown-extended deadline, within keydown-extended deadline
      assert.equal(rt.isCurrent(h), true, `${ctx}: trusted keydown extended idle deadline`);

      // pagehide immediately locks
      mockWindow.dispatchEvent(new Event('pagehide'));
      await flush();
      assert.equal(rt.current.state, 'locked', `${ctx}: pagehide locked runtime`);
      assert.equal(rt.isCurrent(h), false, `${ctx}: handle invalidated on pagehide`);

      // Concurrent dispose() idempotency (app-runtime.ts:414-421)
      const [d1, d2] = [rt.dispose(), rt.dispose()];
      assert.equal(d1, d2, `${ctx}: concurrent dispose() returns exact shared disposal promise`);
      await Promise.all([d1, d2]);
      assert.equal(port.terminated, 1, `${ctx}: dispose terminates Worker exactly once`);

      // Spy proves window/document removeEventListener removed exact registrations (incl. capture: true) on close!
      assert.deepEqual(mockWindow.activeKeys(), [], `${ctx}: window pagehide listener removed on close`);
      assert.deepEqual(mockDoc.activeKeys(), [], `${ctx}: document capture keydown & pointerdown listeners removed on close`);
    } finally {
      await rt?.dispose();
      if (origWindow === undefined) delete globalThis.window; else globalThis.window = origWindow;
      if (origDocument === undefined) delete globalThis.document; else globalThis.document = origDocument;
    }
  }

  // AppRuntime request timeout & dispose timeout with t.mock.timers inside try/finally (H1, M1, M3)
  {
    const ctx = 'seed=0x0 tag=app-runtime-timeouts';
    const port1 = makeMockPort(cmd => cmd.operation === 'status');
    const rt1 = requireOk(await AppRuntime.start(VALID_CONFIG, { createWorker: () => port1, lifecycle: false }), `${ctx} req-timeout start`);
    try {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const pending = rt1.status();
      t.mock.timers.tick(RUNTIME_REQUEST_TIMEOUT_MS);
      requireErr(await pending, 'TIMEOUT', `${ctx}: request timeout -> TIMEOUT`);
      assert.equal(port1.terminated, 1, `${ctx}: request timeout terminates Worker`);
    } finally {
      t.mock.timers.reset();
      await rt1.dispose();
    }

    const port2 = makeMockPort(cmd => cmd.operation === 'dispose');
    const rt2 = requireOk(await AppRuntime.start(VALID_CONFIG, { createWorker: () => port2, lifecycle: false }), `${ctx} dispose-timeout start`);
    try {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const disposing = rt2.dispose();
      // Unsolicited locked while #disposing is delivered and ignored BEFORE dispose timeout fires (app-runtime.ts:179)
      port2.reply({ version: 1, kind: 'locked', generation: 1 });
      await flush();
      assert.equal(port2.terminated, 0, `${ctx}: unsolicited locked during dispose does not terminate early`);
      assert.equal(port2.sent.some(c => c.operation === 'lock'), false, `${ctx}: unsolicited locked during dispose sends no lock`);
      t.mock.timers.tick(RUNTIME_DISPOSE_TIMEOUT_MS);
      await disposing;
      assert.equal(port2.terminated, 1, `${ctx}: dispose timeout terminates hung Worker`);
    } finally {
      t.mock.timers.reset();
      await rt2.dispose();
    }
  }
});

test('PBT: AppRuntime + WorkerEndpoint + AppServices stateful model-checking (leases, exact selectionScope, idle deadline, saved reviews)', async () => {
  const SEEDS = [0x94020001, 0x94020002, 0x94020003];

  for (const seed of SEEDS) {
    const rng = mulberry32(seed);
    const ctx = `seed=0x${seed.toString(16)} tag=runtime-state-machine`;
    let clock = randInt(rng, 1_000, 50_000);
    const fakeVault = new FastFakeVault();
    const fakeBackup = new FastFakeBackup();
    let randSeq = 1;
    const port = new BridgedPort();
    const endpoint = createVaultWorkerEndpoint(msg => port.reply(msg), {
      now: () => clock,
      random: buf => {
        const val = randSeq++;
        for (let i = 0; i < buf.length; i++) buf[i] = (val + i * 31 + seed) & 0xff;
        return buf;
      },
      createServices: () => ({ vault: fakeVault, backup: fakeBackup }),
    });
    port.handler = cmd => { void endpoint.dispatch(cmd); };
    port.cleanup = () => endpoint.dispose();

    const services = requireOk(await startAppServices({ createWorker: () => port, lifecycle: false, now: () => clock }), `${ctx} startAppServices`);
    const observerLog = [];
    const unsubscribe = services.subscribe(() => {
      const snap = services.getSnapshot();
      observerLog.push({ keys: Object.keys(snap), state: snap.state });
    });

    const stats = {
      captureLease: 0,
      leaseVerifySelected: 0,
      leaseVerifyRetired: 0,
      leaseLockSelected: 0,
      leaseLockRetired: 0,
      deleteReviewUnlocked: 0,
      clockPastIdle: 0,
    };

    try {
      assert.equal(port.sent[0].operation, 'init', `${ctx}: first command must be init`);
      assert.deepEqual(port.sent[0].config, VALID_CONFIG, `${ctx}: startAppServices hardcodes offline config`);

      // Faithful independent reference model: selectionVerified is strictly per open selection (cleared on lock/unlock/create/idle/save/delete)
      const model = {
        profiles: new Map(), // profileId -> { passphrase, reviews: Map<recordId, { source, hex }> }
        unlockedProfileId: null,
        selectionVerified: false,
        deadline: null,
        expectedScope: 0,
        leases: [], // { lease, status: 'selected' | 'locked' | 'retired' }
      };
      assert.equal(services.selectionScope(), 0, `${ctx}: initial selectionScope === 0`);
      assert.deepEqual(services.current, { state: 'locked' }, `${ctx}: initial snapshot locked`);
      assert.equal(services.profileId, null, `${ctx}: initial profileId null`);
      assert.equal(services.captureBackupSelection(), null, `${ctx}: locked captureBackupSelection is null`);

      const retireAllLeases = (except = null) => {
        for (const item of model.leases) {
          if (item !== except) item.status = 'retired';
        }
      };

      const closeSelectionInModel = (keepLease = null) => {
        if (model.unlockedProfileId !== null) model.expectedScope++;
        model.unlockedProfileId = null;
        model.selectionVerified = false;
        model.deadline = null;
        retireAllLeases(keepLease);
      };

      const openSelectionInModel = profileId => {
        model.expectedScope++;
        model.unlockedProfileId = profileId;
        model.selectionVerified = false;
        model.deadline = clock + RUNTIME_IDLE_TIMEOUT_MS;
        retireAllLeases();
      };

      const checkModelSync = tag => {
        if (model.deadline !== null && clock >= model.deadline) {
          closeSelectionInModel();
        }
        const expectedState = model.unlockedProfileId ? 'unlocked' : 'locked';
        assert.deepEqual(services.current, { state: expectedState }, `${ctx} ${tag}: services.current`);
        assert.deepEqual(services.getSnapshot(), { state: expectedState }, `${ctx} ${tag}: services.getSnapshot`);
        assert.equal(services.profileId, model.unlockedProfileId, `${ctx} ${tag}: services.profileId`);
        assert.equal('handle' in services, false, `${ctx} ${tag}: handle never exposed`);
        assert.equal(services.selectionScope(), model.expectedScope, `${ctx} ${tag}: exact selectionScope`);

        for (const item of model.leases) {
          const expectedCurrent = item.status === 'selected' || item.status === 'locked';
          assert.equal(item.lease.current(), expectedCurrent, `${ctx} ${tag}: lease.current() status=${item.status}`);
        }
      };

      // Build eligible action menu per state so every branch (including leaseVerify, leaseLock, deleteReview, clockPastIdle) executes reliably!
      for (let step = 0; step < 240; step++) {
        const tag = `step=${step}`;
        const hasProfiles = model.profiles.size > 0;
        const isUnlocked = model.unlockedProfileId !== null;
        const openProf = isUnlocked ? model.profiles.get(model.unlockedProfileId) : null;
        const selectedLeases = model.leases.filter(l => l.status === 'selected');
        const retiredOrLockedLeases = model.leases.filter(l => l.status !== 'selected');

        const eligible = ['status', 'listProfiles', 'preAborted'];
        if (model.profiles.size < 3) eligible.push('create', 'create', 'create');
        if (hasProfiles) eligible.push('unlockKnown', 'unlockKnown', 'unlockWrong');
        eligible.push('unlockUnknown', 'lock');
        if (isUnlocked) {
          eligible.push(
            'saveReview', 'saveReview', 'saveReview', 'saveReview',
            'listReviews', 'captureLease', 'captureLease', 'captureLease', 'captureLease',
            'clockNearIdle', 'clockPastIdle', 'clockPastIdle',
          );
          if (openProf.reviews.size > 0) eligible.push('deleteReview', 'deleteReview', 'deleteReview', 'deleteReview', 'deleteReview');
          else eligible.push('deleteReviewMissing');
        } else {
          eligible.push('saveReviewLocked', 'listReviewsLocked', 'deleteReviewLocked');
        }
        if (selectedLeases.length > 0) {
          eligible.push(
            'leaseVerifySelected', 'leaseVerifySelected', 'leaseVerifySelected',
            'leaseVerifySelected', 'leaseVerifySelected', 'leaseVerifySelected',
            'leaseLockSelected', 'leaseLockSelected', 'leaseLockSelected', 'leaseDispose',
          );
        }
        if (retiredOrLockedLeases.length > 0) {
          eligible.push('leaseVerifyRetired', 'leaseVerifyRetired', 'leaseLockRetired', 'leaseLockRetired');
        }

        const op = pick(rng, eligible);

        if (op === 'create') {
          const pass = pick(rng, [PASS_A, PASS_B, PASS_C]);
          const created = requireOk(await services.create(pass), `${ctx} ${tag} create`);
          assert.deepEqual(Object.keys(created).sort(), ['profileId', 'state'], `${ctx} ${tag}: create strips private handle fields`);
          assert.equal(Object.isFrozen(created), true, `${ctx} ${tag}: create result frozen`);
          assert.equal(created.state, 'unlocked', `${ctx} ${tag} create state`);
          model.profiles.set(created.profileId, { passphrase: pass, reviews: new Map() });
          openSelectionInModel(created.profileId);
        } else if (op === 'unlockKnown') {
          const targetId = pick(rng, [...model.profiles.keys()]);
          const pass = model.profiles.get(targetId).passphrase;
          const res = requireOk(await services.unlock(targetId, pass), `${ctx} ${tag} unlockKnown`);
          assert.deepEqual(res, { state: 'unlocked' }, `${ctx} ${tag} unlockKnown value`);
          openSelectionInModel(targetId);
        } else if (op === 'unlockWrong') {
          const targetId = pick(rng, [...model.profiles.keys()]);
          requireErr(await services.unlock(targetId, 'wrong-passphrase-for-pbt-test-999'), 'AUTHENTICATION_FAILED', `${ctx} ${tag} unlockWrong`);
          closeSelectionInModel();
        } else if (op === 'unlockUnknown') {
          requireErr(await services.unlock('e'.repeat(32), PASS_A), 'NOT_FOUND', `${ctx} ${tag} unlockUnknown`);
          closeSelectionInModel();
        } else if (op === 'lock') {
          const res = requireOk(await services.lock(), `${ctx} ${tag} lock`);
          assert.deepEqual(res, { state: 'locked' }, `${ctx} ${tag} lock value`);
          closeSelectionInModel();
        } else if (op === 'status') {
          const res = requireOk(await services.status(), `${ctx} ${tag} status`);
          assert.deepEqual(res, { state: isUnlocked ? 'unlocked' : 'locked' }, `${ctx} ${tag} status`);
        } else if (op === 'listProfiles') {
          const inv = requireOk(await services.listProfiles(), `${ctx} ${tag} listProfiles`);
          assert.deepEqual([...inv.profileIds].sort(), [...model.profiles.keys()].sort(), `${ctx} ${tag} inventory`);
          assert.equal(inv.truncated, false, `${ctx} ${tag} truncated`);
        } else if (op === 'saveReview' || op === 'saveReviewLocked') {
          const source = pick(rng, ['file', 'synthetic-sample']);
          const bytes = randomBytes(rng, randInt(rng, 1, 24));
          const hex = Buffer.from(bytes).toString('hex');
          const res = await services.saveTermsReview(source, bytes);
          if (!isUnlocked) {
            requireErr(res, 'LOCKED', `${ctx} ${tag} saveReview locked`);
          } else {
            model.selectionVerified = false;
            const dup = [...openProf.reviews.entries()].find(([, v]) => v.source === source && v.hex === hex);
            if (dup) {
              assert.equal(requireOk(res, `${ctx} ${tag} saveReview dup`).recordId, dup[0], `${ctx} ${tag}: duplicate saveReview returns existing recordId`);
            } else if (openProf.reviews.size >= MAX_SAVED_REVIEWS) {
              requireErr(res, 'LIMIT_EXCEEDED', `${ctx} ${tag} saveReview full`);
            } else {
              const saved = requireOk(res, `${ctx} ${tag} saveReview new`);
              openProf.reviews.set(saved.recordId, { source, hex });
            }
          }
        } else if (op === 'listReviews' || op === 'listReviewsLocked') {
          const res = await services.listTermsReviews();
          if (!isUnlocked) {
            requireErr(res, 'LOCKED', `${ctx} ${tag} listReviews locked`);
          } else {
            const listed = requireOk(res, `${ctx} ${tag} listReviews`);
            assert.equal(listed.items.length, openProf.reviews.size, `${ctx} ${tag} review count`);
            assert.equal(listed.skipped, 0, `${ctx} ${tag} skipped=0`);
          }
        } else if (op === 'deleteReview' || op === 'deleteReviewMissing' || op === 'deleteReviewLocked') {
          const targetId = op === 'deleteReview' ? pick(rng, [...openProf.reviews.keys()]) : '0'.repeat(32);
          const res = await services.deleteTermsReview(targetId);
          if (!isUnlocked) {
            requireErr(res, 'LOCKED', `${ctx} ${tag} deleteReview locked`);
          } else {
            // Even a failing NOT_FOUND deleteTermsReview clears #backupVerification in worker-endpoint.ts:191-193!
            model.selectionVerified = false;
            if (!openProf.reviews.has(targetId)) {
              requireErr(res, 'NOT_FOUND', `${ctx} ${tag} deleteReview missing`);
            } else {
              stats.deleteReviewUnlocked++;
              assert.equal(requireOk(res, `${ctx} ${tag} deleteReview`).recordId, targetId, `${ctx} ${tag}: deleteReview returns deleted recordId`);
              openProf.reviews.delete(targetId);
            }
          }
        } else if (op === 'captureLease') {
          const lease = services.captureBackupSelection();
          assert.ok(lease, `${ctx} ${tag}: unlocked captureBackupSelection non-null`);
          assert.equal(Object.isFrozen(lease), true, `${ctx} ${tag}: lease frozen`);
          model.leases.push({ lease, status: 'selected' });
          stats.captureLease++;
        } else if (op === 'leaseVerifySelected') {
          stats.leaseVerifySelected++;
          const item = pick(rng, selectedLeases);
          const ctrl = new AbortController();
          if (!model.selectionVerified) {
            await assert.rejects(
              item.lease.requireVerifiedBackup(ctrl.signal),
              err => err?.code === 'CONFLICT',
              `${ctx} ${tag}: unverified selection requireVerifiedBackup -> CONFLICT`,
            );
            const receipt = requireOk(await services.verifyBackup(new Uint8Array([1, 2, 3]), openProf.passphrase), `${ctx} ${tag} verifyBackup`);
            assert.equal(receipt.profileId, model.unlockedProfileId, `${ctx} ${tag} receipt profileId`);
            model.selectionVerified = true;
          }
          await item.lease.requireVerifiedBackup(ctrl.signal);
        } else if (op === 'leaseVerifyRetired') {
          stats.leaseVerifyRetired++;
          const item = pick(rng, retiredOrLockedLeases);
          await assert.rejects(
            item.lease.requireVerifiedBackup(new AbortController().signal),
            err => err?.code === 'LOCKED',
            `${ctx} ${tag}: retired/locked lease requireVerifiedBackup -> LOCKED`,
          );
        } else if (op === 'leaseLockSelected') {
          stats.leaseLockSelected++;
          const item = pick(rng, selectedLeases);
          await item.lease.lock(new AbortController().signal);
          closeSelectionInModel(item);
          item.status = 'locked';
          assert.equal(item.lease.current(), true, `${ctx} ${tag}: owned lock keeps lease current`);
        } else if (op === 'leaseLockRetired') {
          stats.leaseLockRetired++;
          const item = pick(rng, retiredOrLockedLeases);
          await assert.rejects(
            item.lease.lock(new AbortController().signal),
            err => err?.code === 'LOCKED',
            `${ctx} ${tag}: retired/locked lease.lock -> LOCKED`,
          );
        } else if (op === 'leaseDispose') {
          const item = pick(rng, selectedLeases);
          item.lease.dispose();
          item.status = 'retired';
        } else if (op === 'clockNearIdle') {
          clock = Math.max(clock, model.deadline - 1);
          assert.deepEqual(services.current, { state: 'unlocked' }, `${ctx} ${tag}: deadline - 1 stays unlocked`);
        } else if (op === 'clockPastIdle') {
          stats.clockPastIdle++;
          clock = model.deadline;
          assert.deepEqual(services.current, { state: 'locked' }, `${ctx} ${tag}: deadline locks synchronously`);
          closeSelectionInModel();
          await flush();
        } else if (op === 'preAborted') {
          const ctrl = new AbortController();
          ctrl.abort();
          requireErr(await services.listProfiles(ctrl.signal), 'CANCELLED', `${ctx} ${tag} preAborted`);
        }

        checkModelSync(tag);
      }

      // Deterministic explicit check for cross-lock backup verification non-inheritance (C1 counterexample):
      const cProf = requireOk(await services.create(PASS_A), `${ctx} post-loop create`);
      requireOk(await services.verifyBackup(new Uint8Array([7, 8, 9]), PASS_A), `${ctx} post-loop verify`);
      requireOk(await services.lock(), `${ctx} post-loop lock`);
      requireOk(await services.unlock(cProf.profileId, PASS_A), `${ctx} post-loop re-unlock`);
      const freshLease = services.captureBackupSelection();
      await assert.rejects(
        freshLease.requireVerifiedBackup(new AbortController().signal),
        err => err?.code === 'CONFLICT',
        `${ctx}: backup verification never survives lock -> re-unlock`,
      );
      await freshLease.lock(new AbortController().signal);
      assert.equal(freshLease.current(), true, `${ctx}: owned lock current`);
      await assert.rejects(freshLease.lock(new AbortController().signal), err => err?.code === 'LOCKED', `${ctx}: owned lock cannot lock twice`);

      // Flush and validate observer log OUTSIDE the callback so AssertionErrors can NEVER be swallowed (C3)!
      await flush();
      assert.ok(observerLog.length >= 2, `${ctx}: observers genuinely received notifications (count=${observerLog.length})`);
      for (const entry of observerLog) {
        assert.deepEqual(entry.keys, ['state'], `${ctx}: observer snapshot exposes only 'state'`);
        assert.ok(entry.state === 'locked' || entry.state === 'unlocked', `${ctx}: valid observer state`);
      }

      // Non-vacuous execution coverage invariants across all 7 tracked actions (C1, L1)
      assert.ok(stats.captureLease >= 2, `${ctx}: captureLease executed (${stats.captureLease})`);
      assert.ok(stats.leaseVerifySelected >= 1, `${ctx}: leaseVerifySelected executed (${stats.leaseVerifySelected})`);
      assert.ok(stats.leaseVerifyRetired >= 1, `${ctx}: leaseVerifyRetired executed (${stats.leaseVerifyRetired})`);
      assert.ok(stats.leaseLockSelected >= 1, `${ctx}: leaseLockSelected executed (${stats.leaseLockSelected})`);
      assert.ok(stats.leaseLockRetired >= 1, `${ctx}: leaseLockRetired executed (${stats.leaseLockRetired})`);
      assert.ok(stats.deleteReviewUnlocked >= 1, `${ctx}: deleteReviewUnlocked executed (${stats.deleteReviewUnlocked})`);
      assert.ok(stats.clockPastIdle >= 1, `${ctx}: clockPastIdle executed (${stats.clockPastIdle})`);

      assert.doesNotMatch(
        JSON.stringify(port.received),
        /runtime-worker-pbt-passphrase|SECRET-internal|sessionId|wrappedKey/,
        `${ctx}: zero secrets or internal IDs in Worker replies`,
      );
    } finally {
      unsubscribe();
      await services.dispose();
    }
  }
});

test('PBT: VaultWorkerEndpoint protocol, BUSY, verifyBackup zeroing & invalidators, error mapping, independent idle/clock/request timers, captureSession, retention/recovery conflicts', async t => {
  const SEEDS = [0x94030001, 0x94030002];

  for (const seed of SEEDS) {
    const rng = mulberry32(seed);
    const ctx = `seed=0x${seed.toString(16)} tag=worker-endpoint`;
    const profileId = randomHex(rng, 32);

    // 1. Protocol violation matrix -> always closes with PROTOCOL_ERROR and disposes services
    const protocolAttacks = [
      { tag: 'malformed-null', setupInit: false, cmds: [null] },
      { tag: 'non-init-first', setupInit: false, cmds: [{ version: 1, requestId: 1, generation: 0, operation: 'status' }] },
      { tag: 'init-wrong-gen', setupInit: false, cmds: [{ version: 1, requestId: 1, generation: 1, operation: 'init', config: VALID_CONFIG }] },
      { tag: 'duplicate-init', setupInit: true, cmds: [{ version: 1, requestId: 2, generation: 0, operation: 'init', config: VALID_CONFIG }] },
      { tag: 'replay-requestId', setupInit: true, cmds: [{ version: 1, requestId: 1, generation: 0, operation: 'status' }] },
      { tag: 'future-gen-status', setupInit: true, cmds: [{ version: 1, requestId: 2, generation: 1, operation: 'status' }] },
      { tag: 'control-same-gen', setupInit: true, cmds: [{ version: 1, requestId: 2, generation: 0, operation: 'lock' }] },
      { tag: 'control-skip-gen', setupInit: true, cmds: [{ version: 1, requestId: 2, generation: 2, operation: 'lock' }] },
    ];
    for (const attack of protocolAttacks) {
      const vault = new FastFakeVault();
      const backup = new FastFakeBackup();
      const msgs = [];
      const ep = createVaultWorkerEndpoint(m => msgs.push(clone(m)), { createServices: () => ({ vault, backup }) });
      try {
        if (attack.setupInit) await ep.dispatch({ version: 1, requestId: 1, generation: 0, operation: 'init', config: VALID_CONFIG });
        for (const cmd of attack.cmds) await ep.dispatch(cmd);
        const last = msgs.at(-1);
        assert.equal(last.kind, 'closed', `${ctx} ${attack.tag}: closed`);
        assert.equal(last.code, 'PROTOCOL_ERROR', `${ctx} ${attack.tag}: PROTOCOL_ERROR`);
        if (attack.setupInit) {
          assert.equal(vault.disposed, 1, `${ctx} ${attack.tag}: vault disposed`);
          assert.equal(backup.disposed, 1, `${ctx} ${attack.tag}: backup disposed`);
        }
        const countAfterClose = msgs.length;
        await ep.dispatch({ version: 1, requestId: 99, generation: 0, operation: 'status' });
        assert.equal(msgs.length, countAfterClose, `${ctx} ${attack.tag}: closed endpoint silent`);
      } finally { ep.dispose(); }
    }

    // 2. Stale generation < current returns CONFLICT without closing
    {
      const vault = new FastFakeVault();
      const msgs = [];
      const ep = createVaultWorkerEndpoint(m => msgs.push(clone(m)), { createServices: () => ({ vault, backup: new FastFakeBackup() }) });
      try {
        await ep.dispatch({ version: 1, requestId: 1, generation: 0, operation: 'init', config: VALID_CONFIG });
        await ep.dispatch({ version: 1, requestId: 2, generation: 1, operation: 'lock' });
        await ep.dispatch({ version: 1, requestId: 3, generation: 0, operation: 'status' });
        requireErr(msgs.at(-1).result, 'CONFLICT', `${ctx} stale generation -> CONFLICT`);
        await ep.dispatch({ version: 1, requestId: 4, generation: 1, operation: 'status' });
        requireOk(msgs.at(-1).result, `${ctx} still open after CONFLICT`);
      } finally { ep.dispose(); }
    }

    // 3. BUSY contention: second async job gets BUSY while status & activity succeed
    {
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      const vault = new FastFakeVault();
      vault.seedProfile(profileId, PASS_A);
      const origList = vault.listProfiles.bind(vault);
      vault.listProfiles = async (...args) => { entered.resolve(); await release.promise; return origList(...args); };
      const msgs = [];
      const ep = createVaultWorkerEndpoint(m => msgs.push(clone(m)), { createServices: () => ({ vault, backup: new FastFakeBackup() }) });
      try {
        await ep.dispatch({ version: 1, requestId: 1, generation: 0, operation: 'init', config: VALID_CONFIG });
        await ep.dispatch({ version: 1, requestId: 2, generation: 0, operation: 'unlock', profileId, passphrase: PASS_A });
        const inFlight = ep.dispatch({ version: 1, requestId: 3, generation: 0, operation: 'listProfiles' });
        await entered.promise;
        await ep.dispatch({ version: 1, requestId: 4, generation: 0, operation: 'listProfiles' });
        requireErr(msgs.at(-1).result, 'BUSY', `${ctx} concurrent async job -> BUSY`);
        await ep.dispatch({ version: 1, requestId: 5, generation: 0, operation: 'status' });
        requireOk(msgs.at(-1).result, `${ctx} status allowed while busy`);
        await ep.dispatch({ version: 1, requestId: 6, generation: 0, operation: 'activity' });
        requireOk(msgs.at(-1).result, `${ctx} activity allowed while busy`);
        release.resolve();
        await inFlight;
        requireOk(msgs.find(m => m.requestId === 3).result, `${ctx} first job completes ok`);
      } finally {
        release.resolve();
        ep.dispose();
      }
    }

    // 4. verifyBackup zeroes bytes in Worker finally (success & failure) AND every mutating command clears #backupVerification BEFORE failing with exact error codes (M2)!
    {
      const vault = new FastFakeVault();
      vault.seedProfile(profileId, PASS_A);
      const msgs = [];
      let req = 0;
      const ep = createVaultWorkerEndpoint(m => msgs.push(clone(m)), { createServices: () => ({ vault, backup: new FastFakeBackup() }) });
      const send = (op, extra = {}) => ep.dispatch({ version: 1, requestId: ++req, generation: 0, operation: op, ...extra });
      try {
        await send('init', { config: VALID_CONFIG });
        await send('unlock', { profileId, passphrase: PASS_A });

        const verifyNow = async label => {
          const payload = randomBytes(rng, 24);
          payload[0] = 0x77;
          await send('verifyBackup', { profileId, bytes: payload, passphrase: PASS_A });
          requireOk(msgs.at(-1).result, `${ctx} ${label} verifyBackup ok`);
          assert.equal(vault.capturedVerifyBytes.at(-1).every(b => b === 0), true, `${ctx} ${label} Worker zeroed verifyBackup bytes on success`);
          await send('checkBackupVerification', { profileId });
          assert.ok(requireOk(msgs.at(-1).result, `${ctx} ${label} check cached`).verification !== null, `${ctx} ${label} verification cached`);
        };

        const invalidators = [
          { tag: 'failing-saveTermsReview', expectedCode: 'QUOTA_EXCEEDED', run: async () => { vault.nextError = 'QUOTA_EXCEEDED'; await send('saveTermsReview', { profileId, source: 'file', bytes: new Uint8Array([1, 2]) }); } },
          { tag: 'failing-deleteTermsReview', expectedCode: 'NOT_FOUND', run: async () => { await send('deleteTermsReview', { profileId, recordId: '0'.repeat(32) }); } },
          { tag: 'failing-setReviewFavorite', expectedCode: 'CONFLICT', run: async () => { await send('setReviewFavorite', { profileId, recordId: '0'.repeat(32), favorite: true, expectedRevision: 99 }); } },
          { tag: 'failing-commitTradeTemplateChange', expectedCode: 'NOT_FOUND', run: async () => { await send('commitTradeTemplateChange', { profileId, previewId: '0'.repeat(32), expectedRevision: 0, consent: TEMPLATE_CONSENT }); } },
          {
            tag: 'failing-verifyBackup',
            expectedCode: 'AUTHENTICATION_FAILED',
            run: async () => {
              const payload = randomBytes(rng, 16);
              payload[0] = 0x99;
              await send('verifyBackup', { profileId, bytes: payload, passphrase: 'wrong-passphrase-for-zero-check' });
              assert.equal(vault.capturedVerifyBytes.at(-1).every(b => b === 0), true, `${ctx} Worker zeroed verifyBackup bytes on failure`);
            },
          },
        ];
        for (const inv of invalidators) {
          await verifyNow(inv.tag);
          await inv.run();
          requireErr(msgs.at(-1).result, inv.expectedCode, `${ctx} ${inv.tag}`);
          await send('checkBackupVerification', { profileId });
          assert.equal(requireOk(msgs.at(-1).result, `${ctx} ${inv.tag} recheck`).verification, null, `${ctx} ${inv.tag}: failed mutation invalidated cached backup verification`);
        }

        // cancelTradeTemplateChange cancels pending preview so commit fails NOT_FOUND (H2)
        await send('previewTradeTemplateChange', { profileId, expectedRevision: 0, change: TEMPLATE_CHANGE });
        const previewId = requireOk(msgs.at(-1).result, `${ctx} preview template`).previewId;
        await send('cancelTradeTemplateChange', { profileId });
        assert.deepEqual(requireOk(msgs.at(-1).result, `${ctx} cancelTradeTemplateChange`), { cancelled: true }, `${ctx}: cancelTradeTemplateChange returns cancelled:true`);
        await send('commitTradeTemplateChange', { profileId, previewId, expectedRevision: 0, consent: TEMPLATE_CONSENT });
        requireErr(msgs.at(-1).result, 'NOT_FOUND', `${ctx}: cancelled preview cannot be committed`);
      } finally { ep.dispose(); }
    }

    // 5. Exhaustive BackupError (restore & exportWithStatus) and vault error mapping without secret leakage (L1)
    {
      const vault = new FastFakeVault();
      const backup = new FastFakeBackup();
      const msgs = [];
      let req = 0;
      const ep = createVaultWorkerEndpoint(m => msgs.push(clone(m)), { createServices: () => ({ vault, backup }) });
      const send = (op, extra = {}) => ep.dispatch({ version: 1, requestId: ++req, generation: 0, operation: op, ...extra });
      try {
        await send('init', { config: VALID_CONFIG });
        const backupCodeMap = [
          ['CHECKSUM_MISMATCH', 'INVALID_INPUT'],
          ['INVALID_INPUT', 'INVALID_INPUT'],
          ['UNSUPPORTED_ENVIRONMENT', 'UNSUPPORTED_ENVIRONMENT'],
          ['UNSUPPORTED_VERSION', 'UNSUPPORTED_VERSION'],
          ['NOT_FOUND', 'NOT_FOUND'],
          ['AUTHENTICATION_FAILED', 'AUTHENTICATION_FAILED'],
          ['LOCKED', 'LOCKED'],
          ['CONFLICT', 'CONFLICT'],
          ['LIMIT_EXCEEDED', 'LIMIT_EXCEEDED'],
          ['QUOTA_EXCEEDED', 'QUOTA_EXCEEDED'],
          ['CANCELLED', 'CANCELLED'],
          ['BUSY', 'BUSY'],
        ];
        for (const [src, dst] of backupCodeMap) {
          backup.nextError = new BackupError(src, 'SECRET backup trace');
          await send('restore', { bytes: new Uint8Array([1]), sourcePassphrase: PASS_A, destinationPassphrase: PASS_B });
          requireErr(msgs.at(-1).result, dst, `${ctx} restore BackupError(${src})->${dst}`);
        }
        // Also exercise exportEncrypted -> backup.exportWithStatus error mapping
        backup.nextError = new BackupError('QUOTA_EXCEEDED', 'SECRET export trace');
        await send('exportEncrypted', { profileId });
        requireErr(msgs.at(-1).result, 'QUOTA_EXCEEDED', `${ctx} exportEncrypted BackupError->QUOTA_EXCEEDED`);

        backup.nextError = new Error('SECRET unexpected crash');
        await send('restore', { bytes: new Uint8Array([1]), sourcePassphrase: PASS_A, destinationPassphrase: PASS_B });
        requireErr(msgs.at(-1).result, 'STORAGE_UNAVAILABLE', `${ctx} unknown Error->STORAGE_UNAVAILABLE`);

        vault.nextError = 'SOME_UNKNOWN_INTERNAL_CODE';
        await send('listProfiles');
        requireErr(msgs.at(-1).result, 'STORAGE_UNAVAILABLE', `${ctx} unknown vault code->STORAGE_UNAVAILABLE`);
      } finally { ep.dispose(); }
    }

    // 6. Request timeout (with t.mock.timers INSIDE try/finally & EXACT lockAllCalls delta + session revoked!) (C2, M3)
    {
      let clock = 10_000;
      const entered = Promise.withResolvers();
      let signalAborted = false;
      const vault = new FastFakeVault();
      vault.seedProfile(profileId, PASS_A);
      vault.listProfiles = async signal => {
        entered.resolve();
        await new Promise(resolve => {
          signal.addEventListener('abort', () => { signalAborted = true; resolve(); }, { once: true });
        });
        return { ok: false, error: { code: 'CANCELLED' } };
      };
      const msgs = [];
      const ep = createVaultWorkerEndpoint(m => msgs.push(clone(m)), {
        now: () => clock,
        createServices: () => ({ vault, backup: new FastFakeBackup() }),
      });
      try {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        await ep.dispatch({ version: 1, requestId: 1, generation: 0, operation: 'init', config: VALID_CONFIG });
        await ep.dispatch({ version: 1, requestId: 2, generation: 0, operation: 'unlock', profileId, passphrase: PASS_A });
        const lockAllBefore = vault.lockAllCalls;
        const pending = ep.dispatch({ version: 1, requestId: 3, generation: 0, operation: 'listProfiles' });
        await entered.promise;
        clock += RUNTIME_REQUEST_TIMEOUT_MS;
        t.mock.timers.tick(RUNTIME_REQUEST_TIMEOUT_MS);
        await pending;
        assert.equal(signalAborted, true, `${ctx}: request timeout aborted job AbortSignal`);
        assert.ok(vault.lockAllCalls > lockAllBefore, `${ctx}: #expire() invoked vault.lockAll() after unlock (${vault.lockAllCalls} > ${lockAllBefore})`);
        assert.equal([...vault.activeSessions.values()].some(s => s.alive), false, `${ctx}: #expire() revoked all live vault sessions`);
        requireErr(msgs.at(-1).result, 'TIMEOUT', `${ctx}: request timeout replies TIMEOUT`);
        // Session is now revoked -> status returns locked
        await ep.dispatch({ version: 1, requestId: 4, generation: 0, operation: 'status' });
        assert.deepEqual(requireOk(msgs.at(-1).result, `${ctx} status after timeout`), LOCKED_STATUS, `${ctx}: session locked after timeout`);
      } finally {
        ep.dispose();
        t.mock.timers.reset();
      }
    }

    // 7. Independent Worker idle timer, non-shadowed activity deadline extension, post-expiry activity non-revival, and clock failure -> terminal UNSUPPORTED_ENVIRONMENT (H1, H2)
    {
      let clock = 5_000;
      const vault = new FastFakeVault();
      vault.seedProfile(profileId, PASS_A);
      const msgs = [];
      let req = 0;
      const ep = createVaultWorkerEndpoint(m => msgs.push(clone(m)), {
        now: () => clock,
        createServices: () => ({ vault, backup: new FastFakeBackup() }),
      });
      const send = (op, extra = {}) => ep.dispatch({ version: 1, requestId: ++req, generation: 0, operation: op, ...extra });
      try {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        await send('init', { config: VALID_CONFIG });
        await send('unlock', { profileId, passphrase: PASS_A });
        const lockAllBeforeIdle = vault.lockAllCalls;
        // Advance both monotonic clock and mock timer to 1ms before original deadline (304_999 < 305_000)
        clock += RUNTIME_IDLE_TIMEOUT_MS - 1;
        t.mock.timers.tick(RUNTIME_IDLE_TIMEOUT_MS - 1);
        await send('activity');
        assert.equal(requireOk(msgs.at(-1).result, `${ctx} activity before expiry`).state, 'unlocked', `${ctx}: activity before expiry returns unlocked`);

        // Cross the ORIGINAL deadline (305_001 > 305_000, timer t = 300_001 > 300_000): must STILL be unlocked because activity re-armed #deadline & #timer!
        clock += 2;
        t.mock.timers.tick(2);
        assert.equal(msgs.some(m => m.kind === 'locked'), false, `${ctx}: crossing original deadline after activity emits no kind:locked`);
        assert.equal(vault.lockAllCalls, lockAllBeforeIdle, `${ctx}: crossing original deadline after activity does not lock vault`);
        await send('status');
        assert.equal(requireOk(msgs.at(-1).result, `${ctx} status past original deadline`).state, 'unlocked', `${ctx}: status remains unlocked past original deadline`);

        // Advance remaining RUNTIME_IDLE_TIMEOUT_MS - 2 to cross the EXTENDED deadline -> Worker independently emits kind:'locked' and locks vault!
        clock += RUNTIME_IDLE_TIMEOUT_MS - 2;
        t.mock.timers.tick(RUNTIME_IDLE_TIMEOUT_MS - 2);
        assert.equal(msgs.at(-1).kind, 'locked', `${ctx}: Worker extended idle timer emitted kind:locked`);
        assert.equal(vault.lockAllCalls, lockAllBeforeIdle + 1, `${ctx}: Worker extended idle timer locked vault`);
        // Late activity AFTER expiry cannot revive locked session
        await send('activity');
        assert.deepEqual(requireOk(msgs.at(-1).result, `${ctx} late activity`), LOCKED_STATUS, `${ctx}: late activity cannot revive expired session`);
      } finally {
        ep.dispose();
        t.mock.timers.reset();
      }
    }

    // Worker clock regression & throwing clock during dispatch AND during idle timer -> terminal closed(UNSUPPORTED_ENVIRONMENT) (H2)
    for (const mode of ['dispatch-regress', 'dispatch-nan', 'dispatch-throw', 'timer-throw']) {
      let clock = 5_000;
      let fault = false;
      const vault = new FastFakeVault();
      const backup = new FastFakeBackup();
      vault.seedProfile(profileId, PASS_A);
      const msgs = [];
      const ep = createVaultWorkerEndpoint(m => msgs.push(clone(m)), {
        now: () => {
          if (!fault) return clock;
          if (mode === 'dispatch-regress') return clock - 1;
          if (mode === 'dispatch-nan') return NaN;
          throw new Error('SECRET worker clock');
        },
        createServices: () => ({ vault, backup }),
      });
      try {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        await ep.dispatch({ version: 1, requestId: 1, generation: 0, operation: 'init', config: VALID_CONFIG });
        await ep.dispatch({ version: 1, requestId: 2, generation: 0, operation: 'unlock', profileId, passphrase: PASS_A });
        fault = true;
        if (mode === 'timer-throw') {
          t.mock.timers.tick(RUNTIME_IDLE_TIMEOUT_MS);
        } else {
          await ep.dispatch({ version: 1, requestId: 3, generation: 0, operation: 'status' });
        }
        assert.equal(msgs.at(-1).kind, 'closed', `${ctx} ${mode}: emitted closed`);
        assert.equal(msgs.at(-1).code, 'UNSUPPORTED_ENVIRONMENT', `${ctx} ${mode}: UNSUPPORTED_ENVIRONMENT`);
        assert.equal(vault.disposed, 1, `${ctx} ${mode}: vault disposed`);
        assert.equal(backup.disposed, 1, `${ctx} ${mode}: backup disposed`);
      } finally {
        ep.dispose();
        t.mock.timers.reset();
      }
    }

    // 8. captureSession failures (!ok, null lease, external onRevoke, random() throw zeroing 32B & locking session, post-abort orphan lock) (H2)
    for (const mode of ['capture-fail', 'lease-null', 'random-throw']) {
      const vault = new FastFakeVault();
      vault.seedProfile(profileId, PASS_A);
      let leaseDisposed = 0;
      let randomBufSeen = null;
      if (mode === 'capture-fail') {
        vault.captureHook = () => ({ ok: false, error: { code: 'LOCKED' } });
      } else if (mode === 'lease-null') {
        vault.captureHook = () => ({ ok: true, value: { current: () => null, dispose: () => { leaseDisposed++; } } });
      }
      const msgs = [];
      const ep = createVaultWorkerEndpoint(m => msgs.push(clone(m)), {
        random: buf => {
          if (mode === 'random-throw') {
            buf.fill(0xaa);
            randomBufSeen = buf;
            throw new Error('SECRET entropy fail');
          }
          return buf.fill(7);
        },
        createServices: () => ({ vault, backup: new FastFakeBackup() }),
      });
      try {
        await ep.dispatch({ version: 1, requestId: 1, generation: 0, operation: 'init', config: VALID_CONFIG });
        const locksBefore = vault.lockCalls;
        await ep.dispatch({ version: 1, requestId: 2, generation: 0, operation: 'unlock', profileId, passphrase: PASS_A });
        requireErr(msgs.at(-1).result, mode === 'random-throw' ? 'STORAGE_UNAVAILABLE' : 'LOCKED', `${ctx} ${mode}`);
        assert.equal(vault.lockCalls, locksBefore + 1, `${ctx} ${mode}: session locked on failure`);
        if (mode === 'lease-null') assert.equal(leaseDisposed, 1, `${ctx} ${mode}: null lease disposed`);
        if (mode === 'random-throw') assert.equal(randomBufSeen.every(b => b === 0), true, `${ctx} ${mode}: 32-byte random handle buffer zeroed in finally`);
      } finally { ep.dispose(); }
    }

    // External vault revocation (onRevoke) emits kind:'locked'; post-abort unlock locks orphaned session (worker-endpoint.ts:101-104,211)
    {
      const vault = new FastFakeVault();
      vault.seedProfile(profileId, PASS_A);
      const msgs = [];
      const ep = createVaultWorkerEndpoint(m => msgs.push(clone(m)), { createServices: () => ({ vault, backup: new FastFakeBackup() }) });
      try {
        await ep.dispatch({ version: 1, requestId: 1, generation: 0, operation: 'init', config: VALID_CONFIG });
        await ep.dispatch({ version: 1, requestId: 2, generation: 0, operation: 'unlock', profileId, passphrase: PASS_A });
        const activeSid = [...vault.activeSessions.keys()][0];
        vault.lock(activeSid);
        assert.deepEqual(msgs.at(-1), { version: 1, kind: 'locked', generation: 0 }, `${ctx}: external vault.lock fires onRevoke -> kind:locked`);
      } finally { ep.dispose(); }

      // Post-abort unlock locks orphaned session
      const unlockEntered = Promise.withResolvers();
      const unlockGate = Promise.withResolvers();
      const v2 = new FastFakeVault();
      v2.seedProfile(profileId, PASS_A);
      const origUnlock = v2.unlock.bind(v2);
      v2.unlock = async (pid, pass) => {
        unlockEntered.resolve();
        await unlockGate.promise;
        return origUnlock(pid, pass); // ignores signal, returning ok session after lock
      };
      const msgs2 = [];
      const ep2 = createVaultWorkerEndpoint(m => msgs2.push(clone(m)), { createServices: () => ({ vault: v2, backup: new FastFakeBackup() }) });
      try {
        await ep2.dispatch({ version: 1, requestId: 1, generation: 0, operation: 'init', config: VALID_CONFIG });
        const pendingUnlock = ep2.dispatch({ version: 1, requestId: 2, generation: 0, operation: 'unlock', profileId, passphrase: PASS_A });
        await unlockEntered.promise;
        await ep2.dispatch({ version: 1, requestId: 3, generation: 1, operation: 'lock' });
        const locksBeforeResolve = v2.lockCalls;
        unlockGate.resolve();
        await pendingUnlock;
        assert.equal(v2.lockCalls, locksBeforeResolve + 1, `${ctx}: orphaned late unlock session explicitly locked`);
        assert.equal(msgs2.some(m => m.operation === 'unlock' && m.result?.ok), false, `${ctx}: late unlock never published`);
      } finally {
        unlockGate.resolve();
        ep2.dispose();
      }
    }

    // 9. planRetention & listRecoveryReferences revision conflict checks (worker-endpoint.ts:264-267, 317-323) (H2)
    {
      const vault = new FastFakeVault();
      vault.seedProfile(profileId, PASS_A);
      const msgs = [];
      let req = 0;
      const ep = createVaultWorkerEndpoint(m => msgs.push(clone(m)), { createServices: () => ({ vault, backup: new FastFakeBackup() }) });
      const send = (op, extra = {}) => ep.dispatch({ version: 1, requestId: ++req, generation: 0, operation: op, ...extra });
      try {
        await send('init', { config: VALID_CONFIG });
        await send('unlock', { profileId, passphrase: PASS_A });

        // listRecoveryReferences expectedRevision mismatch -> CONFLICT
        await send('listRecoveryReferences', { profileId, offset: 0, expectedRevision: 5 });
        requireErr(msgs.at(-1).result, 'CONFLICT', `${ctx}: listRecoveryReferences expectedRevision mismatch -> CONFLICT`);

        // listRecoveryReferences mid-flight revision drift before second assertFresh -> CONFLICT
        let freshCount = 0;
        vault.assertFreshHook = async () => {
          freshCount++;
          if (freshCount === 2) {
            vault.profiles.get(profileId).revision++;
            return { ok: false, error: { code: 'CONFLICT' } };
          }
          return undefined;
        };
        await send('listRecoveryReferences', { profileId, offset: 0, expectedRevision: 0 });
        requireErr(msgs.at(-1).result, 'CONFLICT', `${ctx}: listRecoveryReferences mid-flight drift -> CONFLICT`);
        vault.assertFreshHook = null;
        vault.profiles.get(profileId).revision = 0;

        // planRetention post-plan revision drift (fresh !== session.revision) -> CONFLICT
        let planFreshCalls = 0;
        vault.assertFreshHook = async () => {
          planFreshCalls++;
          // First assertFresh is inside RetentionService.planRetention, second is post-cleanup recheck at worker-endpoint.ts:264
          if (planFreshCalls >= 2) return { ok: true, value: 99 };
          return undefined;
        };
        await send('planRetention', { profileId, nowMs: 1_800_000_000_000 });
        requireErr(msgs.at(-1).result, 'CONFLICT', `${ctx}: planRetention post-cleanup revision drift -> CONFLICT`);
        vault.assertFreshHook = null;
      } finally { ep.dispose(); }
    }
  }
});

test('PBT: VaultWorkerEndpoint saved-review dedup, MAX_SAVED_REVIEWS cap, ID collision, and legacySavedReview invariants', async () => {
  const SEEDS = [0x94040001, 0x94040002];

  for (const seed of SEEDS) {
    const rng = mulberry32(seed);
    const ctx = `seed=0x${seed.toString(16)} tag=worker-saved-reviews`;
    const profileId = randomHex(rng, 32);
    const vault = new FastFakeVault();
    vault.seedProfile(profileId, PASS_A);
    let nextRandByte = 1;
    let forceCollisionIdByte = null;
    const msgs = [];
    let req = 0;
    const ep = createVaultWorkerEndpoint(m => msgs.push(clone(m)), {
      random: buf => {
        if (forceCollisionIdByte !== null) {
          buf.fill(forceCollisionIdByte);
        } else {
          const val = nextRandByte++;
          for (let i = 0; i < buf.length; i++) buf[i] = (val + i * 17) & 0xff;
        }
        return buf;
      },
      createServices: () => ({ vault, backup: new FastFakeBackup() }),
    });
    const send = (op, extra = {}) => ep.dispatch({ version: 1, requestId: ++req, generation: 0, operation: op, ...extra });

    try {
      await send('init', { config: VALID_CONFIG });
      await send('unlock', { profileId, passphrase: PASS_A });

      // 1. Seed a non-trade record (journal) whose ID collides with forced random output -> CONFLICT & 0 commits
      const collisionId = 'aa'.repeat(16);
      const row = vault.profiles.get(profileId);
      row.records.set(collisionId, { id: collisionId, kind: 'journal', schemaVersion: 1, payload: 'e30' });

      forceCollisionIdByte = 0xaa;
      const commitsBeforeCollision = vault.commits;
      await send('saveTermsReview', { profileId, source: 'file', bytes: new Uint8Array([10, 20, 30]) });
      requireErr(msgs.at(-1).result, 'CONFLICT', `${ctx} ID collision with journal record`);
      assert.equal(vault.commits, commitsBeforeCollision, `${ctx}: collision must not commit`);
      forceCollisionIdByte = null;

      // 2. Idempotency for same (source, bytes), distinctness for same bytes with different source
      const sharedBytes = randomBytes(rng, 20);
      await send('saveTermsReview', { profileId, source: 'file', bytes: sharedBytes });
      const fileId = requireOk(msgs.at(-1).result, `${ctx} save file`).recordId;
      const commitsAfterFile = vault.commits;

      await send('saveTermsReview', { profileId, source: 'file', bytes: new Uint8Array(sharedBytes) });
      const dupId = requireOk(msgs.at(-1).result, `${ctx} save file dup`).recordId;
      assert.equal(dupId, fileId, `${ctx}: duplicate (file, bytes) returns identical recordId`);
      assert.equal(vault.commits, commitsAfterFile, `${ctx}: duplicate save performs zero commits`);

      await send('saveTermsReview', { profileId, source: 'synthetic-sample', bytes: new Uint8Array(sharedBytes) });
      const sampleId = requireOk(msgs.at(-1).result, `${ctx} save synthetic-sample same bytes`).recordId;
      assert.notEqual(sampleId, fileId, `${ctx}: same bytes with different source creates distinct record`);
      assert.equal(vault.commits, commitsAfterFile + 1, `${ctx}: distinct source commits once`);

      // 3. Fill up to MAX_SAVED_REVIEWS (8), verify 9th hits LIMIT_EXCEEDED, deleting frees 1 slot
      const savedIds = [fileId, sampleId];
      for (let i = 2; i < MAX_SAVED_REVIEWS; i++) {
        await send('saveTermsReview', { profileId, source: i % 2 === 0 ? 'file' : 'synthetic-sample', bytes: new Uint8Array([i + 1, seed & 0xff, i * 7]) });
        savedIds.push(requireOk(msgs.at(-1).result, `${ctx} slot ${i}`).recordId);
      }
      assert.equal(savedIds.length, MAX_SAVED_REVIEWS, `${ctx}: filled exact cap`);
      await send('saveTermsReview', { profileId, source: 'file', bytes: new Uint8Array([99, 98, 97]) });
      requireErr(msgs.at(-1).result, 'LIMIT_EXCEEDED', `${ctx} 9th review -> LIMIT_EXCEEDED`);

      await send('deleteTermsReview', { profileId, recordId: collisionId });
      requireErr(msgs.at(-1).result, 'NOT_FOUND', `${ctx} cannot delete non-review journal record`);
      const removedId = savedIds.pop();
      await send('deleteTermsReview', { profileId, recordId: removedId });
      assert.equal(requireOk(msgs.at(-1).result, `${ctx} delete valid`).recordId, removedId, `${ctx}: deleted exact recordId`);

      // 4. Legacy saved review compatibility & malformed-wrapper accounting
      const legacyTerms = randomBytes(rng, 18);
      const makeLegacyPayload = obj => encodeBase64url(new TextEncoder().encode(JSON.stringify(obj)));
      const legacyValidId = '11'.repeat(16);
      row.records.set(legacyValidId, {
        id: legacyValidId,
        kind: 'trade',
        schemaVersion: 1,
        payload: makeLegacyPayload({ format: 'p2p-offramp/saved-review/v1', bytes: encodeBase64url(legacyTerms) }),
      });

      const malformedLegacyCases = [
        { id: '21'.repeat(16), kind: 'trade', schemaVersion: 2, payload: makeLegacyPayload({ format: 'p2p-offramp/saved-review/v1', bytes: encodeBase64url(legacyTerms) }) },
        { id: '22'.repeat(16), kind: 'trade', schemaVersion: 1, payload: makeLegacyPayload({ format: 'p2p-offramp/saved-review/v2', bytes: encodeBase64url(legacyTerms) }) },
        { id: '23'.repeat(16), kind: 'trade', schemaVersion: 1, payload: makeLegacyPayload({ format: 'p2p-offramp/saved-review/v1', bytes: encodeBase64url(legacyTerms), extra: 1 }) },
        { id: '24'.repeat(16), kind: 'trade', schemaVersion: 1, payload: makeLegacyPayload({ format: 'p2p-offramp/saved-review/v1', bytes: '' }) },
        { id: '25'.repeat(16), kind: 'trade', schemaVersion: 1, payload: makeLegacyPayload({ format: 'p2p-offramp/saved-review/v1', bytes: encodeBase64url(new Uint8Array(MAX_SAVED_REVIEW_BYTES + 1)) }) },
        { id: '26'.repeat(16), kind: 'trade', schemaVersion: 1, payload: encodeBase64url(new TextEncoder().encode('{bad json')) },
      ];
      for (const rec of malformedLegacyCases) row.records.set(rec.id, rec);

      for (let extra = 0; extra < 2; extra++) {
        const extraId = `3${extra}`.repeat(16);
        row.records.set(extraId, {
          id: extraId,
          kind: 'trade',
          schemaVersion: SAVED_REVIEW_SCHEMA_VERSION,
          payload: encodeSavedReviewPayload('synthetic-sample', new Uint8Array([200 + extra, 1, 2])),
        });
      }

      await send('listTermsReviews', { profileId });
      const listed = requireOk(msgs.at(-1).result, `${ctx} listTermsReviews with legacy & malformed`);
      assert.equal(listed.items.length, MAX_SAVED_REVIEWS, `${ctx}: slices at MAX_SAVED_REVIEWS=8`);
      assert.equal(listed.skipped, malformedLegacyCases.length + 2, `${ctx}: skipped = malformed (${malformedLegacyCases.length}) + overflow (2)`);
      const legacyItem = listed.items.find(item => item.recordId === legacyValidId);
      assert.ok(legacyItem, `${ctx}: valid legacy review decoded and included`);
      assert.equal(legacyItem.source, 'file', `${ctx}: legacy review defaults to source='file'`);
      assert.deepEqual(legacyItem.bytes, legacyTerms, `${ctx}: legacy review bytes exact`);
      assert.equal(row.records.has(collisionId), true, `${ctx}: foreign journal record preserved`);
    } finally { ep.dispose(); }
  }
});

test('PBT: End-to-end real WebCrypto EncryptedVaultService + WorkerEndpoint + AppServices lifecycle & genuine catch->PROTOCOL_ERROR containment', async () => {
  const ctx = 'seed=0x0 tag=runtime-e2e-services';
  const store = new InMemoryVaultStore();
  const vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
  const backup = new EncryptedBackupService(store);
  const port = new BridgedPort();
  const endpoint = createVaultWorkerEndpoint(msg => port.reply(msg), {
    createServices: () => ({ vault, backup }),
  });
  port.handler = cmd => { void endpoint.dispatch(cmd); };
  port.cleanup = () => endpoint.dispose();

  const services = requireOk(await startAppServices({ createWorker: () => port, lifecycle: false }), `${ctx} startAppServices`);
  try {
    // 1. Create real encrypted profile (verify exact stripped keys & frozen!) (H3)
    const created = requireOk(await services.create(PASS_A), `${ctx} create`);
    assert.deepEqual(Object.keys(created).sort(), ['profileId', 'state'], `${ctx}: create strips private handle fields`);
    assert.equal(Object.isFrozen(created), true, `${ctx}: create frozen`);
    assert.equal(created.state, 'unlocked', `${ctx}: create unlocked`);
    assert.equal(services.profileId, created.profileId, `${ctx}: profileId set`);
    assert.equal(store.writes, 1, `${ctx}: store recorded 1 initial create write`);
    const scopeAfterCreate = services.selectionScope();
    assert.equal(scopeAfterCreate, 1, `${ctx}: selectionScope=1`);

    // 2. Export -> verifyBackup -> checkBackupVerification
    const exported = requireOk(await services.exportEncrypted(created.profileId), `${ctx} exportEncrypted`);
    assert.equal(exported.authentication, 'not-checked', `${ctx}: export authentication label`);
    assert.ok(exported.bytes instanceof Uint8Array && exported.bytes.byteLength > 0, `${ctx}: non-empty export bytes`);

    const receipt = requireOk(await services.verifyBackup(exported.bytes, PASS_A), `${ctx} verifyBackup`);
    assert.equal(receipt.profileId, created.profileId, `${ctx}: receipt profileId`);
    assert.equal(receipt.scope, 'complete-profile-v1', `${ctx}: receipt scope`);

    const checked = requireOk(await services.checkBackupVerification(), `${ctx} checkBackupVerification`);
    assert.deepEqual(checked.verification, receipt, `${ctx}: cached verification matches receipt`);

    // 3. Save terms review (invalidates verification) -> favorite -> template preview/cancel/commit -> retention -> recovery refs
    const reviewBytes = new Uint8Array([0x7b, 0x22, 0x76, 0x22, 0x3a, 0x31, 0x7d]);
    const saved = requireOk(await services.saveTermsReview('file', reviewBytes), `${ctx} saveTermsReview`);
    assert.equal(requireOk(await services.checkBackupVerification(), `${ctx} check after save`).verification, null, `${ctx}: save invalidated verification`);

    const listed = requireOk(await services.listTermsReviews(), `${ctx} listTermsReviews`);
    assert.equal(listed.items.length, 1, `${ctx}: 1 saved review`);
    assert.equal(listed.items[0].recordId, saved.recordId, `${ctx}: saved recordId matches`);
    assert.deepEqual(listed.items[0].bytes, reviewBytes, `${ctx}: saved bytes exact`);

    const favList = requireOk(await services.listFavoriteReviews(), `${ctx} listFavoriteReviews`);
    assert.deepEqual(favList.recordIds, [], `${ctx}: initially 0 favorites`);
    const favSet = requireOk(await services.setReviewFavorite(saved.recordId, true, favList.revision), `${ctx} setReviewFavorite`);
    assert.equal(favSet.favorite, true, `${ctx}: favorite true`);
    assert.equal(favSet.revision, favList.revision + 1, `${ctx}: favorite revision incremented`);

    const tmplLoaded = requireOk(await services.loadTradeTemplates(), `${ctx} loadTradeTemplates`);
    const cancelledPreview = requireOk(await services.previewTradeTemplateChange(tmplLoaded.revision, TEMPLATE_CHANGE), `${ctx} preview 1`);
    assert.deepEqual(requireOk(await services.cancelTradeTemplateChange(), `${ctx} cancelTradeTemplateChange`), { cancelled: true }, `${ctx}: cancelTradeTemplateChange ok`);
    requireErr(await services.commitTradeTemplateChange(cancelledPreview.previewId, tmplLoaded.revision, TEMPLATE_CONSENT), 'NOT_FOUND', `${ctx}: cancelled preview commit refused`);

    const preview = requireOk(await services.previewTradeTemplateChange(tmplLoaded.revision, TEMPLATE_CHANGE), `${ctx} preview 2`);
    const committed = requireOk(await services.commitTradeTemplateChange(preview.previewId, tmplLoaded.revision, TEMPLATE_CONSENT), `${ctx} commitTradeTemplateChange`);
    assert.equal(committed.persisted, true, `${ctx}: committed persisted`);
    assert.equal(committed.changed, true, `${ctx}: committed changed`);

    const retention = requireOk(await services.planRetention(1_770_000_000_000), `${ctx} planRetention`);
    assert.equal(typeof retention.archiveReviewCount, 'number', `${ctx}: retention count numeric`);

    const refs = requireOk(await services.listRecoveryReferences(0, null), `${ctx} listRecoveryReferences`);
    assert.equal(refs.authority, 'unverified-offline-reference', `${ctx}: exact offline authority label`);
    assert.equal(refs.offset, 0, `${ctx}: offset=0`);

    // 4. Restore into separate locked profile without switching active profile or selectionScope
    const writesBeforeRestore = store.writes;
    const restored = requireOk(await services.restore(exported.bytes, PASS_A, PASS_B), `${ctx} restore`);
    assert.notEqual(restored.newProfileId, created.profileId, `${ctx}: distinct restored profileId`);
    assert.equal(store.writes, writesBeforeRestore + 1, `${ctx}: restore persisted new profile row`);
    assert.equal(services.profileId, created.profileId, `${ctx}: restore leaves active profile untouched`);
    assert.equal(services.selectionScope(), scopeAfterCreate, `${ctx}: restore leaves selectionScope untouched`);

    // 5. Genuine startAppServices catch -> PROTOCOL_ERROR containment using a hostile signal getter (C4)!
    //    Passing a signal whose `.aborted` getter throws rejects out of AppRuntime.#request, directly exercising app-services.ts:75-139!
    const hostileSignal = {};
    Object.defineProperty(hostileSignal, 'aborted', { enumerable: true, get() { throw new Error('SECRET hostile signal boom'); } });
    requireErr(await services.unlock(created.profileId, PASS_A, hostileSignal), 'PROTOCOL_ERROR', `${ctx}: stateCommand(unlock) catches throw -> PROTOCOL_ERROR`);
    requireErr(await services.create(PASS_A, hostileSignal), 'PROTOCOL_ERROR', `${ctx}: create catches throw -> PROTOCOL_ERROR`);
    requireErr(await services.listProfiles(hostileSignal), 'PROTOCOL_ERROR', `${ctx}: listProfiles catches throw -> PROTOCOL_ERROR`);
    requireErr(await services.restore(exported.bytes, PASS_A, PASS_B, hostileSignal), 'PROTOCOL_ERROR', `${ctx}: restore catches throw -> PROTOCOL_ERROR`);
    requireErr(await services.exportEncrypted(created.profileId, hostileSignal), 'PROTOCOL_ERROR', `${ctx}: exportEncrypted catches throw -> PROTOCOL_ERROR`);
    requireErr(await services.verifyBackup(exported.bytes, PASS_A, hostileSignal), 'PROTOCOL_ERROR', `${ctx}: verifyBackup catches throw -> PROTOCOL_ERROR`);
    requireErr(await services.checkBackupVerification(hostileSignal), 'PROTOCOL_ERROR', `${ctx}: checkBackupVerification catches throw -> PROTOCOL_ERROR`);
    requireErr(await services.planRetention(1_770_000_000_000, hostileSignal), 'PROTOCOL_ERROR', `${ctx}: planRetention catches throw -> PROTOCOL_ERROR`);
    requireErr(await services.saveTermsReview('file', reviewBytes, hostileSignal), 'PROTOCOL_ERROR', `${ctx}: saveTermsReview catches throw -> PROTOCOL_ERROR`);
    requireErr(await services.listTermsReviews(hostileSignal), 'PROTOCOL_ERROR', `${ctx}: listTermsReviews catches throw -> PROTOCOL_ERROR`);
    requireErr(await services.deleteTermsReview(saved.recordId, hostileSignal), 'PROTOCOL_ERROR', `${ctx}: deleteTermsReview catches throw -> PROTOCOL_ERROR`);
    requireErr(await services.listFavoriteReviews(hostileSignal), 'PROTOCOL_ERROR', `${ctx}: listFavoriteReviews catches throw -> PROTOCOL_ERROR`);
    requireErr(await services.setReviewFavorite(saved.recordId, false, favSet.revision, hostileSignal), 'PROTOCOL_ERROR', `${ctx}: setReviewFavorite catches throw -> PROTOCOL_ERROR`);
    requireErr(await services.loadTradeTemplates(hostileSignal), 'PROTOCOL_ERROR', `${ctx}: loadTradeTemplates catches throw -> PROTOCOL_ERROR`);
    requireErr(await services.previewTradeTemplateChange(committed.revision, TEMPLATE_CHANGE, hostileSignal), 'PROTOCOL_ERROR', `${ctx}: previewTradeTemplateChange catches throw -> PROTOCOL_ERROR`);
    requireErr(await services.commitTradeTemplateChange('a'.repeat(32), committed.revision, TEMPLATE_CONSENT, hostileSignal), 'PROTOCOL_ERROR', `${ctx}: commitTradeTemplateChange catches throw -> PROTOCOL_ERROR`);
    requireErr(await services.cancelTradeTemplateChange(hostileSignal), 'PROTOCOL_ERROR', `${ctx}: cancelTradeTemplateChange catches throw -> PROTOCOL_ERROR`);
    requireErr(await services.listRecoveryReferences(0, null, hostileSignal), 'PROTOCOL_ERROR', `${ctx}: listRecoveryReferences catches throw -> PROTOCOL_ERROR`);

    // 6. Delete saved review, lock, confirm locked state & zero secret leakage across all non-export messages
    const deleted = requireOk(await services.deleteTermsReview(saved.recordId), `${ctx} deleteTermsReview`);
    assert.equal(deleted.recordId, saved.recordId, `${ctx}: deleted exact recordId`);

    const lockedOut = requireOk(await services.lock(), `${ctx} lock`);
    assert.deepEqual(lockedOut, { state: 'locked' }, `${ctx}: lock snapshot`);
    assert.equal(services.profileId, null, `${ctx}: profileId null after lock`);
    assert.equal(services.selectionScope(), scopeAfterCreate + 1, `${ctx}: selectionScope incremented on lock`);

    const nonExportMessages = port.received.filter(m => m.operation !== 'exportEncrypted');
    assert.doesNotMatch(
      JSON.stringify(nonExportMessages),
      /runtime-worker-pbt-passphrase|sessionId|wrappedKey|secretKey/,
      `${ctx}: zero secrets leaked across full e2e Worker protocol transcript`,
    );
  } finally {
    await services.dispose();
  }

  // 7. AppRuntime.#checkIdle() throwing clock containment while unlocked closes Worker and returns LOCKED
  let blowUp = false;
  const fragilePort = makeMockPort((cmd, p) => {
    if (cmd.operation === 'unlock') {
      p.reply({ version: 1, requestId: cmd.requestId, generation: cmd.generation, operation: 'unlock', kind: 'response', result: { ok: true, value: { state: 'unlocked', handle: { id: 'A'.repeat(43), generation: cmd.generation, purpose: 'vault', profileId: cmd.profileId } } } });
      return true;
    }
    return false;
  });
  const fragileServices = requireOk(
    await startAppServices({
      createWorker: () => fragilePort,
      lifecycle: false,
      now: () => { if (blowUp) throw new Error('SECRET clock boom'); return 1000; },
    }),
    `${ctx} fragile startAppServices`,
  );
  try {
    requireOk(await fragileServices.unlock('a'.repeat(32), PASS_A), `${ctx} fragile unlock`);
    requireErr(await fragileServices.previewTradeTemplateChange(0, { kind: 'bad' }), 'INVALID_INPUT', `${ctx} invalid template change`);
    blowUp = true;
    requireErr(await fragileServices.status(), 'LOCKED', `${ctx}: throwing clock closes runtime and returns LOCKED`);
    assert.equal(fragilePort.terminated, 1, `${ctx}: throwing clock terminates Worker`);
    assert.deepEqual(fragileServices.current, { state: 'locked' }, `${ctx}: throwing clock resets snapshot to locked`);
  } finally {
    await fragileServices.dispose();
  }
});
