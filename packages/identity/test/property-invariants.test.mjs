import test from 'node:test';
import assert from 'node:assert/strict';
import { createECDH } from 'node:crypto';
import { EncryptedVaultService } from '../../storage/src/vault-service.ts';
import { createLocalNobleNostrProvider } from '../../nostr-crypto/index.ts';
import { createDurableTradeChat, encodeMessage } from '../../messaging/index.ts';
import {
  IDENTITY_PROVIDER_ID,
  MAX_IDENTITY_JSON_BYTES,
  IdentityError,
  decodeBase64url,
  decodeIdentityPayload,
  encodeBase64url,
  encodeIdentityPayload,
  identityPublicKey,
  identityRecordId,
  parseIdentityHandle,
  parseIdentityRecord,
} from '../../schemas/index.ts';
import * as identityFacade from '../index.ts';
import {
  MessagingIdentityService,
  createIdentityHistoryRetention,
} from '../src/identity-service.ts';
import { createLocalNobleIdentityProvider } from '../src/noble-provider.ts';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP256K1_GX = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const PASS = 'identity-pbt-local-passphrase';
const utf8 = new TextEncoder();
const toHex = bytes => Buffer.from(bytes).toString('hex');
const fromHex = str => Uint8Array.from(Buffer.from(str, 'hex'));

/** Independent OpenSSL secp256k1 x-only BIP-340 public key oracle (never shares @noble/curves code). */
function opensslXOnlyPubkey(secretKey) {
  const ecdh = createECDH('secp256k1');
  ecdh.setPrivateKey(Buffer.from(secretKey));
  const uncompressed = ecdh.getPublicKey('hex', 'uncompressed');
  assert.equal(uncompressed.length, 130, 'OpenSSL uncompressed secp256k1 key must be 65 bytes');
  assert.equal(uncompressed.slice(0, 2), '04', 'OpenSSL uncompressed prefix');
  return uncompressed.slice(2, 66);
}

function randBytes(rng, length) {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = Math.floor(rng() * 256);
  return out;
}

function randHex(rng, length) {
  return toHex(randBytes(rng, Math.ceil(length / 2))).slice(0, length);
}

function randValidSecpKey(rng) {
  for (;;) {
    const sk = randBytes(rng, 32);
    const v = BigInt(`0x${toHex(sk)}`);
    if (v > 0n && v < SECP256K1_N) return sk;
  }
}

