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

test('noble-provider rejects SharedArrayBuffer, Uint8Array subclasses, Buffer, detached buffers, and returns frozen pairs; resists prototype tampering', async () => {
  const provider = createLocalNobleIdentityProvider();
  const validPair = await provider.generate();
  assert.equal(Object.isFrozen(validPair), true, 'generated pair must be frozen');
  assert.equal(Object.getPrototypeOf(validPair.secretKey), Uint8Array.prototype);
  assert.equal(Object.getPrototypeOf(validPair.secretKey.buffer), ArrayBuffer.prototype);
  const expectedPub = validPair.publicKey;
  assert.equal(await provider.publicKey(validPair.secretKey), expectedPub);

  // SharedArrayBuffer-backed Uint8Array must be rejected
  const sab = new SharedArrayBuffer(32);
  const sabView = new Uint8Array(sab);
  sabView.set(validPair.secretKey);
  await assert.rejects(() => provider.publicKey(sabView), err => err instanceof IdentityError && err.code === 'INVALID_IDENTITY');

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

  // Other TypedArrays and plain objects must be rejected
  await assert.rejects(() => provider.publicKey(new Int8Array(32).fill(1)), err => err instanceof IdentityError && err.code === 'INVALID_IDENTITY');
  await assert.rejects(() => provider.publicKey(null), err => err instanceof IdentityError && err.code === 'INVALID_IDENTITY');

  validPair.secretKey.fill(0);
  sabView.fill(0);
  sub.fill(0);
  buf.fill(0);

  // Subprocess: hex encoding and validation must resist Array.from/join/toString/padStart/Symbol.hasInstance/iterator tampering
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

test('MessagingIdentityService create() snapshots pair.secretKey/publicKey once and prevents TOCTOU key swap, SharedArrayBuffer, or null pair', async () => {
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
      // Either strictly rejects getter or reads exactly once (never reads keyB) and persists keyA matching pubA!
      if (res.ok) {
        assert.equal(reads, 1, 'pair.secretKey must be read at most once');
        const unlockedPub = await svc1.publicIdentity(res.value.handle);
        assert.equal(unlockedPub.ok, true);
        assert.equal(unlockedPub.value, pubA);
        assert.equal(keyA.secretKey.every(b => b === 0), true, 'keyA must be wiped');
        // Must also be unlockable with matching keyA (not swapped keyB)
        svc1.lockAll();
        const re = await svc1.unlock(session, res.value.identityRecordId);
        assert.equal(re.ok, true, 'persisted secret must match publicKey (keyA, not keyB)');
      } else {
        assert.equal(res.error.code, 'INVALID_IDENTITY');
      }
    } finally {
      svc1.dispose();
      keyA.secretKey.fill(0);
      keyB.secretKey.fill(0);
    }

    // 2. Provider mutating its own pair.secretKey during provider.publicKey() must NOT corrupt persisted secret
    const store2 = new MemStore();
    const vault2 = new EncryptedVaultService(store2, crypto, { lifecycle: false });
    const session2 = (await vault2.create(PASS)).value;
    const pair2 = schnorr.keygen();
    const pub2 = Buffer.from(pair2.publicKey).toString('hex');
    const mutatingProvider = {
      id: IDENTITY_PROVIDER_ID,
      async generate() { return { secretKey: pair2.secretKey, publicKey: pub2 }; },
      async publicKey(secret) {
        const derived = await real.publicKey(secret);
        // Hostile provider mutates its own pair2.secretKey after deriving publicKey!
        pair2.secretKey.fill(0x55);
        return derived;
      },
    };
    const svc2 = new MessagingIdentityService(vault2, { provider: mutatingProvider, lifecycle: false });
    try {
      const created = await svc2.create(session2);
      assert.equal(created.ok, true);
      assert.equal(pair2.secretKey.every(b => b === 0), true, 'provider secretKey must be wiped');
      svc2.lockAll();
      // Unlocking derives publicKey from persisted secret and verifies it matches pub2
      const unlocked = await svc2.unlock(session2, created.value.identityRecordId);
      assert.equal(unlocked.ok, true, 'persisted secret must not be corrupted by provider mutating pair.secretKey');
    } finally {
      svc2.dispose();
      vault2.dispose();
      pair2.secretKey.fill(0);
    }

    // 3. null pair and SharedArrayBuffer secretKey reject cleanly with INVALID_IDENTITY (never STORAGE_UNAVAILABLE)
    for (const badGen of [
      async () => null,
      async () => {
        const p = schnorr.keygen();
        const sab = new SharedArrayBuffer(32);
        const view = new Uint8Array(sab);
        view.set(p.secretKey);
        p.secretKey.fill(0);
        return { secretKey: view, publicKey: Buffer.from(p.publicKey).toString('hex') };
      },
    ]) {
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

test('lockAll() and dispose() survive throwing abort listeners, wipe secrets before firing abort, and revoke remaining handles', async () => {
  const store = new MemStore();
  const vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
  const s1 = (await vault.create(PASS)).value;
  const s2 = (await vault.create(PASS)).value;
  const real = createLocalNobleIdentityProvider();

  let releaseCommit;
  let commitEntered;
  const commitStarted = new Promise(r => { commitEntered = r; });
  let seenSecret;
  let secretWasZeroWhenAbortFired = false;

  const origCommit = vault.commit.bind(vault);
  let interceptCommit = false;
  const wrappedVault = new Proxy(vault, {
    get(target, key) {
      if (key === 'commit') {
        return async (sid, rev, ops, signal) => {
          if (interceptCommit && ops.length > 0) {
            signal.addEventListener('abort', () => {
              secretWasZeroWhenAbortFired = seenSecret.every(b => b === 0);
              // Re-entrant lockAll() during abort dispatch must not disrupt wipe or handle revocation.
              svc.lockAll();
            });
            commitEntered();
            await new Promise(r => { releaseCommit = r; });
          }
          return origCommit(sid, rev, ops, signal);
        };
      }
      const val = Reflect.get(target, key);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });

  const svc = new MessagingIdentityService(wrappedVault, {
    provider: {
      id: IDENTITY_PROVIDER_ID,
      async generate() {
        const pair = await real.generate();
        seenSecret = pair.secretKey;
        return pair;
      },
      publicKey: s => real.publicKey(s),
    },
    lifecycle: false,
  });

  try {
    // Create an active handle on profile 2 first
    const created2 = await svc.create(s2);
    assert.equal(created2.ok, true);
    const handle2 = created2.value.handle;

    // Now start create on profile 1, stalling inside vault.commit where a throwing abort listener is attached
    interceptCommit = true;
    const pending1 = svc.create(s1);
    await commitStarted;
    assert.equal(seenSecret.some(b => b !== 0), true);

    // lockAll() must NOT throw despite the throwing abort listener, must wipe seenSecret BEFORE abort fires, AND must revoke handle2!
    assert.doesNotThrow(() => svc.lockAll());
    assert.equal(seenSecret.every(b => b === 0), true, 'secret must be wiped even when abort listener throws');
    assert.equal(secretWasZeroWhenAbortFired, true, 'secret must be wiped BEFORE abort event dispatches to external listeners');
    const pub2AfterLock = await svc.publicIdentity(handle2);
    assert.equal(pub2AfterLock.ok, false);
    assert.equal(pub2AfterLock.error.code, 'LOCKED', 'handle2 must still be revoked despite throwing abort listener');

    releaseCommit();
    const res1 = await pending1;
    assert.equal(res1.ok, false);
    assert.equal(res1.error.code, 'LOCKED');
  } finally {
    releaseCommit?.();
    svc.dispose();
    vault.dispose();
  }
});

test('lifecycle listeners roll back on partial constructor failure, detach from original window/document after global replacement, reject hostile isTrusted/clock overflow/options', async t => {
  const store = new MemStore();
  const vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
  const session = (await vault.create(PASS)).value;
  const oldWindow = globalThis.window;
  const oldDocument = globalThis.document;

  try {
    // 1. Invalid options reject with IdentityError('INVALID_IDENTITY')
    assert.throws(() => new MessagingIdentityService(vault, null), err => err instanceof IdentityError && err.code === 'INVALID_IDENTITY');
    assert.throws(() => new MessagingIdentityService(vault, { now: 'not-a-fn' }), err => err instanceof IdentityError && err.code === 'INVALID_IDENTITY');

    // 2. Partial listener registration failure rolls back previously attached window 'pagehide' listener
    const win1 = new EventTarget();
    const doc1 = {
      addEventListener(type) {
        if (type === 'pointerdown') throw new Error('boom');
      },
      removeEventListener() {},
    };
    globalThis.window = win1;
    globalThis.document = doc1;
    assert.throws(() => new MessagingIdentityService(vault, { provider: createLocalNobleIdentityProvider() }));
    assert.equal(getEventListeners(win1, 'pagehide').length, 0, 'pagehide listener must be rolled back if document.addEventListener throws');

    // 3. Replacing or deleting globalThis.window/document before dispose() still removes listeners from the original targets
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

    // 4. Non-boolean truthy isTrusted=1 and throwing isTrusted getter do NOT renew idle deadline; clock overflow locks immediately
    const win2 = new EventTarget();
    const doc2 = new EventTarget();
    globalThis.window = win2;
    globalThis.document = doc2;
    let clock = 100;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const svc2 = new MessagingIdentityService(vault, { provider: createLocalNobleIdentityProvider(), now: () => clock });
    try {
      const created = await svc2.create(session);
      assert.equal(created.ok, true);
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
      const expired = await svc2.publicIdentity(created.value.handle);
      assert.equal(expired.ok, false);
      assert.equal(expired.error.code, 'LOCKED', 'truthy non-boolean isTrusted=1 must not extend idle timer');

      // Clock overflow (1e308 where now + 300_000 === now) must fail closed (LOCKED)
      clock = 1e308;
      const unlockedOverflow = await svc2.unlock(session, created.value.identityRecordId);
      assert.equal(unlockedOverflow.ok, false);
      assert.equal(unlockedOverflow.error.code, 'LOCKED', 'overflow clock must fail closed');
    } finally {
      svc2.dispose();
      t.mock.timers.reset();
    }
  } finally {
    if (oldWindow === undefined) delete globalThis.window; else globalThis.window = oldWindow;
    if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument;
    vault.dispose();
  }
});

test('authenticateHistoryDependencies snapshots context before await, rejects hostile context/records, and fromVault refuses non-boolean ok', async () => {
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
      // Hostile contexts must fail closed with INVALID_IDENTITY (not STORAGE_UNAVAILABLE)
      for (const badCtx of [
        null,
        undefined,
        { binding: BINDING, participants, extra: 1 },
        { binding: BINDING, participants: [selfPub] },
        { get binding() { throw new Error('SECRET'); }, participants },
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
            mutableParticipants[1] = 'ff'.repeat(32); // Mutate after authenticate() started!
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

    // Hostile vault returning non-boolean truthy ok: 1 or null record/list fails closed
    const badVault = {
      captureSession: () => ({ ok: 1, value: { current: () => session, dispose() {} } }),
    };
    const svcBad = new MessagingIdentityService(badVault, { provider: native, lifecycle: false });
    try {
      const r = await svcBad.create(session);
      assert.equal(r.ok, false);
      assert.equal(r.error.code, 'STORAGE_UNAVAILABLE');
    } finally {
      svcBad.dispose();
    }
  } finally {
    secret?.fill(0);
    peer.secretKey.fill(0);
    identity.dispose();
    vault.dispose();
  }
});

test('MessagingIdentityService resists prototype tampering across Map/Set/Array/String/Number/Uint8Array/AbortSignal/Object.prototype', () => {
  runSubprocess(`
    import assert from 'node:assert/strict';
    import { MessagingIdentityService, createIdentityHistoryRetention } from ${JSON.stringify(SERVICE_URL)};
    import { createLocalNobleIdentityProvider } from ${JSON.stringify(NOBLE_URL)};
    import { EncryptedVaultService } from ${JSON.stringify(VAULT_URL)};
    import { createLocalNobleNostrProvider } from ${JSON.stringify(NOSTR_URL)};
    import { createDurableTradeChat, encodeMessage } from ${JSON.stringify(MSG_URL)};
    import { IdentityError } from ${JSON.stringify(SCHEMAS_URL)};

    // Part A: Full MessagingIdentityService lifecycle under heavy prototype tampering (isolated closure-backed vault)
    const profileId = 'a'.repeat(32);
    const session = Object.freeze({ sessionId: 's1', profileId, revision: 0 });
    const records = Object.create(null);
    let rev = 0;
    const mockVault = {
      captureSession(_s, _onRevoke) {
        return { ok: true, value: { current: () => ({ sessionId: 's1', profileId, revision: rev }), dispose() {} } };
      },
      async commit(_sid, expectedRev, ops) {
        if (expectedRev !== rev) return { ok: false, error: { code: 'CONFLICT' } };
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
        for (const k of Object.keys(records)) {
          if (records[k].kind === kind) out[out.length] = { ...records[k] };
        }
        return { ok: true, value: out };
      },
    };

    const provider = createLocalNobleIdentityProvider();
    const pre0 = await provider.generate();
    const pre1 = await provider.generate();
    const prePairs = [
      { secretKey: new Uint8Array(pre0.secretKey), publicKey: pre0.publicKey },
      { secretKey: new Uint8Array(pre1.secretKey), publicKey: pre1.publicKey },
    ];
    pre0.secretKey.fill(0);
    pre1.secretKey.fill(0);
    let genIdx = 0;
    const eq32 = (a, b) => {
      if (a.length !== 32 || b.length !== 32) return false;
      for (let i = 0; i < 32; i++) if (a[i] !== b[i]) return false;
      return true;
    };
    const isolatedProvider = {
      id: provider.id,
      async generate() {
        const entry = prePairs[genIdx++];
        return { secretKey: new Uint8Array(entry.secretKey), publicKey: entry.publicKey };
      },
      async publicKey(secret) {
        for (let i = 0; i < prePairs.length; i++) {
          if (eq32(secret, prePairs[i].secretKey)) return prePairs[i].publicKey;
        }
        throw new Error('unknown key');
      },
    };
    const svc = new MessagingIdentityService(mockVault, { provider: isolatedProvider, lifecycle: false });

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

    try {
      const ac = new AbortController();
      const acSignal = ac.signal;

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
      Object.defineProperty(Object.prototype, 'once', { value: false, configurable: true, writable: true });
      Object.defineProperty(Object.prototype, 'capture', { value: true, configurable: true, writable: true });

      const created0 = await svc.create(session, acSignal);
      assert.equal(created0.ok, true);
      assert.match(created0.value.identityRecordId, /^[0-9a-f]{32}$/);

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

      const created1 = await svc.create(session, acSignal);
      assert.equal(created1.ok, true);
      assert.match(created1.value.identityRecordId, /^[0-9a-f]{32}$/);

      // Wipe works even if Uint8Array.prototype.fill is tampered
      Uint8Array.prototype.fill = () => { throw new Error('POISON fill'); };
      assert.doesNotThrow(() => svc.lockAll());
      assert.doesNotThrow(() => svc.dispose());
    } finally {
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
      delete Object.prototype.once;
      delete Object.prototype.capture;
    }

    // Part B: authenticateHistoryDependencies resists Array.prototype.map tampering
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
