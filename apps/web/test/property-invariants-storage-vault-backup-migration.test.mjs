import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { webcrypto } from 'node:crypto';
import {
  canonicalEnvelopeBytes,
  decodeBase64url,
  decodeSnapshot,
  encodeBackup,
  encodeBase64url,
  encodeSnapshot,
  MAX_BACKUP_BYTES,
  MAX_ENCRYPTIONS_PER_HANDLE,
  MAX_PAYLOAD_BYTES,
  MAX_REVISION,
  parseBackupBytes,
  ValidationError,
} from '../../../packages/schemas/index.ts';
import {
  createEnvelope,
  decryptRevision,
  disposeMaterial,
  encryptRevision,
  openEnvelope,
  VaultCryptoError,
} from '../../../packages/storage/src/vault-crypto.ts';
import { claimRecoverySlot } from '../../../packages/storage/src/recovery-slot.ts';
import { BackupError, EncryptedBackupService } from '../../../packages/storage/src/backup-service.ts';
import {
  InternalMigrationResealer,
  MAX_IN_PLACE_CHANGES,
  MAX_MIGRATION_STEPS,
  MigrationError,
  MigrationRegistry,
  RecordMigrationService,
} from '../../../packages/storage/src/migration-service.ts';
import { EncryptedVaultService, VaultStorageError } from '../../../packages/storage/src/vault-service.ts';

const ENC = new TextEncoder();
const DEC = new TextDecoder();
const FIXTURE = JSON.parse(
  await readFile(new URL('../../../packages/storage/test/fixtures/vault-python-v1.json', import.meta.url), 'utf8'),
);
const RECORD_KINDS = ['identity', 'preference', 'trade', 'chat', 'journal'];
const PASS_A = 'alpha-vault-passphrase-2027!';
const PASS_B = 'beta-fresh-recovery-pass-99!';

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randBytes(rng, length) {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = Math.floor(rng() * 256);
  return out;
}

function hexId(n) {
  return n.toString(16).padStart(32, '0');
}

function deferred() {
  let resolve;
  const promise = new Promise(res => {
    resolve = res;
  });
  return { promise, resolve };
}

function flipBase64url(b64u) {
  const bytes = Uint8Array.from(Buffer.from(b64u, 'base64url'));
  bytes[0] ^= 0x01;
  return encodeBase64url(bytes);
}

function makeRecord(n, kind = 'trade', schemaVersion = 1, text = `secret-payload-${n}`) {
  return {
    id: hexId(n),
    kind,
    schemaVersion,
    payload: encodeBase64url(ENC.encode(text)),
  };
}

function makeSnapshot(profileId, keyId, revision = 0, records = []) {
  return {
    format: 'p2p-offramp-private-records',
    version: 1,
    profileId,
    keyId,
    revision,
    records,
  };
}

/**
 * Deterministic real Web Crypto provider:
 * - Verifies exact PBKDF2-SHA256 600,000-iteration + AES-256-GCM non-extractable parameters on every deriveKey call.
 * - Executes genuine Web Crypto AES-256-GCM and SHA-256 with a fast 10-iteration PBKDF2 reduction (while Test 1 also
 *   exercises full 600,000-iteration real `webcrypto` directly against the independent Python fixture!).
 * - Supports deterministic seeded `getRandomValues`, optional scripted random chunks, and surgical hooks.
 */
function makeFastProvider(seed, opts = {}) {
  const rng = mulberry32(seed);
  const scripted = opts.chunks ? [...opts.chunks] : null;
  const stats = {
    deriveKeyCalls: 0,
    importKeyCalls: 0,
    encryptCalls: 0,
    decryptCalls: 0,
    digestCalls: 0,
    observedImportBuffers: [],
    observedEncryptPlaintexts: [],
    observedEncryptAlgs: [],
  };
  const hooks = {
    onDeriveKey: null,
    onEncrypt: null,
    onDecrypt: null,
    onDigest: null,
    onRandom: null,
  };
  const realIterations = opts.realIterations === true;

  const provider = {
    getRandomValues(target) {
      if (hooks.onRandom) {
        const res = hooks.onRandom(target);
        if (res !== undefined) return res;
      }
      if (scripted !== null && scripted.length > 0) {
        const next = scripted.shift();
        if (next.byteLength !== target.byteLength) {
          throw new Error(`scripted chunk mismatch: expected ${target.byteLength}, got ${next.byteLength}`);
        }
        target.set(next);
        return target;
      }
      target.set(randBytes(rng, target.byteLength));
      return target;
    },
    subtle: {
      async importKey(format, keyData, algorithm, extractable, keyUsages) {
        stats.importKeyCalls++;
        if (keyData instanceof Uint8Array) stats.observedImportBuffers.push(keyData);
        if (extractable !== false) throw new Error('keys must never be extractable');
        return webcrypto.subtle.importKey(format, keyData, algorithm, extractable, keyUsages);
      },
      async deriveKey(algorithm, baseKey, derivedKeyType, extractable, keyUsages) {
        stats.deriveKeyCalls++;
        if (
          algorithm?.name !== 'PBKDF2' ||
          algorithm?.hash !== 'SHA-256' ||
          algorithm?.iterations !== 600_000 ||
          derivedKeyType?.name !== 'AES-GCM' ||
          derivedKeyType?.length !== 256 ||
          extractable !== false ||
          keyUsages.length !== 2 ||
          keyUsages[0] !== 'encrypt' ||
          keyUsages[1] !== 'decrypt'
        ) {
          throw new Error('KDF parameters violated G02 specification');
        }
        if (hooks.onDeriveKey) {
          const res = await hooks.onDeriveKey(algorithm, baseKey, derivedKeyType, extractable, keyUsages);
          if (res !== undefined) return res;
        }
        const effectiveAlg = realIterations ? algorithm : { ...algorithm, iterations: 10 };
        return webcrypto.subtle.deriveKey(effectiveAlg, baseKey, derivedKeyType, extractable, keyUsages);
      },
      async encrypt(algorithm, key, data) {
        stats.encryptCalls++;
        stats.observedEncryptAlgs.push({
          name: algorithm?.name,
          ivLength: algorithm?.iv?.byteLength,
          tagLength: algorithm?.tagLength,
          aadText: algorithm?.additionalData ? DEC.decode(algorithm.additionalData) : null,
          dataLength: data?.byteLength,
        });
        if (data instanceof Uint8Array) stats.observedEncryptPlaintexts.push(data);
        if (hooks.onEncrypt) {
          const res = await hooks.onEncrypt(algorithm, key, data, () => webcrypto.subtle.encrypt(algorithm, key, data));
          if (res !== undefined) return res;
        }
        return webcrypto.subtle.encrypt(algorithm, key, data);
      },
      async decrypt(algorithm, key, data) {
        stats.decryptCalls++;
        if (hooks.onDecrypt) {
          const res = await hooks.onDecrypt(algorithm, key, data, () => webcrypto.subtle.decrypt(algorithm, key, data));
          if (res !== undefined) return res;
        }
        return webcrypto.subtle.decrypt(algorithm, key, data);
      },
      async digest(algorithm, data) {
        stats.digestCalls++;
        if (hooks.onDigest) {
          const res = await hooks.onDigest(algorithm, data);
          if (res !== undefined) return res;
        }
        return webcrypto.subtle.digest(algorithm, data);
      },
    },
  };

  return { provider, stats, hooks };
}

function makeMemoryStore() {
  const rows = new Map();
  const listeners = new Set();
  const calls = { get: 0, listProfileIds: 0, add: 0, compareAndSwap: 0, addWithSource: 0, close: 0, unsubscribed: 0 };
  const hooks = {
    onGet: null,
    onList: null,
    onAdd: null,
    onCas: null,
    onAddWithSource: null,
    afterAdd: null,
    afterCas: null,
    afterAddWithSource: null,
  };

  function checkOpts(options) {
    if (options?.signal?.aborted) throw new VaultStorageError('CANCELLED');
    try {
      options?.assertCurrent?.();
    } catch {
      throw new VaultStorageError('CANCELLED');
    }
  }

  const store = {
    async get(profileId) {
      calls.get++;
      if (hooks.onGet) {
        const res = await hooks.onGet(profileId);
        if (res !== undefined) return res;
      }
      const found = rows.get(profileId);
      return found === undefined ? undefined : structuredClone(found);
    },
    async listProfileIds() {
      calls.listProfileIds++;
      if (hooks.onList) {
        const res = await hooks.onList();
        if (res !== undefined) return res;
      }
      return Object.freeze({ profileIds: Object.freeze([...rows.keys()]), truncated: false });
    },
    async add(envelope, options) {
      calls.add++;
      if (hooks.onAdd) {
        const res = await hooks.onAdd(envelope, options);
        if (res !== undefined) return res;
      }
      checkOpts(options);
      if (rows.has(envelope.profileId)) throw new VaultStorageError('ALREADY_EXISTS');
      rows.set(envelope.profileId, structuredClone(envelope));
      if (hooks.afterAdd) await hooks.afterAdd(envelope, options);
    },
    async compareAndSwap(expected, next, options) {
      calls.compareAndSwap++;
      if (hooks.onCas) {
        const res = await hooks.onCas(expected, next, options);
        if (res !== undefined) return res;
      }
      checkOpts(options);
      const current = rows.get(expected.profileId);
      if (current === undefined || JSON.stringify(current) !== JSON.stringify(expected)) {
        throw new VaultStorageError('CONFLICT');
      }
      rows.set(next.profileId, structuredClone(next));
      if (hooks.afterCas) await hooks.afterCas(expected, next, options);
    },
    async addWithSource(source, next, options) {
      calls.addWithSource++;
      if (hooks.onAddWithSource) {
        const res = await hooks.onAddWithSource(source, next, options);
        if (res !== undefined) return res;
      }
      checkOpts(options);
      const current = rows.get(source.profileId);
      if (current === undefined || JSON.stringify(current) !== JSON.stringify(source)) {
        throw new VaultStorageError('CONFLICT');
      }
      if (rows.has(next.profileId)) throw new VaultStorageError('ALREADY_EXISTS');
      rows.set(next.profileId, structuredClone(next));
      if (hooks.afterAddWithSource) await hooks.afterAddWithSource(source, next, options);
    },
    subscribeInvalidation(listener) {
      listeners.add(listener);
      return () => {
        if (listeners.delete(listener)) calls.unsubscribed++;
      };
    },
    close() {
      calls.close++;
    },
  };

  return {
    store,
    rows,
    calls,
    hooks,
    listenerCount: () => listeners.size,
    invalidate() {
      for (const fn of [...listeners]) fn();
    },
  };
}

function makeRegistryForVersions(currentMap, maxVersion, extra = {}) {
  const schemas = [];
  const migrations = [];
  for (const kind of RECORD_KINDS) {
    const cap = maxVersion[kind] ?? currentMap[kind];
    for (let v = 1; v <= cap; v++) {
      schemas.push({
        kind,
        version: v,
        validate(bytes) {
          if (extra.schemaValidate) return extra.schemaValidate(kind, v, bytes);
          if (v === 1) return bytes.byteLength > 0;
          const text = DEC.decode(bytes);
          return text.startsWith(`v${v}:`);
        },
      });
    }
    for (let v = 1; v < cap; v++) {
      if (extra.skipStep && extra.skipStep(kind, v)) continue;
      migrations.push({
        kind,
        fromVersion: v,
        toVersion: v + 1,
        migrate(bytes) {
          if (extra.stepMigrate) return extra.stepMigrate(kind, v, bytes);
          const prev = DEC.decode(bytes);
          return ENC.encode(`v${v + 1}:${prev}`);
        },
      });
    }
  }
  return new MigrationRegistry(currentMap, schemas, migrations);
}

async function expectError(work, ErrorType, expectedCode, msg) {
  let caught = null;
  try {
    await work();
  } catch (err) {
    caught = err;
  }
  assert.equal(caught instanceof ErrorType, true, `${msg} (expected ${ErrorType.name}, got ${String(caught)})`);
  assert.equal(caught.code, expectedCode, `${msg} (code: got ${caught?.code})`);
  return caught;
}