class MemoryVaultStore {
  rows = new Map();
  listeners = new Set();
  afterCommit = undefined;
  writes = 0;
  async get(id) {
    return structuredClone(this.rows.get(id));
  }
  async add(value, options) {
    options?.assertCurrent?.();
    if (this.rows.has(value.profileId)) throw new Error('collision');
    this.rows.set(value.profileId, structuredClone(value));
    this.writes++;
  }
  async compareAndSwap(expected, next, options) {
    options?.assertCurrent?.();
    if (options?.signal?.aborted) throw new Error('cancelled');
    assert.deepEqual(this.rows.get(expected.profileId), expected);
    this.rows.set(next.profileId, structuredClone(next));
    this.writes++;
    this.afterCommit?.();
  }
  subscribeInvalidation(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

function assertOk(res, ctx) {
  assert.equal(res.ok, true, `expected ok (${ctx}): ${JSON.stringify(res)}`);
  return res.value;
}

function assertFailed(res, code, ctx) {
  assert.equal(res.ok, false, `expected failure ${code} (${ctx})`);
  assert.deepEqual(Object.keys(res.error).sort(), ['code', 'messageKey'], `closed error key set (${ctx})`);
  assert.equal(res.error.code, code, `expected exact code ${code} (${ctx})`);
  assert.equal(res.error.messageKey, `identity.error.${code.toLowerCase()}`, `messageKey (${ctx})`);
  assert.equal(Object.isFrozen(res.error), true, `frozen error (${ctx})`);
  assert.doesNotMatch(JSON.stringify(res.error), /SECRET|passphrase|secretKey|https:\/\//, `no leak (${ctx})`);
}

function makeTrackedProvider(rng) {
  const tracker = { lastGenerated: null, seenSecrets: [] };
  const provider = Object.freeze({
    id: IDENTITY_PROVIDER_ID,
    async generate() {
      const secretKey = randValidSecpKey(rng);
      const publicKey = opensslXOnlyPubkey(secretKey);
      tracker.lastGenerated = { secretKey, publicKey };
      return { secretKey, publicKey };
    },
    async publicKey(secretKey) {
      if (!(secretKey instanceof Uint8Array) || secretKey.byteLength !== 32) throw new IdentityError();
      const v = BigInt(`0x${toHex(secretKey)}`);
      if (v <= 0n || v >= SECP256K1_N) throw new IdentityError();
      tracker.seenSecrets.push(secretKey);
      return opensslXOnlyPubkey(secretKey);
    },
  });
  return { provider, tracker };
}

test('PBT: public identity facade, schemas codec/parsers, OpenSSL-verified BIP-340 provider, and stateful multi-profile MessagingIdentityService invariants', async () => {
  const rng = mulberry32(0x1d010001);

  // 0) Public package facade export boundary: ONLY createIdentityHistoryRetention & createLocalNobleIdentityProvider (NEVER MessagingIdentityService).
  assert.deepEqual(
    Object.keys(identityFacade).sort(),
    ['createIdentityHistoryRetention', 'createLocalNobleIdentityProvider'],
    'seed=0x1d010001 tag=id-facade exact public exports',
  );

  // 1) packages/schemas/src/identity.ts property & canonicalization boundary invariants.
  {
    const ctx = 'seed=0x1d010001 tag=id-schemas';
    for (let i = 0; i < 16; i++) {
      const recId = randHex(rng, 32);
      const profId = randHex(rng, 32);
      const sk = randValidSecpKey(rng);
      const pk = opensslXOnlyPubkey(sk);
      const rec = {
        format: 'p2p-offramp-messaging-identity',
        version: 1,
        profileId: profId,
        identityRecordId: recId,
        purpose: 'messaging',
        providerId: IDENTITY_PROVIDER_ID,
        publicKey: pk,
        secretKey: encodeBase64url(sk),
        state: i % 2 === 0 ? 'active' : 'retired',
      };
      assert.equal(identityRecordId(recId), recId, `${ctx} iter=${i} identityRecordId`);
      assert.equal(identityPublicKey(pk), pk, `${ctx} iter=${i} identityPublicKey`);
      const parsedRec = parseIdentityRecord(rec);
      assert.deepEqual(parsedRec, rec, `${ctx} iter=${i} parseIdentityRecord`);
      assert.equal(Object.isFrozen(parsedRec), true, `${ctx} iter=${i} frozen record`);

      const encoded = encodeIdentityPayload(rec);
      const decoded = decodeIdentityPayload(encoded);
      assert.deepEqual(decoded, rec, `${ctx} iter=${i} encode/decode round-trip`);
      assert.equal(Object.isFrozen(decoded), true, `${ctx} iter=${i} decoded frozen`);

      const handleIn = { id: encodeBase64url(randBytes(rng, 32)), generation: i, purpose: 'messaging' };
      const parsedHandle = parseIdentityHandle(handleIn);
      assert.deepEqual(parsedHandle, handleIn, `${ctx} iter=${i} parseIdentityHandle`);
      assert.equal(Object.isFrozen(parsedHandle), true, `${ctx} iter=${i} frozen handle`);
      sk.fill(0);
    }

    // Exact schema rejection edges: uppercase/length, duplicate JSON keys, BOM/whitespace, non-canonical key order, invalid UTF-8, MAX_IDENTITY_JSON_BYTES+1, getter traps, non-plain prototype.
    const baseSk = randValidSecpKey(rng);
    const baseRec = {
      format: 'p2p-offramp-messaging-identity',
      version: 1,
      profileId: 'a'.repeat(32),
      identityRecordId: 'b'.repeat(32),
      purpose: 'messaging',
      providerId: IDENTITY_PROVIDER_ID,
      publicKey: opensslXOnlyPubkey(baseSk),
      secretKey: encodeBase64url(baseSk),
      state: 'active',
    };
    baseSk.fill(0);
    const canonicalJson = JSON.stringify(baseRec);

    for (const badId of ['A'.repeat(32), 'a'.repeat(31), 'a'.repeat(33), 'g'.repeat(32), 123]) {
      assert.throws(() => identityRecordId(badId), err => err instanceof IdentityError && err.code === 'INVALID_IDENTITY', `${ctx} bad recId=${String(badId)}`);
    }
    for (const badPk of ['A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'z'.repeat(64), null]) {
      assert.throws(() => identityPublicKey(badPk), err => err instanceof IdentityError && err.code === 'INVALID_IDENTITY', `${ctx} bad pk=${String(badPk)}`);
    }

    // Duplicate JSON key, BOM, trailing whitespace, reordered keys, invalid UTF-8, and oversized payload (> MAX_IDENTITY_JSON_BYTES)!
    const dupKeyJson = `{"state":"retired",${canonicalJson.slice(1)}`;
    const bomBytes = Uint8Array.from([0xef, 0xbb, 0xbf, ...utf8.encode(canonicalJson)]);
    const paddedJson = `${canonicalJson} `;
    const reorderedJson = JSON.stringify({ state: baseRec.state, format: baseRec.format, version: 1, profileId: baseRec.profileId, identityRecordId: baseRec.identityRecordId, purpose: 'messaging', providerId: IDENTITY_PROVIDER_ID, publicKey: baseRec.publicKey, secretKey: baseRec.secretKey });
    const badUtf8 = Uint8Array.from([0xff, 0xfe, 0x7b, 0x7d]);
    const overLimit = new Uint8Array(MAX_IDENTITY_JSON_BYTES + 1).fill(0x20);
    for (const [label, payload] of [
      ['duplicate-key', encodeBase64url(utf8.encode(dupKeyJson))],
      ['utf8-bom', encodeBase64url(bomBytes)],
      ['trailing-space', encodeBase64url(utf8.encode(paddedJson))],
      ['non-canonical-order', encodeBase64url(utf8.encode(reorderedJson))],
      ['invalid-utf8', encodeBase64url(badUtf8)],
      ['oversized-4097', encodeBase64url(overLimit)],
    ]) {
      assert.throws(() => decodeIdentityPayload(payload), err => err instanceof IdentityError && err.code === 'INVALID_IDENTITY', `${ctx} decode ${label} refused`);
    }

    // Getter trap & non-plain prototype on parseIdentityRecord and parseIdentityHandle.
    let getterHits = 0;
    const recTrap = { ...baseRec };
    Object.defineProperty(recTrap, 'state', { enumerable: true, get() { getterHits++; return 'active'; } });
    assert.throws(() => parseIdentityRecord(recTrap), err => err instanceof IdentityError && err.code === 'INVALID_IDENTITY', `${ctx} record getter refused`);
    const protoRec = Object.assign(Object.create({ inherited: 1 }), baseRec);
    assert.throws(() => parseIdentityRecord(protoRec), err => err instanceof IdentityError && err.code === 'INVALID_IDENTITY', `${ctx} non-plain proto record refused`);
    const handleTrap = { id: encodeBase64url(new Uint8Array(32).fill(1)), purpose: 'messaging' };
    Object.defineProperty(handleTrap, 'generation', { enumerable: true, get() { getterHits++; return 1; } });
    assert.throws(() => parseIdentityHandle(handleTrap), err => err instanceof IdentityError && err.code === 'INVALID_IDENTITY', `${ctx} handle getter refused`);
    assert.equal(getterHits, 0, `${ctx} zero getter invocations`);
    assert.throws(() => parseIdentityHandle({ id: encodeBase64url(new Uint8Array(32).fill(1)), generation: -1, purpose: 'messaging' }), err => err instanceof IdentityError && err.code === 'INVALID_IDENTITY', `${ctx} negative generation refused`);
  }

  // 2) Provider BIP-340 generate() & publicKey() cross-checked against independent OpenSSL secp256k1 + known Gx + negation symmetry publicKey(sk) === publicKey(N - sk)!
  const noble = createLocalNobleIdentityProvider();
  assert.equal(noble.id, IDENTITY_PROVIDER_ID, 'seed=0x1d010001 tag=id-provider id');
  assert.equal(Object.isFrozen(noble), true, 'seed=0x1d010001 tag=id-provider frozen');

  const scalarOne = fromHex(`${'0'.repeat(63)}1`);
  const scalarNMinus1 = fromHex((SECP256K1_N - 1n).toString(16));
  assert.equal(await noble.publicKey(scalarOne), SECP256K1_GX, 'seed=0x1d010001 tag=id-provider-gx sk=1 equals Gx');
  assert.equal(await noble.publicKey(scalarNMinus1), SECP256K1_GX, 'seed=0x1d010001 tag=id-provider-gx sk=N-1 equals Gx');

  for (let i = 0; i < 12; i++) {
    const ctx = `seed=0x1d010001 tag=id-provider-bip340 iter=${i}`;
    const sk = randValidSecpKey(rng);
    const v = BigInt(`0x${toHex(sk)}`);
    const negSk = fromHex((SECP256K1_N - v).toString(16).padStart(64, '0'));
    const actualPk = await noble.publicKey(sk);
    const expectedPk = opensslXOnlyPubkey(sk);
    assert.equal(actualPk, expectedPk, `${ctx} publicKey matches independent OpenSSL X-coord`);
    assert.equal(await noble.publicKey(negSk), actualPk, `${ctx} BIP-340 negation symmetry publicKey(sk) === publicKey(N - sk)`);
    sk.fill(0);
    negSk.fill(0);
  }

  // Call noble.generate() twice inside try/finally: verify distinctness, scalar bounds 0 < sk < N, 64-hex pubkey, and OpenSSL X-coord parity!
  let gen1;
  let gen2;
  try {
    gen1 = await noble.generate();
    gen2 = await noble.generate();
    for (const [label, pair] of [['gen1', gen1], ['gen2', gen2]]) {
      const ctx = `seed=0x1d010001 tag=id-provider-${label}`;
      assert.equal(pair.secretKey instanceof Uint8Array && pair.secretKey.byteLength === 32, true, `${ctx} 32B secret`);
      const scalar = BigInt(`0x${toHex(pair.secretKey)}`);
      assert.equal(scalar > 0n && scalar < SECP256K1_N, true, `${ctx} 0 < sk < N`);
      assert.match(pair.publicKey, /^[0-9a-f]{64}$/, `${ctx} 64-hex lowercase pubkey`);
      assert.equal(pair.publicKey, opensslXOnlyPubkey(pair.secretKey), `${ctx} matches OpenSSL X-coord`);
    }
    assert.notEqual(gen1.publicKey, gen2.publicKey, 'seed=0x1d010001 tag=id-provider-gen distinct generated keys');
  } finally {
    gen1?.secretKey?.fill(0);
    gen2?.secretKey?.fill(0);
  }

  for (const [badSk, label] of [
    [new Uint8Array(32), 'zero-scalar'],
    [fromHex(SECP256K1_N.toString(16)), 'order-N'],
    [fromHex((SECP256K1_N + 1n).toString(16)), 'order-N+1'],
    [new Uint8Array(32).fill(0xff), 'all-0xff'],
    [new Uint8Array(31).fill(1), '31-bytes'],
    [new Uint8Array(33).fill(1), '33-bytes'],
    ['not-bytes', 'string'],
    [null, 'null'],
  ]) {
    await assert.rejects(
      () => noble.publicKey(badSk),
      err => err instanceof IdentityError && err.code === 'INVALID_IDENTITY',
      `seed=0x1d010001 tag=id-provider-bad ${label}`,
    );
  }

  // 3) Stateful multi-profile MessagingIdentityService campaign with tracked-provider cross-checks, success-path secret wiping, permanent retirement checks, and closed key sets!
  const store = new MemoryVaultStore();
  let vault;
  let service;
  try {
    vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
    const { provider, tracker } = makeTrackedProvider(rng);
    service = new MessagingIdentityService(vault, { provider, lifecycle: false });

    assert.equal('sign' in service, false, 'seed=0x1d010001 tag=id-surface no sign');
    assert.equal('decrypt' in service, false, 'seed=0x1d010001 tag=id-surface no decrypt');
    assert.deepEqual(Reflect.ownKeys(service), [], 'seed=0x1d010001 tag=id-surface zero own keys');

    const sessA = assertOk(await vault.create(PASS), 'seed=0x1d010001 tag=id-state create profile A');
    const sessB = assertOk(await vault.create(PASS), 'seed=0x1d010001 tag=id-state create profile B');
    const profiles = [
      { label: 'A', session: sessA, activeRecordId: null, activePk: null, handle: null, retiredIds: [], retiredPks: [] },
      { label: 'B', session: sessB, activeRecordId: null, activePk: null, handle: null, retiredIds: [], retiredPks: [] },
    ];
    let lastGen = 0;
    const seenHandleIds = new Set();
    const seenRecordIds = new Set();
    const counts = { create: 0, conflict: 0, read: 0, unlock: 0, lockAll: 0, retire: 0 };

    for (let step = 0; step < 40; step++) {
      const p = profiles[step % 2];
      const peer = profiles[(step + 1) % 2];
      const ctx = `seed=0x1d010001 tag=id-state step=${step} profile=${p.label}`;
      const roll = rng();

      if (p.activeRecordId === null || roll < 0.2) {
        const res = await service.create(p.session);
        if (p.activeRecordId !== null) {
          assertFailed(res, 'CONFLICT', `${ctx} duplicate active create refused`);
          counts.conflict++;
        } else {
          const created = assertOk(res, `${ctx} create ok`);
          assert.deepEqual(Object.keys(created).sort(), ['handle', 'identityRecordId', 'profileId', 'state'], `${ctx} closed created keys`);
          assert.deepEqual(Object.keys(created.handle).sort(), ['generation', 'id', 'purpose'], `${ctx} closed handle keys`);
          assert.equal(created.state, 'unlocked', `${ctx} unlocked`);
          assert.equal(created.profileId, p.session.profileId, `${ctx} profileId`);
          assert.equal(created.handle.purpose, 'messaging', `${ctx} handle purpose`);
          assert.match(created.handle.id, /^[A-Za-z0-9_-]{43}$/, `${ctx} handle.id 32B base64url`);
          assert.match(created.identityRecordId, /^[0-9a-f]{32}$/, `${ctx} recordId 32-hex`);
          assert.equal(seenRecordIds.has(created.identityRecordId), false, `${ctx} unique recordId`);
          seenRecordIds.add(created.identityRecordId);
          assert.equal(Object.isFrozen(created), true, `${ctx} created frozen`);
          assert.equal(Object.isFrozen(created.handle), true, `${ctx} handle frozen`);
          assert.ok(created.handle.generation > lastGen, `${ctx} strictly monotonic generation`);
          lastGen = created.handle.generation;
          assert.equal(seenHandleIds.has(created.handle.id), false, `${ctx} unique handle id`);
          seenHandleIds.add(created.handle.id);

          // Cross-check against tracked provider output AND verify success-path secretKey zeroing!
          assert.equal(tracker.lastGenerated.secretKey.every(b => b === 0), true, `${ctx} create wiped generated secretKey on success`);
          const pk = assertOk(await service.publicIdentity(created.handle), `${ctx} publicIdentity ok`);
          assert.equal(pk, tracker.lastGenerated.publicKey, `${ctx} publicIdentity matches tracked provider pubkey`);
          p.activeRecordId = created.identityRecordId;
          p.activePk = pk;
          p.handle = created.handle;
          counts.create++;
        }
      } else if (roll < 0.45 && p.handle !== null) {
        const pk = assertOk(await service.publicIdentity(p.handle), `${ctx} publicIdentity matches`);
        assert.equal(pk, p.activePk, `${ctx} stable publicKey`);
        assertFailed(await service.publicIdentity({ ...p.handle }), 'LOCKED', `${ctx} cloned handle refused`);
        assertFailed(await service.publicIdentity({ ...p.handle, purpose: 'spending' }), 'INVALID_IDENTITY', `${ctx} wrong purpose`);
        // Re-verify previously retired record IDs stay permanently un-unlockable!
        if (p.retiredIds.length > 0) {
          assertFailed(await service.unlock(p.session, p.retiredIds[0]), 'INVALID_IDENTITY', `${ctx} retired record permanently locked out`);
        }
        counts.read++;
      } else if (roll < 0.7) {
        const oldHandle = p.handle;
        const beforeSecrets = tracker.seenSecrets.length;
        const fresh = assertOk(await service.unlock(p.session, p.activeRecordId), `${ctx} unlock ok`);
        assert.ok(tracker.seenSecrets.length > beforeSecrets, `${ctx} unlock derived pubkey`);
        assert.equal(tracker.seenSecrets.at(-1).every(b => b === 0), true, `${ctx} unlock wiped decoded secret buffer`);
        assert.ok(fresh.generation > lastGen, `${ctx} fresh generation > lastGen`);
        lastGen = fresh.generation;
        assert.equal(seenHandleIds.has(fresh.id), false, `${ctx} fresh handle id unique`);
        seenHandleIds.add(fresh.id);
        if (oldHandle !== null) {
          assertFailed(await service.publicIdentity(oldHandle), 'LOCKED', `${ctx} old handle revoked on re-unlock`);
        }
        p.handle = fresh;
        assertFailed(await service.unlock(peer.session, p.activeRecordId), 'INVALID_IDENTITY', `${ctx} cross-profile unlock refused`);
        if (peer.handle !== null) {
          assert.equal(assertOk(await service.publicIdentity(peer.handle), `${ctx} peer handle intact`), peer.activePk, `${ctx} peer pk intact`);
        }
        counts.unlock++;
      } else if (roll < 0.85) {
        service.lockAll();
        for (const prof of profiles) {
          if (prof.handle !== null) {
            assertFailed(await service.publicIdentity(prof.handle), 'LOCKED', `${ctx} handle revoked by lockAll`);
            prof.handle = null;
          }
        }
        counts.lockAll++;
      } else if (p.handle !== null) {
        assertOk(await service.retire(p.handle), `${ctx} retire ok`);
        assertFailed(await service.publicIdentity(p.handle), 'LOCKED', `${ctx} retired handle revoked`);
        assertFailed(await service.unlock(p.session, p.activeRecordId), 'INVALID_IDENTITY', `${ctx} retired record cannot unlock`);
        p.retiredIds.push(p.activeRecordId);
        p.retiredPks.push(p.activePk);
        p.activeRecordId = null;
        p.activePk = null;
        p.handle = null;
        counts.retire++;
      }
    }
    assert.ok(
      counts.create >= 3 && counts.conflict >= 2 && counts.read >= 2 && counts.unlock >= 2 && counts.lockAll >= 1 && counts.retire >= 1,
      `seed=0x1d010001 tag=id-state-cov ${JSON.stringify(counts)}`,
    );
    // Final permanent-retirement sweep across ALL retiredIds collected during campaign!
    for (const prof of profiles) {
      for (const rid of prof.retiredIds) {
        assertFailed(await service.unlock(prof.session, rid), 'INVALID_IDENTITY', `seed=0x1d010001 tag=id-retired-sweep profile=${prof.label} rid=${rid}`);
      }
    }

    // Vault-side lock of profile A revokes ONLY profile A's handle while leaving profile B's handle alive!
    const ctxLock = 'seed=0x1d010001 tag=id-vault-lock-iso';
    for (const prof of profiles) {
      if (prof.activeRecordId === null) {
        const c = assertOk(await service.create(prof.session), `${ctxLock} ensure active ${prof.label}`);
        prof.activeRecordId = c.identityRecordId;
        prof.activePk = assertOk(await service.publicIdentity(c.handle), `${ctxLock} pk ${prof.label}`);
        prof.handle = c.handle;
      } else if (prof.handle === null) {
        prof.handle = assertOk(await service.unlock(prof.session, prof.activeRecordId), `${ctxLock} unlock ${prof.label}`);
      }
    }
    vault.lock(sessA.sessionId);
    assertFailed(await service.publicIdentity(profiles[0].handle), 'LOCKED', `${ctxLock} vault-locked profile A revoked`);
    assert.equal(
      assertOk(await service.publicIdentity(profiles[1].handle), `${ctxLock} peer profile B survives A lock`),
      profiles[1].activePk,
      `${ctxLock} profile B pk intact`,
    );

    // Encrypted storage confidentiality: zero plaintext identity fields, passphrase, or active/retired public keys in vault rows!
    const dumpedRows = JSON.stringify([...store.rows.values()]);
    assert.doesNotMatch(dumpedRows, /secretKey|publicKey|p2p-offramp-messaging-identity/, 'seed=0x1d010001 tag=id-state encrypted at rest');
    assert.equal(dumpedRows.includes(PASS), false, 'seed=0x1d010001 tag=id-state passphrase never in rows');
    for (const p of profiles) {
      if (p.activePk) assert.equal(dumpedRows.includes(p.activePk), false, 'seed=0x1d010001 tag=id-state active pk not plaintext in rows');
      for (const rpk of p.retiredPks) {
        assert.equal(dumpedRows.includes(rpk), false, 'seed=0x1d010001 tag=id-state retired pk not plaintext in rows');
      }
    }
  } finally {
    service?.dispose();
    vault?.dispose();
  }
});

test('PBT: MessagingIdentityService enforces adoptRestored invariants, concurrency/abort/conflict wiping, real NIP-17 history retention auth, and monotonic idle-clock fencing', async () => {
  // 1) adoptRestored: source-row immutability, exact profileId-only payload diff, zero-write rejections, replay refusal, post-commit fallback, active conflict vs retired coexistence, swapped session!
  {
    const rng = mulberry32(0x1d020001);
    const ctx = 'seed=0x1d020001 tag=id-adopt';
    const store = new MemoryVaultStore();
    let vault;
    let service;
    try {
      vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
      const { provider, tracker } = makeTrackedProvider(rng);
      service = new MessagingIdentityService(vault, { provider, lifecycle: false });

      const srcSess = assertOk(await vault.create(PASS), `${ctx} src profile`);
      const dstSess = assertOk(await vault.create(PASS), `${ctx} dst profile`);
      const createdSrc = assertOk(await service.create(srcSess), `${ctx} src active identity`);
      const srcPk = assertOk(await service.publicIdentity(createdSrc.handle), `${ctx} src pk`);
      const srcRecord = assertOk(await vault.read(srcSess.sessionId, createdSrc.identityRecordId), `${ctx} read src record`);
      const srcDecodedBefore = decodeIdentityPayload(srcRecord.payload);
      const srcRowSnapshot = structuredClone(store.rows.get(srcSess.profileId));

      // Copy the encrypted record payload verbatim into dstSess (simulating G03 byte-preserving restore).
      const dstLease = assertOk(vault.captureSession(dstSess, () => {}), `${ctx} capture dst`);
      const dstRev = dstLease.current().revision;
      dstLease.dispose();
      assertOk(await vault.commit(dstSess.sessionId, dstRev, [{ op: 'put', record: srcRecord }]), `${ctx} seed dst with foreign-profile record`);

      // Negative adoptions MUST leave store.writes unchanged (0 writes)!
      const writesBeforeBad = store.writes;
      assertFailed(await service.adoptRestored(dstSess, createdSrc.identityRecordId, dstSess.profileId), 'INVALID_IDENTITY', `${ctx} source===current refused`);
      assertFailed(await service.adoptRestored(dstSess, createdSrc.identityRecordId, '0'.repeat(32)), 'INVALID_IDENTITY', `${ctx} wrong sourceProfileId refused`);
      assertFailed(await service.adoptRestored(dstSess, 'not-32-hex', srcSess.profileId), 'INVALID_IDENTITY', `${ctx} malformed recordId refused`);
      assertFailed(await service.adoptRestored(dstSess, createdSrc.identityRecordId, 'not-32-hex'), 'INVALID_IDENTITY', `${ctx} malformed sourceProfileId refused`);
      assertFailed(await service.adoptRestored({ ...dstSess, profileId: srcSess.profileId }, createdSrc.identityRecordId, srcSess.profileId), 'LOCKED', `${ctx} swapped profileId session refused LOCKED`);
      assert.equal(store.writes, writesBeforeBad, `${ctx} zero writes on all rejected adoptions`);

      // Valid adoptRestored (with post-commit lock fallback!) migrates ONLY profileId, wipes decoded secret, preserves source profile row, and refuses replay!
      const secretsBeforeAdopt = tracker.seenSecrets.length;
      store.afterCommit = () => { service.lockAll(); };
      const ref = assertOk(await service.adoptRestored(dstSess, createdSrc.identityRecordId, srcSess.profileId), `${ctx} adoptRestored post-commit fallback ok`);
      store.afterCommit = undefined;
      assert.ok(tracker.seenSecrets.length > secretsBeforeAdopt, `${ctx} adoptRestored derived key`);
      assert.equal(tracker.seenSecrets.at(-1).every(b => b === 0), true, `${ctx} adoptRestored wiped decoded secret`);
      assert.deepEqual(ref, { profileId: dstSess.profileId, identityRecordId: createdSrc.identityRecordId }, `${ctx} exact ref`);
      assert.equal(Object.isFrozen(ref), true, `${ctx} ref frozen`);

      // Verify source profile row is completely unchanged and adopted payload differs ONLY in profileId!
      assert.deepEqual(store.rows.get(srcSess.profileId), srcRowSnapshot, `${ctx} source profile row untouched`);
      const adoptedRecord = assertOk(await vault.read(dstSess.sessionId, createdSrc.identityRecordId), `${ctx} read adopted record`);
      const adoptedDecoded = decodeIdentityPayload(adoptedRecord.payload);
      assert.deepEqual(adoptedDecoded, { ...srcDecodedBefore, profileId: dstSess.profileId }, `${ctx} only profileId changed in adopted payload`);

      // Replay of adoptRestored on already-adopted record MUST fail INVALID_IDENTITY with 0 writes!
      const writesBeforeReplay = store.writes;
      assertFailed(await service.adoptRestored(dstSess, createdSrc.identityRecordId, srcSess.profileId), 'INVALID_IDENTITY', `${ctx} re-adoption replay refused`);
      assert.equal(store.writes, writesBeforeReplay, `${ctx} zero writes on replay`);

      const dstHandle = assertOk(await service.unlock(dstSess, createdSrc.identityRecordId), `${ctx} unlock migrated ok`);
      assert.equal(assertOk(await service.publicIdentity(dstHandle), `${ctx} migrated pk`), srcPk, `${ctx} migrated pk identical`);

      // Active conflict + retired coexistence + tampered stored publicKey rejection (0 writes on rejected adoptions)!
      assertFailed(await service.retire(createdSrc.handle), 'LOCKED', `${ctx} old src handle revoked by lockAll`);
      const srcHandleForRetire = assertOk(await service.unlock(srcSess, createdSrc.identityRecordId), `${ctx} re-unlock src #1`);
      assertOk(await service.retire(srcHandleForRetire), `${ctx} retire src #1`);
      const createdSrc2 = assertOk(await service.create(srcSess), `${ctx} src #2 active`);
      const srcRecord2 = assertOk(await vault.read(srcSess.sessionId, createdSrc2.identityRecordId), `${ctx} read src #2`);
      const srcRecord1Retired = assertOk(await vault.read(srcSess.sessionId, createdSrc.identityRecordId), `${ctx} read src #1 retired`);
      const dstLease2 = assertOk(vault.captureSession(dstSess, () => {}), `${ctx} capture dst 2`);
      const dstRev2 = dstLease2.current().revision;
      dstLease2.dispose();
      const retiredId = 'e'.repeat(32);
      const tamperedId = 'f'.repeat(32);
      const retiredDecoded = decodeIdentityPayload(srcRecord1Retired.payload);
      const retiredPayload = encodeIdentityPayload({ ...retiredDecoded, identityRecordId: retiredId });
      const tamperedPayload = encodeIdentityPayload({
        ...retiredDecoded,
        identityRecordId: tamperedId,
        publicKey: opensslXOnlyPubkey(randValidSecpKey(rng)),
      });
      assertOk(
        await vault.commit(dstSess.sessionId, dstRev2, [
          { op: 'put', record: srcRecord2 },
          { op: 'put', record: { id: retiredId, kind: 'identity', schemaVersion: 1, payload: retiredPayload } },
          { op: 'put', record: { id: tamperedId, kind: 'identity', schemaVersion: 1, payload: tamperedPayload } },
        ]),
        `${ctx} inject src#2 active + retired + tampered`,
      );
      const writesBeforeConflict = store.writes;
      assertFailed(await service.adoptRestored(dstSess, createdSrc2.identityRecordId, srcSess.profileId), 'CONFLICT', `${ctx} adopting 2nd active identity -> CONFLICT`);
      assertFailed(await service.adoptRestored(dstSess, tamperedId, srcSess.profileId), 'INVALID_IDENTITY', `${ctx} tampered publicKey mismatch refused`);
      assert.equal(store.writes, writesBeforeConflict, `${ctx} zero writes on conflict/tamper adoption`);

      const retiredRef = assertOk(await service.adoptRestored(dstSess, retiredId, srcSess.profileId), `${ctx} adopting retired alongside active ok`);
      assert.equal(retiredRef.identityRecordId, retiredId, `${ctx} retired ref id`);
      assertFailed(await service.unlock(dstSess, retiredId), 'INVALID_IDENTITY', `${ctx} adopted retired stays retired`);
    } finally {
      service?.dispose();
      vault?.dispose();
    }
  }

  // 2) Concurrency (#tails racing create), provider/signal guards, mid-flight abort/lock/conflict secret wiping across create, unlock, adoptRestored, and publicIdentity!
  {
    const rng = mulberry32(0x1d020002);
    const ctx = 'seed=0x1d020002 tag=id-concurrency-wipe';
    const store = new MemoryVaultStore();
    let vault;
    let noProvSvc;
    let wrongProvSvc;
    let mismatchSvc;
    let stdSvc;
    let raceSvc;
    let gatedGenSvc;
    let gatedPkSvc;
    let otherSvc;
    let svc2;
    let resolveGen = () => {};
    let resolvePk = () => {};
    try {
      vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
      const sess = assertOk(await vault.create(PASS), `${ctx} create profile`);

      // Missing or wrong provider.id -> UNSUPPORTED_PROVIDER!
      noProvSvc = new MessagingIdentityService(vault, { lifecycle: false });
      assertFailed(await noProvSvc.create(sess), 'UNSUPPORTED_PROVIDER', `${ctx} missing provider refused`);
      wrongProvSvc = new MessagingIdentityService(vault, { provider: { ...makeTrackedProvider(rng).provider, id: 'wrong-provider' }, lifecycle: false });
      assertFailed(await wrongProvSvc.create(sess), 'UNSUPPORTED_PROVIDER', `${ctx} wrong provider.id refused`);

      // Provider returning mismatched publicKey -> INVALID_IDENTITY and secretKey STILL wiped!
      const mismatchSk = randValidSecpKey(rng);
      mismatchSvc = new MessagingIdentityService(vault, {
        provider: {
          id: IDENTITY_PROVIDER_ID,
          async generate() { return { secretKey: mismatchSk, publicKey: opensslXOnlyPubkey(randValidSecpKey(rng)) }; },
          async publicKey(sk) { return opensslXOnlyPubkey(sk); },
        },
        lifecycle: false,
      });
      assertFailed(await mismatchSvc.create(sess), 'INVALID_IDENTITY', `${ctx} mismatched generated pubkey refused`);
      assert.equal(mismatchSk.every(b => b === 0), true, `${ctx} mismatched generated secretKey wiped`);

      // Pre-aborted signal -> CANCELLED; forged AbortSignal -> INVALID_IDENTITY!
      stdSvc = new MessagingIdentityService(vault, { provider: makeTrackedProvider(rng).provider, lifecycle: false });
      const preAc = new AbortController();
      preAc.abort();
      assertFailed(await stdSvc.create(sess, preAc.signal), 'CANCELLED', `${ctx} pre-aborted signal -> CANCELLED`);
      assertFailed(await stdSvc.create(sess, { aborted: false }), 'INVALID_IDENTITY', `${ctx} forged signal -> INVALID_IDENTITY`);

      // Mid-flight AbortController.abort() during async generate() -> CANCELLED + 0 vault writes + late secretKey wiped!
      let genEntered;
      const enteredP = new Promise(r => { genEntered = r; });
      const gateP = new Promise(r => { resolveGen = r; });
      const abortedSk = randValidSecpKey(rng);
      const abortedPk = opensslXOnlyPubkey(abortedSk);
      gatedGenSvc = new MessagingIdentityService(vault, {
        provider: {
          id: IDENTITY_PROVIDER_ID,
          generate() { genEntered(); return gateP; },
          async publicKey(sk) { return opensslXOnlyPubkey(sk); },
        },
        lifecycle: false,
      });
      const writesBeforeAbortGen = store.writes;
      const midAc = new AbortController();
      const pendingAbortGen = gatedGenSvc.create(sess, midAc.signal);
      await enteredP;
      midAc.abort();
      resolveGen({ secretKey: abortedSk, publicKey: abortedPk });
      assertFailed(await pendingAbortGen, 'CANCELLED', `${ctx} mid-flight abort during generate -> CANCELLED`);
      assert.equal(abortedSk.every(b => b === 0), true, `${ctx} aborted generate secretKey wiped`);
      assert.equal(store.writes, writesBeforeAbortGen, `${ctx} zero vault writes on mid-flight aborted create`);

      // Racing concurrent same-profile Promise.all([create, create]) -> #tails serialization guarantees strictly 1 ok + 1 CONFLICT!
      const raceSess = assertOk(await vault.create(PASS), `${ctx} race profile`);
      raceSvc = new MessagingIdentityService(vault, { provider: makeTrackedProvider(rng).provider, lifecycle: false });
      const [r1, r2] = await Promise.all([raceSvc.create(raceSess), raceSvc.create(raceSess)]);
      assert.equal([r1.ok, r2.ok].filter(Boolean).length, 1, `${ctx} concurrent create produces exactly 1 winner`);
      const loser = r1.ok ? r2 : r1;
      assertFailed(loser, 'CONFLICT', `${ctx} concurrent create loser gets CONFLICT`);

      // Post-commit fallback: lockAll + abort right inside store.afterCommit -> discoverable locked reference!
      svc2 = new MessagingIdentityService(vault, { provider: makeTrackedProvider(rng).provider, lifecycle: false });
      const postAc = new AbortController();
      store.afterCommit = () => { svc2.lockAll(); postAc.abort(); };
      const fallback = assertOk(await svc2.create(sess, postAc.signal), `${ctx} post-commit fallback ok`);
      assert.equal(fallback.state, 'locked', `${ctx} fallback state locked`);
      assert.equal(fallback.handle, null, `${ctx} fallback handle null`);
      store.afterCommit = undefined;

      // Mid-flight abort during unlock() publicKey() -> CANCELLED + decoded secret wiped;
      // AND concurrent cross-service retire() during unlock() publicKey() -> CONFLICT + decoded secret wiped!
      let pkEntered;
      let pkSeenSecret = null;
      let pkGate;
      const resetPkGate = () => {
        pkSeenSecret = null;
        const entered = new Promise(r => { pkEntered = r; });
        pkGate = new Promise(r => { resolvePk = r; });
        return entered;
      };
      gatedPkSvc = new MessagingIdentityService(vault, {
        provider: {
          id: IDENTITY_PROVIDER_ID,
          async generate() { const sk = randValidSecpKey(rng); return { secretKey: sk, publicKey: opensslXOnlyPubkey(sk) }; },
          async publicKey(sk) {
            pkSeenSecret = sk;
            const pk = opensslXOnlyPubkey(sk);
            pkEntered();
            await pkGate;
            return pk;
          },
        },
        lifecycle: false,
      });

      // (a) Mid-flight abort during unlock()
      const enteredAbortUnlock = resetPkGate();
      const unlockAc = new AbortController();
      const pendingUnlockAbort = gatedPkSvc.unlock(sess, fallback.identityRecordId, unlockAc.signal);
      await enteredAbortUnlock;
      unlockAc.abort();
      assert.equal(pkSeenSecret.every(b => b === 0), true, `${ctx} abort synchronously wiped unlock secret buffer`);
      resolvePk();
      assertFailed(await pendingUnlockAbort, 'CANCELLED', `${ctx} mid-flight abort during unlock -> CANCELLED`);

      // (b) Immediate lockAll() during pending publicIdentity() suppresses output with LOCKED!
      const liveHandle = assertOk(await svc2.unlock(sess, fallback.identityRecordId), `${ctx} unlock liveHandle`);
      const pendingPub = svc2.publicIdentity(liveHandle);
      svc2.lockAll();
      assertFailed(await pendingPub, 'LOCKED', `${ctx} lockAll during pending publicIdentity -> LOCKED`);

      // (c) Concurrent cross-service retire() on shared vault while unlock() awaits provider.publicKey -> CONFLICT + secret wiped!
      otherSvc = new MessagingIdentityService(vault, { provider: createLocalNobleIdentityProvider(), lifecycle: false });
      const otherHandle = assertOk(await otherSvc.unlock(sess, fallback.identityRecordId), `${ctx} otherSvc unlock`);
      const enteredConflictUnlock = resetPkGate();
      const pendingUnlockConflict = gatedPkSvc.unlock(sess, fallback.identityRecordId);
      await enteredConflictUnlock;
      assertOk(await otherSvc.retire(otherHandle), `${ctx} otherSvc retires identity mid-unlock`);
      resolvePk();
      assertFailed(await pendingUnlockConflict, 'CONFLICT', `${ctx} concurrent cross-service retire -> CONFLICT`);
      assert.equal(pkSeenSecret.every(b => b === 0), true, `${ctx} conflicted unlock secret buffer wiped`);

      // (d) Mid-flight abort AND concurrent destination commit during adoptRestored() provider.publicKey() -> CANCELLED / CONFLICT, 0 writes, secret wiped!
      const adoptDstSess = assertOk(await vault.create(PASS), `${ctx} adopt dst profile`);
      const retiredSrcRec = assertOk(await vault.read(sess.sessionId, fallback.identityRecordId), `${ctx} read retired src rec`);
      const adoptDstLease = assertOk(vault.captureSession(adoptDstSess, () => {}), `${ctx} capture adopt dst`);
      assertOk(await vault.commit(adoptDstSess.sessionId, adoptDstLease.current().revision, [{ op: 'put', record: retiredSrcRec }]), `${ctx} seed adopt dst`);
      adoptDstLease.dispose();

      const writesBeforeAdoptAbort = store.writes;
      const enteredAdoptAbort = resetPkGate();
      const adoptAc = new AbortController();
      const pendingAdoptAbort = gatedPkSvc.adoptRestored(adoptDstSess, fallback.identityRecordId, sess.profileId, adoptAc.signal);
      await enteredAdoptAbort;
      adoptAc.abort();
      assert.equal(pkSeenSecret.every(b => b === 0), true, `${ctx} abort synchronously wiped adoptRestored secret buffer`);
      resolvePk();
      assertFailed(await pendingAdoptAbort, 'CANCELLED', `${ctx} mid-flight abort during adoptRestored -> CANCELLED`);
      assert.equal(store.writes, writesBeforeAdoptAbort, `${ctx} zero writes on aborted adoptRestored`);

      const writesBeforeAdoptConflict = store.writes;
      const enteredAdoptConflict = resetPkGate();
      const pendingAdoptConflict = gatedPkSvc.adoptRestored(adoptDstSess, fallback.identityRecordId, sess.profileId);
      await enteredAdoptConflict;
      const dstBumpLease = assertOk(vault.captureSession(adoptDstSess, () => {}), `${ctx} capture dst for concurrent bump`);
      assertOk(await vault.commit(adoptDstSess.sessionId, dstBumpLease.current().revision, [{ op: 'put', record: { id: 'aa'.repeat(16), kind: 'preference', schemaVersion: 1, payload: 'e30' } }]), `${ctx} bump dst revision mid-adopt`);
      dstBumpLease.dispose();
      resolvePk();
      assertFailed(await pendingAdoptConflict, 'CONFLICT', `${ctx} concurrent dst commit during adoptRestored -> CONFLICT`);
      assert.equal(pkSeenSecret.every(b => b === 0), true, `${ctx} conflicted adoptRestored secret buffer wiped`);
      assert.equal(store.writes, writesBeforeAdoptConflict + 1, `${ctx} only concurrent bump wrote; adoptRestored wrote 0`);
    } finally {
      resolveGen({ secretKey: new Uint8Array(32), publicKey: '0'.repeat(64) });
      resolvePk();
      noProvSvc?.dispose();
      wrongProvSvc?.dispose();
      mismatchSvc?.dispose();
      stdSvc?.dispose();
      raceSvc?.dispose();
      gatedGenSvc?.dispose();
      gatedPkSvc?.dispose();
      otherSvc?.dispose();
      svc2?.dispose();
      vault?.dispose();
    }
  }

  // 3) Real NIP-17 chat history retention authentication via createIdentityHistoryRetention (non-empty records, metadata-only frozen output, read-only store.writes, tampered wrap, mid-flight abort, active-identity post-dispose LOCKED)!
  {
    const rng = mulberry32(0x1d020004);
    const ctx = 'seed=0x1d020004 tag=id-history-retention';
    const store = new MemoryVaultStore();
    let vault;
    let idSvc;
    let retention;
    let chat;
    let selfSecret;
    let peerPair;
    let otherPair;
    try {
      vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
      const sess = assertOk(await vault.create(PASS), `${ctx} create profile`);
      const native = createLocalNobleIdentityProvider();
      idSvc = new MessagingIdentityService(vault, {
        provider: {
          ...native,
          async generate() {
            const pair = await native.generate();
            selfSecret = new Uint8Array(pair.secretKey);
            return pair;
          },
        },
        lifecycle: false,
      });
      const created = assertOk(await idSvc.create(sess), `${ctx} create active identity`);
      const selfPk = assertOk(await idSvc.publicIdentity(created.handle), `${ctx} self pk`);

      // Persist TWO real NIP-17 encrypted chat messages with sentinel plaintext into the vault!
      const nostrProv = createLocalNobleNostrProvider();
      peerPair = await nostrProv.generate();
      otherPair = await nostrProv.generate();
      const binding = { chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-local-v1', tradeId: randHex(rng, 64) };
      const participants = [selfPk, peerPair.publicKey];
      const sentinel1 = 'TOP_SECRET_SENTINEL_MSG_ALPHA_9911';
      const sentinel2 = 'TOP_SECRET_SENTINEL_MSG_BETA_9922';
      let chatNow = 1_000;
      chat = assertOk(createDurableTradeChat({ vault, session: sess, provider: nostrProv, binding, participants, selfPublicKey: selfPk, nowMs: () => chatNow }), `${ctx} open chat`);
      const msg1Bytes = assertOk(encodeMessage({ format: 'p2p-offramp-message', version: 1, binding, termsHash: binding.tradeId, messageId: randHex(rng, 32), sender: selfPk, recipient: peerPair.publicKey, kind: 'text', createdAt: 1_000, body: sentinel1 }), `${ctx} encode msg1`);
      const sent1 = assertOk(await chat.send(msg1Bytes, selfSecret), `${ctx} send msg1`);
      msg1Bytes.fill(0);
      chatNow = 2_000;
      const msg2Bytes = assertOk(encodeMessage({ format: 'p2p-offramp-message', version: 1, binding, termsHash: binding.tradeId, messageId: randHex(rng, 32), sender: selfPk, recipient: peerPair.publicKey, kind: 'text', createdAt: 2_000, body: sentinel2 }), `${ctx} encode msg2`);
      const sent2 = assertOk(await chat.send(msg2Bytes, selfSecret), `${ctx} send msg2`);
      msg2Bytes.fill(0);
      chat.close();
      chat = undefined;

      // Authenticate via public facade createIdentityHistoryRetention!
      retention = createIdentityHistoryRetention(vault);
      assert.equal(Object.isFrozen(retention), true, `${ctx} retention facade frozen`);
      assert.deepEqual(Object.keys(retention).sort(), ['authenticate', 'dispose'], `${ctx} closed retention facade keys`);

      const writesBeforeAuth = store.writes;
      const deps = assertOk(await retention.authenticate(sess, created.identityRecordId, { binding, participants }), `${ctx} authenticate real NIP-17 history ok`);
      assert.equal(store.writes, writesBeforeAuth, `${ctx} authenticate is strictly read-only`);
      assert.equal(Object.isFrozen(deps), true, `${ctx} deps frozen`);
      assert.equal(Object.isFrozen(deps.records), true, `${ctx} deps.records frozen`);
      assert.deepEqual(Object.keys(deps).sort(), ['binding', 'conversationId', 'profileId', 'records', 'revision', 'selfPublicKey'], `${ctx} closed deps key set`);
      assert.equal(deps.profileId, sess.profileId, `${ctx} profileId`);
      assert.equal(deps.selfPublicKey, selfPk, `${ctx} selfPublicKey`);
      assert.deepEqual(deps.binding, binding, `${ctx} binding`);
      assert.deepEqual(
        deps.records,
        [
          { recordId: sent1.recordId, receivedSequence: 1, receivedAt: 1_000 },
          { recordId: sent2.recordId, receivedSequence: 2, receivedAt: 2_000 },
        ],
        `${ctx} exact 2 real NIP-17 dependency records`,
      );
      for (const entry of deps.records) {
        assert.equal(Object.isFrozen(entry), true, `${ctx} each record entry frozen`);
        assert.deepEqual(Object.keys(entry).sort(), ['receivedAt', 'receivedSequence', 'recordId'], `${ctx} closed record entry keys`);
      }
      assert.doesNotMatch(JSON.stringify(deps), /TOP_SECRET_SENTINEL|wrap|content|signature|rumorId|secretKey|body/, `${ctx} zero plaintext/wrap/secret leakage`);

      // Negative checks: non-member participant -> INVALID_IDENTITY; invalid TradeBinding (CoreSchemaError from parseTradeBinding) normalized fail-closed -> STORAGE_UNAVAILABLE; pre-aborted -> CANCELLED!
      assertFailed(await retention.authenticate(sess, created.identityRecordId, { binding, participants: [peerPair.publicKey, otherPair.publicKey] }), 'INVALID_IDENTITY', `${ctx} non-member participant refused`);
      assertFailed(await retention.authenticate(sess, created.identityRecordId, { binding: { ...binding, chain: 'bitcoin' }, participants }), 'STORAGE_UNAVAILABLE', `${ctx} invalid binding normalized fail-closed`);
      const abortRetAc = new AbortController();
      abortRetAc.abort();
      assertFailed(await retention.authenticate(sess, created.identityRecordId, { binding, participants }, abortRetAc.signal), 'CANCELLED', `${ctx} aborted retention auth -> CANCELLED`);

      // Post-dispose retention check using an OTHERWISE-VALID active identity & valid participants cleanly isolates #disposed -> LOCKED!
      const disposableRet = createIdentityHistoryRetention(vault);
      disposableRet.dispose();
      assertFailed(await disposableRet.authenticate(sess, created.identityRecordId, { binding, participants }), 'LOCKED', `${ctx} post-dispose retention on valid active identity -> LOCKED`);

      // Tamper with stored NIP-17 wrap ciphertext -> authentication MUST fail with 0 writes and zero leakage!
      const rawChatRec = assertOk(await vault.read(sess.sessionId, sent1.recordId), `${ctx} read chat rec`);
      const recBytes = decodeBase64url(rawChatRec.payload, 1, 262144);
      let parsedChat;
      try { parsedChat = JSON.parse(new TextDecoder().decode(recBytes)); } finally { recBytes.fill(0); }
      const origContent = parsedChat.wrap.content;
      parsedChat.wrap.content = `${origContent.slice(0, -1)}${origContent.endsWith('A') ? 'B' : 'A'}`;
      const tamperedBytes = utf8.encode(JSON.stringify(parsedChat));
      const chatLease = assertOk(vault.captureSession(sess, () => {}), `${ctx} capture chat tamper lease`);
      assertOk(await vault.commit(sess.sessionId, chatLease.current().revision, [{ op: 'put', record: { ...rawChatRec, payload: encodeBase64url(tamperedBytes) } }]), `${ctx} commit tampered wrap`);
      chatLease.dispose();
      tamperedBytes.fill(0);

      const writesBeforeTamperAuth = store.writes;
      const tamperRes = await retention.authenticate(sess, created.identityRecordId, { binding, participants });
      assertFailed(tamperRes, 'INVALID_IDENTITY', `${ctx} tampered NIP-17 wrap refused`);
      assert.equal(store.writes, writesBeforeTamperAuth, `${ctx} tampered wrap auth performs 0 writes`);
      assert.doesNotMatch(JSON.stringify(tamperRes), /TOP_SECRET_SENTINEL|wrap|content/, `${ctx} tampered error leaks nothing`);

      // Restore original untampered chat record and confirm authentication succeeds again so retiring the identity is non-shadowed!
      const restoreLease = assertOk(vault.captureSession(sess, () => {}), `${ctx} capture chat restore lease`);
      assertOk(await vault.commit(sess.sessionId, restoreLease.current().revision, [{ op: 'put', record: rawChatRec }]), `${ctx} restore original chat record`);
      restoreLease.dispose();
      assertOk(await retention.authenticate(sess, created.identityRecordId, { binding, participants }), `${ctx} restored chat authenticates before retire`);

      // Retired identity cannot authenticate history dependencies!
      assertOk(await idSvc.retire(created.handle), `${ctx} retire identity`);
      assertFailed(await retention.authenticate(sess, created.identityRecordId, { binding, participants }), 'INVALID_IDENTITY', `${ctx} retired identity refused`);
    } finally {
      chat?.close();
      retention?.dispose();
      idSvc?.dispose();
      vault?.dispose();
      selfSecret?.fill(0);
      peerPair?.secretKey?.fill(0);
      otherPair?.secretKey?.fill(0);
    }
  }

  // 4) Monotonic idle-clock fencing: capture-option-strict listeners, trusted & untrusted keydown/pointerdown, post-expiry trusted-input non-revival, exact post-extension boundary, invalid clocks (-1/NaN/Infinity), 2-profile idle isolation, pagehide, and safe try/finally global restoration!
  {
    const rng = mulberry32(0x1d020003);
    const ctx = 'seed=0x1d020003 tag=id-idle-clock';
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    let vault;
    let service;
    try {
      const winListeners = new Map();
      const docListeners = new Map();
      const toCapture = opts => Boolean(opts === true || (typeof opts === 'object' && opts !== null && opts.capture));
      globalThis.window = {
        addEventListener(ev, fn, opts) { winListeners.set(ev, { fn, capture: toCapture(opts) }); },
        removeEventListener(ev, fn, opts) {
          const cur = winListeners.get(ev);
          if (cur && cur.fn === fn && cur.capture === toCapture(opts)) winListeners.delete(ev);
        },
      };
      globalThis.document = {
        addEventListener(ev, fn, opts) { docListeners.set(ev, { fn, capture: toCapture(opts) }); },
        removeEventListener(ev, fn, opts) {
          const cur = docListeners.get(ev);
          if (cur && cur.fn === fn && cur.capture === toCapture(opts)) docListeners.delete(ev);
        },
      };

      let nowMs = 10_000;
      let clockThrows = false;
      const store = new MemoryVaultStore();
      vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
      service = new MessagingIdentityService(vault, {
        provider: makeTrackedProvider(rng).provider,
        lifecycle: true,
        now: () => {
          if (clockThrows) throw new Error('SECRET_CLOCK');
          return nowMs;
        },
      });

      // Verify exact listener registrations & { capture: true } BEFORE running or disposing!
      assert.equal(winListeners.has('pagehide'), true, `${ctx} pagehide registered`);
      assert.equal(docListeners.get('keydown')?.capture, true, `${ctx} keydown registered with capture: true`);
      assert.equal(docListeners.get('pointerdown')?.capture, true, `${ctx} pointerdown registered with capture: true`);

      const sessA = assertOk(await vault.create(PASS), `${ctx} profile A`);
      const sessB = assertOk(await vault.create(PASS), `${ctx} profile B`);
      const cA = assertOk(await service.create(sessA), `${ctx} create A at t=10000`);

      // Alive at exact 299_999ms elapsed; untrusted keydown & untrusted pointerdown MUST NOT extend deadline!
      nowMs = 10_000 + 299_999;
      docListeners.get('keydown').fn({ isTrusted: false });
      docListeners.get('pointerdown').fn({ isTrusted: false });
      assert.match(assertOk(await service.publicIdentity(cA.handle), `${ctx} alive at +299999ms`), /^[0-9a-f]{64}$/, `${ctx} alive pk`);
      // At exact +300_000ms -> LOCKED!
      nowMs = 10_000 + 300_000;
      assertFailed(await service.publicIdentity(cA.handle), 'LOCKED', `${ctx} locked at exact 300000ms idle`);

      // Trusted keydown extends the 5-minute deadline; test exact post-extension boundary (t_act + 299_999 alive vs t_act + 300_000 locked)!
      const hKey = assertOk(await service.unlock(sessA, cA.identityRecordId), `${ctx} unlock at t=310000`);
      nowMs = 310_000 + 100_000; // t = 410_000
      docListeners.get('keydown').fn({ isTrusted: true }); // new deadline = 410_000 + 300_000 = 710_000
      nowMs = 410_000 + 299_999; // 709_999
      assert.match(assertOk(await service.publicIdentity(hKey), `${ctx} trusted keydown alive at t_act+299999`), /^[0-9a-f]{64}$/, `${ctx} keydown extended pk`);
      nowMs = 410_000 + 300_000; // 710_000 -> expired!
      // Post-expiry trusted input MUST lock and MUST NOT revive the expired handle!
      docListeners.get('pointerdown').fn({ isTrusted: true });
      docListeners.get('keydown').fn({ isTrusted: true });
      assertFailed(await service.publicIdentity(hKey), 'LOCKED', `${ctx} post-expiry trusted input cannot revive expired handle`);

      // Trusted pointerdown extends deadline, and 2-profile isolation: revoking profile B MUST NOT extend profile A's idle deadline!
      nowMs = 800_000;
      const hA = assertOk(await service.unlock(sessA, cA.identityRecordId), `${ctx} unlock A at t=800000`); // deadline = 1_100_000
      nowMs = 950_000;
      const cB = assertOk(await service.create(sessB), `${ctx} create B at t=950000`);
      nowMs = 1_050_000;
      assertOk(await service.retire(cB.handle), `${ctx} retire B at t=1050000`);
      nowMs = 1_100_000; // A's original deadline reached!
      assertFailed(await service.publicIdentity(hA), 'LOCKED', `${ctx} revoking B did not extend A deadline`);

      // Trusted pointerdown extension + pagehide synchronous lock!
      const hPtr = assertOk(await service.unlock(sessA, cA.identityRecordId), `${ctx} unlock hPtr at t=1100000`);
      nowMs = 1_300_000;
      docListeners.get('pointerdown').fn({ isTrusted: true }); // deadline = 1_600_000
      nowMs = 1_450_000;
      assert.match(assertOk(await service.publicIdentity(hPtr), `${ctx} trusted pointerdown extended`), /^[0-9a-f]{64}$/, `${ctx} pointerdown pk`);
      winListeners.get('pagehide').fn();
      assertFailed(await service.publicIdentity(hPtr), 'LOCKED', `${ctx} pagehide locks active handle immediately`);

      // Invalid clock readings (rollback, NaN, +Infinity, throwing) ALL lock immediately!
      for (const [label, trigger] of [
        ['rollback', () => { nowMs -= 1; }],
        ['NaN', () => { nowMs = Number.NaN; }],
        ['+Infinity', () => { nowMs = Number.POSITIVE_INFINITY; }],
        ['throwing', () => { clockThrows = true; }],
      ]) {
        nowMs = 2_000_000;
        clockThrows = false;
        const hBad = assertOk(await service.unlock(sessA, cA.identityRecordId), `${ctx} unlock before ${label}`);
        trigger();
        assertFailed(await service.publicIdentity(hBad), 'LOCKED', `${ctx} clock ${label} locks handle`);
        clockThrows = false;
        nowMs = 2_000_000;
      }

      // dispose() locks permanently and removes ALL listeners with exact capture-option matching!
      service.dispose();
      assert.equal(winListeners.size, 0, `${ctx} window listeners cleaned with exact capture`);
      assert.equal(docListeners.size, 0, `${ctx} document listeners cleaned with exact capture`);
      assertFailed(await service.unlock(sessA, cA.identityRecordId), 'LOCKED', `${ctx} post-dispose unlock refused`);

      // Non-shadowed negative clock test on a FRESH MessagingIdentityService (#lastTime === -Infinity)!
      let freshNegSvc;
      try {
        freshNegSvc = new MessagingIdentityService(vault, {
          provider: makeTrackedProvider(rng).provider,
          lifecycle: true,
          now: () => -1,
        });
        assertFailed(await freshNegSvc.unlock(sessA, cA.identityRecordId), 'LOCKED', `${ctx} fresh negative clock locks immediately`);
      } finally {
        freshNegSvc?.dispose();
      }
      assert.equal(winListeners.size, 0, `${ctx} freshNegSvc window listeners cleaned`);
      assert.equal(docListeners.size, 0, `${ctx} freshNegSvc document listeners cleaned`);
    } finally {
      service?.dispose();
      vault?.dispose();
      if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
      if (prevDocument === undefined) delete globalThis.document; else globalThis.document = prevDocument;
    }
  }
});
