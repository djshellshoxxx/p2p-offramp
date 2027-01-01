import test from 'node:test';
import assert from 'node:assert/strict';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { ANNOUNCEMENT_TOPIC0, decodeAnnouncement, parseMetadataHex } from '../index.ts';
import { derivePublic, parseRecipientUri, publicOf } from '../src/math.ts';
import { LOCAL_PROFILE_IDS, SCALAR_ORDER } from '../src/profiles.ts';
import { codeOf } from '../src/shared.ts';

function createPrng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomBytes(next, length) {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = Math.floor(next() * 256);
  return out;
}

function randomScalarBytes(next) {
  for (;;) {
    const candidate = randomBytes(next, 32);
    if (secp256k1.utils.isValidSecretKey(candidate)) return candidate;
  }
}

function bytesToBigInt(bytes) {
  return BigInt('0x' + Buffer.from(bytes).toString('hex'));
}

function bigIntToBytes32(n) {
  const hex = n.toString(16).padStart(64, '0');
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}

function evmAddressFromScalar(scalarBytes) {
  const uncompressed = secp256k1.getPublicKey(scalarBytes, false);
  const digest = keccak_256(uncompressed.subarray(1));
  try {
    return '0x' + Buffer.from(digest.subarray(12)).toString('hex');
  } finally {
    uncompressed.fill(0);
    digest.fill(0);
  }
}

function encodeAnnouncementData(ephemeralPubHex, metadataHex) {
  const metaBytes = Buffer.from(metadataHex, 'hex');
  const paddedMetaLen = Math.ceil(metaBytes.length / 32) * 32;
  const total = 192 + paddedMetaLen;
  const out = Buffer.alloc(total);
  out.writeBigUInt64BE(64n, 24);
  out.writeBigUInt64BE(160n, 56);
  out.writeBigUInt64BE(33n, 88);
  Buffer.from(ephemeralPubHex, 'hex').copy(out, 96);
  out.writeBigUInt64BE(BigInt(metaBytes.length), 184);
  metaBytes.copy(out, 192);
  return '0x' + out.toString('hex');
}

function topicAddr(addrHex) {
  return '0x' + '0'.repeat(24) + addrHex.slice(2).toLowerCase();
}

test('stealth PBT: EIP-5564 ECDH sender/recipient symmetry, algebraic stealth private-key inverse, and recipient URI roundtrip', () => {
  const SEED = 0x5564e101;
  const next = createPrng(SEED);

  for (const profile of LOCAL_PROFILE_IDS) {
    for (let i = 0; i < 40; i++) {
      const tag = `seed=${SEED} profile=${profile} i=${i}`;
      const spendPriv = randomScalarBytes(next);
      const viewPriv = randomScalarBytes(next);
      const ephPriv = randomScalarBytes(next);
      const spendPub = publicOf(spendPriv);
      const viewPub = publicOf(viewPriv);
      const ephPub = publicOf(ephPriv);

      let sender;
      let recipient;
      try {
        sender = derivePublic(profile, ephPriv, viewPub, spendPub);
        recipient = derivePublic(profile, viewPriv, ephPub, spendPub);

        // 1. ECDH Symmetry: sender and recipient derive identical stealth address, view tag, preimage, and digest
        assert.equal(sender.address, recipient.address, `${tag}: stealth address symmetry`);
        assert.equal(sender.viewTagHex, recipient.viewTagHex, `${tag}: view tag symmetry`);
        assert.deepEqual(sender.preimage, recipient.preimage, `${tag}: shared preimage symmetry`);
        assert.deepEqual(sender.digest, recipient.digest, `${tag}: digest symmetry`);

        // 2. Cryptographic Private-Key Inverse: ((p_spend + H(S)) mod n) * G yields the EXACT stealth Ethereum address
        const stealthScalar = (bytesToBigInt(spendPriv) + bytesToBigInt(recipient.digest)) % SCALAR_ORDER;
        assert.notEqual(stealthScalar, 0n, tag);
        const stealthPriv = bigIntToBytes32(stealthScalar);
        try {
          assert.equal(evmAddressFromScalar(stealthPriv), sender.address, `${tag}: stealth private-key algebraic inverse`);
        } finally {
          stealthPriv.fill(0);
        }

        // 3. Recipient URI roundtrip & key-purpose conflict refusal
        const uri = `st:eth:0x${spendPub}${viewPub}`;
        const parsed = parseRecipientUri(uri);
        assert.equal(parsed.spendingPublicKeyHex, spendPub, tag);
        assert.equal(parsed.viewingPublicKeyHex, viewPub, tag);
        assert.throws(
          () => parseRecipientUri(`st:eth:0x${spendPub}${spendPub}`),
          (err) => codeOf(err) === 'KEY_PURPOSE_CONFLICT',
        );
      } finally {
        sender?.preimage.fill(0);
        sender?.digest.fill(0);
        recipient?.preimage.fill(0);
        recipient?.digest.fill(0);
        spendPriv.fill(0);
        viewPriv.fill(0);
        ephPriv.fill(0);
      }
    }
  }
});

