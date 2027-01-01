import test from 'node:test';
import assert from 'node:assert/strict';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { ANNOUNCEMENT_TOPIC0, decodeAnnouncement, parseMetadataHex } from '../index.ts';
import { compressedPoint, derivePublic, parseRecipientUri, publicFromDigest, publicOf, scalarOf } from '../src/math.ts';
import { FIELD_PRIME, LOCAL_PROFILE_IDS, SCALAR_ORDER } from '../src/profiles.ts';
import { codeOf } from '../src/shared.ts';

const SEED = 0x57ea1741;
const MAX_U256 = (1n << 256n) - 1n;

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  };
}

function bytesToBigInt(bytes) {
  let out = 0n;
  for (let i = 0; i < bytes.length; i++) {
    out = (out << 8n) | BigInt(bytes[i]);
  }
  return out;
}

function bigIntToBytes32(value) {
  const out = new Uint8Array(32);
  let v = value;
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function randomScalarBytes(next) {
  while (true) {
    const buf = new Uint8Array(32);
    for (let i = 0; i < 32; i++) buf[i] = Math.floor(next() * 256);
    const n = bytesToBigInt(buf);
    if (n > 0n && n < SCALAR_ORDER) return buf;
    buf.fill(0);
  }
}

function addressFromPrivateKey(privBytes) {
  const uncompressed = secp256k1.getPublicKey(privBytes, false);
  const hash = keccak_256(uncompressed.subarray(1));
  try {
    return '0x' + bytesToHex(hash.subarray(12));
  } finally {
    uncompressed.fill(0);
    hash.fill(0);
  }
}

function randomHexBytes(next, count) {
  let out = '';
  for (let i = 0; i < count; i++) out += Math.floor(next() * 256).toString(16).padStart(2, '0');
  return out;
}

function randomNonZeroAddress(next) {
  while (true) {
    const hex = randomHexBytes(next, 20);
    if (!/^0{40}$/.test(hex)) return '0x' + hex;
  }
}

function encodeAnnouncementData(ephemeralPublicKeyHex, metadataHex) {
  const metaLen = metadataHex.length / 2;
  const paddedMetaLen = Math.ceil(metaLen / 32) * 32;
  const totalBytes = 192 + paddedMetaLen;
  const buf = new Uint8Array(totalBytes);
  const writeWord = (offset, value) => {
    const hex = value.toString(16).padStart(64, '0');
    for (let i = 0; i < 32; i++) buf[offset + i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  };
  writeWord(0, 64n);
  writeWord(32, 160n);
  writeWord(64, 33n);
  for (let i = 0; i < 33; i++) buf[96 + i] = parseInt(ephemeralPublicKeyHex.slice(i * 2, i * 2 + 2), 16);
  writeWord(160, BigInt(metaLen));
  for (let i = 0; i < metaLen; i++) buf[192 + i] = parseInt(metadataHex.slice(i * 2, i * 2 + 2), 16);
  return buf;
}

function padTopicAddress(addr) {
  return '0x' + '0'.repeat(24) + addr.slice(2);
}

test('stealth PBT: independent ECDH oracle, sender/recipient symmetry, profile divergence, unlinkability, and curve/URI boundaries', () => {
  const next = mulberry32(SEED);

  // Pinned curve edge scalars (1n, SCALAR_ORDER - 1n) + 25 seeded key triples
  const scalarTriples = [
    [1n, 2n, 1n],
    [SCALAR_ORDER - 1n, SCALAR_ORDER - 2n, SCALAR_ORDER - 1n],
    [1n, SCALAR_ORDER - 1n, 2n],
    [SCALAR_ORDER - 1n, 1n, SCALAR_ORDER - 2n],
  ];
  for (let i = 0; i < 25; i++) {
    scalarTriples.push(null);
  }

  for (let i = 0; i < scalarTriples.length; i++) {
    let spendPriv, viewPriv, ephPriv, ephPriv2, wrongViewPriv;
    try {
      const triple = scalarTriples[i];
      if (triple) {
        spendPriv = bigIntToBytes32(triple[0]);
        viewPriv = bigIntToBytes32(triple[1]);
        ephPriv = bigIntToBytes32(triple[2]);
      } else {
        spendPriv = randomScalarBytes(next);
        viewPriv = randomScalarBytes(next);
        ephPriv = randomScalarBytes(next);
        while (bytesEqual(spendPriv, viewPriv)) {
          viewPriv.fill(0);
          viewPriv = randomScalarBytes(next);
        }
      }
      ephPriv2 = randomScalarBytes(next);
      while (bytesEqual(ephPriv2, ephPriv)) {
        ephPriv2.fill(0);
        ephPriv2 = randomScalarBytes(next);
      }
      wrongViewPriv = randomScalarBytes(next);
      while (bytesEqual(wrongViewPriv, viewPriv)) {
        wrongViewPriv.fill(0);
        wrongViewPriv = randomScalarBytes(next);
      }

      const spendPub = publicOf(spendPriv);
      const viewPub = publicOf(viewPriv);
      const ephPub = publicOf(ephPriv);
      const viewPubBytes = hexToBytes(viewPub);
      const byProfile = new Map();

      try {
        for (const profile of LOCAL_PROFILE_IDS) {
          const tag = `seed=${SEED} case=${i} profile=${profile}`;
          let sender, recipient, altEph, wrongView, sharedRaw, expectedPreimage, oracleDigest, stealthPriv;
          try {
            sender = derivePublic(profile, ephPriv, viewPub, spendPub);
            recipient = derivePublic(profile, viewPriv, ephPub, spendPub);
            altEph = derivePublic(profile, ephPriv2, viewPub, spendPub);
            wrongView = derivePublic(profile, wrongViewPriv, ephPub, spendPub);

            const isCompressed = profile === 'local-scopelift-ecdh33-comparison-v1';
            sharedRaw = secp256k1.getSharedSecret(ephPriv, viewPubBytes, isCompressed);
            expectedPreimage = isCompressed ? sharedRaw.slice() : sharedRaw.slice(1);
            oracleDigest = keccak_256(expectedPreimage);

            // Independent ECDH preimage, Keccak-256 digest, and view-tag verification
            const expectedLen = isCompressed ? 33 : 64;
            assert.equal(sender.preimage.byteLength, expectedLen, `${tag}: sender preimage len`);
            assert.equal(recipient.preimage.byteLength, expectedLen, `${tag}: recipient preimage len`);
            assert.equal(bytesEqual(sender.preimage, expectedPreimage), true, `${tag}: sender preimage matches independent ECDH`);
            assert.equal(bytesEqual(recipient.preimage, expectedPreimage), true, `${tag}: recipient preimage matches independent ECDH`);
            assert.equal(bytesEqual(sender.digest, oracleDigest), true, `${tag}: sender digest matches keccak256(ECDH)`);
            assert.equal(bytesEqual(recipient.digest, oracleDigest), true, `${tag}: recipient digest matches keccak256(ECDH)`);

            const expectedViewTag = oracleDigest[0].toString(16).padStart(2, '0');
            assert.equal(sender.viewTagHex, expectedViewTag, `${tag}: sender viewTag === digest[0]`);
            assert.equal(recipient.viewTagHex, expectedViewTag, `${tag}: recipient viewTag === digest[0]`);
            assert.equal(sender.address, recipient.address, `${tag}: sender/recipient stealth address symmetry`);

            // Algebraic stealth private-key inverse using INDEPENDENT oracleDigest (not SUT digest)
            const stealthScalar = (bytesToBigInt(spendPriv) + bytesToBigInt(oracleDigest)) % SCALAR_ORDER;
            assert.notEqual(stealthScalar, 0n, `${tag}: non-zero stealth scalar`);
            stealthPriv = bigIntToBytes32(stealthScalar);
            assert.equal(addressFromPrivateKey(stealthPriv), recipient.address, `${tag}: private key inverse matches stealth address`);

            // Unlinkability & wrong-key rejection
            assert.equal(bytesEqual(altEph.digest, oracleDigest), false, `${tag}: distinct ephemeral key changes digest`);
            assert.notEqual(altEph.address, sender.address, `${tag}: distinct ephemeral key produces unlinkable address`);
            assert.equal(bytesEqual(wrongView.digest, oracleDigest), false, `${tag}: wrong viewing key changes digest`);
            assert.notEqual(wrongView.address, recipient.address, `${tag}: wrong viewing key fails address match`);

            byProfile.set(profile, { address: sender.address, digestHex: bytesToHex(oracleDigest) });
          } finally {
            sharedRaw?.fill(0);
            expectedPreimage?.fill(0);
            oracleDigest?.fill(0);
            stealthPriv?.fill(0);
            sender?.preimage.fill(0);
            sender?.digest.fill(0);
            recipient?.preimage.fill(0);
            recipient?.digest.fill(0);
            altEph?.preimage.fill(0);
            altEph?.digest.fill(0);
            wrongView?.preimage.fill(0);
            wrongView?.digest.fill(0);
          }
        }
      } finally {
        viewPubBytes.fill(0);
      }

      // The two scheme-1 profiles (64-byte x||y vs 33-byte compressed) MUST diverge
      const p1 = byProfile.get('local-erc5564-reference-xy64-v1');
      const p2 = byProfile.get('local-scopelift-ecdh33-comparison-v1');
      assert.notEqual(p1.digestHex, p2.digestHex, `seed=${SEED} case=${i}: profiles must diverge on digest`);
      assert.notEqual(p1.address, p2.address, `seed=${SEED} case=${i}: profiles must diverge on address`);

      // Recipient URI roundtrip + identical spend/view refusal
      const uriTag = `seed=${SEED} case=${i} uri`;
      const uri = `st:eth:0x${spendPub}${viewPub}`;
      const parsed = parseRecipientUri(uri);
      assert.equal(Object.isFrozen(parsed), true, `${uriTag}: frozen`);
      assert.equal(parsed.spendingPublicKeyHex, spendPub, `${uriTag}: spendPub`);
      assert.equal(parsed.viewingPublicKeyHex, viewPub, `${uriTag}: viewPub`);
      assert.equal(parsed.uri, uri, `${uriTag}: canonical uri`);
      assert.throws(
        () => parseRecipientUri(`st:eth:0x${spendPub}${spendPub}`),
        err => codeOf(err) === 'KEY_PURPOSE_CONFLICT',
        `${uriTag}: identical spend/view keys must fail with KEY_PURPOSE_CONFLICT`,
      );
    } finally {
      spendPriv?.fill(0);
      viewPriv?.fill(0);
      ephPriv?.fill(0);
      ephPriv2?.fill(0);
      wrongViewPriv?.fill(0);
    }
  }

  // Negative curve, hash-scalar, point-at-infinity, and URI boundary refusals
  for (const [label, val] of [['zero', 0n], ['order', SCALAR_ORDER], ['max-u256', MAX_U256]]) {
    const buf = bigIntToBytes32(val);
    try {
      assert.throws(() => scalarOf(buf), err => codeOf(err) === 'INVALID_SCALAR', `seed=${SEED} scalar=${label}: INVALID_SCALAR`);
    } finally {
      buf.fill(0);
    }
  }

  const basePriv = bigIntToBytes32(1n);
  let uncompressed, negDigest;
  try {
    const basePub = publicOf(basePriv);
    uncompressed = secp256k1.getPublicKey(basePriv, false);
    assert.throws(() => compressedPoint(bytesToHex(uncompressed)), err => codeOf(err) === 'INVALID_INPUT', `seed=${SEED}: 65-byte uncompressed INVALID_INPUT`);
    assert.throws(() => compressedPoint('04' + basePub.slice(2)), err => codeOf(err) === 'INVALID_POINT', `seed=${SEED}: 33-byte 04-prefix INVALID_POINT`);
    assert.throws(() => compressedPoint('02' + FIELD_PRIME.toString(16).padStart(64, '0')), err => codeOf(err) === 'INVALID_POINT', `seed=${SEED}: x=p INVALID_POINT`);
    // x = 5 has no y on y^2 = x^3 + 7 (mod p) since 5^3 + 7 = 132 is a quadratic non-residue mod p
    assert.throws(() => compressedPoint('02' + '0'.repeat(63) + '5'), err => codeOf(err) === 'INVALID_POINT', `seed=${SEED}: off-curve x=5 INVALID_POINT`);

    for (const [label, badDigestVal] of [['digest-0', 0n], ['digest-n', SCALAR_ORDER]]) {
      const badDigest = bigIntToBytes32(badDigestVal);
      try {
        assert.throws(() => publicFromDigest(basePub, badDigest), err => codeOf(err) === 'HASH_SCALAR_EXCEPTION', `seed=${SEED} ${label}: HASH_SCALAR_EXCEPTION`);
      } finally {
        badDigest.fill(0);
      }
    }

    // spend = 1, digest = SCALAR_ORDER - 1 => (spend + digest) * G = O (POINT_INFINITY)
    negDigest = bigIntToBytes32(SCALAR_ORDER - 1n);
    assert.throws(() => publicFromDigest(basePub, negDigest), err => codeOf(err) === 'POINT_INFINITY', `seed=${SEED}: spend+digest=n POINT_INFINITY`);

    // Single-key URI and malformed URI refusals
    assert.throws(() => parseRecipientUri(`st:eth:0x${basePub}`), err => codeOf(err) === 'SINGLE_KEY_UNSUPPORTED', `seed=${SEED}: single-key URI`);
    assert.throws(() => parseRecipientUri(`eth:0x${basePub}${basePub}`), err => codeOf(err) === 'INVALID_INPUT', `seed=${SEED}: wrong prefix URI`);
  } finally {
    basePriv.fill(0);
    uncompressed?.fill(0);
    negDigest?.fill(0);
  }
});

test('stealth PBT: decodeAnnouncement ABI roundtrip, strict zero-padding, authority flags, and negative ABI boundaries', () => {
  const next = mulberry32(SEED ^ 0x66666666);
  const pinnedLengths = [1, 2, 31, 32, 33, 63, 64, 65, 255, 256];
  const lengths = [...pinnedLengths, ...Array.from({ length: 60 }, () => 1 + Math.floor(next() * 256))];

  for (let i = 0; i < lengths.length; i++) {
    const metaLen = lengths[i];
    const profileId = LOCAL_PROFILE_IDS[i % LOCAL_PROFILE_IDS.length];
    const tag = `seed=${SEED} abi-case=${i} metaLen=${metaLen} profile=${profileId}`;

    let ephPriv;
    let ephPub;
    try {
      ephPriv = randomScalarBytes(next);
      ephPub = publicOf(ephPriv);
    } finally {
      ephPriv?.fill(0);
    }

    const announcer = randomNonZeroAddress(next);
    const stealthAddr = randomNonZeroAddress(next);
    const caller = randomNonZeroAddress(next);
    const metaHex = randomHexBytes(next, metaLen);
    const dataBytes = encodeAnnouncementData(ephPub, metaHex);
    const validLog = {
      address: announcer,
      topics: [
        ANNOUNCEMENT_TOPIC0,
        '0x' + '0'.repeat(63) + '1',
        padTopicAddress(stealthAddr),
        padTopicAddress(caller),
      ],
      data: '0x' + bytesToHex(dataBytes),
    };

    const decoded = decodeAnnouncement({
      profileId,
      context: { kind: 'offline-fixture', id: 'pbt-ctx' },
      expectedAnnouncer: announcer,
      log: validLog,
    });
    assert.equal(decoded.ok, true, `${tag}: decodeAnnouncement ok`);
    assert.equal(Object.isFrozen(decoded.value), true, `${tag}: frozen`);
    assert.equal(decoded.value.diagnosticOnly, true, `${tag}: diagnosticOnly`);
    assert.equal(decoded.value.economicAuthority, false, `${tag}: economicAuthority`);
    assert.equal(decoded.value.announcer, announcer, `${tag}: announcer`);
    assert.equal(decoded.value.stealthAddress, stealthAddr, `${tag}: stealthAddress`);
    assert.equal(decoded.value.caller, caller, `${tag}: caller`);
    assert.equal(decoded.value.ephemeralPublicKeyHex, ephPub, `${tag}: ephPub`);
    assert.equal(decoded.value.metadataHex, metaHex, `${tag}: metadataHex`);
    assert.equal(decoded.value.schemeId, 1, `${tag}: schemeId`);

    // parseMetadataHex roundtrip + authority/frozen invariants
    const meta = parseMetadataHex(metaHex);
    assert.equal(meta.ok, true, `${tag}: parseMetadataHex ok`);
    assert.equal(Object.isFrozen(meta.value), true, `${tag}: parseMetadataHex frozen`);
    assert.equal(meta.value.diagnosticOnly, true, `${tag}: parseMetadataHex diagnosticOnly`);
    assert.equal(meta.value.economicAuthority, false, `${tag}: parseMetadataHex economicAuthority`);
    assert.equal(meta.value.metadataHex, metaHex, `${tag}: parseMetadataHex metadataHex`);
    assert.equal(meta.value.viewTagHex, metaHex.slice(0, 2), `${tag}: parseMetadataHex viewTagHex`);
    assert.equal(meta.value.opaqueSuffixHex, metaHex.slice(2), `${tag}: parseMetadataHex opaqueSuffixHex`);

    // Non-zero byte in ephemeral pubkey padding (first byte 129 AND last byte 159) -> INVALID_INPUT
    for (const padIdx of [129, 159]) {
      const dirtyPad = new Uint8Array(dataBytes);
      dirtyPad[padIdx] = 1;
      const dirtyRes = decodeAnnouncement({
        profileId,
        context: { kind: 'offline-fixture', id: 'pbt-ctx' },
        expectedAnnouncer: announcer,
        log: { ...validLog, data: '0x' + bytesToHex(dirtyPad) },
      });
      assert.equal(dirtyRes.ok, false, `${tag}: dirty ephPub pad[${padIdx}] fails`);
      assert.equal(dirtyRes.error.code, 'INVALID_INPUT', `${tag}: dirty ephPub pad[${padIdx}] INVALID_INPUT`);
    }

    // Non-zero byte in trailing metadata padding (first AND final padding byte) -> INVALID_INPUT
    const paddedMeta = Math.ceil(metaLen / 32) * 32;
    if (paddedMeta > metaLen) {
      for (const tailIdx of [192 + metaLen, 192 + paddedMeta - 1]) {
        const dirtyTail = new Uint8Array(dataBytes);
        dirtyTail[tailIdx] = 0xff;
        const tailRes = decodeAnnouncement({
          profileId,
          context: { kind: 'offline-fixture', id: 'pbt-ctx' },
          expectedAnnouncer: announcer,
          log: { ...validLog, data: '0x' + bytesToHex(dirtyTail) },
        });
        assert.equal(tailRes.ok, false, `${tag}: dirty tail pad[${tailIdx}] fails`);
        assert.equal(tailRes.error.code, 'INVALID_INPUT', `${tag}: dirty tail pad[${tailIdx}] INVALID_INPUT`);
      }
    }

    // Negative ABI boundaries (announcer, topic0, scheme, topic address padding, metaLen 0 / 257, off-curve ephPub)
    if (i < 5) {
      const otherAnnouncer = announcer.endsWith('1') ? announcer.slice(0, -1) + '2' : announcer.slice(0, -1) + '1';
      const wrongAnn = decodeAnnouncement({ profileId, context: { kind: 'offline-fixture', id: 'pbt-ctx' }, expectedAnnouncer: otherAnnouncer, log: validLog });
      assert.equal(wrongAnn.ok, false, `${tag}: wrong announcer fails`);
      assert.equal(wrongAnn.error.code, 'INTEGRITY_FAILURE', `${tag}: wrong announcer INTEGRITY_FAILURE`);

      const wrongTopic0 = decodeAnnouncement({
        profileId, context: { kind: 'offline-fixture', id: 'pbt-ctx' }, expectedAnnouncer: announcer,
        log: { ...validLog, topics: ['0x' + '1'.repeat(64), validLog.topics[1], validLog.topics[2], validLog.topics[3]] },
      });
      assert.equal(wrongTopic0.ok, false, `${tag}: wrong topic0 fails`);
      assert.equal(wrongTopic0.error.code, 'INVALID_INPUT', `${tag}: wrong topic0 INVALID_INPUT`);

      const wrongScheme = decodeAnnouncement({
        profileId, context: { kind: 'offline-fixture', id: 'pbt-ctx' }, expectedAnnouncer: announcer,
        log: { ...validLog, topics: [validLog.topics[0], '0x' + '0'.repeat(63) + '2', validLog.topics[2], validLog.topics[3]] },
      });
      assert.equal(wrongScheme.ok, false, `${tag}: wrong scheme fails`);
      assert.equal(wrongScheme.error.code, 'UNSUPPORTED_SCHEME', `${tag}: wrong scheme UNSUPPORTED_SCHEME`);

      for (const topicIdx of [2, 3]) {
        const topics = [...validLog.topics];
        topics[topicIdx] = '0x01' + topics[topicIdx].slice(4);
        const dirtyTopic = decodeAnnouncement({ profileId, context: { kind: 'offline-fixture', id: 'pbt-ctx' }, expectedAnnouncer: announcer, log: { ...validLog, topics } });
        assert.equal(dirtyTopic.ok, false, `${tag}: dirty topic[${topicIdx}] upper bytes fails`);
        assert.equal(dirtyTopic.error.code, 'INVALID_INPUT', `${tag}: dirty topic[${topicIdx}] INVALID_INPUT`);
      }

      // Off-curve ephemeral pubkey in data -> INVALID_POINT
      const offCurve = new Uint8Array(dataBytes);
      offCurve.fill(0, 96, 129);
      offCurve[96] = 0x02;
      offCurve[128] = 0x05;
      const offCurveRes = decodeAnnouncement({
        profileId, context: { kind: 'offline-fixture', id: 'pbt-ctx' }, expectedAnnouncer: announcer,
        log: { ...validLog, data: '0x' + bytesToHex(offCurve) },
      });
      assert.equal(offCurveRes.ok, false, `${tag}: off-curve ephPub fails`);
      assert.equal(offCurveRes.error.code, 'INVALID_POINT', `${tag}: off-curve ephPub INVALID_POINT`);
    }
  }

  // metaLen = 0 and metaLen = 257 boundaries
  let boundPriv, boundPub;
  try {
    boundPriv = bigIntToBytes32(7n);
    boundPub = publicOf(boundPriv);
  } finally {
    boundPriv?.fill(0);
  }
  const announcer = '0x1111111111111111111111111111111111111111';
  const baseTopics = [ANNOUNCEMENT_TOPIC0, '0x' + '0'.repeat(63) + '1', padTopicAddress(announcer), padTopicAddress(announcer)];
  for (const [label, len] of [['metaLen-0', 0], ['metaLen-257', 257]]) {
    const buf = encodeAnnouncementData(boundPub, 'aa'.repeat(len));
    // For len=0, pad total to minimum 224 bytes so length word check is hit; for len=257 buf is 480 bytes (>448 max)
    const finalBuf = len === 0 ? new Uint8Array(224) : buf;
    if (len === 0) finalBuf.set(buf);
    const res = decodeAnnouncement({
      profileId: LOCAL_PROFILE_IDS[0],
      context: { kind: 'offline-fixture', id: 'pbt-ctx' },
      expectedAnnouncer: announcer,
      log: { address: announcer, topics: baseTopics, data: '0x' + bytesToHex(finalBuf) },
    });
    assert.equal(res.ok, false, `seed=${SEED} ${label}: fails`);
    assert.equal(res.error.code, 'INVALID_INPUT', `seed=${SEED} ${label}: INVALID_INPUT`);
  }

  for (const [label, badMeta] of [['empty', ''], ['257-bytes', 'aa'.repeat(257)], ['odd-len', 'abc'], ['uppercase', 'AA'], ['0x-prefixed', '0xaa']]) {
    const res = parseMetadataHex(badMeta);
    assert.equal(res.ok, false, `seed=${SEED} parseMetadataHex ${label}: fails`);
    assert.equal(res.error.code, 'INVALID_INPUT', `seed=${SEED} parseMetadataHex ${label}: INVALID_INPUT`);
  }
});
