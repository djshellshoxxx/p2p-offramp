import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { claimRecoverySlot } from '../src/recovery-slot.ts';
import {
  createEnvelope,
  openEnvelope,
  decryptRevision,
  encryptRevision,
  disposeMaterial,
  VaultCryptoError,
} from '../src/vault-crypto.ts';
import { VaultStorageError } from '../src/idb-vault-store.ts';
import {
  EncryptedVaultService,
  RetentionService,
  JournalNativeRetentionAuthority,
  RETENTION_REVIEW_AGE_MS,
  MAX_RETENTION_DELETES,
} from '../index.ts';
import {
  encodeSavedReviewPayload,
  encodeIntentPayload,
  MAX_REVISION,
  MAX_ENCRYPTIONS_PER_HANDLE,
} from '../../schemas/index.ts';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = (rng, list) => list[Math.floor(rng() * list.length)];
const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1));
const HEX = '0123456789abcdef';

function randHex(rng, length) {
  let out = '';
  for (let i = 0; i < length; i++) out += HEX[Math.floor(rng() * 16)];
  return out;
}

function flipBase64urlByte(value, index = 0) {
  const bytes = Buffer.from(value, 'base64url');
  bytes[index % bytes.length] ^= 1;
  return bytes.toString('base64url');
}

function makeRecordId(n) {
  return n.toString(16).padStart(32, '0');
}