// ============================================================================
// TEST 1: vault-crypto.ts & recovery-slot.ts — Full 600k Fixture, AAD, Zeroization, decryptRevision & encryptRevision
// ============================================================================
test('PBT: vault-crypto.ts & recovery-slot.ts AAD binding, zeroization, decryptRevision, attempt budget & slot invariants', async () => {
  const seed = 0x81b2c001;
  const tag = `seed=0x${seed.toString(16)} tag=storage-vault-crypto`;

  // 1. recovery-slot.ts: single-holder exclusion, idempotent stale release must NOT release next holder!
  const rel1 = claimRecoverySlot();
  assert.equal(typeof rel1, 'function', `${tag}: first claimRecoverySlot acquires slot`);
  try {
    assert.equal(claimRecoverySlot(), undefined, `${tag}: second concurrent claimRecoverySlot returns undefined`);
    rel1();
    const rel2 = claimRecoverySlot();
    assert.equal(typeof rel2, 'function', `${tag}: claim after release succeeds`);
    try {
      rel1(); // stale double-release MUST NOT clear rel2's token!
      assert.equal(claimRecoverySlot(), undefined, `${tag}: stale release does not clear subsequent holder token`);
    } finally {
      rel2();
    }
    const rel3 = claimRecoverySlot();
    assert.equal(typeof rel3, 'function', `${tag}: releasing active holder restores slot`);
    rel3();
  } finally {
    rel1();
  }

  // 2. VaultCryptoError messages & requireProvider refusal matrix!
  const authErr = new VaultCryptoError('AUTHENTICATION_FAILED');
  const lockErr = new VaultCryptoError('LOCKED');
  const rekeyErr = new VaultCryptoError('REKEY_REQUIRED');
  const unsupErr = new VaultCryptoError('UNSUPPORTED_ENVIRONMENT');
  assert.equal(
    authErr.name === 'VaultCryptoError' && authErr.message === 'Vault authentication failed.' &&
      lockErr.message === 'Vault operation unavailable.' && rekeyErr.message === 'Vault operation unavailable.' &&
      unsupErr.message === 'Vault operation unavailable.',
    true,
    `${tag}: VaultCryptoError names and fixed messages exact`,
  );

  const validSnap0 = makeSnapshot(hexId(1), hexId(2), 0, [makeRecord(10, 'trade')]);
  const throwingSubtleProvider = {
    getRandomValues: () => new Uint8Array(1),
    get subtle() { throw new Error('subtle-trap'); },
  };
  const makeMissingMethodProvider = (omitKey, subSeed) => {
    const base = makeFastProvider(subSeed);
    const subtleCopy = {
      importKey: base.provider.subtle.importKey,
      deriveKey: base.provider.subtle.deriveKey,
      encrypt: base.provider.subtle.encrypt,
      decrypt: base.provider.subtle.decrypt,
    };
    delete subtleCopy[omitKey];
    return {
      provider: { getRandomValues: base.provider.getRandomValues, subtle: subtleCopy },
      stats: base.stats,
    };
  };
  for (const [label, badProvider, stats] of [
    ['null', null, null],
    ['no-rng', { subtle: webcrypto.subtle }, null],
    ['no-subtle', { getRandomValues: webcrypto.getRandomValues.bind(webcrypto) }, null],
    ...['importKey', 'deriveKey', 'encrypt', 'decrypt'].map((k, idx) => {
      const m = makeMissingMethodProvider(k, seed + 100 + idx);
      return [`no-${k}`, m.provider, m.stats];
    }),
    ['throwing-subtle', throwingSubtleProvider, null],
  ]) {
    await expectError(() => createEnvelope(validSnap0, PASS_A, badProvider), VaultCryptoError, 'UNSUPPORTED_ENVIRONMENT', `${tag}: createEnvelope bad provider (${label})`);
    await expectError(() => openEnvelope(FIXTURE.envelope, PASS_A, badProvider), VaultCryptoError, 'UNSUPPORTED_ENVIRONMENT', `${tag}: openEnvelope bad provider (${label})`);
    if (stats) {
      assert.equal(
        stats.deriveKeyCalls === 0 && stats.encryptCalls === 0 && stats.decryptCalls === 0,
        true,
        `${tag}: requireProvider (${label}) rejected before any crypto calls`,
      );
    }
  }

  // 3. Real 600,000-iteration Web Crypto bit-for-bit compatibility with independent Python fixture!
  const fixtureChunks = FIXTURE.randomChunksHex.map(h => Uint8Array.from(Buffer.from(h, 'hex')));
  const realFx = makeFastProvider(seed, { chunks: fixtureChunks, realIterations: true });
  let createdRawKeyBuf = null;
  let rand32Count = 0;
  realFx.hooks.onRandom = target => {
    if (target.byteLength === 32) {
      rand32Count++;
      if (rand32Count === 1) createdRawKeyBuf = target;
    }
    return undefined;
  };
  const createdFx = await createEnvelope(FIXTURE.snapshot, FIXTURE.passphrase, realFx.provider);
  realFx.hooks.onRandom = null;
  try {
    assert.deepEqual(createdFx.envelope, FIXTURE.envelope, `${tag}: real 600k Web Crypto matches Python fixture bit-for-bit`);
    assert.equal(
      Object.isFrozen(createdFx.material) && createdFx.material.profileId === FIXTURE.snapshot.profileId &&
        createdFx.material.keyId === FIXTURE.snapshot.keyId &&
        JSON.stringify(Object.keys(createdFx.material).sort()) === JSON.stringify(['keyId', 'profileId']),
      true,
      `${tag}: UnlockedMaterial frozen & opaque`,
    );
    // Verify exact wrapAAD, snapshotAAD, tagLength=128, ivLength=12, and buffer zeroization!
    assert.equal(realFx.stats.observedEncryptAlgs.length, 2, `${tag}: createEnvelope performs exactly 2 AES-GCM encryptions`);
    const [wrapAlg, snapAlg] = realFx.stats.observedEncryptAlgs;
    assert.equal(
      wrapAlg.name === 'AES-GCM' && wrapAlg.ivLength === 12 && wrapAlg.tagLength === 128 && wrapAlg.dataLength === 32 &&
        wrapAlg.aadText === JSON.stringify(['p2p-offramp', 'vault-key', 1, FIXTURE.snapshot.profileId, FIXTURE.snapshot.keyId, 'PBKDF2-SHA256', 600000, FIXTURE.envelope.wrappedKey.salt]),
      true,
      `${tag}: wrapAAD, IV, key length & tagLength exact`,
    );
    assert.equal(
      snapAlg.name === 'AES-GCM' && snapAlg.ivLength === 12 && snapAlg.tagLength === 128 &&
        snapAlg.aadText === JSON.stringify(['p2p-offramp', 'vault-snapshot', 1, FIXTURE.snapshot.profileId, FIXTURE.snapshot.keyId, 0]),
      true,
      `${tag}: snapshotAAD, IV & tagLength exact`,
    );
    assert.equal(
      createdRawKeyBuf !== null && createdRawKeyBuf.every(v => v === 0) &&
        realFx.stats.observedImportBuffers.length >= 2 &&
        realFx.stats.observedImportBuffers.every(b => b.every(v => v === 0)) &&
        realFx.stats.observedEncryptPlaintexts.length >= 2 &&
        realFx.stats.observedEncryptPlaintexts.every(b => b.every(v => v === 0)),
      true,
      `${tag}: createEnvelope zeroes password, rawKey & plaintext copies`,
    );
  } finally {
    disposeMaterial(createdFx.material);
  }

  // Real 600k openEnvelope round-trip!
  const openedReal = await openEnvelope(FIXTURE.envelope, FIXTURE.passphrase, webcrypto);
  try {
    assert.deepEqual(openedReal.snapshot, FIXTURE.snapshot, `${tag}: real 600k openEnvelope matches Python fixture`);
  } finally {
    disposeMaterial(openedReal.material);
  }

  // 4. Pre-crypto validation bounds (malformed snapshot, revision !== 0, empty passphrase on create/open, invalid envelope before KDF)!
  const fast1 = makeFastProvider(seed + 1);
  const dBeforeBad = fast1.stats.deriveKeyCalls;
  const eBeforeBad = fast1.stats.encryptCalls;
  await expectError(
    () => createEnvelope({ ...validSnap0, profileId: 'bad' }, PASS_A, fast1.provider),
    ValidationError,
    'INVALID_INPUT',
    `${tag}: createEnvelope rejects malformed snapshot before crypto`,
  );
  await expectError(
    () => createEnvelope(makeSnapshot(hexId(1), hexId(2), 1, []), PASS_A, fast1.provider),
    ValidationError,
    'INVALID_INPUT',
    `${tag}: createEnvelope rejects revision !== 0 before crypto`,
  );
  await expectError(
    () => createEnvelope(validSnap0, '', fast1.provider),
    ValidationError,
    'INVALID_INPUT',
    `${tag}: createEnvelope rejects empty passphrase before KDF`,
  );
  await expectError(
    () => openEnvelope(FIXTURE.envelope, '', fast1.provider),
    ValidationError,
    'INVALID_INPUT',
    `${tag}: openEnvelope rejects empty passphrase before KDF`,
  );
  const badIterEnv = structuredClone(FIXTURE.envelope);
  badIterEnv.wrappedKey.iterations = 599_999;
  await expectError(
    () => openEnvelope(badIterEnv, FIXTURE.passphrase, fast1.provider),
    ValidationError,
    'INVALID_INPUT',
    `${tag}: openEnvelope rejects wrong iterations before KDF`,
  );
  assert.equal(fast1.stats.deriveKeyCalls === dBeforeBad && fast1.stats.encryptCalls === eBeforeBad, true, `${tag}: invalid create/open made 0 KDF & 0 encrypt calls`);

  // 5. Complete fast-provider AAD tamper, wrong passphrase, zeroization on openEnvelope (success & failure), defensive copy, rawKey length !== 32, inner mismatch & NotSupportedError!
  const fast2 = makeFastProvider(seed + 2);
  const sealed = await createEnvelope(validSnap0, PASS_A, fast2.provider);
  const env0 = structuredClone(sealed.envelope);
  // Immediately mutate sealed.envelope (wrappedKey.salt & revision) to verify material() defensively cloned envelope!
  sealed.envelope.wrappedKey.salt = flipBase64url(sealed.envelope.wrappedKey.salt);
  sealed.envelope.revision = 99;
  try {
    // Dedicated zeroization check for openEnvelope on BOTH success and failure (password, rawKey, plain & secrets)!
    const fastZeroOpen = makeFastProvider(seed + 20);
    const openDecryptViews = [];
    fastZeroOpen.hooks.onDecrypt = async (_alg, _k, _d, orig) => {
      const ab = await orig();
      openDecryptViews.push(new Uint8Array(ab));
      return ab;
    };
    const zeroOpened = await openEnvelope(env0, PASS_A, fastZeroOpen.provider);
    try {
      assert.deepEqual(zeroOpened.snapshot, validSnap0, `${tag}: openEnvelope zeroization happy path matches`);
    } finally {
      disposeMaterial(zeroOpened.material);
    }
    const tamperedSnapCt = structuredClone(env0);
    tamperedSnapCt.snapshot.ciphertext = flipBase64url(tamperedSnapCt.snapshot.ciphertext);
    await expectError(
      () => openEnvelope(tamperedSnapCt, PASS_A, fastZeroOpen.provider),
      VaultCryptoError,
      'AUTHENTICATION_FAILED',
      `${tag}: openEnvelope tampered ciphertext fails after unwrapping rawKey`,
    );
    assert.equal(
      fastZeroOpen.stats.observedImportBuffers.length >= 4 &&
        fastZeroOpen.stats.observedImportBuffers.every(b => b.every(v => v === 0)) &&
        openDecryptViews.length >= 3 &&
        openDecryptViews.every(b => b.every(v => v === 0)),
      true,
      `${tag}: openEnvelope zeroes password, rawKey, plain & secret copies on success and failure`,
    );

    // Defensive envelope clone inside openEnvelope -> material(): mutating input envCopy after openEnvelope cannot corrupt handle state!
    const envCopy = structuredClone(env0);
    const openedCopy = await openEnvelope(envCopy, PASS_A, fast2.provider);
    envCopy.wrappedKey.salt = flipBase64url(envCopy.wrappedKey.salt);
    envCopy.revision = 99;
    try {
      const copyDec = await decryptRevision(openedCopy.material, env0);
      assert.deepEqual(copyDec, validSnap0, `${tag}: openEnvelope defensive clone protects decryptRevision from caller mutation`);
      const copyNext = await encryptRevision(openedCopy.material, makeSnapshot(validSnap0.profileId, validSnap0.keyId, 1, []), 0);
      assert.equal(copyNext.wrappedKey.salt === env0.wrappedKey.salt && copyNext.revision === 1, true, `${tag}: openEnvelope defensive clone protects encryptRevision from caller mutation`);
    } finally {
      disposeMaterial(openedCopy.material);
    }

    await expectError(() => openEnvelope(env0, PASS_B, fast2.provider), VaultCryptoError, 'AUTHENTICATION_FAILED', `${tag}: wrong passphrase -> AUTHENTICATION_FAILED`);
    for (const [label, mutate] of [
      ['profileId', e => { e.profileId = hexId(99); }],
      ['keyId', e => { e.keyId = hexId(98); }],
      ['revision', e => { e.revision = 1; }],
      ['wrappedKey.salt', e => { e.wrappedKey.salt = flipBase64url(e.wrappedKey.salt); }],
      ['wrappedKey.nonce', e => { e.wrappedKey.nonce = flipBase64url(e.wrappedKey.nonce); }],
      ['wrappedKey.ciphertext', e => { e.wrappedKey.ciphertext = flipBase64url(e.wrappedKey.ciphertext); }],
      ['snapshot.nonce', e => { e.snapshot.nonce = flipBase64url(e.snapshot.nonce); }],
      ['snapshot.ciphertext', e => { e.snapshot.ciphertext = flipBase64url(e.snapshot.ciphertext); }],
    ]) {
      const tampered = structuredClone(env0);
      mutate(tampered);
      await expectError(() => openEnvelope(tampered, PASS_A, fast2.provider), VaultCryptoError, 'AUTHENTICATION_FAILED', `${tag}: openEnvelope tampered ${label} -> AUTHENTICATION_FAILED`);
    }

    // rawKey.length !== 32 on wrappedKey decrypt -> AUTHENTICATION_FAILED before AES-GCM importKey!
    const fastShortKey = makeFastProvider(seed + 3);
    fastShortKey.hooks.onDecrypt = async () => new Uint8Array(31).buffer;
    await expectError(() => openEnvelope(env0, PASS_A, fastShortKey.provider), VaultCryptoError, 'AUTHENTICATION_FAILED', `${tag}: 31-byte unwrapped key -> AUTHENTICATION_FAILED`);
    assert.equal(fastShortKey.stats.importKeyCalls, 1, `${tag}: only PBKDF2 importKey ran when unwrapped key length !== 32`);

    // Inner snapshot header mismatches (profileId, keyId, revision) on openEnvelope -> AUTHENTICATION_FAILED!
    for (const [label, patch] of [
      ['inner-profileId', { profileId: hexId(77) }],
      ['inner-keyId', { keyId: hexId(76) }],
      ['inner-revision', { revision: 1 }],
    ]) {
      const fastInner = makeFastProvider(seed + 4);
      let decStep = 0;
      fastInner.hooks.onDecrypt = async (_alg, _k, _d, orig) => {
        decStep++;
        if (decStep === 1) return orig();
        return encodeSnapshot({ ...validSnap0, ...patch }).buffer;
      };
      await expectError(() => openEnvelope(env0, PASS_A, fastInner.provider), VaultCryptoError, 'AUTHENTICATION_FAILED', `${tag}: openEnvelope ${label} mismatch -> AUTHENTICATION_FAILED`);
    }

    // NotSupportedError -> UNSUPPORTED_ENVIRONMENT vs OperationError -> AUTHENTICATION_FAILED!
    const fastNotSup = makeFastProvider(seed + 5);
    fastNotSup.hooks.onDeriveKey = async () => { throw new DOMException('unsupported-kdf', 'NotSupportedError'); };
    await expectError(() => openEnvelope(env0, PASS_A, fastNotSup.provider), VaultCryptoError, 'UNSUPPORTED_ENVIRONMENT', `${tag}: openEnvelope NotSupportedError -> UNSUPPORTED_ENVIRONMENT`);
    fastNotSup.hooks.onDeriveKey = async () => { throw new DOMException('op-fail', 'OperationError'); };
    await expectError(() => openEnvelope(env0, PASS_A, fastNotSup.provider), VaultCryptoError, 'AUTHENTICATION_FAILED', `${tag}: openEnvelope OperationError -> AUTHENTICATION_FAILED`);

    // getRandomValues throw -> UNSUPPORTED_ENVIRONMENT!
    const fastBadRng = makeFastProvider(seed + 6);
    fastBadRng.hooks.onRandom = () => { throw new Error('entropy-dead'); };
    await expectError(() => createEnvelope(validSnap0, PASS_A, fastBadRng.provider), VaultCryptoError, 'UNSUPPORTED_ENVIRONMENT', `${tag}: createEnvelope RNG failure -> UNSUPPORTED_ENVIRONMENT`);

    // 6. encryptRevision & decryptRevision full matrix (including exact snapshotAAD, plaintext zeroization on success & failure)!
    const snap1 = makeSnapshot(validSnap0.profileId, validSnap0.keyId, 1, [makeRecord(10, 'trade'), makeRecord(11, 'chat')]);
    const plainStart = fast2.stats.observedEncryptPlaintexts.length;
    const env1 = await encryptRevision(sealed.material, snap1, 0);
    const rev1Alg = fast2.stats.observedEncryptAlgs.at(-1);
    assert.equal(
      rev1Alg.name === 'AES-GCM' && rev1Alg.ivLength === 12 && rev1Alg.tagLength === 128 &&
        rev1Alg.aadText === JSON.stringify(['p2p-offramp', 'vault-snapshot', 1, validSnap0.profileId, validSnap0.keyId, 1]),
      true,
      `${tag}: encryptRevision binds exact snapshotAAD, IV & tagLength`,
    );
    assert.deepEqual(env1.wrappedKey, env0.wrappedKey, `${tag}: encryptRevision preserves original wrappedKey despite prior caller mutation`);
    assert.equal(env1.revision, 1, `${tag}: encryptRevision increments revision to 1`);
    // Also check plaintext zeroization on failing encryptRevision!
    fast2.hooks.onEncrypt = async () => { throw new Error('enc-fail-zero-check'); };
    await expectError(
      () => encryptRevision(sealed.material, snap1, 0),
      VaultCryptoError,
      'UNSUPPORTED_ENVIRONMENT',
      `${tag}: failing encryptRevision -> UNSUPPORTED_ENVIRONMENT`,
    );
    fast2.hooks.onEncrypt = null;
    assert.equal(
      fast2.stats.observedEncryptPlaintexts.length === plainStart + 2 &&
        fast2.stats.observedEncryptPlaintexts.slice(plainStart).every(b => b.every(v => v === 0)),
      true,
      `${tag}: encryptRevision zeroes plaintext copies on both success and failure`,
    );
    // Defensive wrappedKey copy: mutating returned env1.wrappedKey does NOT mutate internal handle state!
    const savedSalt = env1.wrappedKey.salt;
    env1.wrappedKey.salt = flipBase64url(savedSalt);
    const snap2 = makeSnapshot(validSnap0.profileId, validSnap0.keyId, 2, [makeRecord(11, 'chat')]);
    const env2 = await encryptRevision(sealed.material, snap2, 1);
    assert.equal(env2.wrappedKey.salt, savedSalt, `${tag}: mutating returned wrappedKey does not corrupt handle state`);
    env1.wrappedKey.salt = savedSalt;

    // decryptRevision happy path (plus plain zeroization) & pre-decrypt validation/binding refusals (0 decrypt calls)!
    const decPlainViews = [];
    fast2.hooks.onDecrypt = async (_alg, _k, _d, orig) => {
      const ab = await orig();
      decPlainViews.push(new Uint8Array(ab));
      return ab;
    };
    const dec1 = await decryptRevision(sealed.material, env1);
    fast2.hooks.onDecrypt = null;
    assert.deepEqual(dec1, snap1, `${tag}: decryptRevision decrypts env1 exactly`);
    assert.equal(decPlainViews.length === 1 && decPlainViews[0].every(v => v === 0), true, `${tag}: decryptRevision zeroes plaintext buffer`);
    const decCallsBefore = fast2.stats.decryptCalls;
    await expectError(() => decryptRevision(sealed.material, { bad: true }), ValidationError, 'INVALID_INPUT', `${tag}: decryptRevision rejects malformed envelope before decrypt`);
    for (const [label, mutate] of [
      ['wrong-profile', e => { e.profileId = hexId(55); }],
      ['wrong-key', e => { e.keyId = hexId(54); }],
      ['wrong-wrappedKey', e => { e.wrappedKey.salt = flipBase64url(e.wrappedKey.salt); }],
    ]) {
      const badEnv = structuredClone(env1);
      mutate(badEnv);
      await expectError(() => decryptRevision(sealed.material, badEnv), VaultCryptoError, 'AUTHENTICATION_FAILED', `${tag}: decryptRevision refuses ${label} before subtle.decrypt`);
    }
    assert.equal(fast2.stats.decryptCalls, decCallsBefore, `${tag}: decryptRevision malformed/binding mismatches made 0 subtle.decrypt calls`);

    // decryptRevision revision AAD mismatch fails inside real AES-GCM subtle.decrypt itself (OperationError) before decodeSnapshot!
    let decAadText = null;
    let decAadTagLen = null;
    let decAadErrorName = null;
    fast2.hooks.onDecrypt = async (alg, _k, _d, orig) => {
      decAadText = alg?.additionalData ? DEC.decode(alg.additionalData) : null;
      decAadTagLen = alg?.tagLength;
      try {
        return await orig();
      } catch (err) {
        decAadErrorName = err?.name ?? null;
        throw err;
      }
    };
    await expectError(
      () => decryptRevision(sealed.material, { ...env1, revision: 2 }),
      VaultCryptoError,
      'AUTHENTICATION_FAILED',
      `${tag}: decryptRevision altered revision rejected by AES-GCM AAD`,
    );
    fast2.hooks.onDecrypt = null;
    assert.equal(
      decAadErrorName === 'OperationError' && decAadTagLen === 128 &&
        decAadText === JSON.stringify(['p2p-offramp', 'vault-snapshot', 1, env1.profileId, env1.keyId, 2]),
      true,
      `${tag}: decryptRevision passes exact revision-bound snapshotAAD & tagLength=128 to AES-GCM`,
    );

    // decryptRevision tampered ciphertext/nonce -> AUTHENTICATION_FAILED; inner mismatch -> AUTHENTICATION_FAILED; NotSupportedError -> UNSUPPORTED_ENVIRONMENT!
    const badCtEnv = structuredClone(env1);
    badCtEnv.snapshot.ciphertext = flipBase64url(badCtEnv.snapshot.ciphertext);
    await expectError(() => decryptRevision(sealed.material, badCtEnv), VaultCryptoError, 'AUTHENTICATION_FAILED', `${tag}: decryptRevision tampered ciphertext -> AUTHENTICATION_FAILED`);
    const badNonceEnv = structuredClone(env1);
    badNonceEnv.snapshot.nonce = flipBase64url(badNonceEnv.snapshot.nonce);
    await expectError(() => decryptRevision(sealed.material, badNonceEnv), VaultCryptoError, 'AUTHENTICATION_FAILED', `${tag}: decryptRevision tampered nonce -> AUTHENTICATION_FAILED`);
    for (const [label, patch] of [
      ['inner-profileId', { profileId: hexId(71) }],
      ['inner-keyId', { keyId: hexId(72) }],
      ['inner-revision', { revision: 9 }],
    ]) {
      fast2.hooks.onDecrypt = async () => encodeSnapshot({ ...snap1, ...patch }).buffer;
      await expectError(() => decryptRevision(sealed.material, env1), VaultCryptoError, 'AUTHENTICATION_FAILED', `${tag}: decryptRevision ${label} mismatch -> AUTHENTICATION_FAILED`);
    }
    fast2.hooks.onDecrypt = async () => { throw new DOMException('no-aes', 'NotSupportedError'); };
    await expectError(() => decryptRevision(sealed.material, env1), VaultCryptoError, 'UNSUPPORTED_ENVIRONMENT', `${tag}: decryptRevision NotSupportedError -> UNSUPPORTED_ENVIRONMENT`);
    fast2.hooks.onDecrypt = null;

    // Forged handle rejected LOCKED on encryptRevision & decryptRevision!
    await expectError(() => decryptRevision({ ...sealed.material }, env1), VaultCryptoError, 'LOCKED', `${tag}: decryptRevision forged handle -> LOCKED`);
    await expectError(() => encryptRevision({ ...sealed.material }, snap1, 0), VaultCryptoError, 'LOCKED', `${tag}: encryptRevision forged handle -> LOCKED`);
  } finally {
    disposeMaterial(sealed.material);
  }
  // Post-dispose rejected LOCKED!
  await expectError(() => decryptRevision(sealed.material, env0), VaultCryptoError, 'LOCKED', `${tag}: decryptRevision disposed handle -> LOCKED`);
  await expectError(() => encryptRevision(sealed.material, makeSnapshot(validSnap0.profileId, validSnap0.keyId, 1, []), 0), VaultCryptoError, 'LOCKED', `${tag}: encryptRevision disposed handle -> LOCKED`);

  // 7. encryptRevision bounds: expectedRevision < state.envelope.revision, non-safe-int above MAX_REVISION, >= MAX_REVISION, snapshot mismatch, exact attempt budget (create=1 vs open=0), and in-flight disposal!
  const fastBudget = makeFastProvider(seed + 7);
  const createdB = await createEnvelope(validSnap0, PASS_A, fastBudget.provider);
  let openedB = null;
  try {
    const snap1 = makeSnapshot(validSnap0.profileId, validSnap0.keyId, 1, []);
    const env1 = await encryptRevision(createdB.material, snap1, 0);
    const snap2 = makeSnapshot(validSnap0.profileId, validSnap0.keyId, 2, []);
    const env2 = await encryptRevision(createdB.material, snap2, 1);
    openedB = await openEnvelope(env2, PASS_A, fastBudget.provider);

    // Opened at revision 2: expectedRevision < 2 -> ValidationError; non-int (both below & above MAX_REVISION, plus Infinity) -> ValidationError; >= MAX_REVISION -> REKEY_REQUIRED!
    await expectError(() => encryptRevision(openedB.material, snap2, 1), ValidationError, 'INVALID_INPUT', `${tag}: expectedRevision < state.envelope.revision -> ValidationError`);
    await expectError(() => encryptRevision(openedB.material, snap2, 2.5), ValidationError, 'INVALID_INPUT', `${tag}: float expectedRevision -> ValidationError`);
    await expectError(() => encryptRevision(openedB.material, snap2, MAX_REVISION + 0.5), ValidationError, 'INVALID_INPUT', `${tag}: non-int expectedRevision above MAX_REVISION -> ValidationError (not REKEY_REQUIRED)`);
    await expectError(() => encryptRevision(openedB.material, snap2, Number.POSITIVE_INFINITY), ValidationError, 'INVALID_INPUT', `${tag}: Infinity expectedRevision -> ValidationError (not REKEY_REQUIRED)`);
    await expectError(() => encryptRevision(openedB.material, snap2, MAX_REVISION), VaultCryptoError, 'REKEY_REQUIRED', `${tag}: expectedRevision === MAX_REVISION -> REKEY_REQUIRED`);
    await expectError(() => encryptRevision(openedB.material, makeSnapshot(validSnap0.profileId, validSnap0.keyId, 4, []), 2), ValidationError, 'INVALID_INPUT', `${tag}: snapshot.revision !== expectedRevision + 1 -> ValidationError`);
    await expectError(() => encryptRevision(openedB.material, makeSnapshot(hexId(91), validSnap0.keyId, 3, []), 2), ValidationError, 'INVALID_INPUT', `${tag}: snapshot.profileId mismatch -> ValidationError`);
    await expectError(() => encryptRevision(openedB.material, makeSnapshot(validSnap0.profileId, hexId(92), 3, []), 2), ValidationError, 'INVALID_INPUT', `${tag}: snapshot.keyId mismatch -> ValidationError`);
    const encBeforeMalformedRev = fastBudget.stats.encryptCalls;
    await expectError(
      () => encryptRevision(openedB.material, makeSnapshot(validSnap0.profileId, validSnap0.keyId, 3, [{ ...makeRecord(1), id: 'bad' }]), 2),
      ValidationError,
      'INVALID_INPUT',
      `${tag}: encryptRevision rejects malformed snapshot record before crypto`,
    );
    assert.equal(fastBudget.stats.encryptCalls, encBeforeMalformedRev, `${tag}: malformed encryptRevision snapshot made 0 encrypt calls`);

    // Exact attempt budget on createEnvelope handle (starts at 1, already did 2 encryptions -> attempts=3 -> 4093 left)!
    fastBudget.hooks.onEncrypt = async () => { throw new Error('sim-fail'); };
    const snap3 = makeSnapshot(validSnap0.profileId, validSnap0.keyId, 3, []);
    let createdFails = 0;
    for (let i = 0; i < MAX_ENCRYPTIONS_PER_HANDLE - 3; i++) {
      await expectError(() => encryptRevision(createdB.material, snap3, 2), VaultCryptoError, 'UNSUPPORTED_ENVIRONMENT', `${tag}: created handle attempt ${i + 4} fails UNSUPPORTED_ENVIRONMENT`);
      createdFails++;
    }
    assert.equal(createdFails, MAX_ENCRYPTIONS_PER_HANDLE - 3, `${tag}: created handle starts attempts=1 (exact remaining budget)`);
    await expectError(() => encryptRevision(createdB.material, snap3, 2), VaultCryptoError, 'REKEY_REQUIRED', `${tag}: created handle hits exact MAX_ENCRYPTIONS_PER_HANDLE -> REKEY_REQUIRED`);

    // Exact attempt budget on openEnvelope handle (starts at 0 -> full 4096 attempts before REKEY_REQUIRED)!
    const encCallsBeforeOpenBudget = fastBudget.stats.encryptCalls;
    for (let i = 0; i < MAX_ENCRYPTIONS_PER_HANDLE; i++) {
      await expectError(() => encryptRevision(openedB.material, snap3, 2), VaultCryptoError, 'UNSUPPORTED_ENVIRONMENT', `${tag}: opened handle attempt ${i + 1}`);
    }
    assert.equal(fastBudget.stats.encryptCalls - encCallsBeforeOpenBudget, MAX_ENCRYPTIONS_PER_HANDLE, `${tag}: opened handle starts attempts=0 and allows exact 4096 attempts`);
    await expectError(() => encryptRevision(openedB.material, snap3, 2), VaultCryptoError, 'REKEY_REQUIRED', `${tag}: opened handle 4097th attempt -> REKEY_REQUIRED`);
    assert.equal(fastBudget.stats.encryptCalls - encCallsBeforeOpenBudget, MAX_ENCRYPTIONS_PER_HANDLE, `${tag}: REKEY_REQUIRED made 0 extra subtle.encrypt calls`);

    // In-flight disposal during subtle.encrypt suppresses result with LOCKED!
    fastBudget.hooks.onEncrypt = null;
    const openedDisp = await openEnvelope(env1, PASS_A, fastBudget.provider);
    try {
      const encIn = deferred();
      const encHold = deferred();
      fastBudget.hooks.onEncrypt = async (_alg, _k, _d, orig) => {
        const res = await orig();
        encIn.resolve();
        await encHold.promise;
        return res;
      };
      const inFlightEnc = encryptRevision(openedDisp.material, snap2, 1);
      await encIn.promise;
      disposeMaterial(openedDisp.material);
      encHold.resolve();
      await expectError(() => inFlightEnc, VaultCryptoError, 'LOCKED', `${tag}: in-flight disposeMaterial rejects encryptRevision with LOCKED`);
    } finally {
      fastBudget.hooks.onEncrypt = null;
      disposeMaterial(openedDisp.material);
    }
  } finally {
    fastBudget.hooks.onEncrypt = null;
    if (openedB) disposeMaterial(openedB.material);
    disposeMaterial(createdB.material);
  }
});

