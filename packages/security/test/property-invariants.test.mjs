import test from 'node:test';
import assert from 'node:assert/strict';
import {
  verifyRelease,
  createReleaseRegistry,
  revalidateRelease,
  RELEASE_LIMITS,
  verifyReleaseLocator,
  RELEASE_LOCATOR_LIMITS,
  evaluateGate,
  ACCEPTANCE_LIMITS,
} from '../index.ts';
import { readUntrustedReleaseManifest } from '../src/release-manifest.ts';
import { readUntrustedReleaseLocator } from '../src/release-locator.ts';
import { fixture, encode, sha } from './lib/release-fixture.mjs';
import { locatorFixture } from './lib/locator-fixture.mjs';
import { registryFixture } from './lib/release-registry-fixture.mjs';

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
const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
const P256_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

function randHex(rng, length) {
  let out = '';
  for (let i = 0; i < length; i++) out += HEX[Math.floor(rng() * 16)];
  return out;
}

function encodeBase32Lower(bytes) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += B32[(value >>> bits) & 31];
      value &= (1 << bits) - 1;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function makeCidV1(rng, codec = 0x55) {
  const raw = new Uint8Array(36);
  raw[0] = 1; // CIDv1
  raw[1] = codec; // 0x55 raw or 0x70 dag-pb
  raw[2] = 0x12; // sha2-256
  raw[3] = 32; // digest length
  for (let i = 4; i < 36; i++) raw[i] = Math.floor(rng() * 256);
  return `b${encodeBase32Lower(raw)}`;
}

function assertDeepFrozen(value, ctx) {
  if (value === null || typeof value !== 'object' || value instanceof Uint8Array) return;
  assert.equal(Object.isFrozen(value), true, `expected frozen (${ctx})`);
  for (const key of Reflect.ownKeys(value)) {
    assertDeepFrozen(value[key], `${ctx}.${String(key)}`);
  }
}

function assertRefused(res, code, ctx) {
  assert.equal(res.ok, false, `expected refusal ${code} (${ctx})`);
  assert.deepEqual(res.error, { code }, `expected exact code ${code} (${ctx})`);
  assert.equal(Object.isFrozen(res), true, `frozen refusal (${ctx})`);
  assert.equal(Object.isFrozen(res.error), true, `frozen refusal error (${ctx})`);
}

