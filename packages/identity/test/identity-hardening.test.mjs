import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { schnorr } from '@noble/curves/secp256k1.js';
import { createLocalNobleIdentityProvider } from '../src/noble-provider.ts';
import { MessagingIdentityService, createIdentityHistoryRetention } from '../src/identity-service.ts';
import { EncryptedVaultService } from '../../storage/src/vault-service.ts';
import { createLocalNobleNostrProvider } from '../../nostr-crypto/index.ts';
import { createDurableTradeChat, encodeMessage } from '../../messaging/index.ts';
import { IdentityError, IDENTITY_PROVIDER_ID } from '../../schemas/index.ts';

const NOBLE_URL = new URL('../src/noble-provider.ts', import.meta.url).href;
const SERVICE_URL = new URL('../src/identity-service.ts', import.meta.url).href;
const VAULT_URL = new URL('../../storage/src/vault-service.ts', import.meta.url).href;
const NOSTR_URL = new URL('../../nostr-crypto/index.ts', import.meta.url).href;
const MSG_URL = new URL('../../messaging/index.ts', import.meta.url).href;
const SCHEMAS_URL = new URL('../../schemas/index.ts', import.meta.url).href;

const PASS = 'identity hardening local test passphrase';
const BINDING = { chain: 'evm', networkId: 'local-evm', deploymentId: 'basic-v1', tradeId: 'cd'.repeat(32) };

class MemStore {
  rows = new Map();
  writes = 0;
  async get(id) { return structuredClone(this.rows.get(id)); }
  async add(row, options) { options?.assertCurrent?.(); this.rows.set(row.profileId, structuredClone(row)); this.writes++; }
  async compareAndSwap(expected, next, options) {
    options?.assertCurrent?.();
    assert.deepEqual(this.rows.get(expected.profileId), expected);
    this.rows.set(next.profileId, structuredClone(next));
    this.writes++;
  }
  subscribeInvalidation() { return () => {}; }
}

function runSubprocess(script) {
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    stdio: 'pipe',
    encoding: 'utf8',
  });
}

test('noble-provider rejects SharedArrayBuffer (including prototype-spoofed SAB), Uint8Array subclasses, Buffer, detached buffers, returns frozen pairs, and resists prototype tampering', async () => {
  const provider = createLocalNobleIdentityProvider();
  const validPair = await provider.generate();
  assert.equal(Object.isFrozen(validPair), true, 'generated pair must be frozen');
  assert.equal(Object.getPrototypeOf(validPair.secretKey), Uint8Array.prototype);
  assert.equal(Object.getPrototypeOf(validPair.secretKey.buffer), ArrayBuffer.prototype);
  const expectedPub = validPair.publicKey;
  assert.equal(await provider.publicKey(validPair.secretKey), expectedPub);

  // SharedArrayBuffer-backed Uint8Array (both normal and Object.setPrototypeOf(sab, ArrayBuffer.prototype) — H3) must be rejected
  const sab = new SharedArrayBuffer(32);
  const sabView = new Uint8Array(sab);
  sabView.set(validPair.secretKey);
  await assert.rejects(() => provider.publicKey(sabView), err => err instanceof IdentityError && err.code === 'INVALID_IDENTITY');

  const spoofedSab = new SharedArrayBuffer(32);
  Object.setPrototypeOf(spoofedSab, ArrayBuffer.prototype);
  const spoofedSabView = new Uint8Array(spoofedSab);
  spoofedSabView.set(validPair.secretKey);
  await assert.rejects(() => provider.publicKey(spoofedSabView), err => err instanceof IdentityError && err.code === 'INVALID_IDENTITY');

  // Uint8Array subclass and Node Buffer must be rejected
  class EvilBytes extends Uint8Array {}
  const sub = new EvilBytes(32);
  sub.set(validPair.secretKey);
  await assert.rejects(() => provider.publicKey(sub), err => err instanceof IdentityError && err.code === 'INVALID_IDENTITY');
  const buf = Buffer.from(validPair.secretKey);
  await assert.rejects(() => provider.publicKey(buf), err => err instanceof IdentityError && err.code === 'INVALID_IDENTITY');

  // Detached ArrayBuffer view must be rejected
  const ab = new ArrayBuffer(32);
  const detached = new Uint8Array(ab);
  detached.set(validPair.secretKey);
  structuredClone(ab, { transfer: [ab] });
  await assert.rejects(() => provider.publicKey(detached), err => err instanceof IdentityError && err.code === 'INVALID_IDENTITY');

  // Other TypedArrays and null must be rejected
  await assert.rejects(() => provider.publicKey(new Int8Array(32).fill(1)), err => err instanceof IdentityError && err.code === 'INVALID_IDENTITY');
  await assert.rejects(() => provider.publicKey(null), err => err instanceof IdentityError && err.code === 'INVALID_IDENTITY');

  validPair.secretKey.fill(0);
  sabView.fill(0);
  spoofedSabView.fill(0);
  sub.fill(0);
  buf.fill(0);

  // Subprocess: hex encoding and validation must resist Array.from, Array.prototype.join, Number.prototype.toString, and Uint8Array[Symbol.iterator] tampering
  runSubprocess(`
    import assert from 'node:assert/strict';
    import { createLocalNobleIdentityProvider } from ${JSON.stringify(NOBLE_URL)};

    const provider = createLocalNobleIdentityProvider();
    const fixedSecret = new Uint8Array(32);
    fixedSecret[31] = 1;
    const expected = await provider.publicKey(fixedSecret);
    assert.match(expected, /^[0-9a-f]{64}$/);

    const origArrayFrom = Array.from;
    const origJoin = Array.prototype.join;
    const origNumToString = Number.prototype.toString;
    const origU8Iter = Uint8Array.prototype[Symbol.iterator];
    try {
      Array.from = () => { throw new Error('POISON Array.from'); };
      Array.prototype.join = () => 'FORGED_HEX';
      Number.prototype.toString = () => 'ff';
      Uint8Array.prototype[Symbol.iterator] = function* () { throw new Error('POISON u8 iter'); };

      assert.equal(await provider.publicKey(fixedSecret), expected);
      const gen = await provider.generate();
      assert.equal(Object.isFrozen(gen), true);
      assert.match(gen.publicKey, /^[0-9a-f]{64}$/);
      assert.equal(await provider.publicKey(gen.secretKey), gen.publicKey);
      gen.secretKey.fill(0);
    } finally {
      Array.from = origArrayFrom;
      Array.prototype.join = origJoin;
      Number.prototype.toString = origNumToString;
      Uint8Array.prototype[Symbol.iterator] = origU8Iter;
    }
  `);
});