// ============================================================================
// TEST 2: backup-service.ts — BackupError, Slot, Export/Restore, Invalidation, Guards & Post-Add Durability
// ============================================================================
test('PBT: EncryptedBackupService error normalization, slot exclusion, exportWithStatus, restore & durability invariants', async () => {
  const seed = 0x81b2c002;
  const tag = `seed=0x${seed.toString(16)} tag=storage-backup-service`;

  // 1. BackupError fixed messages, retryable flags & unknown/prototype-key fallback!
  for (const [code, expectedRetryable] of [
    ['STORAGE_UNAVAILABLE', true],
    ['QUOTA_EXCEEDED', true],
    ['CHECKSUM_MISMATCH', false],
    ['BUSY', false],
    ['AUTHENTICATION_FAILED', false],
    ['LOCKED', false],
    ['CANCELLED', false],
    ['ALREADY_EXISTS', false],
  ]) {
    const err = new BackupError(code);
    assert.equal(err.name === 'BackupError' && err.code === code && err.retryable === expectedRetryable && err.message.length > 0, true, `${tag}: BackupError(${code}) exact`);
  }
  const fallbackErr = new BackupError('toString');
  assert.equal(fallbackErr.code === 'STORAGE_UNAVAILABLE' && fallbackErr.retryable === true, true, `${tag}: BackupError unknown/proto key falls back to STORAGE_UNAVAILABLE`);

  // 2. Store ownership, dispose() idempotence & closed-before-signal/slot precedence!
  const memOwned = makeMemoryStore();
  const fp = makeFastProvider(seed);
  const ownedSvc = new EncryptedBackupService(memOwned.store, fp.provider, { ownsStore: true });
  try {
    assert.equal(memOwned.listenerCount(), 1, `${tag}: backup service subscribes invalidation`);
    ownedSvc.dispose();
    ownedSvc.dispose(); // idempotent!
    assert.equal(memOwned.calls.close === 1 && memOwned.calls.unsubscribed === 1 && memOwned.listenerCount() === 0, true, `${tag}: ownsStore=true closes store once & unsubscribes`);
    const preAbOwned = new AbortController();
    preAbOwned.abort();
    await expectError(() => ownedSvc.export(hexId(1)), BackupError, 'LOCKED', `${tag}: post-dispose export -> LOCKED`);
    await expectError(() => ownedSvc.export(hexId(1), preAbOwned.signal), BackupError, 'LOCKED', `${tag}: post-dispose export precedes pre-aborted signal -> LOCKED`);
    await expectError(() => ownedSvc.export(hexId(1), {}), BackupError, 'LOCKED', `${tag}: post-dispose export precedes invalid signal -> LOCKED`);
    const slotClosed = claimRecoverySlot();
    try {
      await expectError(() => ownedSvc.export(hexId(1)), BackupError, 'LOCKED', `${tag}: post-dispose export precedes BUSY slot -> LOCKED`);
    } finally {
      slotClosed();
    }
  } finally {
    ownedSvc.dispose();
  }

  const memShared = makeMemoryStore();
  let sharedSvc = null;
  let vault = null;
  try {
    sharedSvc = new EncryptedBackupService(memShared.store, fp.provider);
    vault = new EncryptedVaultService(memShared.store, fp.provider, { lifecycle: false });
    const sess = (await vault.create(PASS_A)).value;
    await vault.commit(sess.sessionId, 0, [
      { op: 'put', record: makeRecord(1, 'identity', 1, 'id-secret') },
      { op: 'put', record: makeRecord(2, 'trade', 1, 'trade-secret') },
    ]);

    // 3. #job signal validation, pre-abort, recovery-slot BUSY, and primordial AbortSignal add/remove bypass!
    const getCalls0 = memShared.calls.get;
    await expectError(() => sharedSvc.export(sess.profileId, {}), BackupError, 'INVALID_INPUT', `${tag}: non-AbortSignal -> INVALID_INPUT`);
    const preAb = new AbortController();
    preAb.abort();
    await expectError(() => sharedSvc.export(sess.profileId, preAb.signal), BackupError, 'CANCELLED', `${tag}: pre-aborted signal -> CANCELLED`);
    assert.equal(memShared.calls.get, getCalls0, `${tag}: invalid/pre-aborted export made 0 store calls`);

    const heldSlot = claimRecoverySlot();
    try {
      await expectError(() => sharedSvc.export(sess.profileId), BackupError, 'BUSY', `${tag}: export while slot held -> BUSY`);
    } finally {
      heldSlot();
    }

    // Own addEventListener & removeEventListener traps on real AbortSignal are bypassed via primordial Reflect.apply!
    const trappedSig = new AbortController().signal;
    let trapHits = 0;
    Object.defineProperty(trappedSig, 'addEventListener', { value() { trapHits++; throw new Error('add-trap'); } });
    Object.defineProperty(trappedSig, 'removeEventListener', { value() { trapHits++; throw new Error('remove-trap'); } });
    const expWithTrap = await sharedSvc.exportWithStatus(sess.profileId, trappedSig);
    assert.equal(
      trapHits === 0 && Object.isFrozen(expWithTrap) && expWithTrap.authentication === 'not-checked' && expWithTrap.bytes instanceof Uint8Array,
      true,
      `${tag}: exportWithStatus frozen & bypasses own AbortSignal add/remove traps`,
    );
    const verifySlotFree = claimRecoverySlot();
    assert.equal(typeof verifySlotFree, 'function', `${tag}: recovery slot released cleanly after exportWithStatus`);
    verifySlotFree();

    // 4. export / exportWithStatus validation, mid-flight abort/invalidation guards & error normalization!
    for (const badId of ['short', 'A'.repeat(32), 123]) {
      await expectError(() => sharedSvc.export(badId), BackupError, 'INVALID_INPUT', `${tag}: export invalid profileId (${String(badId)}) -> INVALID_INPUT`);
    }
    await expectError(() => sharedSvc.export(hexId(999)), BackupError, 'NOT_FOUND', `${tag}: export missing profile -> NOT_FOUND`);

    // Mismatched stored envelope profileId -> INVALID_INPUT; unsupported version + mismatched profileId -> UNSUPPORTED_VERSION via parseVaultEnvelope before profileId check!
    memShared.hooks.onGet = async () => ({ ...structuredClone(memShared.rows.get(sess.profileId)), profileId: hexId(888) });
    await expectError(() => sharedSvc.export(sess.profileId), BackupError, 'INVALID_INPUT', `${tag}: export mismatched stored profileId -> INVALID_INPUT`);
    memShared.hooks.onGet = async () => ({ ...structuredClone(memShared.rows.get(sess.profileId)), version: 2, profileId: hexId(888) });
    await expectError(() => sharedSvc.export(sess.profileId), BackupError, 'UNSUPPORTED_VERSION', `${tag}: export parses stored envelope before profileId check -> UNSUPPORTED_VERSION`);
    memShared.hooks.onGet = null;

    // Mid-flight abort & invalidation inside store.get -> CANCELLED / LOCKED with 0 digestCalls!
    const expAbGet = new AbortController();
    const digBeforeExpGet = fp.stats.digestCalls;
    memShared.hooks.onGet = async pid => {
      expAbGet.abort();
      return structuredClone(memShared.rows.get(pid));
    };
    await expectError(() => sharedSvc.exportWithStatus(sess.profileId, expAbGet.signal), BackupError, 'CANCELLED', `${tag}: exportWithStatus abort in store.get -> CANCELLED`);
    memShared.hooks.onGet = async pid => {
      memShared.invalidate();
      return structuredClone(memShared.rows.get(pid));
    };
    await expectError(() => sharedSvc.exportWithStatus(sess.profileId), BackupError, 'LOCKED', `${tag}: exportWithStatus invalidation in store.get -> LOCKED`);
    memShared.hooks.onGet = null;
    assert.equal(fp.stats.digestCalls, digBeforeExpGet, `${tag}: exportWithStatus guard after store.get skipped checksum digest`);

    // Mid-flight abort & invalidation inside subtle.digest -> CANCELLED / LOCKED!
    const expAbDig = new AbortController();
    fp.hooks.onDigest = async (alg, data) => {
      expAbDig.abort();
      return webcrypto.subtle.digest(alg, data);
    };
    await expectError(() => sharedSvc.exportWithStatus(sess.profileId, expAbDig.signal), BackupError, 'CANCELLED', `${tag}: exportWithStatus abort in digest -> CANCELLED`);
    fp.hooks.onDigest = async (alg, data) => {
      memShared.invalidate();
      return webcrypto.subtle.digest(alg, data);
    };
    await expectError(() => sharedSvc.exportWithStatus(sess.profileId), BackupError, 'LOCKED', `${tag}: exportWithStatus invalidation in digest -> LOCKED`);
    fp.hooks.onDigest = null;

    // Foreign error AND VaultStorageError with getter code -> STORAGE_UNAVAILABLE (never invokes getter or leaks message)!
    let getterHits = 0;
    const hostileErr = new Error('LEAK_ME');
    Object.defineProperty(hostileErr, 'code', { get() { getterHits++; return 'NOT_FOUND'; } });
    memShared.hooks.onGet = async () => { throw hostileErr; };
    const normErr = await expectError(() => sharedSvc.export(sess.profileId), BackupError, 'STORAGE_UNAVAILABLE', `${tag}: foreign error normalized to STORAGE_UNAVAILABLE`);
    assert.equal(getterHits === 0 && !normErr.message.includes('LEAK_ME'), true, `${tag}: foreign error getter untouched and message hidden`);

    let vsHits = 0;
    const vsGetterErr = new VaultStorageError('NOT_FOUND');
    Object.defineProperty(vsGetterErr, 'code', { configurable: true, get() { vsHits++; return 'NOT_FOUND'; } });
    memShared.hooks.onGet = async () => { throw vsGetterErr; };
    await expectError(() => sharedSvc.export(sess.profileId), BackupError, 'STORAGE_UNAVAILABLE', `${tag}: VaultStorageError getter code -> STORAGE_UNAVAILABLE`);
    assert.equal(vsHits, 0, `${tag}: VaultStorageError getter code never invoked`);
    memShared.hooks.onGet = null;

    // Digest failure -> UNSUPPORTED_ENVIRONMENT!
    fp.hooks.onDigest = async () => { throw new Error('sha256-dead'); };
    await expectError(() => sharedSvc.export(sess.profileId), BackupError, 'UNSUPPORTED_ENVIRONMENT', `${tag}: export digest failure -> UNSUPPORTED_ENVIRONMENT`);
    fp.hooks.onDigest = null;

    const exportedBytes = await sharedSvc.export(sess.profileId);
    assert.deepEqual(exportedBytes, expWithTrap.bytes, `${tag}: export() matches exportWithStatus().bytes`);

    // 5. restore() complete refusal, staged abort & durability matrix!
    await expectError(() => sharedSvc.restore(exportedBytes, PASS_A, PASS_B, undefined, 'not-a-fn'), BackupError, 'INVALID_INPUT', `${tag}: restore non-function assertCurrent -> INVALID_INPUT`);
    await expectError(() => sharedSvc.restore(new Uint8Array([1, 2]), PASS_A, PASS_B, undefined, () => { throw new Error('stale'); }), BackupError, 'CANCELLED', `${tag}: restore throwing assertCurrent fires before parseBackupBytes -> CANCELLED`);
    const digBeforeInvAssert = fp.stats.digestCalls;
    const kdfBeforeInvAssert = fp.stats.deriveKeyCalls;
    const addBeforeInvAssert = memShared.calls.add;
    await expectError(() => sharedSvc.restore(new Uint8Array([1, 2]), PASS_A, PASS_B, undefined, () => { memShared.invalidate(); }), BackupError, 'LOCKED', `${tag}: restore invalidation inside assertCurrent -> LOCKED before parseBackupBytes via trailing sessionGuard`);
    assert.equal(
      fp.stats.digestCalls === digBeforeInvAssert && fp.stats.deriveKeyCalls === kdfBeforeInvAssert && memShared.calls.add === addBeforeInvAssert,
      true,
      `${tag}: restore invalidation inside assertCurrent made 0 digest/KDF/add calls`,
    );

    // Leading sessionGuard() inside restore guard runs BEFORE assertCurrent: store invalidation during digest -> LOCKED without re-invoking throwing assertCurrent!
    let leadAssertCalls = 0;
    let leadThrowArmed = false;
    fp.hooks.onDigest = async (alg, data) => {
      leadThrowArmed = true;
      memShared.invalidate();
      return webcrypto.subtle.digest(alg, data);
    };
    try {
      await expectError(
        () => sharedSvc.restore(exportedBytes, PASS_A, PASS_B, undefined, () => {
          leadAssertCalls++;
          if (leadThrowArmed) throw new Error('late-stale');
        }),
        BackupError,
        'LOCKED',
        `${tag}: restore leading sessionGuard precedes throwing assertCurrent after store invalidation -> LOCKED`,
      );
    } finally {
      fp.hooks.onDigest = null;
    }
    assert.equal(leadAssertCalls, 1, `${tag}: leading sessionGuard stopped before re-invoking assertCurrent on invalidated restore`);
    await expectError(() => sharedSvc.restore(new Uint8Array([1, 2]), PASS_A, PASS_B), BackupError, 'INVALID_INPUT', `${tag}: restore malformed bytes -> INVALID_INPUT`);

    // Independent SHA-256 verification of backup checksum against canonicalEnvelopeBytes + empty passphrase before checksum + mismatch refusal (0 KDF calls)!
    const parsedBackup = parseBackupBytes(exportedBytes);
    const expectedCkHex = Buffer.from(await webcrypto.subtle.digest('SHA-256', canonicalEnvelopeBytes(parsedBackup.envelope))).toString('hex');
    assert.equal(parsedBackup.checksum, expectedCkHex, `${tag}: exported backup checksum matches SHA-256(canonicalEnvelopeBytes)`);
    const badChecksumHex = `${parsedBackup.checksum[0] === '0' ? '1' : '0'}${parsedBackup.checksum.slice(1)}`;
    const badChecksumBytes = encodeBackup({ format: 'p2p-offramp-backup', version: 1, envelope: parsedBackup.envelope, checksum: badChecksumHex });
    const digBeforeEmptyPass = fp.stats.digestCalls;
    const kdfBeforeCk = fp.stats.deriveKeyCalls;
    await expectError(() => sharedSvc.restore(badChecksumBytes, '', PASS_B), BackupError, 'INVALID_INPUT', `${tag}: restore empty sourcePassphrase rejected before checksum -> INVALID_INPUT`);
    await expectError(() => sharedSvc.restore(badChecksumBytes, PASS_A, ''), BackupError, 'INVALID_INPUT', `${tag}: restore empty destinationPassphrase rejected before checksum -> INVALID_INPUT`);
    assert.equal(fp.stats.digestCalls === digBeforeEmptyPass && fp.stats.deriveKeyCalls === kdfBeforeCk, true, `${tag}: empty passphrases rejected with 0 digest & 0 KDF calls`);
    await expectError(() => sharedSvc.restore(badChecksumBytes, PASS_A, PASS_B), BackupError, 'CHECKSUM_MISMATCH', `${tag}: restore bad checksum -> CHECKSUM_MISMATCH`);
    assert.equal(fp.stats.deriveKeyCalls, kdfBeforeCk, `${tag}: CHECKSUM_MISMATCH made 0 KDF calls`);

    // Staged mid-flight aborts inside restore: digest (0 KDF), 1st KDF (1 KDF), 2nd KDF (2 KDF), and 4th decrypt with mismatched snapshot (CANCELLED before AUTHENTICATION_FAILED)!
    const restAbDig = new AbortController();
    const kdfBeforeAbDig = fp.stats.deriveKeyCalls;
    fp.hooks.onDigest = async (alg, data) => {
      restAbDig.abort();
      return webcrypto.subtle.digest(alg, data);
    };
    await expectError(() => sharedSvc.restore(exportedBytes, PASS_A, PASS_B, restAbDig.signal), BackupError, 'CANCELLED', `${tag}: restore abort in digest -> CANCELLED`);
    fp.hooks.onDigest = null;
    assert.equal(fp.stats.deriveKeyCalls, kdfBeforeAbDig, `${tag}: restore abort in digest made 0 KDF calls`);

    const restAbKdf1 = new AbortController();
    const kdfBeforeAb1 = fp.stats.deriveKeyCalls;
    fp.hooks.onDeriveKey = async () => {
      restAbKdf1.abort();
      return undefined;
    };
    await expectError(() => sharedSvc.restore(exportedBytes, PASS_A, PASS_B, restAbKdf1.signal), BackupError, 'CANCELLED', `${tag}: restore abort in 1st KDF -> CANCELLED`);
    fp.hooks.onDeriveKey = null;
    assert.equal(fp.stats.deriveKeyCalls - kdfBeforeAb1, 1, `${tag}: restore abort in 1st KDF stopped before 2nd KDF`);

    const restAbKdf2 = new AbortController();
    const kdfBeforeAb2 = fp.stats.deriveKeyCalls;
    let kdfStage = 0;
    fp.hooks.onDeriveKey = async () => {
      kdfStage++;
      if (kdfStage === 2) restAbKdf2.abort();
      return undefined;
    };
    await expectError(() => sharedSvc.restore(exportedBytes, PASS_A, PASS_B, restAbKdf2.signal), BackupError, 'CANCELLED', `${tag}: restore abort in 2nd KDF -> CANCELLED`);
    fp.hooks.onDeriveKey = null;
    assert.equal(fp.stats.deriveKeyCalls - kdfBeforeAb2, 2, `${tag}: restore abort in 2nd KDF stopped before 3rd KDF`);

    const restAbDec4 = new AbortController();
    const addBeforeAb4 = memShared.calls.add;
    let decStage4 = 0;
    fp.hooks.onDecrypt = async (_alg, _k, _d, orig) => {
      decStage4++;
      if (decStage4 === 4) {
        restAbDec4.abort();
        const realPlain = new Uint8Array(await orig());
        const realSnap = decodeSnapshot(realPlain);
        return encodeSnapshot({ ...realSnap, records: [] }).buffer;
      }
      return orig();
    };
    await expectError(() => sharedSvc.restore(exportedBytes, PASS_A, PASS_B, restAbDec4.signal), BackupError, 'CANCELLED', `${tag}: restore abort in 4th decrypt -> CANCELLED before AUTHENTICATION_FAILED`);
    fp.hooks.onDecrypt = null;
    assert.equal(memShared.calls.add, addBeforeAb4, `${tag}: restore abort in 4th decrypt made 0 store.add calls`);

    // Wrong source passphrase -> AUTHENTICATION_FAILED!
    await expectError(() => sharedSvc.restore(exportedBytes, PASS_B, PASS_B), BackupError, 'AUTHENTICATION_FAILED', `${tag}: restore wrong sourcePassphrase -> AUTHENTICATION_FAILED`);

    // RNG failure when generating new profileId/keyId -> UNSUPPORTED_ENVIRONMENT!
    fp.hooks.onRandom = () => { throw new Error('rng-down'); };
    await expectError(() => sharedSvc.restore(exportedBytes, PASS_A, PASS_B), BackupError, 'UNSUPPORTED_ENVIRONMENT', `${tag}: restore RNG failure -> UNSUPPORTED_ENVIRONMENT`);
    fp.hooks.onRandom = null;

    // Colliding profileId or keyId -> ALREADY_EXISTS with 0 store.add calls!
    const addBeforeColl = memShared.calls.add;
    const srcProfileBytes = Uint8Array.from(Buffer.from(parsedBackup.envelope.profileId, 'hex'));
    const srcKeyBytes = Uint8Array.from(Buffer.from(parsedBackup.envelope.keyId, 'hex'));
    let randStep = 0;
    fp.hooks.onRandom = target => {
      if (target.byteLength === 16) {
        randStep++;
        target.set(randStep === 1 ? srcProfileBytes : Uint8Array.from(Buffer.from(hexId(777), 'hex')));
        return target;
      }
      return undefined;
    };
    await expectError(() => sharedSvc.restore(exportedBytes, PASS_A, PASS_B), BackupError, 'ALREADY_EXISTS', `${tag}: restore colliding profileId -> ALREADY_EXISTS`);
    randStep = 0;
    fp.hooks.onRandom = target => {
      if (target.byteLength === 16) {
        randStep++;
        target.set(randStep === 1 ? Uint8Array.from(Buffer.from(hexId(778), 'hex')) : srcKeyBytes);
        return target;
      }
      return undefined;
    };
    await expectError(() => sharedSvc.restore(exportedBytes, PASS_A, PASS_B), BackupError, 'ALREADY_EXISTS', `${tag}: restore colliding keyId -> ALREADY_EXISTS`);
    assert.equal(memShared.calls.add, addBeforeColl, `${tag}: ID collision made 0 store.add calls`);
    fp.hooks.onRandom = null;

    // Post-seal openEnvelope snapshot mismatch -> AUTHENTICATION_FAILED with 0 store.add calls!
    let decCountMismatch = 0;
    fp.hooks.onDecrypt = async (_alg, _k, _d, orig) => {
      decCountMismatch++;
      // openEnvelope #1 = calls 1,2 (source); openEnvelope #2 = calls 3,4 (verify destination)
      if (decCountMismatch === 4) {
        const realPlain = new Uint8Array(await orig());
        const realSnap = decodeSnapshot(realPlain);
        return encodeSnapshot({ ...realSnap, records: [] }).buffer;
      }
      return orig();
    };
    await expectError(() => sharedSvc.restore(exportedBytes, PASS_A, PASS_B), BackupError, 'AUTHENTICATION_FAILED', `${tag}: restore post-seal verification mismatch -> AUTHENTICATION_FAILED`);
    assert.equal(memShared.calls.add, addBeforeColl, `${tag}: post-seal mismatch made 0 store.add calls`);
    fp.hooks.onDecrypt = null;

    // assertCurrent forwarded to store.add aborts write when authority flips right inside store.add!
    const rowsBeforeInAdd = memShared.rows.size;
    let inAdd = false;
    memShared.hooks.onAdd = async () => {
      inAdd = true;
      return undefined;
    };
    try {
      await expectError(
        () => sharedSvc.restore(exportedBytes, PASS_A, PASS_B, undefined, () => {
          if (inAdd) throw new Error('authority-lost-in-add');
        }),
        BackupError,
        'CANCELLED',
        `${tag}: assertCurrent inside store.add rejects with CANCELLED`,
      );
    } finally {
      inAdd = false;
      memShared.hooks.onAdd = null;
    }
    assert.equal(memShared.rows.size, rowsBeforeInAdd, `${tag}: failed store.add assertCurrent wrote 0 rows`);

    // Mid-flight external abort during store.add -> CANCELLED; store invalidation & dispose during store.add abort active controller and return LOCKED!
    const midAb = new AbortController();
    const addIn = deferred();
    const addHold = deferred();
    let midAbSawAborted = false;
    memShared.hooks.onAdd = async (_env, opts) => {
      addIn.resolve();
      await addHold.promise;
      midAbSawAborted = opts?.signal?.aborted === true;
      if (opts?.signal?.aborted) throw new VaultStorageError('CANCELLED');
    };
    const pMidAb = sharedSvc.restore(exportedBytes, PASS_A, PASS_B, midAb.signal);
    await addIn.promise;
    midAb.abort();
    addHold.resolve();
    await expectError(() => pMidAb, BackupError, 'CANCELLED', `${tag}: mid-flight external abort in store.add -> CANCELLED`);
    assert.equal(midAbSawAborted, true, `${tag}: external abort signals controller.signal inside store.add`);

    const invIn = deferred();
    const invHold = deferred();
    let invSawAborted = false;
    memShared.hooks.onAdd = async (_env, opts) => {
      invIn.resolve();
      await invHold.promise;
      invSawAborted = opts?.signal?.aborted === true;
      if (opts?.signal?.aborted) throw new VaultStorageError('CANCELLED');
    };
    const pInv = sharedSvc.restore(exportedBytes, PASS_A, PASS_B);
    await invIn.promise;
    memShared.invalidate();
    invHold.resolve();
    await expectError(() => pInv, BackupError, 'LOCKED', `${tag}: store invalidation during store.add -> LOCKED (not CANCELLED)`);
    assert.equal(invSawAborted, true, `${tag}: store invalidation aborts active controller.signal inside store.add`);

    const dispSvc = new EncryptedBackupService(memShared.store, fp.provider);
    try {
      const dispIn = deferred();
      const dispHold = deferred();
      let dispSawAborted = false;
      memShared.hooks.onAdd = async (_env, opts) => {
        dispIn.resolve();
        await dispHold.promise;
        dispSawAborted = opts?.signal?.aborted === true;
        if (opts?.signal?.aborted) throw new VaultStorageError('CANCELLED');
      };
      const pDisp = dispSvc.restore(exportedBytes, PASS_A, PASS_B);
      await dispIn.promise;
      dispSvc.dispose();
      dispHold.resolve();
      await expectError(() => pDisp, BackupError, 'LOCKED', `${tag}: dispose during store.add -> LOCKED`);
      assert.equal(dispSawAborted, true, `${tag}: dispose aborts active controller.signal inside store.add`);
    } finally {
      memShared.hooks.onAdd = null;
      dispSvc.dispose();
    }

    // Happy restore + post-store.add abort durability (once store.add completes, abort CANNOT falsify receipt)!
    const postAddAb = new AbortController();
    memShared.hooks.afterAdd = async () => { postAddAb.abort(); };
    const receipt = await sharedSvc.restore(exportedBytes, PASS_A, PASS_B, postAddAb.signal);
    memShared.hooks.afterAdd = null;
    assert.equal(
      Object.isFrozen(receipt) && receipt.sourceProfileId === sess.profileId &&
        receipt.newProfileId !== sess.profileId && receipt.newKeyId !== parsedBackup.envelope.keyId &&
        receipt.revision === 0 && receipt.records === 2,
      true,
      `${tag}: restore returns frozen fresh-key RestoreReceipt even if aborted right after store.add`,
    );

    // Destination opens with PASS_B (NOT PASS_A) and has exact 2 records; source profile intact!
    assert.equal((await vault.unlock(receipt.newProfileId, PASS_A)).error.code, 'AUTHENTICATION_FAILED', `${tag}: restored profile refuses old source passphrase`);
    const destSess = (await vault.unlock(receipt.newProfileId, PASS_B)).value;
    const destRecords = (await vault.list(destSess.sessionId)).value;
    assert.equal(destSess.revision === 0 && destRecords.length === 2, true, `${tag}: restored profile unlocks with destination passphrase & exact records`);
    assert.equal(memShared.rows.get(sess.profileId)?.revision, 1, `${tag}: source profile untouched by restore`);
  } finally {
    sharedSvc?.dispose();
    vault?.dispose();
  }
  assert.equal(memShared.calls.close, 0, `${tag}: shared injected store NOT closed when ownsStore omitted`);
});