test('PBT: verifyRelease, revalidateRelease, and createReleaseRegistry enforce rollback, 30-day lifetime, key/sig/asset bounds, and sticky proof latching', async () => {
  const seeds = [0x5e010001, 0x5e010002];

  for (const seed of seeds) {
    const rng = mulberry32(seed);
    for (let i = 0; i < 10; i++) {
      const ctx = `seed=0x${seed.toString(16)} tag=sec-release-roundtrip iter=${i}`;
      const seq = randInt(rng, 1, 500);
      const createdAt = randInt(rng, 1000, 1_000_000);
      const lifetime = i === 0 ? 30 * 86400 : randInt(rng, 1, 30 * 86400);
      const expiresAt = createdAt + lifetime;
      const minSchema = randInt(rng, 1, 3);
      const maxSchema = minSchema + randInt(rng, 0, 2);
      const channel = `ch-${randHex(rng, 6)}`;
      const f = fixture(m => {
        m.sequence = seq;
        m.createdAt = createdAt;
        m.expiresAt = expiresAt;
        m.minStorageSchema = minSchema;
        m.maxStorageSchema = maxSchema;
        m.channel = channel;
        m.releaseId = `rel-${seq}-café`;
      });

      // readUntrustedReleaseManifest exact parity.
      const untrusted = readUntrustedReleaseManifest(f.bytes);
      assert.equal(untrusted.ok, true, `${ctx} untrusted read ok`);
      assert.deepEqual(untrusted.value, f.manifest, `${ctx} untrusted parity`);

      // Valid verifyRelease at exact createdAt and expiresAt - 1 boundaries.
      const nowAt = i % 2 === 0 ? createdAt : expiresAt - 1;
      const res = await verifyRelease(f.bytes, f.envelope, [f.key], seq - 1, {
        channel,
        assets: f.assets,
        nowSeconds: () => nowAt,
      });
      assert.equal(res.ok, true, `${ctx} verifyRelease ok`);
      assertDeepFrozen(res, `${ctx} frozen`);
      assert.equal(res.value.assetsVerified, true, `${ctx} assetsVerified`);
      assert.equal(res.value.deploymentsVerified, false, `${ctx} deploymentsVerified`);
      assert.equal(res.value.releaseEnabled, false, `${ctx} releaseEnabled`);
      assert.equal(revalidateRelease(res.value).ok, true, `${ctx} revalidate live`);

      // Rollback semantics: sequence < highest -> RELEASE_ROLLBACK; equal sequence without matching digest -> RELEASE_ROLLBACK;
      // equal sequence WITH exact installedManifestSha256 -> ok!
      assertRefused(
        await verifyRelease(f.bytes, f.envelope, [f.key], seq + 1, { channel, assets: f.assets, nowSeconds: () => nowAt }),
        'RELEASE_ROLLBACK',
        `${ctx} seq < highest`,
      );
      assertRefused(
        await verifyRelease(f.bytes, f.envelope, [f.key], seq, { channel, assets: f.assets, nowSeconds: () => nowAt }),
        'RELEASE_ROLLBACK',
        `${ctx} seq == highest without digest`,
      );
      assertRefused(
        await verifyRelease(f.bytes, f.envelope, [f.key], seq, {
          channel,
          assets: f.assets,
          nowSeconds: () => nowAt,
          installedManifestSha256: '0'.repeat(64),
        }),
        'RELEASE_ROLLBACK',
        `${ctx} seq == highest wrong digest`,
      );
      const idempotent = await verifyRelease(f.bytes, f.envelope, [f.key], seq, {
        channel,
        assets: f.assets,
        nowSeconds: () => nowAt,
        installedManifestSha256: res.value.manifestSha256,
      });
      assert.equal(idempotent.ok, true, `${ctx} seq == highest matching digest ok`);

      // Exact expiresAt -> MANIFEST_EXPIRED; createdAt - 1 -> MANIFEST_UNSUPPORTED; wrong channel -> MANIFEST_UNSUPPORTED.
      assertRefused(
        await verifyRelease(f.bytes, f.envelope, [f.key], 0, { channel, assets: f.assets, nowSeconds: () => expiresAt }),
        'MANIFEST_EXPIRED',
        `${ctx} at expiresAt`,
      );
      assertRefused(
        await verifyRelease(f.bytes, f.envelope, [f.key], 0, { channel, assets: f.assets, nowSeconds: () => createdAt - 1 }),
        'MANIFEST_UNSUPPORTED',
        `${ctx} before createdAt`,
      );
      assertRefused(
        await verifyRelease(f.bytes, f.envelope, [f.key], 0, { channel: `${channel}-other`, assets: f.assets, nowSeconds: () => nowAt }),
        'MANIFEST_UNSUPPORTED',
        `${ctx} channel mismatch`,
      );
    }
  }

  // Exact bounds: lifetime 30d+1, non-empty deployments, case-colliding/unsorted assets, trustedKeys 32 vs 33, bad signature scalars,
  // non-canonical JSON, asset tamper, sticky latching + createReleaseRegistry fencing.
  const ctxEdge = 'seed=0x5e0100ff tag=sec-release-edges';
  const fOver30d = fixture(m => { m.createdAt = 1000; m.expiresAt = 1000 + 30 * 86400 + 1; });
  assertRefused(await verifyRelease(fOver30d.bytes, fOver30d.envelope, [fOver30d.key], 0, fOver30d.options), 'MANIFEST_UNSUPPORTED', `${ctxEdge} lifetime > 30d`);

  const fDepl = fixture(m => { m.deployments = [{ id: 'bad' }]; });
  assertRefused(await verifyRelease(fDepl.bytes, fDepl.envelope, [fDepl.key], 0, fDepl.options), 'MANIFEST_UNSUPPORTED', `${ctxEdge} non-empty deployments`);

  const fUnsorted = fixture(m => { m.assets = [...m.assets].reverse(); });
  assertRefused(await verifyRelease(fUnsorted.bytes, fUnsorted.envelope, [fUnsorted.key], 0, fUnsorted.options), 'MANIFEST_UNSUPPORTED', `${ctxEdge} unsorted assets`);

  const fCaseCollide = fixture(m => {
    m.assets = [
      { path: 'A.js', bytes: 1, sha256: sha(new Uint8Array([1])) },
      { path: 'a.js', bytes: 1, sha256: sha(new Uint8Array([2])) },
    ];
  });
  assertRefused(
    await verifyRelease(fCaseCollide.bytes, fCaseCollide.envelope, [fCaseCollide.key], 0, {
      ...fCaseCollide.options,
      assets: [{ path: 'A.js', bytes: new Uint8Array([1]) }],
    }),
    'MANIFEST_UNSUPPORTED',
    `${ctxEdge} case-colliding manifest assets`,
  );
  assertRefused(
    await verifyRelease(fCaseCollide.bytes, fCaseCollide.envelope, [fCaseCollide.key], 0, {
      ...fCaseCollide.options,
      assets: [{ path: 'A.js', bytes: new Uint8Array([1]) }, { path: 'a.js', bytes: new Uint8Array([2]) }],
    }),
    'ASSET_MISMATCH',
    `${ctxEdge} case-colliding options.assets`,
  );

  // Exact trustedKeys 32 ok vs 33 KEY_UNTRUSTED.
  const fBase = fixture();
  const keys32 = Array.from({ length: RELEASE_LIMITS.trustedKeys }, () => fBase.key);
  const keys33 = Array.from({ length: RELEASE_LIMITS.trustedKeys + 1 }, () => fBase.key);
  assert.equal((await verifyRelease(fBase.bytes, fBase.envelope, keys32, 0, fBase.options)).ok, true, `${ctxEdge} 32 trustedKeys ok`);
  assertRefused(await verifyRelease(fBase.bytes, fBase.envelope, keys33, 0, fBase.options), 'KEY_UNTRUSTED', `${ctxEdge} 33 trustedKeys refused`);
  assertRefused(await verifyRelease(fBase.bytes, fBase.envelope, [], 0, fBase.options), 'KEY_UNTRUSTED', `${ctxEdge} 0 trustedKeys refused`);

  // Non-canonical JSON (trailing space) -> MANIFEST_UNSUPPORTED; bad sig scalar (r=0, s=P256_ORDER) & wrong domain -> SIGNATURE_INVALID.
  const nonCanon = encode(`${new TextDecoder().decode(fBase.bytes)} `);
  assertRefused(await verifyRelease(nonCanon, fBase.makeEnvelope(nonCanon), [fBase.key], 0, fBase.options), 'MANIFEST_UNSUPPORTED', `${ctxEdge} non-canonical space`);
  const zeroR = new Uint8Array(64);
  zeroR[63] = 1;
  assertRefused(
    await verifyRelease(fBase.bytes, { ...fBase.envelope, signature: Buffer.from(zeroR).toString('base64url') }, [fBase.key], 0, fBase.options),
    'SIGNATURE_INVALID',
    `${ctxEdge} r=0 sig`,
  );
  const orderS = new Uint8Array(64);
  orderS[31] = 1;
  orderS.set(Buffer.from(P256_ORDER.toString(16).padStart(64, '0'), 'hex'), 32);
  assertRefused(
    await verifyRelease(fBase.bytes, { ...fBase.envelope, signature: Buffer.from(orderS).toString('base64url') }, [fBase.key], 0, fBase.options),
    'SIGNATURE_INVALID',
    `${ctxEdge} s=order sig`,
  );
  assertRefused(
    await verifyRelease(fBase.bytes, fBase.makeEnvelope(fBase.bytes, 'wrong-domain\n'), [fBase.key], 0, fBase.options),
    'SIGNATURE_INVALID',
    `${ctxEdge} wrong domain`,
  );

  // Altered asset bytes -> ASSET_MISMATCH.
  const tamperedAssets = fBase.assets.map((a, idx) => (idx === 0 ? { ...a, bytes: new Uint8Array(a.bytes.map(b => b ^ 1)) } : a));
  assertRefused(
    await verifyRelease(fBase.bytes, fBase.envelope, [fBase.key], 0, { ...fBase.options, assets: tamperedAssets }),
    'ASSET_MISMATCH',
    `${ctxEdge} tampered asset`,
  );

  // createReleaseRegistry sticky fencing across all 5 revocation modes + cloned/proxy proof 0-trap refusal.
  for (const mode of ['expiry', 'generation', 'clock-backward', 'clock-throw', 'abort']) {
    const ctxReg = `seed=0x5e0100fe tag=sec-reg-fence mode=${mode}`;
    const rf = registryFixture();
    const ac = new AbortController();
    let now = 1500;
    let current = true;
    let clockThrows = false;
    const pRes = await verifyRelease(rf.bytes, rf.envelope, [rf.key], 0, {
      ...rf.options,
      signal: ac.signal,
      isCurrent: () => current,
      nowSeconds: () => {
        if (clockThrows) throw new Error('SECRET_CLOCK');
        return now;
      },
    });
    assert.equal(pRes.ok, true, `${ctxReg} verify ok`);
    const loaded = await createReleaseRegistry(pRes.value, rf.registryPath, rf.registryBytes);
    assert.equal(loaded.ok, true, `${ctxReg} registry loaded`);
    assert.equal(loaded.value.releaseEnabled, false, `${ctxReg} releaseEnabled=false`);
    assert.equal(loaded.value.liveValidated, false, `${ctxReg} liveValidated=false`);
    assert.notEqual(loaded.value.network('local-evm'), null, `${ctxReg} live lookup ok`);

    if (mode === 'expiry') now = 2000;
    else if (mode === 'generation') current = false;
    else if (mode === 'clock-backward') now = 1499;
    else if (mode === 'clock-throw') clockThrows = true;
    else ac.abort();

    assert.equal(loaded.value.network('local-evm'), null, `${ctxReg} fenced lookup null`);
    assert.equal(loaded.value.deployment('local-evm', 'escrow-fixture'), null, `${ctxReg} fenced deployment null`);
    // Restoring inputs NEVER unlatches sticky proof failure.
    now = 1500;
    current = true;
    clockThrows = false;
    assert.equal(loaded.value.network('local-evm'), null, `${ctxReg} sticky latch cannot revive`);
    const expectedCode = mode === 'expiry' ? 'MANIFEST_EXPIRED' : mode.startsWith('clock') ? 'UNAVAILABLE' : 'CANCELLED';
    assertRefused(revalidateRelease(pRes.value), expectedCode, `${ctxReg} revalidate latched`);
    assertRefused(await createReleaseRegistry(pRes.value, rf.registryPath, rf.registryBytes), expectedCode, `${ctxReg} createReleaseRegistry latched`);
  }

  // Hostile proxy & cloned proof refused without invoking proxy traps!
  const rfProxy = registryFixture();
  const pProxy = (await verifyRelease(rfProxy.bytes, rfProxy.envelope, [rfProxy.key], 0, rfProxy.options)).value;
  let proxyTouched = 0;
  const trapProxy = new Proxy(pProxy, {
    get() { proxyTouched++; throw new Error('SECRET'); },
    ownKeys() { proxyTouched++; throw new Error('SECRET'); },
  });
  for (const forged of [null, {}, { ...pProxy }, structuredClone(pProxy), trapProxy]) {
    assertRefused(revalidateRelease(forged), 'MANIFEST_UNSUPPORTED', `${ctxEdge} forged proof revalidateRelease`);
    assertRefused(await createReleaseRegistry(forged, rfProxy.registryPath, rfProxy.registryBytes), 'MANIFEST_UNSUPPORTED', `${ctxEdge} forged proof`);
  }
  assert.equal(proxyTouched, 0, `${ctxEdge} zero proxy traps`);
});