test('MessagingIdentityService create() snapshots pair once, isolates deriveCopy from provider mutation (M2), wipes secrets on pair.publicKey failure (H2), and rejects spoofed SAB/null pairs (H3)', async () => {
  const store = new MemStore();
  const vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
  const session = (await vault.create(PASS)).value;
  const real = createLocalNobleIdentityProvider();

  try {
    // 1. Stateful secretKey getter attempting to return keyA during validation and keyB during persistence
    const keyA = schnorr.keygen();
    const keyB = schnorr.keygen();
    const pubA = Buffer.from(keyA.publicKey).toString('hex');
    let reads = 0;
    const hostileGetterProvider = {
      id: IDENTITY_PROVIDER_ID,
      async generate() {
        return {
          get secretKey() {
            reads++;
            return reads <= 4 ? keyA.secretKey : keyB.secretKey;
          },
          publicKey: pubA,
        };
      },
      async publicKey(s) { return real.publicKey(s); },
    };
    const svc1 = new MessagingIdentityService(vault, { provider: hostileGetterProvider, lifecycle: false });
    try {
      const res = await svc1.create(session);
      assert.equal(res.ok, true);
      assert.equal(reads, 1, 'pair.secretKey must be read at most once');
      const unlockedPub = await svc1.publicIdentity(res.value.handle);
      assert.equal(unlockedPub.ok, true);
      assert.equal(unlockedPub.value, pubA);
      assert.equal(keyA.secretKey.every(b => b === 0), true, 'keyA must be wiped');
      svc1.lockAll();
      const re = await svc1.unlock(session, res.value.identityRecordId);
      assert.equal(re.ok, true, 'persisted secret must match publicKey (keyA, not keyB)');
    } finally {
      svc1.dispose();
      keyA.secretKey.fill(0);
      keyB.secretKey.fill(0);
    }

    // 2. Provider mutating BOTH pair.secretKey AND its own `secret` argument inside publicKey(secret) must NOT corrupt persisted secret (M2)
    const store2 = new MemStore();
    const vault2 = new EncryptedVaultService(store2, crypto, { lifecycle: false });
    const session2 = (await vault2.create(PASS)).value;
    const pair2 = schnorr.keygen();
    const pub2 = Buffer.from(pair2.publicKey).toString('hex');
    let argSeen;
    const mutatingProvider = {
      id: IDENTITY_PROVIDER_ID,
      async generate() { return { secretKey: pair2.secretKey, publicKey: pub2 }; },
      async publicKey(secret) {
        argSeen = secret;
        const derived = await real.publicKey(secret);
        pair2.secretKey.fill(0x55);
        secret.fill(0x42);
        return derived;
      },
    };
    const svc2 = new MessagingIdentityService(vault2, { provider: mutatingProvider, lifecycle: false });
    try {
      const created = await svc2.create(session2);
      assert.equal(created.ok, true);
      assert.equal(pair2.secretKey.every(b => b === 0), true, 'provider secretKey must be wiped');
      assert.equal(argSeen.every(b => b === 0), true, 'deriveCopy passed to provider.publicKey must be wiped');
      svc2.lockAll();
      const unlocked = await svc2.unlock(session2, created.value.identityRecordId);
      assert.equal(unlocked.ok, true, 'persisted secret must not be corrupted by provider mutating secret argument');
    } finally {
      svc2.dispose();
      vault2.dispose();
      pair2.secretKey.fill(0);
    }

    // 3. H2: pair.publicKey throwing getter AND non-string pair.publicKey MUST wipe rawSecret and leave zero unwiped copies
    {
      const storeH2 = new MemStore();
      const vaultH2 = new EncryptedVaultService(storeH2, crypto, { lifecycle: false });
      const sessionH2 = (await vaultH2.create(PASS)).value;
      const kpThrow = schnorr.keygen();
      const kpBadPub = schnorr.keygen();
      const svcH2a = new MessagingIdentityService(vaultH2, {
        provider: {
          id: IDENTITY_PROVIDER_ID,
          async generate() {
            return { secretKey: kpThrow.secretKey, get publicKey() { throw new Error('boom'); } };
          },
          publicKey: s => real.publicKey(s),
        },
        lifecycle: false,
      });
      const svcH2b = new MessagingIdentityService(vaultH2, {
        provider: {
          id: IDENTITY_PROVIDER_ID,
          async generate() {
            return { secretKey: kpBadPub.secretKey, publicKey: 12345 };
          },
          publicKey: s => real.publicKey(s),
        },
        lifecycle: false,
      });
      try {
        const ra = await svcH2a.create(sessionH2);
        assert.equal(ra.ok, false);
        assert.equal(ra.error.code, 'INVALID_IDENTITY');
        assert.equal(kpThrow.secretKey.every(b => b === 0), true, 'rawSecret must be wiped when pair.publicKey throws');

        const rb = await svcH2b.create(sessionH2);
        assert.equal(rb.ok, false);
        assert.equal(rb.error.code, 'INVALID_IDENTITY');
        assert.equal(kpBadPub.secretKey.every(b => b === 0), true, 'rawSecret must be wiped when pair.publicKey is non-string');
      } finally {
        svcH2a.dispose();
        svcH2b.dispose();
        vaultH2.dispose();
        kpThrow.secretKey.fill(0);
        kpBadPub.secretKey.fill(0);
      }
    }

    // 4. H3 + H4: null pair, SAB, prototype-spoofed SAB, and throwing-getPrototypeOf Proxy in pair reject with INVALID_IDENTITY
    const badGenerators = [
      async () => null,
      async () => {
        const p = schnorr.keygen();
        const sab = new SharedArrayBuffer(32);
        const view = new Uint8Array(sab);
        view.set(p.secretKey);
        p.secretKey.fill(0);
        return { secretKey: view, publicKey: Buffer.from(p.publicKey).toString('hex') };
      },
      async () => {
        const p = schnorr.keygen();
        const sab = new SharedArrayBuffer(32);
        Object.setPrototypeOf(sab, ArrayBuffer.prototype);
        const view = new Uint8Array(sab);
        view.set(p.secretKey);
        p.secretKey.fill(0);
        return { secretKey: view, publicKey: Buffer.from(p.publicKey).toString('hex') };
      },
      async () => ({
        get secretKey() { throw new Proxy({}, { getPrototypeOf() { throw new Error('SECRET_PROTO'); } }); },
        publicKey: 'aa'.repeat(32),
      }),
    ];
    for (const badGen of badGenerators) {
      const store3 = new MemStore();
      const vault3 = new EncryptedVaultService(store3, crypto, { lifecycle: false });
      const session3 = (await vault3.create(PASS)).value;
      const svc3 = new MessagingIdentityService(vault3, {
        provider: { id: IDENTITY_PROVIDER_ID, generate: badGen, publicKey: s => real.publicKey(s) },
        lifecycle: false,
      });
      try {
        const r = await svc3.create(session3);
        assert.equal(r.ok, false);
        assert.equal(r.error.code, 'INVALID_IDENTITY');
      } finally {
        svc3.dispose();
        vault3.dispose();
      }
    }
  } finally {
    vault.dispose();
  }
});