// ============================================================================
// TEST 3: migration-service.ts — MigrationRegistry, RecordMigrationService & InternalMigrationResealer
// ============================================================================
test('PBT: MigrationRegistry, RecordMigrationService & InternalMigrationResealer invariants', async () => {
  const seed = 0x81b2c003;
  const tag = `seed=0x${seed.toString(16)} tag=storage-migration-service`;

  assert.equal(MAX_MIGRATION_STEPS === 64 && MAX_IN_PLACE_CHANGES === 256, true, `${tag}: migration constants exact`);

  // 1. MigrationRegistry constructor validation matrix!
  const baseCurr = { identity: 1, preference: 1, trade: 1, chat: 1, journal: 1 };
  const baseSchemas = RECORD_KINDS.map(kind => ({ kind, version: 1, validate: () => true }));
  for (const [label, fn] of [
    ['unknown-schema-kind', () => new MigrationRegistry(baseCurr, [...baseSchemas, { kind: 'bogus', version: 1, validate: () => true }], [])],
    ['schema-ver-0', () => new MigrationRegistry(baseCurr, [...baseSchemas, { kind: 'trade', version: 0, validate: () => true }], [])],
    ['schema-ver-65536', () => new MigrationRegistry(baseCurr, [...baseSchemas, { kind: 'trade', version: 65536, validate: () => true }], [])],
    ['schema-ver-float', () => new MigrationRegistry(baseCurr, [...baseSchemas, { kind: 'trade', version: 1.5, validate: () => true }], [])],
    ['dup-schema', () => new MigrationRegistry(baseCurr, [...baseSchemas, { kind: 'trade', version: 1, validate: () => true }], [])],
    ['step-bad-kind', () => new MigrationRegistry(baseCurr, baseSchemas, [{ kind: 'bogus', fromVersion: 1, toVersion: 2, migrate: b => b }])],
    ['step-non-adjacent', () => new MigrationRegistry(baseCurr, [...baseSchemas, { kind: 'trade', version: 2, validate: () => true }, { kind: 'trade', version: 3, validate: () => true }], [{ kind: 'trade', fromVersion: 1, toVersion: 3, migrate: b => b }])],
    ['step-missing-to-schema', () => new MigrationRegistry(baseCurr, baseSchemas, [{ kind: 'trade', fromVersion: 1, toVersion: 2, migrate: b => b }])],
    ['step-missing-from-schema', () => new MigrationRegistry(baseCurr, [...baseSchemas, { kind: 'trade', version: 3, validate: () => true }], [{ kind: 'trade', fromVersion: 2, toVersion: 3, migrate: b => b }])],
    ['dup-step', () => new MigrationRegistry(baseCurr, [...baseSchemas, { kind: 'trade', version: 2, validate: () => true }], [{ kind: 'trade', fromVersion: 1, toVersion: 2, migrate: b => b }, { kind: 'trade', fromVersion: 1, toVersion: 2, migrate: b => b }])],
    ['missing-current-schema', () => new MigrationRegistry({ ...baseCurr, trade: 2 }, baseSchemas, [])],
  ]) {
    await expectError(fn, MigrationError, 'INVALID_INPUT', `${tag}: MigrationRegistry constructor (${label}) -> INVALID_INPUT`);
  }

  // 2. target() & migrate() bounds: future version, MAX_MIGRATION_STEPS (64 ok vs 65 LIMIT_EXCEEDED), missing step, defensive copies, bad step output, over MAX_PAYLOAD_BYTES!
  const reg64 = makeRegistryForVersions({ ...baseCurr, trade: 65 }, { trade: 65 });
  assert.equal(reg64.current('trade'), 65, `${tag}: current('trade') === 65`);
  assert.equal(reg64.target(makeRecord(1, 'trade', 1)), 65, `${tag}: exact MAX_MIGRATION_STEPS (64) allowed`);
  await expectError(() => reg64.target(makeRecord(1, 'trade', 66)), MigrationError, 'UNSUPPORTED_VERSION', `${tag}: schemaVersion > target -> UNSUPPORTED_VERSION`);

  const reg65 = makeRegistryForVersions({ ...baseCurr, trade: 66 }, { trade: 66 });
  await expectError(() => reg65.target(makeRecord(1, 'trade', 1)), MigrationError, 'LIMIT_EXCEEDED', `${tag}: diff 65 > MAX_MIGRATION_STEPS -> LIMIT_EXCEEDED`);

  const regGap = makeRegistryForVersions({ ...baseCurr, trade: 3 }, { trade: 3 }, { skipStep: (k, v) => k === 'trade' && v === 2 });
  await expectError(() => regGap.target(makeRecord(1, 'trade', 1)), MigrationError, 'UNSUPPORTED_VERSION', `${tag}: missing intermediate step -> UNSUPPORTED_VERSION`);

  // Defensive copy in validate & migrate + throwing/invalid migrate outputs!
  let mutValidateRan = false;
  const regDef = makeRegistryForVersions(
    { ...baseCurr, trade: 3 },
    { trade: 3 },
    {
      schemaValidate: (k, v, bytes) => {
        if (k === 'trade' && v === 1) {
          mutValidateRan = true;
          const ok = DEC.decode(bytes) === 'raw-v1';
          bytes.fill(0); // mutating copy inside validate MUST NOT corrupt payload!
          return ok;
        }
        return true;
      },
      stepMigrate: (_k, v, bytes) => {
        const text = DEC.decode(bytes);
        bytes.fill(0); // mutating input copy MUST NOT corrupt caller!
        return ENC.encode(`s${v + 1}:${text}`);
      },
    },
  );
  const migOut = regDef.migrate(makeRecord(1, 'trade', 1, 'raw-v1'));
  assert.equal(mutValidateRan && migOut.schemaVersion === 3 && DEC.decode(decodeBase64url(migOut.payload, 0, MAX_PAYLOAD_BYTES)) === 's3:s2:raw-v1', true, `${tag}: multi-step migrate uses defensive copies`);

  for (const [label, expectedCode, extra] of [
    ['source-validate-false', 'INVALID_INPUT', { schemaValidate: (k, v) => !(k === 'trade' && v === 1) }],
    ['source-validate-throws', 'INVALID_INPUT', { schemaValidate: (k, v) => { if (k === 'trade' && v === 1) throw new Error('val-boom'); return true; } }],
    ['validate-truthy-non-bool', 'INVALID_INPUT', { schemaValidate: () => 'ok' }],
    ['target-validate-false', 'INVALID_INPUT', { schemaValidate: (k, v) => !(k === 'trade' && v === 2) }],
    ['step-throws', 'INVALID_INPUT', { stepMigrate: () => { throw new Error('step-boom'); } }],
    ['step-non-uint8', 'INVALID_INPUT', { stepMigrate: () => Array.from(ENC.encode('v2:ok')) }],
    ['step-over-max-payload', 'LIMIT_EXCEEDED', { stepMigrate: () => new Uint8Array(MAX_PAYLOAD_BYTES + 1) }],
  ]) {
    const rBad = makeRegistryForVersions({ ...baseCurr, trade: 2 }, { trade: 2 }, extra);
    await expectError(() => rBad.migrate(makeRecord(1, 'trade', 1, 'ok')), MigrationError, expectedCode, `${tag}: migrate fault (${label}) -> ${expectedCode}`);
  }

  // 3. RecordMigrationService: plan, apply, stale plan, empty assertFresh, concurrent drift, MAX_IN_PLACE_CHANGES, durable readback verified=true/false!
  const mem = makeMemoryStore();
  const fp = makeFastProvider(seed);
  const vault = new EncryptedVaultService(mem.store, fp.provider, { lifecycle: false });
  try {
    const sess = (await vault.create(PASS_A)).value;
    await vault.commit(sess.sessionId, 0, [
      { op: 'put', record: makeRecord(1, 'trade', 1, 't1') },
      { op: 'put', record: makeRecord(2, 'chat', 1, 'c1') },
    ]);

    const regV2 = makeRegistryForVersions({ ...baseCurr, trade: 2 }, { trade: 2 });
    const migSvc = new RecordMigrationService(vault, regV2);

    // Invalid session -> LOCKED / INVALID_INPUT; error message mapping!
    const badPlanRes = await migSvc.plan({ ...sess, profileId: hexId(999) });
    assert.equal(badPlanRes.ok === false && badPlanRes.error.code === 'LOCKED' && badPlanRes.error.retryable === false, true, `${tag}: plan wrong profile -> LOCKED`);

    // Plan succeeds with exact frozen 1 change (trade only, chat already at v1)!
    const plan1 = (await migSvc.plan(sess)).value;
    assert.equal(
      Object.isFrozen(plan1) && Object.isFrozen(plan1.changes) && Object.isFrozen(plan1.changes[0]) &&
        plan1.sourceProfileId === sess.profileId && plan1.sourceRevision === 1 &&
        plan1.changes.length === 1 && plan1.changes[0].recordId === hexId(1) &&
        plan1.changes[0].fromVersion === 1 && plan1.changes[0].toVersion === 2,
      true,
      `${tag}: plan returns frozen MigrationPlan with exact changes`,
    );

    // Apply pre-aborted -> CANCELLED (before #candidate & before plan check); mismatched sourceProfileId/sourceRevision/changes/null plan -> CONFLICT!
    const preAb = new AbortController();
    preAb.abort();
    assert.equal((await migSvc.apply(sess, plan1, preAb.signal)).error.code, 'CANCELLED', `${tag}: apply pre-aborted -> CANCELLED`);
    assert.equal((await migSvc.apply(sess, null, preAb.signal)).error.code, 'CANCELLED', `${tag}: apply pre-aborted precedes null plan -> CANCELLED`);
    let preAbCaptureCalls = 0;
    const preAbSpyVault = {
      captureSession: (s, cb) => { preAbCaptureCalls++; return vault.captureSession(s, cb); },
      list: (sid, k) => vault.list(sid, k),
      commit: (sid, exp, muts, sig) => vault.commit(sid, exp, muts, sig),
      assertFresh: (sid, sig) => vault.assertFresh(sid, sig),
      readPersisted: (sid, sig) => vault.readPersisted(sid, sig),
    };
    assert.equal((await new RecordMigrationService(preAbSpyVault, regV2).apply(sess, null, preAb.signal)).error.code, 'CANCELLED', `${tag}: pre-aborted apply short-circuits before captureSession`);
    assert.equal(preAbCaptureCalls, 0, `${tag}: pre-aborted apply made 0 captureSession calls`);
    assert.equal((await migSvc.apply(sess, { ...plan1, sourceProfileId: hexId(777) })).error.code, 'CONFLICT', `${tag}: apply mismatched sourceProfileId -> CONFLICT`);
    assert.equal((await migSvc.apply(sess, { ...plan1, sourceRevision: 0 })).error.code, 'CONFLICT', `${tag}: apply mismatched sourceRevision -> CONFLICT`);
    assert.equal((await migSvc.apply(sess, { ...plan1, changes: [] })).error.code, 'CONFLICT', `${tag}: apply mismatched plan.changes -> CONFLICT`);
    assert.equal((await migSvc.apply(sess, null)).error.code, 'CONFLICT', `${tag}: apply null plan -> CONFLICT`);

    // Apply forwards live AbortSignal into vault.commit (aborted during commit's store.get -> CANCELLED with 0 CAS writes)!
    const abApplyCommit = new AbortController();
    const casBeforeAbApply = mem.calls.compareAndSwap;
    mem.hooks.onGet = async pid => {
      abApplyCommit.abort();
      return structuredClone(mem.rows.get(pid));
    };
    try {
      assert.equal((await migSvc.apply(sess, plan1, abApplyCommit.signal)).error.code, 'CANCELLED', `${tag}: apply forwards signal to vault.commit -> CANCELLED`);
    } finally {
      mem.hooks.onGet = null;
    }
    assert.equal(mem.calls.compareAndSwap, casBeforeAbApply, `${tag}: aborted apply commit made 0 CAS writes`);

    // Apply happy path -> verified: true!
    const applied1 = (await migSvc.apply(sess, plan1)).value;
    assert.equal(applied1.profileId === sess.profileId && applied1.revision === 2 && applied1.verified === true, true, `${tag}: apply commits & verifies via readPersisted`);

    // Empty migration plan forwards signal into assertFresh, and succeeds with 0 commits!
    const emptyPlan = (await migSvc.plan({ ...sess, revision: 2 })).value;
    assert.equal(emptyPlan.changes.length, 0, `${tag}: second plan has 0 changes`);
    const abEmptyFresh = new AbortController();
    mem.hooks.onGet = async pid => {
      abEmptyFresh.abort();
      return structuredClone(mem.rows.get(pid));
    };
    try {
      assert.equal((await migSvc.apply({ ...sess, revision: 2 }, emptyPlan, abEmptyFresh.signal)).error.code, 'CANCELLED', `${tag}: empty apply forwards signal to vault.assertFresh -> CANCELLED`);
    } finally {
      mem.hooks.onGet = null;
    }
    const casBeforeEmpty = mem.calls.compareAndSwap;
    const emptyApplied = (await migSvc.apply({ ...sess, revision: 2 }, emptyPlan)).value;
    assert.equal(emptyApplied.revision === 2 && emptyApplied.verified === true && mem.calls.compareAndSwap === casBeforeEmpty, true, `${tag}: empty apply checks assertFresh with 0 CAS writes`);

    // Durable commit with readPersisted failure / wrong count / wrong version / wrong payload / unchanged stale version -> STILL ok:true with verified:false!
    const regV3 = makeRegistryForVersions({ ...baseCurr, trade: 3 }, { trade: 3 });
    let readPersistedMode = 'throw';
    const wrappedVault = {
      captureSession: (s, cb) => vault.captureSession(s, cb),
      list: (sid, k) => vault.list(sid, k),
      commit: (sid, exp, muts, sig) => vault.commit(sid, exp, muts, sig),
      assertFresh: (sid, sig) => vault.assertFresh(sid, sig),
      async readPersisted(sid, sig) {
        if (readPersistedMode === 'throw') throw new Error('readback-boom');
        if (readPersistedMode === 'wrong-count') return { ok: true, value: [] };
        if (readPersistedMode === 'stale-ver') {
          const real = await vault.readPersisted(sid, sig);
          return { ok: true, value: real.value.map(r => r.kind === 'trade' ? { ...r, schemaVersion: 2 } : r) };
        }
        if (readPersistedMode === 'wrong-payload') {
          const real = await vault.readPersisted(sid, sig);
          return { ok: true, value: real.value.map(r => r.kind === 'trade' ? { ...r, payload: encodeBase64url(ENC.encode('v6:corrupted')) } : r) };
        }
        if (readPersistedMode === 'unchanged-stale-chat') {
          const real = await vault.readPersisted(sid, sig);
          return { ok: true, value: real.value.map(r => r.kind === 'chat' ? { ...r, schemaVersion: 1 } : r) };
        }
        return vault.readPersisted(sid, sig);
      },
    };
    const migV3 = new RecordMigrationService(wrappedVault, regV3);
    const planV3 = (await migV3.plan({ ...sess, revision: 2 })).value;
    const resUnverified = (await migV3.apply({ ...sess, revision: 2 }, planV3)).value;
    assert.equal(resUnverified.revision === 3 && resUnverified.verified === false, true, `${tag}: readPersisted throw after durable commit returns ok:true, verified:false`);

    // Wrong-count, stale-ver, wrong-payload (at target version), and unchanged-record-stale-version readback paths (all verified: false)!
    const regV4 = makeRegistryForVersions({ ...baseCurr, trade: 4 }, { trade: 4 });
    readPersistedMode = 'wrong-count';
    const migV4 = new RecordMigrationService(wrappedVault, regV4);
    const planV4 = (await migV4.plan({ ...sess, revision: 3 })).value;
    assert.equal((await migV4.apply({ ...sess, revision: 3 }, planV4)).value.verified, false, `${tag}: readPersisted wrong count -> verified:false`);

    const regV5 = makeRegistryForVersions({ ...baseCurr, trade: 5 }, { trade: 5 });
    readPersistedMode = 'stale-ver';
    const migV5 = new RecordMigrationService(wrappedVault, regV5);
    const planV5 = (await migV5.plan({ ...sess, revision: 4 })).value;
    assert.equal((await migV5.apply({ ...sess, revision: 4 }, planV5)).value.verified, false, `${tag}: readPersisted unmigrated version -> verified:false`);

    // Migrate chat v1->v2 alongside trade v5->v6, while readPersisted returns trade at v6 with corrupted payload -> verified: false!
    const regV6 = makeRegistryForVersions({ ...baseCurr, trade: 6, chat: 2 }, { trade: 6, chat: 2 });
    readPersistedMode = 'wrong-payload';
    const migV6 = new RecordMigrationService(wrappedVault, regV6);
    const planV6 = (await migV6.plan({ ...sess, revision: 5 })).value;
    const resWrongPayload = (await migV6.apply({ ...sess, revision: 5 }, planV6)).value;
    assert.equal(resWrongPayload.revision === 6 && resWrongPayload.verified === false, true, `${tag}: readPersisted mutated payload at target version -> verified:false`);

    // Now chat is already v2 (NOT in expected!), only trade migrates v6->v7; readPersisted downgrades unchanged chat to v1 -> verified: false!
    const regV7 = makeRegistryForVersions({ ...baseCurr, trade: 7, chat: 2 }, { trade: 7, chat: 2 });
    readPersistedMode = 'unchanged-stale-chat';
    const migV7 = new RecordMigrationService(wrappedVault, regV7);
    const planV7 = (await migV7.plan({ ...sess, revision: 6 })).value;
    assert.equal(planV7.changes.length === 1 && planV7.changes[0].recordId === hexId(1), true, `${tag}: planV7 migrates only trade while chat stays unchanged at v2`);
    const resUnchangedStale = (await migV7.apply({ ...sess, revision: 6 }, planV7)).value;
    assert.equal(resUnchangedStale.revision === 7 && resUnchangedStale.verified === false, true, `${tag}: readPersisted unchanged record downgraded below target -> verified:false`);

    // Synthetic vault stubs: lease null before/after list, revision drift, ValidationError & MigrationError getter/bogus-code in failed(), non-empty commit failure, assertFresh distinct error!
    let leaseDisposedCount = 0;
    let migGetterHits = 0;
    const driftStub = (mode) => ({
      captureSession: () => {
        let rev = 1;
        let curCalls = 0;
        return {
          ok: true,
          value: {
            current: () => {
              curCalls++;
              if (mode === 'null-before') return null;
              if (mode === 'null-after') return curCalls === 1 ? { ...sess, revision: 1 } : null;
              if (mode === 'drift') return { ...sess, revision: rev++ };
              return { ...sess, revision: 1 };
            },
            dispose: () => { leaseDisposedCount++; },
          },
        };
      },
      list: async () => {
        if (mode === 'list-err') return { ok: false, error: { code: 'STORAGE_UNAVAILABLE', retryable: true, message: 'x' } };
        if (mode === 'list-throw') throw new Error('boom');
        if (mode === 'bad-payload') return { ok: true, value: [{ id: hexId(1), kind: 'trade', schemaVersion: 1, payload: '!!!' }] };
        if (mode === 'getter-mig-err') {
          const err = new MigrationError('INVALID_INPUT');
          Object.defineProperty(err, 'code', { configurable: true, get() { migGetterHits++; return 'CONFLICT'; } });
          throw err;
        }
        if (mode === 'bogus-mig-code') throw new MigrationError('BOGUS');
        if (mode === 'commit-fail') return { ok: true, value: [makeRecord(1, 'trade', 1, 't1')] };
        return { ok: true, value: [] };
      },
      commit: async () => mode === 'commit-fail'
        ? { ok: false, error: { code: 'CONFLICT', retryable: false, message: 'cas-conflict' } }
        : { ok: true, value: 2 },
      assertFresh: async () => mode === 'fresh-mismatch'
        ? { ok: true, value: 99 }
        : { ok: false, error: { code: 'LOCKED', retryable: false, message: 'locked-fresh' } },
      readPersisted: async () => ({ ok: true, value: [] }),
    });
    const regNoop = makeRegistryForVersions(baseCurr, baseCurr);
    assert.equal((await new RecordMigrationService(driftStub('null-before'), regNoop).plan(sess)).error.code, 'LOCKED', `${tag}: null lease before list -> LOCKED`);
    const nullAfterRes = await new RecordMigrationService(driftStub('null-after'), regNoop).plan(sess);
    assert.equal(nullAfterRes.ok === false && nullAfterRes.error.code === 'CONFLICT' && nullAfterRes.error.retryable === false, true, `${tag}: null lease after list -> CONFLICT`);
    assert.equal((await new RecordMigrationService(driftStub('drift'), regNoop).plan(sess)).error.code, 'CONFLICT', `${tag}: revision drift across list -> CONFLICT`);
    assert.equal((await new RecordMigrationService(driftStub('list-err'), regNoop).plan(sess)).error.code, 'STORAGE_UNAVAILABLE', `${tag}: list error propagated`);
    const badPayloadRes = await new RecordMigrationService(driftStub('bad-payload'), regNoop).plan(sess);
    assert.equal(badPayloadRes.ok === false && badPayloadRes.error.code === 'INVALID_INPUT' && badPayloadRes.error.retryable === false, true, `${tag}: ValidationError from invalid base64url payload mapped to INVALID_INPUT`);
    const getterMigRes = await new RecordMigrationService(driftStub('getter-mig-err'), regNoop).plan(sess);
    assert.equal(getterMigRes.ok === false && getterMigRes.error.code === 'STORAGE_UNAVAILABLE' && getterMigRes.error.retryable === true && migGetterHits === 0, true, `${tag}: MigrationError with getter code ignored without invoking getter`);
    const bogusCodeRes = await new RecordMigrationService(driftStub('bogus-mig-code'), regNoop).plan(sess);
    assert.equal(bogusCodeRes.ok === false && bogusCodeRes.error.code === 'STORAGE_UNAVAILABLE' && bogusCodeRes.error.retryable === true, true, `${tag}: MigrationError with unrecognized code falls back to STORAGE_UNAVAILABLE`);
    const foreignFail = await new RecordMigrationService(driftStub('list-throw'), regNoop).plan(sess);
    assert.equal(foreignFail.error.code === 'STORAGE_UNAVAILABLE' && foreignFail.error.retryable === true, true, `${tag}: foreign throw -> retryable STORAGE_UNAVAILABLE`);
    assert.equal(leaseDisposedCount, 8, `${tag}: #candidate disposes lease on every failure path`);
    const stubPlan = { sourceProfileId: sess.profileId, sourceRevision: 1, changes: [] };
    assert.equal((await new RecordMigrationService(driftStub('fresh-mismatch'), regNoop).apply(sess, stubPlan)).error.code, 'CONFLICT', `${tag}: assertFresh revision mismatch -> CONFLICT`);
    assert.equal((await new RecordMigrationService(driftStub('fresh-err'), regNoop).apply(sess, stubPlan)).error.code, 'LOCKED', `${tag}: assertFresh error code propagated faithfully`);

    // Non-empty migration commit failure -> propagates commit error (never returns ok: true)!
    const commitFailPlan = {
      sourceProfileId: sess.profileId,
      sourceRevision: 1,
      changes: [{ recordId: hexId(1), fromVersion: 1, toVersion: 2 }],
    };
    const commitFailRes = await new RecordMigrationService(driftStub('commit-fail'), regV2).apply(sess, commitFailPlan);
    assert.equal(commitFailRes.ok === false && commitFailRes.error.code === 'CONFLICT' && commitFailRes.error.retryable === false, true, `${tag}: non-empty commit failure propagates CONFLICT`);

    // Abort between #candidate and commit/assertFresh -> CANCELLED with 0 assertFresh calls!
    const midAbApply = new AbortController();
    let freshCalledOnAb = 0;
    const abVault = {
      captureSession: () => ({ ok: true, value: { current: () => ({ ...sess, revision: 1 }), dispose: () => {} } }),
      list: async () => { midAbApply.abort(); return { ok: true, value: [] }; },
      commit: async () => ({ ok: true, value: 2 }),
      assertFresh: async () => { freshCalledOnAb++; return { ok: true, value: 1 }; },
      readPersisted: async () => ({ ok: true, value: [] }),
    };
    assert.equal((await new RecordMigrationService(abVault, regNoop).apply(sess, stubPlan, midAbApply.signal)).error.code, 'CANCELLED', `${tag}: mid-apply abort -> CANCELLED`);
    assert.equal(freshCalledOnAb, 0, `${tag}: mid-apply abort prevented assertFresh`);

    // Exact MAX_IN_PLACE_CHANGES = 256 succeeds vs exact 257 -> LIMIT_EXCEEDED; InternalMigrationResealer handles 260 records!
    const bigSess = (await vault.create(PASS_A)).value;
    const mut256 = Array.from({ length: MAX_IN_PLACE_CHANGES }, (_, i) => ({ op: 'put', record: makeRecord(1000 + i, 'trade', 1, `r${i}`) }));
    assert.equal((await vault.commit(bigSess.sessionId, 0, mut256)).value, 1, `${tag}: commit 256 trade records ok`);
    const migBig = new RecordMigrationService(vault, regV2);
    assert.equal((await migBig.plan({ ...bigSess, revision: 1 })).value.changes.length, MAX_IN_PLACE_CHANGES, `${tag}: plan at exact 256 changes succeeds`);

    // Add 1 more (exact 257 = MAX_IN_PLACE_CHANGES + 1) -> in-place plan returns LIMIT_EXCEEDED!
    assert.equal((await vault.commit(bigSess.sessionId, 1, [{ op: 'put', record: makeRecord(2000, 'trade', 1, 'x0') }])).value, 2, `${tag}: commit 257th record ok`);
    const over257Plan = await migBig.plan({ ...bigSess, revision: 2 });
    assert.equal(over257Plan.ok === false && over257Plan.error.code === 'LIMIT_EXCEEDED' && over257Plan.error.message.includes('in-place limit'), true, `${tag}: exact 257 changes -> LIMIT_EXCEEDED with specific message`);

    // Add 3 more (total 260) for InternalMigrationResealer!
    const mut3 = Array.from({ length: 3 }, (_, i) => ({ op: 'put', record: makeRecord(2001 + i, 'trade', 1, `x${i + 1}`) }));
    assert.equal((await vault.commit(bigSess.sessionId, 2, mut3)).value, 3, `${tag}: commit 3 more records (total 260) ok`);

    // 4. InternalMigrationResealer: defensive map copy, unknown/non-string migrationId, frozen BUSY singleton, AbortSignal forwarding, happy 260-record fresh-key reseal!
    const regMap = new Map([['trade-v2', regV2]]);
    const resealer = new InternalMigrationResealer(vault, regMap);
    regMap.clear(); // mutating caller's map MUST NOT remove registered migration!
    const bigEnv = (await vault.exportEncrypted(bigSess.profileId)).value;
    const reqBase = { sourceSessionId: bigSess.sessionId, expectedKeyId: bigEnv.keyId, expectedRevision: 3, migrationId: 'trade-v2' };

    assert.equal((await resealer.migrateAndReseal({ ...reqBase, migrationId: 'missing' }, PASS_B)).error.code, 'UNSUPPORTED_VERSION', `${tag}: unknown migrationId -> UNSUPPORTED_VERSION`);
    assert.equal((await resealer.migrateAndReseal(null, PASS_B)).error.code, 'UNSUPPORTED_VERSION', `${tag}: null request -> UNSUPPORTED_VERSION`);

    const slotHold = claimRecoverySlot();
    try {
      const busyRes = await resealer.migrateAndReseal(reqBase, PASS_B);
      assert.equal(
        Object.isFrozen(busyRes) && Object.isFrozen(busyRes.error) &&
          busyRes.ok === false && busyRes.error.code === 'BUSY' && busyRes.error.retryable === false,
        true,
        `${tag}: resealer while slot held -> deeply frozen BUSY singleton`,
      );
    } finally {
      slotHold();
    }

    const addWsBeforeResealAb = mem.calls.addWithSource;
    assert.equal((await resealer.migrateAndReseal(reqBase, PASS_B, preAb.signal)).error.code, 'CANCELLED', `${tag}: resealer forwards AbortSignal to resealSnapshot -> CANCELLED`);
    assert.equal(mem.calls.addWithSource, addWsBeforeResealAb, `${tag}: aborted resealer made 0 addWithSource calls`);

    const resealReceipt = (await resealer.migrateAndReseal(reqBase, PASS_B)).value;
    assert.equal(
      Object.isFrozen(resealReceipt) && resealReceipt.sourceProfileId === bigSess.profileId &&
        resealReceipt.newProfileId !== bigSess.profileId && resealReceipt.newKeyId !== bigEnv.keyId &&
        resealReceipt.revision === 0 && resealReceipt.records === 260,
      true,
      `${tag}: InternalMigrationResealer migrates 260 records into fresh-key profile`,
    );
    const resealedSess = (await vault.unlock(resealReceipt.newProfileId, PASS_B)).value;
    const resealedRecs = (await vault.list(resealedSess.sessionId)).value;
    assert.equal(resealedRecs.length === 260 && resealedRecs.every(r => r.schemaVersion === 2), true, `${tag}: all 260 resealed records are v2`);
    const slotAfterReseal = claimRecoverySlot();
    assert.equal(typeof slotAfterReseal, 'function', `${tag}: resealer releases recovery slot after completion`);
    slotAfterReseal();
  } finally {
    vault.dispose();
  }
});

