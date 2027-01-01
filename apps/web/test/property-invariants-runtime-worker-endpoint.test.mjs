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

/** Deterministic in-memory fake vault implementing WorkerPrivateServices.vault without PBKDF2 latency. */
class FastFakeVault {
  profiles = new Map(); // profileId -> { passphrase, revision, records: Map<string, PrivateRecordV1>, verificationReceipt }
  activeSessions = new Map(); // sessionId -> { profileId, revision, alive, onRevoke }
  nextProfileNum = 1;
  nextSessionNum = 1;
  commits = 0;
  lockAllCalls = 0;
  disposed = 0;
  capturedVerifyBytes = [];
  nextError = null;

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
    this.activeSessions.set(sessionId, { profileId, revision: 0, alive: true, onRevoke: null });
    return { ok: true, value: { sessionId, profileId, revision: 0 } };
  }

  async unlock(profileId, passphrase, signal) {
    if (signal?.aborted) return { ok: false, error: { code: 'CANCELLED' } };
    if (this.nextError) { const code = this.nextError; this.nextError = null; return { ok: false, error: { code, message: 'SECRET-internal' } }; }
    const row = this.profiles.get(profileId);
    if (!row) return { ok: false, error: { code: 'NOT_FOUND' } };
    if (row.passphrase !== passphrase) return { ok: false, error: { code: 'AUTHENTICATION_FAILED' } };
    const sessionId = this.#newSessionId();
    this.activeSessions.set(sessionId, { profileId, revision: row.revision, alive: true, onRevoke: null });
    return { ok: true, value: { sessionId, profileId, revision: row.revision } };
  }

  captureSession(session, onRevoke) {
    const entry = this.activeSessions.get(session.sessionId);
    if (!entry || !entry.alive) return { ok: false, error: { code: 'LOCKED' } };
    entry.onRevoke = onRevoke;
    let leaseLive = true;
    return {
      ok: true,
      value: {
        current: () => {
          if (!leaseLive || !entry.alive) return null;
          const row = this.profiles.get(entry.profileId);
          return row ? { sessionId: session.sessionId, profileId: entry.profileId, revision: entry.revision } : null;
        },
        dispose: () => { leaseLive = false; },
      },
    };
  }

  lock(sessionId) {
    const entry = this.activeSessions.get(sessionId);
    if (!entry || !entry.alive) return;
    entry.alive = false;
    entry.onRevoke?.();
  }

  lockAll() {
    this.lockAllCalls++;
    for (const entry of this.activeSessions.values()) {
      if (entry.alive) {
        entry.alive = false;
      }
    }
  }

  async assertFresh(sessionId, signal) {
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
  constructor(vault) {
    this.vault = vault;
  }
  async exportWithStatus(profileId) {
    if (this.nextError) { const err = this.nextError; this.nextError = null; throw err; }
    if (!this.vault.profiles.has(profileId)) throw new BackupError('NOT_FOUND');
    // Minimal parseBackupBytes-compatible encrypted backup JSON is only needed when testing real exportEncrypted;
    // for fake backup tests that test error mapping, throw or return custom payload.
    throw new BackupError('UNSUPPORTED_ENVIRONMENT');
  }
  async restore() {
    if (this.nextError) { const err = this.nextError; this.nextError = null; throw err; }
    const id = '9'.repeat(32);
    return { newProfileId: id, records: 0 };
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

test('PBT: AppRuntime config/environment gating, adversarial protocol responses, and verifyBackup buffer zeroing', async () => {
  const SEEDS = [0x94010001, 0x94010002];

  // 1. Pinned constants & invalid startup configs never construct a Worker
  assert.equal(RUNTIME_IDLE_TIMEOUT_MS, 300_000, 'pinned RUNTIME_IDLE_TIMEOUT_MS');
  assert.equal(RUNTIME_REQUEST_TIMEOUT_MS, 30_000, 'pinned RUNTIME_REQUEST_TIMEOUT_MS');
  assert.equal(MAX_SAVED_REVIEWS, 8, 'pinned MAX_SAVED_REVIEWS');

  for (const seed of SEEDS) {
    const rng = mulberry32(seed);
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
      requireErr(res, 'INVALID_INPUT', `seed=${seed} badConfig[${i}]`);
    }
    assert.equal(workerConstructions, 0, `seed=${seed}: invalid configs must never construct Worker`);

    // 2. Insecure context & throwing createWorker fail with UNSUPPORTED_ENVIRONMENT
    Object.defineProperty(globalThis, 'isSecureContext', { configurable: true, value: false });
    try {
      const res = await AppRuntime.start(VALID_CONFIG, {
        createWorker: () => { workerConstructions++; return makeMockPort(); },
        lifecycle: false,
      });
      requireErr(res, 'UNSUPPORTED_ENVIRONMENT', `seed=${seed} insecureContext`);
      assert.equal(workerConstructions, 0, `seed=${seed}: insecure context must not construct Worker`);
    } finally {
      Object.defineProperty(globalThis, 'isSecureContext', { configurable: true, value: true });
    }
    const throwRes = await AppRuntime.start(VALID_CONFIG, {
      createWorker: () => { throw new Error('SECRET worker spawn crash'); },
      lifecycle: false,
    });
    requireErr(throwRes, 'UNSUPPORTED_ENVIRONMENT', `seed=${seed} throwing createWorker`);

    // 3. Malicious init returning unlocked state -> PROTOCOL_ERROR + terminate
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
    const badInit = await AppRuntime.start(VALID_CONFIG, { createWorker: () => badInitPort, lifecycle: false });
    requireErr(badInit, 'PROTOCOL_ERROR', `seed=${seed} init unlocked`);
    assert.equal(badInitPort.terminated, 1, `seed=${seed}: bad init must terminate Worker`);

    // 4. Stale generation ignored; unknown requestId <= sequence ignored; future generation / requestId > sequence / op mismatch -> PROTOCOL_ERROR
    const profileA = randomHex(rng, 32);
    const candidateB = randomHex(rng, 32);
    const profileB = candidateB === profileA ? 'f'.repeat(32) : candidateB;
    const handleIdA = encodeBase64url(randomBytes(rng, 32));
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
      const rt = requireOk(await AppRuntime.start(VALID_CONFIG, { createWorker: () => port, lifecycle: false }), `seed=${seed} stale-gen start`);
      try {
        requireOk(await rt.lock(), `seed=${seed} lock to gen 1`);
        const h = requireOk(await rt.unlock(profileA, PASS_A), `seed=${seed} unlock gen 1`);
        // Send stale generation 0 response — must be silently ignored
        port.reply({ version: 1, requestId: 999, generation: 0, operation: 'status', kind: 'response', result: { ok: true, value: LOCKED_STATUS } });
        // Send unknown requestId <= current sequence on current generation — must be ignored
        port.reply({ version: 1, requestId: 1, generation: 1, operation: 'status', kind: 'response', result: { ok: true, value: LOCKED_STATUS } });
        await flush();
        assert.equal(rt.isCurrent(h), true, `seed=${seed}: stale generation & old requestId must not disturb active handle`);
        assert.equal(port.terminated, 0, `seed=${seed}: must remain open after ignored messages`);

        // Send future generation 2 -> must close with PROTOCOL_ERROR & terminate
        port.reply({ version: 1, requestId: 1, generation: 2, operation: 'status', kind: 'response', result: { ok: true, value: LOCKED_STATUS } });
        await flush();
        assert.equal(port.terminated, 1, `seed=${seed}: future generation must terminate Worker`);
        assert.equal(rt.current.state, 'locked', `seed=${seed}: future generation must reset status to locked`);
        requireErr(await rt.status(), 'LOCKED', `seed=${seed}: closed runtime rejects subsequent status`);
      } finally { await rt.dispose(); }
    }

    // 5. Unknown requestId > sequence closes with PROTOCOL_ERROR
    {
      const port = makeMockPort();
      const rt = requireOk(await AppRuntime.start(VALID_CONFIG, { createWorker: () => port, lifecycle: false }), `seed=${seed} high-reqId start`);
      try {
        port.reply({ version: 1, requestId: 99, generation: 0, operation: 'status', kind: 'response', result: { ok: true, value: LOCKED_STATUS } });
        await flush();
        assert.equal(port.terminated, 1, `seed=${seed}: requestId > sequence must terminate`);
      } finally { await rt.dispose(); }
    }

    // 6. Operation mismatch on live pending requestId -> PROTOCOL_ERROR
    {
      const port = makeMockPort((cmd, p) => {
        if (cmd.operation === 'status') {
          p.reply({ version: 1, requestId: cmd.requestId, generation: cmd.generation, operation: 'lock', kind: 'response', result: { ok: true, value: LOCKED_STATUS } });
          return true;
        }
        return false;
      });
      const rt = requireOk(await AppRuntime.start(VALID_CONFIG, { createWorker: () => port, lifecycle: false }), `seed=${seed} op-mismatch start`);
      try {
        requireErr(await rt.status(), 'PROTOCOL_ERROR', `seed=${seed} mismatched operation`);
        assert.equal(port.terminated, 1, `seed=${seed}: op mismatch must terminate`);
      } finally { await rt.dispose(); }
    }

    // 7. Unsolicited closed message settles pending request with exact code; unsolicited locked triggers lock
    for (const closedCode of ['STORAGE_UNAVAILABLE', 'UNSUPPORTED_ENVIRONMENT', 'PROTOCOL_ERROR']) {
      const held = Promise.withResolvers();
      const port = makeMockPort(cmd => {
        if (cmd.operation === 'listProfiles') { held.resolve(cmd); return true; }
        return false;
      });
      const rt = requireOk(await AppRuntime.start(VALID_CONFIG, { createWorker: () => port, lifecycle: false }), `seed=${seed} closed=${closedCode}`);
      try {
        const pending = rt.listProfiles();
        await held.promise;
        port.reply({ version: 1, kind: 'closed', generation: 0, code: closedCode });
        requireErr(await pending, closedCode, `seed=${seed} unsolicited closed=${closedCode}`);
        assert.equal(port.terminated, 1, `seed=${seed}: unsolicited closed=${closedCode} terminates Worker`);
      } finally { await rt.dispose(); }
    }

    // 8. verifyBackup / checkBackupVerification wrong profileId -> PROTOCOL_ERROR + terminate;
    //    AND verifyBackup zeroes command.bytes synchronously in postMessage finally (even on throw!)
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
          if (mode === 'verifyBackup-postMessage-throws') {
            throw new Error('SECRET transport failure');
          }
          queueMicrotask(() => {
            port.dispatchEvent(new MessageEvent('message', {
              data: {
                version: 1, requestId: command.requestId, generation: command.generation, operation: 'verifyBackup',
                kind: 'response',
                result: {
                  ok: true,
                  value: {
                    profileId: profileB,
                    revision: 0,
                    scope: 'complete-profile-v1',
                    envelopeSha256: '1'.repeat(64),
                    backupSha256: '2'.repeat(64),
                  },
                },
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
                result: {
                  ok: true,
                  value: {
                    verification: {
                      profileId: profileB,
                      revision: 0,
                      scope: 'complete-profile-v1',
                      envelopeSha256: '1'.repeat(64),
                      backupSha256: '2'.repeat(64),
                    },
                  },
                },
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

      const rt = requireOk(await AppRuntime.start(VALID_CONFIG, { createWorker: () => port, lifecycle: false }), `seed=${seed} mode=${mode}`);
      try {
        requireOk(await rt.unlock(profileA, PASS_A), `seed=${seed} mode=${mode} unlock`);
        if (mode === 'checkBackup-wrong-profile') {
          requireErr(await rt.checkBackupVerification(), 'PROTOCOL_ERROR', `seed=${seed} mode=${mode}`);
          assert.equal(port.terminated, 1, `seed=${seed} mode=${mode}: wrong receipt profileId terminates`);
        } else {
          const callerBytes = randomBytes(rng, 32);
          callerBytes[0] = 0x5a;
          const callerCopy = new Uint8Array(callerBytes);
          const expectedCode = mode === 'verifyBackup-postMessage-throws' ? 'STORAGE_UNAVAILABLE' : 'PROTOCOL_ERROR';
          requireErr(await rt.verifyBackup(callerBytes, PASS_A), expectedCode, `seed=${seed} mode=${mode}`);
          assert.equal(bytesNonZeroInsidePost, true, `seed=${seed} mode=${mode}: bytes must be intact during postMessage`);
          assert.ok(seenCommandRef, `seed=${seed} mode=${mode}: command ref captured`);
          assert.equal(seenCommandRef.bytes.every(b => b === 0), true, `seed=${seed} mode=${mode}: command.bytes must be zeroed in finally`);
          assert.deepEqual(callerBytes, callerCopy, `seed=${seed} mode=${mode}: caller input buffer untouched (copied by parser)`);
          assert.equal(port.terminated, 1, `seed=${seed} mode=${mode}: worker terminated`);
        }
      } finally { await rt.dispose(); }
    }

    // 9. Per-operation reply binding validators in AppRuntime (setReviewFavorite, commitTradeTemplateChange, previewTradeTemplateChange, listRecoveryReferences, deleteTermsReview)
    const bindingCases = [
      {
        tag: 'deleteTermsReview-wrong-recordId',
        op: 'deleteTermsReview',
        invoke: rt => rt.deleteTermsReview('a'.repeat(32)),
        replyValue: { recordId: 'b'.repeat(32) },
      },
      {
        tag: 'setReviewFavorite-wrong-revision',
        op: 'setReviewFavorite',
        invoke: rt => rt.setReviewFavorite('a'.repeat(32), true, 3),
        replyValue: { recordId: 'a'.repeat(32), favorite: true, revision: 3 },
      },
      {
        tag: 'setReviewFavorite-wrong-favorite',
        op: 'setReviewFavorite',
        invoke: rt => rt.setReviewFavorite('a'.repeat(32), true, 3),
        replyValue: { recordId: 'a'.repeat(32), favorite: false, revision: 4 },
      },
      {
        tag: 'previewTradeTemplateChange-wrong-revision',
        op: 'previewTradeTemplateChange',
        invoke: rt => rt.previewTradeTemplateChange(2, TEMPLATE_CHANGE),
        replyValue: {
          previewId: 'c'.repeat(32),
          revision: 1,
          change: TEMPLATE_CHANGE,
          affectedTemplateCount: 1,
          clearsRepeatDefault: false,
          logicalOnly: true,
          backupAndRemoteCopiesUnaffected: true,
        },
      },
      {
        tag: 'previewTradeTemplateChange-mutated-change',
        op: 'previewTradeTemplateChange',
        invoke: rt => rt.previewTradeTemplateChange(2, TEMPLATE_CHANGE),
        replyValue: {
          previewId: 'c'.repeat(32),
          revision: 2,
          change: { ...TEMPLATE_CHANGE, slot: 1 },
          affectedTemplateCount: 1,
          clearsRepeatDefault: false,
          logicalOnly: true,
          backupAndRemoteCopiesUnaffected: true,
        },
      },
      {
        tag: 'commitTradeTemplateChange-sessionNotCurrent',
        op: 'commitTradeTemplateChange',
        invoke: rt => rt.commitTradeTemplateChange('c'.repeat(32), 2, TEMPLATE_CONSENT),
        replyValue: { persisted: true, sessionCurrent: false, changed: true, revision: 3 },
      },
      {
        tag: 'commitTradeTemplateChange-wrong-revision-delta',
        op: 'commitTradeTemplateChange',
        invoke: rt => rt.commitTradeTemplateChange('c'.repeat(32), 2, TEMPLATE_CONSENT),
        replyValue: { persisted: true, sessionCurrent: true, changed: true, revision: 2 },
      },
      {
        tag: 'listRecoveryReferences-wrong-offset',
        op: 'listRecoveryReferences',
        invoke: rt => rt.listRecoveryReferences(64, 2),
        replyValue: {
          authority: 'unverified-offline-reference',
          revision: 2,
          offset: 0,
          nextOffset: null,
          totalJournalRecords: 0,
          unsupported: 0,
          items: [],
        },
      },
      {
        tag: 'listRecoveryReferences-wrong-revision',
        op: 'listRecoveryReferences',
        invoke: rt => rt.listRecoveryReferences(0, 2),
        replyValue: {
          authority: 'unverified-offline-reference',
          revision: 3,
          offset: 0,
          nextOffset: null,
          totalJournalRecords: 0,
          unsupported: 0,
          items: [],
        },
      },
    ];
    for (const c of bindingCases) {
      const port = makeMockPort((cmd, p) => {
        if (cmd.operation === 'unlock') {
          p.reply({
            version: 1, requestId: cmd.requestId, generation: cmd.generation, operation: 'unlock',
            kind: 'response',
            result: { ok: true, value: { state: 'unlocked', handle: { id: handleIdA, generation: cmd.generation, purpose: 'vault', profileId: cmd.profileId } } },
          });
          return true;
        }
        if (cmd.operation === c.op) {
          p.reply({
            version: 1, requestId: cmd.requestId, generation: cmd.generation, operation: c.op,
            kind: 'response',
            result: { ok: true, value: c.replyValue },
          });
          return true;
        }
        return false;
      });
      const rt = requireOk(await AppRuntime.start(VALID_CONFIG, { createWorker: () => port, lifecycle: false }), `seed=${seed} ${c.tag} start`);
      try {
        requireOk(await rt.unlock(profileA, PASS_A), `seed=${seed} ${c.tag} unlock`);
        requireErr(await c.invoke(rt), 'PROTOCOL_ERROR', `seed=${seed} ${c.tag}`);
        assert.equal(port.terminated, 0, `seed=${seed} ${c.tag}: reply passed parseRuntimeMessage and tripped #profileCommand accept()`);
      } finally { await rt.dispose(); }
    }
  }
});

test('PBT: AppRuntime + WorkerEndpoint + AppServices stateful model-checking (leases, selectionScope, idle deadline, saved reviews)', async () => {
  const SEEDS = [0x94020001, 0x94020002, 0x94020003];

  for (const seed of SEEDS) {
    const rng = mulberry32(seed);
    let clock = randInt(rng, 1_000, 50_000);
    const fakeVault = new FastFakeVault();
    const fakeBackup = new FastFakeBackup(fakeVault);
    let randSeq = 1;
    const port = new BridgedPort();
    const endpoint = createVaultWorkerEndpoint(msg => port.reply(msg), {
      now: () => clock,
      random: buf => {
        // Fill with deterministic distinct bytes per call
        const tag = randSeq++;
        for (let i = 0; i < buf.length; i++) buf[i] = (tag + i * 31 + seed) & 0xff;
        return buf;
      },
      createServices: () => ({ vault: fakeVault, backup: fakeBackup }),
    });
    port.handler = cmd => { void endpoint.dispatch(cmd); };
    port.cleanup = () => endpoint.dispose();

    const services = requireOk(await startAppServices({ createWorker: () => port, lifecycle: false, now: () => clock }), `seed=${seed} startAppServices`);
    const observerSnapshots = [];
    const unsubscribe = services.subscribe(() => {
      const snap = services.getSnapshot();
      assert.deepEqual(Object.keys(snap), ['state'], `seed=${seed}: observer snapshot must only contain 'state'`);
      observerSnapshots.push(snap.state);
    });

    try {
      // Verify init command sent exact offline ReleaseEnabled=0 & connectOrigins=[]
      assert.equal(port.sent[0].operation, 'init', `seed=${seed}: first command must be init`);
      assert.deepEqual(port.sent[0].config, VALID_CONFIG, `seed=${seed}: startAppServices must hardcode offline config`);

      // Independent reference model
      const model = {
        profiles: new Map(), // profileId -> { passphrase, reviews: Map<recordId, { source, hex }> }
        unlockedProfileId: null,
        deadline: null,
        lastScope: services.selectionScope(),
        leases: [], // { lease, status: 'selected' | 'locked' | 'retired', verified: boolean }
      };
      assert.equal(model.lastScope, 0, `seed=${seed}: initial selectionScope must be 0`);
      assert.deepEqual(services.current, { state: 'locked' }, `seed=${seed}: initial snapshot locked`);
      assert.equal(services.profileId, null, `seed=${seed}: initial profileId null`);
      assert.equal(services.captureBackupSelection(), null, `seed=${seed}: locked captureBackupSelection is null`);

      const retireAllLeases = (except = null) => {
        for (const item of model.leases) {
          if (item !== except) item.status = 'retired';
        }
      };

      const checkModelSync = async tag => {
        if (model.deadline !== null && clock >= model.deadline) {
          model.unlockedProfileId = null;
          model.deadline = null;
          retireAllLeases();
        }
        const expectedState = model.unlockedProfileId ? 'unlocked' : 'locked';
        assert.deepEqual(services.current, { state: expectedState }, `seed=${seed} ${tag}: services.current`);
        assert.deepEqual(services.getSnapshot(), { state: expectedState }, `seed=${seed} ${tag}: services.getSnapshot`);
        assert.equal(services.profileId, model.unlockedProfileId, `seed=${seed} ${tag}: services.profileId`);
        assert.equal('handle' in services, false, `seed=${seed} ${tag}: handle never exposed`);

        const scopeNow = services.selectionScope();
        assert.ok(scopeNow >= model.lastScope, `seed=${seed} ${tag}: selectionScope monotonic`);
        model.lastScope = scopeNow;

        for (const item of model.leases) {
          const expectedCurrent = item.status === 'selected' || item.status === 'locked';
          assert.equal(item.lease.current(), expectedCurrent, `seed=${seed} ${tag}: lease.current() status=${item.status}`);
        }
      };

      for (let step = 0; step < 36; step++) {
        const tag = `step=${step}`;
        const op = pick(rng, [
          'create', 'create', 'unlockKnown', 'unlockWrong', 'unlockUnknown',
          'lock', 'status', 'listProfiles', 'saveReview', 'listReviews', 'deleteReview',
          'captureLease', 'leaseVerify', 'leaseLock', 'leaseDispose',
          'clockNearIdle', 'clockPastIdle', 'preAborted',
        ]);

        if (op === 'create' && model.profiles.size < 4) {
          const pass = pick(rng, [PASS_A, PASS_B, PASS_C]);
          const prevScope = services.selectionScope();
          const created = requireOk(await services.create(pass), `seed=${seed} ${tag} create`);
          assert.equal(created.state, 'unlocked', `seed=${seed} ${tag} create state`);
          model.profiles.set(created.profileId, { passphrase: pass, reviews: new Map(), verified: false });
          model.unlockedProfileId = created.profileId;
          model.deadline = clock + RUNTIME_IDLE_TIMEOUT_MS;
          retireAllLeases();
          const nextScope = services.selectionScope();
          assert.equal(nextScope, prevScope + 1, `seed=${seed} ${tag}: create increments selectionScope`);
          model.lastScope = nextScope;
        } else if (op === 'unlockKnown' && model.profiles.size > 0) {
          const targetId = pick(rng, [...model.profiles.keys()]);
          const pass = model.profiles.get(targetId).passphrase;
          const prevScope = services.selectionScope();
          const res = requireOk(await services.unlock(targetId, pass), `seed=${seed} ${tag} unlockKnown`);
          assert.deepEqual(res, { state: 'unlocked' }, `seed=${seed} ${tag} unlockKnown value`);
          model.unlockedProfileId = targetId;
          model.deadline = clock + RUNTIME_IDLE_TIMEOUT_MS;
          retireAllLeases();
          const nextScope = services.selectionScope();
          assert.equal(nextScope, prevScope + 1, `seed=${seed} ${tag}: unlock increments selectionScope even on switch/re-unlock`);
          model.lastScope = nextScope;
        } else if (op === 'unlockWrong' && model.profiles.size > 0) {
          const targetId = pick(rng, [...model.profiles.keys()]);
          const res = await services.unlock(targetId, 'wrong-passphrase-for-pbt-test-999');
          requireErr(res, 'AUTHENTICATION_FAILED', `seed=${seed} ${tag} unlockWrong`);
          // Opening attempt always resets status and rotates selectionEpoch
          model.unlockedProfileId = null;
          model.deadline = null;
          retireAllLeases();
        } else if (op === 'unlockUnknown') {
          const res = await services.unlock('e'.repeat(32), PASS_A);
          requireErr(res, 'NOT_FOUND', `seed=${seed} ${tag} unlockUnknown`);
          model.unlockedProfileId = null;
          model.deadline = null;
          retireAllLeases();
        } else if (op === 'lock') {
          const res = requireOk(await services.lock(), `seed=${seed} ${tag} lock`);
          assert.deepEqual(res, { state: 'locked' }, `seed=${seed} ${tag} lock value`);
          model.unlockedProfileId = null;
          model.deadline = null;
          retireAllLeases();
        } else if (op === 'status') {
          const res = requireOk(await services.status(), `seed=${seed} ${tag} status`);
          const expected = model.unlockedProfileId ? 'unlocked' : 'locked';
          assert.deepEqual(res, { state: expected }, `seed=${seed} ${tag} status matches model`);
        } else if (op === 'listProfiles') {
          const inv = requireOk(await services.listProfiles(), `seed=${seed} ${tag} listProfiles`);
          assert.deepEqual([...inv.profileIds].sort(), [...model.profiles.keys()].sort(), `seed=${seed} ${tag} inventory`);
          assert.equal(inv.truncated, false, `seed=${seed} ${tag} truncated`);
        } else if (op === 'saveReview') {
          const source = pick(rng, ['file', 'synthetic-sample']);
          const bytes = randomBytes(rng, randInt(rng, 1, 24));
          const hex = Buffer.from(bytes).toString('hex');
          const res = await services.saveTermsReview(source, bytes);
          if (!model.unlockedProfileId) {
            requireErr(res, 'LOCKED', `seed=${seed} ${tag} saveReview locked`);
          } else {
            const prof = model.profiles.get(model.unlockedProfileId);
            prof.verified = false;
            const dup = [...prof.reviews.entries()].find(([, v]) => v.source === source && v.hex === hex);
            if (dup) {
              const saved = requireOk(res, `seed=${seed} ${tag} saveReview dup`);
              assert.equal(saved.recordId, dup[0], `seed=${seed} ${tag}: idempotent save returns existing recordId`);
            } else if (prof.reviews.size >= MAX_SAVED_REVIEWS) {
              requireErr(res, 'LIMIT_EXCEEDED', `seed=${seed} ${tag} saveReview full`);
            } else {
              const saved = requireOk(res, `seed=${seed} ${tag} saveReview new`);
              prof.reviews.set(saved.recordId, { source, hex });
            }
          }
        } else if (op === 'listReviews') {
          const res = await services.listTermsReviews();
          if (!model.unlockedProfileId) {
            requireErr(res, 'LOCKED', `seed=${seed} ${tag} listReviews locked`);
          } else {
            const prof = model.profiles.get(model.unlockedProfileId);
            const listed = requireOk(res, `seed=${seed} ${tag} listReviews`);
            assert.equal(listed.items.length, prof.reviews.size, `seed=${seed} ${tag} review count`);
            assert.equal(listed.skipped, 0, `seed=${seed} ${tag} skipped=0`);
          }
        } else if (op === 'deleteReview') {
          const prof = model.unlockedProfileId ? model.profiles.get(model.unlockedProfileId) : null;
          const targetId = prof && prof.reviews.size > 0 ? pick(rng, [...prof.reviews.keys()]) : '0'.repeat(32);
          const res = await services.deleteTermsReview(targetId);
          if (!prof) {
            requireErr(res, 'LOCKED', `seed=${seed} ${tag} deleteReview locked`);
          } else if (!prof.reviews.has(targetId)) {
            requireErr(res, 'NOT_FOUND', `seed=${seed} ${tag} deleteReview missing`);
          } else {
            prof.verified = false;
            const deleted = requireOk(res, `seed=${seed} ${tag} deleteReview`);
            assert.equal(deleted.recordId, targetId, `seed=${seed} ${tag} deleted recordId`);
            prof.reviews.delete(targetId);
          }
        } else if (op === 'captureLease') {
          const lease = services.captureBackupSelection();
          if (!model.unlockedProfileId) {
            assert.equal(lease, null, `seed=${seed} ${tag}: locked captureBackupSelection is null`);
          } else {
            assert.ok(lease, `seed=${seed} ${tag}: unlocked captureBackupSelection non-null`);
            assert.equal(Object.isFrozen(lease), true, `seed=${seed} ${tag}: lease frozen`);
            model.leases.push({ lease, status: 'selected' });
          }
        } else if (op === 'leaseVerify' && model.leases.length > 0) {
          const item = pick(rng, model.leases);
          const ctrl = new AbortController();
          if (item.status !== 'selected') {
            await assert.rejects(
              item.lease.requireVerifiedBackup(ctrl.signal),
              err => err?.code === 'LOCKED',
              `seed=${seed} ${tag}: non-selected lease requireVerifiedBackup -> LOCKED`,
            );
          } else {
            const prof = model.profiles.get(model.unlockedProfileId);
            if (!prof.verified) {
              // First verify it returns CONFLICT before verifyBackup, then verifyBackup and confirm requireVerifiedBackup succeeds
              await assert.rejects(
                item.lease.requireVerifiedBackup(ctrl.signal),
                err => err?.code === 'CONFLICT',
                `seed=${seed} ${tag}: unverified requireVerifiedBackup -> CONFLICT`,
              );
              const receipt = requireOk(await services.verifyBackup(new Uint8Array([1, 2, 3]), prof.passphrase), `seed=${seed} ${tag} verifyBackup`);
              assert.equal(receipt.profileId, model.unlockedProfileId, `seed=${seed} ${tag} receipt profileId`);
              prof.verified = true;
            }
            await item.lease.requireVerifiedBackup(ctrl.signal);
          }
        } else if (op === 'leaseLock' && model.leases.length > 0) {
          const item = pick(rng, model.leases);
          const ctrl = new AbortController();
          if (item.status !== 'selected') {
            await assert.rejects(
              item.lease.lock(ctrl.signal),
              err => err?.code === 'LOCKED',
              `seed=${seed} ${tag}: non-selected lease.lock -> LOCKED`,
            );
          } else {
            await item.lease.lock(ctrl.signal);
            model.unlockedProfileId = null;
            model.deadline = null;
            retireAllLeases(item);
            item.status = 'locked';
            assert.equal(item.lease.current(), true, `seed=${seed} ${tag}: owned lock keeps lease current`);
          }
        } else if (op === 'leaseDispose' && model.leases.length > 0) {
          const item = pick(rng, model.leases);
          item.lease.dispose();
          item.status = 'retired';
        } else if (op === 'clockNearIdle' && model.deadline !== null) {
          clock = Math.max(clock, model.deadline - 1);
          assert.deepEqual(services.current, { state: 'unlocked' }, `seed=${seed} ${tag}: deadline - 1 remains unlocked`);
        } else if (op === 'clockPastIdle' && model.deadline !== null) {
          clock = model.deadline;
          assert.deepEqual(services.current, { state: 'locked' }, `seed=${seed} ${tag}: deadline locks synchronously`);
          model.unlockedProfileId = null;
          model.deadline = null;
          retireAllLeases();
          // Flush triggered async lock command
          await flush();
        } else if (op === 'preAborted') {
          const ctrl = new AbortController();
          ctrl.abort();
          requireErr(await services.listProfiles(ctrl.signal), 'CANCELLED', `seed=${seed} ${tag} preAborted listProfiles`);
        }

        await checkModelSync(tag);
      }

      // Leak audit across all received non-export messages
      assert.doesNotMatch(
        JSON.stringify(port.received),
        /runtime-worker-pbt-passphrase|SECRET-internal|sessionId|wrappedKey/,
        `seed=${seed}: zero secrets or internal IDs in Worker replies`,
      );
      assert.ok(observerSnapshots.length >= 0, `seed=${seed}: observer invoked safely`);
    } finally {
      unsubscribe();
      await services.dispose();
    }
  }
});

test('PBT: VaultWorkerEndpoint protocol sequencing, BUSY, verifyBackup zeroing & mutation invalidation, error mapping, and timers', async t => {
  const SEEDS = [0x94030001, 0x94030002];

  for (const seed of SEEDS) {
    const rng = mulberry32(seed);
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
      const backup = new FastFakeBackup(vault);
      const msgs = [];
      const ep = createVaultWorkerEndpoint(m => msgs.push(clone(m)), { createServices: () => ({ vault, backup }) });
      try {
        if (attack.setupInit) {
          await ep.dispatch({ version: 1, requestId: 1, generation: 0, operation: 'init', config: VALID_CONFIG });
        }
        for (const cmd of attack.cmds) await ep.dispatch(cmd);
        const last = msgs.at(-1);
        assert.equal(last.kind, 'closed', `seed=${seed} ${attack.tag}: expected closed`);
        assert.equal(last.code, 'PROTOCOL_ERROR', `seed=${seed} ${attack.tag}: expected PROTOCOL_ERROR`);
        if (attack.setupInit) {
          assert.equal(vault.disposed, 1, `seed=${seed} ${attack.tag}: vault disposed on protocol close`);
          assert.equal(backup.disposed, 1, `seed=${seed} ${attack.tag}: backup disposed on protocol close`);
        }
        // Further commands after close are completely ignored
        const countAfterClose = msgs.length;
        await ep.dispatch({ version: 1, requestId: 99, generation: 0, operation: 'status' });
        assert.equal(msgs.length, countAfterClose, `seed=${seed} ${attack.tag}: closed endpoint emits nothing more`);
      } finally { ep.dispose(); }
    }

    // 2. Stale generation < current returns CONFLICT without closing!
    {
      const vault = new FastFakeVault();
      const backup = new FastFakeBackup(vault);
      const msgs = [];
      const ep = createVaultWorkerEndpoint(m => msgs.push(clone(m)), { createServices: () => ({ vault, backup }) });
      try {
        await ep.dispatch({ version: 1, requestId: 1, generation: 0, operation: 'init', config: VALID_CONFIG });
        await ep.dispatch({ version: 1, requestId: 2, generation: 1, operation: 'lock' });
        await ep.dispatch({ version: 1, requestId: 3, generation: 0, operation: 'status' });
        requireErr(msgs.at(-1).result, 'CONFLICT', `seed=${seed} stale generation returns CONFLICT`);
        // Endpoint remains open and serves generation 1
        await ep.dispatch({ version: 1, requestId: 4, generation: 1, operation: 'status' });
        assert.equal(msgs.at(-1).result.ok, true, `seed=${seed} endpoint still open after CONFLICT`);
      } finally { ep.dispose(); }
    }

    // 3. BUSY contention: while async job is pending, second job gets BUSY while status & activity still succeed
    {
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      const vault = new FastFakeVault();
      vault.seedProfile(profileId, PASS_A);
      const origList = vault.listProfiles.bind(vault);
      vault.listProfiles = async (...args) => {
        entered.resolve();
        await release.promise;
        return origList(...args);
      };
      const msgs = [];
      const ep = createVaultWorkerEndpoint(m => msgs.push(clone(m)), {
        createServices: () => ({ vault, backup: new FastFakeBackup(vault) }),
      });
      try {
        await ep.dispatch({ version: 1, requestId: 1, generation: 0, operation: 'init', config: VALID_CONFIG });
        await ep.dispatch({ version: 1, requestId: 2, generation: 0, operation: 'unlock', profileId, passphrase: PASS_A });
        const inFlight = ep.dispatch({ version: 1, requestId: 3, generation: 0, operation: 'listProfiles' });
        await entered.promise;
        // Second async job gets BUSY
        await ep.dispatch({ version: 1, requestId: 4, generation: 0, operation: 'listProfiles' });
        requireErr(msgs.at(-1).result, 'BUSY', `seed=${seed} concurrent async job -> BUSY`);
        // status and activity bypass #active lock and succeed!
        await ep.dispatch({ version: 1, requestId: 5, generation: 0, operation: 'status' });
        assert.equal(msgs.at(-1).result.ok, true, `seed=${seed} status allowed while busy`);
        await ep.dispatch({ version: 1, requestId: 6, generation: 0, operation: 'activity' });
        assert.equal(msgs.at(-1).result.ok, true, `seed=${seed} activity allowed while busy`);
        release.resolve();
        await inFlight;
        assert.equal(msgs.find(m => m.requestId === 3).result.ok, true, `seed=${seed} first job completes ok`);
      } finally {
        release.resolve();
        ep.dispose();
      }
    }

    // 4. verifyBackup zeroes bytes in Worker finally (success & failure) AND every mutating command clears #backupVerification BEFORE failing
    {
      const vault = new FastFakeVault();
      vault.seedProfile(profileId, PASS_A);
      const msgs = [];
      let req = 0;
      const ep = createVaultWorkerEndpoint(m => msgs.push(clone(m)), {
        createServices: () => ({ vault, backup: new FastFakeBackup(vault) }),
      });
      const send = (op, extra = {}) => ep.dispatch({ version: 1, requestId: ++req, generation: 0, operation: op, ...extra });
      try {
        await send('init', { config: VALID_CONFIG });
        await send('unlock', { profileId, passphrase: PASS_A });

        const verifyNow = async tag => {
          const payload = randomBytes(rng, 24);
          payload[0] = 0x77;
          await send('verifyBackup', { profileId, bytes: payload, passphrase: PASS_A });
          assert.equal(msgs.at(-1).result.ok, true, `seed=${seed} ${tag} verifyBackup ok`);
          const seenBuf = vault.capturedVerifyBytes.at(-1);
          assert.equal(seenBuf.every(b => b === 0), true, `seed=${seed} ${tag} Worker zeroed verifyBackup bytes on success`);
          await send('checkBackupVerification', { profileId });
          assert.ok(msgs.at(-1).result.value.verification !== null, `seed=${seed} ${tag} verification cached`);
        };

        // Every mutating operation listed at worker-endpoint.ts:191-193 clears #backupVerification even when it FAILS!
        const invalidators = [
          { tag: 'failing-saveTermsReview', run: async () => { vault.nextError = 'QUOTA_EXCEEDED'; await send('saveTermsReview', { profileId, source: 'file', bytes: new Uint8Array([1, 2]) }); } },
          { tag: 'failing-deleteTermsReview', run: async () => { await send('deleteTermsReview', { profileId, recordId: '0'.repeat(32) }); } },
          { tag: 'failing-setReviewFavorite', run: async () => { await send('setReviewFavorite', { profileId, recordId: '0'.repeat(32), favorite: true, expectedRevision: 99 }); } },
          { tag: 'failing-commitTradeTemplateChange', run: async () => { await send('commitTradeTemplateChange', { profileId, previewId: '0'.repeat(32), expectedRevision: 0, consent: TEMPLATE_CONSENT }); } },
          {
            tag: 'failing-verifyBackup',
            run: async () => {
              const payload = randomBytes(rng, 16);
              payload[0] = 0x99;
              await send('verifyBackup', { profileId, bytes: payload, passphrase: 'wrong-passphrase-for-zero-check' });
              assert.equal(msgs.at(-1).result.error.code, 'AUTHENTICATION_FAILED');
              const seenBuf = vault.capturedVerifyBytes.at(-1);
              assert.equal(seenBuf.every(b => b === 0), true, `seed=${seed} Worker zeroed verifyBackup bytes on failure`);
            },
          },
        ];
        for (const inv of invalidators) {
          await verifyNow(inv.tag);
          await inv.run();
          assert.equal(msgs.at(-1).result.ok, false, `seed=${seed} ${inv.tag} mutation expected to fail`);
          await send('checkBackupVerification', { profileId });
          assert.equal(msgs.at(-1).result.value.verification, null, `seed=${seed} ${inv.tag}: failed mutation must still invalidate cached backup verification`);
        }
      } finally { ep.dispose(); }
    }

    // 5. Exhaustive BackupError & vault error mapping without secret leakage
    {
      const vault = new FastFakeVault();
      const backup = new FastFakeBackup(vault);
      const msgs = [];
      let req = 0;
      const ep = createVaultWorkerEndpoint(m => msgs.push(clone(m)), {
        createServices: () => ({ vault, backup }),
      });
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
          requireErr(msgs.at(-1).result, dst, `seed=${seed} BackupError(${src})->${dst}`);
        }
        // Arbitrary non-BackupError maps to STORAGE_UNAVAILABLE
        backup.nextError = new Error('SECRET unexpected crash');
        await send('restore', { bytes: new Uint8Array([1]), sourcePassphrase: PASS_A, destinationPassphrase: PASS_B });
        requireErr(msgs.at(-1).result, 'STORAGE_UNAVAILABLE', `seed=${seed} unknown Error->STORAGE_UNAVAILABLE`);
        // Unknown vault error code maps to STORAGE_UNAVAILABLE
        vault.nextError = 'SOME_UNKNOWN_INTERNAL_CODE';
        await send('listProfiles');
        requireErr(msgs.at(-1).result, 'STORAGE_UNAVAILABLE', `seed=${seed} unknown vault code->STORAGE_UNAVAILABLE`);
      } finally { ep.dispose(); }
    }

    // 6. Request timeout aborts job signal, locks vault, and replies TIMEOUT (using mock timers)
    {
      t.mock.timers.enable({ apis: ['setTimeout'] });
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
        createServices: () => ({ vault, backup: new FastFakeBackup(vault) }),
      });
      try {
        await ep.dispatch({ version: 1, requestId: 1, generation: 0, operation: 'init', config: VALID_CONFIG });
        await ep.dispatch({ version: 1, requestId: 2, generation: 0, operation: 'unlock', profileId, passphrase: PASS_A });
        const pending = ep.dispatch({ version: 1, requestId: 3, generation: 0, operation: 'listProfiles' });
        await entered.promise;
        clock += RUNTIME_REQUEST_TIMEOUT_MS;
        t.mock.timers.tick(RUNTIME_REQUEST_TIMEOUT_MS);
        await pending;
        assert.equal(signalAborted, true, `seed=${seed}: request timeout must abort job AbortSignal`);
        assert.ok(vault.lockAllCalls >= 1, `seed=${seed}: request timeout must call vault.lockAll()`);
        requireErr(msgs.at(-1).result, 'TIMEOUT', `seed=${seed}: request timeout replies TIMEOUT`);
      } finally {
        ep.dispose();
        t.mock.timers.reset();
      }
    }
  }
});

