import test from 'node:test';
import assert from 'node:assert/strict';
import { schnorr } from '@noble/curves/secp256k1.js';
import { EncryptedVaultService } from '../../storage/src/vault-service.ts';
import {
  IDENTITY_PROVIDER_ID,
  IdentityError,
  decodeIdentityPayload,
  encodeIdentityPayload,
} from '../../schemas/index.ts';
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
const PASS = 'identity-pbt-local-passphrase';
const toHex = bytes => Buffer.from(bytes).toString('hex');
const fromHex = str => Uint8Array.from(Buffer.from(str, 'hex'));

function randBytes(rng, length) {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = Math.floor(rng() * 256);
  return out;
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
  assert.equal(res.error.code, code, `expected exact code ${code} (${ctx})`);
  assert.equal(res.error.messageKey, `identity.error.${code.toLowerCase()}`, `messageKey (${ctx})`);
  assert.equal(Object.isFrozen(res.error), true, `frozen error (${ctx})`);
  assert.doesNotMatch(JSON.stringify(res.error), /SECRET|passphrase|secretKey|https:\/\//, `no leak (${ctx})`);
}

function makeDeterministicProvider(rng) {
  return Object.freeze({
    id: IDENTITY_PROVIDER_ID,
    async generate() {
      const secretKey = randValidSecpKey(rng);
      return { secretKey, publicKey: toHex(schnorr.getPublicKey(secretKey)) };
    },
    async publicKey(secretKey) {
      if (!(secretKey instanceof Uint8Array) || secretKey.byteLength !== 32) throw new IdentityError();
      const v = BigInt(`0x${toHex(secretKey)}`);
      if (v <= 0n || v >= SECP256K1_N) throw new IdentityError();
      return toHex(schnorr.getPublicKey(secretKey));
    },
  });
}

test('PBT: createLocalNobleIdentityProvider and MessagingIdentityService enforce BIP-340 derivation, handle isolation, single-active uniqueness, and encrypted persistence', async () => {
  const rng = mulberry32(0x1d010001);
  const noble = createLocalNobleIdentityProvider();
  assert.equal(noble.id, IDENTITY_PROVIDER_ID, 'seed=0x1d010001 tag=id-provider id');
  assert.equal(Object.isFrozen(noble), true, 'seed=0x1d010001 tag=id-provider frozen');

  // 1) Provider BIP-340 generate() & publicKey() independent schnorr.getPublicKey cross-check + exact scalar boundary refusals (0, 1, N-1, N, N+1, bad length, non-Uint8Array).
  const fixedScalars = [
    fromHex('0'.repeat(63) + '1'), // exact min scalar 1
    fromHex((SECP256K1_N - 1n).toString(16)), // exact max scalar N - 1
  ];
  for (let i = 0; i < 14; i++) {
    const ctx = `seed=0x1d010001 tag=id-provider-bip340 iter=${i}`;
    const sk = i < fixedScalars.length ? fixedScalars[i] : randValidSecpKey(rng);
    const expectedPk = toHex(schnorr.getPublicKey(sk));
    assert.equal(await noble.publicKey(sk), expectedPk, `${ctx} publicKey matches schnorr`);
  }
  const genPair = await noble.generate();
  assert.equal(genPair.secretKey.byteLength, 32, 'seed=0x1d010001 tag=id-provider-gen 32B secret');
  assert.equal(genPair.publicKey, toHex(schnorr.getPublicKey(genPair.secretKey)), 'seed=0x1d010001 tag=id-provider-gen pubkey matches schnorr');
  genPair.secretKey.fill(0);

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

  // 2) Stateful multi-profile MessagingIdentityService campaign with independent model oracle & mandatory branch coverage counters!
  const store = new MemoryVaultStore();
  const vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
  const provider = makeDeterministicProvider(rng);
  const service = new MessagingIdentityService(vault, { provider, lifecycle: false });
  try {
    // No generic signing or decrypt surface exposed on the service instance!
    assert.equal('sign' in service, false, 'seed=0x1d010001 tag=id-surface no sign');
    assert.equal('decrypt' in service, false, 'seed=0x1d010001 tag=id-surface no decrypt');
    assert.deepEqual(Reflect.ownKeys(service), [], 'seed=0x1d010001 tag=id-surface zero own keys');

    const sessA = assertOk(await vault.create(PASS), 'seed=0x1d010001 tag=id-state create profile A');
    const sessB = assertOk(await vault.create(PASS), 'seed=0x1d010001 tag=id-state create profile B');
    const profiles = [
      { label: 'A', session: sessA, activeRecordId: null, activePk: null, handle: null, retiredIds: [] },
      { label: 'B', session: sessB, activeRecordId: null, activePk: null, handle: null, retiredIds: [] },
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
          assert.equal(created.state, 'unlocked', `${ctx} unlocked`);
          assert.equal(created.profileId, p.session.profileId, `${ctx} profileId`);
          assert.match(created.identityRecordId, /^[0-9a-f]{32}$/, `${ctx} recordId 32-hex`);
          assert.equal(seenRecordIds.has(created.identityRecordId), false, `${ctx} unique recordId`);
          seenRecordIds.add(created.identityRecordId);
          assert.equal(Object.isFrozen(created), true, `${ctx} created frozen`);
          assert.equal(Object.isFrozen(created.handle), true, `${ctx} handle frozen`);
          assert.ok(created.handle.generation > lastGen, `${ctx} strictly monotonic generation`);
          lastGen = created.handle.generation;
          assert.equal(seenHandleIds.has(created.handle.id), false, `${ctx} unique handle id`);
          seenHandleIds.add(created.handle.id);

          const pk = assertOk(await service.publicIdentity(created.handle), `${ctx} publicIdentity ok`);
          assert.match(pk, /^[0-9a-f]{64}$/, `${ctx} 64-hex pk`);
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
        counts.read++;
      } else if (roll < 0.7) {
        const oldHandle = p.handle;
        const fresh = assertOk(await service.unlock(p.session, p.activeRecordId), `${ctx} unlock ok`);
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

    // Encrypted storage confidentiality: zero plaintext identity fields or keys stored in vault rows!
    const dumpedRows = JSON.stringify([...store.rows.values()]);
    assert.doesNotMatch(dumpedRows, /secretKey|p2p-offramp-messaging-identity/, 'seed=0x1d010001 tag=id-state encrypted at rest');
    for (const p of profiles) {
      if (p.activePk) assert.equal(dumpedRows.includes(p.activePk), false, 'seed=0x1d010001 tag=id-state pk not plaintext in rows');
    }
  } finally {
    service.dispose();
    vault.dispose();
  }
});

test('PBT: MessagingIdentityService enforces adoptRestored migration, provider/signal/tamper guards, secret wiping, history retention auth, and monotonic idle-clock fencing', async () => {
  const rng = mulberry32(0x1d020001);

  // 1) adoptRestored: preserves recordId/key/state, never unlocks, enforces sourceProfileId & single-active conflict, allows retired migration, rejects tampered stored publicKey, and supports post-commit locked fallback!
  {
    const ctx = 'seed=0x1d020001 tag=id-adopt';
    const store = new MemoryVaultStore();
    const vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
    const service = new MessagingIdentityService(vault, { provider: makeDeterministicProvider(rng), lifecycle: false });
    try {
      const srcSess = assertOk(await vault.create(PASS), `${ctx} src profile`);
      const dstSess = assertOk(await vault.create(PASS), `${ctx} dst profile`);
      const createdSrc = assertOk(await service.create(srcSess), `${ctx} src active identity`);
      const srcPk = assertOk(await service.publicIdentity(createdSrc.handle), `${ctx} src pk`);

      // Copy the encrypted record payload verbatim into dstSess (simulating G03 byte-preserving restore).
      const srcRecord = assertOk(await vault.read(srcSess.sessionId, createdSrc.identityRecordId), `${ctx} read src record`);
      const dstLeaseRes = vault.captureSession(dstSess, () => {});
      assert.equal(dstLeaseRes.ok, true, `${ctx} capture dst`);
      const dstRev = dstLeaseRes.value.current().revision;
      dstLeaseRes.value.dispose();
      assertOk(await vault.commit(dstSess.sessionId, dstRev, [{ op: 'put', record: srcRecord }]), `${ctx} seed dst with foreign-profile record`);

      // Same-profile sourceProfileId -> INVALID_IDENTITY; wrong sourceProfileId -> INVALID_IDENTITY!
      assertFailed(await service.adoptRestored(dstSess, createdSrc.identityRecordId, dstSess.profileId), 'INVALID_IDENTITY', `${ctx} source===current refused`);
      assertFailed(await service.adoptRestored(dstSess, createdSrc.identityRecordId, '0'.repeat(32)), 'INVALID_IDENTITY', `${ctx} wrong sourceProfileId refused`);

      // Valid adoptRestored (with post-commit lock fallback exercised via afterCommit!) migrates profileId without issuing a handle; unlock then succeeds with exact same publicKey!
      store.afterCommit = () => { service.lockAll(); };
      const ref = assertOk(await service.adoptRestored(dstSess, createdSrc.identityRecordId, srcSess.profileId), `${ctx} adoptRestored post-commit fallback ok`);
      store.afterCommit = undefined;
      assert.deepEqual(ref, { profileId: dstSess.profileId, identityRecordId: createdSrc.identityRecordId }, `${ctx} exact ref`);
      assert.equal(Object.isFrozen(ref), true, `${ctx} ref frozen`);
      const dstHandle = assertOk(await service.unlock(dstSess, createdSrc.identityRecordId), `${ctx} unlock migrated ok`);
      assert.equal(assertOk(await service.publicIdentity(dstHandle), `${ctx} migrated pk`), srcPk, `${ctx} migrated pk identical`);

      // Active conflict + retired coexistence + tampered stored publicKey rejection!
      // createdSrc.handle was revoked by lockAll() inside afterCommit above; verify LOCKED then re-unlock to retire!
      assertFailed(await service.retire(createdSrc.handle), 'LOCKED', `${ctx} old src handle revoked by lockAll`);
      const srcHandleForRetire = assertOk(await service.unlock(srcSess, createdSrc.identityRecordId), `${ctx} re-unlock src #1`);
      assertOk(await service.retire(srcHandleForRetire), `${ctx} retire src #1`);
      const createdSrc2 = assertOk(await service.create(srcSess), `${ctx} src #2 active`);
      const srcRecord2 = assertOk(await vault.read(srcSess.sessionId, createdSrc2.identityRecordId), `${ctx} read src #2`);
      const srcRecord1Retired = assertOk(await vault.read(srcSess.sessionId, createdSrc.identityRecordId), `${ctx} read src #1 retired`);
      const dstLease2 = vault.captureSession(dstSess, () => {}).value;
      const dstRev2 = dstLease2.current().revision;
      dstLease2.dispose();
      const retiredId = 'e'.repeat(32);
      const tamperedId = 'f'.repeat(32);
      const retiredDecoded = decodeIdentityPayload(srcRecord1Retired.payload);
      const retiredPayload = encodeIdentityPayload({ ...retiredDecoded, identityRecordId: retiredId });
      const tamperedPayload = encodeIdentityPayload({
        ...retiredDecoded,
        identityRecordId: tamperedId,
        publicKey: toHex(schnorr.getPublicKey(randValidSecpKey(rng))),
      });
      assertOk(
        await vault.commit(dstSess.sessionId, dstRev2, [
          { op: 'put', record: srcRecord2 },
          { op: 'put', record: { id: retiredId, kind: 'identity', schemaVersion: 1, payload: retiredPayload } },
          { op: 'put', record: { id: tamperedId, kind: 'identity', schemaVersion: 1, payload: tamperedPayload } },
        ]),
        `${ctx} inject src#2 active + retired + tampered`,
      );
      assertFailed(await service.adoptRestored(dstSess, createdSrc2.identityRecordId, srcSess.profileId), 'CONFLICT', `${ctx} adopting 2nd active identity -> CONFLICT`);
      assertFailed(await service.adoptRestored(dstSess, tamperedId, srcSess.profileId), 'INVALID_IDENTITY', `${ctx} tampered publicKey mismatch refused`);
      const retiredRef = assertOk(await service.adoptRestored(dstSess, retiredId, srcSess.profileId), `${ctx} adopting retired alongside active ok`);
      assert.equal(retiredRef.identityRecordId, retiredId, `${ctx} retired ref id`);
      assertFailed(await service.unlock(dstSess, retiredId), 'INVALID_IDENTITY', `${ctx} adopted retired stays retired`);
    } finally {
      service.dispose();
      vault.dispose();
    }
  }

  // 2) Provider mismatch (UNSUPPORTED_PROVIDER), mismatched provider generate() pubkey (INVALID_IDENTITY + wipe), pre-aborted & forged AbortSignal, lock/abort secret wiping, and post-commit locked fallback.
  {
    const rng = mulberry32(0x1d020002);
    const ctx = 'seed=0x1d020002 tag=id-guards-wipe';
    const store = new MemoryVaultStore();
    const vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
    const sess = assertOk(await vault.create(PASS), `${ctx} create profile`);

    // Missing or wrong provider.id -> UNSUPPORTED_PROVIDER!
    const noProvSvc = new MessagingIdentityService(vault, { lifecycle: false });
    assertFailed(await noProvSvc.create(sess), 'UNSUPPORTED_PROVIDER', `${ctx} missing provider refused`);
    noProvSvc.dispose();
    const wrongProvSvc = new MessagingIdentityService(vault, { provider: { ...makeDeterministicProvider(rng), id: 'wrong-provider' }, lifecycle: false });
    assertFailed(await wrongProvSvc.create(sess), 'UNSUPPORTED_PROVIDER', `${ctx} wrong provider.id refused`);
    wrongProvSvc.dispose();

    // Provider returning mismatched publicKey -> INVALID_IDENTITY and secretKey STILL wiped!
    const mismatchSk = randValidSecpKey(rng);
    const mismatchSvc = new MessagingIdentityService(vault, {
      provider: {
        id: IDENTITY_PROVIDER_ID,
        async generate() { return { secretKey: mismatchSk, publicKey: toHex(schnorr.getPublicKey(randValidSecpKey(rng))) }; },
        async publicKey(sk) { return toHex(schnorr.getPublicKey(sk)); },
      },
      lifecycle: false,
    });
    assertFailed(await mismatchSvc.create(sess), 'INVALID_IDENTITY', `${ctx} mismatched generated pubkey refused`);
    assert.equal(mismatchSk.every(b => b === 0), true, `${ctx} mismatched generated secretKey wiped`);
    mismatchSvc.dispose();

    // Pre-aborted signal -> CANCELLED; forged AbortSignal -> INVALID_IDENTITY!
    const stdSvc = new MessagingIdentityService(vault, { provider: makeDeterministicProvider(rng), lifecycle: false });
    const preAc = new AbortController();
    preAc.abort();
    assertFailed(await stdSvc.create(sess, preAc.signal), 'CANCELLED', `${ctx} pre-aborted signal -> CANCELLED`);
    assertFailed(await stdSvc.create(sess, { aborted: false }), 'INVALID_IDENTITY', `${ctx} forged signal -> INVALID_IDENTITY`);
    stdSvc.dispose();

    // Lock during async generate wipes late key material to all-zero with 0 vault writes!
    let genEntered;
    let resolveGen;
    const enteredP = new Promise(r => { genEntered = r; });
    const gateP = new Promise(r => { resolveGen = r; });
    const lateSk = randValidSecpKey(rng);
    const latePk = toHex(schnorr.getPublicKey(lateSk));
    const gatedSvc = new MessagingIdentityService(vault, {
      provider: {
        id: IDENTITY_PROVIDER_ID,
        generate() { genEntered(); return gateP; },
        async publicKey(sk) { return toHex(schnorr.getPublicKey(sk)); },
      },
      lifecycle: false,
    });
    try {
      const writesBefore = store.writes;
      const pending = gatedSvc.create(sess);
      await enteredP;
      gatedSvc.lockAll();
      resolveGen({ secretKey: lateSk, publicKey: latePk });
      assertFailed(await pending, 'LOCKED', `${ctx} locked during async generate`);
      assert.equal(lateSk.every(b => b === 0), true, `${ctx} late secretKey wiped to zeros`);
      assert.equal(store.writes, writesBefore, `${ctx} zero vault writes on locked create`);
    } finally {
      gatedSvc.dispose();
    }

    // Post-commit fallback: lockAll + abort right inside store.afterCommit -> discoverable locked reference!
    const svc2 = new MessagingIdentityService(vault, { provider: makeDeterministicProvider(rng), lifecycle: false });
    try {
      const ac = new AbortController();
      store.afterCommit = () => { svc2.lockAll(); ac.abort(); };
      const fallback = assertOk(await svc2.create(sess, ac.signal), `${ctx} post-commit fallback ok`);
      assert.equal(fallback.state, 'locked', `${ctx} fallback state locked`);
      assert.equal(fallback.handle, null, `${ctx} fallback handle null`);
      store.afterCommit = undefined;
      const unlocked = assertOk(await svc2.unlock(sess, fallback.identityRecordId), `${ctx} fallback record unlockable`);
      const selfPk = assertOk(await svc2.publicIdentity(unlocked), `${ctx} unlocked pk`);
      assert.match(selfPk, /^[0-9a-f]{64}$/, `${ctx} valid pk`);

      // 3) authenticateHistoryDependencies & createIdentityHistoryRetention: metadata-only frozen output, refuses non-member participant, bad binding, retired identity, and disposed retention handle!
      const retention = createIdentityHistoryRetention(vault);
      try {
        const peerPk = toHex(schnorr.getPublicKey(randValidSecpKey(rng)));
        const binding = { chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-local-v1', tradeId: 'a'.repeat(64) };
        const deps = assertOk(await retention.authenticate(sess, fallback.identityRecordId, { binding, participants: [selfPk, peerPk] }), `${ctx} history retention auth ok`);
        assert.equal(Object.isFrozen(deps), true, `${ctx} deps frozen`);
        assert.equal(Object.isFrozen(deps.records), true, `${ctx} deps.records frozen`);
        assert.equal(deps.profileId, sess.profileId, `${ctx} deps profileId`);
        assert.equal(deps.selfPublicKey, selfPk, `${ctx} deps selfPublicKey`);
        assert.deepEqual(deps.binding, binding, `${ctx} deps binding`);
        assert.deepEqual(deps.records, [], `${ctx} empty chat history records`);
        assert.equal('secretKey' in deps, false, `${ctx} no secretKey leaked`);

        // Non-member participants -> INVALID_IDENTITY; invalid TradeBinding (ValidationError from parseTradeBinding) normalized fail-closed to STORAGE_UNAVAILABLE!
        const otherPk = toHex(schnorr.getPublicKey(randValidSecpKey(rng)));
        assertFailed(await retention.authenticate(sess, fallback.identityRecordId, { binding, participants: [peerPk, otherPk] }), 'INVALID_IDENTITY', `${ctx} non-member participant refused`);
        assertFailed(await retention.authenticate(sess, fallback.identityRecordId, { binding: { ...binding, chain: 'bitcoin' }, participants: [selfPk, peerPk] }), 'STORAGE_UNAVAILABLE', `${ctx} invalid binding refused fail-closed`);

        // Retired identity cannot authenticate history dependencies!
        assertOk(await svc2.retire(unlocked), `${ctx} retire before history auth`);
        assertFailed(await retention.authenticate(sess, fallback.identityRecordId, { binding, participants: [selfPk, peerPk] }), 'INVALID_IDENTITY', `${ctx} retired identity refused`);
      } finally {
        retention.dispose();
      }
      assertFailed(
        await retention.authenticate(sess, fallback.identityRecordId, {
          binding: { chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-local-v1', tradeId: 'a'.repeat(64) },
          participants: [selfPk, selfPk],
        }),
        'LOCKED',
        `${ctx} post-dispose retention refused LOCKED`,
      );
    } finally {
      svc2.dispose();
      vault.dispose();
    }
  }

  // 4) Monotonic idle-clock fencing (5 * 60_000ms boundary, pagehide lock, trusted vs untrusted activity, clock rollback, throwing clock, dispose).
  {
    const rng = mulberry32(0x1d020003);
    const ctx = 'seed=0x1d020003 tag=id-idle-clock';
    const winListeners = new Map();
    const docListeners = new Map();
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    globalThis.window = {
      addEventListener(ev, fn) { winListeners.set(ev, fn); },
      removeEventListener(ev, fn) { if (winListeners.get(ev) === fn) winListeners.delete(ev); },
    };
    globalThis.document = {
      addEventListener(ev, fn) { docListeners.set(ev, fn); },
      removeEventListener(ev, fn) { if (docListeners.get(ev) === fn) docListeners.delete(ev); },
    };
    let nowMs = 10_000;
    let clockThrows = false;
    const store = new MemoryVaultStore();
    const vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
    const service = new MessagingIdentityService(vault, {
      provider: makeDeterministicProvider(rng),
      lifecycle: true,
      now: () => {
        if (clockThrows) throw new Error('SECRET_CLOCK');
        return nowMs;
      },
    });
    try {
      const sess = assertOk(await vault.create(PASS), `${ctx} profile`);
      const c1 = assertOk(await service.create(sess), `${ctx} create at t=10000`);
      // Alive at exact 299_999ms elapsed; untrusted keydown MUST NOT extend deadline!
      nowMs = 10_000 + 299_999;
      docListeners.get('keydown')?.({ isTrusted: false });
      assert.match(assertOk(await service.publicIdentity(c1.handle), `${ctx} alive at +299999ms`), /^[0-9a-f]{64}$/, `${ctx} alive pk`);
      // At exact +300_000ms -> LOCKED!
      nowMs = 10_000 + 300_000;
      assertFailed(await service.publicIdentity(c1.handle), 'LOCKED', `${ctx} locked at exact 300000ms idle`);

      // Trusted activity extends the 5-minute deadline; pagehide locks synchronously!
      const h2 = assertOk(await service.unlock(sess, c1.identityRecordId), `${ctx} unlock at t=310000`);
      nowMs = 310_000 + 200_000;
      docListeners.get('pointerdown')?.({ isTrusted: true });
      nowMs = 310_000 + 350_000;
      assert.match(assertOk(await service.publicIdentity(h2), `${ctx} trusted activity extended deadline`), /^[0-9a-f]{64}$/, `${ctx} extended pk`);
      winListeners.get('pagehide')?.();
      assertFailed(await service.publicIdentity(h2), 'LOCKED', `${ctx} pagehide locks active handle immediately`);

      // Clock rollback locks immediately!
      const h2b = assertOk(await service.unlock(sess, c1.identityRecordId), `${ctx} unlock h2b`);
      nowMs -= 1;
      assertFailed(await service.publicIdentity(h2b), 'LOCKED', `${ctx} clock rollback locks handle`);

      // Restore monotonic clock, unlock, then throwing clock locks immediately without leaking error text!
      nowMs += 100;
      const h3 = assertOk(await service.unlock(sess, c1.identityRecordId), `${ctx} unlock h3`);
      clockThrows = true;
      assertFailed(await service.publicIdentity(h3), 'LOCKED', `${ctx} throwing clock locks handle`);
      clockThrows = false;

      // dispose() locks permanently and removes window/document listeners.
      service.dispose();
      assert.equal(winListeners.size, 0, `${ctx} window listeners cleaned`);
      assert.equal(docListeners.size, 0, `${ctx} document listeners cleaned`);
      assertFailed(await service.unlock(sess, c1.identityRecordId), 'LOCKED', `${ctx} post-dispose unlock refused`);
    } finally {
      service.dispose();
      vault.dispose();
      if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
      if (prevDocument === undefined) delete globalThis.document; else globalThis.document = prevDocument;
    }
  }
});