test('PBT: verifyReleaseLocator and readUntrustedReleaseLocator enforce CIDv1 codecs/padding, ECDSA malleability normalization, archive binding, and exact limits', async () => {
  const rng = mulberry32(0x5e020001);

  for (let i = 0; i < 16; i++) {
    const ctx = `seed=0x5e020001 tag=sec-locator-roundtrip iter=${i}`;
    const codec = i % 2 === 0 ? 0x55 : 0x70;
    const cid = makeCidV1(rng, codec);
    const withArchiveHash = i % 4 !== 0;
    const f = locatorFixture(
      loc => {
        loc.cid = cid;
        if (!withArchiveHash) loc.archiveSha256 = null;
      },
      m => {
        m.channel = `chan-${i}-café`;
        m.sequence = i + 1;
      },
    );

    const untrusted = readUntrustedReleaseLocator(f.bytes);
    assert.equal(untrusted.ok, true, `${ctx} untrusted ok`);
    assert.deepEqual(untrusted.value, f.locator, `${ctx} untrusted parity`);

    const proofRes = await verifyRelease(f.release.bytes, f.release.envelope, [f.release.key], 0, {
      ...f.release.options,
      channel: f.release.manifest.channel,
    });
    assert.equal(proofRes.ok, true, `${ctx} release verify ok`);
    const proof = proofRes.value;

    // Without archiveBytes: archiveVerified MUST be false.
    const noArch = await verifyReleaseLocator(f.bytes, f.envelope, proof, [f.release.key]);
    assert.equal(noArch.ok, true, `${ctx} verify without archive`);
    assertDeepFrozen(noArch, `${ctx} frozen`);
    assert.equal(noArch.value.archiveVerified, false, `${ctx} archiveVerified=false`);
    assert.equal(noArch.value.releaseEnabled, false, `${ctx} releaseEnabled=false`);
    assert.equal(noArch.value.installationAllowed, false, `${ctx} installationAllowed=false`);
    assert.deepEqual(noArch.value.locator, f.locator, `${ctx} locator parity`);

    // With archiveBytes: succeeds iff archiveSha256 is present & matches; fails ASSET_MISMATCH otherwise.
    const withArch = await verifyReleaseLocator(f.bytes, f.envelope, proof, [f.release.key], { archiveBytes: f.archive });
    if (withArchiveHash) {
      assert.equal(withArch.ok, true, `${ctx} archive verified`);
      assert.equal(withArch.value.archiveVerified, true, `${ctx} archiveVerified=true`);
      const badArch = new Uint8Array(f.archive);
      badArch[0] ^= 1;
      assertRefused(
        await verifyReleaseLocator(f.bytes, f.envelope, proof, [f.release.key], { archiveBytes: badArch }),
        'ASSET_MISMATCH',
        `${ctx} mutated archive`,
      );
    } else {
      assertRefused(withArch, 'ASSET_MISMATCH', `${ctx} archive supplied when archiveSha256 is null`);
    }

    // ECDSA s -> (P256_ORDER - s) normalization yields identical output!
    if (i < 4) {
      const sigBuf = Buffer.from(f.envelope.signature, 'base64url');
      const altS = P256_ORDER - BigInt(`0x${sigBuf.subarray(32).toString('hex')}`);
      sigBuf.set(Buffer.from(altS.toString(16).padStart(64, '0'), 'hex'), 32);
      const altRes = await verifyReleaseLocator(
        f.bytes,
        { ...f.envelope, signature: sigBuf.toString('base64url') },
        proof,
        [f.release.key],
      );
      assert.equal(altRes.ok, true, `${ctx} alternate s ok`);
      assert.deepEqual(altRes.value, noArch.value, `${ctx} alternate s identical output`);
    }
  }

  // CIDv1 profile negative boundaries, manifest binding mismatches, trustedKeys 32 vs 33, locatorBytes 4096 vs 4097, abort/expiry.
  const ctxEdge = 'seed=0x5e0200ff tag=sec-locator-edges';
  const validCid = makeCidV1(rng, 0x55);
  // Flip trailing padding bit in last base32 char (36 bytes = 288 bits -> 58 base32 chars = 290 bits, bottom 2 bits MUST be 0).
  const lastIdx = B32.indexOf(validCid[validCid.length - 1]);
  const nonCanonCid = validCid.slice(0, -1) + B32[lastIdx ^ 1];
  const badCodecCid = makeCidV1(rng, 0x71); // dag-cbor unsupported
  const badVerBytes = new Uint8Array(36);
  badVerBytes.set([2, 0x55, 0x12, 32], 0);
  const badVerCid = `b${encodeBase32Lower(badVerBytes)}`;
  const badHashBytes = new Uint8Array(36);
  badHashBytes.set([1, 0x55, 0x13, 32], 0);
  const badHashCid = `b${encodeBase32Lower(badHashBytes)}`;
  const shortCidBytes = new Uint8Array(35);
  shortCidBytes.set([1, 0x55, 0x12, 31], 0);
  const shortCid = `b${encodeBase32Lower(shortCidBytes)}`;

  for (const [badCid, label] of [
    [nonCanonCid, 'non-canonical-trailing-bits'],
    [badCodecCid, 'unsupported-codec-0x71'],
    [badVerCid, 'cid-version-2'],
    [badHashCid, 'unsupported-multihash-0x13'],
    [shortCid, '31-byte-digest'],
    [validCid.toUpperCase(), 'uppercase'],
    [`z${validCid.slice(1)}`, 'wrong-multibase'],
  ]) {
    const fBad = locatorFixture(loc => { loc.cid = badCid; });
    assertRefused(readUntrustedReleaseLocator(fBad.bytes), 'MANIFEST_UNSUPPORTED', `${ctxEdge} cid=${label}`);
  }

  // Exact RELEASE_LOCATOR_LIMITS.locatorBytes (4096) & trustedKeys (32 vs 33).
  // Canonical locator schema bounds valid payloads well below 4096 bytes; verify 4097-byte refusal on both entry points.
  assert.equal(RELEASE_LOCATOR_LIMITS.locatorBytes, 4096, `${ctxEdge} locatorBytes constant`);
  const overLocBytes = new Uint8Array(RELEASE_LOCATOR_LIMITS.locatorBytes + 1);
  assertRefused(
    readUntrustedReleaseLocator(overLocBytes),
    'MANIFEST_UNSUPPORTED',
    `${ctxEdge} readUntrustedReleaseLocator locatorBytes 4097 refused`,
  );

  const fL = locatorFixture();
  const pL = (await verifyRelease(fL.release.bytes, fL.release.envelope, [fL.release.key], 0, fL.release.options)).value;
  assertRefused(
    await verifyReleaseLocator(overLocBytes, fL.envelope, pL, [fL.release.key]),
    'MANIFEST_UNSUPPORTED',
    `${ctxEdge} verifyReleaseLocator locatorBytes 4097 refused`,
  );
  assert.equal(
    (await verifyReleaseLocator(fL.bytes, fL.envelope, pL, Array.from({ length: RELEASE_LOCATOR_LIMITS.trustedKeys }, () => fL.release.key))).ok,
    true,
    `${ctxEdge} 32 trustedKeys ok`,
  );
  assertRefused(
    await verifyReleaseLocator(fL.bytes, fL.envelope, pL, Array.from({ length: RELEASE_LOCATOR_LIMITS.trustedKeys + 1 }, () => fL.release.key)),
    'KEY_UNTRUSTED',
    `${ctxEdge} 33 trustedKeys refused`,
  );

  // All 5 manifest-binding mismatches -> ASSET_MISMATCH.
  for (const [field, val] of [
    ['manifestSha256', '0'.repeat(64)],
    ['channel', 'wrong-channel'],
    ['sequence', 99],
    ['createdAt', 1001],
    ['expiresAt', 1999],
  ]) {
    const fMis = locatorFixture(loc => { loc[field] = val; });
    const pMis = (await verifyRelease(fMis.release.bytes, fMis.release.envelope, [fMis.release.key], 0, fMis.release.options)).value;
    assertRefused(await verifyReleaseLocator(fMis.bytes, fMis.envelope, pMis, [fMis.release.key]), 'ASSET_MISMATCH', `${ctxEdge} mismatch ${field}`);
  }

  // Isolate release-locator.ts:145 (keyId !== verified.keyId -> KEY_UNTRUSTED even when BOTH keys are in trustedKeys).
  const otherFix = locatorFixture();
  const rawOtherEnv = otherFix.release.makeEnvelope(fL.bytes, 'p2p-offramp/release-locator/v1\n');
  const otherEnv = { keyId: rawOtherEnv.keyId, alg: rawOtherEnv.alg, signature: rawOtherEnv.signature };
  assert.notEqual(otherEnv.keyId, pL.keyId, `${ctxEdge} distinct signing keyId`);
  assertRefused(
    await verifyReleaseLocator(fL.bytes, otherEnv, pL, [fL.release.key, otherFix.release.key]),
    'KEY_UNTRUSTED',
    `${ctxEdge} different trusted keyId than manifest signer refused`,
  );

  // Mutable proof-side expiry (latched on rollback), isCurrent revocation, and AbortSignal cancellation during verifyReleaseLocator.
  let proofNow = 1500;
  const pExp = (await verifyRelease(fL.release.bytes, fL.release.envelope, [fL.release.key], 0, {
    ...fL.release.options,
    nowSeconds: () => proofNow,
  })).value;
  assert.equal((await verifyReleaseLocator(fL.bytes, fL.envelope, pExp, [fL.release.key])).ok, true, `${ctxEdge} live proof ok`);
  proofNow = fL.release.manifest.expiresAt;
  assertRefused(await verifyReleaseLocator(fL.bytes, fL.envelope, pExp, [fL.release.key]), 'MANIFEST_EXPIRED', `${ctxEdge} proof expired`);
  proofNow = 1500;
  assertRefused(await verifyReleaseLocator(fL.bytes, fL.envelope, pExp, [fL.release.key]), 'MANIFEST_EXPIRED', `${ctxEdge} proof expiry stays latched on rollback`);

  let proofCurrent = true;
  const pCur = (await verifyRelease(fL.release.bytes, fL.release.envelope, [fL.release.key], 0, {
    ...fL.release.options,
    isCurrent: () => proofCurrent,
  })).value;
  assert.equal((await verifyReleaseLocator(fL.bytes, fL.envelope, pCur, [fL.release.key])).ok, true, `${ctxEdge} live current proof ok`);
  proofCurrent = false;
  assertRefused(await verifyReleaseLocator(fL.bytes, fL.envelope, pCur, [fL.release.key]), 'CANCELLED', `${ctxEdge} proof isCurrent=false`);
  proofCurrent = true;
  assertRefused(await verifyReleaseLocator(fL.bytes, fL.envelope, pCur, [fL.release.key]), 'CANCELLED', `${ctxEdge} proof isCurrent stays latched`);

  const proofAc = new AbortController();
  const pAb = (await verifyRelease(fL.release.bytes, fL.release.envelope, [fL.release.key], 0, {
    ...fL.release.options,
    signal: proofAc.signal,
  })).value;
  assert.equal((await verifyReleaseLocator(fL.bytes, fL.envelope, pAb, [fL.release.key])).ok, true, `${ctxEdge} live signal proof ok`);
  proofAc.abort();
  assertRefused(await verifyReleaseLocator(fL.bytes, fL.envelope, pAb, [fL.release.key]), 'CANCELLED', `${ctxEdge} proof signal aborted`);

  // Call-side pre-aborted signal & isCurrent()=false -> CANCELLED; cloned proof -> MANIFEST_UNSUPPORTED; wrong domain -> SIGNATURE_INVALID.
  const ac = new AbortController();
  ac.abort();
  assertRefused(await verifyReleaseLocator(fL.bytes, fL.envelope, pL, [fL.release.key], { signal: ac.signal }), 'CANCELLED', `${ctxEdge} aborted`);
  assertRefused(await verifyReleaseLocator(fL.bytes, fL.envelope, pL, [fL.release.key], { isCurrent: () => false }), 'CANCELLED', `${ctxEdge} isCurrent=false`);
  assertRefused(await verifyReleaseLocator(fL.bytes, fL.envelope, { ...pL }, [fL.release.key]), 'MANIFEST_UNSUPPORTED', `${ctxEdge} cloned proof`);
  assertRefused(
    await verifyReleaseLocator(fL.bytes, fL.makeEnvelope(fL.bytes, 'p2p-offramp/release/v1\n'), pL, [fL.release.key]),
    'SIGNATURE_INVALID',
    `${ctxEdge} wrong locator domain`,
  );
});