test('PBT: VaultWorkerEndpoint saved-review dedup, MAX_SAVED_REVIEWS cap, ID collision, and legacySavedReview invariants', async () => {
  const SEEDS = [0x94040001, 0x94040002];

  for (const seed of SEEDS) {
    const rng = mulberry32(seed);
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
      createServices: () => ({ vault, backup: new FastFakeBackup(vault) }),
    });
    const send = (op, extra = {}) => ep.dispatch({ version: 1, requestId: ++req, generation: 0, operation: op, ...extra });

    try {
      await send('init', { config: VALID_CONFIG });
      await send('unlock', { profileId, passphrase: PASS_A });

      // 1. Seed a non-trade record (journal) whose ID we will intentionally collide with
      const collisionId = 'aa'.repeat(16);
      const row = vault.profiles.get(profileId);
      row.records.set(collisionId, { id: collisionId, kind: 'journal', schemaVersion: 1, payload: 'e30' });

      forceCollisionIdByte = 0xaa;
      const commitsBeforeCollision = vault.commits;
      await send('saveTermsReview', { profileId, source: 'file', bytes: new Uint8Array([10, 20, 30]) });
      requireErr(msgs.at(-1).result, 'CONFLICT', `seed=${seed} ID collision with journal record`);
      assert.equal(vault.commits, commitsBeforeCollision, `seed=${seed} collision must not commit`);
      forceCollisionIdByte = null;

      // 2. Idempotency for same (source, bytes), distinctness for same bytes with different source
      const sharedBytes = randomBytes(rng, 20);
      await send('saveTermsReview', { profileId, source: 'file', bytes: sharedBytes });
      const fileId = requireOk(msgs.at(-1).result, `seed=${seed} save file`).recordId;
      const commitsAfterFile = vault.commits;

      await send('saveTermsReview', { profileId, source: 'file', bytes: new Uint8Array(sharedBytes) });
      const dupId = requireOk(msgs.at(-1).result, `seed=${seed} save file dup`).recordId;
      assert.equal(dupId, fileId, `seed=${seed}: duplicate (file, bytes) returns identical recordId`);
      assert.equal(vault.commits, commitsAfterFile, `seed=${seed}: duplicate save performs zero commits`);

      await send('saveTermsReview', { profileId, source: 'synthetic-sample', bytes: new Uint8Array(sharedBytes) });
      const sampleId = requireOk(msgs.at(-1).result, `seed=${seed} save synthetic-sample same bytes`).recordId;
      assert.notEqual(sampleId, fileId, `seed=${seed}: same bytes with different source ('synthetic-sample' vs 'file') creates distinct record`);
      assert.equal(vault.commits, commitsAfterFile + 1, `seed=${seed}: distinct source commits once`);

      // 3. Fill remaining slots up to MAX_SAVED_REVIEWS (8), verify 9th hits LIMIT_EXCEEDED
      const savedIds = [fileId, sampleId];
      for (let i = 2; i < MAX_SAVED_REVIEWS; i++) {
        await send('saveTermsReview', { profileId, source: i % 2 === 0 ? 'file' : 'synthetic-sample', bytes: new Uint8Array([i + 1, seed & 0xff, i * 7]) });
        savedIds.push(requireOk(msgs.at(-1).result, `seed=${seed} slot ${i}`).recordId);
      }
      assert.equal(savedIds.length, MAX_SAVED_REVIEWS, `seed=${seed} filled exact cap`);
      await send('saveTermsReview', { profileId, source: 'file', bytes: new Uint8Array([99, 98, 97]) });
      requireErr(msgs.at(-1).result, 'LIMIT_EXCEEDED', `seed=${seed} 9th review -> LIMIT_EXCEEDED`);

      // Deleting 1 frees 1 slot; deleting unknown or non-review journal record -> NOT_FOUND
      await send('deleteTermsReview', { profileId, recordId: collisionId });
      requireErr(msgs.at(-1).result, 'NOT_FOUND', `seed=${seed} cannot delete non-review journal record`);
      const removedId = savedIds.pop();
      await send('deleteTermsReview', { profileId, recordId: removedId });
      assert.equal(requireOk(msgs.at(-1).result, `seed=${seed} delete valid`).recordId, removedId);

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
        // wrong schemaVersion for legacy wrapper
        { id: '21'.repeat(16), kind: 'trade', schemaVersion: 2, payload: makeLegacyPayload({ format: 'p2p-offramp/saved-review/v1', bytes: encodeBase64url(legacyTerms) }) },
        // wrong format string
        { id: '22'.repeat(16), kind: 'trade', schemaVersion: 1, payload: makeLegacyPayload({ format: 'p2p-offramp/saved-review/v2', bytes: encodeBase64url(legacyTerms) }) },
        // extra unexpected key
        { id: '23'.repeat(16), kind: 'trade', schemaVersion: 1, payload: makeLegacyPayload({ format: 'p2p-offramp/saved-review/v1', bytes: encodeBase64url(legacyTerms), extra: 1 }) },
        // empty bytes (decodeBase64url minLen=1 rejects)
        { id: '24'.repeat(16), kind: 'trade', schemaVersion: 1, payload: makeLegacyPayload({ format: 'p2p-offramp/saved-review/v1', bytes: '' }) },
        // oversized bytes > MAX_SAVED_REVIEW_BYTES
        { id: '25'.repeat(16), kind: 'trade', schemaVersion: 1, payload: makeLegacyPayload({ format: 'p2p-offramp/saved-review/v1', bytes: encodeBase64url(new Uint8Array(MAX_SAVED_REVIEW_BYTES + 1)) }) },
        // invalid JSON payload
        { id: '26'.repeat(16), kind: 'trade', schemaVersion: 1, payload: encodeBase64url(new TextEncoder().encode('{bad json')) },
      ];
      for (const rec of malformedLegacyCases) row.records.set(rec.id, rec);

      // Plus 2 extra valid canonical trade records beyond MAX_SAVED_REVIEWS (total valid = 7 + 1 legacy + 2 extra = 10 -> 8 returned, 2 overflow + 6 malformed = 8 skipped!)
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
      const listed = requireOk(msgs.at(-1).result, `seed=${seed} listTermsReviews with legacy & malformed`);
      assert.equal(listed.items.length, MAX_SAVED_REVIEWS, `seed=${seed}: listTermsReviews slices at MAX_SAVED_REVIEWS=8`);
      assert.equal(listed.skipped, malformedLegacyCases.length + 2, `seed=${seed}: skipped = malformed (${malformedLegacyCases.length}) + overflow (2)`);
      const legacyItem = listed.items.find(item => item.recordId === legacyValidId);
      assert.ok(legacyItem, `seed=${seed}: valid legacy review decoded and included`);
      assert.equal(legacyItem.source, 'file', `seed=${seed}: legacy review defaults to source='file'`);
      assert.deepEqual(legacyItem.bytes, legacyTerms, `seed=${seed}: legacy review bytes exact`);
      // Non-trade journal record still preserved untouched in storage
      assert.equal(row.records.has(collisionId), true, `seed=${seed}: foreign journal record preserved`);
    } finally { ep.dispose(); }
  }
});