test('lockAll() and dispose() execute 4-phase cleanup: wipe ALL concurrent jobs and revoke handles BEFORE dispatching abort listeners (M5, M6)', async () => {
  const store = new MemStore();
  const vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
  const s1 = (await vault.create(PASS)).value;
  const s2 = (await vault.create(PASS)).value;
  const s3 = (await vault.create(PASS)).value;
  const real = createLocalNobleIdentityProvider();

  let release1;
  let release2;
  let entered1;
  let entered2;
  const started1 = new Promise(r => { entered1 = r; });
  const started2 = new Promise(r => { entered2 = r; });
  const secretsByProfile = new Map();
  let observedInAbort = null;
  let handle3;

  const origCommit = vault.commit.bind(vault);
  let interceptCommit = false;
  let lease3Disposed = false;
  const wrappedVault = new Proxy(vault, {
    get(target, key) {
      if (key === 'captureSession') {
        return (sess, onInvalidate) => {
          const r = target.captureSession(sess, onInvalidate);
          if (!r.ok || sess.profileId !== s3.profileId) return r;
          const realLease = r.value;
          return {
            ok: true,
            value: {
              current: () => realLease.current(),
              dispose() { lease3Disposed = true; realLease.dispose(); },
            },
          };
        };
      }
      if (key === 'commit') {
        return async (sid, rev, ops, signal) => {
          if (interceptCommit && ops.length > 0) {
            const isFirst = sid === s1.sessionId;
            if (isFirst) {
              signal.addEventListener('abort', () => {
                // Do NOT call svc.lockAll() re-entrantly: directly observe whether phase 1 & phase 2 already finished!
                observedInAbort = {
                  secret1Zero: secretsByProfile.get(s1.profileId).every(b => b === 0),
                  secret2Zero: secretsByProfile.get(s2.profileId).every(b => b === 0),
                  lease3AlreadyDisposed: lease3Disposed,
                };
              });
              entered1();
              await new Promise(r => { release1 = r; });
            } else {
              entered2();
              await new Promise(r => { release2 = r; });
            }
          }
          return origCommit(sid, rev, ops, signal);
        };
      }
      const val = Reflect.get(target, key);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });

  let nextProfile = null;
  const svc = new MessagingIdentityService(wrappedVault, {
    provider: {
      id: IDENTITY_PROVIDER_ID,
      async generate() {
        const pair = await real.generate();
        if (nextProfile) secretsByProfile.set(nextProfile, pair.secretKey);
        return pair;
      },
      publicKey: s => real.publicKey(s),
    },
    lifecycle: false,
  });

  try {
    // Active handle on profile 3
    const created3 = await svc.create(s3);
    assert.equal(created3.ok, true);
    handle3 = created3.value.handle;
    lease3Disposed = false;

    // Two concurrent in-flight create() calls on s1 and s2 stalled in vault.commit
    interceptCommit = true;
    nextProfile = s1.profileId;
    const p1 = svc.create(s1);
    await started1;
    nextProfile = s2.profileId;
    const p2 = svc.create(s2);
    await started2;
    assert.equal(secretsByProfile.get(s1.profileId).some(b => b !== 0), true);
    assert.equal(secretsByProfile.get(s2.profileId).some(b => b !== 0), true);

    svc.lockAll();
    assert.deepEqual(observedInAbort, {
      secret1Zero: true,
      secret2Zero: true,
      lease3AlreadyDisposed: true,
    }, 'all concurrent jobs must be wiped and all handles revoked BEFORE any abort listener runs');

    const pub3AfterLock = await svc.publicIdentity(handle3);
    assert.equal(pub3AfterLock.ok, false);
    assert.equal(pub3AfterLock.error.code, 'LOCKED');

    release1();
    release2();
    assert.equal((await p1).error.code, 'LOCKED');
    assert.equal((await p2).error.code, 'LOCKED');

    // Now test dispose() directly on an active handle + live in-flight job
    interceptCommit = false;
    const h3b = (await svc.unlock(s3, created3.value.identityRecordId)).value;
    interceptCommit = true;
    let enteredD;
    const startedD = new Promise(r => { enteredD = r; });
    entered1 = enteredD;
    nextProfile = s1.profileId;
    const pDispose = svc.create(s1);
    await startedD;
    assert.equal(secretsByProfile.get(s1.profileId).some(b => b !== 0), true);
    svc.dispose();
    assert.equal(secretsByProfile.get(s1.profileId).every(b => b === 0), true, 'dispose() must wipe in-flight secret');
    assert.equal((await svc.publicIdentity(h3b)).error.code, 'LOCKED');
    release1();
    assert.equal((await pDispose).error.code, 'LOCKED');
  } finally {
    release1?.();
    release2?.();
    svc.dispose();
    vault.dispose();
  }
});

test('lifecycle listeners roll back on partial constructor failure, detach after global replacement, handle null window/document (L2), throwing setTimeout (L1), and hostile isTrusted/clock/options', async t => {
  const store = new MemStore();
  const vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
  const session = (await vault.create(PASS)).value;
  const oldWindow = globalThis.window;
  const oldDocument = globalThis.document;
  const oldSetTimeout = globalThis.setTimeout;

  try {
    // 1. Invalid options reject with IdentityError('INVALID_IDENTITY')
    assert.throws(() => new MessagingIdentityService(vault, null), err => err instanceof IdentityError && err.code === 'INVALID_IDENTITY');
    assert.throws(() => new MessagingIdentityService(vault, []), err => err instanceof IdentityError && err.code === 'INVALID_IDENTITY');
    assert.throws(() => new MessagingIdentityService(vault, { now: 'not-a-fn' }), err => err instanceof IdentityError && err.code === 'INVALID_IDENTITY');

    // 2. L2: window === null / document === null disables lifecycle cleanly instead of enabling #lifecycle without listeners
    globalThis.window = null;
    globalThis.document = null;
    const svcNullWin = new MessagingIdentityService(vault, {
      provider: createLocalNobleIdentityProvider(),
      now: () => 1e308, // would fail closed if #lifecycle were erroneously enabled
    });
    const createdNullWin = await svcNullWin.create(session);
    assert.equal(createdNullWin.ok, true);
    assert.equal(createdNullWin.value.state, 'unlocked');
    svcNullWin.dispose();

    // 3. Partial listener registration failure rolls back previously attached window 'pagehide' listener
    const win1 = new EventTarget();
    const doc1 = {
      addEventListener(type) { if (type === 'pointerdown') throw new Error('boom'); },
      removeEventListener() {},
    };
    globalThis.window = win1;
    globalThis.document = doc1;
    assert.throws(() => new MessagingIdentityService(vault, { provider: createLocalNobleIdentityProvider() }));
    assert.equal(getEventListeners(win1, 'pagehide').length, 0, 'pagehide listener must be rolled back if document.addEventListener throws');

    // 4. Replacing or deleting globalThis.window/document before dispose() still removes listeners from the original targets
    const origWin = new EventTarget();
    const origDoc = new EventTarget();
    globalThis.window = origWin;
    globalThis.document = origDoc;
    const svc = new MessagingIdentityService(vault, { provider: createLocalNobleIdentityProvider() });
    assert.equal(getEventListeners(origWin, 'pagehide').length, 1);
    assert.equal(getEventListeners(origDoc, 'keydown').length, 1);
    assert.equal(getEventListeners(origDoc, 'pointerdown').length, 1);

    delete globalThis.window;
    delete globalThis.document;
    assert.doesNotThrow(() => svc.dispose());
    assert.equal(getEventListeners(origWin, 'pagehide').length, 0, 'original window pagehide listener must be detached');
    assert.equal(getEventListeners(origDoc, 'keydown').length, 0, 'original document keydown listener must be detached');
    assert.equal(getEventListeners(origDoc, 'pointerdown').length, 0, 'original document pointerdown listener must be detached');

    // 5. Non-boolean truthy isTrusted=1 and throwing isTrusted getter do NOT renew idle deadline; clock overflow locks immediately
    const win2 = new EventTarget();
    const doc2 = new EventTarget();
    globalThis.window = win2;
    globalThis.document = doc2;
    let clock = 100;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const svc2 = new MessagingIdentityService(vault, { provider: createLocalNobleIdentityProvider(), now: () => clock });
    try {
      const unlocked = await svc2.unlock(session, createdNullWin.value.identityRecordId);
      assert.equal(unlocked.ok, true);
      clock += 299_999;
      t.mock.timers.tick(299_999);
      const fakeTrusted = new Event('keydown');
      Object.defineProperty(fakeTrusted, 'isTrusted', { value: 1 });
      doc2.dispatchEvent(fakeTrusted);
      const throwingTrusted = new Event('pointerdown');
      Object.defineProperty(throwingTrusted, 'isTrusted', { get() { throw new Error('SECRET_EVENT'); } });
      assert.doesNotThrow(() => doc2.dispatchEvent(throwingTrusted));
      clock += 1;
      t.mock.timers.tick(1);
      const expired = await svc2.publicIdentity(unlocked.value);
      assert.equal(expired.ok, false);
      assert.equal(expired.error.code, 'LOCKED', 'truthy non-boolean isTrusted=1 must not extend idle timer');

      // Clock overflow (1e308 where now + 300_000 === now) must fail closed (LOCKED)
      clock = 1e308;
      const unlockedOverflow = await svc2.unlock(session, createdNullWin.value.identityRecordId);
      assert.equal(unlockedOverflow.ok, false);
      assert.equal(unlockedOverflow.error.code, 'LOCKED', 'overflow clock must fail closed');
    } finally {
      svc2.dispose();
      t.mock.timers.reset();
    }

    // 6. L1: If setTimeout throws during trusted activity, fail closed (lockAll) instead of leaving an untimed handle
    const win3 = new EventTarget();
    const doc3 = new EventTarget();
    globalThis.window = win3;
    globalThis.document = doc3;
    let clock3 = 100;
    let failTimer = false;
    globalThis.setTimeout = (...args) => {
      if (failTimer) throw new Error('timer exhaustion');
      return oldSetTimeout(...args);
    };
    const svc3 = new MessagingIdentityService(vault, { provider: createLocalNobleIdentityProvider(), now: () => clock3 });
    try {
      const h = (await svc3.unlock(session, createdNullWin.value.identityRecordId)).value;
      failTimer = true;
      clock3 = 200_000;
      const trusted = new Event('keydown');
      Object.defineProperty(trusted, 'isTrusted', { value: true });
      doc3.dispatchEvent(trusted);
      const afterFail = await svc3.publicIdentity(h);
      assert.equal(afterFail.ok, false);
      assert.equal(afterFail.error.code, 'LOCKED', 'throwing setTimeout on activity must fail closed to LOCKED');
    } finally {
      globalThis.setTimeout = oldSetTimeout;
      svc3.dispose();
    }
  } finally {
    globalThis.setTimeout = oldSetTimeout;
    if (oldWindow === undefined) delete globalThis.window; else globalThis.window = oldWindow;
    if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument;
    vault.dispose();
  }
});

test('hostile boundaries: context snapshot TOCTOU, H4 prototype loops/throwing proxies, M3 single-read records, M4 non-boolean ok & invalid commit revision, and L3 undefined lease.current()', async () => {
  const store = new MemStore();
  const vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
  const session = (await vault.create(PASS)).value;
  const native = createLocalNobleIdentityProvider();
  let secret;
  const identity = new MessagingIdentityService(vault, {
    provider: {
      ...native,
      async generate() {
        const pair = await native.generate();
        secret = new Uint8Array(pair.secretKey);
        return pair;
      },
    },
    lifecycle: false,
  });
  const nostrProvider = createLocalNobleNostrProvider();
  const peer = await nostrProvider.generate();

  try {
    const created = (await identity.create(session)).value;
    const selfPub = (await identity.publicIdentity(created.handle)).value;
    const participants = [selfPub, peer.publicKey];
    const chat = createDurableTradeChat({
      vault, session, provider: nostrProvider, binding: BINDING, participants, selfPublicKey: selfPub, nowMs: () => 100,
    }).value;
    const bytes = encodeMessage({
      format: 'p2p-offramp-message', version: 1, binding: BINDING, termsHash: BINDING.tradeId,
      messageId: '34'.repeat(16), sender: selfPub, recipient: peer.publicKey, kind: 'text', createdAt: 100, body: 'hi',
    }).value;
    await chat.send(bytes, secret);
    bytes.fill(0);
    chat.close();

    const history = createIdentityHistoryRetention(vault);
    try {
      // Hostile contexts (including H4 throwing getPrototypeOf Proxy) fail closed with INVALID_IDENTITY
      const protoPoison = new Proxy({}, { getPrototypeOf() { throw new Error('SECRET'); } });
      for (const badCtx of [
        null,
        undefined,
        protoPoison,
        { binding: BINDING, participants, extra: 1 },
        { binding: BINDING, participants: [selfPub] },
        { get binding() { throw protoPoison; }, participants },
        { binding: BINDING, get participants() { throw new Error('SECRET'); } },
      ]) {
        const r = await history.authenticate(session, created.identityRecordId, badCtx);
        assert.equal(r.ok, false);
        assert.equal(r.error.code, 'INVALID_IDENTITY');
      }
    } finally {
      history.dispose();
    }

    // Mutating context.participants during async vault.read must NOT alter snapshotted participants
    const origRead = vault.read.bind(vault);
    const mutableParticipants = [selfPub, peer.publicKey];
    const mutableContext = { binding: BINDING, participants: mutableParticipants };
    const mutatingVault = new Proxy(vault, {
      get(target, key) {
        if (key === 'read') {
          return async (...args) => {
            mutableParticipants[1] = 'ff'.repeat(32);
            return origRead(...args);
          };
        }
        const v = Reflect.get(target, key);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const history2 = createIdentityHistoryRetention(mutatingVault);
    try {
      const view = await history2.authenticate(session, created.identityRecordId, mutableContext);
      assert.equal(view.ok, true, 'mutating participants during await must not hijack snapshotted context');
      assert.equal(view.value.records.length, 1);
    } finally {
      history2.dispose();
    }

    // H4: Self-referential Proxy getPrototypeOf loop terminates cleanly (bounded depth) with STORAGE_UNAVAILABLE
    {
      let steps = 0;
      const loop = new Proxy({}, {
        getPrototypeOf() {
          steps++;
          if (steps > 100) throw new Error('unbounded loop');
          return loop;
        },
      });
      const svcLoop = new MessagingIdentityService({ captureSession() { throw loop; } }, { lifecycle: false });
      try {
        const r = await svcLoop.create(session);
        assert.equal(r.ok, false);
        assert.equal(r.error.code, 'STORAGE_UNAVAILABLE');
        assert.ok(steps <= 35, `expected bounded prototype hops, got ${steps}`);
      } finally {
        svcLoop.dispose();
      }
    }

    // M3: Hostile record getters, null/undefined read, non-array list, and wrong-kind list entries reject with INVALID_IDENTITY
    {
      let idReads = 0;
      const getterRecord = {
        get id() { idReads++; return created.identityRecordId; },
        kind: 'identity',
        schemaVersion: 1,
        payload: 'e30',
      };
      for (const badReadVal of [undefined, null, 'bad', getterRecord]) {
        const mockReadVault = {
          captureSession: () => ({ ok: true, value: { current: () => session, dispose() {} } }),
          commit: async () => ({ ok: true, value: session.revision }),
          read: async () => ({ ok: true, value: badReadVal }),
          list: async () => ({ ok: true, value: [] }),
        };
        const svcR = new MessagingIdentityService(mockReadVault, { provider: native, lifecycle: false });
        try {
          const r = await svcR.unlock(session, created.identityRecordId);
          assert.equal(r.ok, false);
          assert.equal(r.error.code, 'INVALID_IDENTITY');
        } finally {
          svcR.dispose();
        }
      }
      assert.equal(idReads, 0, 'record own getter must never be invoked');

      for (const badListVal of [null, 'not-array', [{ id: 'aa'.repeat(16), kind: 'trade', schemaVersion: 1, payload: 'e30' }]]) {
        const mockListVault = {
          captureSession: () => ({ ok: true, value: { current: () => session, dispose() {} } }),
          commit: async () => ({ ok: true, value: session.revision }),
          read: async () => ({ ok: true, value: null }),
          list: async () => ({ ok: true, value: badListVal }),
        };
        const svcL = new MessagingIdentityService(mockListVault, { provider: native, lifecycle: false });
        try {
          const r = await svcL.create(session);
          assert.equal(r.ok, false);
          assert.equal(r.error.code, 'INVALID_IDENTITY');
        } finally {
          svcL.dispose();
        }
      }
    }

    // M4: Non-boolean ok: 1 fails closed; vault.commit returning { ok: true, value: undefined } NEVER mints an unlocked handle
    {
      const svcBadOk = new MessagingIdentityService(
        { captureSession: () => ({ ok: 1, value: { current: () => session, dispose() {} } }) },
        { provider: native, lifecycle: false },
      );
      try {
        const r = await svcBadOk.create(session);
        assert.equal(r.ok, false);
        assert.equal(r.error.code, 'STORAGE_UNAVAILABLE');
      } finally {
        svcBadOk.dispose();
      }

      let curRev = 0;
      const badRevVault = {
        captureSession: () => ({ ok: true, value: { current: () => ({ ...session, revision: curRev }), dispose() {} } }),
        commit: async (_sid, _rev, ops) => {
          if (ops.length === 0) return { ok: true, value: curRev };
          curRev = 999; // Concurrent jump while returning undefined revision
          return { ok: true, value: undefined };
        },
        read: async () => ({ ok: true, value: null }),
        list: async () => ({ ok: true, value: [] }),
      };
      const svcBadRev = new MessagingIdentityService(badRevVault, { provider: native, lifecycle: false });
      try {
        const r = await svcBadRev.create(session);
        assert.equal(r.ok, true);
        assert.equal(r.value.state, 'locked', 'invalid commit revision must never mint an unlocked handle');
        assert.equal(r.value.handle, null);
      } finally {
        svcBadRev.dispose();
      }
    }

    // L3: Hostile lease whose current() returns undefined causes #state() to fail closed with LOCKED
    {
      let dropSession = false;
      const undefLeaseVault = {
        captureSession: () => ({
          ok: true,
          value: { current: () => (dropSession ? undefined : session), dispose() {} },
        }),
        commit: async () => ({ ok: true, value: session.revision }),
        read: async () => ({ ok: true, value: null }),
        list: async () => ({ ok: true, value: [] }),
      };
      const svcUndef = new MessagingIdentityService(undefLeaseVault, { provider: native, lifecycle: false });
      try {
        const c = await svcUndef.create(session);
        assert.equal(c.ok, true);
        dropSession = true;
        const pub = await svcUndef.publicIdentity(c.value.handle);
        assert.equal(pub.ok, false);
        assert.equal(pub.error.code, 'LOCKED');
      } finally {
        svcUndef.dispose();
      }
    }
  } finally {
    secret?.fill(0);
    peer.secretKey.fill(0);
    identity.dispose();
    vault.dispose();
  }
});

test('MessagingIdentityService resists prototype tampering (H1 Array.prototype[0], M1 Object.prototype.{handle,revision,provider,lifecycle}, M3/M4 Object.prototype.{ok,kind}, M6 active fill/abort/capture)', () => {
  runSubprocess(`
    import assert from 'node:assert/strict';
    import { MessagingIdentityService, createIdentityHistoryRetention } from ${JSON.stringify(SERVICE_URL)};
    import { createLocalNobleIdentityProvider } from ${JSON.stringify(NOBLE_URL)};
    import { EncryptedVaultService } from ${JSON.stringify(VAULT_URL)};
    import { createLocalNobleNostrProvider } from ${JSON.stringify(NOSTR_URL)};
    import { createDurableTradeChat, encodeMessage } from ${JSON.stringify(MSG_URL)};
    import { IdentityError } from ${JSON.stringify(SCHEMAS_URL)};

    const provider = createLocalNobleIdentityProvider();
    const pre0 = await provider.generate();
    const pre1 = await provider.generate();
    const pre2 = await provider.generate();
    const prePairs = [
      { secretKey: new Uint8Array(pre0.secretKey), publicKey: pre0.publicKey },
      { secretKey: new Uint8Array(pre1.secretKey), publicKey: pre1.publicKey },
      { secretKey: new Uint8Array(pre2.secretKey), publicKey: pre2.publicKey },
    ];
    pre0.secretKey.fill(0); pre1.secretKey.fill(0); pre2.secretKey.fill(0);
    let genIdx = 0;
    let activeLiveSecret = null;
    const eq32 = (a, b) => {
      if (a.length !== 32 || b.length !== 32) return false;
      for (let i = 0; i < 32; i++) if (a[i] !== b[i]) return false;
      return true;
    };
    const isolatedProvider = {
      id: provider.id,
      async generate() {
        const entry = prePairs[genIdx++];
        const s = new Uint8Array(entry.secretKey);
        activeLiveSecret = s;
        return { secretKey: s, publicKey: entry.publicKey };
      },
      async publicKey(secret) {
        for (let i = 0; i < prePairs.length; i++) {
          if (eq32(secret, prePairs[i].secretKey)) return prePairs[i].publicKey;
        }
        throw new Error('unknown key');
      },
    };

    const profileId = 'a'.repeat(32);
    const session = Object.freeze({ sessionId: 's1', profileId, revision: 0 });
    const records = Object.create(null);
    let rev = 0;
    let holdCommit = false;
    let releaseCommit = null;
    let enteredCommit = null;
    let commitStarted = null;
    const realAbortedGet = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted').get;
    let commitSawGenuineAbort = false;
    const mockVault = {
      captureSession() {
        return { ok: true, value: { current: () => ({ sessionId: 's1', profileId, revision: rev }), dispose() {} } };
      },
      async commit(_sid, expectedRev, ops, sig) {
        if (expectedRev !== rev) return { ok: false, error: { code: 'CONFLICT' } };
        if (ops.length > 0 && holdCommit) {
          enteredCommit();
          await new Promise(r => { releaseCommit = r; });
          if (sig && Reflect.apply(realAbortedGet, sig, []) === true) {
            commitSawGenuineAbort = true;
            return { ok: false, error: { code: 'CANCELLED' } };
          }
        }
        if (ops.length > 0) {
          for (let i = 0; i < ops.length; i++) {
            const op = ops[i];
            if (op.op === 'put') records[op.record.id] = { ...op.record };
          }
          rev++;
        }
        return { ok: true, value: rev };
      },
      async read(_sid, id) {
        return { ok: true, value: Object.hasOwn(records, id) ? { ...records[id] } : null };
      },
      async list(_sid, kind) {
        const out = [];
        let idx = 0;
        for (const k of Object.keys(records)) {
          if (records[k].kind === kind) {
            Object.defineProperty(out, idx++, { value: { ...records[k] }, writable: true, enumerable: true, configurable: true });
          }
        }
        return { ok: true, value: out };
      },
    };

    // Part A: H1 Array.prototype[0] setter + M1/M3/M4 Object.prototype pollution + M6 non-tautological fill/abort/capture tampering
    const origMapGet = Map.prototype.get;
    const origMapSet = Map.prototype.set;
    const origMapDel = Map.prototype.delete;
    const origMapValues = Map.prototype.values;
    const origSetAdd = Set.prototype.add;
    const origSetDel = Set.prototype.delete;
    const origSetClear = Set.prototype.clear;
    const origSetIter = Set.prototype[Symbol.iterator];
    const origArrayFrom = Array.from;
    const origArrayJoin = Array.prototype.join;
    const origArrayMap = Array.prototype.map;
    const origNumToString = Number.prototype.toString;
    const origPadStart = String.prototype.padStart;
    const origToLower = String.prototype.toLowerCase;
    const origAbortSignalAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted');
    const origAbortCtrlAbort = AbortController.prototype.abort;
    const origAbortCtrlSignal = Object.getOwnPropertyDescriptor(AbortController.prototype, 'signal');
    const origU8Fill = Uint8Array.prototype.fill;
    const oldWin = globalThis.window;
    const oldDoc = globalThis.document;

    let arrSetterHits = 0;
    let handleSetterHits = 0;
    let svc = null;
    let svcNoProvider = null;

    try {
      const ac = new AbortController();
      const acSignal = ac.signal;
      globalThis.window = new EventTarget();
      globalThis.document = new EventTarget();

      // Pollute Object.prototype BEFORE constructing services (M1, M3, M4)
      Object.defineProperty(Array.prototype, '0', {
        set() { arrSetterHits++; },
        get() { return undefined; },
        configurable: true,
      });
      Object.defineProperty(Object.prototype, 'handle', {
        set() { handleSetterHits++; },
        get() { return undefined; },
        configurable: true,
      });
      Object.defineProperty(Object.prototype, 'revision', { value: 999, configurable: true, writable: true });
      Object.defineProperty(Object.prototype, 'provider', { value: isolatedProvider, configurable: true, writable: true });
      Object.defineProperty(Object.prototype, 'lifecycle', { value: false, configurable: true, writable: true });
      Object.defineProperty(Object.prototype, 'once', { value: false, configurable: true, writable: true });
      Object.defineProperty(Object.prototype, 'capture', { value: false, configurable: true, writable: true });

      // M1: Default service without explicit provider must STILL fail with UNSUPPORTED_PROVIDER despite Object.prototype.provider!
      svcNoProvider = new MessagingIdentityService(mockVault);
      const noProvRes = await svcNoProvider.create(session);
      assert.equal(noProvRes.ok, false);
      assert.equal(noProvRes.error.code, 'UNSUPPORTED_PROVIDER');
      svcNoProvider.dispose();

      // M1 + M6: Service with lifecycle: true registers listeners with null-proto CAPTURE_OPTIONS even under Object.prototype.lifecycle=false/capture=false
      svc = new MessagingIdentityService(mockVault, { provider: isolatedProvider, lifecycle: true, now: () => 100 });

      // M3: Incomplete record missing own kind/schemaVersion fails even under Object.prototype.kind/schemaVersion
      Object.defineProperty(Object.prototype, 'kind', { value: 'identity', configurable: true, writable: true });
      Object.defineProperty(Object.prototype, 'schemaVersion', { value: 1, configurable: true, writable: true });
      const incompleteVault = {
        captureSession: () => ({ ok: true, value: { current: () => session, dispose() {} } }),
        commit: async () => ({ ok: true, value: 0 }),
        read: async () => ({ ok: true, value: { id: 'aa'.repeat(16), payload: 'e30' } }),
      };
      const svcInc = new MessagingIdentityService(incompleteVault, { provider: isolatedProvider, lifecycle: false });
      const incRes = await svcInc.unlock(session, 'aa'.repeat(16));
      assert.equal(incRes.ok, false);
      assert.equal(incRes.error.code, 'INVALID_IDENTITY');
      svcInc.dispose();
      delete Object.prototype.kind;
      delete Object.prototype.schemaVersion;

      // M4: Empty {} vault response fails even under Object.prototype.ok=true
      Object.defineProperty(Object.prototype, 'ok', { value: true, configurable: true, writable: true });
      const emptyVault = { captureSession: () => ({}) };
      const svcEmpty = new MessagingIdentityService(emptyVault, { provider: isolatedProvider, lifecycle: false });
      const emptyRes = await svcEmpty.create(session);
      assert.equal(emptyRes.ok, false);
      assert.equal(emptyRes.error.code, 'STORAGE_UNAVAILABLE');
      svcEmpty.dispose();
      delete Object.prototype.ok;

      // Poison Map/Set/Array/String/Number/Abort/IdentityError/Uint8Array.prototype.fill BEFORE active operations!
      Map.prototype.get = () => { throw new Error('POISON Map.get'); };
      Map.prototype.set = () => { throw new Error('POISON Map.set'); };
      Map.prototype.delete = () => { throw new Error('POISON Map.delete'); };
      Map.prototype.values = () => { throw new Error('POISON Map.values'); };
      Set.prototype.add = () => { throw new Error('POISON Set.add'); };
      Set.prototype.delete = () => { throw new Error('POISON Set.delete'); };
      Set.prototype.clear = () => { throw new Error('POISON Set.clear'); };
      Set.prototype[Symbol.iterator] = () => { throw new Error('POISON Set.iter'); };
      Array.from = () => { throw new Error('POISON Array.from'); };
      Array.prototype.join = () => 'POISON';
      Array.prototype.map = () => { throw new Error('POISON Array.map'); };
      Number.prototype.toString = () => 'zz';
      String.prototype.padStart = () => '00';
      String.prototype.toLowerCase = () => 'POISON';
      Object.defineProperty(IdentityError, Symbol.hasInstance, {
        value() { throw new Error('POISON IdentityError hasInstance'); },
        configurable: true,
        writable: true,
      });
      Object.defineProperty(AbortSignal.prototype, 'aborted', { get() { return true; }, configurable: true });
      AbortController.prototype.abort = () => { throw new Error('POISON abort'); };
      Object.defineProperty(AbortController.prototype, 'signal', { get() { throw new Error('POISON signal'); }, configurable: true });

      const created0 = await svc.create(session, acSignal);
      assert.equal(created0.ok, true);
      assert.match(created0.value.identityRecordId, /^[0-9a-f]{32}$/);
      assert.equal(activeLiveSecret.every(b => b === 0), true, 'create() finally must wipe secret');

      // Exercise the live lifecycle keydown listener registered under Object.prototype.capture=false
      const trustedKey = new Event('keydown');
      Object.defineProperty(trustedKey, 'isTrusted', { value: true });
      assert.doesNotThrow(() => globalThis.document.dispatchEvent(trustedKey));

      const pubRes = await svc.publicIdentity(created0.value.handle);
      assert.equal(pubRes.ok, true);
      assert.match(pubRes.value, /^[0-9a-f]{64}$/);

      svc.lockAll();
      const lockedPub = await svc.publicIdentity(created0.value.handle);
      assert.equal(lockedPub.ok, false);
      assert.equal(lockedPub.error.code, 'LOCKED');
      assert.equal(lockedPub.error.messageKey, 'identity.error.locked');

      const reUnlocked = await svc.unlock(session, created0.value.identityRecordId, acSignal);
      assert.equal(reUnlocked.ok, true);

      const retRes = await svc.retire(reUnlocked.value);
      assert.equal(retRes.ok, true);

      // M6 + H1: Stall a LIVE in-flight create() job, poison Uint8Array.prototype.fill while secret is live, then lockAll()!
      holdCommit = true;
      commitStarted = new Promise(r => { enteredCommit = r; });
      const pendingCreate = svc.create(session, acSignal);
      await commitStarted;
      const inFlightSecret = activeLiveSecret;
      assert.equal(inFlightSecret.some(b => b !== 0), true, 'secret must be non-zero while in-flight');
      Uint8Array.prototype.fill = () => { throw new Error('POISON fill'); };
      assert.doesNotThrow(() => svc.lockAll());
      assert.equal(inFlightSecret.every(b => b === 0), true, 'lockAll() must wipe live in-flight secret despite poisoned fill, abort, and Array.prototype[0]');
      releaseCommit();
      const abortedCreate = await pendingCreate;
      assert.equal(commitSawGenuineAbort, true, 'lockAll() must genuinely abort internal job signal despite poisoned AbortController.prototype.abort');
      assert.equal(abortedCreate.ok, false);
      assert.equal(abortedCreate.error.code, 'LOCKED');

      assert.equal(arrSetterHits, 0, 'Array.prototype[0] setter must NEVER be invoked (H1)');
      assert.equal(handleSetterHits, 0, 'Object.prototype.handle setter must NEVER be invoked (M1)');
      assert.doesNotThrow(() => svc.dispose());
    } finally {
      releaseCommit?.();
      Map.prototype.get = origMapGet;
      Map.prototype.set = origMapSet;
      Map.prototype.delete = origMapDel;
      Map.prototype.values = origMapValues;
      Set.prototype.add = origSetAdd;
      Set.prototype.delete = origSetDel;
      Set.prototype.clear = origSetClear;
      Set.prototype[Symbol.iterator] = origSetIter;
      Array.from = origArrayFrom;
      Array.prototype.join = origArrayJoin;
      Array.prototype.map = origArrayMap;
      Number.prototype.toString = origNumToString;
      String.prototype.padStart = origPadStart;
      String.prototype.toLowerCase = origToLower;
      delete IdentityError[Symbol.hasInstance];
      Object.defineProperty(AbortSignal.prototype, 'aborted', origAbortSignalAborted);
      AbortController.prototype.abort = origAbortCtrlAbort;
      Object.defineProperty(AbortController.prototype, 'signal', origAbortCtrlSignal);
      Uint8Array.prototype.fill = origU8Fill;
      delete Array.prototype['0'];
      delete Object.prototype.handle;
      delete Object.prototype.revision;
      delete Object.prototype.provider;
      delete Object.prototype.lifecycle;
      delete Object.prototype.once;
      delete Object.prototype.capture;
      delete Object.prototype.kind;
      delete Object.prototype.schemaVersion;
      delete Object.prototype.ok;
      if (oldWin === undefined) delete globalThis.window; else globalThis.window = oldWin;
      if (oldDoc === undefined) delete globalThis.document; else globalThis.document = oldDoc;
      for (const p of prePairs) p.secretKey.fill(0);
    }

    // Part B: authenticateHistoryDependencies resists Array.prototype.map and Array.prototype[0] tampering
    const PASS = 'subprocess history tampering passphrase';
    const BINDING = { chain: 'evm', networkId: 'local-evm', deploymentId: 'basic-v1', tradeId: 'ef'.repeat(32) };
    class Store {
      rows = new Map();
      async get(id) { return structuredClone(this.rows.get(id)); }
      async add(row, opts) { opts?.assertCurrent?.(); this.rows.set(row.profileId, structuredClone(row)); }
      async compareAndSwap(e, n, opts) { opts?.assertCurrent?.(); this.rows.set(n.profileId, structuredClone(n)); }
      subscribeInvalidation() { return () => {}; }
    }
    const store = new Store();
    const vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
    const vSession = (await vault.create(PASS)).value;
    let capturedSecret;
    const svc2 = new MessagingIdentityService(vault, {
      provider: {
        id: provider.id,
        async generate() { const p = await provider.generate(); capturedSecret = new Uint8Array(p.secretKey); return p; },
        publicKey: s => provider.publicKey(s),
      },
      lifecycle: false,
    });
    const c = (await svc2.create(vSession)).value;
    const selfPub = (await svc2.publicIdentity(c.handle)).value;
    const nostr = createLocalNobleNostrProvider();
    const peer = await nostr.generate();
    const chat = createDurableTradeChat({
      vault, session: vSession, provider: nostr, binding: BINDING, participants: [selfPub, peer.publicKey], selfPublicKey: selfPub, nowMs: () => 200,
    }).value;
    const msg = encodeMessage({
      format: 'p2p-offramp-message', version: 1, binding: BINDING, termsHash: BINDING.tradeId,
      messageId: '56'.repeat(16), sender: selfPub, recipient: peer.publicKey, kind: 'text', createdAt: 200, body: 'ok',
    }).value;
    await chat.send(msg, capturedSecret);
    msg.fill(0);
    chat.close();

    const history = createIdentityHistoryRetention(vault);
    const origMap2 = Array.prototype.map;
    try {
      Array.prototype.map = function (...args) {
        if (Array.isArray(this) && this.length > 0 && this[0] && typeof this[0] === 'object' && 'message' in this[0] && 'receivedSequence' in this[0]) {
          throw new Error('POISON identity-service Array.map');
        }
        return Reflect.apply(origMap2, this, args);
      };
      const view = await history.authenticate(vSession, c.identityRecordId, { binding: BINDING, participants: [selfPub, peer.publicKey] });
      assert.equal(view.ok, true);
      assert.equal(view.value.records.length, 1);
    } finally {
      Array.prototype.map = origMap2;
      history.dispose();
      svc2.dispose();
      capturedSecret?.fill(0);
      peer.secretKey.fill(0);
      vault.dispose();
    }
  `);
});