// ============================================================================
// TEST 4: vault-service.ts Part 1 — Lifecycle/Idle Clock, Dispose, Create/Unlock/ListProfiles/Export, Read/List, CaptureSession & Lock
// ============================================================================
test('PBT: EncryptedVaultService lifecycle/idle clock, create/unlock/listProfiles/export, read/list, captureSession & lock invariants', async () => {
  const seed = 0x81b2c004;
  const tag = `seed=0x${seed.toString(16)} tag=storage-vault-service-core`;

  // 1. Lifecycle mode: mock globalThis.window & globalThis.document with deterministic monotonic clock, restored in finally!
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const winTarget = new EventTarget();
  const docTarget = new EventTarget();
  const winAdded = [];
  const winRemoved = [];
  const docAdded = [];
  const docRemoved = [];
  const origWinAdd = winTarget.addEventListener.bind(winTarget);
  const origWinRem = winTarget.removeEventListener.bind(winTarget);
  const origDocAdd = docTarget.addEventListener.bind(docTarget);
  const origDocRem = docTarget.removeEventListener.bind(docTarget);
  winTarget.addEventListener = (type, fn, opts) => {
    winAdded.push({ type, capture: Boolean(opts?.capture ?? opts) });
    return origWinAdd(type, fn, opts);
  };
  winTarget.removeEventListener = (type, fn, opts) => {
    winRemoved.push({ type, capture: Boolean(opts?.capture ?? opts) });
    return origWinRem(type, fn, opts);
  };
  docTarget.addEventListener = (type, fn, opts) => {
    docAdded.push({ type, capture: Boolean(opts?.capture ?? opts) });
    return origDocAdd(type, fn, opts);
  };
  docTarget.removeEventListener = (type, fn, opts) => {
    docRemoved.push({ type, capture: Boolean(opts?.capture ?? opts) });
    return origDocRem(type, fn, opts);
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: winTarget });
  Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value: docTarget });

  const memLife = makeMemoryStore();
  const fpLife = makeFastProvider(seed);
  let clockNow = 10_000;
  let clockThrows = false;
  let lifeVault = null;
  let lease1 = null;
  let leaseDisp = null;
  try {
    lifeVault = new EncryptedVaultService(memLife.store, fpLife.provider, {
      lifecycle: true,
      ownsStore: true,
      now: () => {
        if (clockThrows) throw new Error('clock-boom');
        return clockNow;
      },
    });
    assert.deepEqual(winAdded, [{ type: 'pagehide', capture: false }], `${tag}: lifecycle registers window pagehide listener`);
    assert.deepEqual(
      docAdded,
      [{ type: 'keydown', capture: true }, { type: 'pointerdown', capture: true }],
      `${tag}: lifecycle registers document keydown & pointerdown capture listeners`,
    );

    const s1 = (await lifeVault.create(PASS_A)).value;
    let lease1Revoked = 0;
    lease1 = lifeVault.captureSession(s1, () => { lease1Revoked++; }).value;
    // Advance to deadline - 1 (10_000 + 300_000 - 1 = 309_999) -> still alive!
    clockNow = 309_999;
    assert.equal((await lifeVault.list(s1.sessionId)).ok && lease1.current() !== null, true, `${tag}: session alive at deadline - 1ms`);

    // Untrusted keydown & pointerdown MUST NOT extend original deadline 310_000; calling lease1.current() FIRST enforces idle check & revokes!
    docTarget.dispatchEvent(new Event('keydown'));
    docTarget.dispatchEvent(new Event('pointerdown'));
    clockNow = 310_000;
    assert.equal(
      lease1.current() === null && lease1Revoked === 1 && (await lifeVault.list(s1.sessionId)).error.code === 'LOCKED',
      true,
      `${tag}: untrusted events do not extend deadline and lease.current() enforces idle timeout`,
    );

    // Trusted keydown extends deadline (310_000 -> 609_999 + 300_000 = 909_999), then trusted pointerdown extends to 1_000_000!
    const sKd = (await lifeVault.unlock(s1.profileId, PASS_A)).value;
    clockNow = 609_999;
    const trustedKd = new Event('keydown');
    Object.defineProperty(trustedKd, 'isTrusted', { value: true });
    docTarget.dispatchEvent(trustedKd);
    clockNow = 700_000;
    assert.equal((await lifeVault.list(sKd.sessionId)).ok, true, `${tag}: trusted keydown extended idle deadline`);

    const trustedPd = new Event('pointerdown');
    Object.defineProperty(trustedPd, 'isTrusted', { value: true });
    docTarget.dispatchEvent(trustedPd); // deadline now 700_000 + 300_000 = 1_000_000!

    // Opening a 2nd session at 900_000 (non-trusted #resetIdle) MUST NOT extend active deadline past 1_000_000!
    clockNow = 900_000;
    const sSecond = (await lifeVault.create(PASS_A)).value;
    clockNow = 1_000_000;
    assert.equal(
      (await lifeVault.list(sKd.sessionId)).error.code === 'LOCKED' &&
        (await lifeVault.list(sSecond.sessionId)).error.code === 'LOCKED',
      true,
      `${tag}: non-trusted session registration does not extend active idle deadline`,
    );

    // Synchronous captureSession enforces idle deadline directly!
    const sCap = (await lifeVault.unlock(s1.profileId, PASS_A)).value;
    clockNow = 1_300_000;
    assert.equal(lifeVault.captureSession(sCap, () => {}).error.code, 'LOCKED', `${tag}: captureSession locks expired session synchronously`);

    // Mid-microtask idle expiry inside read() caught by #guard after Promise turn!
    const sMid = (await lifeVault.unlock(s1.profileId, PASS_A)).value;
    clockNow = 1_599_999;
    const pMidRead = lifeVault.read(sMid.sessionId, hexId(1));
    clockNow = 1_600_000;
    assert.equal((await pMidRead).error.code, 'LOCKED', `${tag}: mid-microtask idle expiry locks pending read()`);

    // Backward clock & throwing clock lock immediately!
    const s2 = (await lifeVault.unlock(s1.profileId, PASS_A)).value;
    clockNow = 1_599_999;
    assert.equal((await lifeVault.list(s2.sessionId)).error.code, 'LOCKED', `${tag}: backward clock locks session`);

    clockNow = 1_700_000;
    const s4 = (await lifeVault.unlock(s1.profileId, PASS_A)).value;
    clockThrows = true;
    assert.equal((await lifeVault.list(s4.sessionId)).error.code, 'LOCKED', `${tag}: throwing clock locks session`);
    clockThrows = false;

    // Fresh vault with negative clock (-1 < 0 while #lastTime is still -Infinity) locks immediately!
    let negClockVault = null;
    try {
      negClockVault = new EncryptedVaultService(makeMemoryStore().store, fpLife.provider, {
        lifecycle: true,
        now: () => -1,
      });
      const sNeg = (await negClockVault.create(PASS_A)).value;
      assert.equal((await negClockVault.list(sNeg.sessionId)).error.code, 'LOCKED', `${tag}: fresh negative clock locks immediately`);
    } finally {
      negClockVault?.dispose();
    }

    // pagehide locks all sessions immediately!
    clockNow = 1_800_000;
    const s5 = (await lifeVault.unlock(s1.profileId, PASS_A)).value;
    winTarget.dispatchEvent(new Event('pagehide'));
    assert.equal((await lifeVault.list(s5.sessionId)).error.code, 'LOCKED', `${tag}: pagehide event locks all sessions`);

    // dispose() locks active sessions & revokes live leases, removes exact capture listeners, unsubscribes & closes owned store!
    clockNow = 1_900_000;
    const sDisp = (await lifeVault.unlock(s1.profileId, PASS_A)).value;
    let dispRevoked = 0;
    leaseDisp = lifeVault.captureSession(sDisp, () => { dispRevoked++; }).value;
    lifeVault.dispose();
    lifeVault.dispose(); // idempotent!
    assert.equal(
      dispRevoked === 1 && leaseDisp.current() === null &&
        memLife.calls.close === 1 && memLife.calls.unsubscribed === 1,
      true,
      `${tag}: dispose locks active session, revokes lease, unsubscribes & closes owned store`,
    );
    assert.deepEqual(winRemoved, winAdded, `${tag}: dispose removes exact window listener`);
    assert.deepEqual(docRemoved, docAdded, `${tag}: dispose removes exact document capture listeners`);
    const postDispRes = await lifeVault.listProfiles();
    assert.equal(postDispRes.error.code === 'LOCKED' && postDispRes.error.retryable === false, true, `${tag}: post-dispose listProfiles -> non-retryable LOCKED`);
  } finally {
    lease1?.dispose();
    leaseDisp?.dispose();
    lifeVault?.dispose();
    if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow);
    else delete globalThis.window;
    if (prevDocument) Object.defineProperty(globalThis, 'document', prevDocument);
    else delete globalThis.document;
  }

  // 2. create, unlock, listProfiles, exportEncrypted, read, list, captureSession & lock/lockAll invariants!
  const mem = makeMemoryStore();
  const fp = makeFastProvider(seed + 10);
  let vault = null;
  let leaseOldRev = null;
  let leaseThrow = null;
  let leaseDisposed = null;
  try {
    vault = new EncryptedVaultService(mem.store, fp.provider, { lifecycle: false });

    // create pre-checks & edge cases (including retryable: false assertions and trailing sessionGuard after assertCurrent)!
    const invCreateRes = await vault.create(PASS_A, undefined, 'bad');
    assert.equal(invCreateRes.error.code === 'INVALID_INPUT' && invCreateRes.error.retryable === false, true, `${tag}: create non-function assertCurrent -> non-retryable INVALID_INPUT`);
    assert.equal((await vault.create('')).error.code, 'INVALID_INPUT', `${tag}: create empty passphrase -> INVALID_INPUT`);
    assert.equal((await vault.create(PASS_A, {})).error.code, 'INVALID_INPUT', `${tag}: create non-AbortSignal -> INVALID_INPUT`);
    const preAb = new AbortController();
    preAb.abort();
    const cancelCreateRes = await vault.create(PASS_A, preAb.signal);
    assert.equal(cancelCreateRes.error.code === 'CANCELLED' && cancelCreateRes.error.retryable === false, true, `${tag}: create pre-aborted -> non-retryable CANCELLED`);
    assert.equal((await vault.create(PASS_A, undefined, () => { throw new Error('stale'); })).error.code, 'CANCELLED', `${tag}: create throwing assertCurrent -> CANCELLED`);
    const kdfBeforeLockAssert = fp.stats.deriveKeyCalls;
    const addBeforeLockAssert = mem.calls.add;
    assert.equal((await vault.create(PASS_A, undefined, () => { vault.lockAll(); })).error.code, 'LOCKED', `${tag}: create lockAll inside assertCurrent -> LOCKED via trailing sessionGuard`);
    assert.equal(fp.stats.deriveKeyCalls === kdfBeforeLockAssert && mem.calls.add === addBeforeLockAssert, true, `${tag}: create lockAll inside assertCurrent made 0 KDF/add calls`);

    // create: own addEventListener/removeEventListener traps on real AbortSignal are bypassed by primordial Reflect.apply!
    const trappedSig = new AbortController().signal;
    let ownTrapHits = 0;
    Object.defineProperty(trappedSig, 'addEventListener', { value() { ownTrapHits++; throw new Error('add-boom'); } });
    Object.defineProperty(trappedSig, 'removeEventListener', { value() { ownTrapHits++; throw new Error('rem-boom'); } });
    const createdTrapped = await vault.create(PASS_A, trappedSig);
    assert.equal(createdTrapped.ok && ownTrapHits === 0, true, `${tag}: create bypasses own AbortSignal traps via primordial Reflect.apply`);
    vault.lock(createdTrapped.value.sessionId);

    // create: abort & lockAll() during createEnvelope (onEncrypt) -> CANCELLED / LOCKED with 0 store.add calls!
    const addBeforeCreateEnc = mem.calls.add;
    const abCreateEnc = new AbortController();
    fp.hooks.onEncrypt = async (_alg, _k, _d, orig) => {
      abCreateEnc.abort();
      return orig();
    };
    try {
      assert.equal((await vault.create(PASS_A, abCreateEnc.signal)).error.code, 'CANCELLED', `${tag}: create abort in createEnvelope -> CANCELLED`);
      fp.hooks.onEncrypt = async (_alg, _k, _d, orig) => {
        vault.lockAll();
        return orig();
      };
      assert.equal((await vault.create(PASS_A)).error.code, 'LOCKED', `${tag}: create lockAll in createEnvelope -> LOCKED`);
    } finally {
      fp.hooks.onEncrypt = null;
    }
    assert.equal(mem.calls.add, addBeforeCreateEnc, `${tag}: create guard after createEnvelope skipped store.add`);

    // create: lockAll() during store.add aborts pending controller.signal and returns LOCKED (not CANCELLED)!
    const addIn = deferred();
    const addHold = deferred();
    let createLockSawAborted = false;
    mem.hooks.onAdd = async (_env, opts) => {
      addIn.resolve();
      await addHold.promise;
      createLockSawAborted = opts?.signal?.aborted === true;
      if (opts?.signal?.aborted) throw new VaultStorageError('CANCELLED');
    };
    const pCreateLock = vault.create(PASS_A);
    await addIn.promise;
    vault.lockAll();
    addHold.resolve();
    assert.equal((await pCreateLock).error.code, 'LOCKED', `${tag}: lockAll during create store.add -> LOCKED (not CANCELLED)`);
    assert.equal(createLockSawAborted, true, `${tag}: lockAll aborts pending create controller.signal`);
    mem.hooks.onAdd = null;

    // create: lockAll() AFTER store.add completes -> returns session metadata durably WITHOUT attaching revoked handle!
    mem.hooks.afterAdd = async () => { vault.lockAll(); };
    const durableCreate = (await vault.create(PASS_A)).value;
    mem.hooks.afterAdd = null;
    assert.equal(durableCreate.revision === 0 && mem.rows.has(durableCreate.profileId), true, `${tag}: create durable when lockAll fires after store.add`);
    assert.equal((await vault.list(durableCreate.sessionId)).error.code, 'LOCKED', `${tag}: post-add lockAll never attaches revoked key handle`);

    // #openJob serialization: concurrent unlock waits behind in-flight create before touching store.get!
    const open1In = deferred();
    const open1Hold = deferred();
    mem.hooks.onAdd = async () => {
      open1In.resolve();
      await open1Hold.promise;
      return undefined;
    };
    const pOpen1 = vault.create(PASS_A);
    await open1In.promise;
    const getBeforeOpen2 = mem.calls.get;
    const pOpen2 = vault.unlock(durableCreate.profileId, PASS_A);
    await (async () => {})();
    await (async () => {})();
    assert.equal(mem.calls.get, getBeforeOpen2, `${tag}: concurrent unlock waits in #openJob queue while create is active`);
    mem.hooks.onAdd = null;
    open1Hold.resolve();
    const [open1Res, open2Res] = await Promise.all([pOpen1, pOpen2]);
    assert.equal(open1Res.ok && open2Res.ok, true, `${tag}: serialized create & unlock both succeed cleanly`);
    vault.lock(open1Res.value.sessionId);
    vault.lock(open2Res.value.sessionId);

    // listProfiles: bad signal, pre-aborted (0 store.listProfileIds calls), mid-flight abort, happy path!
    assert.equal((await vault.listProfiles({})).error.code, 'INVALID_INPUT', `${tag}: listProfiles non-AbortSignal -> INVALID_INPUT`);
    const listCallsBeforePreAb = mem.calls.listProfileIds;
    assert.equal((await vault.listProfiles(preAb.signal)).error.code, 'CANCELLED', `${tag}: listProfiles pre-aborted -> CANCELLED`);
    assert.equal(mem.calls.listProfileIds, listCallsBeforePreAb, `${tag}: listProfiles pre-aborted made 0 store.listProfileIds calls`);
    const midListAb = new AbortController();
    mem.hooks.onList = async () => { midListAb.abort(); return { profileIds: [], truncated: false }; };
    assert.equal((await vault.listProfiles(midListAb.signal)).error.code, 'CANCELLED', `${tag}: listProfiles mid-flight abort -> CANCELLED`);
    mem.hooks.onList = null;
    const inv = (await vault.listProfiles()).value;
    assert.equal(inv.profileIds.includes(durableCreate.profileId) && inv.truncated === false, true, `${tag}: listProfiles includes durable created profile`);

    // exportEncrypted: bad id, NOT_FOUND, errorCode getter/proto hardening, deeply frozen envelope/wrappedKey/snapshot!
    assert.equal((await vault.exportEncrypted('bad')).error.code, 'INVALID_INPUT', `${tag}: exportEncrypted bad id -> INVALID_INPUT`);
    const notFoundExp = await vault.exportEncrypted(hexId(999));
    assert.equal(notFoundExp.error.code === 'NOT_FOUND' && notFoundExp.error.retryable === false, true, `${tag}: exportEncrypted missing -> non-retryable NOT_FOUND`);

    let vsCodeHits = 0;
    const vsGetterErr = new VaultStorageError('NOT_FOUND');
    Object.defineProperty(vsGetterErr, 'code', { configurable: true, get() { vsCodeHits++; return 'NOT_FOUND'; } });
    mem.hooks.onGet = async () => { throw vsGetterErr; };
    const vsGetterRes = await vault.exportEncrypted(durableCreate.profileId);
    assert.equal(
      vsGetterRes.ok === false && vsGetterRes.error.code === 'STORAGE_UNAVAILABLE' && vsGetterRes.error.retryable === true && vsCodeHits === 0,
      true,
      `${tag}: VaultStorageError getter code ignored without invoking getter`,
    );
    const vsProtoCodeErr = new VaultStorageError('NOT_FOUND');
    Object.defineProperty(vsProtoCodeErr, 'code', { configurable: true, value: 'toString' });
    mem.hooks.onGet = async () => { throw vsProtoCodeErr; };
    const vsProtoRes = await vault.exportEncrypted(durableCreate.profileId);
    assert.equal(
      vsProtoRes.ok === false && vsProtoRes.error.code === 'STORAGE_UNAVAILABLE' && vsProtoRes.error.retryable === true &&
        typeof vsProtoRes.error.message === 'string' && vsProtoRes.error.message.length > 0,
      true,
      `${tag}: VaultStorageError prototype-key code falls back to STORAGE_UNAVAILABLE with string message`,
    );
    mem.hooks.onGet = null;

    const expEnv = (await vault.exportEncrypted(durableCreate.profileId)).value;
    assert.equal(Object.isFrozen(expEnv) && Object.isFrozen(expEnv.wrappedKey) && Object.isFrozen(expEnv.snapshot), true, `${tag}: exportEncrypted deeply frozen`);

    // unlock: bad id (including uppercase hex), bad pass, NOT_FOUND, wrong pass, mid-flight abort/lock in get & KDF, token buffer zeroization, randomToken collision -> ALREADY_EXISTS, RNG throw -> UNSUPPORTED_ENVIRONMENT!
    assert.equal((await vault.unlock('bad', PASS_A)).error.code, 'INVALID_INPUT', `${tag}: unlock bad id -> INVALID_INPUT`);
    assert.equal((await vault.unlock('A'.repeat(32), PASS_A)).error.code, 'INVALID_INPUT', `${tag}: unlock uppercase hex id -> INVALID_INPUT`);
    assert.equal((await vault.unlock(durableCreate.profileId, '')).error.code, 'INVALID_INPUT', `${tag}: unlock empty pass -> INVALID_INPUT`);
    assert.equal((await vault.unlock(hexId(999), PASS_A)).error.code, 'NOT_FOUND', `${tag}: unlock missing -> NOT_FOUND`);
    const badPassRes = await vault.unlock(durableCreate.profileId, PASS_B);
    assert.equal(badPassRes.error.code === 'AUTHENTICATION_FAILED' && badPassRes.error.retryable === false, true, `${tag}: unlock wrong pass -> non-retryable AUTHENTICATION_FAILED`);

    // Mid-flight abort & lockAll inside store.get during unlock -> CANCELLED / LOCKED with 0 KDF calls!
    const kdfBeforeUnlockGet = fp.stats.deriveKeyCalls;
    const unlockAbGet = new AbortController();
    mem.hooks.onGet = async pid => {
      unlockAbGet.abort();
      return structuredClone(mem.rows.get(pid));
    };
    assert.equal((await vault.unlock(durableCreate.profileId, PASS_A, unlockAbGet.signal)).error.code, 'CANCELLED', `${tag}: unlock abort in store.get -> CANCELLED`);
    mem.hooks.onGet = async pid => {
      vault.lockAll();
      return structuredClone(mem.rows.get(pid));
    };
    assert.equal((await vault.unlock(durableCreate.profileId, PASS_A)).error.code, 'LOCKED', `${tag}: unlock lockAll in store.get -> LOCKED`);
    mem.hooks.onGet = null;
    assert.equal(fp.stats.deriveKeyCalls, kdfBeforeUnlockGet, `${tag}: unlock guard after store.get skipped KDF`);

    // Mid-flight abort & lockAll inside KDF during unlock -> CANCELLED / LOCKED!
    const unlockAbKdf = new AbortController();
    fp.hooks.onDeriveKey = async () => {
      unlockAbKdf.abort();
      return undefined;
    };
    assert.equal((await vault.unlock(durableCreate.profileId, PASS_A, unlockAbKdf.signal)).error.code, 'CANCELLED', `${tag}: unlock abort in KDF -> CANCELLED`);
    fp.hooks.onDeriveKey = async () => {
      vault.lockAll();
      return undefined;
    };
    assert.equal((await vault.unlock(durableCreate.profileId, PASS_A)).error.code, 'LOCKED', `${tag}: unlock lockAll in KDF -> LOCKED`);
    fp.hooks.onDeriveKey = null;

    // Capture 32-byte random token buffer during unlock to verify #randomToken zeroes raw bytes in finally!
    let capturedTokBuf = null;
    fp.hooks.onRandom = target => {
      if (target.byteLength === 32) capturedTokBuf = target;
      return undefined;
    };
    const unlocked = (await vault.unlock(durableCreate.profileId, PASS_A)).value;
    fp.hooks.onRandom = null;
    assert.equal(capturedTokBuf !== null && capturedTokBuf.every(b => b === 0), true, `${tag}: #randomToken zeroes 32-byte token buffer`);

    const existingTokBytes = decodeBase64url(unlocked.sessionId, 32, 32);
    fp.hooks.onRandom = target => {
      if (target.byteLength === 32) { target.set(existingTokBytes); return target; }
      return undefined;
    };
    const dupTokRes = await vault.unlock(durableCreate.profileId, PASS_A);
    assert.equal(dupTokRes.error.code === 'ALREADY_EXISTS' && dupTokRes.error.retryable === false, true, `${tag}: unlock colliding session token -> non-retryable ALREADY_EXISTS`);
    fp.hooks.onRandom = () => { throw new Error('rng-broken'); };
    assert.equal((await vault.unlock(durableCreate.profileId, PASS_A)).error.code, 'UNSUPPORTED_ENVIRONMENT', `${tag}: unlock RNG throw -> UNSUPPORTED_ENVIRONMENT`);
    fp.hooks.onRandom = null;

    // read & list: validation, uppercase hex rejection, defensive copies, filter kinds, mid-microtask lock refusal!
    await vault.commit(unlocked.sessionId, 0, [
      { op: 'put', record: makeRecord(1, 'identity', 1, 'id-1') },
      { op: 'put', record: makeRecord(2, 'trade', 1, 'tr-2') },
    ]);
    assert.equal((await vault.read(unlocked.sessionId, 'bad-id')).error.code, 'INVALID_INPUT', `${tag}: read invalid record id -> INVALID_INPUT`);
    assert.equal((await vault.read(unlocked.sessionId, 'A'.repeat(32))).error.code, 'INVALID_INPUT', `${tag}: read uppercase hex record id -> INVALID_INPUT`);
    assert.equal((await vault.read('short-tok', hexId(1))).error.code, 'INVALID_INPUT', `${tag}: read invalid token -> INVALID_INPUT`);
    assert.equal((await vault.read(unlocked.sessionId, hexId(999))).value, null, `${tag}: read absent record -> null`);
    const readRec = (await vault.read(unlocked.sessionId, hexId(1))).value;
    readRec.payload = 'mutated';
    assert.notEqual((await vault.read(unlocked.sessionId, hexId(1))).value.payload, 'mutated', `${tag}: read returns defensive copy`);

    assert.equal((await vault.list(unlocked.sessionId, 'bogus')).error.code, 'INVALID_INPUT', `${tag}: list invalid filter -> INVALID_INPUT`);
    assert.equal((await vault.list(unlocked.sessionId, 'trade')).value.length, 1, `${tag}: list filtered by kind exact`);
    const listCopy = (await vault.list(unlocked.sessionId)).value;
    assert.equal(listCopy.length, 2, `${tag}: list unfiltered returns all records`);
    listCopy[0].payload = 'mutated-list';
    assert.notEqual((await vault.read(unlocked.sessionId, hexId(1))).value.payload, 'mutated-list', `${tag}: list returns defensive copies isolated from read`);
    assert.notEqual((await vault.list(unlocked.sessionId)).value[0].payload, 'mutated-list', `${tag}: list returns defensive copies isolated from subsequent list`);

    // captureSession strict fields & revision bounds + revocation isolation!
    class SubObj {}
    const getterSess = { sessionId: unlocked.sessionId, profileId: unlocked.profileId };
    Object.defineProperty(getterSess, 'revision', { enumerable: true, get() { return 1; } });
    for (const [label, badInput, badCb] of [
      ['null', null, () => {}],
      ['array', [], () => {}],
      ['sub-proto', Object.assign(new SubObj(), { sessionId: unlocked.sessionId, profileId: unlocked.profileId, revision: 1 }), () => {}],
      ['extra-key', { ...unlocked, revision: 1, extra: 1 }, () => {}],
      ['getter-prop', getterSess, () => {}],
      ['non-fn-cb', { ...unlocked, revision: 1 }, null],
      ['neg-rev', { ...unlocked, revision: -1 }, () => {}],
      ['over-max-rev', { ...unlocked, revision: MAX_REVISION + 1 }, () => {}],
    ]) {
      assert.equal(vault.captureSession(badInput, badCb).error.code, 'INVALID_INPUT', `${tag}: captureSession bad (${label}) -> INVALID_INPUT`);
    }
    assert.equal(vault.captureSession({ ...unlocked, profileId: hexId(555), revision: 1 }, () => {}).error.code, 'LOCKED', `${tag}: captureSession wrong profileId -> LOCKED`);
    assert.equal(vault.captureSession({ ...unlocked, revision: 2 }, () => {}).error.code, 'LOCKED', `${tag}: captureSession future revision > current -> LOCKED`);

    // Passing revision 0 while live is 1 succeeds and lease.current() reflects live revision 1!
    let revokes = 0;
    leaseOldRev = vault.captureSession({ ...unlocked, revision: 0 }, () => { revokes++; }).value;
    leaseThrow = vault.captureSession({ ...unlocked, revision: 1 }, () => { throw new Error('observer-crash'); }).value;
    leaseDisposed = vault.captureSession({ ...unlocked, revision: 1 }, () => { revokes += 100; }).value;
    leaseDisposed.dispose();
    assert.equal(Object.isFrozen(leaseOldRev.current()) && leaseOldRev.current().revision === 1 && leaseDisposed.current() === null, true, `${tag}: lease.current() reflects live revision & disposed lease is null`);

    // Mid-microtask lock catches in-flight read() and list(), invokes surviving revocations despite throwing observer!
    const pReadRace = vault.read(unlocked.sessionId, hexId(1));
    const pListRace = vault.list(unlocked.sessionId);
    vault.lock(unlocked.sessionId);
    vault.lock(unlocked.sessionId); // idempotent on unknown/already-locked token!
    assert.equal((await pReadRace).error.code === 'LOCKED' && (await pListRace).error.code === 'LOCKED', true, `${tag}: mid-microtask lock refuses pending read/list with LOCKED`);
    assert.equal(revokes === 1 && leaseOldRev.current() === null && leaseThrow.current() === null, true, `${tag}: lock revokes all live leases synchronously despite throwing observer`);

    // Store invalidation calls lockAll()!
    const sInv = (await vault.unlock(durableCreate.profileId, PASS_A)).value;
    mem.invalidate();
    assert.equal((await vault.list(sInv.sessionId)).error.code, 'LOCKED', `${tag}: store invalidation locks active session`);
  } finally {
    leaseOldRev?.dispose();
    leaseThrow?.dispose();
    leaseDisposed?.dispose();
    vault?.dispose();
  }
});