function makeSeededFastKdfProvider(seed, stats = { deriveCalls: 0 }) {
  const rng = mulberry32(seed);
  return {
    getRandomValues(bytes) {
      for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(rng() * 256);
      return bytes;
    },
    subtle: new Proxy(webcrypto.subtle, {
      get(target, key) {
        if (key === 'deriveKey') {
          return async (algorithm, baseKey, derivedKeyType, extractable, keyUsages) => {
            stats.deriveCalls++;
            assert.equal(algorithm.name, 'PBKDF2', `seed=0x${seed.toString(16)} tag=kdf-params name`);
            assert.equal(algorithm.hash, 'SHA-256', `seed=0x${seed.toString(16)} tag=kdf-params hash`);
            assert.equal(algorithm.iterations, 600000, `seed=0x${seed.toString(16)} tag=kdf-params iterations`);
            assert.equal(algorithm.salt.byteLength, 32, `seed=0x${seed.toString(16)} tag=kdf-params saltLen`);
            assert.equal(extractable, false, `seed=0x${seed.toString(16)} tag=kdf-params non-extractable`);
            return target.deriveKey({ ...algorithm, iterations: 1 }, baseKey, derivedKeyType, extractable, keyUsages);
          };
        }
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }),
  };
}

function makeSnapshot(rng, overrides = {}) {
  const count = overrides.recordCount ?? randInt(rng, 0, 5);
  let records = overrides.records;
  if (!records) {
    const seen = new Set();
    records = [];
    while (records.length < count) {
      const id = randHex(rng, 32);
      if (seen.has(id)) continue;
      seen.add(id);
      records.push({
        id,
        kind: pick(rng, ['identity', 'preference', 'trade', 'chat', 'journal']),
        schemaVersion: 1,
        payload: Buffer.from(`payload-${records.length}-${randHex(rng, randInt(rng, 2, 24))}`).toString('base64url'),
      });
    }
    records.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  return {
    format: 'p2p-offramp-private-records',
    version: 1,
    profileId: overrides.profileId ?? randHex(rng, 32),
    keyId: overrides.keyId ?? randHex(rng, 32),
    revision: overrides.revision ?? 0,
    records,
  };
}

function makeSavedRecord(idNum) {
  return {
    id: makeRecordId(idNum),
    kind: 'trade',
    schemaVersion: 1,
    payload: encodeSavedReviewPayload('file', new TextEncoder().encode(`private-terms-${idNum}`)),
  };
}

function makeOpaqueRecord(idNum, kind = 'trade', schemaVersion = 1) {
  return {
    id: makeRecordId(idNum),
    kind,
    schemaVersion,
    payload: Buffer.from(`opaque-secret-${idNum}`).toString('base64url'),
  };
}

function makeChatRecord(idNum, conversationId, seq, receivedAt = 0, schemaVersion = 1) {
  return {
    id: makeRecordId(idNum),
    kind: 'chat',
    schemaVersion,
    payload: Buffer.from(
      JSON.stringify({
        format: 'p2p-offramp-chat-history',
        version: 1,
        conversationId,
        receivedSequence: seq,
        receivedAt,
        wrap: {},
      }),
    ).toString('base64url'),
  };
}

function makeJournalRecord(idNum, { state = 'finalized', updatedAt = 0, chain = 'evm' } = {}) {
  const intentId = Buffer.alloc(32, (idNum % 251) + 1).toString('base64url');
  const intent = {
    version: 1,
    intentId,
    binding: {
      chain,
      networkId: chain === 'evm' ? 'evm:1' : 'solana:localnet',
      deploymentId: 'escrow-v1',
      tradeId: `trade-${idNum}`,
    },
    account: chain === 'evm' ? `0x${'12'.repeat(20)}` : '11111111111111111111111111111111',
    action: 'fund',
    state,
    walletGeneration: 0,
    expectedEscrowState: 'absent',
    preparedRequest: '{"to":"escrow","value":"1"}',
    submission:
      chain === 'evm'
        ? {
            chain: 'evm',
            hash: state === 'prepared' ? null : `0x${'23'.repeat(32)}`,
            nonce: state === 'prepared' ? null : '0',
          }
        : {
            chain: 'solana',
            signature: state === 'prepared' ? null : '1'.repeat(64),
            blockhash: '1'.repeat(44),
            lastValidBlockHeight: '100',
          },
    replacementOf: null,
    createdAt: 0,
    updatedAt,
  };
  return {
    record: {
      id: makeRecordId(idNum),
      kind: 'journal',
      schemaVersion: 1,
      payload: encodeIntentPayload(intent),
    },
    intent,
  };
}

class MemoryVaultStore {
  rows = new Map();
  writes = 0;
  beforeWrite = undefined;
  afterWrite = undefined;
  async get(profileId) {
    return structuredClone(this.rows.get(profileId));
  }
  async add(row, options) {
    options?.assertCurrent?.();
    this.rows.set(row.profileId, structuredClone(row));
    this.writes++;
  }
  async compareAndSwap(expected, next, options) {
    await this.beforeWrite?.();
    options?.assertCurrent?.();
    if (options?.signal?.aborted) throw new VaultStorageError('CANCELLED');
    if (JSON.stringify(this.rows.get(expected.profileId)) !== JSON.stringify(expected)) {
      throw new VaultStorageError('CONFLICT');
    }
    this.rows.set(next.profileId, structuredClone(next));
    this.writes++;
    this.afterWrite?.();
  }
  subscribeInvalidation() {
    return () => {};
  }
}

function makeConsent(plan, overrides = {}) {
  return {
    version: 1,
    expectedRevision: plan.revision,
    consentRevision: plan.revision,
    reviewed: true,
    logicalOnly: true,
    backupAndRemoteLimitsAcknowledged: true,
    ...overrides,
  };
}

test('PBT: claimRecoverySlot maintains strict mutual exclusion, token-bound release, and stale-release immunity across multi-seed interleavings', () => {
  const seeds = [0x51070001, 0x51070002, 0x51070003, 0x51070004, 0x51070005, 0x51070006];
  let claimsSucceeded = 0;
  let claimsRefused = 0;
  let staleCallsWhileHeld = 0;

  for (const seed of seeds) {
    const rng = mulberry32(seed);
    let currentRelease = null;
    const staleReleases = [];
    try {
      for (let step = 0; step < 150; step++) {
        const ctx = `seed=0x${seed.toString(16)} tag=recovery-slot step=${step}`;
        const op = rng();
        if (op < 0.45) {
          const release = claimRecoverySlot();
          if (currentRelease === null) {
            assert.equal(typeof release, 'function', `${ctx} claim when free`);
            currentRelease = release;
            claimsSucceeded++;
          } else {
            assert.equal(release, undefined, `${ctx} mutual exclusion while held`);
            claimsRefused++;
          }
        } else if (op < 0.75) {
          if (currentRelease !== null) {
            const rel = currentRelease;
            currentRelease = null;
            rel();
            // Double release is idempotent and cannot interfere later.
            rel();
            staleReleases.push(rel);
          }
        } else if (staleReleases.length > 0) {
          const stale = pick(rng, staleReleases);
          stale();
          if (currentRelease !== null) {
            // Stale release MUST NOT free the current holder's slot.
            assert.equal(claimRecoverySlot(), undefined, `${ctx} stale release ignored while held`);
            staleCallsWhileHeld++;
          }
        }
      }
    } finally {
      currentRelease?.();
    }
  }

  // Final sanity: slot is free after cleanup.
  const finalRelease = claimRecoverySlot();
  assert.equal(typeof finalRelease, 'function', 'tag=recovery-slot final slot free');
  finalRelease();

  assert.ok(claimsSucceeded >= 120, `tag=recovery-slot-cov claimsSucceeded=${claimsSucceeded}`);
  assert.ok(claimsRefused >= 120, `tag=recovery-slot-cov claimsRefused=${claimsRefused}`);
  assert.ok(staleCallsWhileHeld >= 40, `tag=recovery-slot-cov staleWhileHeld=${staleCallsWhileHeld}`);
});

test('PBT: vault-crypto enforces real Web Crypto KDF/zeroization, multi-revision AAD binding, tamper refusal, attempt cap, and handle disposal', async () => {
  // Part A: Real unmodified Web Crypto (full 600,000 PBKDF2-SHA256 iterations) + secret buffer zeroization.
  const rngReal = mulberry32(0x5a010001);
  for (let i = 0; i < 1; i++) {
    const ctx = `seed=0x5a010001 tag=vault-real-webcrypto iter=${i}`;
    const snap0 = makeSnapshot(rngReal, { revision: 0 });
    const pass = `passphrase-${i}-${randHex(rngReal, 12)}`;
    const captured = [];
    const spyingProvider = {
      getRandomValues: webcrypto.getRandomValues.bind(webcrypto),
      subtle: new Proxy(webcrypto.subtle, {
        get(target, key) {
          const value = Reflect.get(target, key);
          if (typeof value !== 'function') return value;
          return async (...args) => {
            if (key === 'importKey' && args[0] === 'raw') captured.push(args[1]);
            if (key === 'encrypt') captured.push(args[2]);
            return value.apply(target, args);
          };
        },
      }),
    };

    const created = await createEnvelope(snap0, pass, spyingProvider);
    assert.equal(Object.isFrozen(created.material), true, `${ctx} handle frozen`);
    assert.equal(Object.hasOwn(created.material, 'key'), false, `${ctx} handle opaque`);
    assert.equal(created.envelope.wrappedKey.iterations, 600000, `${ctx} 600k iterations`);
    assert.equal(captured.length, 4, `${ctx} captured 4 secret buffers`);
    for (const buf of captured) {
      const view = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      assert.equal(view.every(b => b === 0), true, `${ctx} secret buffer zeroed`);
    }

    const opened = await openEnvelope(created.envelope, pass, webcrypto);
    assert.deepEqual(opened.snapshot, snap0, `${ctx} real openEnvelope roundtrip`);

    const snap1 = makeSnapshot(rngReal, { profileId: snap0.profileId, keyId: snap0.keyId, revision: 1 });
    const env1 = await encryptRevision(opened.material, snap1, 0);
    const dec1 = await decryptRevision(opened.material, env1);
    assert.deepEqual(dec1, snap1, `${ctx} real decryptRevision roundtrip`);
    const reopened1 = await openEnvelope(env1, pass, webcrypto);
    assert.deepEqual(reopened1.snapshot, snap1, `${ctx} real openEnvelope rev1`);

    disposeMaterial(created.material);
    disposeMaterial(opened.material);
    disposeMaterial(reopened1.material);
  }

  // Part B: Multi-seed fast-KDF campaign verifying AAD, tamper, revision chain, cross-handle isolation, and disposal.
  const seeds = [0x5a020001, 0x5a020002, 0x5a020003, 0x5a020004];
  const kdfStats = { deriveCalls: 0 };

  for (const seed of seeds) {
    const rng = mulberry32(seed);
    const provider = makeSeededFastKdfProvider(seed ^ 0x55aa, kdfStats);
    for (let trial = 0; trial < 8; trial++) {
      const ctx = `seed=0x${seed.toString(16)} tag=vault-chain trial=${trial}`;
      const pass = `vault-pass-${seed}-${trial}-${randHex(rng, 8)}`;
      const snap0 = makeSnapshot(rng, { revision: 0 });

      // Non-zero revision on createEnvelope refused with ValidationError (INVALID_INPUT).
      await assert.rejects(
        () => createEnvelope({ ...snap0, revision: 1 }, pass, provider),
        err => err?.code === 'INVALID_INPUT',
        `${ctx} create rev!=0 refused`,
      );

      const created = await createEnvelope(snap0, pass, provider);
      const opened = await openEnvelope(created.envelope, pass, provider);
      assert.deepEqual(opened.snapshot, snap0, `${ctx} open rev0`);

      // Wrong passphrase always produces AUTHENTICATION_FAILED with exact fixed message.
      await assert.rejects(
        () => openEnvelope(created.envelope, `${pass}-wrong`, provider),
        err => err instanceof VaultCryptoError && err.code === 'AUTHENTICATION_FAILED' && err.message === 'Vault authentication failed.',
        `${ctx} wrong passphrase`,
      );

      // Random chain of revisions 1..5.
      const envelopes = [created.envelope];
      const snapshots = [snap0];
      let prevRev = 0;
      for (let rev = 1; rev <= 5; rev++) {
        const nextSnap = makeSnapshot(rng, { profileId: snap0.profileId, keyId: snap0.keyId, revision: rev });
        const env = await encryptRevision(opened.material, nextSnap, prevRev);
        assert.deepEqual(env.wrappedKey, created.envelope.wrappedKey, `${ctx} rev${rev} wrappedKey preserved`);
        assert.notEqual(env.snapshot.nonce, envelopes[envelopes.length - 1].snapshot.nonce, `${ctx} rev${rev} fresh nonce`);
        assert.deepEqual(await decryptRevision(opened.material, env), nextSnap, `${ctx} rev${rev} decryptRevision`);
        envelopes.push(env);
        snapshots.push(nextSnap);
        prevRev = rev;
      }

      // Every revision in the chain decrypts cleanly with the handle, and tampering any AAD/ciphertext field fails AUTHENTICATION_FAILED.
      const targetIdx = randInt(rng, 0, envelopes.length - 1);
      const targetEnv = envelopes[targetIdx];
      assert.deepEqual(await decryptRevision(opened.material, targetEnv), snapshots[targetIdx], `${ctx} historical rev decrypt`);

      const tampers = [
        e => { e.revision = e.revision + 1; },
        e => { e.profileId = flipHexPrefix(e.profileId); },
        e => { e.keyId = flipHexPrefix(e.keyId); },
        e => { e.wrappedKey.salt = flipBase64urlByte(e.wrappedKey.salt); },
        e => { e.wrappedKey.nonce = flipBase64urlByte(e.wrappedKey.nonce); },
        e => { e.wrappedKey.ciphertext = flipBase64urlByte(e.wrappedKey.ciphertext); },
        e => { e.snapshot.nonce = flipBase64urlByte(e.snapshot.nonce); },
        e => { e.snapshot.ciphertext = flipBase64urlByte(e.snapshot.ciphertext, randInt(rng, 0, 100)); },
      ];
      for (let ti = 0; ti < tampers.length; ti++) {
        const mutated = structuredClone(targetEnv);
        tampers[ti](mutated);
        await assert.rejects(
          () => openEnvelope(mutated, pass, provider),
          err => err instanceof VaultCryptoError && err.code === 'AUTHENTICATION_FAILED',
          `${ctx} open tamper=${ti}`,
        );
        await assert.rejects(
          () => decryptRevision(opened.material, mutated),
          err => err instanceof VaultCryptoError && err.code === 'AUTHENTICATION_FAILED',
          `${ctx} decrypt tamper=${ti}`,
        );
      }

      // Cross-envelope wrappedKey isolation: a second createEnvelope with same profileId/keyId/passphrase has distinct wrappedKey & DEK.
      const other = await createEnvelope(snap0, pass, provider);
      await assert.rejects(
        () => decryptRevision(opened.material, other.envelope),
        err => err instanceof VaultCryptoError && err.code === 'AUTHENTICATION_FAILED',
        `${ctx} cross-wrappedKey refused`,
      );
      disposeMaterial(other.material);

      // Invalid expectedRevision / nonsequential revision / wrong binding refused with INVALID_INPUT (not REKEY_REQUIRED).
      const validNext = makeSnapshot(rng, { profileId: snap0.profileId, keyId: snap0.keyId, revision: 6 });
      for (const badExpected of [-1, 1.5, Number.NaN, '5', Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
        await assert.rejects(
          () => encryptRevision(opened.material, validNext, badExpected),
          err => err?.code === 'INVALID_INPUT',
          `${ctx} badExpected=${String(badExpected)}`,
        );
      }
      await assert.rejects(
        () => encryptRevision(opened.material, { ...validNext, revision: 7 }, 5),
        err => err?.code === 'INVALID_INPUT',
        `${ctx} nonsequential rev`,
      );
      await assert.rejects(
        () => encryptRevision(opened.material, { ...validNext, profileId: flipHexPrefix(snap0.profileId) }, 5),
        err => err?.code === 'INVALID_INPUT',
        `${ctx} mismatched profileId`,
      );
      await assert.rejects(
        () => encryptRevision(opened.material, { ...validNext, keyId: flipHexPrefix(snap0.keyId) }, 5),
        err => err?.code === 'INVALID_INPUT',
        `${ctx} mismatched keyId`,
      );

      // MAX_REVISION triggers REKEY_REQUIRED.
      await assert.rejects(
        () => encryptRevision(opened.material, { ...validNext, revision: MAX_REVISION + 1 }, MAX_REVISION),
        err => err instanceof VaultCryptoError && err.code === 'REKEY_REQUIRED',
        `${ctx} MAX_REVISION rekey`,
      );

      // Forged shallow clone and disposed handle both refuse LOCKED.
      await assert.rejects(
        () => encryptRevision({ ...opened.material }, validNext, 5),
        err => err instanceof VaultCryptoError && err.code === 'LOCKED',
        `${ctx} forged handle encrypt`,
      );
      await assert.rejects(
        () => decryptRevision({ ...opened.material }, targetEnv),
        err => err instanceof VaultCryptoError && err.code === 'LOCKED',
        `${ctx} forged handle decrypt`,
      );

      disposeMaterial(created.material);
      disposeMaterial(opened.material);
      disposeMaterial(opened.material); // idempotent
      await assert.rejects(
        () => encryptRevision(opened.material, validNext, 5),
        err => err instanceof VaultCryptoError && err.code === 'LOCKED',
        `${ctx} disposed encrypt`,
      );
      await assert.rejects(
        () => decryptRevision(opened.material, targetEnv),
        err => err instanceof VaultCryptoError && err.code === 'LOCKED',
        `${ctx} disposed decrypt`,
      );
    }
  }

  // Exact MAX_ENCRYPTIONS_PER_HANDLE boundaries:
  // 1) createEnvelope consumes 1 attempt (allows 4095 more encryptRevision calls, 4096th -> REKEY_REQUIRED).
  // 2) openEnvelope starts at 0 attempts (allows 4096 encryptRevision calls, 4097th -> REKEY_REQUIRED).
  const ctxCap = 'seed=0x5a0200ff tag=vault-attempt-cap';
  const capProvider = makeSeededFastKdfProvider(0x5a0200ff, kdfStats);
  const capSnap0 = makeSnapshot(mulberry32(0x5a0200ff), { revision: 0, recordCount: 0 });
  const capCreated = await createEnvelope(capSnap0, 'cap-passphrase-1234', capProvider);
  const capNext = { ...capSnap0, revision: 1 };
  for (let i = 0; i < MAX_ENCRYPTIONS_PER_HANDLE - 1; i++) {
    await encryptRevision(capCreated.material, capNext, 0);
  }
  await assert.rejects(
    () => encryptRevision(capCreated.material, capNext, 0),
    err => err instanceof VaultCryptoError && err.code === 'REKEY_REQUIRED',
    `${ctxCap} createEnvelope 4096th attempt requires rekey`,
  );
  disposeMaterial(capCreated.material);

  const capOpened = await openEnvelope(capCreated.envelope, 'cap-passphrase-1234', capProvider);
  for (let i = 0; i < MAX_ENCRYPTIONS_PER_HANDLE; i++) {
    await encryptRevision(capOpened.material, capNext, 0);
  }
  await assert.rejects(
    () => encryptRevision(capOpened.material, capNext, 0),
    err => err instanceof VaultCryptoError && err.code === 'REKEY_REQUIRED',
    `${ctxCap} openEnvelope 4097th attempt requires rekey`,
  );
  disposeMaterial(capOpened.material);

  // In-flight disposeMaterial during suspended subtle.encrypt MUST reject LOCKED and zero plaintext buffers (vault-crypto.ts:171-172).
  {
    const ctxInflight = 'seed=0x5a0200fe tag=vault-inflight-dispose';
    const baseProv = makeSeededFastKdfProvider(0x5a0200fe, kdfStats);
    let enteredResolve;
    let releaseEncrypt;
    const entered = new Promise(r => { enteredResolve = r; });
    const release = new Promise(r => { releaseEncrypt = r; });
    let armed = false;
    const capturedPlain = [];
    const gatedProvider = {
      getRandomValues: baseProv.getRandomValues.bind(baseProv),
      subtle: new Proxy(baseProv.subtle, {
        get(target, key) {
          if (key === 'encrypt') {
            return async (...args) => {
              if (armed) {
                capturedPlain.push(args[2]);
                const out = await target.encrypt(...args);
                enteredResolve();
                await release;
                return out;
              }
              return target.encrypt(...args);
            };
          }
          const val = Reflect.get(target, key);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      }),
    };
    const c = await createEnvelope(capSnap0, 'inflight-pass-1234', gatedProvider);
    armed = true;
    const pending = encryptRevision(c.material, capNext, 0);
    await entered;
    disposeMaterial(c.material);
    releaseEncrypt();
    await assert.rejects(
      pending,
      err => err instanceof VaultCryptoError && err.code === 'LOCKED',
      `${ctxInflight} in-flight disposal suppresses result`,
    );
    assert.equal(capturedPlain.length, 1, `${ctxInflight} captured plaintext`);
    const view = new Uint8Array(capturedPlain[0].buffer, capturedPlain[0].byteOffset, capturedPlain[0].byteLength);
    assert.equal(view.every(b => b === 0), true, `${ctxInflight} plaintext zeroed after in-flight disposal`);
  }

  // Provider faults (UNSUPPORTED_ENVIRONMENT): requireProvider, throwing getRandomValues, NotSupportedError in open/decrypt,
  // and throwing subtle.encrypt still exhausting per-handle attempt budget + zeroing plaintext.
  {
    const ctxFault = 'seed=0x5a0200fd tag=vault-provider-faults';
    for (const badProv of [null, {}, { getRandomValues() {}, subtle: null }, { getRandomValues() {}, subtle: {} }]) {
      await assert.rejects(
        () => createEnvelope(capSnap0, 'fault-pass-1234', badProv),
        err => err instanceof VaultCryptoError && err.code === 'UNSUPPORTED_ENVIRONMENT',
        `${ctxFault} createEnvelope requireProvider`,
      );
      await assert.rejects(
        () => openEnvelope(capCreated.envelope, 'cap-passphrase-1234', badProv),
        err => err instanceof VaultCryptoError && err.code === 'UNSUPPORTED_ENVIRONMENT',
        `${ctxFault} openEnvelope requireProvider`,
      );
    }

    const badRngProv = {
      getRandomValues() { throw new Error('SECRET_RNG_FAIL'); },
      subtle: webcrypto.subtle,
    };
    await assert.rejects(
      () => createEnvelope(capSnap0, 'fault-pass-1234', badRngProv),
      err => err instanceof VaultCryptoError && err.code === 'UNSUPPORTED_ENVIRONMENT' && !err.message.includes('SECRET_RNG_FAIL'),
      `${ctxFault} getRandomValues throw`,
    );

    // NotSupportedError maps to UNSUPPORTED_ENVIRONMENT (NOT AUTHENTICATION_FAILED) in both openEnvelope and decryptRevision.
    const notSupportedOpenProv = {
      getRandomValues: capProvider.getRandomValues.bind(capProvider),
      subtle: new Proxy(capProvider.subtle, {
        get(target, key) {
          if (key === 'deriveKey') {
            return async () => { throw new DOMException('SECRET_NOT_SUPPORTED', 'NotSupportedError'); };
          }
          const val = Reflect.get(target, key);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      }),
    };
    await assert.rejects(
      () => openEnvelope(capCreated.envelope, 'cap-passphrase-1234', notSupportedOpenProv),
      err => err instanceof VaultCryptoError && err.code === 'UNSUPPORTED_ENVIRONMENT' && !err.message.includes('SECRET_NOT_SUPPORTED'),
      `${ctxFault} openEnvelope NotSupportedError`,
    );

    let failDecryptWithNotSupported = false;
    const notSupportedDecryptProv = {
      getRandomValues: capProvider.getRandomValues.bind(capProvider),
      subtle: new Proxy(capProvider.subtle, {
        get(target, key) {
          if (key === 'decrypt' && failDecryptWithNotSupported) {
            return async () => { throw new DOMException('SECRET_DEC_NOT_SUPPORTED', 'NotSupportedError'); };
          }
          const val = Reflect.get(target, key);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      }),
    };
    const openedForNs = await openEnvelope(capCreated.envelope, 'cap-passphrase-1234', notSupportedDecryptProv);
    failDecryptWithNotSupported = true;
    await assert.rejects(
      () => decryptRevision(openedForNs.material, capCreated.envelope),
      err => err instanceof VaultCryptoError && err.code === 'UNSUPPORTED_ENVIRONMENT' && !err.message.includes('SECRET_DEC_NOT_SUPPORTED'),
      `${ctxFault} decryptRevision NotSupportedError`,
    );
    disposeMaterial(openedForNs.material);

    // Throwing subtle.encrypt still consumes per-handle attempt budget and zeroes captured plaintext.
    let failEncryptCalls = 0;
    const failedPlainBuffers = [];
    const failEncProv = {
      getRandomValues: capProvider.getRandomValues.bind(capProvider),
      subtle: new Proxy(capProvider.subtle, {
        get(target, key) {
          if (key === 'encrypt') {
            return async (...args) => {
              failEncryptCalls++;
              if (failEncryptCalls <= 3) failedPlainBuffers.push(args[2]);
              throw new Error('SECRET_ENCRYPT_FAIL');
            };
          }
          const val = Reflect.get(target, key);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      }),
    };
    const openedFailEnc = await openEnvelope(capCreated.envelope, 'cap-passphrase-1234', failEncProv);
    for (let i = 0; i < MAX_ENCRYPTIONS_PER_HANDLE; i++) {
      await assert.rejects(
        () => encryptRevision(openedFailEnc.material, capNext, 0),
        err => err instanceof VaultCryptoError && err.code === 'UNSUPPORTED_ENVIRONMENT' && !err.message.includes('SECRET_ENCRYPT_FAIL'),
        `${ctxFault} failed encrypt attempt ${i}`,
      );
    }
    await assert.rejects(
      () => encryptRevision(openedFailEnc.material, capNext, 0),
      err => err instanceof VaultCryptoError && err.code === 'REKEY_REQUIRED',
      `${ctxFault} failed encrypts exhaust attempt budget`,
    );
    assert.equal(failEncryptCalls, MAX_ENCRYPTIONS_PER_HANDLE, `${ctxFault} exact 4096 encrypt calls before REKEY_REQUIRED`);
    assert.equal(failedPlainBuffers.length, 3, `${ctxFault} captured failed plaintext buffers`);
    for (const buf of failedPlainBuffers) {
      const view = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      assert.equal(view.every(b => b === 0), true, `${ctxFault} failed encrypt plaintext zeroed`);
    }
    disposeMaterial(openedFailEnc.material);
  }

  assert.ok(kdfStats.deriveCalls >= 60, `tag=vault-cov deriveCalls=${kdfStats.deriveCalls}`);
});

function flipHexPrefix(hex) {
  return (hex[0] === 'a' ? 'b' : 'a') + hex.slice(1);
}

test('PBT: RetentionService multi-seed stateful model enforces read-only planning, chat 1..N completeness, atomic consent deletion, exact 256 limit, and concurrency/abort safety', async t => {
  const seeds = [0x5e710001, 0x5e710002, 0x5e710003, 0x5e710004, 0x5e710005, 0x5e710006];
  const stats = {
    puts: 0,
    plans: 0,
    validReviews: 0,
    invalidReviews: 0,
    deletes: 0,
    stalePlanConflicts: 0,
    driftConflicts: 0,
    revokedBeforeWrite: 0,
  };

  for (const seed of seeds) {
    const rng = mulberry32(seed);
    const provider = makeSeededFastKdfProvider(seed ^ 0x1357);
    const store = new MemoryVaultStore();
    const vault = new EncryptedVaultService(store, provider, { lifecycle: false });
    const created = await vault.create(`retention-pass-${seed}`);
    assert.equal(created.ok, true, `seed=0x${seed.toString(16)} tag=ret-setup create`);
    let session = created.value;

    let authorityMode = 'valid-all';
    let authorityLive = true;
    let authorityCalls = 0;
    let authorityDisposed = 0;
    let customIds = null;

    const authority = {
      async reviewNative(scope) {
        authorityCalls++;
        let safeRecordIds;
        if (customIds !== null) {
          safeRecordIds = customIds;
        } else if (authorityMode === 'valid-nonchat') {
          safeRecordIds = scope.candidates.filter(c => c.purpose !== 'chat-history').map(c => c.record.id);
        } else {
          // Pick all valid non-chat candidates plus all complete 1..N conversations (only if zero unclassifiable chat records exist).
          const hasUnclassifiableChat =
            scope.records.filter(r => r.kind === 'chat').length !==
            scope.candidates.filter(c => c.purpose === 'chat-history').length;
          const byConv = new Map();
          for (const c of scope.candidates) {
            if (c.conversationId !== null) {
              const arr = byConv.get(c.conversationId) ?? [];
              arr.push(c);
              byConv.set(c.conversationId, arr);
            }
          }
          safeRecordIds = scope.candidates.filter(c => c.purpose !== 'chat-history').map(c => c.record.id);
          if (!hasUnclassifiableChat) {
            for (const group of byConv.values()) {
              const seqs = group.map(c => c.receivedSequence).sort((a, b) => a - b);
              if (seqs.every((s, idx) => s === idx + 1)) {
                for (const c of group) safeRecordIds.push(c.record.id);
              }
            }
          }
        }
        const liveNow = authorityLive;
        return {
          scope,
          safeRecordIds,
          current: () => authorityLive && liveNow,
          dispose() {
            authorityDisposed++;
          },
        };
      },
    };

    const service = new RetentionService(vault, session, authority);
    t.after(() => {
      service.dispose();
      vault.dispose();
    });

    // Independent model tracking vault records & classification metadata.
    // Model entry: { id, record, kindTag, reviewTimestamp, conversationId, seq, isCandidate, isChat }
    const modelRecords = new Map();
    let nextId = 1;
    const convA = 'a'.repeat(64);
    const convB = 'b'.repeat(64);
    const convNextSeq = { [convA]: 1, [convB]: 1 };
    const activePlans = []; // { plan, revision, selectedIds }

    const commitRecords = async entries => {
      const ops = entries.map(e => ({ op: 'put', record: e.record }));
      const res = await vault.commit(session.sessionId, session.revision, ops);
      assert.equal(res.ok, true, `seed=0x${seed.toString(16)} tag=ret-commit`);
      session = { ...session, revision: res.value };
      for (const e of entries) modelRecords.set(e.record.id, e);
      stats.puts += entries.length;
    };

    // Seed initial mixed records so early steps have rich state.
    const initEntries = [
      { record: makeSavedRecord(nextId++), reviewTimestamp: null, conversationId: null, seq: null, isCandidate: true },
      { record: makeJournalRecord(nextId++, { state: 'finalized', updatedAt: 1000 }).record, reviewTimestamp: 1000, conversationId: null, seq: null, isCandidate: true },
      { record: makeJournalRecord(nextId++, { state: 'pending', updatedAt: 500 }).record, reviewTimestamp: null, conversationId: null, seq: null, isCandidate: false },
      { record: makeOpaqueRecord(nextId++, 'identity'), reviewTimestamp: null, conversationId: null, seq: null, isCandidate: false },
      { record: makeChatRecord(nextId++, convA, convNextSeq[convA]++, 2000), reviewTimestamp: 2000, conversationId: convA, seq: 1, isCandidate: true },
      { record: makeChatRecord(nextId++, convA, convNextSeq[convA]++, 3000), reviewTimestamp: 3000, conversationId: convA, seq: 2, isCandidate: true },
    ];
    await commitRecords(initEntries);

    const modelValidSelection = () => {
      const all = [...modelRecords.values()];
      const rawChats = all.filter(e => e.record.kind === 'chat');
      const classifiedChats = all.filter(e => e.isCandidate && e.conversationId !== null);
      const hasUnclassifiableChat = rawChats.length !== classifiedChats.length;
      const byConv = new Map();
      for (const c of classifiedChats) {
        const arr = byConv.get(c.conversationId) ?? [];
        arr.push(c);
        byConv.set(c.conversationId, arr);
      }
      const ids = all.filter(e => e.isCandidate && e.conversationId === null).map(e => e.record.id);
      if (!hasUnclassifiableChat) {
        for (const group of byConv.values()) {
          const seqs = group.map(c => c.seq).sort((a, b) => a - b);
          if (seqs.every((s, idx) => s === idx + 1)) {
            for (const c of group) ids.push(c.record.id);
          }
        }
      }
      return ids.sort();
    };

    for (let step = 0; step < 55; step++) {
      const ctx = `seed=0x${seed.toString(16)} tag=ret-stateful step=${step}`;
      const roll = rng();
      authorityMode = 'valid-all';
      authorityLive = true;
      customIds = null;

      if (roll < 0.20) {
        // Put a randomized record (candidate or protected).
        const variant = randInt(rng, 0, 6);
        let entry;
        if (variant === 0) {
          entry = { record: makeSavedRecord(nextId++), reviewTimestamp: null, conversationId: null, seq: null, isCandidate: true };
        } else if (variant === 1) {
          const ts = randInt(rng, 0, 10_000);
          entry = {
            record: makeJournalRecord(nextId++, { state: pick(rng, ['finalized', 'failed']), updatedAt: ts }).record,
            reviewTimestamp: ts,
            conversationId: null,
            seq: null,
            isCandidate: true,
          };
        } else if (variant === 2) {
          entry = {
            record: makeJournalRecord(nextId++, { state: pick(rng, ['prepared', 'pending']), updatedAt: 0 }).record,
            reviewTimestamp: null,
            conversationId: null,
            seq: null,
            isCandidate: false,
          };
        } else if (variant === 3) {
          const conv = pick(rng, [convA, convB]);
          const seq = convNextSeq[conv]++;
          const ts = randInt(rng, 0, 10_000);
          entry = {
            record: makeChatRecord(nextId++, conv, seq, ts),
            reviewTimestamp: ts,
            conversationId: conv,
            seq,
            isCandidate: true,
          };
        } else if (variant === 4) {
          entry = {
            record: makeOpaqueRecord(nextId++, pick(rng, ['identity', 'preference', 'trade'])),
            reviewTimestamp: null,
            conversationId: null,
            seq: null,
            isCandidate: false,
          };
        } else if (variant === 5) {
          // Future schemaVersion = 2 record is always protected (never candidate).
          entry = {
            record: { ...makeSavedRecord(nextId++), schemaVersion: 2 },
            reviewTimestamp: null,
            conversationId: null,
            seq: null,
            isCandidate: false,
          };
        } else {
          // Unclassifiable opaque chat record (blocks chat deletion while allowing non-chat deletion).
          entry = {
            record: makeOpaqueRecord(nextId++, 'chat'),
            reviewTimestamp: null,
            conversationId: null,
            seq: null,
            isCandidate: false,
          };
        }
        await commitRecords([entry]);
      } else if (roll < 0.34) {
        // Read-only planRetention (never invokes authority, zero store writes, exact archiveReviewCount).
        const writesBefore = store.writes;
        const callsBefore = authorityCalls;
        const nowMs = pick(rng, [
          RETENTION_REVIEW_AGE_MS - 1,
          RETENTION_REVIEW_AGE_MS,
          RETENTION_REVIEW_AGE_MS + 1000,
          RETENTION_REVIEW_AGE_MS + 20_000,
          500,
        ]);
        const res = await service.planRetention(nowMs);
        assert.equal(res.ok, true, `${ctx} planRetention`);
        assert.equal(store.writes, writesBefore, `${ctx} plan zero writes`);
        assert.equal(authorityCalls, callsBefore, `${ctx} plan never invokes authority`);
        const expectedArchive = [...modelRecords.values()].filter(
          e => e.isCandidate && e.reviewTimestamp !== null && e.reviewTimestamp <= nowMs && nowMs - e.reviewTimestamp >= RETENTION_REVIEW_AGE_MS,
        ).length;
        assert.deepEqual(
          res.value,
          {
            version: 1,
            revision: session.revision,
            archiveReviewCount: expectedArchive,
            reviewedDeleteCount: 0,
            protectedCount: modelRecords.size,
            logicalOnly: true,
            backupAndRemoteCopiesUnaffected: true,
          },
          `${ctx} plan parity`,
        );
        // Attempting to delete from a read-only plan MUST fail with NATIVE_PROOF_REQUIRED.
        const delOffline = await service.deleteReviewedRecords(res.value, makeConsent(res.value));
        assert.equal(delOffline.ok, false, `${ctx} offline plan delete refused`);
        assert.equal(delOffline.error.code, 'NATIVE_PROOF_REQUIRED', `${ctx} offline plan code`);
        assert.equal(store.writes, writesBefore, `${ctx} offline plan zero writes`);
        stats.plans++;
      } else if (roll < 0.56) {
        // Valid reviewRetention.
        const expectedIds = modelValidSelection();
        const writesBefore = store.writes;
        const res = await service.reviewRetention(RETENTION_REVIEW_AGE_MS + 50_000);
        assert.equal(res.ok, true, `${ctx} reviewRetention`);
        assert.equal(store.writes, writesBefore, `${ctx} review zero writes`);
        assert.equal(authorityDisposed, authorityCalls, `${ctx} lease disposed after review`);
        assert.equal(res.value.reviewedDeleteCount, expectedIds.length, `${ctx} reviewedDeleteCount`);
        assert.equal(res.value.protectedCount, modelRecords.size - expectedIds.length, `${ctx} protectedCount`);
        activePlans.push({ plan: res.value, revision: session.revision, selectedIds: expectedIds });
        stats.validReviews++;
      } else if (roll < 0.70) {
        // Invalid reviewRetention (partial chat, non-candidate, duplicate, unknown ID, or revoked lease).
        const writesBefore = store.writes;
        const all = [...modelRecords.values()];
        const chatEntries = all.filter(e => e.isCandidate && e.conversationId !== null);
        const nonCandidates = all.filter(e => !e.isCandidate);
        const candidates = all.filter(e => e.isCandidate);
        const badKind = randInt(rng, 0, 4);
        if (badKind === 0 && chatEntries.length >= 2) {
          // Partial chat conversation: pick a single message from a conversation with >= 2 messages.
          const byConv = new Map();
          for (const c of chatEntries) {
            const arr = byConv.get(c.conversationId) ?? [];
            arr.push(c);
            byConv.set(c.conversationId, arr);
          }
          const multi = [...byConv.values()].find(arr => arr.length >= 2);
          customIds = multi ? [multi[0].record.id] : [makeRecordId(999999)];
        } else if (badKind === 1 && nonCandidates.length > 0) {
          customIds = [pick(rng, nonCandidates).record.id];
        } else if (badKind === 2 && candidates.length > 0) {
          const dupId = pick(rng, candidates).record.id;
          customIds = [dupId, dupId];
        } else if (badKind === 3) {
          customIds = [makeRecordId(999999)];
        } else {
          authorityLive = false;
        }
        const res = await service.reviewRetention(RETENTION_REVIEW_AGE_MS);
        assert.equal(res.ok, false, `${ctx} invalid review refused badKind=${badKind}`);
        assert.equal(res.error.code, 'NATIVE_PROOF_REQUIRED', `${ctx} invalid review code`);
        assert.equal(store.writes, writesBefore, `${ctx} invalid review zero writes`);
        assert.equal(authorityDisposed, authorityCalls, `${ctx} invalid review lease disposed`);
        stats.invalidReviews++;
      } else if (activePlans.length > 0) {
        // Exercise deleteReviewedRecords (prefer live plan 75% of the time when present).
        const livePlans = activePlans.filter(p => p.revision === session.revision && p.selectedIds.length > 0);
        const entry = livePlans.length > 0 && rng() < 0.75 ? livePlans[livePlans.length - 1] : pick(rng, activePlans);
        const writesBefore = store.writes;

        if (entry.revision !== session.revision) {
          const res = await service.deleteReviewedRecords(entry.plan, makeConsent(entry.plan));
          assert.equal(res.ok, false, `${ctx} stale plan refused`);
          assert.equal(res.error.code, 'CONFLICT', `${ctx} stale plan CONFLICT`);
          assert.equal(store.writes, writesBefore, `${ctx} stale plan zero writes`);
          stats.stalePlanConflicts++;
        } else if (entry.selectedIds.length === 0) {
          const res = await service.deleteReviewedRecords(entry.plan, makeConsent(entry.plan));
          assert.equal(res.ok, false, `${ctx} empty selection refused`);
          assert.equal(res.error.code, 'NATIVE_PROOF_REQUIRED', `${ctx} empty selection code`);
        } else {
          const sub = randInt(rng, 0, 4);
          if (sub === 0) {
            // Re-review returns a guaranteed-valid differing selection ([]) -> exact CONFLICT with zero writes.
            customIds = [];
            const res = await service.deleteReviewedRecords(entry.plan, makeConsent(entry.plan));
            assert.equal(res.ok, false, `${ctx} drift refused`);
            assert.equal(res.error.code, 'CONFLICT', `${ctx} drift exact CONFLICT`);
            assert.equal(store.writes, writesBefore, `${ctx} drift zero writes`);
            assert.equal(authorityDisposed, authorityCalls, `${ctx} drift lease disposed`);
            stats.driftConflicts++;
          } else if (sub === 1) {
            // Revoke proof immediately before CAS -> CANCELLED with zero writes.
            store.beforeWrite = () => { authorityLive = false; };
            try {
              const res = await service.deleteReviewedRecords(entry.plan, makeConsent(entry.plan));
              assert.equal(res.ok, false, `${ctx} beforeWrite revoke`);
              assert.equal(res.error.code, 'CANCELLED', `${ctx} beforeWrite CANCELLED`);
              assert.equal(store.writes, writesBefore, `${ctx} beforeWrite zero writes`);
              assert.equal(authorityDisposed, authorityCalls, `${ctx} beforeWrite lease disposed`);
              stats.revokedBeforeWrite++;
            } finally {
              store.beforeWrite = undefined;
            }
          } else {
            // First verify cloned plan, invalid-data consent, and getter-trap consent are refused with zero writes & 0 getter hits.
            const clonedRes = await service.deleteReviewedRecords({ ...entry.plan }, makeConsent(entry.plan));
            assert.equal(clonedRes.ok, false, `${ctx} cloned plan refused`);
            assert.equal(clonedRes.error.code, 'INVALID_INPUT', `${ctx} cloned plan INVALID_INPUT`);
            const badConsentRes = await service.deleteReviewedRecords(entry.plan, makeConsent(entry.plan, { reviewed: false }));
            assert.equal(badConsentRes.ok, false, `${ctx} unreviewed consent refused`);
            assert.equal(badConsentRes.error.code, 'INVALID_INPUT', `${ctx} unreviewed consent INVALID_INPUT`);
            let consentGetterHits = 0;
            const hostileConsent = makeConsent(entry.plan);
            Object.defineProperty(hostileConsent, 'reviewed', {
              enumerable: true,
              get() {
                consentGetterHits++;
                return true;
              },
            });
            const hostileRes = await service.deleteReviewedRecords(entry.plan, hostileConsent);
            assert.equal(hostileRes.ok, false, `${ctx} getter consent refused`);
            assert.equal(hostileRes.error.code, 'UNAVAILABLE', `${ctx} getter consent UNAVAILABLE`);
            assert.equal(consentGetterHits, 0, `${ctx} zero consent getter hits`);
            assert.equal(store.writes, writesBefore, `${ctx} pre-checks zero writes`);

            // Perform real atomic deletion!
            const res = await service.deleteReviewedRecords(entry.plan, makeConsent(entry.plan));
            assert.equal(res.ok, true, `${ctx} atomic delete ok`);
            assert.deepEqual(
              res.value,
              {
                revision: session.revision + 1,
                deletedCount: entry.selectedIds.length,
                logicalOnly: true,
                backupAndRemoteCopiesUnaffected: true,
              },
              `${ctx} delete receipt`,
            );
            assert.equal(store.writes, writesBefore + 1, `${ctx} single atomic CAS write`);
            assert.equal(authorityDisposed, authorityCalls, `${ctx} delete lease disposed`);

            session = { ...session, revision: res.value.revision };
            for (const delId of entry.selectedIds) modelRecords.delete(delId);

            // Reset conversation sequence counters for any conversation completely deleted.
            for (const conv of [convA, convB]) {
              const remaining = [...modelRecords.values()].filter(e => e.conversationId === conv);
              if (remaining.length === 0) convNextSeq[conv] = 1;
            }

            // Vault list exact parity with model!
            const listed = await vault.list(session.sessionId);
            assert.equal(listed.ok, true, `${ctx} vault list`);
            assert.deepEqual(
              listed.value.map(r => r.id).sort(),
              [...modelRecords.keys()].sort(),
              `${ctx} vault remaining IDs match model`,
            );

            // Consumed plan cannot be replayed (INVALID_INPUT).
            const replay = await service.deleteReviewedRecords(entry.plan, makeConsent(entry.plan));
            assert.equal(replay.ok, false, `${ctx} consumed plan replay refused`);
            assert.equal(replay.error.code, 'INVALID_INPUT', `${ctx} consumed plan INVALID_INPUT`);
            const idx = activePlans.indexOf(entry);
            if (idx >= 0) activePlans.splice(idx, 1);
            stats.deletes++;
          }
        }
      }
    }
  }

  assert.ok(stats.puts >= 40, `tag=ret-cov puts=${stats.puts}`);
  assert.ok(stats.plans >= 20, `tag=ret-cov plans=${stats.plans}`);
  assert.ok(stats.validReviews >= 25, `tag=ret-cov validReviews=${stats.validReviews}`);
  assert.ok(stats.invalidReviews >= 20, `tag=ret-cov invalidReviews=${stats.invalidReviews}`);
  assert.ok(stats.deletes >= 10, `tag=ret-cov deletes=${stats.deletes}`);
  assert.ok(stats.stalePlanConflicts >= 5, `tag=ret-cov staleConflicts=${stats.stalePlanConflicts}`);
  assert.ok(stats.driftConflicts >= 3, `tag=ret-cov driftConflicts=${stats.driftConflicts}`);
  assert.ok(stats.revokedBeforeWrite >= 3, `tag=ret-cov revokedBeforeWrite=${stats.revokedBeforeWrite}`);

  // H1: Explicit mutation-killing tests for retention-service.ts:182 (unclassifiable chat sibling)
  // and retention-service.ts:186 (sequence gaps/duplicates/non-1 start on COMPLETE conversation submissions).
  {
    const convX = 'c'.repeat(64);
    const badChatCases = [
      {
        label: 'unclassifiable-opaque-chat',
        records: [makeChatRecord(1, convX, 1), makeChatRecord(2, convX, 2), makeOpaqueRecord(3, 'chat'), makeSavedRecord(9)],
        chatIds: [makeRecordId(1), makeRecordId(2)],
      },
      {
        label: 'unclassifiable-future-schema-chat',
        records: [makeChatRecord(1, convX, 1), makeChatRecord(2, convX, 2), makeChatRecord(3, convX, 3, 0, 2), makeSavedRecord(9)],
        chatIds: [makeRecordId(1), makeRecordId(2)],
      },
      {
        label: 'unclassifiable-unknown-format-chat',
        records: [
          makeChatRecord(1, convX, 1),
          makeChatRecord(2, convX, 2),
          {
            id: makeRecordId(3),
            kind: 'chat',
            schemaVersion: 1,
            payload: Buffer.from(JSON.stringify({ format: 'p2p-offramp-chat-history', version: 2, conversationId: convX, receivedSequence: 3, receivedAt: 0, wrap: {} })).toString('base64url'),
          },
          makeSavedRecord(9),
        ],
        chatIds: [makeRecordId(1), makeRecordId(2)],
      },
      {
        label: 'gap-1-3',
        records: [makeChatRecord(1, convX, 1), makeChatRecord(2, convX, 3), makeSavedRecord(9)],
        chatIds: [makeRecordId(1), makeRecordId(2)],
      },
      {
        label: 'start-at-2',
        records: [makeChatRecord(1, convX, 2), makeSavedRecord(9)],
        chatIds: [makeRecordId(1)],
      },
      {
        label: 'duplicate-1-1',
        records: [makeChatRecord(1, convX, 1), makeChatRecord(2, convX, 1), makeSavedRecord(9)],
        chatIds: [makeRecordId(1), makeRecordId(2)],
      },
    ];

    for (let ci = 0; ci < badChatCases.length; ci++) {
      const tc = badChatCases[ci];
      const ctx = `seed=0x5e7100fc tag=ret-chat-failclosed case=${tc.label}`;
      const prov = makeSeededFastKdfProvider(0x5e7100fc + ci);
      const st = new MemoryVaultStore();
      const vlt = new EncryptedVaultService(st, prov, { lifecycle: false });
      let sess = (await vlt.create(`chat-fc-pass-${ci}`)).value;
      sess = { ...sess, revision: (await vlt.commit(sess.sessionId, sess.revision, tc.records.map(r => ({ op: 'put', record: r })))).value };

      // Submitting the complete conversation's IDs MUST refuse NATIVE_PROOF_REQUIRED with zero writes.
      let chatAuthDisposed = 0;
      const chatSvc = new RetentionService(vlt, sess, {
        async reviewNative(scope) {
          return { scope, safeRecordIds: tc.chatIds, current: () => true, dispose() { chatAuthDisposed++; } };
        },
      });
      const writesBefore = st.writes;
      const badChatRev = await chatSvc.reviewRetention(RETENTION_REVIEW_AGE_MS);
      assert.equal(badChatRev.ok, false, `${ctx} complete bad chat refused`);
      assert.equal(badChatRev.error.code, 'NATIVE_PROOF_REQUIRED', `${ctx} NATIVE_PROOF_REQUIRED`);
      assert.equal(st.writes, writesBefore, `${ctx} zero writes`);
      assert.equal(chatAuthDisposed, 1, `${ctx} lease disposed on refusal`);
      chatSvc.dispose();

      // Submitting ONLY the non-chat saved record MUST still succeed atomically.
      const nonChatSvc = new RetentionService(vlt, sess, {
        async reviewNative(scope) {
          return { scope, safeRecordIds: [makeRecordId(9)], current: () => true, dispose() {} };
        },
      });
      const okPlan = await nonChatSvc.reviewRetention(RETENTION_REVIEW_AGE_MS);
      assert.equal(okPlan.ok, true, `${ctx} non-chat review ok`);
      const okDel = await nonChatSvc.deleteReviewedRecords(okPlan.value, makeConsent(okPlan.value));
      assert.equal(okDel.ok, true, `${ctx} non-chat delete ok`);
      assert.equal(okDel.value.deletedCount, 1, `${ctx} non-chat deletedCount=1`);
      nonChatSvc.dispose();
      vlt.dispose();
    }
  }

  // H2: Post-CAS durable-success invariants via store.afterWrite (retention-service.ts:241-244):
  // lock(), service.dispose(), AbortSignal abort, and throwing proof.dispose() after CAS write MUST still return durable success.
  for (const [idx, trigger] of ['vault-lock', 'service-dispose', 'signal-abort', 'proof-dispose-throw'].entries()) {
    const ctx = `seed=0x5e7100fb tag=ret-post-cas trigger=${trigger}`;
    const prov = makeSeededFastKdfProvider(0x5e7100fb + idx);
    const st = new MemoryVaultStore();
    const vlt = new EncryptedVaultService(st, prov, { lifecycle: false });
    const pass = `post-cas-pass-${idx}`;
    let sess = (await vlt.create(pass)).value;
    sess = { ...sess, revision: (await vlt.commit(sess.sessionId, sess.revision, [{ op: 'put', record: makeSavedRecord(1) }])).value };
    let throwOnDispose = false;
    const auth = {
      async reviewNative(scope) {
        return {
          scope,
          safeRecordIds: [makeRecordId(1)],
          current: () => true,
          dispose() {
            if (throwOnDispose) throw new Error('SECRET_CLEANUP_THROW');
          },
        };
      },
    };
    const svc = new RetentionService(vlt, sess, auth);
    const planRes = await svc.reviewRetention(RETENTION_REVIEW_AGE_MS);
    assert.equal(planRes.ok, true, `${ctx} review ok`);
    const ac = new AbortController();
    const writesBefore = st.writes;
    st.afterWrite = () => {
      if (trigger === 'vault-lock') vlt.lock(sess.sessionId);
      else if (trigger === 'service-dispose') svc.dispose();
      else if (trigger === 'signal-abort') ac.abort();
      else if (trigger === 'proof-dispose-throw') throwOnDispose = true;
    };
    const delRes = await svc.deleteReviewedRecords(planRes.value, makeConsent(planRes.value), ac.signal);
    assert.equal(delRes.ok, true, `${ctx} durable commit returns ok`);
    assert.deepEqual(
      delRes.value,
      { revision: sess.revision + 1, deletedCount: 1, logicalOnly: true, backupAndRemoteCopiesUnaffected: true },
      `${ctx} durable receipt`,
    );
    assert.equal(st.writes, writesBefore + 1, `${ctx} single CAS write`);
    svc.dispose();
    vlt.dispose();

    // Verify deletion actually persisted by unlocking fresh vault instance.
    const freshVault = new EncryptedVaultService(st, prov, { lifecycle: false });
    const unlocked = await freshVault.unlock(sess.profileId, pass);
    assert.equal(unlocked.ok, true, `${ctx} fresh unlock ok`);
    assert.equal((await freshVault.list(unlocked.value.sessionId)).value.length, 0, `${ctx} persisted deletion verified`);
    freshVault.dispose();
  }

  // Exact MAX_RETENTION_DELETES boundary: 256 succeeds atomically vs 257 refuses LIMIT_EXCEEDED with zero writes.
  for (const [count, shouldDelete] of [[MAX_RETENTION_DELETES, true], [MAX_RETENTION_DELETES + 1, false]]) {
    const ctx = `seed=0x5e7100ff tag=ret-limit count=${count}`;
    const provider = makeSeededFastKdfProvider(0x5e7100ff + count);
    const store = new MemoryVaultStore();
    const vault = new EncryptedVaultService(store, provider, { lifecycle: false });
    let session = (await vault.create(`limit-pass-${count}`)).value;
    const records = Array.from({ length: count }, (_, i) => makeSavedRecord(i + 1));
    for (let at = 0; at < records.length; at += 256) {
      session = {
        ...session,
        revision: (await vault.commit(session.sessionId, session.revision, records.slice(at, at + 256).map(r => ({ op: 'put', record: r })))).value,
      };
    }
    const authority = {
      async reviewNative(scope) {
        return { scope, safeRecordIds: scope.candidates.map(c => c.record.id), current: () => true, dispose() {} };
      },
    };
    const service = new RetentionService(vault, session, authority);
    t.after(() => {
      service.dispose();
      vault.dispose();
    });
    const plan = (await service.reviewRetention(RETENTION_REVIEW_AGE_MS)).value;
    assert.equal(plan.reviewedDeleteCount, count, `${ctx} review count`);
    const writesBefore = store.writes;
    const del = await service.deleteReviewedRecords(plan, makeConsent(plan));
    if (shouldDelete) {
      assert.equal(del.ok, true, `${ctx} 256 succeeds`);
      assert.equal(del.value.deletedCount, 256, `${ctx} deletedCount=256`);
      assert.equal(store.writes, writesBefore + 1, `${ctx} single CAS`);
      assert.equal((await vault.list(session.sessionId)).value.length, 0, `${ctx} empty after 256`);
    } else {
      assert.equal(del.ok, false, `${ctx} 257 refused`);
      assert.equal(del.error.code, 'LIMIT_EXCEEDED', `${ctx} LIMIT_EXCEEDED`);
      assert.equal(store.writes, writesBefore, `${ctx} zero writes on 257`);
      assert.equal((await vault.list(session.sessionId)).value.length, 257, `${ctx} intact after 257`);
    }
  }

  // M4: Concurrency conflict, forged/pre-aborted/mid-flight AbortSignal, invalid nowMs, authority: undefined,
  // and idle/in-flight dispose() & vault.lock() revocation with late lease disposal.
  {
    const ctxConc = 'seed=0x5e7100fe tag=ret-lifecycle-guards';
    const concProvider = makeSeededFastKdfProvider(0x5e7100fe);
    const concStore = new MemoryVaultStore();
    const concVault = new EncryptedVaultService(concStore, concProvider, { lifecycle: false });
    let concSession = (await concVault.create('conc-passphrase-1234')).value;
    concSession = {
      ...concSession,
      revision: (await concVault.commit(concSession.sessionId, concSession.revision, [{ op: 'put', record: makeSavedRecord(1) }])).value,
    };

    // authority: undefined allows plan & review (0 deletes) and refuses deleteReviewedRecords with NATIVE_PROOF_REQUIRED.
    const noAuthSvc = new RetentionService(concVault, concSession, undefined);
    const noAuthPlan = await noAuthSvc.reviewRetention(RETENTION_REVIEW_AGE_MS);
    assert.equal(noAuthPlan.ok, true, `${ctxConc} no-auth review ok`);
    assert.equal(noAuthPlan.value.reviewedDeleteCount, 0, `${ctxConc} no-auth 0 deletes`);
    assert.equal(noAuthPlan.value.protectedCount, 1, `${ctxConc} no-auth 1 protected`);
    const noAuthDel = await noAuthSvc.deleteReviewedRecords(noAuthPlan.value, makeConsent(noAuthPlan.value));
    assert.equal(noAuthDel.ok, false, `${ctxConc} no-auth delete refused`);
    assert.equal(noAuthDel.error.code, 'NATIVE_PROOF_REQUIRED', `${ctxConc} no-auth NATIVE_PROOF_REQUIRED`);

    // Invalid nowMs refused with INVALID_INPUT.
    for (const badNow of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '0']) {
      const badNowRes = await noAuthSvc.planRetention(badNow);
      assert.equal(badNowRes.ok, false, `${ctxConc} badNow=${String(badNow)}`);
      assert.equal(badNowRes.error.code, 'INVALID_INPUT', `${ctxConc} badNow INVALID_INPUT`);
    }

    // Forged AbortSignal -> INVALID_INPUT; pre-aborted AbortSignal -> CANCELLED.
    const forgedRes = await noAuthSvc.planRetention(0, { aborted: false, addEventListener() {}, removeEventListener() {} });
    assert.equal(forgedRes.ok, false, `${ctxConc} forged signal`);
    assert.equal(forgedRes.error.code, 'INVALID_INPUT', `${ctxConc} forged signal INVALID_INPUT`);
    const preAborted = new AbortController();
    preAborted.abort();
    const preAbortRes = await noAuthSvc.planRetention(0, preAborted.signal);
    assert.equal(preAbortRes.ok, false, `${ctxConc} pre-aborted signal`);
    assert.equal(preAbortRes.error.code, 'CANCELLED', `${ctxConc} pre-aborted CANCELLED`);

    // Idle service.dispose() -> LOCKED.
    noAuthSvc.dispose();
    const afterDisposeRes = await noAuthSvc.planRetention(0);
    assert.equal(afterDisposeRes.ok, false, `${ctxConc} disposed service refused`);
    assert.equal(afterDisposeRes.error.code, 'LOCKED', `${ctxConc} disposed service LOCKED`);

    // Overlapping concurrent call -> CONFLICT; mid-flight AbortSignal -> CANCELLED + late lease disposed.
    let releaseGate;
    let enteredResolve;
    const resetGate = () => {
      entered = new Promise(r => { enteredResolve = r; });
      gate = new Promise(r => { releaseGate = r; });
    };
    let entered;
    let gate;
    resetGate();
    let concDisposed = 0;
    const concAuth = {
      async reviewNative(scope) {
        enteredResolve();
        await gate;
        return { scope, safeRecordIds: [makeRecordId(1)], current: () => true, dispose() { concDisposed++; } };
      },
    };
    const concService = new RetentionService(concVault, concSession, concAuth);

    const firstPending = concService.reviewRetention(0);
    await entered;
    const overlap = await concService.planRetention(0);
    assert.equal(overlap.ok, false, `${ctxConc} overlap refused`);
    assert.equal(overlap.error.code, 'CONFLICT', `${ctxConc} overlap CONFLICT`);
    releaseGate();
    const firstDone = await firstPending;
    assert.equal(firstDone.ok, true, `${ctxConc} first completes`);
    assert.equal(concDisposed, 1, `${ctxConc} first lease disposed`);

    // Mid-flight AbortController.abort() -> CANCELLED + late lease disposed.
    resetGate();
    const midAc = new AbortController();
    const midAbortPending = concService.reviewRetention(0, midAc.signal);
    await entered;
    midAc.abort();
    releaseGate();
    const midAbortRes = await midAbortPending;
    assert.equal(midAbortRes.ok, false, `${ctxConc} mid-flight abort refused`);
    assert.equal(midAbortRes.error.code, 'CANCELLED', `${ctxConc} mid-flight CANCELLED`);
    assert.equal(concDisposed, 2, `${ctxConc} mid-flight late lease disposed`);

    // Mid-flight vault.lock() -> LOCKED + late lease disposed + zero vault writes.
    resetGate();
    const writesBeforeLock = concStore.writes;
    const midLockPending = concService.reviewRetention(0);
    await entered;
    concVault.lock(concSession.sessionId);
    releaseGate();
    const midLockRes = await midLockPending;
    assert.equal(midLockRes.ok, false, `${ctxConc} mid-flight lock refused`);
    assert.equal(midLockRes.error.code, 'LOCKED', `${ctxConc} mid-flight lock LOCKED`);
    assert.equal(concDisposed, 3, `${ctxConc} mid-flight lock late lease disposed`);
    assert.equal(concStore.writes, writesBeforeLock, `${ctxConc} mid-flight lock zero writes`);

    concService.dispose();
    concVault.dispose();
  }
});

test('PBT: JournalNativeRetentionAuthority enforces constructor bounds, journal-only EVM scope, reconciler/freshness/payout-closure invariants, and disposal on every failure path', async t => {
  const ctxCtor = 'seed=0x5e720001 tag=journal-auth-ctor';
  const baseProvider = makeSeededFastKdfProvider(0x5e720001);
  const baseStore = new MemoryVaultStore();
  const baseVault = new EncryptedVaultService(baseStore, baseProvider, { lifecycle: false });
  const baseSession = (await baseVault.create('journal-ctor-pass')).value;
  t.after(() => baseVault.dispose());
  const dummyPort = { list: async () => ({ ok: true, value: [] }), currentRevision: () => 0, isTerminalVerified: () => true };
  const dummyRec = { reconcile: async () => ({ ok: false, error: { code: 'UNAVAILABLE' } }) };

  for (const badOpts of [
    { maxAgeMs: 0 },
    { maxAgeMs: 30_001 },
    { maxAgeMs: -5 },
    { maxAgeMs: 1.5 },
    { maxAgeMs: Number.NaN },
    { currentScope: null },
  ]) {
    assert.throws(
      () =>
        new JournalNativeRetentionAuthority({
          vault: baseVault,
          session: baseSession,
          journal: dummyPort,
          reconciler: dummyRec,
          currentScope: () => true,
          ...badOpts,
        }),
      err => err?.code === 'INVALID_INPUT',
      `${ctxCtor} badOpts=${JSON.stringify(badOpts)}`,
    );
  }
  for (const goodMaxAge of [1, 30_000]) {
    const okAuth = new JournalNativeRetentionAuthority({
      vault: baseVault,
      session: baseSession,
      journal: dummyPort,
      reconciler: dummyRec,
      currentScope: () => true,
      maxAgeMs: goodMaxAge,
    });
    okAuth.dispose();
  }

  // H3 Part 1: Deterministic solo isolation suite verifying EVERY payoutMode sub-mode reaches reviewPayoutClosure
  // plus authority.dispose(), journal.list/currentRevision/reconcile mismatches, and post-reconcile isTerminalVerified TOCTOU.
  {
    const runSolo = async (label, cfg = {}) => {
      const ctx = `seed=0x5e720002 tag=journal-auth-solo case=${label}`;
      const prov = makeSeededFastKdfProvider(0x5e720002 + label.length);
      const st = new MemoryVaultStore();
      const vlt = new EncryptedVaultService(st, prov, { lifecycle: false });
      let sess = (await vlt.create(`solo-pass-${label}`)).value;
      const j1 = makeJournalRecord(1, { state: 'finalized', updatedAt: 100, chain: 'evm' });
      const j2 = makeJournalRecord(2, { state: 'failed', updatedAt: 120, chain: 'evm' });
      const recs = [j1.record, j2.record];
      const intents = [j1.intent, j2.intent];
      sess = { ...sess, revision: (await vlt.commit(sess.sessionId, sess.revision, recs.map(r => ({ op: 'put', record: r })))).value };

      const lease = (await vlt.captureSession(sess, () => {})).value;
      let verified = true;
      let reviewPayoutCalls = 0;
      let payoutConstructed = 0;
      let payoutDisposed = 0;
      let payoutGetterHits = 0;

      const journalPort = {
        async list() {
          if (cfg.listFail) return { ok: false, error: { code: 'UNAVAILABLE' } };
          if (cfg.listReordered) return { ok: true, value: [j2.intent, j1.intent] };
          return { ok: true, value: intents };
        },
        currentRevision: () => (cfg.wrongRevision ? (lease.current()?.revision ?? 0) + 1 : lease.current()?.revision ?? null),
        isTerminalVerified: () => verified,
      };
      const reconciler = {
        async reconcile(intentId) {
          if (cfg.reconcileFail) return { ok: false, error: { code: 'UNAVAILABLE' } };
          const found = intents.find(x => x.intentId === intentId);
          const returnedIntent = cfg.reconcileMutatedIntent ? { ...found, updatedAt: found.updatedAt + 1 } : found;
          return { ok: true, value: { outcome: 'finalized', intent: returnedIntent, evidence: 'receipt', escrowState: 'released' } };
        },
      };
      const payoutMode = cfg.payoutMode ?? 'ok';
      const payoutClosure =
        payoutMode === 'omit'
          ? undefined
          : {
              async reviewPayoutClosure(scope, expectedIntents, signal) {
                reviewPayoutCalls++;
                assert.equal(Object.isFrozen(expectedIntents), true, `${ctx} frozen intents`);
                if (cfg.toctouUnverifyInPayout) verified = false;
                if (payoutMode === 'throw') throw new Error('SECRET_SOLO_PAYOUT_ERR');
                if (payoutMode === 'getter-trap') {
                  const trap = { scope, intents: expectedIntents, dispose() { payoutDisposed++; } };
                  Object.defineProperty(trap, 'current', {
                    enumerable: true,
                    get() {
                      payoutGetterHits++;
                      return () => true;
                    },
                  });
                  return trap;
                }
                payoutConstructed++;
                return {
                  scope: payoutMode === 'cloned-scope' ? { ...scope } : scope,
                  intents: payoutMode === 'cloned-intents' ? [...expectedIntents] : expectedIntents,
                  current: () => payoutMode !== 'current-false' && !signal.aborted,
                  dispose() {
                    payoutDisposed++;
                  },
                };
              },
            };

      const auth = new JournalNativeRetentionAuthority({
        vault: vlt,
        session: sess,
        journal: journalPort,
        reconciler,
        payoutClosure,
        currentScope: () => true,
        now: () => 500,
        maxAgeMs: 100,
      });
      if (cfg.disposeAuthorityBeforeReview) auth.dispose();
      const svc = new RetentionService(vlt, sess, auth);
      const writesBefore = st.writes;
      const res = await svc.reviewRetention(RETENTION_REVIEW_AGE_MS);
      assert.equal(res.ok, false, `${ctx} must refuse`);
      assert.equal(res.error.code, 'NATIVE_PROOF_REQUIRED', `${ctx} exact NATIVE_PROOF_REQUIRED`);
      assert.equal(st.writes, writesBefore, `${ctx} zero writes`);
      assert.equal(payoutGetterHits, 0, `${ctx} zero payout getter hits`);
      assert.equal(payoutDisposed, payoutConstructed, `${ctx} payout lease disposed`);
      if (cfg.expectPayoutCalled) {
        assert.equal(reviewPayoutCalls, 1, `${ctx} reviewPayoutClosure actually reached`);
      }

      svc.dispose();
      auth.dispose();
      lease.dispose();
      vlt.dispose();
    };

    for (const pm of ['omit', 'throw', 'cloned-scope', 'cloned-intents', 'current-false', 'getter-trap']) {
      await runSolo(`payout-${pm}`, { payoutMode: pm, expectPayoutCalled: pm !== 'omit' });
    }
    await runSolo('authority-disposed-before-review', { disposeAuthorityBeforeReview: true });
    await runSolo('journal-list-fail', { listFail: true });
    await runSolo('journal-list-reordered', { listReordered: true });
    await runSolo('journal-wrong-revision', { wrongRevision: true });
    await runSolo('reconcile-fail', { reconcileFail: true });
    await runSolo('reconcile-mutated-intent', { reconcileMutatedIntent: true });
    await runSolo('toctou-unverify-in-payout', { toctouUnverifyInPayout: true, expectPayoutCalled: true });

    // Also verify authority.dispose() invalidates an ALREADY-RETURNED live NativeRetentionLease (retention-service.ts:297, 305).
    const ctxLeaseDisp = 'seed=0x5e720003 tag=journal-auth-dispose-live-lease';
    const provD = makeSeededFastKdfProvider(0x5e720003);
    const stD = new MemoryVaultStore();
    const vltD = new EncryptedVaultService(stD, provD, { lifecycle: false });
    let sessD = (await vltD.create('dispose-live-lease-pass')).value;
    const jD = makeJournalRecord(7, { state: 'finalized', updatedAt: 100, chain: 'evm' });
    sessD = { ...sessD, revision: (await vltD.commit(sessD.sessionId, sessD.revision, [{ op: 'put', record: jD.record }])).value };
    const leaseD = (await vltD.captureSession(sessD, () => {})).value;
    let payoutDisposedD = 0;
    const authD = new JournalNativeRetentionAuthority({
      vault: vltD,
      session: sessD,
      journal: { list: async () => ({ ok: true, value: [jD.intent] }), currentRevision: () => leaseD.current()?.revision ?? null, isTerminalVerified: () => true },
      reconciler: { reconcile: async () => ({ ok: true, value: { outcome: 'finalized', intent: jD.intent, evidence: 'receipt', escrowState: 'released' } }) },
      payoutClosure: {
        async reviewPayoutClosure(scope, intents) {
          return { scope, intents, current: () => true, dispose() { payoutDisposedD++; } };
        },
      },
      currentScope: () => true,
      now: () => 500,
      maxAgeMs: 100,
    });
    const fakeScope = Object.freeze({
      profileId: sessD.profileId,
      revision: sessD.revision,
      records: Object.freeze([jD.record]),
      candidates: Object.freeze([Object.freeze({ record: jD.record, purpose: 'terminal-intent', reviewTimestamp: 100, conversationId: null, receivedSequence: null })]),
    });
    const nativeLease = await authD.reviewNative(fakeScope, new AbortController().signal);
    assert.equal(nativeLease.current(), true, `${ctxLeaseDisp} live before dispose`);
    authD.dispose();
    assert.equal(nativeLease.current(), false, `${ctxLeaseDisp} invalidated by authority.dispose()`);
    nativeLease.dispose();
    assert.equal(payoutDisposedD, 1, `${ctxLeaseDisp} payout lease disposed once`);
    leaseD.dispose();
    vltD.dispose();
  }

  // H3 Part 2: Multi-seed randomized decision matrix (35% clean happy-path baselines + 65% single/multi-fault injections).
  const seeds = [0x5e720010, 0x5e720011, 0x5e720012];
  let allowedCount = 0;
  let refusedCount = 0;
  let payoutLeasesConstructed = 0;
  let payoutLeasesDisposed = 0;

  for (const seed of seeds) {
    const rng = mulberry32(seed);
    for (let trial = 0; trial < 30; trial++) {
      const ctx = `seed=0x${seed.toString(16)} tag=journal-auth-matrix trial=${trial}`;
      const provider = makeSeededFastKdfProvider(seed * 31 + trial);
      const store = new MemoryVaultStore();
      const vault = new EncryptedVaultService(store, provider, { lifecycle: false });
      let session = (await vault.create(`j-pass-${seed}-${trial}`)).value;

      // Start from a valid baseline, then optionally inject 1..2 faults for 65% of trials.
      const count = randInt(rng, 1, 3);
      let profileKind = 'valid-evm';
      let outcome = pick(rng, ['finalized', 'reverted']);
      let escrowState = pick(rng, ['released', 'refunded']);
      let evidence = 'receipt';
      let terminalVerified = true;
      let scopeLive = true;
      const maxAgeMs = 100;
      let clockMode = pick(rng, ['ok-start', 'ok-edge-99']);
      let payoutMode = 'ok';

      if (rng() >= 0.35) {
        const faultCount = rng() < 0.7 ? 1 : 2;
        for (let fi = 0; fi < faultCount; fi++) {
          const dim = randInt(rng, 0, 7);
          if (dim === 0) profileKind = pick(rng, ['mixed-saved', 'nonterminal', 'solana', 'empty']);
          else if (dim === 1) outcome = 'pending';
          else if (dim === 2) escrowState = pick(rng, ['funded', 'absent', null]);
          else if (dim === 3) evidence = 'none';
          else if (dim === 4) terminalVerified = false;
          else if (dim === 5) scopeLive = false;
          else if (dim === 6) clockMode = pick(rng, ['expired-100', 'backward', 'nan']);
          else payoutMode = pick(rng, ['omit', 'throw', 'cloned-scope', 'cloned-intents', 'current-false', 'getter-trap']);
        }
      }

      const records = [];
      const intents = [];
      if (profileKind !== 'empty') {
        for (let i = 0; i < count; i++) {
          const state = profileKind === 'nonterminal' && i === 0 ? 'pending' : pick(rng, ['finalized', 'failed']);
          const chain = profileKind === 'solana' && i === 0 ? 'solana' : 'evm';
          const j = makeJournalRecord(trial * 10 + i + 1, { state, updatedAt: 100, chain });
          records.push(j.record);
          intents.push(j.intent);
        }
        if (profileKind === 'mixed-saved') {
          records.push(makeSavedRecord(trial * 10 + 9));
        }
      }
      if (records.length > 0) {
        session = {
          ...session,
          revision: (await vault.commit(session.sessionId, session.revision, records.map(r => ({ op: 'put', record: r })))).value,
        };
      }

      let clock = 500;
      let localPayoutConstructed = 0;
      let localPayoutDisposed = 0;
      let payoutGetterHits = 0;
      const lease = (await vault.captureSession(session, () => {})).value;
      const journalPort = {
        async list() {
          return { ok: true, value: intents };
        },
        currentRevision: () => lease.current()?.revision ?? null,
        isTerminalVerified: () => terminalVerified,
      };
      const reconciler = {
        async reconcile(intentId) {
          if (clockMode === 'ok-edge-99') clock = 500 + maxAgeMs - 1;
          else if (clockMode === 'expired-100') clock = 500 + maxAgeMs;
          else if (clockMode === 'backward') clock = 499;
          else if (clockMode === 'nan') clock = Number.NaN;
          const intent = intents.find(x => x.intentId === intentId);
          return { ok: true, value: { outcome, intent, evidence, escrowState } };
        },
      };
      const payoutClosure =
        payoutMode === 'omit'
          ? undefined
          : {
              async reviewPayoutClosure(scope, expectedIntents, signal) {
                assert.equal(Object.isFrozen(expectedIntents), true, `${ctx} frozen intents passed to payout`);
                if (payoutMode === 'throw') throw new Error('SECRET_PAYOUT_ERROR');
                if (payoutMode === 'getter-trap') {
                  const trap = { scope, intents: expectedIntents, dispose() { localPayoutDisposed++; } };
                  Object.defineProperty(trap, 'current', {
                    enumerable: true,
                    get() {
                      payoutGetterHits++;
                      return () => true;
                    },
                  });
                  return trap;
                }
                localPayoutConstructed++;
                payoutLeasesConstructed++;
                return {
                  scope: payoutMode === 'cloned-scope' ? { ...scope } : scope,
                  intents: payoutMode === 'cloned-intents' ? [...expectedIntents] : expectedIntents,
                  current: () => payoutMode !== 'current-false' && !signal.aborted,
                  dispose() {
                    localPayoutDisposed++;
                    payoutLeasesDisposed++;
                  },
                };
              },
            };

      const authority = new JournalNativeRetentionAuthority({
        vault,
        session,
        journal: journalPort,
        reconciler,
        payoutClosure,
        currentScope: () => scopeLive,
        now: () => clock,
        maxAgeMs,
      });
      const service = new RetentionService(vault, session, authority);

      const expectedAllowed =
        profileKind === 'valid-evm' &&
        (outcome === 'finalized' || outcome === 'reverted') &&
        (escrowState === 'released' || escrowState === 'refunded') &&
        evidence !== 'none' &&
        terminalVerified &&
        scopeLive &&
        (clockMode === 'ok-start' || clockMode === 'ok-edge-99') &&
        payoutMode === 'ok';

      const writesBefore = store.writes;
      const reviewRes = await service.reviewRetention(RETENTION_REVIEW_AGE_MS);
      assert.equal(payoutGetterHits, 0, `${ctx} zero payout getter hits`);
      assert.equal(localPayoutDisposed, localPayoutConstructed, `${ctx} payout lease always disposed`);

      if (expectedAllowed) {
        assert.equal(reviewRes.ok, true, `${ctx} expected allowed`);
        assert.equal(reviewRes.value.reviewedDeleteCount, records.length, `${ctx} full journal delete count`);
        // Reset clock back to fresh window for second review inside deleteReviewedRecords.
        clock = 500;
        const delRes = await service.deleteReviewedRecords(reviewRes.value, makeConsent(reviewRes.value));
        assert.equal(delRes.ok, true, `${ctx} atomic delete ok`);
        assert.equal(delRes.value.deletedCount, records.length, `${ctx} deletedCount`);
        assert.equal(store.writes, writesBefore + 1, `${ctx} 1 CAS write`);
        assert.equal(localPayoutDisposed, localPayoutConstructed, `${ctx} payout disposed after delete`);
        allowedCount++;
      } else {
        assert.equal(reviewRes.ok, false, `${ctx} expected refusal`);
        assert.equal(reviewRes.error.code, 'NATIVE_PROOF_REQUIRED', `${ctx} NATIVE_PROOF_REQUIRED`);
        assert.equal(store.writes, writesBefore, `${ctx} zero writes on refusal`);
        refusedCount++;
      }

      service.dispose();
      authority.dispose();
      lease.dispose();
      vault.dispose();
    }
  }

  assert.equal(payoutLeasesDisposed, payoutLeasesConstructed, 'tag=journal-auth-cov all payout leases disposed');
  assert.ok(allowedCount >= 20, `tag=journal-auth-cov allowed=${allowedCount}`);
  assert.ok(refusedCount >= 45, `tag=journal-auth-cov refused=${refusedCount}`);
});