test('stealth PBT: decodeAnnouncement ABI roundtrip, strict zero-padding checks, and wrong announcer/scheme refusals', () => {
  const SEED = 0x5564ab02;
  const next = createPrng(SEED);
  const context = { kind: 'offline-fixture', id: 'pbt-announcer-1' };
  const announcer = '0x55649e01b5df198d18f95b5cc5051630cfd45564';
  const otherAnnouncer = '0x2222222222222222222222222222222222222222';
  const schemeTopic = '0x' + '0'.repeat(63) + '1';
  const badSchemeTopic = '0x' + '0'.repeat(63) + '2';

  const lengths = [1, 2, 31, 32, 33, 63, 64, 65, 255, 256, ...Array.from({ length: 60 }, () => 1 + Math.floor(next() * 256))];

  for (let i = 0; i < lengths.length; i++) {
    const metaLen = lengths[i];
    const tag = `seed=${SEED} i=${i} metaLen=${metaLen}`;
    const ephPriv = randomScalarBytes(next);
    const ephPub = publicOf(ephPriv);
    ephPriv.fill(0);
    const stealthAddr = '0x' + Buffer.from(randomBytes(next, 20)).toString('hex');
    const callerAddr = '0x' + Buffer.from(randomBytes(next, 20)).toString('hex');
    const metadataHex = Buffer.from(randomBytes(next, metaLen)).toString('hex');
    const dataHex = encodeAnnouncementData(ephPub, metadataHex);
    const profileId = LOCAL_PROFILE_IDS[i % LOCAL_PROFILE_IDS.length];

    const log = {
      address: announcer,
      topics: [ANNOUNCEMENT_TOPIC0, schemeTopic, topicAddr(stealthAddr), topicAddr(callerAddr)],
      data: dataHex,
    };

    // Valid roundtrip
    const decoded = decodeAnnouncement({ profileId, context, expectedAnnouncer: announcer, log });
    assert.equal(decoded.ok, true, `${tag}: ${JSON.stringify(decoded)}`);
    assert.equal(decoded.value.stealthAddress, stealthAddr, tag);
    assert.equal(decoded.value.caller, callerAddr, tag);
    assert.equal(decoded.value.ephemeralPublicKeyHex, ephPub, tag);
    assert.equal(decoded.value.metadataHex, metadataHex, tag);
    assert.equal(decoded.value.schemeId, 1, tag);
    assert.equal(decoded.value.diagnosticOnly, true, tag);

    const meta = parseMetadataHex(decoded.value.metadataHex);
    assert.equal(meta.ok, true, tag);
    assert.equal(meta.value.viewTagHex, metadataHex.slice(0, 2), tag);
    assert.equal(meta.value.opaqueSuffixHex, metadataHex.slice(2), tag);

    // Wrong announcer -> INTEGRITY_FAILURE
    const wrongAnn = decodeAnnouncement({ profileId, context, expectedAnnouncer: otherAnnouncer, log });
    assert.equal(wrongAnn.ok, false, tag);
    assert.equal(wrongAnn.error.code, 'INTEGRITY_FAILURE', tag);

    // Unsupported schemeId -> UNSUPPORTED_SCHEME
    const wrongScheme = decodeAnnouncement({
      profileId,
      context,
      expectedAnnouncer: announcer,
      log: { ...log, topics: [ANNOUNCEMENT_TOPIC0, badSchemeTopic, topicAddr(stealthAddr), topicAddr(callerAddr)] },
    });
    assert.equal(wrongScheme.ok, false, tag);
    assert.equal(wrongScheme.error.code, 'UNSUPPORTED_SCHEME', tag);

    // Non-zero byte in ephemeral pubkey zero-padding [129..160) -> refused
    const dirtyPad = Buffer.from(dataHex.slice(2), 'hex');
    dirtyPad[129 + (i % 31)] = 1;
    const dirtyRes = decodeAnnouncement({
      profileId,
      context,
      expectedAnnouncer: announcer,
      log: { ...log, data: '0x' + dirtyPad.toString('hex') },
    });
    assert.equal(dirtyRes.ok, false, `${tag}: dirty pubkey padding must fail`);

    // Non-zero byte in trailing metadata padding (when not 32-byte aligned) -> refused
    if (metaLen % 32 !== 0) {
      const dirtyTail = Buffer.from(dataHex.slice(2), 'hex');
      dirtyTail[192 + metaLen] = 0xff;
      const tailRes = decodeAnnouncement({
        profileId,
        context,
        expectedAnnouncer: announcer,
        log: { ...log, data: '0x' + dirtyTail.toString('hex') },
      });
      assert.equal(tailRes.ok, false, `${tag}: dirty metadata tail padding must fail`);
    }
  }
});