test('PBT: evaluateGate enforces independent oracle parity, transitive supersession, reviewer independence, clock/abort guards, hostile getters, and exact 128 record limit', async () => {
  const seeds = [0x5e030001, 0x5e030002, 0x5e030003];
  const decisionCounts = { passed: 0, pending: 0, failed: 0 };
  let supersededHits = 0;
  let unsupportedPassedHits = 0;

  const makeCandidate = (rng, reqSpecs) => ({
    format: 'p2p-offramp/acceptance-candidate/v1',
    sourceCommit: randHex(rng, 40),
    specDigests: [{ id: 'spec-1', sha256: randHex(rng, 64) }],
    artifactDigests: [
      { id: 'comp-1', kind: 'compiler', sha256: randHex(rng, 64) },
      { id: 'deps-1', kind: 'dependencies', sha256: randHex(rng, 64) },
      { id: 'rec-1', kind: 'build-recipe', sha256: randHex(rng, 64) },
      { id: 'asset-1', kind: 'asset', sha256: randHex(rng, 64) },
    ],
    contributors: { designers: ['DesignerA'], implementers: ['ImplB'] },
    requirements: reqSpecs,
  });

  const makeRecord = (cand, id, {
    milestone = 'M1',
    reqIds,
    targetOutcomes,
    reviewerId = 'ReviewerIndep',
    reviewerRole = 'independent-reviewer',
    reviewerScope,
    decision = 'passed',
    decidedAt = 1000,
    expiresOnChange = true,
    staleCommit = false,
    supersedes = [],
  }) => {
    const reportDigest = '7'.repeat(64);
    const targetMap = new Map();
    const testCases = [];
    let tcIdx = 0;
    for (const rid of reqIds) {
      const req = cand.requirements.find(r => r.id === rid);
      for (const tgt of req.targets) {
        const outcome = targetOutcomes[`${rid}:${tgt.id}`];
        if (outcome === 'omit') continue;
        targetMap.set(tgt.id, { id: tgt.id, kind: tgt.kind, environment: `env-${tgt.id}` });
        testCases.push({ id: `${id}-tc-${tcIdx++}`, requirementId: rid, targetId: tgt.id, result: outcome, reportDigest });
      }
    }
    if (testCases.length === 0) {
      const r0 = cand.requirements.find(r => r.id === reqIds[0]);
      const t0 = r0.targets[0];
      targetMap.set(t0.id, { id: t0.id, kind: t0.kind, environment: 'env-fallback' });
      testCases.push({ id: `${id}-tc-0`, requirementId: r0.id, targetId: t0.id, result: 'not-run', reportDigest });
    }
    return {
      id,
      milestone,
      requirementIds: reqIds,
      specDigests: cand.specDigests,
      sourceCommit: staleCommit ? '0'.repeat(40) : cand.sourceCommit,
      artifactDigests: cand.artifactDigests,
      testCases,
      targetMatrix: [...targetMap.values()],
      reportDigests: [reportDigest],
      reviewer: { id: reviewerId, role: reviewerRole, scope: reviewerScope ?? reqIds },
      decision,
      decidedAt,
      expiresOnChange,
      supersedes,
    };
  };

  for (const seed of seeds) {
    const rng = mulberry32(seed);
    for (let trial = 0; trial < 30; trial++) {
      const ctx = `seed=0x${seed.toString(16)} tag=sec-gate-oracle trial=${trial}`;
      const mandatory0 = rng() < 0.45;
      const advertised0 = mandatory0 ? rng() < 0.5 : rng() < 0.4;
      const reqs = [
        {
          id: 'req-1',
          milestone: 'M1',
          mandatory: mandatory0,
          advertised: advertised0,
          targets: [{ id: 't-auto', kind: 'automated' }, { id: 't-emu', kind: 'emulated-device' }],
          reviewRole: 'independent-reviewer',
        },
        {
          id: 'req-2',
          milestone: 'M1',
          mandatory: true,
          advertised: false,
          targets: [{ id: 't-auto', kind: 'automated' }],
          reviewRole: 'implementer',
        },
      ];
      const cand = makeCandidate(rng, reqs);
      const now = 2000;

      // Build scenario: clean pass (35%), superseded failure (20%), or fault-injected (45%).
      const modeRoll = rng();
      const trustedIds = new Set();
      let records;
      let expectedDecision;
      let expectedSuperseded = [];
      let expectedFindingCodes;
      let expectedTotals;
      let usedUnsupportedPass = false;

      if (modeRoll < 0.35) {
        const o1 = !mandatory0 && !advertised0 && rng() < 0.65 ? 'unsupported' : 'pass';
        usedUnsupportedPass = o1 === 'unsupported';
        const r1 = makeRecord(cand, 'rec-1', {
          reqIds: ['req-1'],
          targetOutcomes: { 'req-1:t-auto': o1, 'req-1:t-emu': o1 },
          reviewerId: 'IndepReviewer',
          reviewerRole: 'independent-reviewer',
        });
        const r2 = makeRecord(cand, 'rec-2', {
          reqIds: ['req-2'],
          targetOutcomes: { 'req-2:t-auto': 'pass' },
          reviewerId: 'ImplB',
          reviewerRole: 'implementer',
        });
        trustedIds.add('rec-1');
        trustedIds.add('rec-2');
        records = [r1, r2];
        expectedDecision = 'passed';
        expectedFindingCodes = [];
        expectedTotals = usedUnsupportedPass
          ? { requirements: 2, pass: 1, fail: 0, unsupported: 1, 'not-run': 0 }
          : { requirements: 2, pass: 2, fail: 0, unsupported: 0, 'not-run': 0 };
      } else if (modeRoll < 0.55) {
        // Failed rec-old superseded by valid passing rec-new (or untrusted successor which MUST NOT suppress!).
        const successorTrusted = rng() < 0.65;
        const rOld = makeRecord(cand, 'rec-1-old', {
          reqIds: ['req-1'],
          targetOutcomes: { 'req-1:t-auto': 'fail', 'req-1:t-emu': 'pass' },
          decision: 'failed',
          decidedAt: 1000,
        });
        const rNew = makeRecord(cand, 'rec-1-new', {
          reqIds: ['req-1'],
          targetOutcomes: { 'req-1:t-auto': 'pass', 'req-1:t-emu': 'pass' },
          decision: 'passed',
          decidedAt: 1500,
          supersedes: ['rec-1-old'],
        });
        const r2 = makeRecord(cand, 'rec-2', {
          reqIds: ['req-2'],
          targetOutcomes: { 'req-2:t-auto': 'pass' },
          reviewerId: 'ImplB',
          reviewerRole: 'implementer',
        });
        trustedIds.add('rec-2');
        if (successorTrusted) trustedIds.add('rec-1-new');
        records = [rOld, rNew, r2];
        expectedDecision = successorTrusted ? 'passed' : 'failed';
        expectedSuperseded = successorTrusted ? ['rec-1-old'] : [];
        expectedFindingCodes = successorTrusted ? [] : ['EVIDENCE_FAILED', 'REVIEW_SCOPE_MISMATCH', 'TARGET_UNTESTED'];
        expectedTotals = successorTrusted
          ? { requirements: 2, pass: 2, fail: 0, unsupported: 0, 'not-run': 0 }
          : { requirements: 2, pass: 1, fail: 1, unsupported: 0, 'not-run': 0 };
      } else {
        // Fault injection: case-insensitive contributor conflict, stale commit, future decidedAt, fail outcome, or untrusted review.
        const fault = pick(rng, ['contributor-case', 'stale', 'future', 'fail', 'untrusted', 'no-expire']);
        const r1 = makeRecord(cand, 'rec-1', {
          reqIds: ['req-1'],
          targetOutcomes: { 'req-1:t-auto': fault === 'fail' ? 'fail' : 'pass', 'req-1:t-emu': 'pass' },
          reviewerId: fault === 'contributor-case' ? 'designera' : 'IndepReviewer',
          reviewerRole: 'independent-reviewer',
          decision: fault === 'fail' ? 'failed' : 'passed',
          decidedAt: fault === 'future' ? now + 1 : 1000,
          expiresOnChange: fault !== 'no-expire',
          staleCommit: fault === 'stale',
        });
        const r2 = makeRecord(cand, 'rec-2', {
          reqIds: ['req-2'],
          targetOutcomes: { 'req-2:t-auto': 'pass' },
          reviewerId: 'ImplB',
          reviewerRole: 'implementer',
        });
        trustedIds.add('rec-2');
        if (fault !== 'untrusted') trustedIds.add('rec-1');
        records = [r1, r2];
        expectedDecision = fault === 'fail' ? 'failed' : 'pending';
        if (fault === 'fail') {
          expectedFindingCodes = ['EVIDENCE_FAILED', 'TARGET_UNTESTED'];
          expectedTotals = { requirements: 2, pass: 1, fail: 1, unsupported: 0, 'not-run': 0 };
        } else if (fault === 'contributor-case' || fault === 'untrusted') {
          expectedFindingCodes = ['REVIEW_SCOPE_MISMATCH', 'TARGET_UNTESTED'];
          expectedTotals = { requirements: 2, pass: 1, fail: 0, unsupported: 0, 'not-run': 1 };
        } else {
          expectedFindingCodes = ['STALE_EVIDENCE', 'TARGET_UNTESTED'];
          expectedTotals = { requirements: 2, pass: 1, fail: 0, unsupported: 0, 'not-run': 1 };
        }
      }

      const res = await evaluateGate(records, cand, {
        nowSeconds: () => now,
        verifyReview: r => trustedIds.has(r.id),
      });
      assert.equal(res.ok, true, `${ctx} evaluateGate ok`);
      assertDeepFrozen(res, `${ctx} frozen`);
      assert.equal(res.value.scopeOnly, true, `${ctx} scopeOnly`);
      assert.equal(res.value.releaseEnabled, false, `${ctx} releaseEnabled`);
      assert.equal(res.value.promotionAllowed, false, `${ctx} promotionAllowed`);
      assert.equal(res.value.decision, expectedDecision, `${ctx} exact decision`);
      assert.deepEqual(res.value.supersededRecordIds, expectedSuperseded, `${ctx} exact supersededRecordIds`);
      assert.deepEqual(
        [...new Set(res.value.findings.map(f => f.code))].sort(),
        expectedFindingCodes,
        `${ctx} exact finding codes`,
      );
      assert.deepEqual(res.value.totals, expectedTotals, `${ctx} exact totals`);

      decisionCounts[expectedDecision]++;
      if (expectedSuperseded.length > 0) supersededHits++;
      if (usedUnsupportedPass) unsupportedPassedHits++;
    }
  }

  assert.ok(decisionCounts.passed >= 20, `tag=sec-gate-cov passed=${decisionCounts.passed}`);
  assert.ok(decisionCounts.pending >= 15, `tag=sec-gate-cov pending=${decisionCounts.pending}`);
  assert.ok(decisionCounts.failed >= 8, `tag=sec-gate-cov failed=${decisionCounts.failed}`);
  assert.ok(supersededHits >= 5, `tag=sec-gate-cov superseded=${supersededHits}`);
  assert.ok(unsupportedPassedHits >= 3, `tag=sec-gate-cov unsupportedPassed=${unsupportedPassedHits}`);

  // Exact structural/security edge cases: DAG cycle, self-supersede, backward timestamp, 2-hop transitive supersession,
  // incomplete-successor non-suppression, 4-quadrant (mandatory, advertised) unsupported matrix,
  // monotonic clock rollback, mid-flight AbortSignal, hostile getters (0 hits), and 128 vs 129 records cap.
  const ctxEdge = 'seed=0x5e0300ff tag=sec-gate-edges';
  const rngEdge = mulberry32(0x5e0300ff);
  const baseCand = makeCandidate(rngEdge, [
    {
      id: 'req-1',
      milestone: 'M1',
      mandatory: true,
      advertised: true,
      targets: [{ id: 't-1', kind: 'automated' }],
      reviewRole: 'independent-reviewer',
    },
  ]);

  // Supersession cycle, self-supersession, backward decidedAt -> INVALID_INPUT.
  const cycA = makeRecord(baseCand, 'cyc-a', { reqIds: ['req-1'], targetOutcomes: { 'req-1:t-1': 'pass' }, decidedAt: 1000, supersedes: ['cyc-b'] });
  const cycB = makeRecord(baseCand, 'cyc-b', { reqIds: ['req-1'], targetOutcomes: { 'req-1:t-1': 'pass' }, decidedAt: 1000, supersedes: ['cyc-a'] });
  assertRefused(await evaluateGate([cycA, cycB], baseCand, { nowSeconds: () => 2000 }), 'INVALID_INPUT', `${ctxEdge} DAG cycle`);

  const selfSup = makeRecord(baseCand, 'self-1', { reqIds: ['req-1'], targetOutcomes: { 'req-1:t-1': 'pass' }, supersedes: ['self-1'] });
  assertRefused(await evaluateGate([selfSup], baseCand, { nowSeconds: () => 2000 }), 'INVALID_INPUT', `${ctxEdge} self-supersede`);

  const backOld = makeRecord(baseCand, 'b-old', { reqIds: ['req-1'], targetOutcomes: { 'req-1:t-1': 'pass' }, decidedAt: 1500 });
  const backNew = makeRecord(baseCand, 'b-new', { reqIds: ['req-1'], targetOutcomes: { 'req-1:t-1': 'pass' }, decidedAt: 1000, supersedes: ['b-old'] });
  assertRefused(await evaluateGate([backOld, backNew], baseCand, { nowSeconds: () => 2000 }), 'INVALID_INPUT', `${ctxEdge} backward decidedAt`);

  // 2-hop transitive supersession chain (r3 -> r2 -> r1): trusted full passing r3 suppresses BOTH r1 and r2; untrusted r3 suppresses neither.
  const chainR1 = makeRecord(baseCand, 'r1', { reqIds: ['req-1'], targetOutcomes: { 'req-1:t-1': 'fail' }, decision: 'failed', decidedAt: 1000 });
  const chainR2 = makeRecord(baseCand, 'r2', { reqIds: ['req-1'], targetOutcomes: { 'req-1:t-1': 'fail' }, decision: 'failed', decidedAt: 1200, supersedes: ['r1'] });
  const chainR3 = makeRecord(baseCand, 'r3', { reqIds: ['req-1'], targetOutcomes: { 'req-1:t-1': 'pass' }, decision: 'passed', decidedAt: 1500, supersedes: ['r2'] });
  const chainPass = await evaluateGate([chainR1, chainR2, chainR3], baseCand, { nowSeconds: () => 2000, verifyReview: r => r.id === 'r3' });
  assert.equal(chainPass.ok, true, `${ctxEdge} 2-hop chain evaluates`);
  assert.equal(chainPass.value.decision, 'passed', `${ctxEdge} 2-hop chain passes`);
  assert.deepEqual(chainPass.value.supersededRecordIds, ['r1', 'r2'], `${ctxEdge} 2-hop chain suppresses both r1 and r2`);
  assert.deepEqual(chainPass.value.findings, [], `${ctxEdge} 2-hop chain zero findings`);
  const chainUntrusted = await evaluateGate([chainR1, chainR2, chainR3], baseCand, { nowSeconds: () => 2000, verifyReview: () => false });
  assert.equal(chainUntrusted.ok, true, `${ctxEdge} untrusted 2-hop evaluates`);
  assert.equal(chainUntrusted.value.decision, 'failed', `${ctxEdge} untrusted 2-hop fails`);
  assert.deepEqual(chainUntrusted.value.supersededRecordIds, [], `${ctxEdge} untrusted 2-hop suppresses nothing`);

  // Negative supersession: incomplete trusted passing successor (item.full === false, omitting t-emu) MUST NOT suppress prior failed record!
  const twoTargetCand = makeCandidate(rngEdge, [
    {
      id: 'req-1',
      milestone: 'M1',
      mandatory: true,
      advertised: false,
      targets: [{ id: 't-auto', kind: 'automated' }, { id: 't-emu', kind: 'emulated-device' }],
      reviewRole: 'independent-reviewer',
    },
  ]);
  const incOld = makeRecord(twoTargetCand, 'inc-old', {
    reqIds: ['req-1'],
    targetOutcomes: { 'req-1:t-auto': 'fail', 'req-1:t-emu': 'pass' },
    decision: 'failed',
    decidedAt: 1000,
  });
  const incNew = makeRecord(twoTargetCand, 'inc-new', {
    reqIds: ['req-1'],
    targetOutcomes: { 'req-1:t-auto': 'pass', 'req-1:t-emu': 'omit' },
    decision: 'passed',
    decidedAt: 1500,
    supersedes: ['inc-old'],
  });
  const incRes = await evaluateGate([incOld, incNew], twoTargetCand, { nowSeconds: () => 2000, verifyReview: r => r.id === 'inc-new' });
  assert.equal(incRes.ok, true, `${ctxEdge} incomplete successor evaluates`);
  assert.equal(incRes.value.decision, 'failed', `${ctxEdge} incomplete successor does not hide failure`);
  assert.deepEqual(incRes.value.supersededRecordIds, [], `${ctxEdge} incomplete successor suppresses nothing`);

  // Full 4-quadrant (mandatory, advertised) matrix for 'unsupported': only (false, false) passes!
  for (const [mandatory, advertised] of [[true, true], [true, false], [false, true], [false, false]]) {
    const qCand = makeCandidate(rngEdge, [
      {
        id: 'req-1',
        milestone: 'M1',
        mandatory,
        advertised,
        targets: [{ id: 't-1', kind: 'automated' }],
        reviewRole: 'independent-reviewer',
      },
    ]);
    const qRec = makeRecord(qCand, 'u-1', { reqIds: ['req-1'], targetOutcomes: { 'req-1:t-1': 'unsupported' } });
    const qRes = await evaluateGate([qRec], qCand, { nowSeconds: () => 2000, verifyReview: () => true });
    assert.equal(qRes.ok, true, `${ctxEdge} unsupported (${mandatory},${advertised}) evaluates`);
    if (!mandatory && !advertised) {
      assert.equal(qRes.value.decision, 'passed', `${ctxEdge} unsupported (false,false) passes`);
      assert.deepEqual(qRes.value.findings, [], `${ctxEdge} unsupported (false,false) zero findings`);
      assert.deepEqual(qRes.value.totals, { requirements: 1, pass: 0, fail: 0, unsupported: 1, 'not-run': 0 }, `${ctxEdge} unsupported (false,false) totals`);
    } else {
      assert.equal(qRes.value.decision, 'pending', `${ctxEdge} unsupported (${mandatory},${advertised}) stays pending`);
      assert.equal(qRes.value.findings.some(f => f.code === 'TARGET_UNTESTED'), true, `${ctxEdge} unsupported (${mandatory},${advertised}) TARGET_UNTESTED`);
      assert.deepEqual(qRes.value.totals, { requirements: 1, pass: 0, fail: 0, unsupported: 0, 'not-run': 1 }, `${ctxEdge} unsupported (${mandatory},${advertised}) totals`);
    }
  }

  // Monotonic clock rollback & throwing clock -> UNAVAILABLE.
  const validRec = makeRecord(baseCand, 'ok-1', { reqIds: ['req-1'], targetOutcomes: { 'req-1:t-1': 'pass' } });
  let clkCalls = 0;
  assertRefused(
    await evaluateGate([validRec], baseCand, {
      nowSeconds: () => (++clkCalls === 1 ? 2000 : 1999),
      verifyReview: () => true,
    }),
    'UNAVAILABLE',
    `${ctxEdge} clock rollback`,
  );
  assertRefused(
    await evaluateGate([validRec], baseCand, { nowSeconds: () => { throw new Error('SECRET_CLK'); } }),
    'UNAVAILABLE',
    `${ctxEdge} throwing clock`,
  );

  // Pre-aborted and mid-flight async verifyReview AbortSignal -> CANCELLED!
  const preAc = new AbortController();
  preAc.abort();
  assertRefused(await evaluateGate([validRec], baseCand, { nowSeconds: () => 2000, signal: preAc.signal }), 'CANCELLED', `${ctxEdge} pre-aborted`);

  const midAc = new AbortController();
  let enteredReview;
  const reviewStarted = new Promise(r => { enteredReview = r; });
  const midPending = evaluateGate([validRec], baseCand, {
    nowSeconds: () => 2000,
    signal: midAc.signal,
    verifyReview: async () => {
      enteredReview();
      return await new Promise(() => {}); // stays pending until signal aborts
    },
  });
  await reviewStarted;
  midAc.abort();
  assertRefused(await midPending, 'CANCELLED', `${ctxEdge} mid-flight abort`);

  // Hostile getters on candidate & record trigger 0 invocations!
  let gateGetterHits = 0;
  const getterCand = { ...baseCand };
  Object.defineProperty(getterCand, 'sourceCommit', {
    enumerable: true,
    get() {
      gateGetterHits++;
      return baseCand.sourceCommit;
    },
  });
  assertRefused(await evaluateGate([validRec], getterCand, { nowSeconds: () => 2000 }), 'INVALID_INPUT', `${ctxEdge} getter candidate`);
  const getterRec = { ...validRec };
  Object.defineProperty(getterRec, 'decision', {
    enumerable: true,
    get() {
      gateGetterHits++;
      return 'passed';
    },
  });
  assertRefused(await evaluateGate([getterRec], baseCand, { nowSeconds: () => 2000 }), 'INVALID_INPUT', `${ctxEdge} getter record`);
  assert.equal(gateGetterHits, 0, `${ctxEdge} zero getter invocations`);

  // Exact ACCEPTANCE_LIMITS.records (128 ok vs 129 LIMIT_EXCEEDED).
  const recs128 = Array.from({ length: ACCEPTANCE_LIMITS.records }, (_, i) =>
    makeRecord(baseCand, `cap-${i}`, { reqIds: ['req-1'], targetOutcomes: { 'req-1:t-1': 'pass' } }),
  );
  const recs129 = [...recs128, makeRecord(baseCand, 'cap-128', { reqIds: ['req-1'], targetOutcomes: { 'req-1:t-1': 'pass' } })];
  const res128 = await evaluateGate(recs128, baseCand, { nowSeconds: () => 2000, verifyReview: () => true });
  assert.equal(res128.ok, true, `${ctxEdge} 128 records ok`);
  assert.equal(res128.value.decision, 'passed', `${ctxEdge} 128 records passed`);
  assertRefused(await evaluateGate(recs129, baseCand, { nowSeconds: () => 2000, verifyReview: () => true }), 'LIMIT_EXCEEDED', `${ctxEdge} 129 records refused`);
});