// ============================================================================
// TEST 5: vault-service.ts Part 2 — commit, mutationCopies, readPersisted, assertFresh, verifyBackup & resealSnapshot
// ============================================================================
test('PBT: EncryptedVaultService commit, mutationCopies, readPersisted, assertFresh, verifyBackup & resealSnapshot invariants', async () => {
  const seed = 0x81b2c005;
  const tag = `seed=0x${seed.toString(16)} tag=storage-vault-service-ops`;

  const mem = makeMemoryStore();
  const fp = makeFastProvider(seed);
  let vault = null;
  let backupSvc = null;
  try {
    vault = new EncryptedVaultService(mem.store, fp.provider, { lifecycle: false });
    backupSvc = new EncryptedBackupService(mem.store, fp.provider);
    const s = (await vault.create(PASS_A)).value;

    // 1. commit pre-validation & hostile mutationCopies matrix!
    assert.equal((await vault.commit(s.sessionId, 0, [], {})).error.code, 'INVALID_INPUT', `${tag}: commit non-AbortSignal -> INVALID_INPUT`);
    assert.equal((await vault.commit(s.sessionId, 0, [], undefined, 'bad')).error.code, 'INVALID_INPUT', `${tag}: commit non-fn assertCurrent -> INVALID_INPUT`);
    assert.equal((await vault.commit(s.sessionId, -1, [])).error.code, 'INVALID_INPUT', `${tag}: commit negative expectedRevision -> INVALID_INPUT`);
    assert.equal((await vault.commit(s.sessionId, MAX_REVISION + 1, [])).error.code, 'INVALID_INPUT', `${tag}: commit expectedRevision > MAX_REVISION -> INVALID_INPUT`);

    class SubArr extends Array {}
    const extraPropArr = Object.assign([{ op: 'delete', id: hexId(1) }], { extra: 1 });
    const getterElemArr = [undefined];
    Object.defineProperty(getterElemArr, '0', { enumerable: true, get() { return { op: 'delete', id: hexId(1) }; } });
    const getterOpObj = {};
    Object.defineProperty(getterOpObj, 'op', { enumerable: true, get() { return 'delete'; } });
    for (const [label, badMuts, expectedCode] of [
      ['non-array', 'bad', 'INVALID_INPUT'],
      ['subarray', new SubArr({ op: 'delete', id: hexId(1) }), 'INVALID_INPUT'],
      ['over-256', Array.from({ length: 257 }, (_, i) => ({ op: 'delete', id: hexId(i + 1) })), 'LIMIT_EXCEEDED'],
      ['extra-prop-arr', extraPropArr, 'INVALID_INPUT'],
      ['getter-elem-arr', getterElemArr, 'INVALID_INPUT'],
      ['non-obj-elem', ['bad'], 'INVALID_INPUT'],
      ['getter-op', [getterOpObj], 'INVALID_INPUT'],
      ['unknown-op', [{ op: 'patch', id: hexId(1) }], 'INVALID_INPUT'],
      ['delete-extra-key', [{ op: 'delete', id: hexId(1), extra: 1 }], 'INVALID_INPUT'],
      ['put-extra-key', [{ op: 'put', record: makeRecord(1), extra: 1 }], 'INVALID_INPUT'],
      ['dup-id-put-del', [{ op: 'put', record: makeRecord(1) }, { op: 'delete', id: hexId(1) }], 'INVALID_INPUT'],
    ]) {
      assert.equal((await vault.commit(s.sessionId, 0, badMuts)).error.code, expectedCode, `${tag}: mutationCopies fault (${label}) -> ${expectedCode}`);
    }

    // Empty commit is read-only (0 CAS writes) and returns expectedRevision; concurrent commits serialize via state.tail & sort canonically!
    const cas0 = mem.calls.compareAndSwap;
    assert.equal((await vault.commit(s.sessionId, 0, [])).value, 0, `${tag}: empty commit returns 0`);
    assert.equal(mem.calls.compareAndSwap, cas0, `${tag}: empty commit makes 0 CAS writes`);

    const cas1In = deferred();
    const cas1Hold = deferred();
    const cas1Before = mem.calls.compareAndSwap;
    mem.hooks.onCas = async () => {
      cas1In.resolve();
      await cas1Hold.promise;
      return undefined;
    };
    const pC1 = vault.commit(s.sessionId, 0, [
      { op: 'put', record: makeRecord(30, 'trade', 1, 'z') },
      { op: 'put', record: makeRecord(10, 'identity', 1, 'a') },
      { op: 'put', record: makeRecord(20, 'chat', 1, 'm') },
    ]);
    await cas1In.promise;
    const pC2 = vault.commit(s.sessionId, 1, [
      { op: 'delete', id: hexId(20) },
      { op: 'delete', id: hexId(999) },
    ]);
    await (async () => {})();
    await (async () => {})();
    assert.equal(mem.calls.compareAndSwap, cas1Before + 1, `${tag}: second commit waits in state.tail queue behind first CAS`);
    mem.hooks.onCas = null;
    cas1Hold.resolve();
    const [c1Res, c2Res] = await Promise.all([pC1, pC2]);
    assert.equal(c1Res.value === 1 && c2Res.value === 2, true, `${tag}: serialized commits advance rev 0 -> 1 -> 2 in exact order`);
    assert.deepEqual((await vault.list(s.sessionId)).value.map(r => r.id), [hexId(10), hexId(30)], `${tag}: committed records sorted canonically and delete applied`);

    // Mid-flight external abort in onGet during commit -> CANCELLED (0 encrypt/CAS calls, session stays live)!
    const abCommitGet = new AbortController();
    const encBeforeAbCommit = fp.stats.encryptCalls;
    const casBeforeAbCommit = mem.calls.compareAndSwap;
    mem.hooks.onGet = async pid => {
      abCommitGet.abort();
      return structuredClone(mem.rows.get(pid));
    };
    assert.equal((await vault.commit(s.sessionId, 2, [{ op: 'delete', id: hexId(30) }], abCommitGet.signal)).error.code, 'CANCELLED', `${tag}: commit mid-flight abort in onGet -> CANCELLED`);
    mem.hooks.onGet = null;
    assert.equal(
      fp.stats.encryptCalls === encBeforeAbCommit && mem.calls.compareAndSwap === casBeforeAbCommit && (await vault.list(s.sessionId)).ok,
      true,
      `${tag}: commit onGet abort skipped encrypt/CAS and preserved live session`,
    );

    // assertCurrent throw in commit -> CANCELLED (does NOT lock session!); assertCurrent locking without throwing -> LOCKED with 0 get/encrypt/CAS calls!
    assert.equal((await vault.commit(s.sessionId, 2, [{ op: 'delete', id: hexId(30) }], undefined, () => { throw new Error('stale-op'); })).error.code, 'CANCELLED', `${tag}: commit assertCurrent throw -> CANCELLED`);
    assert.equal((await vault.list(s.sessionId)).ok, true, `${tag}: commit assertCurrent CANCELLED preserves live session`);

    const sCommitAssertLock = (await vault.unlock(s.profileId, PASS_A)).value;
    const getBeforeCommitAL = mem.calls.get;
    const encBeforeCommitAL = fp.stats.encryptCalls;
    const casBeforeCommitAL = mem.calls.compareAndSwap;
    assert.equal(
      (await vault.commit(sCommitAssertLock.sessionId, 2, [{ op: 'delete', id: hexId(30) }], undefined, () => { vault.lock(sCommitAssertLock.sessionId); })).error.code,
      'LOCKED',
      `${tag}: commit lock inside assertCurrent -> LOCKED via trailing #guard`,
    );
    assert.equal(
      mem.calls.get === getBeforeCommitAL && fp.stats.encryptCalls === encBeforeCommitAL && mem.calls.compareAndSwap === casBeforeCommitAL,
      true,
      `${tag}: commit lock inside assertCurrent made 0 get/encrypt/CAS calls`,
    );

    // Mid-flight external abort inside encryptRevision (onEncrypt) during commit -> CANCELLED with 0 CAS writes!
    const abCommitEnc = new AbortController();
    const casBeforeAbCommitEnc = mem.calls.compareAndSwap;
    fp.hooks.onEncrypt = async (_alg, _k, _d, orig) => {
      abCommitEnc.abort();
      return orig();
    };
    try {
      assert.equal((await vault.commit(s.sessionId, 2, [{ op: 'delete', id: hexId(30) }], abCommitEnc.signal)).error.code, 'CANCELLED', `${tag}: commit abort in encryptRevision -> CANCELLED`);
    } finally {
      fp.hooks.onEncrypt = null;
    }
    assert.equal(mem.calls.compareAndSwap, casBeforeAbCommitEnc, `${tag}: commit guard after encryptRevision skipped CAS`);

    // External abort during onCas -> controller.signal aborted & CANCELLED (session stays live)!
    const casExtAb = new AbortController();
    const casExtIn = deferred();
    const casExtHold = deferred();
    let casExtSawAborted = false;
    mem.hooks.onCas = async (_exp, _next, opts) => {
      casExtIn.resolve();
      await casExtHold.promise;
      casExtSawAborted = opts?.signal?.aborted === true;
      if (opts?.signal?.aborted) throw new VaultStorageError('CANCELLED');
    };
    const pCasExt = vault.commit(s.sessionId, 2, [{ op: 'delete', id: hexId(30) }], casExtAb.signal);
    await casExtIn.promise;
    casExtAb.abort();
    casExtHold.resolve();
    assert.equal((await pCasExt).error.code === 'CANCELLED' && casExtSawAborted === true, true, `${tag}: commit external abort signals CAS controller and returns CANCELLED`);
    mem.hooks.onCas = null;
    assert.equal((await vault.list(s.sessionId)).ok, true, `${tag}: commit external abort preserves live session`);

    mem.hooks.onCas = async () => { throw new VaultStorageError('QUOTA_EXCEEDED'); };
    const quotaRes = await vault.commit(s.sessionId, 2, [{ op: 'delete', id: hexId(30) }]);
    mem.hooks.onCas = null;
    assert.equal(quotaRes.ok === false && quotaRes.error.code === 'QUOTA_EXCEEDED' && quotaRes.error.retryable === true, true, `${tag}: commit QUOTA_EXCEEDED retryable`);
    assert.equal((await vault.list(s.sessionId)).ok, true, `${tag}: QUOTA_EXCEEDED does not lock session`);

    // Stale expectedRevision -> non-retryable CONFLICT & locks session; tampered persisted row before encrypt -> CONFLICT, 0 encrypt/CAS & locks session!
    const sStaleRev = (await vault.unlock(s.profileId, PASS_A)).value;
    const staleRevRes = await vault.commit(sStaleRev.sessionId, 1, []);
    assert.equal(staleRevRes.ok === false && staleRevRes.error.code === 'CONFLICT' && staleRevRes.error.retryable === false, true, `${tag}: commit stale expectedRevision -> non-retryable CONFLICT`);
    assert.equal((await vault.list(sStaleRev.sessionId)).error.code, 'LOCKED', `${tag}: commit Failure(CONFLICT) locks session`);

    const sTamperCommit = (await vault.unlock(s.profileId, PASS_A)).value;
    const savedRowForCommit = structuredClone(mem.rows.get(s.profileId));
    const encBeforeTamper = fp.stats.encryptCalls;
    const casBeforeTamper = mem.calls.compareAndSwap;
    try {
      const badCommitRow = structuredClone(savedRowForCommit);
      badCommitRow.snapshot.ciphertext = flipBase64url(badCommitRow.snapshot.ciphertext);
      mem.rows.set(s.profileId, badCommitRow);
      assert.equal((await vault.commit(sTamperCommit.sessionId, 2, [{ op: 'delete', id: hexId(30) }])).error.code, 'CONFLICT', `${tag}: commit tampered persisted row -> CONFLICT`);
      assert.equal(fp.stats.encryptCalls === encBeforeTamper && mem.calls.compareAndSwap === casBeforeTamper, true, `${tag}: commit tampered row skipped encrypt & CAS`);
      assert.equal((await vault.list(sTamperCommit.sessionId)).error.code, 'LOCKED', `${tag}: commit tampered row locks session`);
    } finally {
      mem.rows.set(s.profileId, savedRowForCommit);
    }

    // Lock during onCas aborts state.operations controller.signal and converts VaultStorageError('CANCELLED') -> LOCKED!
    const sCasLock = (await vault.unlock(s.profileId, PASS_A)).value;
    const casLockIn = deferred();
    const casLockHold = deferred();
    let casLockSawAborted = false;
    mem.hooks.onCas = async (_exp, _next, opts) => {
      casLockIn.resolve();
      await casLockHold.promise;
      casLockSawAborted = opts?.signal?.aborted === true;
      if (opts?.signal?.aborted) throw new VaultStorageError('CANCELLED');
    };
    const pCasLock = vault.commit(sCasLock.sessionId, 2, [{ op: 'delete', id: hexId(30) }]);
    await casLockIn.promise;
    vault.lock(sCasLock.sessionId);
    casLockHold.resolve();
    assert.equal((await pCasLock).error.code === 'LOCKED' && casLockSawAborted === true, true, `${tag}: vault.lock during onCas aborts operation signal and returns LOCKED`);
    mem.hooks.onCas = null;

    // VaultStorageError('CONFLICT') & VaultStorageError('STORAGE_UNAVAILABLE') from onCas both lock session!
    const sCasConf = (await vault.unlock(s.profileId, PASS_A)).value;
    mem.hooks.onCas = async () => { throw new VaultStorageError('CONFLICT'); };
    const casConfRes = await vault.commit(sCasConf.sessionId, 2, [{ op: 'delete', id: hexId(30) }]);
    mem.hooks.onCas = null;
    assert.equal(casConfRes.error.code === 'CONFLICT' && casConfRes.error.retryable === false, true, `${tag}: onCas VaultStorageError(CONFLICT) non-retryable`);
    assert.equal((await vault.list(sCasConf.sessionId)).error.code, 'LOCKED', `${tag}: onCas VaultStorageError(CONFLICT) locks session`);

    const sCasUnavail = (await vault.unlock(s.profileId, PASS_A)).value;
    mem.hooks.onCas = async () => { throw new VaultStorageError('STORAGE_UNAVAILABLE'); };
    const casUnavailRes = await vault.commit(sCasUnavail.sessionId, 2, [{ op: 'delete', id: hexId(30) }]);
    mem.hooks.onCas = null;
    assert.equal(casUnavailRes.error.code === 'STORAGE_UNAVAILABLE' && casUnavailRes.error.retryable === true, true, `${tag}: onCas VaultStorageError(STORAGE_UNAVAILABLE) retryable`);
    assert.equal((await vault.list(sCasUnavail.sessionId)).error.code, 'LOCKED', `${tag}: onCas VaultStorageError(STORAGE_UNAVAILABLE) locks session`);

    // 2. readPersisted, assertFresh & per-session state.tail serialization across commit -> readPersisted / assertFresh / resealSnapshot!
    assert.equal((await vault.readPersisted(s.sessionId, {})).error.code, 'INVALID_INPUT', `${tag}: readPersisted bad signal -> INVALID_INPUT`);
    assert.equal((await vault.assertFresh(s.sessionId, {})).error.code, 'INVALID_INPUT', `${tag}: assertFresh bad signal -> INVALID_INPUT`);
    const persisted2 = (await vault.readPersisted(s.sessionId)).value;
    assert.deepEqual(persisted2.map(r => r.id), [hexId(10), hexId(30)], `${tag}: readPersisted decrypts exact persisted records`);
    assert.equal((await vault.assertFresh(s.sessionId)).value, 2, `${tag}: assertFresh returns current revision 2`);

    const sTail = (await vault.create(PASS_A)).value;
    const rpIn = deferred();
    const rpHold = deferred();
    mem.hooks.onCas = async () => { rpIn.resolve(); await rpHold.promise; return undefined; };
    const pTailC1 = vault.commit(sTail.sessionId, 0, [{ op: 'put', record: makeRecord(81, 'trade', 1, 'tail-rp') }]);
    await rpIn.promise;
    const pTailRp = vault.readPersisted(sTail.sessionId);
    await (async () => {})();
    await (async () => {})();
    mem.hooks.onCas = null;
    rpHold.resolve();
    const [tailC1Res, tailRpRes] = await Promise.all([pTailC1, pTailRp]);
    assert.equal(tailC1Res.value, 1, `${tag}: tail commit 1 succeeds`);
    assert.deepEqual(tailRpRes.value.map(r => r.id), [hexId(81)], `${tag}: readPersisted waits in state.tail and observes newly committed record`);

    const afIn = deferred();
    const afHold = deferred();
    mem.hooks.onCas = async () => { afIn.resolve(); await afHold.promise; return undefined; };
    const pTailC2 = vault.commit(sTail.sessionId, 1, [{ op: 'put', record: makeRecord(82, 'chat', 1, 'tail-af') }]);
    await afIn.promise;
    const pTailAf = vault.assertFresh(sTail.sessionId);
    await (async () => {})();
    await (async () => {})();
    mem.hooks.onCas = null;
    afHold.resolve();
    const [tailC2Res, tailAfRes] = await Promise.all([pTailC2, pTailAf]);
    assert.equal(tailC2Res.value === 2 && tailAfRes.value === 2, true, `${tag}: assertFresh waits in state.tail and returns updated revision 2`);

    const tailEnv2 = (await vault.exportEncrypted(sTail.profileId)).value;
    const rsTailIn = deferred();
    const rsTailHold = deferred();
    mem.hooks.onCas = async () => { rsTailIn.resolve(); await rsTailHold.promise; return undefined; };
    const pTailC3 = vault.commit(sTail.sessionId, 2, [{ op: 'put', record: makeRecord(83, 'journal', 1, 'tail-rs') }]);
    await rsTailIn.promise;
    const pTailRs = vault.resealSnapshot(sTail.sessionId, tailEnv2.keyId, 3, recs => recs, PASS_B);
    await (async () => {})();
    await (async () => {})();
    mem.hooks.onCas = null;
    rsTailHold.resolve();
    const [tailC3Res, tailRsRes] = await Promise.all([pTailC3, pTailRs]);
    assert.equal(tailC3Res.value === 3 && tailRsRes.ok === true && tailRsRes.value.records === 3, true, `${tag}: resealSnapshot waits in state.tail and reseals committed rev 3`);
    vault.lock(sTail.sessionId);

    // Stale persisted row: readPersisted returns CONFLICT without locking; assertFresh returns CONFLICT AND locks!
    const savedRow2 = structuredClone(mem.rows.get(s.profileId));
    const tamperedRow = structuredClone(savedRow2);
    tamperedRow.snapshot.ciphertext = flipBase64url(tamperedRow.snapshot.ciphertext);
    mem.rows.set(s.profileId, tamperedRow);
    assert.equal((await vault.readPersisted(s.sessionId)).error.code, 'CONFLICT', `${tag}: readPersisted stale row -> CONFLICT`);
    assert.equal((await vault.list(s.sessionId)).ok, true, `${tag}: readPersisted CONFLICT keeps session open`);
    assert.equal((await vault.assertFresh(s.sessionId)).error.code, 'CONFLICT', `${tag}: assertFresh stale row -> CONFLICT`);
    assert.equal((await vault.list(s.sessionId)).error.code, 'LOCKED', `${tag}: assertFresh CONFLICT locks session`);
    mem.rows.set(s.profileId, savedRow2);

    // 3. Re-unlock at rev 2 and verifyBackup complete matrix!
    const s2 = (await vault.unlock(s.profileId, PASS_A)).value;
    const backup2 = await backupSvc.export(s.profileId);

    const preAbOps = new AbortController();
    preAbOps.abort();
    assert.equal((await vault.verifyBackup(s2.sessionId, backup2, PASS_A, {})).error.code, 'INVALID_INPUT', `${tag}: verifyBackup bad signal -> INVALID_INPUT`);
    assert.equal((await vault.verifyBackup(s2.sessionId, backup2, PASS_A, undefined, 'bad')).error.code, 'INVALID_INPUT', `${tag}: verifyBackup bad assertCurrent -> INVALID_INPUT`);
    assert.equal((await vault.verifyBackup(s2.sessionId, backup2, '')).error.code, 'INVALID_INPUT', `${tag}: verifyBackup empty pass -> INVALID_INPUT`);
    assert.equal((await vault.verifyBackup(s2.sessionId, 'not-bytes', PASS_A)).error.code, 'INVALID_INPUT', `${tag}: verifyBackup non-Uint8Array -> INVALID_INPUT`);
    assert.equal((await vault.verifyBackup(s2.sessionId, new Uint8ClampedArray(backup2), PASS_A)).error.code, 'INVALID_INPUT', `${tag}: verifyBackup valid-payload Uint8ClampedArray rejected before parse -> INVALID_INPUT`);
    assert.equal((await vault.verifyBackup(s2.sessionId, new Uint16Array(4), PASS_A, preAbOps.signal)).error.code, 'INVALID_INPUT', `${tag}: verifyBackup Uint16Array rejected before pre-aborted signal -> INVALID_INPUT`);
    const overMaxVb = await vault.verifyBackup(s2.sessionId, new Uint8Array(MAX_BACKUP_BYTES + 1), PASS_A, preAbOps.signal);
    assert.equal(overMaxVb.error.code === 'LIMIT_EXCEEDED' && overMaxVb.error.retryable === false, true, `${tag}: verifyBackup > MAX_BACKUP_BYTES precedes pre-aborted signal -> non-retryable LIMIT_EXCEEDED`);

    // Recovery slot BUSY on verifyBackup & primordial AbortSignal bypass!
    const holdSlot = claimRecoverySlot();
    try {
      const busyVb = await vault.verifyBackup(s2.sessionId, backup2, PASS_A);
      assert.equal(busyVb.error.code === 'BUSY' && busyVb.error.retryable === false, true, `${tag}: verifyBackup while slot held -> non-retryable BUSY`);
    } finally {
      holdSlot();
    }
    const trappedVbSig = new AbortController().signal;
    let vbOwnTraps = 0;
    Object.defineProperty(trappedVbSig, 'addEventListener', { value() { vbOwnTraps++; throw new Error('vb-add'); } });
    Object.defineProperty(trappedVbSig, 'removeEventListener', { value() { vbOwnTraps++; throw new Error('vb-rem'); } });
    const vbTrapped = await vault.verifyBackup(s2.sessionId, backup2, PASS_A, trappedVbSig);
    assert.equal(vbTrapped.ok && vbOwnTraps === 0, true, `${tag}: verifyBackup bypasses own AbortSignal traps & releases slot`);

    // Bad checksum -> INVALID_INPUT; wrong passphrase -> AUTHENTICATION_FAILED; assertCurrent throw -> CANCELLED; assertCurrent lock without throwing -> LOCKED (0 digest/KDF)!
    const parsedB2 = parseBackupBytes(backup2);
    const badCk2 = encodeBackup({
      format: 'p2p-offramp-backup',
      version: 1,
      envelope: parsedB2.envelope,
      checksum: `${parsedB2.checksum[0] === '0' ? '1' : '0'}${parsedB2.checksum.slice(1)}`,
    });
    assert.equal((await vault.verifyBackup(s2.sessionId, badCk2, PASS_A)).error.code, 'INVALID_INPUT', `${tag}: verifyBackup checksum mismatch -> INVALID_INPUT`);
    assert.equal((await vault.verifyBackup(s2.sessionId, backup2, PASS_B)).error.code, 'AUTHENTICATION_FAILED', `${tag}: verifyBackup wrong passphrase -> AUTHENTICATION_FAILED`);
    assert.equal((await vault.verifyBackup(s2.sessionId, backup2, PASS_A, undefined, () => { throw new Error('vb-stale'); })).error.code, 'CANCELLED', `${tag}: verifyBackup assertCurrent throw -> CANCELLED`);

    const sVbAssertLock = (await vault.unlock(s.profileId, PASS_A)).value;
    const digBeforeVbAL = fp.stats.digestCalls;
    const kdfBeforeVbAL = fp.stats.deriveKeyCalls;
    assert.equal(
      (await vault.verifyBackup(sVbAssertLock.sessionId, backup2, PASS_A, undefined, () => { vault.lock(sVbAssertLock.sessionId); })).error.code,
      'LOCKED',
      `${tag}: verifyBackup lock inside assertCurrent -> LOCKED via trailing #guard`,
    );
    assert.equal(fp.stats.digestCalls === digBeforeVbAL && fp.stats.deriveKeyCalls === kdfBeforeVbAL, true, `${tag}: verifyBackup lock inside assertCurrent made 0 digest/KDF calls`);

    // Decrypted backup snapshot mismatch against state.snapshot -> AUTHENTICATION_FAILED!
    let vbDecMismatch = 0;
    fp.hooks.onDecrypt = async (_alg, _k, _d, orig) => {
      vbDecMismatch++;
      if (vbDecMismatch === 2) {
        const realPlain = new Uint8Array(await orig());
        const realSnap = decodeSnapshot(realPlain);
        return encodeSnapshot({ ...realSnap, records: [] }).buffer;
      }
      return orig();
    };
    assert.equal((await vault.verifyBackup(s2.sessionId, backup2, PASS_A)).error.code, 'AUTHENTICATION_FAILED', `${tag}: verifyBackup decrypted snapshot mismatch -> AUTHENTICATION_FAILED`);
    fp.hooks.onDecrypt = null;

    // Valid backup for a different profile -> CONFLICT (without locking session)!
    const otherSess = (await vault.create(PASS_A)).value;
    const otherBackup = await backupSvc.export(otherSess.profileId);
    assert.equal((await vault.verifyBackup(s2.sessionId, otherBackup, PASS_A)).error.code, 'CONFLICT', `${tag}: verifyBackup other profile -> CONFLICT`);

    // Stale store row on 1st get (L440-441, BEFORE KDF!) -> CONFLICT, 0 KDF calls & locks session!
    const sVbStale1 = (await vault.unlock(s.profileId, PASS_A)).value;
    const kdfBeforeVb1 = fp.stats.deriveKeyCalls;
    mem.hooks.onGet = async pid => {
      const row = structuredClone(mem.rows.get(pid));
      row.snapshot.ciphertext = flipBase64url(row.snapshot.ciphertext);
      return row;
    };
    assert.equal((await vault.verifyBackup(sVbStale1.sessionId, backup2, PASS_A)).error.code, 'CONFLICT', `${tag}: verifyBackup stale row on 1st store check -> CONFLICT`);
    mem.hooks.onGet = null;
    assert.equal(fp.stats.deriveKeyCalls === kdfBeforeVb1 && (await vault.list(sVbStale1.sessionId)).error.code === 'LOCKED', true, `${tag}: verifyBackup 1st stale row skipped KDF and locked session`);

    // Happy verifyBackup + defensive byte copy (mutating caller buffer after start doesn't affect receipt) + backupBytes zeroized in finally!
    const mutableCopy = new Uint8Array(backup2);
    const vbIn = deferred();
    const vbHold = deferred();
    let vbDigestStep = 0;
    let capturedVbBytes = null;
    fp.hooks.onDigest = async (alg, data) => {
      vbDigestStep++;
      if (vbDigestStep === 2 && data instanceof Uint8Array) capturedVbBytes = data;
      return webcrypto.subtle.digest(alg, data);
    };
    mem.hooks.onGet = async pid => {
      vbIn.resolve();
      await vbHold.promise;
      return structuredClone(mem.rows.get(pid));
    };
    const pVb = vault.verifyBackup(s2.sessionId, mutableCopy, PASS_A);
    await vbIn.promise;
    mutableCopy.fill(0); // mutate caller input mid-flight!
    mem.hooks.onGet = null;
    vbHold.resolve();
    const vbReceipt = (await pVb).value;
    fp.hooks.onDigest = null;
    assert.equal(
      Object.isFrozen(vbReceipt) && vbReceipt.profileId === s.profileId && vbReceipt.revision === 2 &&
        vbReceipt.scope === 'complete-profile-v1' && vbReceipt.envelopeSha256 === parsedB2.checksum &&
        /^[0-9a-f]{64}$/.test(vbReceipt.backupSha256),
      true,
      `${tag}: verifyBackup returns frozen BackupVerificationReceipt using defensive byte copy`,
    );
    assert.equal(
      capturedVbBytes !== null && capturedVbBytes.byteLength === backup2.byteLength && capturedVbBytes.every(b => b === 0),
      true,
      `${tag}: verifyBackup zeroes internal backupBytes buffer in finally`,
    );

    // Stale store row on 2nd get (L447-448, after KDF!) -> CONFLICT & locks session!
    let vbGetCount = 0;
    mem.hooks.onGet = async pid => {
      vbGetCount++;
      const row = structuredClone(mem.rows.get(pid));
      if (vbGetCount === 2) row.snapshot.ciphertext = flipBase64url(row.snapshot.ciphertext);
      return row;
    };
    assert.equal((await vault.verifyBackup(s2.sessionId, backup2, PASS_A)).error.code, 'CONFLICT', `${tag}: verifyBackup stale row on trailing store check -> CONFLICT`);
    mem.hooks.onGet = null;
    assert.equal((await vault.list(s2.sessionId)).error.code, 'LOCKED', `${tag}: verifyBackup trailing stale row locks session`);

    // 4. MAX_REVISION boundary in commit: empty commit succeeds at MAX_REVISION, non-empty commit -> non-retryable REKEY_REQUIRED!
    const maxSnap = makeSnapshot(hexId(500), hexId(501), 0, [makeRecord(1)]);
    const maxSealed0 = await createEnvelope(maxSnap, PASS_A, fp.provider);
    let maxEnv = null;
    try {
      const maxOpen = await openEnvelope(maxSealed0.envelope, PASS_A, fp.provider);
      try {
        maxEnv = await encryptRevision(maxOpen.material, makeSnapshot(hexId(500), hexId(501), MAX_REVISION, [makeRecord(1)]), MAX_REVISION - 1);
      } finally {
        disposeMaterial(maxOpen.material);
      }
    } finally {
      disposeMaterial(maxSealed0.material);
    }
    mem.rows.set(hexId(500), maxEnv);
    const sMax = (await vault.unlock(hexId(500), PASS_A)).value;
    assert.equal((await vault.commit(sMax.sessionId, MAX_REVISION, [])).value, MAX_REVISION, `${tag}: empty commit at MAX_REVISION succeeds`);
    const rekeyRes = await vault.commit(sMax.sessionId, MAX_REVISION, [{ op: 'delete', id: hexId(1) }]);
    assert.equal(rekeyRes.error.code === 'REKEY_REQUIRED' && rekeyRes.error.retryable === false, true, `${tag}: non-empty commit at MAX_REVISION -> non-retryable REKEY_REQUIRED`);
    assert.equal((await vault.list(sMax.sessionId)).ok, true, `${tag}: REKEY_REQUIRED preserves unlocked session for recovery/reseal`);

    // 5. resealSnapshot complete matrix!
    const s3 = (await vault.unlock(s.profileId, PASS_A)).value;
    const env3 = (await vault.exportEncrypted(s.profileId)).value;
    const idFn = recs => recs;
    assert.equal((await vault.resealSnapshot(s3.sessionId, env3.keyId, 2, idFn, PASS_B, {})).error.code, 'INVALID_INPUT', `${tag}: resealSnapshot bad signal -> INVALID_INPUT`);
    assert.equal((await vault.resealSnapshot(s3.sessionId, 'bad', 2, idFn, PASS_B)).error.code, 'INVALID_INPUT', `${tag}: resealSnapshot bad expectedKeyId -> INVALID_INPUT`);
    assert.equal((await vault.resealSnapshot(s3.sessionId, env3.keyId, -1, idFn, PASS_B)).error.code, 'INVALID_INPUT', `${tag}: resealSnapshot negative expectedRevision -> INVALID_INPUT`);
    assert.equal((await vault.resealSnapshot(s3.sessionId, env3.keyId, 2, 'not-fn', PASS_B)).error.code, 'INVALID_INPUT', `${tag}: resealSnapshot non-function transform -> INVALID_INPUT`);
    assert.equal((await vault.resealSnapshot(s3.sessionId, env3.keyId, 2, idFn, '')).error.code, 'INVALID_INPUT', `${tag}: resealSnapshot empty pass -> INVALID_INPUT`);
    assert.equal((await vault.resealSnapshot(s3.sessionId, hexId(999), 2, idFn, PASS_B)).error.code, 'CONFLICT', `${tag}: resealSnapshot wrong expectedKeyId -> CONFLICT`);
    assert.equal((await vault.resealSnapshot(s3.sessionId, env3.keyId, 1, idFn, PASS_B)).error.code, 'CONFLICT', `${tag}: resealSnapshot wrong expectedRevision -> CONFLICT`);

    // Stale persisted row before transform -> CONFLICT with 0 transform calls & 0 KDF calls!
    const savedRowForReseal = structuredClone(mem.rows.get(s.profileId));
    const kdfBeforeStaleRs = fp.stats.deriveKeyCalls;
    let staleTransformCalls = 0;
    try {
      const badRsRow = structuredClone(savedRowForReseal);
      badRsRow.snapshot.ciphertext = flipBase64url(badRsRow.snapshot.ciphertext);
      mem.rows.set(s.profileId, badRsRow);
      assert.equal(
        (await vault.resealSnapshot(s3.sessionId, env3.keyId, 2, recs => { staleTransformCalls++; return recs; }, PASS_B)).error.code,
        'CONFLICT',
        `${tag}: resealSnapshot stale persisted row -> CONFLICT`,
      );
      assert.equal(staleTransformCalls === 0 && fp.stats.deriveKeyCalls === kdfBeforeStaleRs, true, `${tag}: resealSnapshot stale row skipped transform & KDF`);
    } finally {
      mem.rows.set(s.profileId, savedRowForReseal);
    }

    // Hostile/failing transform error mapping & shape checks (getter code returning valid LIMIT_EXCEEDED MUST NOT be invoked)!
    const errWith = code => { const e = new Error('SECRET_TRANSFORM_MSG'); e.code = code; return e; };
    let getterCodeHits = 0;
    const getterErr = new Error('SECRET_GETTER');
    Object.defineProperty(getterErr, 'code', { get() { getterCodeHits++; return 'LIMIT_EXCEEDED'; } });
    for (const [label, fn, expectedCode] of [
      ['throw-unsup-ver', () => { throw errWith('UNSUPPORTED_VERSION'); }, 'UNSUPPORTED_VERSION'],
      ['throw-limit', () => { throw errWith('LIMIT_EXCEEDED'); }, 'LIMIT_EXCEEDED'],
      ['throw-other-code', () => { throw errWith('LOCKED'); }, 'INVALID_INPUT'],
      ['throw-getter-code', () => { throw getterErr; }, 'INVALID_INPUT'],
      ['non-array', () => 'bad', 'INVALID_INPUT'],
      ['wrong-len', recs => recs.slice(0, 1), 'INVALID_INPUT'],
      ['changed-id', recs => recs.map((r, i) => i === 0 ? { ...r, id: hexId(777) } : r), 'INVALID_INPUT'],
      ['changed-kind', recs => recs.map((r, i) => i === 0 ? { ...r, kind: 'journal' } : r), 'INVALID_INPUT'],
    ]) {
      const r = await vault.resealSnapshot(s3.sessionId, env3.keyId, 2, fn, PASS_B);
      assert.equal(r.ok === false && r.error.code === expectedCode && !r.error.message.includes('SECRET'), true, `${tag}: resealSnapshot hostile transform (${label}) -> ${expectedCode}`);
    }
    assert.equal(getterCodeHits, 0, `${tag}: resealSnapshot transform error code getter never invoked`);

    // Transform mutating input record copies does NOT mutate live session snapshot!
    const mutatedRes = await vault.resealSnapshot(s3.sessionId, env3.keyId, 2, recs => {
      recs[0].payload = 'tampered-input';
      throw new Error('abort-transform');
    }, PASS_B);
    assert.equal(mutatedRes.error.code, 'INVALID_INPUT', `${tag}: aborted transform returns INVALID_INPUT`);
    assert.notEqual((await vault.read(s3.sessionId, hexId(10))).value.payload, 'tampered-input', `${tag}: transform input mutation does not corrupt live snapshot`);

    // Colliding profileId AND colliding keyId on resealSnapshot -> ALREADY_EXISTS with 0 KDF & 0 addWithSource calls!
    const kdfBeforeRsColl = fp.stats.deriveKeyCalls;
    const addWsBeforeRsColl = mem.calls.addWithSource;
    const srcPidBytes = Uint8Array.from(Buffer.from(s.profileId, 'hex'));
    const srcKeyBytesRs = Uint8Array.from(Buffer.from(env3.keyId, 'hex'));
    let rsStep = 0;
    fp.hooks.onRandom = target => {
      if (target.byteLength === 16) {
        rsStep++;
        target.set(rsStep === 1 ? srcPidBytes : Uint8Array.from(Buffer.from(hexId(612), 'hex')));
        return target;
      }
      return undefined;
    };
    assert.equal((await vault.resealSnapshot(s3.sessionId, env3.keyId, 2, idFn, PASS_B)).error.code, 'ALREADY_EXISTS', `${tag}: resealSnapshot profileId collision -> ALREADY_EXISTS`);
    rsStep = 0;
    fp.hooks.onRandom = target => {
      if (target.byteLength === 16) {
        rsStep++;
        target.set(rsStep === 1 ? Uint8Array.from(Buffer.from(hexId(613), 'hex')) : srcKeyBytesRs);
        return target;
      }
      return undefined;
    };
    assert.equal((await vault.resealSnapshot(s3.sessionId, env3.keyId, 2, idFn, PASS_B)).error.code, 'ALREADY_EXISTS', `${tag}: resealSnapshot keyId collision -> ALREADY_EXISTS`);
    fp.hooks.onRandom = null;
    assert.equal(fp.stats.deriveKeyCalls === kdfBeforeRsColl && mem.calls.addWithSource === addWsBeforeRsColl, true, `${tag}: resealSnapshot ID collisions skipped KDF & addWithSource`);

    // Staged aborts in resealSnapshot: 1st KDF (skips 2nd verify KDF) & 2nd decrypt with altered snapshot (CANCELLED before AUTHENTICATION_FAILED)!
    const abRsKdf1 = new AbortController();
    const kdfBeforeRsAb1 = fp.stats.deriveKeyCalls;
    fp.hooks.onDeriveKey = async () => {
      abRsKdf1.abort();
      return undefined;
    };
    try {
      assert.equal((await vault.resealSnapshot(s3.sessionId, env3.keyId, 2, idFn, PASS_B, abRsKdf1.signal)).error.code, 'CANCELLED', `${tag}: resealSnapshot abort in 1st KDF -> CANCELLED`);
    } finally {
      fp.hooks.onDeriveKey = null;
    }
    assert.equal(fp.stats.deriveKeyCalls - kdfBeforeRsAb1, 1, `${tag}: resealSnapshot guard after createEnvelope skipped verification KDF`);

    const abRsDec2 = new AbortController();
    const addWsBeforeRsAb2 = mem.calls.addWithSource;
    let rsDecAbStage = 0;
    fp.hooks.onDecrypt = async (_alg, _k, _d, orig) => {
      rsDecAbStage++;
      if (rsDecAbStage === 2) {
        abRsDec2.abort();
        const realPlain = new Uint8Array(await orig());
        const realSnap = decodeSnapshot(realPlain);
        return encodeSnapshot({ ...realSnap, records: [] }).buffer;
      }
      return orig();
    };
    try {
      assert.equal((await vault.resealSnapshot(s3.sessionId, env3.keyId, 2, idFn, PASS_B, abRsDec2.signal)).error.code, 'CANCELLED', `${tag}: resealSnapshot abort in 2nd decrypt -> CANCELLED before AUTHENTICATION_FAILED`);
    } finally {
      fp.hooks.onDecrypt = null;
    }
    assert.equal(mem.calls.addWithSource, addWsBeforeRsAb2, `${tag}: resealSnapshot abort in 2nd decrypt made 0 addWithSource calls`);

    // Post-seal destination self-verify mismatch in resealSnapshot -> AUTHENTICATION_FAILED with 0 addWithSource calls!
    let rsDecMismatch = 0;
    const addWsBeforeRsMismatch = mem.calls.addWithSource;
    fp.hooks.onDecrypt = async (_alg, _k, _d, orig) => {
      rsDecMismatch++;
      if (rsDecMismatch === 2) {
        const realPlain = new Uint8Array(await orig());
        const realSnap = decodeSnapshot(realPlain);
        return encodeSnapshot({ ...realSnap, records: [] }).buffer;
      }
      return orig();
    };
    assert.equal((await vault.resealSnapshot(s3.sessionId, env3.keyId, 2, idFn, PASS_B)).error.code, 'AUTHENTICATION_FAILED', `${tag}: resealSnapshot self-verify snapshot mismatch -> AUTHENTICATION_FAILED`);
    fp.hooks.onDecrypt = null;
    assert.equal(mem.calls.addWithSource, addWsBeforeRsMismatch, `${tag}: resealSnapshot self-verify mismatch made 0 addWithSource calls`);

    // addWithSource concurrent source conflict -> CONFLICT; external abort & session lock in addWithSource check signal/assertCurrent!
    mem.hooks.onAddWithSource = async () => { throw new VaultStorageError('CONFLICT'); };
    assert.equal((await vault.resealSnapshot(s3.sessionId, env3.keyId, 2, idFn, PASS_B)).error.code, 'CONFLICT', `${tag}: resealSnapshot addWithSource CONFLICT propagated`);
    mem.hooks.onAddWithSource = null;

    const rsExtAb = new AbortController();
    const rsExtIn = deferred();
    const rsExtHold = deferred();
    const rowsBeforeRsExt = mem.rows.size;
    let rsExtChecked = false;
    mem.hooks.onAddWithSource = async (_src, _next, opts) => {
      rsExtIn.resolve();
      await rsExtHold.promise;
      assert.equal(opts?.signal?.aborted, true, `${tag}: resealSnapshot external abort sets addWithSource signal.aborted`);
      assert.throws(() => opts.assertCurrent(), `${tag}: resealSnapshot external abort trips addWithSource assertCurrent`);
      rsExtChecked = true;
      throw new VaultStorageError('CANCELLED');
    };
    const pRsExt = vault.resealSnapshot(s3.sessionId, env3.keyId, 2, idFn, PASS_B, rsExtAb.signal);
    await rsExtIn.promise;
    rsExtAb.abort();
    rsExtHold.resolve();
    assert.equal((await pRsExt).error.code === 'CANCELLED' && rsExtChecked && mem.rows.size === rowsBeforeRsExt, true, `${tag}: resealSnapshot external abort in addWithSource -> CANCELLED & 0 rows added`);
    mem.hooks.onAddWithSource = null;

    const sRsLock = (await vault.unlock(s.profileId, PASS_A)).value;
    const rsLockIn = deferred();
    const rsLockHold = deferred();
    const rowsBeforeRsLock = mem.rows.size;
    let rsLockChecked = false;
    mem.hooks.onAddWithSource = async (_src, _next, opts) => {
      rsLockIn.resolve();
      await rsLockHold.promise;
      assert.equal(opts?.signal?.aborted, true, `${tag}: resealSnapshot lock sets addWithSource signal.aborted`);
      assert.throws(() => opts.assertCurrent(), `${tag}: resealSnapshot lock trips addWithSource assertCurrent`);
      rsLockChecked = true;
      throw new VaultStorageError('CANCELLED');
    };
    const pRsLock = vault.resealSnapshot(sRsLock.sessionId, env3.keyId, 2, idFn, PASS_B);
    await rsLockIn.promise;
    vault.lock(sRsLock.sessionId);
    rsLockHold.resolve();
    assert.equal((await pRsLock).error.code === 'LOCKED' && rsLockChecked && mem.rows.size === rowsBeforeRsLock, true, `${tag}: resealSnapshot lock in addWithSource -> LOCKED (not CANCELLED) & 0 rows added`);
    mem.hooks.onAddWithSource = null;

    // Happy resealSnapshot with REVERSED transform output -> canonically sorted destination + durable despite post-addWithSource lock!
    mem.hooks.afterAddWithSource = async () => { vault.lock(s3.sessionId); };
    const rsOk = (await vault.resealSnapshot(
      s3.sessionId,
      env3.keyId,
      2,
      recs => [...recs].reverse().map(r => ({ ...r, schemaVersion: 2 })),
      PASS_B,
    )).value;
    mem.hooks.afterAddWithSource = null;
    assert.equal(
      Object.isFrozen(rsOk) && rsOk.sourceProfileId === s.profileId && rsOk.newProfileId !== s.profileId &&
        rsOk.newKeyId !== env3.keyId && rsOk.revision === 0 && rsOk.records === 2,
      true,
      `${tag}: resealSnapshot returns frozen durable receipt even if source locked right after addWithSource`,
    );
    const rsDest = (await vault.unlock(rsOk.newProfileId, PASS_B)).value;
    const rsDestRecs = (await vault.list(rsDest.sessionId)).value;
    assert.equal(rsDestRecs.every(r => r.schemaVersion === 2), true, `${tag}: resealed destination carries transformed v2 records`);
    assert.deepEqual(rsDestRecs.map(r => r.id), [hexId(10), hexId(30)], `${tag}: resealSnapshot canonically sorts reversed transform output by id`);

    // commit: lock after compareAndSwap still returns durable revision without corrupting revoked session; foreign store throw locks session!
    mem.hooks.afterCas = async () => { vault.lock(rsDest.sessionId); };
    assert.equal((await vault.commit(rsDest.sessionId, 0, [{ op: 'put', record: makeRecord(99, 'journal', 2, 'j99') }])).value, 1, `${tag}: commit returns durable rev 1 even if locked right after CAS`);
    mem.hooks.afterCas = null;
    assert.equal((await vault.list(rsDest.sessionId)).error.code, 'LOCKED', `${tag}: locked session stays locked after durable commit`);

    const sErrLock = (await vault.unlock(rsOk.newProfileId, PASS_B)).value;
    mem.hooks.onCas = async () => { throw new Error('disk-io-melt'); };
    const foreignCasRes = await vault.commit(sErrLock.sessionId, 1, [{ op: 'delete', id: hexId(99) }]);
    mem.hooks.onCas = null;
    assert.equal(foreignCasRes.error.code === 'STORAGE_UNAVAILABLE' && foreignCasRes.error.retryable === true, true, `${tag}: foreign CAS throw -> retryable STORAGE_UNAVAILABLE`);
    assert.equal((await vault.list(sErrLock.sessionId)).error.code, 'LOCKED', `${tag}: foreign CAS throw locks session`);
  } finally {
    backupSvc?.dispose();
    vault?.dispose();
  }
});