test('PBT: End-to-end real WebCrypto EncryptedVaultService + WorkerEndpoint + AppServices full lifecycle & exception containment', async () => {
  const store = new InMemoryVaultStore();
  const vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
  const backup = new EncryptedBackupService(store);
  const port = new BridgedPort();
  const endpoint = createVaultWorkerEndpoint(msg => port.reply(msg), {
    createServices: () => ({ vault, backup }),
  });
  port.handler = cmd => { void endpoint.dispatch(cmd); };
  port.cleanup = () => endpoint.dispose();

  const services = requireOk(await startAppServices({ createWorker: () => port, lifecycle: false }), 'e2e startAppServices');
  try {
    // 1. Create real encrypted profile
    const created = requireOk(await services.create(PASS_A), 'e2e create');
    assert.equal(created.state, 'unlocked');
    assert.equal(services.profileId, created.profileId);
    const scopeAfterCreate = services.selectionScope();
    assert.equal(scopeAfterCreate, 1);

    // 2. Export -> verifyBackup -> checkBackupVerification
    const exported = requireOk(await services.exportEncrypted(created.profileId), 'e2e exportEncrypted');
    assert.equal(exported.authentication, 'not-checked');
    assert.ok(exported.bytes instanceof Uint8Array && exported.bytes.byteLength > 0);

    const receipt = requireOk(await services.verifyBackup(exported.bytes, PASS_A), 'e2e verifyBackup');
    assert.equal(receipt.profileId, created.profileId);
    assert.equal(receipt.scope, 'complete-profile-v1');

    const checked = requireOk(await services.checkBackupVerification(), 'e2e checkBackupVerification');
    assert.deepEqual(checked.verification, receipt);

    // 3. Save terms review -> invalidates cached backup verification -> favorite -> template preview/commit -> retention -> recovery refs
    const reviewBytes = new Uint8Array([0x7b, 0x22, 0x76, 0x22, 0x3a, 0x31, 0x7d]);
    const saved = requireOk(await services.saveTermsReview('file', reviewBytes), 'e2e saveTermsReview');
    const afterSaveCheck = requireOk(await services.checkBackupVerification(), 'e2e check after save');
    assert.equal(afterSaveCheck.verification, null, 'saving terms review invalidates cached backup verification');

    const listed = requireOk(await services.listTermsReviews(), 'e2e listTermsReviews');
    assert.equal(listed.items.length, 1);
    assert.equal(listed.items[0].recordId, saved.recordId);
    assert.deepEqual(listed.items[0].bytes, reviewBytes);

    const favList = requireOk(await services.listFavoriteReviews(), 'e2e listFavoriteReviews');
    assert.deepEqual(favList.recordIds, []);
    const favSet = requireOk(await services.setReviewFavorite(saved.recordId, true, favList.revision), 'e2e setReviewFavorite');
    assert.equal(favSet.favorite, true);
    assert.equal(favSet.revision, favList.revision + 1);

    const tmplLoaded = requireOk(await services.loadTradeTemplates(), 'e2e loadTradeTemplates');
    const preview = requireOk(await services.previewTradeTemplateChange(tmplLoaded.revision, TEMPLATE_CHANGE), 'e2e previewTradeTemplateChange');
    const committed = requireOk(await services.commitTradeTemplateChange(preview.previewId, tmplLoaded.revision, TEMPLATE_CONSENT), 'e2e commitTradeTemplateChange');
    assert.equal(committed.persisted, true);
    assert.equal(committed.changed, true);

    const retention = requireOk(await services.planRetention(1_770_000_000_000), 'e2e planRetention');
    assert.equal(typeof retention.archiveReviewCount, 'number');

    const refs = requireOk(await services.listRecoveryReferences(0, null), 'e2e listRecoveryReferences');
    assert.equal(refs.authority, 'unverified-offline-reference');
    assert.equal(refs.offset, 0);

    // 4. Restore exported backup into a distinct locked profile without disturbing active selection
    const restored = requireOk(await services.restore(exported.bytes, PASS_A, PASS_B), 'e2e restore');
    assert.notEqual(restored.newProfileId, created.profileId);
    assert.equal(services.profileId, created.profileId, 'restore must not switch active profile');
    assert.equal(services.selectionScope(), scopeAfterCreate, 'restore must not mutate selectionScope');

    // 5. Delete saved review, lock, confirm locked state & zero secret leakage across all non-export messages
    const deleted = requireOk(await services.deleteTermsReview(saved.recordId), 'e2e deleteTermsReview');
    assert.equal(deleted.recordId, saved.recordId);

    const lockedOut = requireOk(await services.lock(), 'e2e lock');
    assert.deepEqual(lockedOut, { state: 'locked' });
    assert.equal(services.profileId, null);
    assert.equal(services.selectionScope(), scopeAfterCreate + 1);

    const nonExportMessages = port.received.filter(m => m.operation !== 'exportEncrypted');
    assert.doesNotMatch(
      JSON.stringify(nonExportMessages),
      /runtime-worker-pbt-passphrase|sessionId|wrappedKey|secretKey/,
      'zero secrets leaked across full e2e Worker protocol transcript',
    );
  } finally {
    await services.dispose();
  }

  // 6. startAppServices exception containment: throwing now() while unlocked closes runtime & returns LOCKED without uncaught rejection
  let blowUp = false;
  const fragilePort = makeMockPort((cmd, p) => {
    if (cmd.operation === 'unlock') {
      p.reply({
        version: 1, requestId: cmd.requestId, generation: cmd.generation, operation: 'unlock',
        kind: 'response',
        result: { ok: true, value: { state: 'unlocked', handle: { id: 'A'.repeat(43), generation: cmd.generation, purpose: 'vault', profileId: cmd.profileId } } },
      });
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
    'fragile startAppServices',
  );
  try {
    requireOk(await fragileServices.unlock('a'.repeat(32), PASS_A), 'fragile unlock to arm idle deadline');
    // Also verify invalid change payload returns INVALID_INPUT without throwing
    requireErr(await fragileServices.previewTradeTemplateChange(0, { kind: 'bad' }), 'INVALID_INPUT', 'invalid template change');
    blowUp = true;
    const statusRes = await fragileServices.status();
    requireErr(statusRes, 'LOCKED', 'throwing clock closes runtime and returns LOCKED without uncaught rejection');
    assert.equal(fragilePort.terminated, 1, 'throwing clock terminally closes Worker');
    assert.deepEqual(fragileServices.current, { state: 'locked' }, 'throwing clock resets snapshot to locked');
  } finally {
    await fragileServices.dispose();
  }
});