// ============================================================================
// TEST 6: Seeded 8-Round Cross-Service Integration (Vault + Backup + Migration + Reseal + Plaintext Zero-Leakage)
// ============================================================================
test('PBT: seeded 8-round end-to-end integration across EncryptedVaultService, EncryptedBackupService, RecordMigrationService & InternalMigrationResealer', async () => {
  const seed = 0x81b2c006;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=storage-e2e`;

  const regV2 = makeRegistryForVersions({ identity: 2, preference: 2, trade: 2, chat: 2, journal: 2 }, { identity: 2, preference: 2, trade: 2, chat: 2, journal: 2 });
  const regV3 = makeRegistryForVersions({ identity: 3, preference: 3, trade: 3, chat: 3, journal: 3 }, { identity: 3, preference: 3, trade: 3, chat: 3, journal: 3 });

  for (let round = 0; round < 8; round++) {
    const rTag = `${tag} round=${round}`;
    const mem = makeMemoryStore();
    const fp = makeFastProvider(seed + round * 101);
    let vault = null;
    let backup = null;
    try {
      vault = new EncryptedVaultService(mem.store, fp.provider, { lifecycle: false });
      backup = new EncryptedBackupService(mem.store, fp.provider);
      const migV2 = new RecordMigrationService(vault, regV2);
      const resealer = new InternalMigrationResealer(vault, new Map([['all-v3', regV3]]));

      const passSrc = `round-${round}-src-pass!`;
      const passDst = `round-${round}-dst-pass!`;
      const passReseal = `round-${round}-rsl-pass!`;

      const s0 = (await vault.create(passSrc)).value;
      const expectedMap = new Map();
      const allGeneratedRecords = [];
      let rev = 0;

      // 3 random commit steps mixing puts & deletes across all 5 record kinds!
      for (let step = 0; step < 3; step++) {
        const muts = [];
        const usedIds = new Set();
        const count = 2 + Math.floor(rng() * 4);
        for (let k = 0; k < count; k++) {
          const recNum = 1 + Math.floor(rng() * 12);
          const rid = hexId(recNum);
          if (usedIds.has(rid)) continue;
          usedIds.add(rid);
          if (expectedMap.has(rid) && rng() < 0.35) {
            muts.push({ op: 'delete', id: rid });
            expectedMap.delete(rid);
          } else {
            const kind = RECORD_KINDS[Math.floor(rng() * RECORD_KINDS.length)];
            const rec = makeRecord(recNum, kind, 1, `CLEAR_SECRET_R${round}_S${step}_N${recNum}`);
            muts.push({ op: 'put', record: rec });
            expectedMap.set(rid, rec);
            allGeneratedRecords.push(rec);
          }
        }
        if (muts.length === 0) continue;
        rev = (await vault.commit(s0.sessionId, rev, muts)).value;
      }

      // Zero plaintext or stored-representation leakage anywhere in persisted store envelopes!
      const rawStoreJson = JSON.stringify([...mem.rows.values()]);
      const clearPrefixB64 = encodeBase64url(ENC.encode('CLEAR_SECRET'));
      const storedEnv0 = mem.rows.get(s0.profileId);
      const sortedLiveRecs = [...expectedMap.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const liveSnapBytes = encodeSnapshot(makeSnapshot(s0.profileId, storedEnv0.keyId, rev, sortedLiveRecs));
      const liveSnapUtf8 = DEC.decode(liveSnapBytes);
      const liveSnapB64 = encodeBase64url(liveSnapBytes);
      assert.equal(allGeneratedRecords.length > 0, true, `${rTag}: round generated at least one secret record`);
      assert.equal(
        rawStoreJson.includes('CLEAR_SECRET_') ||
          rawStoreJson.includes(clearPrefixB64) ||
          rawStoreJson.includes(passSrc) ||
          rawStoreJson.includes(liveSnapUtf8) ||
          rawStoreJson.includes(liveSnapB64) ||
          allGeneratedRecords.some(
            rec => rawStoreJson.includes(rec.payload) || rawStoreJson.includes(rec.id) || rawStoreJson.includes(JSON.stringify(rec)),
          ),
        false,
        `${rTag}: zero plaintext, base64url payloads, record IDs, passphrases, or encoded snapshots leaked into stored envelopes`,
      );

      // readPersisted matches expected state & export + verifyBackup match exact SHA-256!
      const persisted = (await vault.readPersisted(s0.sessionId)).value;
      assert.equal(persisted.length, expectedMap.size, `${rTag}: readPersisted count matches model`);
      const exp = await backup.exportWithStatus(s0.profileId);
      const vb = (await vault.verifyBackup(s0.sessionId, exp.bytes, passSrc)).value;
      assert.equal(vb.profileId === s0.profileId && vb.revision === rev, true, `${rTag}: verifyBackup authenticates live revision`);

      // In-place v1 -> v2 migration + idempotent no-op re-plan!
      const plan2 = (await migV2.plan({ ...s0, revision: rev })).value;
      assert.equal(plan2.changes.length, expectedMap.size, `${rTag}: v1->v2 plan covers every live record`);
      const app2 = (await migV2.apply({ ...s0, revision: rev }, plan2)).value;
      assert.equal(app2.verified, true, `${rTag}: v1->v2 apply verified via readPersisted`);
      rev = app2.revision;
      const noopPlan = (await migV2.plan({ ...s0, revision: rev })).value;
      assert.equal(noopPlan.changes.length, 0, `${rTag}: post-migration plan has 0 changes`);
      const noopApp = (await migV2.apply({ ...s0, revision: rev }, noopPlan)).value;
      assert.equal(noopApp.revision === rev && noopApp.verified === true, true, `${rTag}: idempotent no-op apply leaves revision unchanged`);

      // Fresh-key backup restore from pre-migration v1 backup (coexists independently with migrated source)!
      const restReceipt = await backup.restore(exp.bytes, passSrc, passDst);
      const restSess = (await vault.unlock(restReceipt.newProfileId, passDst)).value;
      const restRecs = (await vault.list(restSess.sessionId)).value;
      assert.equal(restRecs.length === expectedMap.size && restRecs.every(r => r.schemaVersion === 1), true, `${rTag}: restored backup preserves pre-migration v1 records under fresh key`);

      // Fresh-key reseal v2 -> v3 from migrated source!
      const srcEnv = (await vault.exportEncrypted(s0.profileId)).value;
      const rslReceipt = (await resealer.migrateAndReseal(
        { sourceSessionId: s0.sessionId, expectedKeyId: srcEnv.keyId, expectedRevision: rev, migrationId: 'all-v3' },
        passReseal,
      )).value;
      const rslSess = (await vault.unlock(rslReceipt.newProfileId, passReseal)).value;
      const rslRecs = (await vault.list(rslSess.sessionId)).value;
      assert.equal(rslRecs.length === expectedMap.size && rslRecs.every(r => r.schemaVersion === 3), true, `${rTag}: resealed profile has all records at v3 under fresh key`);

      // All 3 distinct profiles coexist cleanly in listProfiles with zero encoded-payload or passphrase leakage!
      const allProfiles = (await vault.listProfiles()).value.profileIds;
      assert.equal(new Set(allProfiles).size === 3 && allProfiles.includes(s0.profileId) && allProfiles.includes(restReceipt.newProfileId) && allProfiles.includes(rslReceipt.newProfileId), true, `${rTag}: source, restored & resealed profiles coexist cleanly`);
      const finalStoreJson = JSON.stringify([...mem.rows.values()]);
      assert.equal(
        finalStoreJson.includes('CLEAR_SECRET_') ||
          finalStoreJson.includes(clearPrefixB64) ||
          finalStoreJson.includes(passSrc) ||
          finalStoreJson.includes(passDst) ||
          finalStoreJson.includes(passReseal) ||
          allGeneratedRecords.some(rec => finalStoreJson.includes(rec.payload) || finalStoreJson.includes(rec.id)) ||
          rslRecs.some(rec => finalStoreJson.includes(rec.payload) || finalStoreJson.includes(rec.id)),
        false,
        `${rTag}: zero plaintext, migrated/resealed payloads, record IDs, or passphrases leaked across all 3 persisted envelopes`,
      );

      // Recovery slot must be clean after every round!
      const checkSlot = claimRecoverySlot();
      assert.equal(typeof checkSlot, 'function', `${rTag}: recovery slot clean at end of round`);
      checkSlot();
    } finally {
      backup?.dispose();
      vault?.dispose();
    }
  }
});
